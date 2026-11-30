import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { callBotTool } from "./botTools.ts";
import { type EventStore, openEventStore } from "./store.ts";

let dataDir: string;
let store: EventStore;

beforeEach(() => {
  dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-forks-"));
  store = openEventStore(dataDir);
});

afterEach(() => {
  store.close();
  NodeFS.rmSync(dataDir, { recursive: true, force: true });
});

const exec = (sql: string, ...values: string[]) => {
  const db = new DatabaseSync(NodePath.join(dataDir, "beebot.db"));
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
};

const bot = (name: string) => store.createBot({ name, personality: "", engineAccountId: "fake" });
const say = (roomId: string, body: string) =>
  store.sendMessage({ id: crypto.randomUUID(), roomId, body, attended: true });

// Queues every due wake of the bot in the given scope, or in any scope when none is given.
const queue = (botId: string, scopeId?: string) => {
  for (const wake of store.dueWakes(new Date().toISOString())) {
    if (wake.botId === botId && (scopeId === undefined || wake.scopeId === scopeId)) {
      store.queueRun(wake);
    }
  }
};
const claim = (runId: string) => store.claimRun(runId, "boot", new Date().toISOString());
const query = (sql: string, ...values: string[]) => {
  const db = new DatabaseSync(NodePath.join(dataDir, "beebot.db"));
  try {
    return db.prepare(sql).all(...values) as {
      id: string;
      status: string;
      taskId: string | null;
    }[];
  } finally {
    db.close();
  }
};
const runColumns = "SELECT id, status, task_id AS taskId FROM runs";
const queuedRun = (taskId: string) =>
  query(`${runColumns} WHERE status = 'Queued' AND task_id = ?`, taskId)[0];
const runOf = (runId: string) => query(`${runColumns} WHERE id = ?`, runId)[0];
const finish = (runId: string, reply = "Done.") =>
  store.finishRun(runId, "boot", { status: "Completed", reason: null, reply, tools: [] });
const call = (run: { id: string; launch: { botId: string } }, name: string, args: unknown) =>
  JSON.parse(callBotTool(store, { id: run.id, botId: run.launch.botId }, name, args)) as Record<
    string,
    unknown
  >;

// A fork's run, claimed: its wake is the only one in its hidden room.
const startFork = (taskId: string) => {
  const room = store.state().rooms.find((r) => r.id === taskId);
  expect(room).toMatchObject({ hidden: true, kind: "group", members: [expect.any(String)] });
  for (const wake of store.dueWakes(new Date().toISOString())) {
    if (store.tasks.getTask(taskId)?.ownerBotId === wake.botId) {
      store.queueRun(wake);
    }
  }
  const queued = queuedRun(taskId);
  return queued ? claim(queued.id) : undefined;
};

const mustStart = (taskId: string) => {
  const run = startFork(taskId);
  if (!run) {
    throw new Error(`fork ${taskId} did not start`);
  }
  return run;
};

// The bot's main run: forks' wakes queue too, but only a run outside a fork is claimed.
const startMain = (botId: string) => {
  queue(botId);
  const queued = query(
    `${runColumns} WHERE status = 'Queued' AND bot_id = ? AND fork = 0`,
    botId,
  )[0];
  const claimed = queued && claim(queued.id);
  if (!claimed) {
    throw new Error(`no run for ${botId}`);
  }
  return claimed;
};

const fork = (run: { id: string; launch: { botId: string } }, goal: string) =>
  call(run, "run_fork", { goal, done_when: `${goal} is done` });

