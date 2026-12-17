import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type ClaudeUpdate,
  type EngineLane,
  type EngineStatus,
  protocolVersion,
  ServerMessage,
} from "@beebot/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { WebSocket } from "ws";

import { probeEngine } from "./claude.ts";
import { createClaudeUpdater, runClaudeUpdate } from "./claudeUpdate.ts";
import type { RunTurn, TurnOutcome } from "./engine.ts";
import { startServer } from "./server.ts";
import { openEventStore } from "./store.ts";

const token = "t".repeat(43);
const cleanups: Array<() => Promise<void> | void> = [];
let dataDir: string;

beforeEach(() => {
  dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-update-"));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  vi.restoreAllMocks();
  NodeFS.rmSync(dataDir, { recursive: true, force: true });
});

const fakeClaude = (scenario: string) => [
  process.execPath,
  NodePath.join(import.meta.dirname, "fixtures", "claude", "fake-claude.mjs"),
  scenario,
  NodePath.join(dataDir, "claude.log"),
];

const status = (fields: Partial<EngineStatus> = {}): EngineStatus => ({
  cliFound: true,
  version: "2.1.0",
  auth: "authenticated",
  email: null,
  pauseReason: null,
  ...fields,
});

async function serve(scenario: string, runTurn?: RunTurn) {
  const command = fakeClaude(scenario);
  const store = openEventStore(dataDir);
  const server = await startServer({
    port: 0,
    token,
    dataDir,
    allowedOrigins: [],
    store,
    probeEngine: (lane: EngineLane) => probeEngine(command, dataDir, lane),
    updateClaude: () => runClaudeUpdate(command, dataDir),
    ...(runTurn && { runTurn }),
  });
  cleanups.push(async () => {
    await server.close();
    store.close();
  });
  const updates: ClaudeUpdate[] = [];
  const query = new URLSearchParams({ protocolVersion: String(protocolVersion), token });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?${query}`);
  socket.on("open", () => socket.send(JSON.stringify({ type: "subscribe", afterSeq: 0 })));
  socket.on("message", (data: Buffer) => {
    const message = ServerMessage.parse(JSON.parse(data.toString()));
    if (message.type === "claude-update") {
      updates.push(message.update);
    }
  });
  await vi.waitFor(() => expect(updates).toEqual([{ status: "idle" }]));
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${server.port}${path}?protocolVersion=${protocolVersion}`, {
      headers: { Authorization: `Bearer ${token}` },
      ...init,
    });
  const bot = (name: string, boundary: "host" | "box" = "host") => {
    const { id } = store.createBot({ name, personality: "", engineAccountId: "claude" });
    if (boundary === "box") {
      store.policy.setBotBoundary(id, "box");
    }
    return { id, reason: () => store.getBot(id)?.pauseReason };
  };
  return {
    store,
    updates,
    bot,
    check: () => call("/engine"),
    update: () =>
      call("/commands", { method: "POST", body: JSON.stringify({ type: "update-claude" }) }),
  };
}

it("updates in the background, checks the CLI and lifts the pause by itself", async () => {
  const { updates, bot, check, update } = await serve("update-fixes");
  const ada = bot("Ada");
  await check();
  expect(ada.reason()).toBe("cli_failed");

  expect((await update()).status).toBe(200);
  // A second click joins the update that runs.
  expect((await update()).status).toBe(200);
  await vi.waitFor(() => expect(updates.at(-1)?.status).toBe("done"), { timeout: 10_000 });
  expect(updates).toEqual([
    { status: "idle" },
    { status: "updating" },
    { status: "done", version: "2.2.0", changed: true },
  ]);
  expect(ada.reason()).toBeNull();
}, 20_000);

it("says why an update failed, and can be asked again", async () => {
  const { updates, update } = await serve("update-fails");
  const failed = { status: "failed", detail: "Error: EPERM: operation not permitted" };
  await update();
  await vi.waitFor(() => expect(updates.at(-1)).toEqual(failed), { timeout: 10_000 });
  await update();
  await vi.waitFor(() => expect(updates).toHaveLength(5), { timeout: 10_000 });
  expect(updates.slice(3)).toEqual([{ status: "updating" }, failed]);
}, 20_000);

it("never pauses a box bot for this computer's CLI", async () => {
  const { bot, check } = await serve("broken");
  const ada = bot("Ada");
  const boxed = bot("Ben", "box");
  await check();
  expect(ada.reason()).toBe("cli_failed");
  expect(boxed.reason()).toBeNull();
}, 20_000);

it("stops an update that hangs", async () => {
  expect(await runClaudeUpdate(fakeClaude("update-hangs"), dataDir, 1500)).toEqual({
    ok: false,
    said: "The update took too long and was stopped.",
  });
}, 15_000);

it("counts an update as failed while the CLI still doesn't start", async () => {
  const onVerified = vi.fn();
  const updater = createClaudeUpdater({
    update: async () => ({ ok: true, said: "Done" }),
    probe: async () => status({ version: null, pauseReason: "cli_failed" }),
    onVerified,
    onChange: () => {},
  });
  updater.start();
  await vi.waitFor(() => expect(updater.state()).toEqual({ status: "failed", detail: "Done" }));
  expect(onVerified).not.toHaveBeenCalled();
});

it("says when the version stayed the same", async () => {
  const updater = createClaudeUpdater({
    update: async () => ({ ok: true, said: null }),
    probe: async () => status(),
    onVerified: () => {},
    onChange: () => {},
  });
  updater.start();
  await vi.waitFor(() =>
    expect(updater.state()).toEqual({ status: "done", version: "2.1.0", changed: false }),
  );
});

it("runs a turn that met the swap again, and only after the update", async () => {
  const { promise: updated, resolve: finishUpdate } = Promise.withResolvers<void>();
  const updater = createClaudeUpdater({
    update: async () => {
      await updated;
      return { ok: true, said: null };
    },
    probe: async () => status(),
    onVerified: () => {},
    onChange: () => {},
  });
  const outcomes: TurnOutcome[] = [
    { kind: "auth_failed", pauseReason: "cli_missing" },
    { kind: "completed", text: "hi" },
  ];
  const runTurn = vi.fn(async () => outcomes.shift() ?? ({ kind: "failed" } as const));
  const controller = new AbortController();
  const turn = { signal: controller.signal } as Parameters<RunTurn>[0];

  updater.start();
  const result = updater.across(runTurn)(turn);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(runTurn).toHaveBeenCalledTimes(1);
  finishUpdate();
  expect(await result).toEqual({ kind: "completed", text: "hi" });

  // With no update running, a missing CLI is the owner's to fix.
  const missing = { kind: "auth_failed", pauseReason: "cli_missing" } as const;
  expect(await updater.across(async () => missing)(turn)).toEqual(missing);
});
