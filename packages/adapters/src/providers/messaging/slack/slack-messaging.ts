import { replaceBareMentions } from "@chat-adapter/shared";
import type { SlackAdapter } from "@chat-adapter/slack";
import type { MessagingInboundMessage, MessagingOutbound } from "@rakazo/adapter-kit";
import type { Adapter } from "chat";
import { convertEmojiPlaceholders } from "chat";
import { boundInboundMarkdown } from "../../../messaging/chat-sdk-surface.js";
import { lazyChatAdapter } from "../../../messaging/lazy-chat-adapter.js";
import { splitMarkdown } from "../../../messaging/markdown-split.js";
import {
  asRecord,
  defineMessagingPlatform,
  MESSAGING_SEND_TIMEOUT_MS,
  stringField,
} from "../../../messaging/messaging-platform-descriptor.js";
import { postSlackFiles, SlackFilesNotPostedError } from "./slack-file-post.js";

export const slackMessaging = defineMessagingPlatform({
  env: {
    slackBotToken: { name: "SLACK_BOT_TOKEN", required: true },
    slackSigningSecret: { name: "SLACK_SIGNING_SECRET", required: true },
  },
  mount(env) {
    const config = {
      botToken: env.slackBotToken,
      signingSecret: env.slackSigningSecret,
      // WebClient defaults to ten retries over ~30 minutes with no timeout,
      // sleeping through rate limits; that duplicates posts and stalls the
      // outbox. Fail fast and let the outbox back off (honouring retryAfter).
      webClientOptions: {
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
        timeout: MESSAGING_SEND_TIMEOUT_MS,
      },
    };
    const adapter = lazyChatAdapter("slack", async () => {
      const { createSlackAdapter } = await import("@chat-adapter/slack");
      const slack = createSlackAdapter(config);
      boundInboundMarkdown(slack);
      // Slack's reactions.add fails with already_reacted when a replayed inbound reacts twice.
      const addReaction = slack.addReaction.bind(slack);
      Object.assign(slack, {
        addReaction: (threadId, messageId, emoji) =>
          addReaction(threadId, messageId, emoji).catch((error: unknown) => {
            if (slackPlatformError(error) !== "already_reacted") throw error;
          }),
      } satisfies Pick<Adapter, "addReaction">);
      postFilesWithText(slack);
      return slack;
    });
    return {
      provider: "slack",
      outbound: slackOutbound,
      capabilities: { direct: true, groups: true, receipt: "reaction", files: true },
      adapter,
      enrichTeamRoom: enrichSlackTeamRoom,
      sentAsPerson: (raw) => slackSentAsPerson(adapter, raw),
      enrichReaction: enrichSlackReaction,
      redeliveryKeys: slackRedeliveryKeys,
      isPermanentSendError: (error) => SLACK_PERMANENT_ERRORS.has(slackPlatformError(error) ?? ""),
    };
  },
});

/**
 * The adapter posts files as a message of their own, before the text. One message carries both
 * instead, so people see and answer the whole thing.
 */
function postFilesWithText(slack: SlackAdapter): void {
  const post = slack.postMessage.bind(slack);
  // The adapter's own mention lookup, which it keeps to itself.
  const { resolveOutgoingMentions } = slack as unknown as {
    resolveOutgoingMentions(this: SlackAdapter, text: string, threadId: string): Promise<string>;
  };
  slack.postMessage = async (threadId, message) => {
    if (typeof message !== "object" || !("markdown" in message) || !message.files?.length)
      return post(threadId, message);
    const { markdown, files } = message;
    const { channel, threadTs } = slack.decodeThreadId(threadId);
    let withText: boolean;
    let fileIds: string[];
    try {
      const text = await resolveOutgoingMentions.call(slack, markdown, threadId);
      ({ withText, fileIds } = await postSlackFiles(
        {
          call: async (method, args) => ({ ...(await slack.webClient.apiCall(method, args)) }),
          fetcher: fetch,
          isRefusal: (error) => slackPlatformError(error) !== undefined,
        },
        {
          channel,
          ...(threadTs ? { thread: threadTs } : {}),
          markdown: convertEmojiPlaceholders(text, "slack"),
          files: files.map(({ filename, data }) => ({
            name: filename,
            content: data as Uint8Array,
          })),
        },
      ));
    } catch (error) {
      if (!(error instanceof SlackFilesNotPostedError)) throw error;
      // Told to wait, or nothing else to post: the whole message is tried again later.
      if (!markdown.trim() || asRecord(error.cause)?.retryAfter !== undefined) throw error.cause;
      const names = files.map(({ filename }) => `"${filename}"`).join(", ");
      return post(threadId, { markdown: `${markdown}\n\n_Could not send ${names}._` });
    }
    if (!withText && markdown.trim()) return post(threadId, { markdown });
    return { id: fileIds[0]!, threadId, raw: { uploadedFileIds: fileIds } };
  };
}

