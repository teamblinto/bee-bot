// @vitest-environment jsdom
import type { Approval, Bot, ChatState, Run } from "@beebot/contracts";
import { expect, it } from "vite-plus/test";

import { soundEvents, soundToPlay } from "./sounds";

const chat = (parts: Partial<ChatState>) =>
  ({
    bots: [{ id: "ada", archivedAt: null } as Bot, { id: "max", archivedAt: null } as Bot],
    approvals: [],
    continuations: [],
    routines: [],
    firings: [],
    runs: [],
    teamRequests: [],
    ...parts,
  }) as unknown as ChatState;

const run = (id: string, botId: string, status: Run["status"]) => ({ id, botId, status }) as Run;
const approval = { id: "a1", botId: "max", status: "pending", createdAt: "2026-01-01" } as Approval;
const all = { waiting: true, failed: true, finished: true };

it("hears a new request and a run's end once", () => {
  const before = chat({ runs: [run("r1", "ada", "Running")] });
  const after = chat({ runs: [run("r1", "ada", "Completed")], approvals: [approval] });
  expect(soundEvents(before, after)).toEqual([
    { kind: "waiting", botId: "max" },
    { kind: "finished", botId: "ada" },
  ]);
  expect(soundEvents(after, after)).toEqual([]);
});

it("hears failures, but not a run the owner stopped", () => {
  const before = chat({ runs: [run("r1", "ada", "Running"), run("r2", "max", "Running")] });
  const after = chat({ runs: [run("r1", "ada", "Failed"), run("r2", "max", "Cancelled")] });
  expect(soundEvents(before, after)).toEqual([{ kind: "failed", botId: "ada" }]);
});

it("plays the most urgent sound that is on, and none for the bot in view", () => {
  const events = [
    { kind: "finished", botId: "ada" },
    { kind: "waiting", botId: "max" },
  ] as const;
  expect(soundToPlay([...events], all, undefined)).toBe("waiting");
  expect(soundToPlay([...events], { ...all, waiting: false }, undefined)).toBe("finished");
  expect(soundToPlay([...events], all, "max")).toBe("finished");
  expect(soundToPlay([events[1]], all, "max")).toBeUndefined();
});
