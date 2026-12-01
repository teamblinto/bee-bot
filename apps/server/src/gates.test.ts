import * as NodeCrypto from "node:crypto";
import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Bot, type Command, protocolVersion, type Room } from "@beebot/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { WebSocket } from "ws";

import type { Quick, RunTurn } from "./engine.ts";
import { parseRouterReply } from "./gates.ts";
import { startServer } from "./server.ts";
import { openEventStore } from "./store.ts";

const token = "t".repeat(43);
const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

let dataDir: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-gates-"));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  NodeFS.rmSync(dataDir, { recursive: true, force: true });
});

async function boot(quick: Quick | undefined, gateTimeoutsMs?: { router?: number }) {
  const turns: Array<{ botId: string; prompt: string; finish: () => void }> = [];
  const runTurn: RunTurn = ({ prompt, launch, signal }) =>
    new Promise((resolve) => {
      turns.push({
        botId: launch.botId,
        prompt,
        finish: () => resolve({ kind: "completed", text: "NO_RESPONSE" }),
      });
      signal.addEventListener("abort", () => resolve({ kind: "failed" }));
    });
  const dir = NodeFS.mkdtempSync(NodePath.join(dataDir, "server-"));
  const store = openEventStore(dir);
  const server = await startServer({
    port: 0,
    token,
    dataDir: dir,
    allowedOrigins: [],
    store,
    probeEngine: async () => ({
      cliFound: true,
      version: "2.1.318",
      auth: "authenticated" as const,
      email: null,
      pauseReason: null,
    }),
    runTurn,
    quick,
    gateTimeoutsMs,
  });
  cleanups.push(async () => {
    await server.close();
    store.close();
  });
  const params = new URLSearchParams({ protocolVersion: String(protocolVersion), token });
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws?${params}`);
  cleanups.push(() => socket.terminate());
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "subscribe", afterSeq: 0 }));
  await once(socket, "message");
  const command = (body: Command) =>
    fetch(`http://127.0.0.1:${server.port}/commands?protocolVersion=${protocolVersion}`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  const createBot = async (name: string) =>
    (await (await command({ type: "create-bot", name, personality: "" })).json()) as Bot;
  const ava = await createBot("Ava");
  const bo = await createBot("Bo");
  const room = (await (
    await command({
      type: "create-room",
      name: "Team",
      memberIds: [ava.id, bo.id],
      defaultBotId: ava.id,
    })
  ).json()) as Room;
  await command({ type: "update-room", roomId: room.id, responderMode: "auto" });
  const send = async (body: string) =>
    expect(
      (
        await command({
          type: "send-message",
          messageId: NodeCrypto.randomUUID(),
          roomId: room.id,
          body,
        })
      ).status,
    ).toBe(200);
  const turnsFor = (bot: Bot) => turns.filter(({ botId }) => botId === bot.id);
  return { command, ava, bo, room, send, turns, turnsFor };
}

const replying =
  (text: string | undefined, delayMs = 0): Quick =>
  () =>
    new Promise((resolve) => setTimeout(() => resolve(text), delayMs));

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("auto responder mode", () => {
  it("redirects to the bot the router picks with enough confidence", async () => {
    const asks: Array<{ system: string; prompt: string }> = [];
    const quick: Quick = async (ask) => {
      asks.push(ask);
      return 'Sure: {"bot":"Bo","confidence":0.9}';
    };
    const { ava, bo, send, turnsFor } = await boot(quick);
    await send("who knows the deploy?");
    await vi.waitFor(() => expect(turnsFor(bo)).toHaveLength(1), { timeout: 5000 });
    expect(asks[0]?.prompt).toContain("- Bo");
    expect(asks[0]?.prompt).toContain("<message>who knows the deploy?</message>");
    await settle(500);
    expect(turnsFor(ava)).toHaveLength(0);
  });

  it("falls back to the default on low confidence, bad JSON or timeout", async () => {
    const never: Quick = () => new Promise(() => {});
    for (const quick of [replying('{"bot":"Bo","confidence":0.4}'), replying("nope"), never]) {
      const { ava, bo, send, turnsFor } = await boot(quick, { router: 200 });
      await send("anyone?");
      await vi.waitFor(() => expect(turnsFor(ava)).toHaveLength(1), { timeout: 5000 });
      expect(turnsFor(bo)).toHaveLength(0);
    }
  });

  it("answers through the default at once when there is no quick model", async () => {
    const { ava, send, turnsFor } = await boot(undefined);
    await send("anyone?");
    await vi.waitFor(() => expect(turnsFor(ava)).toHaveLength(1), { timeout: 500 });
  });

  it("an explicit mention during the hold is still answered", async () => {
    const { ava, bo, send, turnsFor } = await boot(replying('{"bot":"Bo","confidence":0.9}', 300));
    await send("first");
    await send("@Ava second");
    await vi.waitFor(() => expect(turnsFor(ava)).toHaveLength(1), { timeout: 3000 });
    expect(turnsFor(ava)[0]?.prompt).toContain("second");
    turnsFor(ava)[0]?.finish();
    await vi.waitFor(() => expect(turnsFor(bo)).toHaveLength(1), { timeout: 3000 });
  });

  it("refuses auto in a room with neither a lead nor a default", async () => {
    const { command, ava, bo } = await boot(undefined);
    const bare = (await (
      await command({ type: "create-room", name: "Bare", memberIds: [ava.id, bo.id] })
    ).json()) as Room;
    const refused = await command({ type: "update-room", roomId: bare.id, responderMode: "auto" });
    expect(await refused.json()).toEqual({ code: "auto_needs_fallback" });
  });

  it("parseRouterReply rejects a name that isn't a member", () => {
    const members = [{ id: "a", name: "Ava" }];
    expect(parseRouterReply('{"bot":"Cy","confidence":0.9}', members)).toBeUndefined();
    expect(parseRouterReply('{"bot":"@ava","confidence":0.9}', members)).toEqual({
      botId: "a",
      confidence: 0.9,
    });
  });
});
