/** What Slack answered; a call that failed throws. */
type SlackAnswer = Record<string, unknown>;

export interface SlackFilePost {
  channel: string;
  /** The first message of the thread to post in. */
  thread?: string;
  markdown: string;
  files: Array<{ name: string; content: Uint8Array }>;
}

export interface SlackFilePostDeps {
  call: (method: string, args: Record<string, string>) => Promise<SlackAnswer>;
  fetcher: typeof fetch;
  /** Whether Slack read the request and refused it, so nothing was posted. */
  isRefusal: (error: unknown) => boolean;
}

/** The files were not posted, and neither was their text. */
export class SlackFilesNotPostedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const UPLOAD_TIMEOUT_MS = 60_000;
/** Slack adds the message to the file shortly after it answers. */
const SHARE_LOOKUPS = 6;
const SHARE_LOOKUP_DELAY_MS = 500;

/**
 * Uploads the files and posts them with their text as one message, so a reaction or reply is to
 * both. Returns the uploaded ids, and `withText` false when Slack took the files without the text.
 */
export async function postSlackFiles(
  { call, fetcher, isRefusal }: SlackFilePostDeps,
  { channel, thread, markdown, files }: SlackFilePost,
): Promise<{ fileIds: string[]; withText: boolean }> {
  const uploaded = await uploadFiles({ call, fetcher }, files).catch((error: unknown) => {
    throw new SlackFilesNotPostedError(error);
  });
  const fileIds = uploaded.map(({ id }) => id);
  const share = (blocks: Record<string, string>) =>
    call("files.completeUploadExternal", {
      files: JSON.stringify(uploaded),
      channel_id: channel,
      ...(thread ? { thread_ts: thread } : {}),
      ...blocks,
    }).catch((error: unknown) => {
      throw isRefusal(error) ? new SlackFilesNotPostedError(error) : error;
    });
  if (markdown.trim()) {
    try {
      await share({ blocks: JSON.stringify([{ type: "markdown", text: markdown }]) });
      return { fileIds, withText: true };
    } catch (error) {
      // Slack did not take the text with files: the files still go, and the text on its own.
      if (!(error instanceof SlackFilesNotPostedError)) throw error;
    }
  }
  await share({});
  return { fileIds, withText: false };
}

async function uploadFiles(
  { call, fetcher }: Pick<SlackFilePostDeps, "call" | "fetcher">,
  files: SlackFilePost["files"],
): Promise<Array<{ id: string; title: string }>> {
  const uploaded: Array<{ id: string; title: string }> = [];
  for (const { name, content } of files) {
    const { upload_url, file_id } = await call("files.getUploadURLExternal", {
      filename: name,
      length: String(content.byteLength),
    });
    if (typeof upload_url !== "string" || typeof file_id !== "string")
      throw new Error("Slack gave no place to upload to");
    const response = await fetcher(onSlack(upload_url), {
      method: "POST",
      body: Uint8Array.from(content),
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Slack file upload failed: ${response.status}`);
    uploaded.push({ id: file_id, title: name });
  }
  return uploaded;
}

/** The id of the message that shared a file in a channel, once Slack has made it. */
export async function slackFileMessageId(
  call: SlackFilePostDeps["call"],
  channel: string,
  fileId: string,
  delayMs = SHARE_LOOKUP_DELAY_MS,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < SHARE_LOOKUPS; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const { file } = (await call("files.info", { file: fileId })) as {
      file?: { shares?: Record<string, Record<string, Array<{ ts?: unknown }>>> };
    };
    for (const shares of Object.values(file?.shares ?? {})) {
      const ts = shares[channel]?.[0]?.ts;
      if (typeof ts === "string") return ts;
    }
  }
  return undefined;
}

/** The address, only when it is Slack's own: the bot's token or files go nowhere else. */
export function onSlack(address: string): string {
  const { protocol, hostname } = new URL(address);
  if (protocol !== "https:" || !/(^|\.)slack\.com$/.test(hostname))
    throw new Error("Slack gave an unexpected file address");
  return address;
}