describe("forks", () => {
  it("runs two forks of a bot at once when the account allows two", () => {
    const ada = bot("Ada");
    store.setAccountConcurrency("fake", 2);
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = fork(parent, "a");
    const b = fork(parent, "b");
    expect(a).toMatchObject({ status: "forked" });
    expect(b).toMatchObject({ status: "forked" });
    const forkA = mustStart(String(a.task_id));
    // The account's second slot is taken by the parent, so the other fork waits for it.
    expect(startFork(String(b.task_id))).toBeUndefined();
    finish(parent.id);
    const queuedB = queuedRun(String(b.task_id));
    const forkB = queuedB && claim(queuedB.id);
    expect(forkB).toBeDefined();
    expect(runOf(forkA.id)?.status).toBe("Running");
    expect(runOf(forkB?.id ?? "")?.status).toBe("Running");
    expect(runOf(forkA.id)?.taskId).toBe(a.task_id);
    expect(forkA.prompt).toContain("[Fork of yourself] You are a parallel copy of Ada");
    expect(forkA.prompt).toContain(`forks/${String(a.task_id)}/`);
    expect(store.tasks.getTask(String(a.task_id))).toMatchObject({
      kind: "delegate",
      fork: true,
      status: "open",
      requesterBotId: ada.id,
      ownerBotId: ada.id,
      roomId: ada.roomId,
      depth: 1,
      doneWhen: "a is done",
    });
  });

  it("refuses a 4th fork and a fork's own fork", () => {
    const ada = bot("Ada");
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const ids = ["a", "b", "c"].map((goal) => String(fork(parent, goal).task_id));
    expect(fork(parent, "d")).toMatchObject({ status: "refused", reason: "fork_limit" });
    finish(parent.id);
    const child = mustStart(ids[0] ?? "");
    expect(fork(child, "e")).toMatchObject({ status: "refused", reason: "turn_scope" });
  });

  it("a fork can't ask the owner, who can't see its room", () => {
    const ada = bot("Ada");
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    finish(parent.id);
    const child = mustStart(a);
    expect(child.prompt).toContain("Put any question for the owner in your result.");
    expect(call(child, "ask_user", { question: "Which one?" })).toMatchObject({
      status: "refused",
      reason: "turn_scope",
    });
    expect(store.state().messages.filter((m) => m.roomId === a)).toHaveLength(1);
  });

  it("a fork's run never shows as its bot's run", () => {
    const ada = bot("Ada");
    store.setAccountConcurrency("fake", 2);
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    const seen: string[] = [];
    store.onEvent((event) => {
      if (event.type === "run.changed") {
        seen.push(event.run.id);
      }
    });
    const child = mustStart(a);
    finish(child.id, "Result of A.");
    expect(seen).not.toContain(child.id);
    expect(store.state().runs).toEqual([expect.objectContaining({ id: parent.id })]);
    expect(child.fork).toBe(true);
    expect(parent.fork).toBe(false);
  });

  it("a fork's result reaches its parent while siblings are still open", () => {
    const ada = bot("Ada");
    const ben = bot("Ben");
    store.setAccountConcurrency("fake", 3);
    store.rooms.createGroupRoom({ name: "Team", memberIds: [ada.id, ben.id] });
    say(ben.roomId, "go");
    const benRun = startMain(ben.id);
    const { task_id: parentTaskId } = call(benRun, "delegate", { to: "Ada", goal: "Split it." });
    finish(benRun.id, "Asked Ada.");
    const parent = startMain(ada.id);
    expect(runOf(parent.id)?.taskId).toBe(parentTaskId);
    const a = String(fork(parent, "a").task_id);
    const b = String(fork(parent, "b").task_id);
    finish(parent.id, "Forked.");
    expect(store.tasks.getTask(String(parentTaskId))?.status).toBe("waiting");

    const forkA = mustStart(a);
    const forkB = mustStart(b);
    finish(forkA.id, "Result of A.");
    expect(store.tasks.getTask(a)?.status).toBe("done");
    const posted = store.state().messages.find((m) => m.id === `fork:${a}:result`);
    expect(posted).toMatchObject({ roomId: ada.roomId, botId: ada.id, body: "Result of A." });
    expect(runOf(forkB.id)?.status).toBe("Running");

    const next = startMain(ada.id);
    expect(next.prompt).toContain("[from @Ada via fork");
    expect(next.prompt).toContain("Result of A.");
    finish(next.id, "Noted.");

    finish(forkB.id, "Result of B.");
    expect(store.tasks.getTask(b)?.status).toBe("done");
    const resumed = startMain(ada.id);
    expect(runOf(resumed.id)?.taskId).toBe(parentTaskId);
    expect(resumed.prompt).toContain("Result of B.");
  });

  it("stopping the bot stops its forks", () => {
    const ada = bot("Ada");
    store.setAccountConcurrency("fake", 2);
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    const b = String(fork(parent, "b").task_id);
    const forkA = mustStart(a);
    expect(startFork(b)).toBeUndefined();
    const queuedB = queuedRun(b);

    const running = store.stopBot(ada.id);
    expect(running.toSorted()).toEqual([parent.id, forkA.id].toSorted());
    for (const id of running) {
      store.finishRun(id, "boot", { status: "Cancelled", reason: "stopped", tools: [] });
    }
    expect(runOf(queuedB?.id ?? "")?.status).toBe("Cancelled");
    expect(runOf(forkA.id)?.status).toBe("Cancelled");
    expect(store.tasks.getTask(a)?.status).toBe("cancelled");
    expect(store.tasks.getTask(b)?.status).toBe("cancelled");
    expect(store.dueWakes(new Date().toISOString()).filter((w) => w.botId === ada.id)).toEqual([]);
  });

  it("a fork takes no question from its parent, only a cancel", () => {
    const ada = bot("Ada");
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    const ask = { task_id: a, kind: "ask", message: "Which one?" };
    expect(call(parent, "follow_up", ask)).toMatchObject({ status: "refused" });
    expect(store.tasks.getTask(a)?.status).toBe("open");
    expect(call(parent, "follow_up", { ...ask, kind: "cancel" })).toMatchObject({
      status: "sent",
      task_status: "cancelled",
    });
  });

  it("a fork waiting on a timer leaves the main lane free, and reopens while it's busy", () => {
    const ada = bot("Ada");
    const ben = bot("Ben");
    store.setAccountConcurrency("fake", 3);
    store.rooms.createGroupRoom({ name: "Team", memberIds: [ada.id, ben.id] });
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    finish(parent.id);
    const child = mustStart(a);
    expect(
      call(child, "schedule_wakeup", { in_minutes: 5, note: "check", task_id: a }),
    ).toMatchObject({ status: "scheduled" });
    finish(child.id, "Waiting.");
    expect(store.tasks.getTask(a)?.status).toBe("waiting");

    say(ben.roomId, "go");
    const benRun = startMain(ben.id);
    const { task_id: asked } = call(benRun, "delegate", { to: "Ada", goal: "Help." });
    expect(store.tasks.getTask(String(asked))?.status).toBe("open");
    finish(benRun.id);
    startMain(ada.id);

    // A box bot's due wakeup starts on its own; a host bot's waits for the owner.
    exec("UPDATE bots SET boundary = 'box' WHERE id = ?", ada.id);
    exec(
      "UPDATE routines SET next_fire_at = ? WHERE kind = 'once'",
      new Date(Date.now() - 60_000).toISOString(),
    );
    store.fireDueRoutines(new Date().toISOString(), () => true);
    expect(store.tasks.getTask(a)?.status).toBe("open");
  });

  it("a routine-started run's fork still needs the owner for a goal", () => {
    const ada = bot("Ada");
    say(ada.roomId, "9am");
    exec("UPDATE wakes SET source = 'routine' WHERE status = 'pending'");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    finish(parent.id);
    const child = mustStart(a);
    const args = { title: "Inbox zero", cron: "0 9 * * *", timezone: "UTC" };
    expect(call(child, "create_goal", args)).toMatchObject({ status: "awaiting_approval" });
  });

  it("a tainted fork's result taints its parent's next turn", () => {
    const ada = bot("Ada");
    store.setAccountConcurrency("fake", 2);
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    finish(parent.id);
    const child = mustStart(a);
    exec("UPDATE scopes SET tainted = 1 WHERE room_id = ?", a);
    say(ada.roomId, "meanwhile");
    finish(startMain(ada.id).id);
    finish(child.id, "Result of A.");
    startMain(ada.id);
    const dmTaint = query(
      "SELECT id, CAST(tainted AS TEXT) AS status, NULL AS taskId FROM scopes WHERE room_id = ?",
      ada.roomId,
    );
    expect(dmTaint[0]?.status).toBe("1");
  });

  it("a running fork doesn't keep its bot from the daily nudge", () => {
    const ada = bot("Ada");
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    finish(parent.id);
    mustStart(a);
    const { task, routine } = store.createGoal({
      title: "Tidy",
      successCriteria: null,
      cron: "*/15 * * * *",
      timezone: "UTC",
      createdByRunId: null,
      approved: true,
      botId: ada.id,
    });
    exec("DELETE FROM routines WHERE id = ?", routine.id);
    exec(
      "UPDATE tasks SET created_at = ? WHERE id = ?",
      new Date(Date.now() - 25 * 3_600_000).toISOString(),
      task.id,
    );
    store.fireNudges(new Date().toISOString(), () => true);
    expect(store.state().messages.filter((m) => m.id.startsWith("nudge:"))).toHaveLength(1);
  });

  it("a restart re-runs a fork beside its main run, on the fork's task", () => {
    const ada = bot("Ada");
    store.setAccountConcurrency("fake", 2);
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    mustStart(a);
    store.recover("next-boot", () => "continue");
    queue(ada.id);
    const requeued = query(
      "SELECT id, status, task_id AS taskId FROM runs WHERE status = 'Queued' ORDER BY fork",
    );
    expect(requeued.map(({ taskId }) => taskId)).toEqual([null, a]);
  });

  it("a fork failing on restart leaves the main thread's wakes alone", () => {
    const ada = bot("Ada");
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    finish(parent.id);
    mustStart(a);
    say(ada.roomId, "and this");
    store.recover("next-boot", () => "fail");
    expect(store.tasks.getTask(a)?.status).toBe("failed");
    expect(startMain(ada.id).prompt).toContain("and this");
  });

  it("a queued fork opens once when a sibling fails to open first", () => {
    const ada = bot("Ada");
    const ben = bot("Ben");
    store.rooms.createGroupRoom({ name: "Team", memberIds: [ada.id, ben.id] });
    say(ben.roomId, "go");
    const benRun = startMain(ben.id);
    call(benRun, "delegate", { to: "Ada", goal: "Split it." });
    finish(benRun.id);
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    fork(parent, "b");
    finish(parent.id);
    const pending = JSON.stringify({ from: ada.id, via: "fork", body: "again" });
    exec("UPDATE tasks SET status = 'queued', pending_json = ? WHERE fork = 1", pending);
    exec("DELETE FROM wakes WHERE scope_id IN (SELECT id FROM scopes WHERE room_id = ?)", a);
    exec("DELETE FROM scopes WHERE room_id = ?", a);
    store.tasks.promoteNextTask(ada.id);
    expect(store.tasks.getTask(a)?.status).toBe("failed");
    expect(store.state().messages.filter((m) => m.body === "again")).toHaveLength(1);
  });

  it("fork rooms stay out of the bot's room list", () => {
    const ada = bot("Ada");
    say(ada.roomId, "go");
    const parent = startMain(ada.id);
    const a = String(fork(parent, "a").task_id);
    finish(parent.id);
    expect(mustStart(a).launch.team.rooms).toEqual([]);
  });
});
