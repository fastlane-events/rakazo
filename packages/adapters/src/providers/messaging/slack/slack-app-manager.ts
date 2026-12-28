import type { TakenAgentName } from "@rakazo/adapter-kit";
import { readBoundedJsonResponse } from "@rakazo/core";
import type { OwnAppManager, OwnAppProfile } from "../../../messaging/messaging-own-apps.js";
import { SlackChannelDirectory } from "./slack-channel-directory.js";
import { SLACK_BOT_SCOPES } from "./slack-install-provider.js";

const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_USERS_RESPONSE_BYTES = 8 * 1024 * 1024;
/** 200 members a page; a workspace with more than 5000 is searched no further. */
const MAX_USER_PAGES = 25;
const USERNAME_MAX_LENGTH = 21;
/** What the deployment's own app subscribes to, so a bot's own app hears the same. */
const BOT_EVENTS = [
  "app_mention",
  "app_uninstalled",
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
  "reaction_added",
];

/**
 * The shared app's scopes, plus finding the bot's owner among the workspace's members and, with
 * `agent_view` below, being labelled an agent instead of an app.
 */
const OWN_APP_SCOPES = [...SLACK_BOT_SCOPES, "users:read.email", "assistant:write"];

type SlackMember = {
  id?: unknown;
  name?: unknown;
  deleted?: unknown;
  is_bot?: unknown;
  profile?: { real_name?: unknown; api_app_id?: unknown };
};

/** The username Slack makes from an app's name: "Dana's Helper" is `dana_s_helper`. */
function slackUsername(name: string): string {
  return name
    .toLowerCase()
    .replaceAll("-", "")
    .replace(/[^\p{L}\p{N}._]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, USERNAME_MAX_LENGTH);
}

type SlackResult = { ok?: boolean; error?: string } & Record<string, unknown>;

/**
 * Makes, installs and removes Slack apps of their own for bots through a manager app's user
 * token (`app_configurations:read`, `app_configurations:write`, `managed_apps:install`).
 */
