import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";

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
