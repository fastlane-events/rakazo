import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
  SpaceOwnerRequiredError,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SlackAppManager } from "../providers/messaging/slack/slack-app-manager.js";
import { SlackInstallProvider } from "../providers/messaging/slack/slack-install-provider.js";
import { joinSlackTools, prepareJoinSlack } from "../runs/tools/run-tools-join-slack.js";
import { fakeCleanupJobs } from "../secrets/secret-cleanup.test-support.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { MessagingInstallations } from "./messaging-installations.js";
import { MessagingOwnApps } from "./messaging-own-apps.js";

const describePostgres =
  process.env.VERIFY_DATABASE && process.env.DATABASE_URL ? describe : describe.skip;

describePostgres("a bot's own Slack app (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let close: () => Promise<void>;
  let installations: MessagingInstallations;
  let ownApps: MessagingOwnApps;
  const actors: Actor[] = [];
  const bots: string[] = [];
  const seal = new EncryptedSecretStore("fake-test-encryption-key");
  let failInstall = true;
  let channels: Array<{ id: string; name: string; is_private?: boolean }> = [];
  let members: Array<Record<string, unknown>> = [];
  const slack = vi.fn<typeof fetch>(async (input, init) => {
    const method = String(input).replace("https://slack.com/api/", "");
    const form = init?.body instanceof URLSearchParams ? init.body : undefined;
    switch (method) {
      case "oauth.v2.access":
        return Response.json({
          ok: true,
          access_token: "fake-deployment-token",
          team: { id: "T-OWN", name: "Example workspace" },
          authed_user: { id: "U-OWNER" },
        });
      case "auth.test":
        return Response.json({
          ok: true,
          team_id: "T-OWN",
          team: "Example workspace",
          user: "own_bot",
          user_id: "U-CONNECTION",
        });
      case "conversations.list":
        return Response.json({ ok: true, channels });
      case "users.list":
        return Response.json({ ok: true, members });
      case "users.lookupByEmail":
        return Response.json({ ok: true, user: { id: "U-COLLEAGUE" } });
      case "apps.manifest.create":
        return Response.json({
          ok: true,
          app_id: "A0OWN",
          credentials: {
            client_id: "fake-own-client",
            client_secret: "fake-own-client-secret",
            signing_secret: "fake-own-signing-secret",
          },
        });
      case "apps.icon.set":
      case "apps.manifest.update":
      case "apps.manifest.delete":
        return Response.json({ ok: true });
      case "apps.managedInstall":
        if (failInstall) return Response.json({ ok: false, error: "installation_failed" });
        return Response.json({
          ok: true,
          app_id: form?.get("app_id"),
          team_id: "T-OWN",
          api_access_tokens: { bot_access_token: "fake-own-bot-token" },
        });
      default:
        return Response.json({ ok: false, error: "unknown_method" });
    }
  });
  const calls = (method: string) =>
    slack.mock.calls.filter(([input]) => String(input).endsWith(`/${method}`));
  const manifestOf = (method: string, index = 0) =>
    JSON.parse((calls(method)[index]![1]!.body as URLSearchParams).get("manifest")!);

  beforeAll(async () => {
    const db = createDb(process.env.DATABASE_URL!);
    prisma = db.prisma;
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    for (let i = 0; i < 2; i++) {
      const ids = await runAsSystem("own app fixtures", () =>
        provisionMessagingIdentity(prisma, { provider: "own-app-test", address: `fake-${i}` }),
      );
      actors.push({
        spaceId: ids.spaceId,
        userId: ids.userId,
        email: "fake@example.test",
        isDeploymentOwner: false,
      });
      bots.push(ids.botId);
    }
    installations = new MessagingInstallations(
      prisma,
      seal,
      new SlackInstallProvider(
        {
          clientId: "fake-client",
          clientSecret: "fake-client-secret",
          signingSecret: "fake-signing-secret",
          redirectUri: "https://app.example.test/callback",
        },
        slack,
      ),
      fakeCleanupJobs().jobs,
      seal,
    );
    ownApps = new MessagingOwnApps(
      prisma,
      installations,
      new SlackAppManager(
        {
          managerToken: "fake-manager-token",
          redirectUri: "https://app.example.test/callback",
          webhookUrl: "https://inbound.example.test/api/v1/messaging/webhook/slack",
        },
        slack,
      ),
      seal,
    );
    installations.ownApps = ownApps;
    // The workspace is connected to the first space through the deployment's own app.
    const state = await runAsTenant(
      actors[0]!,
      async () =>
        new URL(await installations.start(actors[0]!, bots[0]!)).searchParams.get("state")!,
    );
    await installations.complete(actors[0]!, state, "code");
  });
  afterAll(async () => {
    if (prisma)
      for (const actor of actors) {
        await asSystem(prisma).organization.deleteMany({ where: { id: actor.spaceId } });
        await asSystem(prisma).user.deleteMany({ where: { id: actor.userId } });
      }
    await close?.();
  });

  it("lets only the space owner give a bot its own app, in a workspace connected to that space", async () => {
    const outsider = { ...actors[1]!, spaceId: actors[0]!.spaceId };
    await expect(ownApps.give(outsider, bots[0]!)).rejects.toBeInstanceOf(SpaceOwnerRequiredError);
    expect(await ownApps.bots(outsider)).toEqual([]);
    // The second space owns its bot, but someone else connected the manager's workspace.
    await expect(ownApps.give(actors[1]!, bots[1]!)).rejects.toMatchObject({ kind: "FORBIDDEN" });
    await expect(
      ownApps.preview(actors[1]!.spaceId, bots[1]!, actors[1]!.userId),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(calls("apps.manifest.create")).toHaveLength(0);
  });

  it("counts the workspace its owner connected from another of their spaces", async () => {
    const connection = { provider: "slack", workspaceId: "T-OWN", appKey: "" };
    const own = { userId: actors[0]!.userId, spaceId: actors[0]!.spaceId, botId: bots[0]! };
    const preview = () => ownApps.preview(actors[1]!.spaceId, bots[1]!, actors[1]!.userId);
    const db = asSystem(prisma).messagingInstallation;
    await db.updateMany({ where: connection, data: { userId: actors[1]!.userId } });
    await expect(preview()).resolves.toMatchObject({ workspaceName: "Example workspace" });
    await db.updateMany({ where: connection, data: own });
    await expect(preview()).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("offers a link that connects the workspace when nobody has", async () => {
    const connection = { provider: "slack", workspaceId: "T-OWN", appKey: "" };
    const db = asSystem(prisma).messagingInstallation;
    await db.updateMany({ where: connection, data: { workspaceId: "T-ELSEWHERE" } });
    await expect(ownApps.preview(actors[1]!.spaceId, bots[1]!, actors[1]!.userId)).resolves.toEqual(
      { connectUrl: expect.stringMatching(/^https:\/\/slack\.com\/oauth.*state=/) },
    );
    await expect(ownApps.give(actors[1]!, bots[1]!)).rejects.toMatchObject({
      kind: "UNPROCESSABLE_CONTENT",
    });
    await db.updateMany({
      where: { ...connection, workspaceId: "T-ELSEWHERE" },
      data: { workspaceId: "T-OWN" },
    });
  });

  it("picks up after a failed install without making a second app", async () => {
    await expect(ownApps.give(actors[0]!, bots[0]!)).rejects.toThrow("installation_failed");
    const app = await asSystem(prisma).messagingApp.findFirstOrThrow({
      where: { botId: bots[0]! },
    });
    expect(app).toMatchObject({ externalAppId: "A0OWN", clientId: "fake-own-client" });
    expect(app.eventsConfiguredAt).not.toBeNull();
    expect(app.secretsCiphertext).not.toContain("fake-own-signing-secret");

    failInstall = false;
    await ownApps.give(actors[0]!, bots[0]!);
    expect(calls("apps.manifest.create")).toHaveLength(1);
    expect(calls("apps.manifest.update")).toHaveLength(1);
    expect(calls("apps.managedInstall")).toHaveLength(2);
    // Events are subscribed only once the secret that answers Slack's URL check is saved.
    expect(manifestOf("apps.manifest.create").settings.event_subscriptions).toBeUndefined();
    expect(manifestOf("apps.manifest.update").settings.event_subscriptions).toMatchObject({
      request_url: "https://inbound.example.test/api/v1/messaging/webhook/slack?app=A0OWN",
      bot_events: expect.arrayContaining(["app_mention", "message.im", "app_uninstalled"]),
    });

    // Slack labels it an agent, not an app.
    const manifest = manifestOf("apps.manifest.update");
    expect(manifest.features.agent_view.agent_description).toBeTruthy();
    expect(manifest.oauth_config.scopes.bot).toContain("assistant:write");
    // A bot without a photo gets the avatar drawn for it in chat.
    expect(calls("apps.icon.set")).toHaveLength(1);
    const icon = (calls("apps.icon.set")[0]![1]!.body as FormData).get("file") as Blob;
    const { default: sharp } = await import("sharp");
    const image = sharp(Buffer.from(await icon.arrayBuffer()));
    expect(await image.metadata()).toMatchObject({ format: "png", width: 512, height: 512 });
    expect((await image.stats()).channels.some(({ stdev }) => stdev > 0)).toBe(true);

    // Done: another run changes nothing.
    await ownApps.give(actors[0]!, bots[0]!);
    expect(calls("apps.managedInstall")).toHaveLength(2);
    expect(await ownApps.bots(actors[0]!)).toEqual([
      expect.objectContaining({ id: bots[0], ownApp: true }),
    ]);
  });

  it("keeps the deployment's app as the workspace's default beside the bot's own", async () => {
    const deployment = await installations.get("slack", "T-OWN");
    expect(deployment).toMatchObject({ appKey: "", credential: "fake-deployment-token" });
    expect(deployment).not.toHaveProperty("signingSecret");
    const own = await installations.get("slack", "T-OWN", "A0OWN");
    expect(own).toMatchObject({
      appKey: "A0OWN",
      botId: bots[0],
      credential: "fake-own-bot-token",
      signingSecret: "fake-own-signing-secret",
      ownerAddress: "T-OWN:U-OWNER",
    });
    expect(await installations.appSigningSecret("slack", "A0OWN")).toBe("fake-own-signing-secret");
    expect(await installations.appSigningSecret("slack", "A0OTHER")).toBeNull();

    const { installations: listed } = await installations.list(actors[0]!);
    expect(listed.find((row) => row.id === own!.id)).toMatchObject({ ownApp: true });
    expect(listed.find((row) => row.id === own!.id)).not.toHaveProperty("bots");
    await expect(installations.setBot(actors[0]!, own!.id, bots[0]!)).rejects.toMatchObject({
      kind: "CONFLICT",
    });
  });

  it("removes the app from Slack and its installation with the bot", async () => {
    await installations.removeForBot({
      id: bots[0]!,
      spaceId: actors[0]!.spaceId,
      userId: actors[0]!.userId,
    });
    expect(calls("apps.manifest.delete")).toHaveLength(1);
    expect(await installations.get("slack", "T-OWN", "A0OWN")).toBeNull();
    expect(await asSystem(prisma).messagingApp.count({ where: { botId: bots[0]! } })).toBe(0);
  });

  it("disconnecting a bot's own app removes the app, leaving the deployment's connection", async () => {
    // The bot's removal above took the connection answering as it; connect again.
    const state = await runAsTenant(
      actors[0]!,
      async () =>
        new URL(await installations.start(actors[0]!, bots[0]!)).searchParams.get("state")!,
    );
    await installations.complete(actors[0]!, state, "code");
    await ownApps.give(actors[0]!, bots[0]!);
    const own = await installations.get("slack", "T-OWN", "A0OWN");
    await installations.remove(actors[0]!, own!.id);
    expect(calls("apps.manifest.delete")).toHaveLength(1);
    expect(await asSystem(prisma).messagingApp.count({ where: { botId: bots[0]! } })).toBe(0);
    expect(await installations.get("slack", "T-OWN")).not.toBeNull();
  });

  it("adds a colleague's bot from their own space when the workspace is the whole server's", async () => {
    const everyone = new MessagingOwnApps(
      prisma,
      installations,
      new SlackAppManager(
        {
          managerToken: "fake-manager-token",
          redirectUri: "https://app.example.test/callback",
          webhookUrl: "https://inbound.example.test/api/v1/messaging/webhook/slack",
        },
        slack,
      ),
      seal,
      { allSpaces: true },
    );
    const colleague = actors[1]!;
    const setVerified = (emailVerified: boolean) =>
      asSystem(prisma).user.update({ where: { id: colleague.userId }, data: { emailVerified } });
    const added = async () => {
      await expect(
        everyone.preview(colleague.spaceId, bots[1]!, colleague.userId),
      ).resolves.toMatchObject({ workspaceName: "Example workspace" });
      await expect(everyone.give(colleague, bots[1]!)).resolves.toEqual({ handle: "own_bot" });
      const own = await installations.get("slack", "T-OWN", "A0OWN");
      await everyone.removeForBot(bots[1]!);
      return own;
    };

    // Still only for the owner of the bot's space.
    await expect(
      everyone.give({ ...actors[0]!, spaceId: colleague.spaceId }, bots[1]!),
    ).rejects.toBeInstanceOf(SpaceOwnerRequiredError);

    await setVerified(true);
    expect(await added()).toMatchObject({
      spaceId: colleague.spaceId,
      botId: bots[1],
      ownerAddress: "T-OWN:U-COLLEAGUE",
    });
    // An address nobody proved is theirs never makes someone in Slack the bot's owner.
    await setVerified(false);
    expect(await added()).toMatchObject({ ownerAddress: null });
  });

  it("adds the bot from chat only once a space owner approved its card", async () => {
    const bot = await asSystem(prisma).bot.findUniqueOrThrow({
      where: { id: bots[0]! },
      select: { id: true, spaceId: true, name: true },
    });
    const chat = (userId: string) =>
      ({ deps: { messaging: { ownAgents: ownApps } }, bot, run: { userId } }) as never;
    const ctx = chat(actors[0]!.userId);
    const run = (request: Record<string, unknown>) =>
      joinSlackTools.join_slack!(ctx, {
        applied: { effect: { request } },
        finish: async (result: unknown) => result,
      } as never) as Promise<Record<string, unknown>>;

    // The card says plainly what will happen, before anything is made.
    const card = await prepareJoinSlack(ctx, {});
    expect(card).toMatchObject({
      args: { name: bot.name },
      summary: {
        title: `Add ${bot.name} to Slack as its own agent?`,
        lines: expect.arrayContaining([
          `${bot.name} will join the Example workspace Slack as its own agent, with its own name and picture.`,
        ]),
        onceOnly: true,
      },
    });

    // Someone who does not own the space gets no card, only a plain answer.
    await expect(prepareJoinSlack(chat(actors[1]!.userId), {})).resolves.toEqual({
      error: "Only the space owner can add an agent to Slack, so ask them to ask me.",
    });

    // No approval, or one from someone who does not own the space: nothing is made.
    await expect(run({})).resolves.toMatchObject({ error: expect.stringContaining("approve") });
    await expect(run({ approvedByUserId: actors[1]!.userId })).resolves.toMatchObject({
      error: "Only the space owner can do that",
    });
    expect(calls("apps.manifest.create")).toHaveLength(0);
    expect(await asSystem(prisma).messagingApp.count({ where: { botId: bot.id } })).toBe(0);

    // The owner's approval runs the whole setup, and the bot says how to invite it.
    await expect(run({ approvedByUserId: actors[0]!.userId })).resolves.toMatchObject({
      added: true,
      invite: "/invite @own_bot",
    });
    expect(calls("apps.manifest.create")).toHaveLength(1);
    expect(calls("apps.managedInstall")).toHaveLength(1);
    expect(await installations.get("slack", "T-OWN", "A0OWN")).toMatchObject({ botId: bot.id });
    await expect(prepareJoinSlack(ctx, {})).resolves.toEqual({
      error: expect.stringContaining(
        `${bot.name} is already in Example workspace as its own agent. To get another name`,
      ),
    });

    // Its own username does not count as taken when it leaves and joins again.
    members = [{ id: "U-OWN", name: "sales", is_bot: true, profile: { api_app_id: "A0OWN" } }];
    await expect(prepareJoinSlack(ctx, { name: "Sales", rejoin: true })).resolves.toMatchObject({
      args: { name: "Sales", rejoin: true },
    });
    const removed = calls("apps.manifest.delete").length;
    await expect(
      run({ approvedByUserId: actors[0]!.userId, name: "Sales", rejoin: true }),
    ).resolves.toMatchObject({ added: true, name: "Sales" });
    expect(calls("apps.manifest.delete")).toHaveLength(removed + 1);
    expect(calls("apps.manifest.create")).toHaveLength(2);
    expect(await installations.get("slack", "T-OWN", "A0OWN")).toMatchObject({ botId: bot.id });
    expect(await asSystem(prisma).messagingApp.count({ where: { botId: bot.id } })).toBe(1);
    await ownApps.removeForBot(bot.id);
  });

  it("says what already has the username a bot would get", async () => {
    const taken = async (name: string) => {
      const target = await ownApps.preview(actors[0]!.spaceId, bots[0]!, actors[0]!.userId, {
        name,
      });
      return "nameTaken" in target ? target.nameTaken : undefined;
    };
    channels = [
      { id: "C1", name: "sales" },
      { id: "C2", name: "secret", is_private: true },
    ];
    members = [
      { id: "U-CONNECTION", name: "hub", is_bot: true, profile: { real_name: "Hub" } },
      { id: "U1", name: "event_support", is_bot: true, profile: { real_name: "Event support" } },
      { id: "U2", name: "ana", profile: { real_name: "Ana Example" } },
      { id: "U3", name: "gone", deleted: true, profile: { real_name: "Gone" } },
    ];
    expect(await taken("Sales")).toEqual({ username: "sales", by: "channel", name: "sales" });
    expect(await taken("Event support")).toMatchObject({ by: "agent", name: "Event support" });
    expect(await taken("Hub")).toMatchObject({ by: "connection" });
    expect(await taken("Ana")).toMatchObject({ by: "person", name: "Ana Example" });
    for (const free of ["Secret", "Gone", "Finance"]) expect(await taken(free)).toBeUndefined();
  });
});
