import { createHmac, timingSafeEqual } from "node:crypto";
import type { MessagingInstallProvider } from "@rakazo/adapter-kit";
import { MessagingInstallRefusedError } from "@rakazo/adapter-kit";
import { readBoundedJsonResponse } from "@rakazo/core";
import {
  ChatSdkMessagingSurface,
  MESSAGING_WEBHOOK_MAX_BODY_BYTES,
  readBoundedText,
} from "../../../messaging/chat-sdk-surface.js";
import { messagingPlatformsFromEnv } from "../../../messaging/messaging-platforms.js";
import { SlackChannelDirectory } from "./slack-channel-directory.js";
import { slackOutbound } from "./slack-messaging.js";

const MAX_OAUTH_RESPONSE_BYTES = 64 * 1024;
/** What Slack answers for a code the person can get again by starting over. */
const SLACK_REFUSED_CODES = new Set(["invalid_code", "code_already_used"]);

export const SLACK_BOT_SCOPES = [
  "app_mentions:read",
  "chat:write",
  "channels:read",
  "channels:history",
  // Lets a bot join a public channel when someone asks it to in chat.
  "channels:join",
  "groups:read",
  "groups:history",
  "im:read",
  "im:write",
  "im:history",
  "mpim:read",
  "mpim:history",
  "users:read",
  "reactions:read",
  "reactions:write",
  "files:read",
  "files:write",
];

export class SlackInstallProvider implements MessagingInstallProvider {
  readonly provider = "slack";
  readonly capabilities = { direct: true, groups: true, receipt: "reaction" as const, files: true };
  readonly outbound = slackOutbound;
  constructor(
    private readonly config: {
      clientId: string;
      clientSecret: string;
      signingSecret: string;
      redirectUri: string;
    },
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  authorizeUrl(state: string): string {
    const url = new URL("https://slack.com/oauth/v2/authorize");
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      scope: SLACK_BOT_SCOPES.join(","),
      redirect_uri: this.config.redirectUri,
      state,
    }).toString();
    return url.toString();
  }

  async exchange(code: string) {
    const response = await this.fetcher("https://slack.com/api/oauth.v2.access", {
      method: "POST",
      body: new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        redirect_uri: this.config.redirectUri,
        code,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const result = await readBoundedJsonResponse<{
      ok?: boolean;
      access_token?: string;
      team?: { id?: string; name?: string };
      authed_user?: { id?: string };
      is_enterprise_install?: boolean;
      refresh_token?: string;
      error?: string;
    }>(response, MAX_OAUTH_RESPONSE_BYTES).catch(() => undefined);
    if (response.ok && result?.ok === false && SLACK_REFUSED_CODES.has(result.error ?? ""))
      throw new MessagingInstallRefusedError("Slack workspace authorization failed");
    // Org-wide installs need distinct lifecycle support.
    if (response.ok && result?.ok && result.is_enterprise_install)
      throw new MessagingInstallRefusedError("Slack workspace authorization failed");
    // Rotating tokens are an app setting this does not support, so they are a fault too.
    if (
      !response.ok ||
      !result?.ok ||
      !result.access_token ||
      !result.team?.id ||
      result.refresh_token
    )
      throw new Error("Slack workspace authorization failed");
    return {
      workspaceId: result.team.id,
      workspaceName: result.team.name ?? "Slack",
      credential: result.access_token,
      ...(result.authed_user?.id ? { ownerId: result.authed_user.id } : {}),
    };
  }

  surface(credential: string, signingSecret = this.config.signingSecret) {
    return new ChatSdkMessagingSurface(
      messagingPlatformsFromEnv({ slackBotToken: credential, slackSigningSecret: signingSecret }),
    );
  }

  channels(credential: string) {
    return new SlackChannelDirectory(credential, this.fetcher);
  }

  /**
   * Event payloads name their app (`api_app_id`); Slack's URL check carries none, so a bot's own
   * app's request URL names it in `?app=`. Either only picks the secret to verify with: nothing
   * is trusted before the signature is.
   */
  async parseWebhook(
    request: Request,
    appSigningSecret?: (externalAppId: string) => Promise<string | null>,
  ) {
    const body = await readBoundedText(request, MESSAGING_WEBHOOK_MAX_BODY_BYTES);
    if (body === null) throw new Error("Invalid webhook");
    const named =
      slackAppId(bodyAppId(body)) ?? slackAppId(new URL(request.url).searchParams.get("app"));
    const ownSecret = named && appSigningSecret ? await appSigningSecret(named) : null;
    const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
    const signature = request.headers.get("x-slack-signature") ?? "";
    if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300)
      throw new Error("Invalid webhook");
    const expected = `v0=${createHmac("sha256", ownSecret ?? this.config.signingSecret)
      .update(`v0:${timestamp}:${body}`)
      .digest("hex")}`;
    if (
      signature.length !== expected.length ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    )
      throw new Error("Invalid webhook");
    const payload = JSON.parse(body) as {
      type?: string;
      challenge?: string;
      team_id?: string;
      event?: { type?: string };
    };
    return {
      request: new Request(request.url, { method: request.method, headers: request.headers, body }),
      workspaceId: payload.team_id,
      appKey: ownSecret && named ? named : "",
      challenge: payload.type === "url_verification" ? payload.challenge : undefined,
      uninstalled: payload.event?.type === "app_uninstalled",
    };
  }
}

/** The app an unverified Slack body names, read only to choose its signing secret. */
function bodyAppId(body: string): unknown {
  try {
    return (JSON.parse(body) as { api_app_id?: unknown } | null)?.api_app_id;
  } catch {
    // Not JSON: the signature check below refuses it.
    return undefined;
  }
}

function slackAppId(value: unknown): string | undefined {
  return typeof value === "string" && /^A[A-Z0-9]{1,30}$/.test(value) ? value : undefined;
}
