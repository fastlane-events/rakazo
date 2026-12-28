import type { ChatPerson } from "@rakazo/adapter-kit";
import { CARD_TITLE_ESCAPED_CHARACTERS, redactSecrets } from "@rakazo/core";
import { z } from "zod";
import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import {
  openReachOuts,
  recordReachOut,
  reportReachOut,
} from "../../messaging/team-chat/reach-out.js";
import type { RunContext } from "../assembly/run-context.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { outsideWordsMayHaveAsked } from "./run-tools-own-chat.js";

/** One Slack message shown as Markdown holds 12,000 characters; a colleague should get far fewer. */
const MESSAGE_MAX_LENGTH = 4_000;
const MAX_NAMED_MATCHES = 5;

const MessageColleagueInput = z.object({
  person: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(MESSAGE_MAX_LENGTH),
});

/** The person found before the call is gated, so an approved card reaches exactly them. */
const MessageColleagueRequest = z.object({
  person: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  message: z.string().min(1),
});

/**
 * Finds the colleague. The owner's own request, here or in their chat app, sends at once; when
 * someone else's words led to it, the owner approves the exact message on a card.
 */
export async function prepareMessageColleague(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<
  | {
      args: z.infer<typeof MessageColleagueRequest>;
      summary: FleetCardSummary | undefined;
      heldForApproval: boolean;
    }
  | { error: string }
> {
  const input = MessageColleagueInput.safeParse(args);
  if (!input.success)
    return refusal(
      "message_colleague_invalid",
      `Give one person and a message of at most ${MESSAGE_MAX_LENGTH} characters.`,
    );
  const people = await ctx.deps.messaging?.channels?.findPeople(
    { id: ctx.bot.id, spaceId: ctx.bot.spaceId },
    input.data.person,
  );
  if (!people)
    return refusal(
      "message_colleague_unavailable",
      "You aren't in a chat workspace yet, so you can't message colleagues. Offer to join Slack.",
    );
  const [person] = people;
  if (!person)
    return refusal(
      "colleague_not_found",
      `Nobody in the chat workspace is called "${input.data.person}". Ask who they mean.`,
    );
  if (people.length > 1)
    return refusal(
      "colleague_ambiguous",
      `More than one person matches: ${people.slice(0, MAX_NAMED_MATCHES).map(described).join(", ")}. Ask which one, then use their id.`,
    );
  const request = { person, message: redactSecrets(input.data.message, ctx.secrets) };
  const heldForApproval = await outsideWordsMayHaveAsked(ctx);
  return {
    args: request,
    summary: heldForApproval ? messageCard(person, request.message) : undefined,
    heldForApproval,
  };
}

function described({ id, name }: ChatPerson): string {
  return `${name} (${id})`;
}

function messageCard(person: ChatPerson, message: string): FleetCardSummary {
  const escaped = person.name.replace(new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"), "\\$&");
  return { title: `Send ${escaped} a direct message?`, lines: [message], onceOnly: true };
}

function storedRequest(call: ToolCall) {
  const parsed = MessageColleagueRequest.safeParse(call.applied?.effect.request ?? call.args);
  return parsed.success ? parsed.data : undefined;
}

export const colleagueTools: ToolHandlers = {
  async message_colleague(ctx, call) {
    const { deps, bot } = ctx;
    const channels = deps.messaging?.channels;
    const request = storedRequest(call);
    if (!request || !channels || !deps.messagingDelivery)
      return call.finish({ error: "That message can't be sent. Nothing was sent." });
    const direct = await channels.openDirect({ id: bot.id, spaceId: bot.spaceId }, request.person);
    if (!direct) return call.finish({ error: "You aren't in a chat workspace anymore." });
    const { messageId, providerThreadId } = await recordReachOut(deps.prisma, {
      bot: { id: bot.id, spaceId: bot.spaceId, userId: bot.userId },
      runId: ctx.run.id,
      key: call.effectKey,
      direct,
      text: request.message,
    });
    await deps.messagingDelivery.record({ identityId: null, threadId: providerThreadId }, [
      {
        idempotencyKey: `reach-out:${messageId}`,
        kind: "team",
        threadId: providerThreadId,
        body: request.message,
        sourceMessageId: messageId,
      },
    ]);
    return call.finish({
      queued: true,
      to: request.person.name,
      next: "Say briefly that you wrote to them and will come back here with their answer. You are woken when they reply: do not wait, check or schedule anything for it.",
    });
  },

  async report_back(ctx, call) {
    const { deps, bot } = ctx;
    const report = typeof call.args.report === "string" ? call.args.report.trim() : "";
    if (!report) return call.finish({ error: "Say what you learned." });
    const [reachOuts, source] = await Promise.all([
      openReachOuts(deps.prisma, ctx.thread.id),
      deps.prisma.externalMessage.findUnique({
        where: { runId: ctx.run.id },
        select: { senderId: true, senderName: true },
      }),
    ]);
    if (!reachOuts.length || !source)
      return call.finish({ error: "Nothing is waiting for an answer from this chat." });
    const number = call.args.question ?? (reachOuts.length === 1 ? 1 : undefined);
    const reachOut = typeof number === "number" ? reachOuts[number - 1] : undefined;
    if (!reachOut)
      return call.finish({
        error: `Say which question this answers, by its number:\n${reachOuts.map(({ text }, index) => `${index + 1}. "${text}"`).join("\n")}`,
      });
    await reportReachOut(deps, {
      reachOut,
      bot: { id: bot.id, spaceId: bot.spaceId },
      colleague: { id: source.senderId, name: source.senderName },
      report: redactSecrets(report, ctx.secrets),
      key: `${ctx.run.id}:${call.effectKey}`,
    });
    return call.finish({
      reported: true,
      next: "Thank them in one short sentence. You continue in the other chat.",
    });
  },
};
