import type { BotChatChannel, MessagingSurface } from "./interfaces.js";
import type { MessagingPlatformDescriptor } from "./messaging.js";

/** A verified external workspace belongs to exactly one Rakazo space. */
export interface MessagingInstallation {
  id: string;
  provider: string;
  workspaceId: string;
  workspaceName: string;
  spaceId: string;
  userId: string;
  botId: string;
  credential: string;
  /** "" for the deployment's own app; otherwise the bot's own app it was installed through. */
  appKey: string;
  /** The bot's own app's signing secret; the deployment's app uses the configured one. */
  signingSecret?: string;
}

export interface MessagingInstallationStore {
  /** `appKey` defaults to the deployment's own app. */
  get(
    provider: string,
    workspaceId: string,
    appKey?: string,
  ): Promise<MessagingInstallation | null>;
  removeWorkspace(provider: string, workspaceId: string, appKey?: string): Promise<void>;
  getById(id: string): Promise<MessagingInstallation | null>;
  /** The signing secret of a bot's own app, by the platform's app id; null for any other app. */
  appSigningSecret?(provider: string, externalAppId: string): Promise<string | null>;
  /** The connection a bot answers through in its space: its own app first, else the shared one. */
  forBot?(
    provider: string,
    bot: { id: string; spaceId: string },
  ): Promise<MessagingInstallation | null>;
}

/** A workspace's channels as one installation's credential sees them. */
export interface ChatChannelDirectory {
  /** Matches the name without "#" and case; private channels only when the app is in them. */
  find(
    name: string,
  ): Promise<{ id: string; name: string; isPrivate: boolean; isMember: boolean } | null>;
  join(channelId: string): Promise<"joined" | "needs_reconnect">;
  /** The latest messages, or a thread's, oldest first. */
  read(channelId: string, options: ChatReadOptions): Promise<ChatChannelMessage[]>;
  /** A file shared in the channel; any other file is refused. */
  file(channelId: string, fileId: string, options: ChatFileOptions): Promise<ChatFile>;
  post(channelId: string, message: ChatPost): Promise<ChatPosted>;
  /** People, never bots, whose name, username or id is `name`; else those with it as part of their name. */
  findPeople(name: string): Promise<ChatPerson[]>;
  /** The id of the direct conversation with a person, opened when there is none. */
  openDirect(personId: string): Promise<string>;
  /**
   * The address the workspace itself holds for one of its own people; null for a bot, someone
   * from another workspace, and a connection not allowed to read addresses.
   */
  emailOf?(personId: string): Promise<string | null>;
}

/** Finds and joins channels of the chat workspaces a bot is in. */
export interface MessagingBotChannels {
  /** The bot's channel named `name` (with or without "#"); null when it is in no such workspace or sees no such channel. */
  find(bot: { id: string; spaceId: string }, name: string): Promise<BotChatChannel | null>;
  /** Joins a public channel; "needs_reconnect" when the connection lacks the permission. */
  join(channel: BotChatChannel): Promise<"joined" | "needs_reconnect">;
  /** A channel's latest messages, or a thread's, oldest first. */
  read(channel: BotChatChannel, options: ChatReadOptions): Promise<ChatChannelMessage[]>;
  /** A file shared in that channel, by the id `read` gave; refused when it was not shared there. */
  file(channel: BotChatChannel, fileId: string, options: ChatFileOptions): Promise<ChatFile>;
  /** Posts as the bot. */
  post(channel: BotChatChannel, message: ChatPost): Promise<ChatPosted>;
  /** People in the bot's workspace by name; null when the bot is in none. */
  findPeople(bot: { id: string; spaceId: string }, name: string): Promise<ChatPerson[] | null>;
  /** The bot's direct conversation with a person; null when the bot is in no workspace. */
  openDirect(
    bot: { id: string; spaceId: string },
    person: ChatPerson,
  ): Promise<BotChatChannel | null>;
  /** See `ChatChannelDirectory.emailOf`; null too when the connection is not that space's. */
  emailOf?(
    connection: { installationId: string; spaceId: string },
    personId: string,
  ): Promise<string | null>;
}

export interface ChatReadOptions {
  /** Read this message and its replies instead of the channel. */
  thread?: string;
  /** Only what came before this message. */
  before?: string;
  limit: number;
}

export interface ChatChannelMessage {
  id: string;
  time: string;
  from: string;
  text: string;
  reactions?: Array<{ name: string; people: string[] }>;
  files?: Array<{ id: string; name: string }>;
  replies?: number;
}

export interface ChatFileOptions {
  maxBytes: number;
  signal?: AbortSignal;
}

export interface ChatFile {
  name: string;
  content: Uint8Array;
}

export interface ChatPost {
  /** Markdown. */
  text: string;
  /** The message to reply under. */
  thread?: string;
  files?: Array<{ name: string; content: Uint8Array }>;
}

export interface ChatPosted {
  messageId: string;
  /** The message is out, its files are not. */
  filesFailed?: true;
}

/** A person in a chat workspace. */
export interface ChatPerson {
  id: string;
  name: string;
}

/**
 * The person cannot finish this workspace install as asked: the link is wrong, expired or already
 * used, or the workspace belongs elsewhere. Any other failure to finish one is a fault.
 */
export class MessagingInstallRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MessagingInstallRefusedError";
  }
}

/** Vendor OAuth and credential translation stay in adapters. */
export interface MessagingInstallProvider extends MessagingPlatformDescriptor {
  authorizeUrl(state: string): string;
  /**
   * `ownerId` is the workspace user who authorized the install, when the platform says. Throws
   * `MessagingInstallRefusedError` when the platform refuses the code for a reason the person can
   * act on.
   */
  exchange(code: string): Promise<{
    workspaceId: string;
    workspaceName: string;
    credential: string;
    ownerId?: string;
  }>;
  /**
   * Verifies a delivery with the signing secret of the app it names, when `appSigningSecret`
   * knows that app, else with the deployment's. `appKey` is "" for the deployment's app.
   */
  parseWebhook(
    request: Request,
    appSigningSecret?: (externalAppId: string) => Promise<string | null>,
  ): Promise<{
    request: Request;
    workspaceId?: string;
    appKey?: string;
    challenge?: string;
    uninstalled?: boolean;
  }>;
  surface(credential: string, signingSecret?: string): MessagingSurface;
  /** Absent for a platform without a channel directory. */
  channels?(credential: string): ChatChannelDirectory;
}
