import type { ExternalConversationPolicy } from "@rakazo/contracts";
import { AutomatedSenderPoliciesSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";

interface TeamChatChannel {
  id: string;
  /** The linking member: only they change how the bot behaves there. */
  userId: string;
  policy: ExternalConversationPolicy;
}

/**
 * The conversation a bot keeps for a chat channel, made now when nobody has written there yet,
 * the way its first message would make it, so its settings can be set before then.
 */
export async function openTeamChatChannel(
  prisma: PrismaClient,
  input: {
    provider: string;
    workspaceId: string;
    externalKey: string;
    conversationId: string;
    name: string;
    bot: { id: string; spaceId: string; userId: string };
  },
): Promise<TeamChatChannel> {
  const { bot } = input;
  const row = await prisma.externalConversation.upsert({
    where: {
      provider_workspaceId_externalKey: {
        provider: input.provider,
        workspaceId: input.workspaceId,
        externalKey: input.externalKey,
      },
    },
    create: {
      provider: input.provider,
      workspaceId: input.workspaceId,
      externalKey: input.externalKey,
      conversationId: input.conversationId,
      displayName: input.name,
      spaceId: bot.spaceId,
      botId: bot.id,
      userId: bot.userId,
      thread: { create: { spaceId: bot.spaceId, userId: bot.userId } },
    },
    update: {},
    select: {
      id: true,
      spaceId: true,
      botId: true,
      userId: true,
      teamChatAmbientEnabled: true,
      teamChatRules: true,
      automatedSenderPolicies: true,
    },
  });
  if (row.botId !== bot.id || row.spaceId !== bot.spaceId)
    throw new ClientError("CONFLICT", `Another agent answers in #${input.name}.`);
  return {
    id: row.id,
    userId: row.userId,
    policy: {
      teamChatAmbientEnabled: row.teamChatAmbientEnabled,
      teamChatRules: row.teamChatRules,
      automatedSenderPolicies: AutomatedSenderPoliciesSchema.parse(row.automatedSenderPolicies),
    },
  };
}
