import { ClientError, toolRequiresExplicitApproval, toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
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
    const give = vi.fn(async () => undefined);
    const { ctx, call } = fake({ approvedByUserId: "owner-1" }, { give, preview: vi.fn() });
    await expect(joinSlackTools.join_slack!(ctx, call)).resolves.toMatchObject({
      added: true,
      invite: "/invite @Supply",
    });
    expect(give).toHaveBeenCalledWith({ userId: "owner-1", spaceId: "space-1" }, "bot-1");
  });

  it("refuses before the card when the bot cannot be added", async () => {
    await expect(prepareJoinSlack(fake({}).ctx)).resolves.toEqual({
      error: "This server can't add agents to Slack.",
    });
    const preview = vi.fn(async () => {
      throw new ClientError(
        "UNPROCESSABLE_CONTENT",
        "Connect this space to the Slack workspace first",
      );
    });
    await expect(prepareJoinSlack(fake({}, { preview, give: vi.fn() }).ctx)).resolves.toEqual({
      error: "Connect this space to the Slack workspace first",
    });
  });
});
