import { CARD_TITLE_ESCAPED_CHARACTERS, ClientError } from "@rakazo/core";
import type { FleetCardSummary } from "../../approvals/approval-ask.js";
import type { RunContext } from "../assembly/run-context.js";
import { refusal } from "../turn/tool-refusal.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";

/** The space owner who approved the card, written onto the stored request when they did. */
const JOIN_SLACK_APPROVER = "approvedByUserId";

/** Checks the bot can be added before its card, so the card says exactly what will happen. */
export async function prepareJoinSlack(
  ctx: RunContext,
): Promise<{ args: Record<string, never>; summary: FleetCardSummary } | { error: string }> {
  const ownApps = ctx.deps.messaging?.ownAgents;
  if (!ownApps) return refusal("join_slack_unavailable", "This server can't add agents to Slack.");
  try {
    const { botName, workspaceName } = await ownApps.preview(
      ctx.bot.spaceId,
      ctx.bot.id,
      ctx.run.userId,
    );
    return { args: {}, summary: joinSlackCard(botName, workspaceName) };
  } catch (error) {
    if (error instanceof ClientError) return refusal("join_slack_refused", error.message);
    throw error;
  }
}

function joinSlackCard(botName: string, workspaceName: string): FleetCardSummary {
  const escaped = botName.replace(new RegExp(CARD_TITLE_ESCAPED_CHARACTERS, "g"), "\\$&");
  return {
    title: `Add ${escaped} to Slack as its own agent?`,
    lines: [
      `${botName} will join the ${workspaceName} Slack as its own agent, with its own name and picture.`,
      `People can then message it directly and invite it to a channel with /invite @${botName}.`,
    ],
    onceOnly: true,
  };
}

function approver(call: ToolCall): string | undefined {
  const request = call.applied?.effect.request;
  const value =
    request && typeof request === "object" && !Array.isArray(request)
      ? (request as Record<string, unknown>)[JOIN_SLACK_APPROVER]
      : undefined;
  return typeof value === "string" && value ? value : undefined;
}

export const joinSlackTools: ToolHandlers = {
  async join_slack(ctx, call) {
    const ownApps = ctx.deps.messaging?.ownAgents;
    if (!ownApps) return call.finish({ error: "This server can't add agents to Slack." });
    // Only an approval a space owner gave records them; without one nothing is made.
    const approvedBy = approver(call);
    if (!approvedBy)
      return call.finish({
        error: "A space owner has to approve this on its card first. Nothing was changed.",
      });
    try {
      await ownApps.give({ userId: approvedBy, spaceId: ctx.bot.spaceId }, ctx.bot.id);
    } catch (error) {
      if (error instanceof ClientError) return call.finish({ error: error.message });
      throw error;
    }
    return call.finish({
      added: true,
      invite: `/invite @${ctx.bot.name}`,
      next: "Tell them you are now in Slack as your own agent, and that they can message you directly or add you to a channel with the invite command.",
    });
  },
};
