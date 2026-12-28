import type {
  MessagingOwnAgents,
  OwnAgentProfile,
  SecretStore,
  TakenAgentName,
} from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ClientError, notificationAvatarSource } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  IsolationError,
  LeaseHeldError,
  requireSpaceOwner,
  runAsSystem,
  SpaceOwnerRequiredError,
  withLease,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { MessagingInstallations } from "./messaging-installations.js";

export type OwnAppProfile = { name: string; description: string };

/** A platform that makes chat apps of their own for bots, through a deployment manager app. */
export interface OwnAppManager {
  readonly provider: string;
  /** The one workspace the manager credential makes apps in. */
  workspace(): Promise<{ id: string; name: string }>;
  create(profile: OwnAppProfile): Promise<{
    appId: string;
    clientId: string;
    clientSecret: string;
    signingSecret: string;
  }>;
  /** Subscribes the app to events, once its signing secret is saved to answer the URL check. */
  enableEvents(appId: string, profile: OwnAppProfile): Promise<void>;
  install(appId: string): Promise<{ workspaceId: string; credential: string }>;
  /** The name people mention the installed app by, which the platform may have changed. */
  handle(credential: string): Promise<string | null>;
  /** The workspace member with this email address, as the installed app sees them. */
  memberByEmail(credential: string, email: string): Promise<string | null>;
  /** What has the username an app of this name would get, as the workspace's connection sees it. */
  nameHolder(credential: string, name: string, ownAppId?: string): Promise<TakenAgentName | null>;
  setIcon(appId: string, image: Blob): Promise<void>;
  remove(appId: string): Promise<void>;
}

class OwnAppRefusedError extends ClientError {
  constructor(kind: "CONFLICT" | "FORBIDDEN" | "UNPROCESSABLE_CONTENT", message: string) {
    super(kind, message);
    this.name = "OwnAppRefusedError";
  }
}

const SETUP_LEASE_MS = 2 * 60_000;
const ICON_SIZE = 512;
/** Room around a drawn avatar, which Slack crops to a rounded square. */
const ICON_MARGIN = 48;
/** A drawn avatar is a 96px SVG; this renders it sharp at the icon's size. */
const DRAWN_AVATAR_DENSITY = 384;

/**
 * Gives a bot a chat app of its own: made, subscribed and installed in steps that each record
 * what they did, so a run that stopped part-way picks up where it left off and never makes a
 * second app. Only the space owner may do it, for any bot in the space.
 */
