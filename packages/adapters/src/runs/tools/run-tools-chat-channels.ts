import type { BotChatChannel } from "@rakazo/adapter-kit";
import type { ExternalConversationPolicy } from "@rakazo/contracts";
import { ExternalConversationPolicySchema, TEAM_CHAT_RULES_MAX_LENGTH } from "@rakazo/contracts";
import { CARD_TITLE_ESCAPED_CHARACTERS, ClientError } from "@rakazo/core";
import { createExternalConversationRepos, IsolationError, openTeamChatChannel } from "@rakazo/db";
import { z } from "zod";
import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import type { RunContext } from "../assembly/run-context.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";

/** How a channel's replies are chosen, as people say it; `default` follows the bot's setting. */
const REPLIES = { every_message: true, mentions_only: false, default: null } as const;
type Replies = keyof typeof REPLIES;
const REPLIES_SAID: Record<Replies, string> = {
  every_message: "every message",
  mentions_only: "only when mentioned",
  default: "the same as everywhere else",
};

const SetChannelInput = z
  .object({
    channel: z.string().trim().min(1).max(200),
    replies: z.enum(["every_message", "mentions_only", "default"]).optional(),
    /** Added to the room's instructions. */
    instructions: z.string().trim().max(TEAM_CHAT_RULES_MAX_LENGTH).optional(),
    clear_instructions: z.boolean().optional(),
  })
  .refine(
    (input) => input.replies !== undefined || input.instructions || input.clear_instructions,
    {
      message: "Say how to reply there, or give instructions for the room.",
    },
  );

/** What an approved or direct call applies: resolved before its card, never again after it. */
const SetChannelRequest = z.object({
  channel: z.string(),
  externalConversationId: z.string(),
  policy: ExternalConversationPolicySchema,
  previousPolicy: ExternalConversationPolicySchema,
  approvedByUserId: z.string().optional(),
});

export function channelLabel(name: string): string {
  return `#${name.replace(/^#/, "")}`;
}

function inviteHint(ctx: RunContext, name: string, handle = ctx.bot.name): string {
  return `ask someone in ${channelLabel(name)} to type /invite @${handle} there`;
}

export async function findChannel(
  ctx: RunContext,
  name: string,
  handle?: string,
): Promise<{ channel: BotChatChannel } | { error: string }> {
  const channels = ctx.deps.messaging?.channels;
  if (!channels)
    return refusal("chat_channels_unavailable", "Chat channels aren't available here.");
  const channel = await channels.find({ id: ctx.bot.id, spaceId: ctx.bot.spaceId }, name);
  if (channel) return { channel };
  return refusal(
    "chat_channel_not_found",
    `I can't see ${channelLabel(name)}. If it is private, ${inviteHint(ctx, name, handle)}; otherwise check its name.`,
  );
}

/** The person talking is the one who linked the channel, so the change needs no card. */
function linkerAsked(ctx: RunContext, linkedBy: string): boolean {
  return ctx.source.ownerStartedRun && ctx.run.userId === linkedBy;
}

/**
 * Resolves the channel and the change before anything is saved. The member who linked the
 * channel, asking themselves, changes it at once, as in Settings; anyone else's request waits on
 * a card only that member can approve (see approveOwnerOnlyEffect).
 */
