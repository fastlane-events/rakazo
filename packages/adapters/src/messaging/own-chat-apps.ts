import type { MessagingBotChannels } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/** Apps through which a person's own account acts in a chat workspace, by chat provider. */
const PERSONAL_APPS: Readonly<Record<string, RegExp>> = {
  slack: /^slack([_-]?(bot|user|v\d+))?$/,
};

/** Whether a connection is a person's own account in some chat app. */
export function isPersonalChatApp(connection: { provider: string }): boolean {
  return withoutPersonalChatApps([connection], Object.keys(PERSONAL_APPS)).length === 0;
}

/** Chat workspaces the bot is a member of itself. */
export async function ownChatProviders(
  prisma: PrismaClient,
  bot: { id: string; spaceId: string },
): Promise<string[]> {
  const rows = await runAsSystem("find the chat workspaces a bot is in", () =>
    prisma.messagingInstallation.findMany({
      where: { botId: bot.id, spaceId: bot.spaceId },
      select: { provider: true },
    }),
  );
  return [...new Set(rows.map(({ provider }) => provider))];
}

/**
 * The channel this chat is in, by name. Chat apps send only its id, so the name is looked up; null
 * outside a channel, or when the lookup fails, since a run goes on without it.
 */
export async function currentChatChannel(
  prisma: PrismaClient,
  channels: MessagingBotChannels,
  bot: { id: string; spaceId: string },
  threadId: string,
): Promise<{ id: string; name: string } | null> {
  const latest = await prisma.externalMessage.findFirst({
    where: { externalConversation: { thread: { id: threadId } } },
    orderBy: { createdAt: "desc" },
    select: { kind: true, externalConversation: { select: { externalKey: true } } },
  });
  const [installation, id] = latest?.externalConversation.externalKey.split(":") ?? [];
  if (!installation || !id || latest?.kind === "direct") return null;
  try {
    const channel = await channels.find(bot, id);
    return channel && { id: channel.id, name: channel.name };
  } catch (error) {
    getLogger().warn("the chat's channel name was not found", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Leaves out people's own accounts for chat apps the bot is in itself: there it acts as itself,
 * and never through a person's connection.
 */
export function withoutPersonalChatApps<T extends { provider: string }>(
  connections: readonly T[],
  ownProviders: readonly string[],
): T[] {
  const personal = ownProviders.flatMap((provider) => PERSONAL_APPS[provider] ?? []);
  return connections.filter(
    ({ provider }) => !personal.some((app) => app.test(provider.trim().toLowerCase())),
  );
}
