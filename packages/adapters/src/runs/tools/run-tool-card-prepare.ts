import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import type { RunContext } from "../assembly/run-context.js";
import type { ToolRequest } from "./run-tool-request.js";
import { prepareSetChannel } from "./run-tools-chat-channels.js";
import { prepareJoinSlack } from "./run-tools-join-slack.js";
import { preparePlaceCall } from "./run-tools-phone-calls.js";

/** Tools whose request is settled before their card, which an approval then replays as stored. */
export const CARD_PREPARED_TOOLS: ReadonlySet<string> = new Set([
  "place_call",
  "join_slack",
  "set_channel_behavior",
]);

export async function prepareCardTool(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
  request: ToolRequest,
): Promise<
  { args: Record<string, unknown>; summary: FleetCardSummary | undefined } | { error: string }
> {
  if (name === "place_call") return preparePlaceCall(ctx, args);
  if (name === "join_slack") return prepareJoinSlack(ctx, args);
  const prepared = await prepareSetChannel(ctx, args);
  if ("error" in prepared) return prepared;
  request.heldForApproval = prepared.heldForApproval;
  request.settingsChange = true;
  return prepared;
}