export class MessagingOwnApps implements MessagingOwnAgents {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly installations: MessagingInstallations,
    private readonly manager: OwnAppManager,
    /** Seals the app's own secrets with the deployment key. */
    private readonly seal: SecretStore,
    /** `allSpaces`: everyone on this deployment belongs to the manager's workspace. */
    private readonly options: { allSpaces: boolean } = { allSpaces: false },
  ) {}

  get provider() {
    return this.manager.provider;
  }

  /** The space's bots, each with whether it has its own app; empty for anyone but its owner. */
  async bots(actor: Actor): Promise<Array<{ id: string; name: string; ownApp: boolean }>> {
    return runAsSystem("list bots for own chat apps", async () => {
      const owner = await requireSpaceOwner(this.prisma, actor).then(
        () => true,
        (error: unknown) => {
          // Only the owner may give a bot its own app, so the others get no choices.
          if (error instanceof SpaceOwnerRequiredError) return false;
          throw error;
        },
      );
      if (!owner) return [];
      const bots = await this.prisma.bot.findMany({
        where: { spaceId: actor.spaceId, archivedAt: null },
        select: { id: true, name: true },
        orderBy: [{ name: "asc" }, { id: "asc" }],
      });
      const installed = new Set(
        (
          await this.prisma.messagingInstallation.findMany({
            where: { provider: this.provider, spaceId: actor.spaceId, appKey: { not: "" } },
            select: { botId: true },
          })
        ).map((row) => row.botId),
      );
      return bots.map((bot) => ({ id: bot.id, name: bot.name, ownApp: installed.has(bot.id) }));
    });
  }

  /**
   * What adding the bot would do, for an approval card: the bot's name and the workspace it would
   * join. Refuses what `give` would refuse, so a card never asks for something that cannot happen.
   * When nobody has connected the workspace yet, the link that connects it instead.
   */
  async preview(
    spaceId: string,
    botId: string,
    userId: string,
    options: { name?: string; rejoin?: boolean } = {},
  ): Promise<
    { botName: string; workspaceName: string; nameTaken?: TakenAgentName } | { connectUrl: string }
  > {
    return runAsSystem("preview a bot's own chat app", async () => {
      // Checked first, so nobody else learns the workspace's name or whether the bot is there.
      await requireSpaceOwner(this.prisma, { spaceId, userId }).catch((error: unknown) => {
        if (!(error instanceof SpaceOwnerRequiredError)) throw error;
        throw new OwnAppRefusedError(
          "FORBIDDEN",
          "Only the space owner can add an agent to Slack, so ask them to ask me.",
        );
      });
      const { bot, workspace, connected } = await this.target({ spaceId, userId }, botId);
      if (!connected) {
        // A workspace answers as a bot of the person who connects it.
        if (bot.userId !== userId)
          throw new OwnAppRefusedError(
            "FORBIDDEN",
            `The person who made ${bot.name} has to connect ${workspace.name} first`,
          );
        return {
          connectUrl: await this.installations.start({ userId, spaceId }, bot.id),
        };
      }
      const installed = await this.prisma.messagingInstallation.findFirst({
        where: { provider: this.provider, botId: bot.id, appKey: { not: "" } },
        select: { appKey: true },
      });
      if (installed && !options.rejoin)
        throw new OwnAppRefusedError(
          "CONFLICT",
          `${bot.name} is already in ${workspace.name} as its own agent`,
        );
      const nameTaken = await this.nameHolder(
        workspace.id,
        options.name || bot.name,
        installed?.appKey,
      );
      return {
        botName: bot.name,
        workspaceName: workspace.name,
        ...(nameTaken && { nameTaken }),
      };
    });
  }

  /** Null too when nothing connects the workspace to look with; the bot then finds out by joining. */
  private async nameHolder(workspaceId: string, name: string, ownAppId?: string) {
    const holder = await bestEffort(
      "check a chat app name",
      this.installations
        .get(this.provider, workspaceId)
        .then((connection) =>
          connection ? this.manager.nameHolder(connection.credential, name, ownAppId) : null,
        ),
    );
    return holder ?? null;
  }

  /** Adds the bot as its own agent, for the space owner: in settings, or by approving its card. */
  async give(
    actor: Pick<Actor, "userId" | "spaceId">,
    botId: string,
    profile: OwnAgentProfile = {},
    options: { rejoin?: boolean } = {},
  ): Promise<{ handle: string | null }> {
    return runAsSystem("give a bot its own chat app", async () => {
      await requireSpaceOwner(this.prisma, actor);
      const { bot, workspace, connected } = await this.target(actor, botId);
      if (!connected)
        throw new OwnAppRefusedError(
          "UNPROCESSABLE_CONTENT",
          `Connect the ${workspace.name} workspace first`,
        );
      try {
        await withLease(
          this.prisma,
          `messaging-own-app:${this.provider}:${bot.id}`,
          { ttlMs: SETUP_LEASE_MS },
          async () => {
            // A platform picks an app's username when it is installed and never again.
            if (options.rejoin) await this.removeForBot(bot.id);
            await this.setUp(bot, workspace, {
              name: profile.name || bot.name,
              description: profile.description || bot.description,
            });
          },
        );
      } catch (error) {
        if (error instanceof LeaseHeldError)
          throw new OwnAppRefusedError("CONFLICT", `${bot.name} is already being added`);
        throw error;
      }
      const installed = await this.installations.forBot(this.provider, bot);
      const handle =
        installed &&
        (await bestEffort("read own chat app handle", this.manager.handle(installed.credential)));
      return { handle: handle || null };
    });
  }

  /**
   * The bot, the manager's workspace, and whether this person may add agents to it: always when it
   * is the whole deployment's workspace, otherwise once it is connected to the bot's
   * space, or by them from another of their spaces. A workspace has one connection, so theirs
   * elsewhere cannot be made again here.
   */
  private async target({ spaceId, userId }: Pick<Actor, "userId" | "spaceId">, botId: string) {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, spaceId, archivedAt: null },
      select: {
        id: true,
        userId: true,
        spaceId: true,
        name: true,
        description: true,
        color: true,
        avatarSet: true,
      },
    });
    if (!bot) throw new IsolationError("Bot not found");
    const workspace = await this.manager.workspace();
    if (this.options.allSpaces) return { bot, workspace, connected: true };
    const connection = await this.prisma.messagingInstallation.findFirst({
      where: { provider: this.provider, workspaceId: workspace.id, appKey: "" },
      select: { spaceId: true, userId: true },
    });
    // One deployment's manager must not let a space put apps into someone else's workspace.
    if (connection && connection.spaceId !== spaceId && connection.userId !== userId)
      throw new OwnAppRefusedError(
        "FORBIDDEN",
        `Someone else connected ${workspace.name} from another space, so only they can add agents to it`,
      );
    return { bot, workspace, connected: connection !== null };
  }

  private async setUp(
    bot: {
      id: string;
      userId: string;
      spaceId: string;
      color: string;
      avatarSet: string;
    },
    workspace: { id: string; name: string },
    profile: OwnAppProfile,
  ) {
    const key = { provider_botId: { provider: this.provider, botId: bot.id } };
    let app = await this.prisma.messagingApp.upsert({
      where: key,
      create: { provider: this.provider, botId: bot.id, spaceId: bot.spaceId, userId: bot.userId },
      update: {},
    });
    if (!app.externalAppId) {
      const made = await this.manager.create(profile);
      const sealed = await this.seal.put(
        JSON.stringify({ clientSecret: made.clientSecret, signingSecret: made.signingSecret }),
        context(app.id, bot),
        { recordId: appRecordId(app.id) },
      );
      app = await this.prisma.messagingApp.update({
        where: { id: app.id },
        data: {
          externalAppId: made.appId,
          clientId: made.clientId,
          secretsCiphertext: sealed.ciphertext,
        },
      });
    }
    const appId = app.externalAppId!;
    if (!app.eventsConfiguredAt) {
      await this.manager.enableEvents(appId, profile);
      app = await this.prisma.messagingApp.update({
        where: { id: app.id },
        data: { eventsConfiguredAt: new Date() },
      });
    }
    const installed = await this.prisma.messagingInstallation.findUnique({
      where: {
        provider_workspaceId_appKey: {
          provider: this.provider,
          workspaceId: workspace.id,
          appKey: appId,
        },
      },
      select: { id: true },
    });
    if (!installed) {
      const install = await this.manager.install(appId);
      if (install.workspaceId !== workspace.id)
        throw new Error("App installed in another workspace");
      await this.installations.installOwnApp({
        appKey: appId,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        credential: install.credential,
        ownerMemberId: await this.ownerMember(bot.userId, install.credential),
        bot,
      });
    }
    if (!app.iconSetAt) {
      // The picture is a nicety: the app works without it, and a later run tries again.
      const set = await bestEffort(
        "set own chat app icon",
        iconFrom(bot).then(async (image) => {
          if (!image) return false;
          await this.manager.setIcon(appId, image);
          return true;
        }),
      );
      if (set)
        await this.prisma.messagingApp.update({
          where: { id: app.id },
          data: { iconSetAt: new Date() },
        });
    }
  }

  /** The bot's owner in the workspace, by the address they proved is theirs. */
  private async ownerMember(userId: string, credential: string): Promise<string | null> {
    const owner = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, emailVerified: true },
    });
    if (!owner?.emailVerified) return null;
    const member = await bestEffort(
      "find own chat app owner",
      this.manager.memberByEmail(credential, owner.email),
    );
    return member ?? null;
  }

  /** The bot's app goes from the platform too, which uninstalls it there. */
  async removeForBot(botId: string): Promise<void> {
    await runAsSystem("remove a bot's own chat app", async () => {
      const app = await this.prisma.messagingApp.findUnique({
        where: { provider_botId: { provider: this.provider, botId } },
      });
      if (!app) return;
      if (app.externalAppId) {
        await this.installations.removeApp(app.externalAppId);
        await bestEffort("delete own chat app", this.manager.remove(app.externalAppId));
      }
      await this.prisma.messagingApp.deleteMany({ where: { id: app.id } });
    });
  }
}

