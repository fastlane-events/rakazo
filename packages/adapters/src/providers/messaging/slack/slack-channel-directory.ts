import type {
  ChatChannelDirectory,
  ChatChannelMessage,
  ChatFile,
  ChatFileOptions,
  ChatPerson,
  ChatPost,
  ChatPosted,
  ChatReadOptions,
} from "@rakazo/adapter-kit";
import { deadlineSignal, readBoundedJsonResponse, readResponseWithin } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { onSlack, postSlackFiles, slackFileMessageId } from "./slack-file-post.js";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 1000 channels a page; a workspace with more than 10,000 is searched no further. */
const MAX_PAGES = 10;
const FILE_TIMEOUT_MS = 120_000;

type SlackChannel = { id?: unknown; name?: unknown; is_private?: unknown; is_member?: unknown };
type SlackPerson = {
  id?: unknown;
  name?: unknown;
  deleted?: unknown;
  is_bot?: unknown;
  /** Set for someone from another workspace, met in a shared channel. */
  is_stranger?: unknown;
  team_id?: unknown;
  profile?: { real_name?: unknown; display_name?: unknown; email?: unknown };
};
type SlackMessage = {
  ts?: unknown;
  user?: unknown;
  username?: unknown;
  text?: unknown;
  bot_profile?: { name?: unknown };
  reply_count?: unknown;
  reactions?: Array<{ name?: unknown; users?: unknown[] }>;
  files?: SlackFile[];
};
type SlackFile = {
  id?: unknown;
  name?: unknown;
  title?: unknown;
  mimetype?: unknown;
  size?: unknown;
  is_external?: unknown;
  url_private?: unknown;
  url_private_download?: unknown;
  channels?: unknown;
  groups?: unknown;
  ims?: unknown;
};
type SlackResult = {
  messages?: SlackMessage[];
  ts?: unknown;
  upload_url?: unknown;
  file_id?: unknown;
  file?: SlackFile;
  ok?: boolean;
  error?: string;
  channels?: SlackChannel[];
  members?: SlackPerson[];
  channel?: { id?: unknown };
  user?: SlackPerson;
  team_id?: unknown;
  response_metadata?: { next_cursor?: string };
};

