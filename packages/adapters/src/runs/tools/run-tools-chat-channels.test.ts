import { toolRequiresApproval, toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";

const CHANNEL_TOOLS = ["join_channel", "set_channel_behavior", "message_colleague", "report_back"];

describe("chat channel tools", () => {
  it("are offered to people talking to the bot where channels can be found", () => {
    const offered = (options: { chatChannels?: boolean; trigger?: string }) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        trigger: "user",
        ...options,
      })
        .map((tool) => tool.name)
        .filter((name) => CHANNEL_TOOLS.includes(name));
    expect(offered({ chatChannels: true })).toEqual(CHANNEL_TOOLS);
    expect(offered({ chatChannels: true, trigger: "messaging" })).toHaveLength(4);
    expect(offered({})).toEqual([]);
    expect(offered({ chatChannels: true, trigger: "routine" })).toEqual([]);
  });

  it("need no card of their own; a channel change asks only when someone else wants it", () => {
    expect(toolRequiresApproval("join_channel", false)).toBe(false);
    expect(toolRequiresApproval("set_channel_behavior", false)).toBe(false);
    expect(toolResultTaintsRun("join_channel")).toBe(false);
    expect(toolResultTaintsRun("set_channel_behavior")).toBe(false);
  });
});
