import type { ChatChannelDirectory } from "@rakazo/adapter-kit";
import { readBoundedJsonResponse } from "@rakazo/core";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 1000 channels a page; a workspace with more than 10,000 is searched no further. */
const MAX_PAGES = 10;

type SlackChannel = { id?: unknown; name?: unknown; is_private?: unknown; is_member?: unknown };
type SlackResult = {
  ok?: boolean;
  error?: string;
  channels?: SlackChannel[];
  response_metadata?: { next_cursor?: string };
};

/** A Slack workspace's channels through one bot token (`channels:read`, `groups:read`, `channels:join`). */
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
