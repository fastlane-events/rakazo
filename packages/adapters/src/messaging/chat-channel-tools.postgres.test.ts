import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SlackInstallProvider } from "../providers/messaging/slack/slack-install-provider.js";
import { chatChannelTools, prepareSetChannel } from "../runs/tools/run-tools-chat-channels.js";
import { fakeCleanupJobs } from "../secrets/secret-cleanup.test-support.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { InstalledBotChannels } from "./installed-bot-channels.js";
import { MessagingInstallations } from "./messaging-installations.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

const CHANNELS = [
  { id: "C-DESIGN", name: "design", is_private: false, is_member: false },
  { id: "C-OPS", name: "ops", is_private: false, is_member: true },
  { id: "G-BOARD", name: "board", is_private: true, is_member: false },
];

describePostgres("chat channel tools (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let channels: InstalledBotChannels;
  const actors: Actor[] = [];
  const bots: string[] = [];
  const seal = new EncryptedSecretStore("fake-test-encryption-key");
  let joinScope = false;
  const slack = vi.fn<typeof fetch>(async (input, init) => {
    const method = String(input).replace("https://slack.com/api/", "");
    const form = init?.body instanceof URLSearchParams ? init.body : undefined;
    switch (method) {
      case "oauth.v2.access":
        return Response.json({
          ok: true,
          access_token: "fake-deployment-token",
          team: { id: "T-CHANNELS", name: "Example workspace" },
          authed_user: { id: "U-OWNER" },
        });
      case "conversations.list":
        // Two pages, so the search follows Slack's cursor.
        return form?.get("cursor")
          ? Response.json({ ok: true, channels: CHANNELS.slice(1) })
          : Response.json({
              ok: true,
              channels: CHANNELS.slice(0, 1),
              response_metadata: { next_cursor: "page-2" },
            });
      case "conversations.join":
        return Response.json(joinScope ? { ok: true } : { ok: false, error: "missing_scope" });
      default:
        return Response.json({ ok: false, error: "unknown_method" });
    }
  });
  const calls = (method: string) =>
    slack.mock.calls.filter(([input]) => String(input).endsWith(`/${method}`));

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    for (let i = 0; i < 2; i++) {
      const ids = await runAsSystem("chat channel fixtures", () =>
        provisionMessagingIdentity(prisma, { provider: "channel-test", address: `fake-${i}` }),
      );
      actors.push({
        spaceId: ids.spaceId,
        userId: ids.userId,
        email: "fake@example.test",
        isDeploymentOwner: false,
      });
      bots.push(ids.botId);
    }
    const provider = new SlackInstallProvider(
      {
        clientId: "fake-client",
        clientSecret: "fake-client-secret",
        signingSecret: "fake-signing-secret",
        redirectUri: "https://app.example.test/callback",
      },
      slack,
    );
    const installations = new MessagingInstallations(
      prisma,
      seal,
      provider,
      fakeCleanupJobs().jobs,
      seal,
    );
    channels = new InstalledBotChannels(installations, provider);
    const state = await runAsTenant(
      actors[0]!,
      async () =>
        new URL(await installations.start(actors[0]!, bots[0]!)).searchParams.get("state")!,
    );
    await installations.complete(actors[0]!, state, "code");
  });
  afterAll(async () => {
    if (prisma)
      for (const actor of actors) {
        await asSystem(prisma).organization.deleteMany({ where: { id: actor.spaceId } });
        await asSystem(prisma).user.deleteMany({ where: { id: actor.userId } });
      }
    await close?.();
  });

  async function chat(botIndex: number, from: { userId: string; ownerStarted: boolean }) {
    const bot = await asSystem(prisma).bot.findUniqueOrThrow({
      where: { id: bots[botIndex]! },
      select: { id: true, spaceId: true, userId: true, name: true },
    });
    return {
      bot,
      ctx: {
        deps: { prisma: asSystem(prisma), messaging: { channels } },
        bot,
        run: { userId: from.userId },
        source: { ownerStartedRun: from.ownerStarted },
      } as never,
    };
  }
  const call = (args: Record<string, unknown>, approved?: Record<string, unknown>) =>
    ({
      args,
      applied: approved ? { effect: { request: approved } } : undefined,
      finish: async (result: unknown) => result,
    }) as never;
  const design = () =>
    asSystem(prisma).externalConversation.findFirstOrThrow({
      where: { botId: bots[0]!, displayName: "design" },
    });

  it("joins a public channel by name, and says how to add it to a private one", async () => {
    const { ctx, bot } = await chat(0, { userId: actors[0]!.userId, ownerStarted: true });
    const join = (channel: string) =>
      chatChannelTools.join_channel!(ctx, call({ channel })) as Promise<Record<string, unknown>>;

    // A connection made before channels:join was asked for says to reconnect, or to invite.
    await expect(join("#design")).resolves.toMatchObject({
      error: expect.stringContaining("Reconnect it in Settings"),
    });
    joinScope = true;
    await expect(join("#Design")).resolves.toMatchObject({ joined: true, channel: "#design" });
    expect(calls("conversations.join").at(-1)![1]!.body!.toString()).toBe("channel=C-DESIGN");

    const joins = calls("conversations.join").length;
    await expect(join("ops")).resolves.toMatchObject({ joined: true, already: true });
    await expect(join("#board")).resolves.toMatchObject({
      error: `#board is private, so I can't join it myself: ask someone in #board to type /invite @${bot.name} there.`,
    });
    await expect(join("#nowhere")).resolves.toMatchObject({
      error: expect.stringContaining("I can't see #nowhere"),
    });
    expect(calls("conversations.join")).toHaveLength(joins);

    // A bot that is in no workspace has no channels to join.
    const other = await chat(1, { userId: actors[1]!.userId, ownerStarted: true });
    await expect(
      chatChannelTools.join_channel!(other.ctx, call({ channel: "#design" })),
    ).resolves.toMatchObject({ error: expect.stringContaining("I can't see #design") });
  });

  it("lets the member who linked the channel set it by asking, with no card", async () => {
    const { ctx } = await chat(0, { userId: actors[0]!.userId, ownerStarted: true });
    const prepared = await prepareSetChannel(ctx, {
      channel: "#design",
      replies: "mentions_only",
      instructions: "A ✅ from Killian means approved.",
    });
    if ("error" in prepared) throw new Error(prepared.error);
    expect(prepared).toMatchObject({ heldForApproval: false, summary: undefined });
    await expect(
      chatChannelTools.set_channel_behavior!(ctx, call(prepared.args)),
    ).resolves.toMatchObject({
      saved: true,
      channel: "#design",
      replies: "only when mentioned",
      instructions: "A ✅ from Killian means approved.",
    });
    await expect(design()).resolves.toMatchObject({
      teamChatAmbientEnabled: false,
      teamChatRules: "A ✅ from Killian means approved.",
      externalKey: expect.stringMatching(/:C-DESIGN$/),
    });

    // Later instructions add to the room's; clearing starts over.
    const more = await prepareSetChannel(ctx, {
      channel: "design",
      instructions: "Post a summary on Fridays.",
    });
    if ("error" in more) throw new Error(more.error);
    await chatChannelTools.set_channel_behavior!(ctx, call(more.args));
    await expect(design()).resolves.toMatchObject({
      teamChatAmbientEnabled: false,
      teamChatRules: "A ✅ from Killian means approved.\nPost a summary on Fridays.",
    });
    const fresh = await prepareSetChannel(ctx, {
      channel: "design",
      replies: "every_message",
      clear_instructions: true,
    });
    if ("error" in fresh) throw new Error(fresh.error);
    await chatChannelTools.set_channel_behavior!(ctx, call(fresh.args));
    await expect(design()).resolves.toMatchObject({
      teamChatAmbientEnabled: true,
      teamChatRules: null,
    });
  });

  it("holds anyone else's request on a card only the linking member's approval applies", async () => {
    // A Slack message from someone else runs as the bot's owner, but not as owner-started.
    const { ctx, bot } = await chat(0, { userId: actors[0]!.userId, ownerStarted: false });
    const before = await design();
    const prepared = await prepareSetChannel(ctx, {
      channel: "#design",
      replies: "mentions_only",
    });
    if ("error" in prepared) throw new Error(prepared.error);
    expect(prepared).toMatchObject({
      heldForApproval: true,
      summary: {
        title: `Change how ${bot.name} works in #design?`,
        lines: [
          `${bot.name} will reply to only when mentioned in #design.`,
          "Only the person who connected this chat can approve this.",
        ],
        onceOnly: true,
      },
    });
    const set = (approved?: Record<string, unknown>) =>
      chatChannelTools.set_channel_behavior!(ctx, call(prepared.args, approved)) as Promise<
        Record<string, unknown>
      >;

    // Without an approval, or with one from someone else, nothing changes.
    await expect(set(prepared.args)).resolves.toMatchObject({
      error: expect.stringContaining("Nothing was changed"),
    });
    await expect(
      set({ ...prepared.args, approvedByUserId: actors[1]!.userId }),
    ).resolves.toMatchObject({ error: expect.stringContaining("Nothing was changed") });
    await expect(design()).resolves.toMatchObject({
      teamChatAmbientEnabled: before.teamChatAmbientEnabled,
    });

    // The linking member's approval applies it.
    await expect(
      set({ ...prepared.args, approvedByUserId: actors[0]!.userId }),
    ).resolves.toMatchObject({ saved: true, replies: "only when mentioned" });
    await expect(design()).resolves.toMatchObject({ teamChatAmbientEnabled: false });
  });

  it("refuses a request that says nothing to change", async () => {
    const { ctx } = await chat(0, { userId: actors[0]!.userId, ownerStarted: true });
    await expect(prepareSetChannel(ctx, { channel: "#design" })).resolves.toEqual({
      error: "Say how to reply there, or give instructions for the room.",
    });
  });
});
