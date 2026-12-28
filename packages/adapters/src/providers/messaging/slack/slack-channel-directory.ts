import type { ChatChannelDirectory, ChatPerson } from "@rakazo/adapter-kit";
import { readBoundedJsonResponse } from "@rakazo/core";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 1000 channels a page; a workspace with more than 10,000 is searched no further. */
const MAX_PAGES = 10;

type SlackChannel = { id?: unknown; name?: unknown; is_private?: unknown; is_member?: unknown };
type SlackPerson = {
  id?: unknown;
  name?: unknown;
  deleted?: unknown;
  is_bot?: unknown;
  profile?: { real_name?: unknown; display_name?: unknown };
};
type SlackResult = {
  ok?: boolean;
  error?: string;
  channels?: SlackChannel[];
  members?: SlackPerson[];
  channel?: { id?: unknown };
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
        (channel) => typeof channel.name === "string" && channel.name.toLowerCase() === wanted,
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
    let cursor = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.call("users.list", {
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      for (const { id, name: username, deleted, is_bot, profile } of result.members ?? []) {
        // Slackbot is not marked as a bot.
        if (deleted || is_bot || typeof id !== "string" || id === "USLACKBOT") continue;
        const names = [profile?.real_name, profile?.display_name, username].filter(
          (value): value is string => typeof value === "string" && value !== "",
        );
        const person = { id, name: names[0] ?? id };
        const said = [id, ...names].map((value) => value.toLowerCase());
        if (said.includes(wanted)) exact.push(person);
        else if (said.some((value) => value.split(/[\s._-]+/).includes(wanted)))
          partial.push(person);
      }
      cursor = result.response_metadata?.next_cursor ?? "";
      if (!cursor) break;
    }
    return exact.length ? exact : partial;
  }

  async openDirect(personId: string) {
    const { channel } = await this.call("conversations.open", { users: personId });
    if (typeof channel?.id !== "string") throw new Error("Slack opened no direct conversation");
    return channel.id;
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
    if (!response.ok || !result?.ok)
      throw new Error(`Slack ${method} failed: ${result?.error ?? response.status}`);
    return result;
  }
}

class SlackScopeError extends Error {
  constructor(method: string) {
    super(`Slack ${method} needs a permission this connection lacks`);
  }
}
