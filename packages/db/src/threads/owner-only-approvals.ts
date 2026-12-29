import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import type { Prisma } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";
import { requireSpaceOwner } from "../spaces/space-members.js";

/** Tools whose approved call acts as the approver; see run-tools-join-slack and run-tools-chat-channels. */
const APPROVER_TOOLS = new Set(["join_slack", "set_channel_behavior"]);

/**
 * Adding a bot to a chat workspace is for a space owner to approve, as in Settings: anyone else who
 * approves is refused, and the whole answer rolls back; anyone who can answer may still turn it
 * down. How a bot behaves in a channel is for anyone in the space. The approved call acts as the person who approved, so their id goes on the
 * request it replays; the replay finds the effect by its key, which follows the request.
 */
export async function approveOwnerOnlyEffect(
  tx: Prisma.TransactionClient,
  effect: { id: string; kind: string; request: Prisma.JsonValue },
  decided: "approved" | "denied",
  input: { spaceId: string; runId: string; answeredByUserId: string },
): Promise<void> {
  if (!APPROVER_TOOLS.has(effect.kind) || decided !== "approved") return;
  const request = readJsonColumn(
    JsonObject,
    effect.request,
    { table: "external_effects", column: "request", id: effect.id },
    "reject",
  );
  if (effect.kind === "join_slack")
    await requireSpaceOwner(tx, { spaceId: input.spaceId, userId: input.answeredByUserId });
  const approved = { ...request, approvedByUserId: input.answeredByUserId };
  await tx.externalEffect.update({
    where: { id: effect.id },
    data: {
      request: approved as Prisma.InputJsonObject,
      idempotencyKey: approvalEffectKey(input.runId, effect.kind, approved),
    },
  });
}
