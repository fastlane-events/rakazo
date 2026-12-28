import type { BotChatChannel, ChatPost } from "@rakazo/adapter-kit";
import { redactSecrets } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import { recordOwnPost } from "../../messaging/team-chat/own-post.js";
import type { RunContext } from "../assembly/run-context.js";
import { isRunTainted } from "../assembly/run-context.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { channelLabel, findChannel } from "./run-tools-chat-channels.js";
import { connectorFileReader } from "./run-tools-files.js";

/** What one Slack message shown as Markdown holds. */
const POST_MAX_LENGTH = 12_000;
const DEFAULT_READ_LIMIT = 30;
const MAX_FILES = 10;

/** A message's id as `read_channel` gives it, or a copied Slack link to the message. */
const MessageId = z
  .string()
  .trim()
  .transform((value) => {
    const linked = /\/p(\d{10})(\d{6})(?:\?|$)/.exec(value);
    return linked ? `${linked[1]}.${linked[2]}` : value;
  })
  .refine((value) => /^\d+\.\d+$/.test(value), "That is not a message id from read_channel.");

const ReadInput = z.object({
  channel: z.string().trim().min(1).max(200),
  thread: MessageId.optional(),
  before: MessageId.optional(),
  limit: z.number().int().min(1).max(100).default(DEFAULT_READ_LIMIT),
});

const PostInput = z.object({
  channel: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(POST_MAX_LENGTH),
  thread: MessageId.optional(),
  files: z.array(z.string().trim().min(1)).max(MAX_FILES).optional(),
});

/** The channel found before the call is gated, so an approved card posts exactly there. */
const PostRequest = z.object({
  channel: z.object({
    id: z.string(),
    name: z.string(),
    isPrivate: z.boolean(),
    isMember: z.boolean(),
    provider: z.string(),
    workspaceId: z.string(),
    installationId: z.string(),
  }),
  message: z.string().min(1),
  thread: z.string().optional(),
  files: z.array(z.string()).optional(),
});

/** Whether someone other than the owner started the run, or wrote something it has read. */
export async function outsideWordsMayHaveAsked(ctx: RunContext): Promise<boolean> {
  return !ctx.source.ownerStartedRun || (await isRunTainted(ctx));
}

export async function preparePostToChannel(
  ctx: RunContext,
  args: Record<string, unknown>,
): Promise<
  | {
      args: z.infer<typeof PostRequest>;
      summary: FleetCardSummary | undefined;
      heldForApproval: boolean;
    }
  | { error: string }
> {
  const input = PostInput.safeParse(args);
  if (!input.success)
    return refusal("post_to_channel_invalid", input.error.issues[0]?.message ?? "Invalid request.");
  const found = await findChannel(ctx, input.data.channel);
  if ("error" in found) return found;
  const { thread, files } = input.data;
  const message = redactSecrets(input.data.message, ctx.secrets);
  const heldForApproval = await outsideWordsMayHaveAsked(ctx);
  return {
    args: { channel: found.channel, message, thread, files },
    summary: heldForApproval
      ? {
          title: `Post in ${channelLabel(found.channel.name)}?`,
          lines: [message, ...(files?.length ? [`Files: ${files.join(", ")}`] : [])],
          onceOnly: true,
        }
      : undefined,
    heldForApproval,
  };
}

/**
 * Someone else's question may only be answered from what they could read themselves: public
 * channels, and the channel they asked it in.
 */
async function askerMayRead(ctx: RunContext, channel: BotChatChannel): Promise<boolean> {
  if (!channel.isPrivate || ctx.source.ownerStartedRun || ctx.run.trigger !== "messaging")
    return true;
  const here = await ctx.deps.prisma.externalConversation.findFirst({
    where: {
      thread: { id: ctx.thread.id },
      externalKey: `${channel.installationId}:${channel.id}`,
    },
    select: { id: true },
  });
  return here !== null;
}

function storedPost(call: ToolCall) {
  const parsed = PostRequest.safeParse(call.applied?.effect.request ?? call.args);
  return parsed.success ? parsed.data : undefined;
}

export const ownChatTools: ToolHandlers = {
  async read_channel(ctx, call) {
    const input = ReadInput.safeParse(call.args);
    if (!input.success)
      return call.finish({ error: input.error.issues[0]?.message ?? "Invalid request." });
    const { channel: name, ...options } = input.data;
    const found = await findChannel(ctx, name);
    if ("error" in found) return call.finish(found);
    const { channel } = found;
    const label = channelLabel(channel.name);
    if (!(await askerMayRead(ctx, channel)))
      return call.finish({
        error: `${label} is private, and the person asking may not be in it. Don't share what is in it.`,
      });
    if (!channel.isMember)
      return call.finish({ error: `You aren't in ${label} yet. Join it with join_channel first.` });
    const messages = await ctx.deps.messaging!.channels!.read(channel, options);
    return call.finish({ channel: label, messages });
  },

  async post_to_channel(ctx, call) {
    const { deps, bot } = ctx;
    const channels = deps.messaging?.channels;
    const request = storedPost(call);
    if (!request || !channels)
      return call.finish({ error: "That can't be posted. Nothing was posted." });
    const { channel, message, thread } = request;
    const label = channelLabel(channel.name);
    // Read first: a file that is missing stops the post instead of leaving half of it.
    let files: ChatPost["files"];
    try {
      files = await Promise.all((request.files ?? []).map(connectorFileReader(ctx, call)));
    } catch (error) {
      return call.finish({
        error: `${error instanceof Error ? error.message : "A file could not be read"}. Nothing was posted.`,
      });
    }
    if (!channel.isMember && (await channels.join(channel)) === "needs_reconnect")
      return call.finish({ error: `You can't join ${label} yourself. Nothing was posted.` });
    const posted = await channels.post(channel, { text: message, thread, files });
    await recordOwnPost(deps.prisma, {
      bot: { id: bot.id, name: bot.name, spaceId: bot.spaceId, userId: bot.userId },
      channel,
      messageId: posted.messageId,
      thread: thread ?? posted.messageId,
      text: message,
    }).catch((error: unknown) => {
      // The post is out; failing the call would make the bot post it twice.
      getLogger().warn("own channel post was not recorded", {
        reason: error instanceof Error ? error.message : String(error),
      });
    });
    return call.finish({
      posted: true,
      channel: label,
      message: posted.messageId,
      ...(posted.filesFailed
        ? { files: "The message is posted, but its files could not be added. Say so." }
        : {}),
      next: "Replies in that thread come to you.",
    });
  },
};
