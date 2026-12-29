import type { MessagingBotChannels } from "@rakazo/adapter-kit";
import type { PrismaClient, TeamChatRunSenders } from "@rakazo/db";
import { areSpaceMemberEmails, spaceMemberByEmail } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

interface TeammateDeps {
  prisma: PrismaClient;
  channels: MessagingBotChannels | undefined;
}

/**
 * Who a team-chat run answers, seen from the account it runs on:
 * - `own`: only that account's person, so the run is theirs as if they had asked in the app;
 * - `teammate`: people in the bot's space, on the owner's account. They share the bot and its
 *   memory, but the owner's accounts are not theirs to use;
 * - `stranger`: anyone else, or someone it cannot recognise.
 */
export type TeamChatAsker = "own" | "teammate" | "stranger";

export async function teamChatAsker(
  deps: TeammateDeps,
  run: { spaceId: string; userId: string },
  senders: TeamChatRunSenders,
): Promise<TeamChatAsker> {
  if (run.userId !== senders.ownerId)
    return (await askingMember(deps, run.spaceId, senders)) === run.userId ? "own" : "stranger";
  if (senders.owner) return "own";
  return (await answersTeammates(deps, run.spaceId, senders)) ? "teammate" : "stranger";
}

/**
 * The one member of the space a team-chat run answers, when it answers nobody else. They are
 * recognised by the address their chat workspace holds for them. An account need not have proved
 * its address: claiming someone else's only lets that person's messages use the claimant's account.
 */
export async function askingMember(
  { prisma, channels }: TeammateDeps,
  spaceId: string,
  { others }: TeamChatRunSenders,
): Promise<string | null> {
  const [personId, ...more] = others?.personIds ?? [];
  if (!others || others.withOwner || !personId || more.length || !channels?.emailOf) return null;
  const member = await bestEffort(
    "recognise who asked in a chat app",
    channels
      .emailOf({ installationId: others.installationId, spaceId }, personId)
      .then((email) => (email ? spaceMemberByEmail(prisma, spaceId, email) : null)),
  );
  return member ?? null;
}

/** Whether everyone a team-chat run answers, besides the owner, is in the bot's space. */
async function answersTeammates(
  { prisma, channels }: TeammateDeps,
  spaceId: string,
  { others }: TeamChatRunSenders,
): Promise<boolean> {
  if (!others || !channels?.emailOf) return false;
  const recognised = await bestEffort(
    "recognise teammates in a chat app",
    Promise.all(
      others.personIds.map((personId) =>
        channels.emailOf?.({ installationId: others.installationId, spaceId }, personId),
      ),
    ).then((emails) => {
      const known = emails.filter((email) => typeof email === "string");
      return known.length === emails.length && areSpaceMemberEmails(prisma, spaceId, known);
    }),
  );
  return recognised === true;
}