export async function prepareSetChannel(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<
  | {
      args: z.infer<typeof SetChannelRequest>;
      summary: FleetCardSummary | undefined;
      heldForApproval: boolean;
    }
  | { error: string }
> {
  const input = SetChannelInput.safeParse(args);
  if (!input.success)
    return refusal("set_channel_invalid", input.error.issues[0]?.message ?? "Invalid request.");
  const found = await findChannel(ctx, input.data.channel);
  if ("error" in found) return found;
  const { channel } = found;
  let conversation: Awaited<ReturnType<typeof openTeamChatChannel>>;
  try {
    conversation = await openTeamChatChannel(ctx.deps.prisma, {
      provider: channel.provider,
      workspaceId: channel.workspaceId,
      externalKey: `${channel.installationId}:${channel.id}`,
      // The channel itself, as its first message's conversation would be before any thread.
      conversationId: `${channel.provider}~${channel.installationId}:${channel.id}:`,
      name: channel.name,
      bot: { id: ctx.bot.id, spaceId: ctx.bot.spaceId, userId: ctx.bot.userId },
    });
  } catch (error) {
    if (error instanceof ClientError) return refusal("set_channel_refused", error.message);
    throw error;
  }
  const { replies, instructions, clear_instructions: clear } = input.data;
  const kept = clear ? "" : (conversation.policy.teamChatRules ?? "");
  const rules = [kept, instructions ?? ""].filter(Boolean).join("\n");
  if (rules.length > TEAM_CHAT_RULES_MAX_LENGTH)
    return refusal(
      "set_channel_invalid",
      `The instructions for ${channelLabel(channel.name)} would be too long; clear them and give them again, shorter.`,
    );
  const policy: ExternalConversationPolicy = {
    ...conversation.policy,
    ...(replies !== undefined && { teamChatAmbientEnabled: REPLIES[replies] }),
    ...((instructions || clear) && { teamChatRules: rules || null }),
  };
  const request = {
    channel: channel.name,
    externalConversationId: conversation.id,
    policy,
    previousPolicy: conversation.policy,
  };
  const direct = linkerAsked(ctx, conversation.userId);
  return {
    args: request,
    summary: direct
      ? undefined
      : setChannelCard(ctx.bot.name, channel.name, replies, { added: instructions, clear }),
    heldForApproval: !direct,
  };
}

function setChannelCard(
  botName: string,
  channel: string,
  replies: Replies | undefined,
  instructions: { added?: string; clear?: boolean },
): FleetCardSummary {
  const escaped = botName.replace(new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"), "\\$&");
  const label = channelLabel(channel);
  return {
    title: `Change how ${escaped} works in ${label}?`,
    lines: [
      ...(replies ? [`${botName} will reply to ${REPLIES_SAID[replies]} in ${label}.`] : []),
      ...(instructions.clear
        ? [`${botName} will drop its earlier instructions for ${label}.`]
        : []),
      ...(instructions.added ? [`New instructions for ${label}: ${instructions.added}`] : []),
      "Only the person who connected this chat can approve this.",
    ],
    onceOnly: true,
  };
}

function storedRequest(call: ToolCall): z.infer<typeof SetChannelRequest> | undefined {
  const parsed = SetChannelRequest.safeParse(call.applied?.effect.request ?? call.args);
  return parsed.success ? parsed.data : undefined;
}

/** Joins a public channel by name; a private one, or one it can't see, says who has to invite it. */
export async function joinChannel(
  ctx: RunContext,
  name: string,
  handle?: string,
): Promise<{ joined: true; channel: string; already?: true } | { error: string }> {
  const found = await findChannel(ctx, name, handle);
  if ("error" in found) return found;
  const { channel } = found;
  const label = channelLabel(channel.name);
  if (channel.isMember) return { joined: true, channel: label, already: true };
  if (channel.isPrivate)
    return {
      error: `${label} is private, so I can't join it myself: ${inviteHint(ctx, channel.name, handle)}.`,
    };
  const joined = await ctx.deps.messaging!.channels!.join(channel);
  if (joined === "needs_reconnect")
    return {
      error: `This chat connection can't join channels yet. Reconnect it in Settings → Messaging, or ${inviteHint(ctx, channel.name, handle)}.`,
    };
  return { joined: true, channel: label };
}

export const chatChannelTools: ToolHandlers = {
  async join_channel(ctx, call) {
    const name = typeof call.args.channel === "string" ? call.args.channel : "";
    if (!name.trim()) return call.finish({ error: "Say which channel to join." });
    const result = await joinChannel(ctx, name);
    if ("error" in result || result.already) return call.finish(result);
    return call.finish({
      ...result,
      next: "Tell them you are in the channel now. You reply there as the channel's settings say; they can change that by asking you.",
    });
  },

  async set_channel_behavior(ctx, call) {
    const request = storedRequest(call);
    if (!request)
      return call.finish({ error: "That request was incomplete. Nothing was changed." });
    // Approval records who gave it; without one only the linking member asking themselves acts.
    const actorId =
      request.approvedByUserId ?? (ctx.source.ownerStartedRun ? ctx.run.userId : undefined);
    if (!actorId)
      return call.finish({
        error:
          "Only the person who connected this chat can change this, on its card. Nothing was changed.",
      });
    try {
      await createExternalConversationRepos(ctx.deps.prisma).updatePolicy(
        { userId: actorId, spaceId: ctx.bot.spaceId },
        request.externalConversationId,
        request.policy,
        request.previousPolicy,
      );
    } catch (error) {
      if (error instanceof IsolationError)
        return call.finish({
          error:
            "Only the person who connected this chat can change how I work there. Nothing was changed.",
        });
      if (error instanceof ClientError) return call.finish({ error: error.message });
      throw error;
    }
    const enabled = request.policy.teamChatAmbientEnabled;
    return call.finish({
      saved: true,
      channel: channelLabel(request.channel),
      replies:
        enabled === null
          ? REPLIES_SAID.default
          : enabled
            ? REPLIES_SAID.every_message
            : REPLIES_SAID.mentions_only,
      instructions: request.policy.teamChatRules,
    });
  },
};
