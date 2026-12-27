import type { MessagingSurface, SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { SlackAppManager } from "../providers/messaging/slack/slack-app-manager.js";
import { SlackInstallProvider } from "../providers/messaging/slack/slack-install-provider.js";
import type { SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { InstalledBotChannels } from "./installed-bot-channels.js";
import { InstalledMessagingSurface } from "./installed-messaging-surface.js";
import { MessagingInstallations } from "./messaging-installations.js";
import { MessagingOwnApps } from "./messaging-own-apps.js";

export function installedMessaging(
  prisma: PrismaClient,
  secrets: SecretStore,
  config: {
    slackClientId?: string;
    slackClientSecret?: string;
    slackSigningSecret?: string;
    apiUrl?: string;
    /** Where Slack posts events: the ingress's public origin, else the API's. */
    inboundOrigin?: string;
    /** A Slack manager app's user token: bots can then get Slack apps of their own. */
    slackManagerUserToken?: string;
    /** Every space on this server may add agents to the manager app's workspace. */
    slackManagerAllSpaces?: boolean;
    /** The deployment key that seals bots' own apps' secrets. */
    encryptionKey?: string;
  },
  fallback: MessagingSurface | undefined,
  cleanupJobs: SecretCleanupDeps["jobs"],
): { messaging: MessagingSurface | undefined; installations: MessagingInstallations | undefined } {
  if (
    (config.slackClientId || config.slackClientSecret) &&
    (!config.slackClientId ||
      !config.slackClientSecret ||
      !config.slackSigningSecret ||
      !config.apiUrl)
  )
    throw new Error(
      "Slack workspace installs require client ID, client secret, signing secret and API_URL",
    );
  if (
    !config.slackClientId ||
    !config.slackClientSecret ||
    !config.slackSigningSecret ||
    !config.apiUrl
  )
    return { messaging: fallback, installations: undefined };
  const redirectUri = new URL("/api/v1/messaging/install/slack/callback", config.apiUrl).toString();
  const provider = new SlackInstallProvider({
    clientId: config.slackClientId,
    clientSecret: config.slackClientSecret,
    signingSecret: config.slackSigningSecret,
    redirectUri,
  });
  const appSeal = config.encryptionKey ? new EncryptedSecretStore(config.encryptionKey) : undefined;
  const installations = new MessagingInstallations(prisma, secrets, provider, cleanupJobs, appSeal);
  const ownApps =
    config.slackManagerUserToken && appSeal
      ? new MessagingOwnApps(
          prisma,
          installations,
          new SlackAppManager({
            managerToken: config.slackManagerUserToken,
            redirectUri,
            webhookUrl: new URL(
              "/api/v1/messaging/webhook/slack",
              config.inboundOrigin ?? config.apiUrl,
            ).toString(),
          }),
          appSeal,
          { allSpaces: config.slackManagerAllSpaces ?? false },
        )
      : undefined;
  installations.ownApps = ownApps;
  const messaging = new InstalledMessagingSurface(installations, provider, fallback);
  messaging.ownAgents = ownApps;
  messaging.channels = new InstalledBotChannels(installations, provider);
  return { messaging, installations };
}