export class SlackAppManager implements OwnAppManager {
  readonly provider = "slack";
  constructor(
    private readonly config: {
      managerToken: string;
      /** The deployment app's OAuth redirect; a managed install never visits it. */
      redirectUri: string;
      /** `/api/v1/messaging/webhook/slack` on the public inbound origin. */
      webhookUrl: string;
    },
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async workspace() {
    const result = await this.call("auth.test", {});
    const id = typeof result.team_id === "string" ? result.team_id : "";
    if (!id) throw new Error("Slack manager token has no workspace");
    return { id, name: typeof result.team === "string" ? result.team : "Slack" };
  }

  async create(profile: OwnAppProfile) {
    // No event subscription yet: Slack checks its URL at once, before we hold the secret it signs with.
    const result = await this.call("apps.manifest.create", {
      manifest: JSON.stringify(this.manifest(profile)),
    });
    const credentials = (result.credentials ?? {}) as Record<string, unknown>;
    const appId = result.app_id;
    const {
      client_id: clientId,
      client_secret: clientSecret,
      signing_secret: signingSecret,
    } = credentials;
    if (
      typeof appId !== "string" ||
      typeof clientId !== "string" ||
      typeof clientSecret !== "string" ||
      typeof signingSecret !== "string"
    )
      throw new Error("Slack returned an incomplete app");
    return { appId, clientId, clientSecret, signingSecret };
  }

  async enableEvents(appId: string, profile: OwnAppProfile) {
    await this.call("apps.manifest.update", {
      app_id: appId,
      manifest: JSON.stringify(this.manifest(profile, appId)),
    });
  }

  async install(appId: string) {
    const result = await this.call("apps.managedInstall", { app_id: appId });
    const tokens = (result.api_access_tokens ?? {}) as Record<string, unknown>;
    const credential = tokens.bot_access_token;
    const workspaceId = result.team_id;
    if (typeof credential !== "string" || !credential || typeof workspaceId !== "string")
      throw new Error("Slack installed the app without a bot token");
    return { workspaceId, credential };
  }

  async handle(credential: string) {
    const result = await this.call("auth.test", {}, credential);
    return typeof result.user === "string" && result.user ? result.user : null;
  }

  async memberByEmail(credential: string, email: string) {
    const result = await this.call("users.lookupByEmail", { email }, credential);
    const id = (result.user as { id?: unknown } | undefined)?.id;
    return typeof id === "string" && id ? id : null;
  }

  /** Slack usernames share one namespace with channel names, and a taken one gets a number. */
  async nameHolder(
    credential: string,
    name: string,
    ownAppId?: string,
  ): Promise<TakenAgentName | null> {
    const username = slackUsername(name);
    if (!username) return null;
    const [channel, member] = await Promise.all([
      new SlackChannelDirectory(credential, this.fetcher).find(username),
      this.memberNamed(credential, username),
    ]);
    // Another space's private channel stays unnamed; the bot learns of it by joining.
    if (channel && !channel.isPrivate) return { username, by: "channel", name: channel.name };
    if (!member || (ownAppId && member.profile?.api_app_id === ownAppId)) return null;
    const connection = await this.call("auth.test", {}, credential);
    return {
      username,
      by: member.id === connection.user_id ? "connection" : member.is_bot ? "agent" : "person",
      name: typeof member.profile?.real_name === "string" ? member.profile.real_name : username,
    };
  }

  private async memberNamed(credential: string, username: string) {
    let cursor = "";
    for (let page = 0; page < MAX_USER_PAGES; page++) {
      const result = await this.send(
        "users.list",
        new URLSearchParams({ limit: "200", ...(cursor ? { cursor } : {}) }),
        credential,
        MAX_USERS_RESPONSE_BYTES,
      );
      const members = (result.members ?? []) as SlackMember[];
      const match = members.find((member) => member.name === username && !member.deleted);
      if (match) return match;
      cursor =
        (result.response_metadata as { next_cursor?: string } | undefined)?.next_cursor ?? "";
      if (!cursor) return null;
    }
    return null;
  }

  async setIcon(appId: string, image: Blob) {
    const form = new FormData();
    form.set("app_id", appId);
    form.set("file", image, "icon.png");
    await this.send("apps.icon.set", form);
  }

  async remove(appId: string) {
    await this.call("apps.manifest.delete", { app_id: appId });
  }

  /** The whole manifest: `apps.manifest.update` replaces it. */
  private manifest(profile: OwnAppProfile, eventsForAppId?: string) {
    const requestUrl = new URL(this.config.webhookUrl);
    // Slack's URL check names no app, so the URL does; events name theirs in the body.
    if (eventsForAppId) requestUrl.searchParams.set("app", eventsForAppId);
    return {
      display_information: {
        name: profile.name.slice(0, 35),
        ...(profile.description ? { description: profile.description.slice(0, 139) } : {}),
      },
      features: {
        app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
        bot_user: { display_name: profile.name.slice(0, 80), always_online: true },
        // Slack requires the description here.
        agent_view: { agent_description: (profile.description || profile.name).slice(0, 300) },
      },
      oauth_config: {
        redirect_urls: [this.config.redirectUri],
        scopes: { bot: OWN_APP_SCOPES },
      },
      settings: {
        ...(eventsForAppId
          ? {
              event_subscriptions: {
                request_url: requestUrl.toString(),
                bot_events: BOT_EVENTS,
              },
            }
          : {}),
        org_deploy_enabled: false,
        socket_mode_enabled: false,
        token_rotation_enabled: false,
      },
    };
  }

  private call(method: string, args: Record<string, string>, token?: string) {
    return this.send(method, new URLSearchParams(args), token);
  }

  private async send(
    method: string,
    body: URLSearchParams | FormData,
    token = this.config.managerToken,
    maxBytes = MAX_RESPONSE_BYTES,
  ): Promise<SlackResult> {
    const response = await this.fetcher(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const result = await readBoundedJsonResponse<SlackResult>(response, maxBytes).catch(
      (error: unknown) => {
        throw new Error(`Slack ${method} answered unreadably`, { cause: error });
      },
    );
    if (!response.ok || !result.ok)
      throw new Error(`Slack ${method} failed: ${result?.error ?? response.status}`);
    return result;
  }
}
