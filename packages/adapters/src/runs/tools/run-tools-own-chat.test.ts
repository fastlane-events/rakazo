import type { BotChatChannel } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { ownChatTools, preparePostToChannel } from "./run-tools-own-chat.js";

const channel: BotChatChannel = {
  provider: "slack",
  workspaceId: "T-1",
  installationId: "install-1",
  id: "C-1",
  name: "design",
  isPrivate: false,
  isMember: true,
};

function setup(
  options: {
    channel?: Partial<BotChatChannel>;
    ownerStartedRun?: boolean;
    tainted?: boolean;
    askedHere?: boolean;
  } = {},
) {
  const channels = {
    find: vi.fn(async () => ({ ...channel, ...options.channel })),
    read: vi.fn(async () => [{ id: "1.1", time: "", from: "Ada", text: "Hi" }]),
    file: vi.fn(async () => ({ name: "recap $(x) 2026.docm", content: new Uint8Array([1, 2]) })),
  };
  const writeFile = vi.fn(async () => undefined);
  const ctx = {
    bot: { id: "bot-1", name: "Marketing", spaceId: "space-1" },
    run: { trigger: "messaging" },
    thread: { id: "thread-1" },
    source: { ownerStartedRun: options.ownerStartedRun ?? true },
    state: { tainted: options.tainted ?? false, earlierAttempt: Promise.resolve(false) },
    trust: { receivedOutsideMessage: async () => false },
    secrets: ["fake-secret"],
    context: { signal: new AbortController().signal },
    computer: { mode: "dedicated", get: async () => ({}), checkpoint: { markDirty: vi.fn() } },
    deps: {
      sandbox: { writeFile },
      messaging: { channels },
      prisma: {
        externalConversation: { findFirst: async () => (options.askedHere ? { id: "c" } : null) },
      },
    },
  } as never;
  const read = (args: Record<string, unknown> = {}) =>
    ownChatTools.read_channel!(ctx, {
      args: { channel: "#design", ...args },
      finish: async (result: unknown) => result,
    } as never);
  const open = () =>
    ownChatTools.open_channel_file!(ctx, {
      name: "open_channel_file",
      args: { channel: "#design", file: "F-1" },
      finish: async (result: unknown) => result,
    } as never);
  return { channels, ctx, open, read, writeFile };
}

describe("post_to_channel", () => {
  const post = { channel: "#design", message: "New draft fake-secret" };

  it("posts the owner's own request at once, without secrets", async () => {
    const prepared = await preparePostToChannel(setup().ctx, post);
    expect(prepared).toMatchObject({ heldForApproval: false, summary: undefined });
    expect(JSON.stringify(prepared)).not.toContain("fake-secret");
  });

  it.each([{ ownerStartedRun: false }, { tainted: true }])(
    "waits for approval of the exact text when outside words may have asked: %o",
    async (options) => {
      await expect(preparePostToChannel(setup(options).ctx, post)).resolves.toMatchObject({
        heldForApproval: true,
        summary: { title: "Post in #design?", lines: [expect.stringContaining("New draft")] },
      });
    },
  );

  it("takes a copied Slack link as the message to reply under", async () => {
    const thread = "https://example.slack.com/archives/C-1/p1700000009000100";
    await expect(preparePostToChannel(setup().ctx, { ...post, thread })).resolves.toMatchObject({
      args: { thread: "1700000009.000100" },
    });
  });
});

describe("open_channel_file", () => {
  it("copies a shared file of any type to the bot's computer", async () => {
    const { open, writeFile } = setup();
    const path = "attachments/F-1-recap_x_2026.docm";
    await expect(open()).resolves.toEqual({ name: "recap $(x) 2026.docm", path, size: 2 });
    expect(writeFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ path }),
      expect.anything(),
    );
  });

  it("keeps a private channel's files from someone who asks elsewhere", async () => {
    const { channels, open } = setup({ channel: { isPrivate: true }, ownerStartedRun: false });
    await expect(open()).resolves.toMatchObject({ error: expect.stringContaining("private") });
    expect(channels.file).not.toHaveBeenCalled();
  });
});

describe("read_channel", () => {
  it("reads a channel the bot is in", async () => {
    await expect(setup().read()).resolves.toMatchObject({
      channel: "#design",
      messages: [{ from: "Ada" }],
    });
  });

  it("keeps a private channel from someone who asks elsewhere", async () => {
    const secret = { channel: { isPrivate: true }, ownerStartedRun: false };
    const elsewhere = setup(secret);
    await expect(elsewhere.read()).resolves.toMatchObject({
      error: expect.stringContaining("private"),
    });
    expect(elsewhere.channels.read).not.toHaveBeenCalled();
    await expect(setup({ ...secret, askedHere: true }).read()).resolves.toHaveProperty("messages");
    await expect(setup({ channel: { isPrivate: true } }).read()).resolves.toHaveProperty(
      "messages",
    );
  });

  it("asks to join a channel first", async () => {
    await expect(setup({ channel: { isMember: false } }).read()).resolves.toMatchObject({
      error: expect.stringContaining("join_channel"),
    });
  });
});
