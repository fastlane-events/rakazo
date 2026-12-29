import type { MessageBlock } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";

export type TeamChatReply = NonNullable<Awaited<ReturnType<typeof loadTeamChatReply>>>;

/**
 * A run's final reply, led by the product cards the bot showed earlier in the run, with the run's
 * pages, each once with its newest card, wherever in the run it was shown.
 */
export async function loadTeamChatReply(prisma: Pick<PrismaClient, "message">, runId: string) {
  const rows = await prisma.message.findMany({
    where: { runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  const reply = rows.at(-1);
  if (!reply) return undefined;
  const products: MessageBlock[] = [];
  const pages = new Map<string, MessageBlock>();
  for (const row of rows)
    for (const block of storedMessageBlocks(row)) {
      if (block.kind === "products" && row !== reply) products.push(block);
      if (block.kind === "page") {
        pages.delete(block.pageId);
        pages.set(block.pageId, block);
      }
    }
  return {
    id: reply.id,
    blocks: [...products, ...storedMessageBlocks(reply)],
    pages: [...pages.values()],
    hasFiles: rows.some((row) => shownFiles(row).length > 0),
  };
}

/** The most files Slack shows in one message. */
const TEAM_REPLY_MAX_FILES = 10;

/** The images and files the run of a reply showed, each once, the last ones when there are many. */
export async function loadTeamReplyFiles(
  prisma: Pick<PrismaClient, "message">,
  replyId: string,
): Promise<{ ids: string[]; spaceId: string }> {
  const reply = await prisma.message.findUnique({
    where: { id: replyId },
    select: { role: true, runId: true, thread: { select: { spaceId: true } } },
  });
  if (reply?.role !== "bot" || !reply.runId) return { ids: [], spaceId: "" };
  const rows = await prisma.message.findMany({
    where: { runId: reply.runId, role: "bot" },
    orderBy: { seq: "asc" },
    select: { id: true, blocks: true },
  });
  const ids = [...new Set(rows.flatMap(shownFiles))];
  return { ids: ids.slice(-TEAM_REPLY_MAX_FILES), spaceId: reply.thread.spaceId };
}

function shownFiles(row: { id: string; blocks: unknown }): string[] {
  return storedMessageBlocks(row).flatMap((block) =>
    block.kind === "image" || block.kind === "file" ? [block.artifactId] : [],
  );
}
