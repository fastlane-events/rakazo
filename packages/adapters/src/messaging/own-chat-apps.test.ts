import { describe, expect, it, vi } from "vitest";
import { currentChatChannel, withoutPersonalChatApps } from "./own-chat-apps.js";

const connections = ["slack", "Slack", "slack_v2", "slackbot", "gmail", "slack_notes_app"].map(
  (provider) => ({ provider }),
);

describe("withoutPersonalChatApps", () => {
  it("leaves out personal Slack accounts once the bot is in Slack itself", () => {
    expect(withoutPersonalChatApps(connections, ["slack"]).map((row) => row.provider)).toEqual([
      "gmail",
      "slack_notes_app",
    ]);
  });

  it("keeps every connection for a bot in no chat workspace, or in another one", () => {
    expect(withoutPersonalChatApps(connections, [])).toEqual(connections);
    expect(withoutPersonalChatApps(connections, ["telegram"])).toEqual(connections);
  });
});

describe("currentChatChannel", () => {
  const bot = { id: "bot-1", spaceId: "space-1" };
  function lookup(kind: string, find: () => Promise<unknown>) {
    const prisma = {
      externalMessage: {
        findFirst: async () => ({ kind, externalConversation: { externalKey: "install-1:C-1" } }),
      },
    };
    const channels = { find: vi.fn(find) };
    const channel = currentChatChannel(prisma as never, channels as never, bot, "thread-1");
    return { channel, channels };
  }

  it("names the channel a thread is in", async () => {
    const { channel, channels } = lookup("follow_up", async () => ({ id: "C-1", name: "design" }));
    await expect(channel).resolves.toEqual({ id: "C-1", name: "design" });
    expect(channels.find).toHaveBeenCalledWith(bot, "C-1");
  });

  it("looks nothing up for a direct chat, and goes on when the lookup fails", async () => {
    const direct = lookup("direct", async () => null);
    await expect(direct.channel).resolves.toBeNull();
    expect(direct.channels.find).not.toHaveBeenCalled();
    const failing = lookup("mention", async () => {
      throw new Error("offline");
    });
    await expect(failing.channel).resolves.toBeNull();
  });
});
