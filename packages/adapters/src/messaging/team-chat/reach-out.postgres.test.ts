import { randomUUID } from "node:crypto";
import type { MessagingSurface } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadMessage,
  provisionMessagingIdentity,
  runAsSystem,
  sendUserMessage as sendUserMessageTo,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { colleagueTools, prepareMessageColleague } from "../../runs/tools/run-tools-colleagues.js";
import { MessagingDelivery } from "../messaging-delivery.js";
import { openReachOuts, recordReachOut, reportReachOut } from "./reach-out.js";
import { TeamChat, teamChatAttachmentNonce } from "./team-chat.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

describePostgres("reaching out to a colleague (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  const address = `reach-out-${randomUUID()}@example.test`;
  const jobs = {
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
  };
  const events = {
    sendUserMessage: (input: Parameters<typeof sendUserMessageTo>[1]) =>
      sendUserMessageTo(system, input),
    notify: vi.fn(async () => undefined),
  };
  const teamChat = () => new TeamChat({ prisma: system, events, jobs });

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL!);
    system = asSystem(db.prisma);
    identity = await runAsSystem("reach-out fixture", () =>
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

  const row = (id: string) => system.externalMessage.findUniqueOrThrow({ where: { id } });

  /** A message as the API records it, with its run started. */
  async function receive(input: {
    kind: "mention" | "direct";
    externalKey: string;
    conversationId: string;
    replyThreadId: string | null;
    senderId: string;
    senderName: string;
    content: string;
    file?: string;
  }) {
    const { externalKey, conversationId, file, ...message } = input;
    const key = { provider: "slack", workspaceId: `T-${identity.botId}`, externalKey };
    const owner = { spaceId: identity.spaceId, userId: identity.userId };
    const conversation = await system.externalConversation.upsert({
      where: { provider_workspaceId_externalKey: key },
      create: {
        ...key,
        ...owner,
        conversationId,
        botId: identity.botId,
        thread: { create: owner },
      },
      update: { conversationId },
      include: { thread: { select: { id: true } } },
    });
    const { id } = await system.externalMessage.create({
      data: {
        ...message,
        externalConversationId: conversation.id,
        providerEventId: `Ev-${randomUUID()}`,
      },
    });
    if (file)
      await system.artifact.create({
        data: {
          spaceId: identity.spaceId,
          userId: identity.userId,
          botId: identity.botId,
          name: file,
          mimeType: "image/png",
          size: 3,
          hash: "hash",
          storageKey: `stored-${file}`,
          clientNonce: teamChatAttachmentNonce(id, 0),
        },
      });
    await runAsSystem("reach-out message", () => teamChat().startAgentRun(id, ["received"]));
    return { externalMessageId: id, threadId: conversation.thread!.id };
  }

  function reply(threadId: string, runId: string, text: string) {
    return createThreadMessage(system, {
      threadId,
      role: "bot",
      botId: identity.botId,
      runId,
      blocks: [{ kind: "text", text }],
    });
  }

  /** Delivery whose provider records each post. */
  function replies() {
    const sent: Array<{ threadId: string; body: string }> = [];
    const messaging = {
      platforms: () => [],
      sendToThread: vi.fn(async (request: { threadId: string; body: string }) => {
        sent.push({ threadId: request.threadId, body: request.body });
        return { handle: `1700.${sent.length + 1}` };
      }),
    } as unknown as MessagingSurface;
    const delivery = () =>
      new MessagingDelivery({
        prisma: system,
        messaging,
        events,
        jobs,
        artifacts: { get: vi.fn() },
      });
    return { delivery, sent };
  }

  it("asks a colleague in a direct message and brings the answer to the thread that asked", async () => {
    const asked = await receive({
      kind: "mention",
      externalKey: "install-1:C-1",
      conversationId: "slack:C-1",
      replyThreadId: "1900.1",
      senderId: "U-ADA",
      senderName: "Ada",
      content: "Ask Grace for a photo",
    });
    const originRunId = (await row(asked.externalMessageId)).runId!;
    const { delivery, sent } = replies();
    const channels = {
      findPeople: vi.fn(async (_bot: unknown, name: string) =>
        [
          { id: "U-GRACE", name: "Grace Hopper" },
          { id: "U-GRACE-2", name: "Grace Jones" },
        ].filter((person) => person.name.startsWith(name)),
      ),
      openDirect: vi.fn(async (_bot: unknown, person: { id: string; name: string }) => ({
        provider: "slack",
        workspaceId: `T-${identity.botId}`,
        installationId: "install-1",
        id: `D-${person.id}`,
        name: person.name,
        isPrivate: true,
        isMember: true,
      })),
    };
    const ctx = (runId: string, threadId: string, ownerStartedRun: boolean) =>
      ({
        deps: {
          prisma: system,
          events,
          jobs,
          messaging: { channels },
          messagingDelivery: delivery(),
        },
        bot: {
          id: identity.botId,
          spaceId: identity.spaceId,
          userId: identity.userId,
          name: "Marketing",
        },
        run: { id: runId, userId: identity.userId, trigger: "messaging" },
        thread: { id: threadId },
        source: { ownerStartedRun },
        state: { tainted: false, earlierAttempt: Promise.resolve(false) },
        trust: { receivedOutsideMessage: async () => false },
        secrets: [],
      }) as never;
    const call = (args: unknown) =>
      ({ args, effectKey: "effect-1", finish: async (result: unknown) => result }) as never;
    const asking = ctx(originRunId, asked.threadId, true);

    // Two people of that name: she asks which one, and nothing goes out.
    await expect(
      prepareMessageColleague(asking, { person: "Grace", message: "Hi" }),
    ).resolves.toMatchObject({ error: expect.stringContaining("Grace Jones (U-GRACE-2)") });
    const request = { person: "Grace Hopper", message: "Do you have an event photo?" };
    // Someone else's words put the exact message on a card first; the owner's own do not.
    await expect(
      prepareMessageColleague(ctx(originRunId, asked.threadId, false), request),
    ).resolves.toMatchObject({
      heldForApproval: true,
      summary: { lines: ["Do you have an event photo?"] },
    });
    const prepared = await prepareMessageColleague(asking, request);
    if ("error" in prepared) throw new Error(prepared.error);
    expect(prepared).toMatchObject({ heldForApproval: false, summary: undefined });
    // A replayed call sends nothing twice.
    await colleagueTools.message_colleague!(asking, call(prepared.args));
    await expect(
      colleagueTools.message_colleague!(asking, call(prepared.args)),
    ).resolves.toMatchObject({ queued: true, to: "Grace Hopper" });
    expect(sent).toEqual([
      { threadId: "slack~install-1:D-U-GRACE:", body: "Do you have an event photo?" },
    ]);

    // Her answer reaches the bot in that chat, with what it asked and why.
    const answered = await receive({
      kind: "direct",
      externalKey: "install-1:D-U-GRACE",
      conversationId: "slack:D-U-GRACE",
      replyThreadId: null,
      senderId: "U-GRACE",
      senderName: "Grace Hopper",
      content: "Yes, use the one from Friday",
    });
    const answerRunId = (await row(answered.externalMessageId)).runId!;
    const prompt = async (runId: string) =>
      (
        await system.run.findUniqueOrThrow({
          where: { id: runId },
          select: { task: { select: { prompt: true } } },
        })
      ).task.prompt;
    await expect(prompt(answerRunId)).resolves.toContain('1. "Do you have an event photo?"');
    const reporting = ctx(answerRunId, answered.threadId, false);
    await expect(
      colleagueTools.report_back!(reporting, call({ report: "Use Friday's photo." })),
    ).resolves.toMatchObject({ reported: true });
    // The same call replayed reports nothing twice.
    await colleagueTools.report_back!(reporting, call({ report: "Use Friday's photo." }));

    const reports = () =>
      system.externalMessage.findMany({
        where: {
          externalConversation: { botId: identity.botId },
          providerEventId: { startsWith: "reach-out-report:" },
        },
        orderBy: { createdAt: "asc" },
      });
    expect(await reports()).toHaveLength(1);
    const report = (await reports())[0]!;
    expect(report).toMatchObject({ replyThreadId: "1900.1", senderId: "U-GRACE" });
    await teamChat().engageJob(report.id);
    const backRunId = (await row(report.id)).runId!;
    await expect(prompt(backRunId)).resolves.toContain("Use Friday's photo.");
    await reply(asked.threadId, backRunId, "Grace says: use Friday's photo.");
    await system.run.update({ where: { id: backRunId }, data: { status: "completed" } });
    await delivery().deliverRun(backRunId);
    expect(sent.at(-1)).toEqual({
      threadId: "slack:C-1:1900.1",
      body: "Grace says: use Friday's photo.",
    });

    // Days later she sends the photo itself: it goes to the same thread, file and all.
    await system.run.update({ where: { id: answerRunId }, data: { status: "completed" } });
    const later = await receive({
      kind: "direct",
      externalKey: "install-1:D-U-GRACE",
      conversationId: "slack:D-U-GRACE",
      replyThreadId: null,
      senderId: "U-GRACE",
      senderName: "Grace Hopper",
      content: "Here it is",
      file: "friday.png",
    });
    const laterRunId = (await row(later.externalMessageId)).runId!;
    await expect(prompt(laterRunId)).resolves.toContain("already passed on an answer");
    await colleagueTools.report_back!(
      ctx(laterRunId, later.threadId, false),
      call({ report: "She sent the photo." }),
    );
    const second = (await reports())[1]!;
    expect(second).toMatchObject({ replyThreadId: "1900.1", content: "She sent the photo." });
    await teamChat().engageJob(second.id);
    const secondRun = await system.run.findUniqueOrThrow({
      where: { id: (await row(second.id)).runId! },
      select: { threadId: true, sourceMessage: { select: { blocks: true } } },
    });
    expect(secondRun.threadId).toBe(asked.threadId);
    expect(secondRun.sourceMessage?.blocks).toContainEqual(
      expect.objectContaining({ kind: "image", name: "friday.png" }),
    );

    // Asked for another thread too, the bot must say which question an answer is for.
    const other = await receive({
      kind: "mention",
      externalKey: "install-1:C-1",
      conversationId: "slack:C-1",
      replyThreadId: "2000.1",
      senderId: "U-ADA",
      senderName: "Ada",
      content: "Ask Grace for the date",
    });
    const otherRunId = (await row(other.externalMessageId)).runId!;
    await colleagueTools.message_colleague!(
      ctx(otherRunId, other.threadId, true),
      call({ ...prepared.args, message: "Which date?" }),
    );
    await expect(
      colleagueTools.report_back!(ctx(laterRunId, later.threadId, false), call({ report: "May" })),
    ).resolves.toMatchObject({ error: expect.stringContaining('1. "Which date?"\n2. "Do you') });
    await colleagueTools.report_back!(
      ctx(laterRunId, later.threadId, false),
      call({ report: "May", question: 1 }),
    );
    expect((await reports())[2]).toMatchObject({ replyThreadId: "2000.1", content: "May" });
  }, 20_000);

  it("brings an answer asked for in the app back to that chat, as the colleague's words", async () => {
    const asked = await events.sendUserMessage({
      spaceId: identity.spaceId,
      threadId: identity.threadId,
      botId: identity.botId,
      userId: identity.userId,
      authorUserId: identity.userId,
      blocks: [{ kind: "text", text: "Ask Linus" }],
      prompt: "Ask Linus",
      trigger: "user",
    });
    const direct = {
      provider: "slack",
      workspaceId: `T-${identity.botId}`,
      installationId: "install-1",
      id: "D-LINUS",
      name: "Linus",
      isPrivate: true,
      isMember: true,
    };
    const { bot, reachOut } = await runAsSystem("reach-out from the app", async () => {
      const bot = { id: identity.botId, spaceId: identity.spaceId, userId: identity.userId };
      await recordReachOut(system, {
        bot,
        runId: asked.runId!,
        key: "effect-app",
        direct,
        text: "Which day?",
      });
      const thread = await system.thread.findFirstOrThrow({
        where: { externalConversation: { externalKey: "install-1:D-LINUS", botId: bot.id } },
        select: { id: true },
      });
      return {
        bot,
        reachOut: async (now?: Date) => (await openReachOuts(system, thread.id, now))[0],
      };
    });
    // The turn that asked is long done; an answer to a busy bot would wait for it.
    await system.run.update({ where: { id: asked.runId! }, data: { status: "completed" } });
    const open = await reachOut();
    expect(open?.text).toBe("Which day?");
    await reportReachOut(
      { prisma: system, events, jobs },
      {
        reachOut: open!,
        bot,
        colleague: { id: "U-LINUS", name: "Linus" },
        report: "Friday.",
        key: "run-1:effect-1",
      },
    );
    // More may follow, but not forever.
    expect((await reachOut())?.reportedAt).toBeInstanceOf(Date);
    const muchLater = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
    await expect(reachOut(muchLater)).resolves.toBeUndefined();
    const run = await system.run.findFirstOrThrow({
      where: { threadId: identity.threadId, trigger: "webhook" },
      select: {
        task: { select: { prompt: true } },
        sourceMessage: { select: { authorUserId: true } },
      },
    });
    expect(run.task.prompt).toContain("What you learned from them:\nFriday.");
    expect(run.sourceMessage?.authorUserId).toBeNull();
  });
});
