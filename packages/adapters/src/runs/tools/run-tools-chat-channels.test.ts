import { toolRequiresApproval, toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { isDeferredTool } from "../../tools/builtin-tool-bridge.js";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";

const CHANNEL_TOOLS = ["join_channel", "set_channel_behavior"];
const MEMBER_TOOLS = [
  "read_channel",
  "open_channel_file",
  "post_to_channel",
  "message_colleague",
  "report_back",
];

describe("chat channel tools", () => {
  it("are offered to people talking to the bot where channels can be found", () => {
    const offered = (options: { chatChannels?: boolean; ownChat?: boolean; trigger?: string }) =>
      selectBuiltinToolsForRun({
        graphicalToolsAllowed: false,
        groupId: null,
        semanticMemoryEnabled: false,
        messagingChannelRun: false,
        trigger: "user",
        ...options,
      })
        .map((tool) => tool.name)
        .filter((name) => [...CHANNEL_TOOLS, ...MEMBER_TOOLS].includes(name));
    expect(offered({ chatChannels: true })).toEqual(CHANNEL_TOOLS);
    expect(offered({ chatChannels: true, trigger: "messaging" })).toEqual(CHANNEL_TOOLS);
    expect(offered({})).toEqual([]);
    expect(offered({ chatChannels: true, trigger: "routine" })).toEqual([]);
    // In the workspace itself, scheduled work and a colleague's answer coming back use them too.
    for (const trigger of ["routine", "webhook"])
      expect(offered({ chatChannels: true, ownChat: true, trigger })).toEqual(MEMBER_TOOLS);
    expect(offered({ chatChannels: true, ownChat: true })).toEqual([
      ...CHANNEL_TOOLS,
      ...MEMBER_TOOLS,
    ]);
  });

  it("lists what a member can do up front, not behind a tool search", () => {
    for (const name of MEMBER_TOOLS) expect(isDeferredTool(name)).toBe(false);
  });

  it("treats what people wrote in a channel as outside text", () => {
    expect(toolResultTaintsRun("read_channel")).toBe(true);
    expect(toolResultTaintsRun("open_channel_file")).toBe(true);
    expect(toolResultTaintsRun("post_to_channel")).toBe(false);
  });

  it("need no card of their own; a channel change asks only when someone else wants it", () => {
    expect(toolRequiresApproval("join_channel", false)).toBe(false);
    expect(toolRequiresApproval("set_channel_behavior", false)).toBe(false);
    expect(toolResultTaintsRun("join_channel")).toBe(false);
    expect(toolResultTaintsRun("set_channel_behavior")).toBe(false);
  });
});
