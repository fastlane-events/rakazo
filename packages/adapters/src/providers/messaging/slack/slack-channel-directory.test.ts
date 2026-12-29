import { describe, expect, it, vi } from "vitest";
import { SlackChannelDirectory } from "./slack-channel-directory.js";

const MEMBERS = [
  { id: "U-1", name: "grace", profile: { real_name: "Grace Hopper", display_name: "gracie" } },
  { id: "U-2", name: "gjones", profile: { real_name: "Grace Jones" } },
  { id: "U-3", name: "grace.old", deleted: true, profile: { real_name: "Grace Old" } },
  { id: "U-4", name: "marketing", is_bot: true, profile: { real_name: "Grace" } },
  { id: "USLACKBOT", name: "slackbot", profile: { real_name: "Slackbot" } },
];

function directory() {
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const form = init?.body as URLSearchParams;
    if (String(input).endsWith("/conversations.open"))
      return Response.json({ ok: true, channel: { id: `D-${form.get("users")}` } });
    // Two pages, so the search follows Slack's cursor.
    return form.get("cursor")
      ? Response.json({ ok: true, members: MEMBERS.slice(1) })
      : Response.json({
          ok: true,
          members: MEMBERS.slice(0, 1),
          response_metadata: { next_cursor: "page-2" },
        });
  });
  return new SlackChannelDirectory("fake-token", fetcher);
}

describe("SlackChannelDirectory people", () => {
  it.each([
    ["Grace Hopper", ["U-1"]],
    ["@gracie", ["U-1"]],
    ["U-2", ["U-2"]],
    ["Jones", ["U-2"]],
    ["hopper", ["U-1"]],
    ["Slackbot", []],
    ["marketing", []],
    ["", []],
  ])("finds %s", async (name, ids) => {
    const people = await directory().findPeople(name);
    expect(people.map(({ id }) => id)).toEqual(ids);
  });

  it("opens the direct conversation with a person", async () => {
    await expect(directory().openDirect("U-1")).resolves.toBe("D-U-1");
  });
});

describe("SlackChannelDirectory addresses", () => {
  const person = { id: "U-1", team_id: "T1", profile: { email: "grace@example.test" } };
  const emailOf = (user: unknown) =>
    new SlackChannelDirectory("fake-token", async (input) =>
      Response.json(
        String(input).endsWith("/auth.test")
          ? { ok: true, team_id: "T1" }
          : user
            ? { ok: true, user }
            : { ok: false, error: "missing_scope" },
      ),
    ).emailOf("U-1");

  it("gives the address the workspace holds for its own person", async () => {
    await expect(emailOf(person)).resolves.toBe("grace@example.test");
  });

  it.each([
    ["someone from another workspace", { ...person, team_id: "T-OTHER" }],
    ["a stranger in a shared channel", { ...person, is_stranger: true }],
    ["an app", { ...person, is_bot: true }],
    ["someone removed from the workspace", { ...person, deleted: true }],
    ["a person whose address is hidden", { ...person, profile: {} }],
    ["a connection without the permission", null],
  ])("gives none for %s", async (_who, user) => {
    await expect(emailOf(user)).resolves.toBeNull();
  });
});

