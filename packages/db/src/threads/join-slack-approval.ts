import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import type { Prisma } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";
import { requireSpaceOwner } from "../spaces/space-members.js";

/** The tool whose approval only a space owner may give; see run-tools-join-slack. */
const JOIN_SLACK_TOOL = "join_slack";

/**
 * Adding a bot to a chat workspace as its own agent is for a space owner to approve: anyone else
 * who answers its card is refused, and the whole answer rolls back. Anyone who can answer may
 * still turn it down. The approved call acts as the owner who approved it, so their id goes on
 * the request it replays; the replay finds the effect by its key, which follows the request.
 */
export async function approveJoinSlack(
  tx: Prisma.TransactionClient,
  effect: { id: string; kind: string; request: Prisma.JsonValue },
  decided: "approved" | "denied",
  input: { spaceId: string; runId: string; answeredByUserId: string },
): Promise<void> {
  if (effect.kind !== JOIN_SLACK_TOOL || decided !== "approved") return;
  await requireSpaceOwner(tx, { spaceId: input.spaceId, userId: input.answeredByUserId });
  const request = readJsonColumn(
    JsonObject,
    effect.request,
    { table: "external_effects", column: "request", id: effect.id },
    "reject",
  );
  const approved = { ...request, approvedByUserId: input.answeredByUserId };
  await tx.externalEffect.update({
    where: { id: effect.id },
    data: {
      request: approved as Prisma.InputJsonObject,
      idempotencyKey: approvalEffectKey(input.runId, JOIN_SLACK_TOOL, approved),
    },
  });
}
