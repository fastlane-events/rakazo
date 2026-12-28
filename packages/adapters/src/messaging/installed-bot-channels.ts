import type {
  BotChatChannel,
  ChatFileOptions,
  ChatPerson,
  ChatPost,
  ChatReadOptions,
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
    const connection = await this.connection(bot);
    const channel = await connection?.directory.find(name);
    return connection && channel ? { ...channel, ...connection.at } : null;
  }

  async findPeople(bot: { id: string; spaceId: string }, name: string) {
    const connection = await this.connection(bot);
    return connection ? connection.directory.findPeople(name) : null;
  }

  async openDirect(
    bot: { id: string; spaceId: string },
    person: ChatPerson,
  ): Promise<BotChatChannel | null> {
    const connection = await this.connection(bot);
    if (!connection) return null;
    const id = await connection.directory.openDirect(person.id);
    return { id, name: person.name, isPrivate: true, isMember: true, ...connection.at };
  }

  private async connection(bot: { id: string; spaceId: string }) {
    if (!this.provider.channels || !this.store.forBot) return null;
    const installation = await this.store.forBot(this.provider.provider, bot);
    return installation
      ? {
          directory: this.provider.channels(installation.credential),
          at: {
            provider: installation.provider,
            workspaceId: installation.workspaceId,
            installationId: installation.id,
          },
        }
      : null;
  }

  async join(channel: BotChatChannel) {
    return (await this.directoryOf(channel)).join(channel.id);
  }

  async read(channel: BotChatChannel, options: ChatReadOptions) {
    return (await this.directoryOf(channel)).read(channel.id, options);
  }

  async file(channel: BotChatChannel, fileId: string, options: ChatFileOptions) {
    return (await this.directoryOf(channel)).file(channel.id, fileId, options);
  }

  async post(channel: BotChatChannel, message: ChatPost) {
    return (await this.directoryOf(channel)).post(channel.id, message);
  }

  private async directoryOf(channel: BotChatChannel) {
    const installation = await this.store.getById(channel.installationId);
    if (!installation || !this.provider.channels) throw new Error("Messaging connection is gone");
    return this.provider.channels(installation.credential);
  }
}
