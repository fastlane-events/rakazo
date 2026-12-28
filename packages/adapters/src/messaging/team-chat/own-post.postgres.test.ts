import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ownChatProviders } from "../own-chat-apps.js";
import { recordOwnPost } from "./own-post.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

describePostgres("a bot as a member of a chat workspace (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  const address = `own-post-${randomUUID()}@example.test`;

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    system = asSystem(db.prisma);
    identity = await runAsSystem("own-post fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
  });
  afterAll(async () => {
    if (identity) {
      await system.messagingIdentity.deleteMany({ where: { address } });
      await system.organization.deleteMany({ where: { id: identity.spaceId } });
      await system.user.deleteMany({ where: { id: identity.userId } });
    }
    await db?.prisma.$disconnect();
    await db?.pool.end();
  });

  it("knows the workspaces it is in once it has joined", async () => {
    const bot = { id: identity.botId, spaceId: identity.spaceId };
    await expect(ownChatProviders(system, bot)).resolves.toEqual([]);
    await system.messagingInstallation.create({
      data: {
        provider: "slack",
        workspaceId: `T-${identity.botId}`,
        workspaceName: "Northwind",
        ciphertext: "unused",
        appKey: identity.botId,
        botId: identity.botId,
        spaceId: identity.spaceId,
        userId: identity.userId,
      },
    });
    await expect(ownChatProviders(system, bot)).resolves.toEqual(["slack"]);
  });

  it("remembers its post and takes part in the post's thread", async () => {
    const workspaceId = `T-${identity.botId}`;
    await runAsSystem("own post", () =>
      recordOwnPost(system, {
        bot: {
          id: identity.botId,
          name: "Marketing",
          spaceId: identity.spaceId,
          userId: identity.userId,
        },
        channel: {
          provider: "slack",
          workspaceId,
          installationId: "install-1",
          id: "C-1",
          name: "design",
          isPrivate: false,
          isMember: true,
        },
        messageId: "1700000009.000000",
        thread: "1700000009.000000",
        text: "New draft",
      }),
    );
    const posted = await system.externalMessage.findFirstOrThrow({
      where: { externalConversation: { workspaceId, botId: identity.botId } },
      include: { threadMessage: { select: { role: true } } },
    });
    // The same shape the bridge looks for when someone replies there without a mention.
    expect(posted).toMatchObject({
      providerEventId: `${workspaceId}:1700000009.000000`,
      replyThreadId: "1700000009.000000",
      kind: "follow_up",
      status: "delivered",
      threadMessage: { role: "bot" },
    });
  });
});
