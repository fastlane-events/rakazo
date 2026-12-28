import type { BotChatChannel, JobPublisher } from "@rakazo/adapter-kit";
import { teamChatEngageJob } from "@rakazo/adapter-kit";
import { reachOutReportPrompt } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  createThreadMessage,
  isUniqueViolation,
  openTeamChatChannel,
  storedMessageBlocks,
} from "@rakazo/db";
import { wakeRun } from "../../runs/wakeups/wake-run.js";

const NONCE_PREFIX = "reach-out:";
const DAY_MS = 24 * 60 * 60 * 1000;
/** This long after the question, or the last answer to it, answers no longer go back. */
const REACH_OUT_OPEN_MS = 14 * DAY_MS;
/** How far back questions are looked for; an answer in between keeps one open. */
const REACH_OUT_LOOKBACK_MS = 60 * DAY_MS;
const REACH_OUTS_READ = 20;
const REACH_OUTS_OPEN = 3;
const REPORT_FILES = 10;

/** A message a bot wrote to a colleague for another chat, whose answers go back there. */
interface ReachOut {
  messageId: string;
  text: string;
  /** When the latest answer went back; more may follow, such as a photo sent days later. */
  reportedAt: Date | null;
  /** The chat that gets the report: a chat app's thread, or one in the app. */
  origin: {
    threadId: string;
    userId: string;
    externalMessage: { externalConversationId: string; replyThreadId: string | null } | null;
  };
}

function reportEventPrefix(messageId: string): string {
  return `reach-out-report:${messageId}`;
}

/**
 * Keeps what a bot writes to a colleague in the conversation their answer arrives in, so the run
 * that reads the answer knows the question. The message's nonce names the run that asked.
 */
export async function recordReachOut(
  prisma: PrismaClient,
  input: {
    bot: { id: string; spaceId: string; userId: string };
    runId: string;
    key: string;
    direct: BotChatChannel;
    text: string;
  },
): Promise<{ messageId: string; providerThreadId: string }> {
  const { bot, direct } = input;
  const providerThreadId = `${direct.provider}~${direct.installationId}:${direct.id}:`;
  const conversation = await openTeamChatChannel(prisma, {
    provider: direct.provider,
    workspaceId: direct.workspaceId,
    externalKey: `${direct.installationId}:${direct.id}`,
    conversationId: providerThreadId,
    name: direct.name,
    bot,
  });
  const thread = await prisma.thread.findUniqueOrThrow({
    where: { externalConversationId: conversation.id },
    select: { id: true },
  });
  const clientNonce = `${NONCE_PREFIX}${input.runId}:${input.key}`;
  const recorded = () =>
    prisma.message.findUnique({
      where: { threadId_clientNonce: { threadId: thread.id, clientNonce } },
      select: { id: true },
    });
  const message =
    (await recorded()) ??
    (await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "bot",
      botId: bot.id,
      blocks: [{ kind: "text", text: input.text }],
      clientNonce,
    }).catch(async (error: unknown) => {
      const existing = isUniqueViolation(error) ? await recorded() : null;
      if (existing) return existing;
      throw error;
    }));
  return { messageId: message.id, providerThreadId };
}

/**
 * What the bot asked this colleague for other chats, newest first: the latest question of each
 * chat, for as long as answers to it go back there.
 */
export async function openReachOuts(
  prisma: PrismaClient,
  threadId: string,
  now = new Date(),
): Promise<ReachOut[]> {
  const messages = await prisma.message.findMany({
    where: {
      threadId,
      clientNonce: { startsWith: NONCE_PREFIX },
      createdAt: { gt: new Date(now.getTime() - REACH_OUT_LOOKBACK_MS) },
    },
    orderBy: { seq: "desc" },
    take: REACH_OUTS_READ,
    select: { id: true, blocks: true, clientNonce: true, createdAt: true },
  });
  const open: ReachOut[] = [];
  const chats = new Set<string>();
  for (const message of messages) {
    if (open.length === REACH_OUTS_OPEN) break;
    const originRunId = message.clientNonce?.slice(NONCE_PREFIX.length).split(":")[0];
    const origin = originRunId
      ? await prisma.run.findUnique({
          where: { id: originRunId },
          select: {
            threadId: true,
            userId: true,
            externalMessage: { select: { externalConversationId: true, replyThreadId: true } },
          },
        })
      : null;
    if (!origin) continue;
    const chat = `${origin.threadId}:${origin.externalMessage?.replyThreadId ?? ""}`;
    if (chats.has(chat)) continue;
    chats.add(chat);
    const reportedAt = await lastReportAt(prisma, message.id, origin);
    if (now.getTime() - (reportedAt ?? message.createdAt).getTime() > REACH_OUT_OPEN_MS) continue;
    const text = storedMessageBlocks(message)
      .flatMap((block) => (block.kind === "text" ? [block.text] : []))
      .join("\n");
    open.push({ messageId: message.id, text, reportedAt, origin });
  }
  return open;
}

