import { ClientError } from "@rakazo/core";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import type { Prisma } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";
import { requireSpaceOwner } from "../spaces/space-members.js";

/** Tools whose card only one person may approve; see run-tools-join-slack and run-tools-chat-channels. */
const OWNER_ONLY_TOOLS = new Set(["join_slack", "set_channel_behavior"]);

/**
 * Some cards are for one person to approve: adding a bot to a chat workspace is for a space owner,
 * and how a bot behaves in a channel is for the member who linked that channel, as in Settings.
 * Anyone else who approves is refused, and the whole answer rolls back; anyone who can answer may
 * still turn it down. The approved call acts as the person who approved, so their id goes on the
 * request it replays; the replay finds the effect by its key, which follows the request.
 */
export async function approveOwnerOnlyEffect(
  tx: Prisma.TransactionClient,
  effect: { id: string; kind: string; request: Prisma.JsonValue },
  decided: "approved" | "denied",
  input: { spaceId: string; runId: string; answeredByUserId: string },
): Promise<void> {
  if (!OWNER_ONLY_TOOLS.has(effect.kind) || decided !== "approved") return;
  const request = readJsonColumn(
    JsonObject,
    effect.request,
    { table: "external_effects", column: "request", id: effect.id },
    "reject",
  );
  if (effect.kind === "join_slack")
    await requireSpaceOwner(tx, { spaceId: input.spaceId, userId: input.answeredByUserId });
  else await requireChannelLinker(tx, request.externalConversationId, input);
  const approved = { ...request, approvedByUserId: input.answeredByUserId };
  await tx.externalEffect.update({
    where: { id: effect.id },
    data: {
      request: approved as Prisma.InputJsonObject,
      idempotencyKey: approvalEffectKey(input.runId, effect.kind, approved),
    },
  });
}

async function requireChannelLinker(
  tx: Prisma.TransactionClient,
  externalConversationId: unknown,
  input: { spaceId: string; answeredByUserId: string },
): Promise<void> {
  const linked =
    typeof externalConversationId === "string" &&
    (await tx.externalConversation.findFirst({
      where: {
        id: externalConversationId,
        spaceId: input.spaceId,
        userId: input.answeredByUserId,
      },
      select: { id: true },
    }));
  if (!linked)
    throw new ClientError(
      "FORBIDDEN",
      "Only the person who connected this chat can change how the agent behaves there.",
    );
}