export function appRecordId(appRowId: string): string {
  return `messaging-app:${appRowId}`;
}

function context(id: string, bot: { spaceId: string; userId: string }) {
  return {
    operationId: id,
    traceId: id,
    spaceId: bot.spaceId,
    userId: bot.userId,
    signal: AbortSignal.timeout(10_000),
  };
}

/** The bot's avatar as the square PNG Slack takes (512 to 2000 pixels): its photo, or as drawn in chat. */
async function iconFrom(bot: {
  id: string;
  color: string;
  avatarSet: string;
}): Promise<Blob | null> {
  const source = notificationAvatarSource(bot);
  const drawn = source.startsWith("data:image/svg+xml,");
  const photo = /^data:image\/[\w+.-]+;base64,(.+)$/.exec(source);
  if (!drawn && !photo) return null;
  // sharp is a native addon; load it only when an image is processed.
  const { default: sharp } = await import("sharp");
  const image = drawn
    ? sharp(Buffer.from(decodeURIComponent(source.slice(source.indexOf(",") + 1))), {
        density: DRAWN_AVATAR_DENSITY,
      })
        .resize(ICON_SIZE - 2 * ICON_MARGIN, ICON_SIZE - 2 * ICON_MARGIN, {
          fit: "contain",
          background: "white",
        })
        .flatten({ background: "white" })
        .extend({
          top: ICON_MARGIN,
          bottom: ICON_MARGIN,
          left: ICON_MARGIN,
          right: ICON_MARGIN,
          background: "white",
        })
    : sharp(Buffer.from(photo![1]!, "base64")).resize(ICON_SIZE, ICON_SIZE, { fit: "cover" });
  const png = await image.png().toBuffer();
  return new Blob([new Uint8Array(png)], { type: "image/png" });
}