async function lastReportAt(
  prisma: PrismaClient,
  messageId: string,
  origin: ReachOut["origin"],
): Promise<Date | null> {
  const startsWith = reportEventPrefix(messageId);
  const latest = {
    orderBy: { createdAt: "desc" as const },
    select: { createdAt: true },
  };
  const report = origin.externalMessage
    ? await prisma.externalMessage.findFirst({
        where: {
          externalConversationId: origin.externalMessage.externalConversationId,
          providerEventId: { startsWith },
        },
        ...latest,
      })
    : await prisma.message.findFirst({
        where: { threadId: origin.threadId, clientNonce: { startsWith } },
        ...latest,
      });
  return report?.createdAt ?? null;
}

/** The colleague's messages with files since the question, or since the last answer went back. */
async function messagesWithFiles(prisma: PrismaClient, reachOut: ReachOut) {
  const asked = await prisma.message.findUniqueOrThrow({
    where: { id: reachOut.messageId },
    select: { threadId: true, createdAt: true },
  });
  const messages = await prisma.message.findMany({
    where: {
      threadId: asked.threadId,
      externalTranscriptFor: { isNot: null },
      createdAt: { gt: reachOut.reportedAt ?? asked.createdAt },
    },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  return messages
    .map((message) => ({ id: message.id, files: fileBlocksOf(message) }))
    .filter(({ files }) => files.length > 0);
}

export function fileBlocksOf(message: Parameters<typeof storedMessageBlocks>[0]) {
  return storedMessageBlocks(message).filter(
    (block) => block.kind === "file" || block.kind === "image",
  );
}

/** Files a colleague sent, read again when the chat that gets their answer is woken. */
export async function reportedFiles(
  prisma: PrismaClient,
  bot: { spaceId: string; botId: string },
  messageIds: readonly string[],
) {
  if (messageIds.length === 0) return [];
  const messages = await prisma.message.findMany({
    where: {
      id: { in: [...messageIds] },
      thread: { spaceId: bot.spaceId, externalConversation: { botId: bot.botId } },
    },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  return messages.flatMap(fileBlocksOf).slice(-REPORT_FILES);
}

/**
 * Takes what a colleague answered to the chat that asked and wakes the bot there. In a chat app
 * the report is a message of that thread, so the bot's reply lands in it. It counts as the
 * colleague's words, never as the owner's. `key` names this report: repeating it reports nothing
 * twice, and another one adds to it.
 */
export async function reportReachOut(
  deps: {
    prisma: PrismaClient;
    events: Pick<ThreadEvents, "sendUserMessage">;
    jobs: Pick<JobPublisher, "enqueue">;
  },
  input: {
    reachOut: ReachOut;
    bot: { id: string; spaceId: string };
    colleague: { id: string; name: string };
    report: string;
    key: string;
  },
): Promise<void> {
  const { reachOut, bot, colleague, report } = input;
  const { origin } = reachOut;
  const eventId = `${reportEventPrefix(reachOut.messageId)}:${input.key}`;
  const withFiles = await messagesWithFiles(deps.prisma, reachOut);
  const prompt = reachOutReportPrompt({
    colleague: colleague.name,
    asked: reachOut.text,
    report,
  });
  if (origin.externalMessage) {
    const { externalConversationId, replyThreadId } = origin.externalMessage;
    const row = await deps.prisma.externalMessage.upsert({
      where: {
        externalConversationId_providerEventId: {
          externalConversationId,
          providerEventId: eventId,
        },
      },
      create: {
        externalConversationId,
        providerEventId: eventId,
        kind: "follow_up",
        senderId: colleague.id,
        senderName: colleague.name,
        content: report,
        replyThreadId,
        batchContext: JSON.stringify({
          prompt,
          messageIds: [],
          fileMessageIds: withFiles.map(({ id }) => id),
        }),
        status: "received",
      },
      update: {},
      select: { id: true },
    });
    await deps.jobs.enqueue(teamChatEngageJob(row.id, new Date()));
    return;
  }
  const sent = await deps.events.sendUserMessage({
    spaceId: bot.spaceId,
    threadId: origin.threadId,
    botId: bot.id,
    userId: origin.userId,
    blocks: [
      { kind: "text", text: `${colleague.name}: ${report}` },
      ...withFiles.flatMap(({ files }) => files).slice(-REPORT_FILES),
    ],
    prompt,
    trigger: "webhook",
    clientNonce: eventId,
  });
  if (sent.runId) await wakeRun(deps.jobs, sent.runId);
}
