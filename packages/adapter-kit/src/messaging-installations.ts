import type { MessagingSurface } from "./interfaces.js";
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
  /** People, never bots, whose name, username or id is `name`; else those with it as part of their name. */
  findPeople(name: string): Promise<ChatPerson[]>;
  /** The id of the direct conversation with a person, opened when there is none. */
  openDirect(personId: string): Promise<string>;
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