/** Slack's `markdown_text` holds at most 12,000 characters; `text` would allow more but shows Markdown as typed. */
export const SLACK_MARKDOWN_LIMIT = 12_000;

/** A Slack user id is at most this long; the adapter rewrites `@name` to `<@name>` or `<@id>`. */
const SLACK_USER_ID_LENGTH = 12;

/** The text the adapter sends for a Markdown part: emoji placeholders resolved and each bare
 * `@name` mention written as long as its `<@id>` form can be, so a part never grows past the limit. */
export function slackPayloads(markdown: string): string[] {
  return [
    replaceBareMentions(
      convertEmojiPlaceholders(markdown, "slack"),
      (_mention, name) => `<@${name.padEnd(SLACK_USER_ID_LENGTH, "U")}>`,
    ),
  ];
}

/** Slack posts a Markdown part as `markdown_text`, split to stay under its own limit. */
export const slackOutbound: MessagingOutbound = {
  markdown: true,
  split: (body) => splitMarkdown(body, { limit: SLACK_MARKDOWN_LIMIT, sent: slackPayloads }),
};

/** Slack errors a retry cannot fix: the bot cannot reach the channel or its token is dead. */
const SLACK_PERMANENT_ERRORS = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
]);

/** Slack's marker for a dispatched event; it turns Slack's retries into no-ops. */
function slackRedeliveryKeys(payload: unknown): string[] {
  const eventId = stringField(asRecord(payload) ?? {}, "event_id");
  return eventId ? [`slack:event-delivered:${eventId}`] : [];
}

/** Pull Slack team-room fields the Chat SDK does not expose on Message. */
export function enrichSlackTeamRoom(
  raw: unknown,
  base: MessagingInboundMessage,
): Partial<MessagingInboundMessage> {
  const root = asRecord(raw);
  if (!root) return {};
  const event = asRecord(root.event) ?? root;
  const teamId =
    stringField(root, "team_id") ?? stringField(event, "team") ?? stringField(event, "team_id");
  const eventType = stringField(event, "type");
  const botProfile = asRecord(event.bot_profile) ?? {};
  const botId = stringField(event, "bot_id") ?? stringField(botProfile, "id");
  const threadTs = stringField(event, "thread_ts");
  const channel = stringField(event, "channel");
  const enrichment: Partial<MessagingInboundMessage> = {};
  if (teamId) enrichment.workspaceId = teamId;
  if (channel) enrichment.conversationKey = channel;
  if (botId) enrichment.senderIsBot = true;
  else if (typeof event.bot_id === "string" || event.subtype === "bot_message") {
    enrichment.senderIsBot = true;
  }
  if (threadTs) enrichment.replyThreadId = threadTs;
  else enrichment.replyThreadId = null;
  if (!base.isDirect) {
    // Slack sends both app_mention and message.* for one channel mention and
    // the SDK keeps whichever arrives first, so the plain event relies on the
    // SDK's own mention check. A mention of someone else stays ambient so
    // listen policy still applies.
    enrichment.kind = eventType === "app_mention" || base.mentionsBot ? "mention" : "ambient";
  }
  return enrichment;
}

/**
 * An app with a person's own token posts as that person: Slack sets both `bot_id` and the person's
 * `user`. A bot's own post names its bot account there, or no account at all.
 */
export async function slackSentAsPerson(
  adapter: Pick<Adapter, "getUser">,
  raw: unknown,
): Promise<boolean> {
  const root = asRecord(raw) ?? {};
  const event = asRecord(root.event) ?? root;
  const userId = stringField(event, "user");
  if (!userId || userId === "USLACKBOT" || event.subtype === "bot_message") return false;
  const user = await adapter.getUser?.(userId);
  return user?.isBot === false;
}

/** Where a `reaction_added` event belongs; `event_ts` tells each reaction from its redelivery. */
export function enrichSlackReaction(raw: unknown, threadId: string) {
  const event = asRecord(raw) ?? {};
  const item = asRecord(event.item) ?? {};
  const channel = stringField(item, "channel");
  const messageTs = stringField(item, "ts");
  const eventTs = stringField(event, "event_ts");
  if (!channel || !messageTs || !eventTs) return null;
  return {
    handle: `${messageTs}:reaction:${eventTs}`,
    conversationKey: channel,
    // The adapter resolved the thread's root: `slack:CHANNEL:threadTs`.
    replyThreadId: threadId.split(":")[2] || messageTs,
  };
}

function slackPlatformError(error: unknown): string | undefined {
  const record = asRecord(error);
  if (record?.code !== "slack_webapi_platform_error") return undefined;
  return stringField(asRecord(record.data) ?? {}, "error");
}
