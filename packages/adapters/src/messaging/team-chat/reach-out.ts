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
/** After this long an answer no longer goes back to the chat that asked. */
const REACH_OUT_OPEN_MS = 7 * 24 * 60 * 60 * 1000;

/** A message a bot wrote to a colleague for another chat, still waiting to be reported there. */
interface ReachOut {
  messageId: string;
  text: string;
  /** The chat that gets the report: a chat app's thread, or one in the app. */
  origin: {
    threadId: string;
    userId: string;
    externalMessage: { externalConversationId: string; replyThreadId: string | null } | null;
  };
}

function reportEventId(messageId: string): string {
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

/** The bot's latest message to a colleague in this chat, while its report is still to come. */
export async function openReachOut(
  prisma: PrismaClient,
  threadId: string,
  now = new Date(),
): Promise<ReachOut | null> {
  const message = await prisma.message.findFirst({
    where: {
      threadId,
      clientNonce: { startsWith: NONCE_PREFIX },
      createdAt: { gt: new Date(now.getTime() - REACH_OUT_OPEN_MS) },
    },
    orderBy: { seq: "desc" },
    select: { id: true, blocks: true, clientNonce: true },
  });
  const originRunId = message?.clientNonce?.slice(NONCE_PREFIX.length).split(":")[0];
  if (!message || !originRunId) return null;
  const origin = await prisma.run.findUnique({
    where: { id: originRunId },
    select: {
      threadId: true,
      userId: true,
      externalMessage: { select: { externalConversationId: true, replyThreadId: true } },
    },
  });
  if (!origin) return null;
  const eventId = reportEventId(message.id);
  const reported = origin.externalMessage
    ? await prisma.externalMessage.findUnique({
        where: {
          externalConversationId_providerEventId: {
            externalConversationId: origin.externalMessage.externalConversationId,
            providerEventId: eventId,
          },
        },
        select: { id: true },
      })
    : await prisma.message.findUnique({
        where: { threadId_clientNonce: { threadId: origin.threadId, clientNonce: eventId } },
        select: { id: true },
      });
  if (reported) return null;
  const text = storedMessageBlocks(message)
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n");
  return { messageId: message.id, text, origin };
}

/**
 * Takes what a colleague answered to the chat that asked and wakes the bot there. In a chat app
 * the report is a message of that thread, so the bot's reply lands in it. It counts as the
 * colleague's words, never as the owner's.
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
  },
): Promise<void> {
  const { reachOut, bot, colleague, report } = input;
  const { origin } = reachOut;
  const eventId = reportEventId(reachOut.messageId);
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
        batchContext: JSON.stringify({ prompt, messageIds: [] }),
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
    blocks: [{ kind: "text", text: `${colleague.name}: ${report}` }],
    prompt,
    trigger: "webhook",
    clientNonce: eventId,
  });
  if (sent.runId) await wakeRun(deps.jobs, sent.runId);
}
