import { ClientError, toolRequiresExplicitApproval, toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import { refusalCode } from "../turn/tool-refusal.js";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";
import { joinSlackTools, prepareJoinSlack } from "./run-tools-join-slack.js";

function fake(request: Record<string, unknown> | undefined, ownApps?: object) {
  const ctx = {
    deps: { messaging: ownApps ? { ownAgents: ownApps } : {} },
    bot: { id: "bot-1", spaceId: "space-1", name: "Supply" },
    run: { userId: "owner-1" },
  } as never;
  const call = {
    applied: request ? { effect: { request } } : undefined,
    finish: async (result: unknown) => result,
  } as never;
  return { ctx, call };
}

describe("join_slack", () => {
  it("always needs a person, and is offered only where this server can add agents", () => {
    expect(toolRequiresExplicitApproval("join_slack")).toBe(true);
    expect(toolResultTaintsRun("join_slack")).toBe(false);
    const offered = (options: { joinSlack?: boolean; trigger?: string }) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        trigger: "user",
        ...options,
      }).some((tool) => tool.name === "join_slack");
    expect(offered({ joinSlack: true })).toBe(true);
    expect(offered({})).toBe(false);
    expect(offered({ joinSlack: true, trigger: "routine" })).toBe(false);
  });

  it("does nothing without a space owner's approval on the call", async () => {
    const give = vi.fn();
    for (const request of [undefined, {}, { approvedByUserId: "" }]) {
      const { ctx, call } = fake(request, { give, preview: vi.fn() });
      await expect(joinSlackTools.join_slack!(ctx, call)).resolves.toMatchObject({
        error: expect.stringContaining("Nothing was changed"),
      });
    }
    expect(give).not.toHaveBeenCalled();
  });

  it("adds the bot as the approving owner and says how to invite it", async () => {
    const give = vi.fn(async () => ({ handle: "supply2" }));
    const { ctx, call } = fake(
      { approvedByUserId: "owner-1", name: "Supply", description: "Ask me about stock." },
      { give, preview: vi.fn() },
    );
    await expect(joinSlackTools.join_slack!(ctx, call)).resolves.toMatchObject({
      added: true,
      handle: "@supply2",
      invite: "/invite @supply2",
    });
    expect(give).toHaveBeenCalledWith({ userId: "owner-1", spaceId: "space-1" }, "bot-1", {
      name: "Supply",
      description: "Ask me about stock.",
    });
  });

  it("refuses before the card when the bot cannot be added", async () => {
    await expect(prepareJoinSlack(fake({}).ctx, {})).resolves.toEqual({
      error: "This server can't add agents to Slack.",
    });
    const preview = vi.fn(async () => {
      throw new ClientError(
        "UNPROCESSABLE_CONTENT",
        "Connect this space to the Slack workspace first",
      );
    });
    await expect(prepareJoinSlack(fake({}, { preview, give: vi.fn() }).ctx, {})).resolves.toEqual({
      error: "Connect this space to the Slack workspace first",
    });
  });

  it("hands over the connect link instead of a card when Slack isn't connected", async () => {
    const connectUrl = "https://slack.com/oauth/v2/authorize?state=fake";
    const preview = vi.fn(async () => ({ connectUrl }));
    const result = await prepareJoinSlack(fake({}, { preview, give: vi.fn() }).ctx, {});
    expect(result).toMatchObject({ error: expect.any(String), connect_url: connectUrl });
    expect(refusalCode(result)).toBe("join_slack_not_connected");
  });

  it("puts the name, description and channels it asked for on the one card", async () => {
    const preview = vi.fn(async () => ({ botName: "Supply (Stock)", workspaceName: "Example" }));
    const args = { name: "@Supply", description: "Ask me about stock.", channels: ["design"] };
    await expect(
      prepareJoinSlack(fake({}, { preview, give: vi.fn() }).ctx, args),
    ).resolves.toMatchObject({
      args: { name: "Supply", description: "Ask me about stock.", channels: ["design"] },
      summary: {
        title: "Add Supply to Slack as its own agent?",
        lines: expect.arrayContaining(["Description: Ask me about stock.", "Joins #design."]),
      },
    });
  });

  it("joins the approved channels and stays added when one of them fails", async () => {
    const { ctx, call } = fake(
      { approvedByUserId: "owner-1", channels: ["#design", "secret", "broken"] },
      { give: vi.fn(async () => ({ handle: "supply" })), preview: vi.fn() },
    );
    const channel = (name: string, isPrivate: boolean) => ({ name, isPrivate, isMember: false });
    (ctx as { deps: { messaging: object } }).deps.messaging = {
      ...(ctx as { deps: { messaging: object } }).deps.messaging,
      channels: {
        find: async (_bot: unknown, name: string) => {
          if (name === "broken") throw new Error("ratelimited");
          return channel(name.replace("#", ""), name === "secret");
        },
        join: async () => "joined",
      },
    };
    await expect(joinSlackTools.join_slack!(ctx, call)).resolves.toMatchObject({
      added: true,
      channels: [
        { channel: "#design", result: { joined: true } },
        { channel: "#secret", result: { error: expect.stringContaining("/invite @supply") } },
        { channel: "#broken", result: { error: expect.any(String) } },
      ],
    });
  });
});
