import { describe, expect, it } from "vitest";
import type { RunContext } from "./run-context.js";
import { isMemoryWriteTainted, isRunTainted, markReadOutsideContent } from "./run-context.js";

function run(input: { teammate: boolean; attempts?: number; tookInMessage?: boolean }) {
  return {
    runId: "run-1",
    deps: { prisma: { attempt: { count: async () => input.attempts ?? 1 } } },
    source: { teammateChatRun: input.teammate },
    // Someone other than the owner started it, so every other check treats it as tainted.
    state: { tainted: true, taintedBeyondOwnComputer: true, memoryTainted: !input.teammate },
    trust: { receivedOutsideMessage: async () => input.tookInMessage ?? false },
  } as unknown as RunContext;
}

describe("remembering what a teammate says", () => {
  it("counts their own message as given, and nothing else about the run", async () => {
    const ctx = run({ teammate: true });
    expect(await isMemoryWriteTainted(ctx)).toBe(false);
    expect(await isRunTainted(ctx)).toBe(true);
  });

  it("is checked once the run read anything from outside", async () => {
    const ctx = run({ teammate: true });
    await markReadOutsideContent(ctx, "text from a web page");
    expect(await isMemoryWriteTainted(ctx)).toBe(true);
  });

  it.each([
    ["a stranger's run", { teammate: false }],
    ["a run that took in another message", { teammate: true, tookInMessage: true }],
    ["a later attempt, whose reads are not known", { teammate: true, attempts: 2 }],
  ])("is checked in %s", async (_case, input) => {
    expect(await isMemoryWriteTainted(run(input))).toBe(true);
  });
});
