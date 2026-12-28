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
