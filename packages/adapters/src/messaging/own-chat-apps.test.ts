import { describe, expect, it } from "vitest";
import { withoutPersonalChatApps } from "./own-chat-apps.js";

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
