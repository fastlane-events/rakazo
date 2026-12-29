import { createHmac } from "node:crypto";
import { createSlackAdapter } from "@chat-adapter/slack";
import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { ChatSdkMessagingSurface } from "../../../messaging/chat-sdk-surface.js";
import { toTeamChatInbound } from "../../../messaging/team-chat/team-chat-messaging.js";
import { enrichSlackTeamRoom, slackSentAsPerson } from "./slack-messaging.js";

const signingSecret = "test-slack-signing-secret";

/** Delivers one signed channel message through the real Slack adapter; `users.info` is stubbed. */
async function receive(event: Record<string, unknown>, account: Record<string, unknown> | null) {
  const adapter = createSlackAdapter({
    botToken: "xoxb-fake",
    botUserId: "UBOT",
    signingSecret,
    webClientOptions: {
      retryConfig: { retries: 0 },
      adapter: async (config) => ({
        data: account ? { ok: true, user: account } : { ok: false, error: "user_not_found" },
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        request: { path: "/api/users.info" },
      }),
    },
  });
  const surface = new ChatSdkMessagingSurface([
    {
      provider: "slack",
      capabilities: { direct: true, groups: true, receipt: "reaction" },
      adapter,
      enrichTeamRoom: enrichSlackTeamRoom,
      sentAsPerson: (raw) => slackSentAsPerson(adapter, raw),
    },
  ]);
  const events: MessagingInboundMessage[] = [];
  surface.onInbound(async (inbound) => {
    if (inbound.type === "message") events.push(inbound);
  });
  const body = JSON.stringify({
    type: "event_callback",
    team_id: "TTEST",
    event_id: "EvTEST",
    authorizations: [{ user_id: "UBOT", is_bot: true }],
    event: {
      type: "message",
      channel_type: "channel",
      channel: "CTEST",
      text: "Read the recap",
      ts: "1700000000.000002",
      thread_ts: "1700000000.000001",
      ...event,
    },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  try {
    await surface.handleWebhook(
      "slack",
      new Request("https://rakazo.test/api/v1/messaging/webhook/slack", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": `v0=${signature}`,
        },
        body,
      }),
    );
  } finally {
    await surface.shutdown();
  }
  expect(events).toHaveLength(1);
  return toTeamChatInbound(events[0]!)!;
}

describe("Slack messages an app posts as a person", () => {
  const person = { name: "ada", real_name: "Ada", is_bot: false };

  it("are told apart, and still marked as sent by an app", async () => {
    expect(await receive({ user: "UADA", bot_id: "BAPP" }, person)).toMatchObject({
      senderId: "UADA",
      senderIsBot: true,
      sentAsPerson: true,
    });
  });

  it.each([
    ["a bot's own account", { user: "UOTHER", bot_id: "BOTHER" }, { ...person, is_bot: true }],
    ["a bot without an account", { subtype: "bot_message", bot_id: "BHOOK" }, null],
    ["Slackbot", { user: "USLACKBOT", bot_id: "B01" }, person],
    ["an account Slack cannot look up", { user: "UGONE", bot_id: "BAPP" }, null],
  ])("are not claimed for %s", async (_name, event, account) => {
    const message = await receive(event, account);
    expect(message.senderIsBot).toBe(true);
    expect(message.sentAsPerson).toBeUndefined();
  });

  it("leaves a message the person typed alone", async () => {
    const message = await receive({ user: "UADA" }, person);
    expect(message.senderIsBot).toBeFalsy();
    expect(message.sentAsPerson).toBeUndefined();
  });
});
