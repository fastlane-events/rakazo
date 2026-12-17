import type {
  BotChatChannel,
  MessagingBotChannels,
  MessagingInstallationStore,
  MessagingInstallProvider,
} from "@rakazo/adapter-kit";

/** Channels of the workspace a bot answers in, through the connection it answers through. */
export class InstalledBotChannels implements MessagingBotChannels {
  constructor(
    private readonly store: MessagingInstallationStore,
    private readonly provider: MessagingInstallProvider,
  ) {}

  async find(bot: { id: string; spaceId: string }, name: string): Promise<BotChatChannel | null> {
    if (!this.provider.channels || !this.store.forBot) return null;
    const installation = await this.store.forBot(this.provider.provider, bot);
    if (!installation) return null;
    const channel = await this.provider.channels(installation.credential).find(name);
    return channel
      ? {
          ...channel,
          provider: installation.provider,
          workspaceId: installation.workspaceId,
          installationId: installation.id,
        }
      : null;
  }

  async join(channel: BotChatChannel) {
    const installation = await this.store.getById(channel.installationId);
    if (!installation || !this.provider.channels) throw new Error("Messaging connection is gone");
    return this.provider.channels(installation.credential).join(channel.id);
  }
}
