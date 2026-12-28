import type { BotChatChannel } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { createThreadMessage, openTeamChatChannel } from "@rakazo/db";

/**
 * Keeps what a bot posted in a channel in that channel's conversation, and marks the thread as one
 * it takes part in, so people's replies there reach it without a mention.
 */
export async function recordOwnPost(
  prisma: PrismaClient,
  input: {
    bot: { id: string; name: string; spaceId: string; userId: string };
    channel: BotChatChannel;
    messageId: string;
    thread: string;
    text: string;
  },
): Promise<void> {
  const { bot, channel, messageId } = input;
  const conversation = await openTeamChatChannel(prisma, {
    provider: channel.provider,
    workspaceId: channel.workspaceId,
    externalKey: `${channel.installationId}:${channel.id}`,
    conversationId: `${channel.provider}~${channel.installationId}:${channel.id}:`,
    name: channel.name,
    bot,
  });
  const { id: threadId } = await prisma.thread.findUniqueOrThrow({
    where: { externalConversationId: conversation.id },
    select: { id: true },
  });
  const message = await createThreadMessage(prisma, {
    threadId,
    role: "bot",
    botId: bot.id,
    blocks: [{ kind: "text", text: input.text }],
    clientNonce: `own-post:${messageId}`,
  });
  await prisma.externalMessage.create({
    data: {
      externalConversationId: conversation.id,
      providerEventId: `${channel.workspaceId}:${messageId}`,
      kind: "follow_up",
      senderId: bot.id,
      senderName: bot.name,
      senderIsBot: true,
      content: input.text,
      replyThreadId: input.thread,
      status: "delivered",
      engagementReason: "own_post",
      threadMessageId: message.id,
    },
  });
}
