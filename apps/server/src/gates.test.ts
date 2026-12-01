import * as NodeCrypto from "node:crypto";
import { once } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import { type Bot, type Command, protocolVersion, type Room } from "@beebot/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { WebSocket } from "ws";

import { callBotTool } from "./botTools.ts";
import type { Quick, RunTurn } from "./engine.ts";
import {
  ackMaxChars,
  ackTimeoutMs,
  createGates,
  parseAckReply,
  parseRouterReply,
} from "./gates.ts";
import { startServer } from "./server.ts";
import { type EventStore, openEventStore } from "./store.ts";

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
  const turns: Array<{ botId: string; prompt: string; finish: (text?: string) => void }> = [];
  const runTurn: RunTurn = ({ prompt, launch, signal }) =>
    new Promise((resolve) => {
      turns.push({
        botId: launch.botId,
        prompt,
        finish: (text = "NO_RESPONSE") => resolve({ kind: "completed", text }),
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

  it("a teammate's mention of the fallback during the hold is still answered", async () => {
    const { ava, bo, send, turnsFor } = await boot(replying('{"bot":"Bo","confidence":0.9}', 800));
    await send("@Bo ping");
    await vi.waitFor(() => expect(turnsFor(bo)).toHaveLength(1), { timeout: 3000 });
    await send("anyone?");
    turnsFor(bo)[0]?.finish("@Ava check X");
    await vi.waitFor(() => expect(turnsFor(ava)).toHaveLength(1), { timeout: 3000 });
    expect(turnsFor(ava)[0]?.prompt).toContain("check X");
    turnsFor(ava)[0]?.finish();
    await vi.waitFor(() => expect(turnsFor(bo)).toHaveLength(2), { timeout: 3000 });
  });

  it("stopping the fallback during the hold hands the message to no one", async () => {
    const { command, ava, bo, send, turnsFor } = await boot(
      replying('{"bot":"Bo","confidence":0.9}', 300),
    );
    await send("anyone?");
    expect((await command({ type: "stop-bot", botId: ava.id })).status).toBe(200);
    await settle(800);
    expect(turnsFor(bo)).toHaveLength(0);
    expect(turnsFor(ava)).toHaveLength(0);
  });

  it("skips an archived lead for the default", async () => {
    const { command, ava, bo, room, send, turnsFor } = await boot(
      replying('{"bot":null,"confidence":0.9}'),
    );
    await command({ type: "update-room", roomId: room.id, leadBotId: bo.id });
    await command({ type: "archive-bot", botId: bo.id });
    await send("anyone?");
    await vi.waitFor(() => expect(turnsFor(ava)).toHaveLength(1), { timeout: 3000 });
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

describe("ack filter", () => {
  const open = (
    quick: Quick | undefined,
    dir = NodeFS.mkdtempSync(NodePath.join(dataDir, "a-")),
  ) => {
    const store = openEventStore(dir);
    const gates = createGates({ store, quick, onSettled: () => {}, timeoutsMs: { ack: 200 } });
    let live = true;
    const close = () => {
      if (live) {
        live = false;
        gates.close();
        store.close();
      }
    };
    cleanups.push(close);
    return { store, dir, close };
  };

  const start = (store: EventStore, botId: string) => {
    const now = new Date().toISOString();
    const wake = store.dueWakes(now).find((due) => due.botId === botId);
    if (wake) {
      store.queueRun(wake);
    }
    const queued = store.queuedRuns().find((run) => run.botId === botId);
    const claimed = queued && store.claimRun(queued.id, "boot", now);
    if (!claimed) {
      throw new Error(`no run for ${botId}`);
    }
    return claimed;
  };
  const finish = (store: EventStore, runId: string, reply: string) =>
    store.finishRun(runId, "boot", { status: "Completed", reason: null, reply, tools: [] });
  const call = (
    store: EventStore,
    run: { id: string; launch: { botId: string } },
    name: string,
    args: unknown,
  ) =>
    JSON.parse(callBotTool(store, { id: run.id, botId: run.launch.botId }, name, args)) as Record<
      string,
      unknown
    >;
  const due = (store: EventStore, botId: string, at = new Date()) =>
    store.dueWakes(at.toISOString()).filter((wake) => wake.botId === botId);

  // Ava asks Bo for something and Bo answers with `reply`.
  function exchange(
    store: EventStore,
    reply: string,
    extra?: (run: ReturnType<typeof start>, taskId: string) => void,
  ) {
    const ava = store.createBot({ name: "Ava", personality: "", engineAccountId: "fake" });
    const bo = store.createBot({ name: "Bo", personality: "", engineAccountId: "fake" });
    store.rooms.createGroupRoom({ name: "Team", memberIds: [ava.id, bo.id] });
    store.sendMessage({
      id: NodeCrypto.randomUUID(),
      roomId: ava.roomId,
      body: "go",
      attended: true,
    });
    const run = start(store, ava.id);
    const delegated = call(store, run, "delegate", { to: "Bo", goal: "Ship the deploy." });
    expect(delegated).toMatchObject({ status: "delegated" });
    const taskId = String(delegated.task_id);
    extra?.(run, taskId);
    finish(store, run.id, "Asked Bo.");
    finish(store, start(store, bo.id).id, reply);
    return { ava, bo, taskId };
  }

  it("doesn't wake the requester for a bare acknowledgment", async () => {
    const { store } = open(replying('{"ack":true,"confidence":0.95}'));
    const { ava, taskId } = exchange(store, "Done.");
    const task = store.tasks.getTask(taskId);
    expect(task?.status).toBe("done");
    expect(store.getMessage(task?.resultMessageId ?? "")?.body).toBe("Done.");
    await vi.waitFor(() => expect(store.isWakeHeld(`result:${taskId}`)).toBe(false));
    expect(due(store, ava.id, new Date(Date.now() + 2 * ackTimeoutMs))).toEqual([]);
    expect(store.tasks.getTask(taskId)?.status).toBe("done");
  });

  it("wakes on doubt", async () => {
    const never: Quick = () => new Promise(() => {});
    for (const quick of [
      replying('{"ack":true,"confidence":0.7}'),
      replying('{"ack":false,"confidence":0.99}'),
      replying("garbage"),
      never,
      undefined,
    ]) {
      const { store } = open(quick);
      const { ava, taskId } = exchange(store, "Done.");
      expect(store.isWakeHeld(`result:${taskId}`)).toBe(true);
      await vi.waitFor(() => expect(due(store, ava.id)).toHaveLength(1), { timeout: 2000 });
    }
  });

  it("never holds a result someone upstream waits on, or one that isn't short and sole", () => {
    const ack = replying('{"ack":true,"confidence":0.95}');
    const sql = (dir: string, text: string, ...values: string[]) => {
      const db = new DatabaseSync(NodePath.join(dir, "beebot.db"));
      try {
        db.prepare(text).run(...values);
      } finally {
        db.close();
      }
    };
    const wokeAtOnce = (store: EventStore, botId: string) =>
      expect(due(store, botId)).toHaveLength(1);

    const long = open(ack).store;
    wokeAtOnce(long, exchange(long, "x".repeat(ackMaxChars + 1)).ava.id);

    const twice = open(ack).store;
    const both = exchange(twice, "Done.", (run) =>
      call(twice, run, "delegate", { to: "Bo", goal: "Check the logs." }),
    );
    expect(due(twice, both.ava.id)).toEqual([]);
    finish(twice, start(twice, both.bo.id).id, "Done.");
    wokeAtOnce(twice, both.ava.id);

    const handedBack = open(ack);
    const approval = { tool: "Bash", args: "ls", reason: "approval", continuationId: "c" };
    const asked = exchange(handedBack.store, "Done.", (_run, taskId) =>
      sql(
        handedBack.dir,
        "UPDATE tasks SET outcome_json = json_object('needsApproval', json(?)) WHERE id = ?",
        JSON.stringify(approval),
        taskId,
      ),
    );
    wokeAtOnce(handedBack.store, asked.ava.id);

    const forked = open(ack).store;
    const ada = forked.createBot({ name: "Ada", personality: "", engineAccountId: "fake" });
    forked.sendMessage({
      id: NodeCrypto.randomUUID(),
      roomId: ada.roomId,
      body: "go",
      attended: true,
    });
    const main = start(forked, ada.id);
    expect(call(forked, main, "run_fork", { goal: "a", done_when: "a is done" })).toMatchObject({
      status: "forked",
    });
    finish(forked, main.id, "Forked.");
    finish(forked, start(forked, ada.id).id, "Done.");
    wokeAtOnce(forked, ada.id);

    const goal = open(ack);
    const gus = goal.store.createBot({ name: "Gus", personality: "", engineAccountId: "fake" });
    const hal = goal.store.createBot({ name: "Hal", personality: "", engineAccountId: "fake" });
    goal.store.rooms.createGroupRoom({ name: "Team", memberIds: [gus.id, hal.id] });
    const { routine } = goal.store.createGoal({
      botId: gus.id,
      title: "Uptime",
      successCriteria: "99.9%",
      cron: "*/15 * * * *",
      timezone: "UTC",
      createdByRunId: null,
      approved: true,
    });
    const past = new Date(Date.now() - 20 * 60_000).toISOString();
    sql(goal.dir, "UPDATE routines SET next_fire_at = ? WHERE id = ?", past, routine.id);
    goal.store.fireDueRoutines(new Date().toISOString(), () => true);
    const check = start(goal.store, gus.id);
    expect(call(goal.store, check, "delegate", { to: "Hal", goal: "Ping." })).toMatchObject({
      status: "delegated",
    });
    finish(goal.store, check.id, "Asked Hal.");
    finish(goal.store, start(goal.store, hal.id).id, "Done.");
    wokeAtOnce(goal.store, gus.id);
  });

  it("a teammate's mention during the hold still gets its turn", async () => {
    const { store } = open(replying('{"ack":true,"confidence":0.95}', 50));
    const ava = store.createBot({ name: "Ava", personality: "", engineAccountId: "fake" });
    const bo = store.createBot({ name: "Bo", personality: "", engineAccountId: "fake" });
    const room = store.rooms.createGroupRoom({ name: "Team", memberIds: [ava.id, bo.id] });
    const say = (body: string) =>
      store.sendMessage({
        id: NodeCrypto.randomUUID(),
        roomId: room?.id ?? "",
        body,
        attended: true,
      });
    say("@Ava go");
    const run = start(store, ava.id);
    const taskId = String(call(store, run, "delegate", { to: "Bo", goal: "Ship it." }).task_id);
    finish(store, run.id, "Asked Bo.");
    finish(store, start(store, bo.id).id, "Done.");
    expect(store.isWakeHeld(`result:${taskId}`)).toBe(true);
    say("@Bo ping");
    finish(store, start(store, bo.id).id, "@Ava check X");
    await vi.waitFor(() => expect(store.isWakeHeld(`result:${taskId}`)).toBe(false));
    expect(start(store, ava.id).prompt).toContain("check X");
  });

  it("a wait that fires during the hold still gets its turn", async () => {
    const { store } = open(replying('{"ack":true,"confidence":0.95}', 50));
    const ava = store.createBot({ name: "Ava", personality: "", engineAccountId: "fake" });
    const bo = store.createBot({ name: "Bo", personality: "", engineAccountId: "fake" });
    store.rooms.createGroupRoom({ name: "Team", memberIds: [ava.id, bo.id] });
    // Unattended, like the wait's notice, so the notice finds the held wake.
    store.sendMessage({
      id: NodeCrypto.randomUUID(),
      roomId: ava.roomId,
      body: "go",
      attended: false,
    });
    const run = start(store, ava.id);
    const taskId = String(call(store, run, "delegate", { to: "Bo", goal: "Ship it." }).task_id);
    const created = store.waits.createWait(
      {
        botId: ava.id,
        taskId: null,
        condition: { kind: "bot_idle", bot_id: bo.id },
        note: "Check the deploy",
        timeoutMinutes: 60,
        createdByRunId: run.id,
      },
      10,
    );
    const waitId = "id" in created ? created.id : "";
    finish(store, run.id, "Asked Bo.");
    finish(store, start(store, bo.id).id, "Done.");
    expect(store.isWakeHeld(`result:${taskId}`)).toBe(true);
    store.waits.settleWait(waitId, "met", "Ava");
    await vi.waitFor(() => expect(store.isWakeHeld(`result:${taskId}`)).toBe(false));
    expect(start(store, ava.id).prompt).toContain("Check the deploy");
  });

  it("a timer-held task that joins the hold still runs", async () => {
    const { store } = open(replying('{"ack":true,"confidence":0.95}', 50));
    const [ava, bo, cy] = ["Ava", "Bo", "Cy"].map((name) =>
      store.createBot({ name, personality: "", engineAccountId: "fake" }),
    );
    if (!ava || !bo || !cy) {
      throw new Error("no bots");
    }
    store.rooms.createGroupRoom({ name: "Team", memberIds: [ava.id, bo.id, cy.id] });
    const go = (roomId: string) =>
      store.sendMessage({ id: NodeCrypto.randomUUID(), roomId, body: "go", attended: false });
    go(ava.roomId);
    const asked = start(store, ava.id);
    const result = String(call(store, asked, "delegate", { to: "Bo", goal: "Ship it." }).task_id);
    finish(store, asked.id, "Asked Bo.");
    go(cy.roomId);
    const handed = start(store, cy.id);
    const taskId = String(
      call(store, handed, "delegate", { to: "Ava", goal: "Watch it." }).task_id,
    );
    finish(store, handed.id, "Asked Ava.");
    const onTask = start(store, ava.id);
    expect(store.tasks.runGrant(onTask.id)?.taskId).toBe(taskId);
    const created = store.waits.createWait(
      {
        botId: ava.id,
        taskId,
        condition: { kind: "bot_idle", bot_id: bo.id },
        note: "Check the deploy",
        timeoutMinutes: 60,
        createdByRunId: onTask.id,
      },
      10,
    );
    const waitId = "id" in created ? created.id : "";
    finish(store, onTask.id, "Waiting.");
    expect(store.tasks.getTask(taskId)?.status).toBe("waiting");
    finish(store, start(store, bo.id).id, "Done.");
    expect(store.isWakeHeld(`result:${result}`)).toBe(true);
    store.waits.settleWait(waitId, "met", "Ava");
    await vi.waitFor(() => expect(store.isWakeHeld(`result:${result}`)).toBe(false));
    const resumed = start(store, ava.id);
    expect(store.tasks.runGrant(resumed.id)?.taskId).toBe(taskId);
    expect(resumed.prompt).toContain("Check the deploy");
  });

  it("a routine-resumed task that joins the hold still runs", async () => {
    const { store, dir } = open(replying('{"ack":true,"confidence":0.95}', 50));
    const [ava, bo, cy] = ["Ava", "Bo", "Cy"].map((name) =>
      store.createBot({ name, personality: "", engineAccountId: "fake" }),
    );
    if (!ava || !bo || !cy) {
      throw new Error("no bots");
    }
    store.rooms.createGroupRoom({ name: "Team", memberIds: [ava.id, bo.id, cy.id] });
    const go = (roomId: string) =>
      store.sendMessage({ id: NodeCrypto.randomUUID(), roomId, body: "go", attended: false });
    go(ava.roomId);
    const asked = start(store, ava.id);
    const result = String(call(store, asked, "delegate", { to: "Bo", goal: "Ship it." }).task_id);
    finish(store, asked.id, "Asked Bo.");
    go(cy.roomId);
    const handed = start(store, cy.id);
    const taskId = String(
      call(store, handed, "delegate", { to: "Ava", goal: "Watch it." }).task_id,
    );
    finish(store, handed.id, "Asked Ava.");
    const onTask = start(store, ava.id);
    expect(
      call(store, onTask, "schedule_wakeup", {
        in_minutes: 5,
        note: "Check the deploy",
        task_id: taskId,
      }),
    ).toMatchObject({ status: "scheduled" });
    finish(store, onTask.id, "Waiting.");
    expect(store.tasks.getTask(taskId)?.status).toBe("waiting");
    finish(store, start(store, bo.id).id, "Done.");
    expect(store.isWakeHeld(`result:${result}`)).toBe(true);
    const db = new DatabaseSync(NodePath.join(dir, "beebot.db"));
    try {
      // A box bot's due wakeup starts on its own.
      db.prepare("UPDATE bots SET boundary = 'box' WHERE id = ?").run(ava.id);
      db.prepare("UPDATE routines SET next_fire_at = ? WHERE kind = 'once'").run(
        new Date(Date.now() - 60_000).toISOString(),
      );
    } finally {
      db.close();
    }
    store.fireDueRoutines(new Date().toISOString(), () => true);
    expect(store.tasks.getTask(taskId)?.status).toBe("open");
    await vi.waitFor(() => expect(store.isWakeHeld(`result:${result}`)).toBe(false));
    const resumed = start(store, ava.id);
    expect(store.tasks.runGrant(resumed.id)?.taskId).toBe(taskId);
    expect(resumed.prompt).toContain("Check the deploy");
  });

  it("a held wake fires after a restart without a verdict", () => {
    const first = open(() => new Promise(() => {}));
    const { ava, taskId } = exchange(first.store, "Done.");
    expect(first.store.isWakeHeld(`result:${taskId}`)).toBe(true);
    first.close();
    const { store } = open(undefined, first.dir);
    expect(due(store, ava.id)).toEqual([]);
    expect(due(store, ava.id, new Date(Date.now() + ackTimeoutMs + 1000))).toHaveLength(1);
  });

  it("parseAckReply reads the first JSON object", () => {
    expect(parseAckReply('Sure: {"ack":true,"confidence":0.9}')).toEqual({
      ack: true,
      confidence: 0.9,
    });
    expect(parseAckReply('{"ack":"yes","confidence":0.9}')).toBeUndefined();
  });
});
