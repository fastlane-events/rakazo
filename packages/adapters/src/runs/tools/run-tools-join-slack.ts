import { CARD_TITLE_ESCAPED_CHARACTERS, ClientError } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import type { RunContext } from "../assembly/run-context.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { channelLabel, joinChannel } from "./run-tools-chat-channels.js";

/** Slack's own limits on an app's name and short description. */
const NAME_MAX_LENGTH = 35;
const DESCRIPTION_MAX_LENGTH = 139;
const MAX_CHANNELS = 10;

const JoinSlackInput = z.object({
  name: z
    .string()
    .trim()
    .transform((name) => name.replace(/^@/, ""))
    .pipe(z.string().max(NAME_MAX_LENGTH))
    .optional(),
  description: z.string().trim().max(DESCRIPTION_MAX_LENGTH).optional(),
  channels: z.array(z.string().trim().min(1).max(200)).max(MAX_CHANNELS).optional(),
});

/** What the card showed, replayed as stored once a space owner approved it. */
const JoinSlackRequest = JoinSlackInput.extend({ approvedByUserId: z.string().min(1) });

/** Checks the bot can be added before its card, so the card says exactly what will happen. */
export async function prepareJoinSlack(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<
  | { args: z.infer<typeof JoinSlackInput>; summary: FleetCardSummary }
  | { error: string; connect_url?: string }
> {
  const ownApps = ctx.deps.messaging?.ownAgents;
  if (!ownApps) return refusal("join_slack_unavailable", "This server can't add agents to Slack.");
  const input = JoinSlackInput.safeParse(args);
  if (!input.success)
    return refusal(
      "join_slack_invalid",
      `Give a name of at most ${NAME_MAX_LENGTH} characters, a description of at most ${DESCRIPTION_MAX_LENGTH} and at most ${MAX_CHANNELS} channels.`,
    );
  try {
    const target = await ownApps.preview(ctx.bot.spaceId, ctx.bot.id, ctx.run.userId);
    if ("connectUrl" in target)
      return Object.assign(
        refusal(
          "join_slack_not_connected",
          "Slack isn't connected yet. Give them connect_url as a link to click and allow; it works for 10 minutes, only for them. Once they say it's done, call join_slack again.",
        ),
        { connect_url: target.connectUrl },
      );
    const request = { ...input.data, name: input.data.name || target.botName };
    return { args: request, summary: joinSlackCard(request, target.workspaceName) };
  } catch (error) {
    if (error instanceof ClientError) return refusal("join_slack_refused", error.message);
    throw error;
  }
}

function joinSlackCard(
  { name, description, channels }: z.infer<typeof JoinSlackInput> & { name: string },
  workspaceName: string,
): FleetCardSummary {
  const escaped = name.replace(new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"), "\\$&");
  return {
    title: `Add ${escaped} to Slack as its own agent?`,
    lines: [
      `${name} will join the ${workspaceName} Slack as its own agent, with its own name and picture.`,
      ...(description ? [`Description: ${description}`] : []),
      ...(channels?.length ? [`Joins ${channels.map(channelLabel).join(", ")}.`] : []),
      "Anyone in the workspace can then message it directly or invite it to a channel.",
    ],
    onceOnly: true,
  };
}

function approvedRequest(call: ToolCall) {
  const parsed = JoinSlackRequest.safeParse(call.applied?.effect.request);
  return parsed.success ? parsed.data : undefined;
}

export const joinSlackTools: ToolHandlers = {
  async join_slack(ctx, call) {
    const ownApps = ctx.deps.messaging?.ownAgents;
    if (!ownApps) return call.finish({ error: "This server can't add agents to Slack." });
    // Only an approval a space owner gave records them; without one nothing is made.
    const request = approvedRequest(call);
    if (!request)
      return call.finish({
        error: "A space owner has to approve this on its card first. Nothing was changed.",
      });
    const { approvedByUserId, channels = [], ...profile } = request;
    let handle: string;
    try {
      const added = await ownApps.give(
        { userId: approvedByUserId, spaceId: ctx.bot.spaceId },
        ctx.bot.id,
        profile,
      );
      handle = added.handle ?? profile.name ?? ctx.bot.name;
    } catch (error) {
      if (error instanceof ClientError) return call.finish({ error: error.message });
      throw error;
    }
    // The agent is in Slack by now: a channel that fails is reported, never undoes that.
    const joined = [];
    for (const channel of channels)
      joined.push({
        channel: channelLabel(channel),
        result: (await bestEffort("join a chat channel", joinChannel(ctx, channel, handle))) ?? {
          error: "Joining failed; try join_channel.",
        },
      });
    return call.finish({
      added: true,
      handle: `@${handle}`,
      invite: `/invite @${handle}`,
      ...(joined.length > 0 && { channels: joined }),
      next: "Tell them briefly you are in Slack now, under which handle, and which channels you are in. Give the invite command only for channels you could not join.",
    });
  },
};