/** A Slack workspace's channels through one bot token (`channels:read`, `groups:read`, `channels:join`, `users:read`, `im:write`). */
export class SlackChannelDirectory implements ChatChannelDirectory {
  constructor(
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async find(name: string) {
    const wanted = name.trim().replace(/^#/, "").toLowerCase();
    if (!wanted) return null;
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.call("conversations.list", {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: "1000",
        ...(cursor ? { cursor } : {}),
      });
      const match = result.channels?.find(
        (channel) =>
          (typeof channel.name === "string" && channel.name.toLowerCase() === wanted) ||
          (typeof channel.id === "string" && channel.id.toLowerCase() === wanted),
      );
      if (match && typeof match.id === "string" && typeof match.name === "string")
        return {
          id: match.id,
          name: match.name,
          isPrivate: match.is_private === true,
          isMember: match.is_member === true,
        };
      cursor = result.response_metadata?.next_cursor ?? "";
      if (!cursor) return null;
    }
    return null;
  }

  async join(channelId: string) {
    try {
      await this.call("conversations.join", { channel: channelId });
      return "joined" as const;
    } catch (error) {
      // Connections made before `channels:join` was asked for lack it until they are made again.
      if (error instanceof SlackScopeError) return "needs_reconnect" as const;
      throw error;
    }
  }

  async findPeople(name: string) {
    const wanted = name
      .trim()
      .replace(/^<?@|>$/g, "")
      .toLowerCase();
    if (!wanted) return [];
    const exact: ChatPerson[] = [];
    const partial: ChatPerson[] = [];
    for (const member of await this.members()) {
      // Slackbot is not marked as a bot.
      if (member.deleted || member.is_bot || member.id === "USLACKBOT") continue;
      const names = namesOf(member);
      const person = { id: member.id, name: names[0] ?? member.id };
      const said = [member.id, ...names].map((value) => value.toLowerCase());
      if (said.includes(wanted)) exact.push(person);
      else if (said.some((value) => value.split(/[\s._-]+/).includes(wanted))) partial.push(person);
    }
    return exact.length ? exact : partial;
  }

  async read(channelId: string, { thread, before, limit }: ChatReadOptions) {
    const page = { channel: channelId, ...(before ? { latest: before, inclusive: "false" } : {}) };
    const [messages, members] = await Promise.all([
      thread
        ? this.thread({ ...page, ts: thread }, limit)
        : this.call("conversations.history", { ...page, limit: String(limit) }).then((result) =>
            (result.messages ?? []).reverse(),
          ),
      this.members(),
    ]);
    const names = new Map(members.map((member) => [member.id, namesOf(member)[0] ?? member.id]));
    return messages.flatMap((message) => asMessage(message, names) ?? []);
  }

  /** Slack gives a thread oldest first; its first message and the latest replies are kept. */
  private async thread(args: Record<string, string>, limit: number): Promise<SlackMessage[]> {
    const all: SlackMessage[] = [];
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.call("conversations.replies", {
        ...args,
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      all.push(...(result.messages ?? []));
      cursor = result.response_metadata?.next_cursor ?? "";
      if (!cursor) break;
    }
    return all.length <= limit ? all : [...all.slice(0, 1), ...all.slice(1).slice(1 - limit)];
  }

  async file(
    channelId: string,
    fileId: string,
    { maxBytes, signal }: ChatFileOptions,
  ): Promise<ChatFile> {
    const { file } = await this.call("files.info", { file: fileId });
    const sharedIn = [file?.channels, file?.groups, file?.ims].flatMap((ids) =>
      Array.isArray(ids) ? ids : [],
    );
    // The token opens files of every channel the bot is in; only this one was asked for.
    if (!file || !sharedIn.includes(channelId))
      throw new Error("That file was not shared in this channel");
    const name = fileName(file);
    const address = file.url_private_download ?? file.url_private;
    if (file.is_external === true)
      throw new Error(`${name} is a link to a file kept elsewhere: ${String(file.url_private)}`);
    if (typeof address !== "string") throw new Error(`Slack gave no download for ${name}`);
    const tooLargeMessage = `${name} is larger than the ${maxBytes / (1024 * 1024)} MiB limit`;
    if (typeof file.size === "number" && file.size > maxBytes) throw new Error(tooLargeMessage);
    const deadline = deadlineSignal(FILE_TIMEOUT_MS, signal);
    const response = await this.fetcher(onSlack(address), {
      headers: { authorization: `Bearer ${this.token}` },
      // A refused download redirects to a sign-in page, which must not pass for the file.
      redirect: "error",
      signal: deadline,
    });
    if (!response.ok) throw new Error(`Slack file download failed: ${response.status}`);
    return {
      name,
      content: await readResponseWithin(response, { maxBytes, tooLargeMessage, signal: deadline }),
    };
  }

  async post(channelId: string, { text, thread, files }: ChatPost): Promise<ChatPosted> {
    if (!files?.length) return { messageId: await this.postText(channelId, text, thread) };
    const call = (method: string, args: Record<string, string>) => this.call(method, args);
    let shared: Awaited<ReturnType<typeof postSlackFiles>>;
    try {
      shared = await postSlackFiles(
        {
          call,
          fetcher: this.fetcher,
          isRefusal: (error) =>
            error instanceof SlackRefusedError || error instanceof SlackScopeError,
        },
        { channel: channelId, thread, markdown: text, files },
      );
    } catch (error) {
      getLogger().warn("slack files were not added to a post", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return { messageId: await this.postText(channelId, text, thread), filesFailed: true };
    }
    if (!shared.withText) return { messageId: await this.postText(channelId, text, thread) };
    // The post is out: a failed lookup must not make the bot post it again.
    const messageId = await slackFileMessageId(call, channelId, shared.fileIds[0]!).catch(
      () => undefined,
    );
    return { messageId: messageId ?? shared.fileIds[0]! };
  }

  private async postText(channel: string, text: string, thread?: string): Promise<string> {
    const { ts } = await this.call("chat.postMessage", {
      channel,
      markdown_text: text,
      ...(thread ? { thread_ts: thread } : {}),
    });
    if (typeof ts !== "string") throw new Error("Slack posted a message without an id");
    return ts;
  }

  private async members(): Promise<Array<SlackPerson & { id: string }>> {
    const members: Array<SlackPerson & { id: string }> = [];
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.call("users.list", {
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      for (const member of result.members ?? [])
        if (typeof member.id === "string") members.push({ ...member, id: member.id });
      cursor = result.response_metadata?.next_cursor ?? "";
      if (!cursor) break;
    }
    return members;
  }

  async openDirect(personId: string) {
    const { channel } = await this.call("conversations.open", { users: personId });
    if (typeof channel?.id !== "string") throw new Error("Slack opened no direct conversation");
    return channel.id;
  }

  async emailOf(personId: string) {
    let user: SlackPerson | undefined;
    try {
      user = (await this.call("users.info", { user: personId })).user;
    } catch (error) {
      if (error instanceof SlackScopeError) return null;
      throw error;
    }
    if (!user || user.deleted || user.is_bot || user.is_stranger) return null;
    const email = user.profile?.email;
    // Without `users:read.email` Slack leaves the address out.
    if (typeof email !== "string" || !email) return null;
    // Another workspace's admins choose their own people's addresses.
    const workspace = (await this.call("auth.test", {})).team_id;
    return typeof workspace === "string" && user.team_id === workspace ? email : null;
  }

  private async call(method: string, args: Record<string, string>): Promise<SlackResult> {
    const response = await this.fetcher(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}` },
      body: new URLSearchParams(args),
      signal: AbortSignal.timeout(20_000),
    });
    const result = await readBoundedJsonResponse<SlackResult>(response, MAX_RESPONSE_BYTES).catch(
      (error: unknown) => {
        throw new Error(`Slack ${method} answered unreadably`, { cause: error });
      },
    );
    if (result?.error === "missing_scope") throw new SlackScopeError(method);
    if (response.ok && result?.error) throw new SlackRefusedError(method, result.error);
    if (!response.ok || !result?.ok)
      throw new Error(`Slack ${method} failed: ${result?.error ?? response.status}`);
    return result;
  }
}

function fileName({ name, title }: SlackFile): string {
  return String(name ?? title ?? "file");
}

/** A person's names, the one people know them by first. */
function namesOf({ name, profile }: SlackPerson): string[] {
  return [profile?.real_name, profile?.display_name, name].filter(
    (value): value is string => typeof value === "string" && value !== "",
  );
}

function asMessage(
  message: SlackMessage,
  names: ReadonlyMap<string, string>,
): ChatChannelMessage | null {
  const { ts, user, username, text, bot_profile, reactions, files, reply_count } = message;
  if (typeof ts !== "string") return null;
  const nameOf = (id: unknown) => names.get(String(id)) ?? String(id);
  const from = user ? nameOf(user) : (bot_profile?.name ?? username ?? "someone");
  return {
    id: ts,
    time: new Date(Number(ts) * 1000).toISOString(),
    from: String(from),
    text: String(text ?? "").replace(
      /<@([^|>]+)(?:\|[^>]*)?>/g,
      (_, id: string) => `@${nameOf(id)}`,
    ),
    ...(reactions?.length
      ? {
          reactions: reactions.map(({ name, users }) => ({
            name: String(name),
            people: (users ?? []).map(nameOf),
          })),
        }
      : {}),
    ...(files?.length
      ? { files: files.map((file) => ({ id: String(file.id), name: fileName(file) })) }
      : {}),
    ...(typeof reply_count === "number" && reply_count > 0 ? { replies: reply_count } : {}),
  };
}

/** Slack read the request and refused it. */
class SlackRefusedError extends Error {
  constructor(method: string, code: string) {
    super(`Slack ${method} failed: ${code}`);
  }
}

class SlackScopeError extends Error {
  constructor(method: string) {
    super(`Slack ${method} needs a permission this connection lacks`);
  }
}
