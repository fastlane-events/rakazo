import { truncate } from "./team-chat/team-chat-judge.prompt.js";

const MAX_REACTED_MESSAGE_CHARS = 1_000;

/** A reaction as the bot reads it: the emoji's name, and the message it was put on when known. */
export function reactionContent(
  emoji: string,
  message?: { senderName: string; text: string },
): string {
  const reacted = `[Reacted with :${emoji}:`;
  const text = message ? truncate(message.text, MAX_REACTED_MESSAGE_CHARS) : "";
  return text
    ? `${reacted} to ${message!.senderName}'s message: "${text}"]`
    : `${reacted} to an earlier message]`;
}