describe("SlackChannelDirectory messages", () => {
  function slack(answers: Record<string, unknown>) {
    const calls: Array<{ method: string; args: Record<string, string> }> = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://files.slack.com/upload/1") {
        calls.push({ method: "upload", args: {} });
        return new Response("OK");
      }
      if (url === "https://files.slack.com/download/1") {
        const authorization = new Headers(init?.headers).get("authorization") ?? "";
        calls.push({ method: "download", args: { authorization } });
        return new Response(new Uint8Array([1, 2, 3]));
      }
      const method = url.replace("https://slack.com/api/", "");
      calls.push({ method, args: Object.fromEntries(init?.body as URLSearchParams) });
      if (method === "users.list") return Response.json({ ok: true, members: MEMBERS });
      return Response.json(answers[method] ?? { ok: true });
    });
    return { calls, directory: new SlackChannelDirectory("fake-token", fetcher) };
  }

  it("reads a channel oldest first, with who reacted and who is meant by name", async () => {
    const { directory: channel } = slack({
      "conversations.history": {
        ok: true,
        messages: [
          { ts: "1700000002.000000", user: "U-2", text: "nice <@U-1>", reply_count: 2 },
          {
            ts: "1700000001.000000",
            user: "U-4",
            text: "Draft",
            files: [{ id: "F-1", name: "draft.pdf" }],
            reactions: [{ name: "white_check_mark", users: ["U-1"] }],
          },
        ],
      },
    });
    await expect(channel.read("C-1", { limit: 10 })).resolves.toEqual([
      {
        id: "1700000001.000000",
        time: "2023-11-14T22:13:21.000Z",
        from: "Grace",
        text: "Draft",
        files: [{ id: "F-1", name: "draft.pdf" }],
        reactions: [{ name: "white_check_mark", people: ["Grace Hopper"] }],
      },
      {
        id: "1700000002.000000",
        time: "2023-11-14T22:13:22.000Z",
        from: "Grace Jones",
        text: "nice @Grace Hopper",
        replies: 2,
      },
    ]);
  });

  it("keeps a long thread's start and its latest replies", async () => {
    const messages = [1, 2, 3, 4].map((n) => ({ ts: `170000000${n}.000000`, text: `m${n}` }));
    const { directory: channel } = slack({ "conversations.replies": { ok: true, messages } });
    const read = await channel.read("C-1", { thread: "1700000001.000000", limit: 2 });
    expect(read.map(({ text }) => text)).toEqual(["m1", "m4"]);
  });

  const upload = {
    ok: true,
    upload_url: "https://files.slack.com/upload/1",
    file_id: "F-1",
  };
  const files = [{ name: "a.pdf", content: new Uint8Array([1, 2]) }];

  it("posts a message and its files as one", async () => {
    const { calls, directory: channel } = slack({
      "files.getUploadURLExternal": upload,
      "files.info": {
        ok: true,
        file: { shares: { public: { "C-1": [{ ts: "1700000009.000000" }] } } },
      },
    });
    await expect(channel.post("C-1", { text: "**Hi**", files })).resolves.toEqual({
      messageId: "1700000009.000000",
    });
    expect(calls.map(({ method }) => method)).toEqual([
      "files.getUploadURLExternal",
      "upload",
      "files.completeUploadExternal",
      "files.info",
    ]);
    expect(calls[2]?.args).toEqual({
      channel_id: "C-1",
      files: JSON.stringify([{ id: "F-1", title: "a.pdf" }]),
      blocks: JSON.stringify([{ type: "markdown", text: "**Hi**" }]),
    });
  });

  const shared = {
    id: "F-1",
    name: "recap.pdf",
    size: 3,
    channels: ["C-1"],
    url_private_download: "https://files.slack.com/download/1",
  };

  it("opens a file shared in the channel", async () => {
    const { calls, directory: channel } = slack({ "files.info": { ok: true, file: shared } });
    await expect(channel.file("C-1", "F-1", { maxBytes: 10 })).resolves.toEqual({
      name: "recap.pdf",
      content: new Uint8Array([1, 2, 3]),
    });
    expect(calls.at(-1)).toEqual({
      method: "download",
      args: { authorization: "Bearer fake-token" },
    });
  });

  it.each([
    ["shared elsewhere", { channels: ["C-2"] }, "not shared in this channel"],
    ["too large", { size: 11 }, "larger than"],
    ["kept outside Slack", { is_external: true }, "kept elsewhere"],
    ["at another host", { url_private_download: "https://files.example.test/1" }, "unexpected"],
  ])("downloads nothing for a file %s", async (_case, change, message) => {
    const file = { ...shared, ...change };
    const { calls, directory: channel } = slack({ "files.info": { ok: true, file } });
    await expect(channel.file("C-1", "F-1", { maxBytes: 10 })).rejects.toThrow(message);
    expect(calls.map(({ method }) => method)).toEqual(["files.info"]);
  });

  it("says when only the files failed, and uploads to Slack alone", async () => {
    const { calls, directory: channel } = slack({
      "chat.postMessage": { ok: true, ts: "1700000009.000000" },
      "files.getUploadURLExternal": {
        ok: true,
        upload_url: "https://files.example.test/upload",
        file_id: "F-1",
      },
    });
    await expect(channel.post("C-1", { text: "Hi", files })).resolves.toEqual({
      messageId: "1700000009.000000",
      filesFailed: true,
    });
    expect(calls.map(({ method }) => method)).toEqual([
      "files.getUploadURLExternal",
      "chat.postMessage",
    ]);
  });
});
