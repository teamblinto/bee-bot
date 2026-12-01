import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { initiatorOf } from "./audit.ts";
import { botTools } from "./botTools.ts";
import { browserToolNames } from "./browser.ts";
import { ruleFor } from "./broker.ts";
import { beeTools as claudeTools } from "./claude.ts";
import { beeTools as codexTools } from "./codex.ts";
import { computerToolNames } from "./computer.ts";
import { cuaToolNames } from "./cuaScreen.ts";
import { meetingTools } from "./meetingTools.ts";
import { memoryTools } from "./memory.ts";
import { auditQuery } from "./policy.ts";
import { type EventStore, migrate, migrations, openEventStore } from "./store.ts";
import { teamTools } from "./team.ts";

let dataDir: string;
let store: EventStore;
let db: DatabaseSync;

beforeEach(() => {
  dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-policy-"));
  store = openEventStore(dataDir);
  db = new DatabaseSync(NodePath.join(dataDir, "beebot.db"), { timeout: 5000 });
});

afterEach(() => {
  db.close();
  store.close();
  NodeFS.rmSync(dataDir, { recursive: true, force: true });
});

function startRun(attended = true) {
  const bot = store.createBot({
    name: `Ada ${crypto.randomUUID()}`,
    personality: "",
    engineAccountId: "fake",
  });
  store.sendMessage({ id: crypto.randomUUID(), roomId: bot.roomId, body: "hi", attended });
  const now = new Date().toISOString();
  const wake = store.dueWakes(now).find((due) => due.botId === bot.id);
  if (!wake) {
    throw new Error("no wake");
  }
  store.queueRun(wake);
  const queued = store.queuedRuns().find((run) => run.botId === bot.id);
  const claimed = queued && store.claimRun(queued.id, "boot", now);
  if (!claimed) {
    throw new Error("no run");
  }
  return { bot, run: { id: claimed.id, botId: bot.id, attended } };
}

const legs = (runId: string) =>
  db
    .prepare(
      `SELECT s.legs_untrusted AS a, s.legs_private AS b, s.legs_side_effect AS c, s.tainted
       FROM scopes s JOIN runs r ON r.scope_id = s.id WHERE r.id = ?`,
    )
    .get(runId);

const lastAudit = () => store.policy.auditPage({ unattended: false, limit: 1 }).entries[0];

describe("broker taint", () => {
  it("sets the session's legs from the tool's labels on allow, and not on deny", () => {
    const { bot, run } = startRun();
    expect(store.policy.check(run, "memory_search", { query: "x" }).kind).toBe("allow");
    expect(legs(run.id)).toEqual({ a: 0, b: 1, c: 0, tainted: 0 });
    // Not in the manifest: refused, and the session stays clean of untrusted input.
    expect(store.policy.check(run, "browser_navigate", { url: "https://x" }).kind).toBe("deny");
    expect(legs(run.id)).toMatchObject({ a: 0 });
    db.prepare("UPDATE bots SET control = 'browser' WHERE id = ?").run(bot.id);
    expect(store.policy.check(run, "browser_navigate", { url: "https://x" }).kind).toBe("allow");
    expect(legs(run.id)).toEqual({ a: 1, b: 1, c: 1, tainted: 1 });
  });

  it("clears the legs when the session starts over", () => {
    const { run } = startRun();
    store.policy.check(run, "send_message", { text: "x" });
    store.policy.check(run, "Read", { file_path: "a" });
    expect(legs(run.id)).toMatchObject({ b: 1, c: 1 });
    store.restartSession(run.id, false);
    expect(legs(run.id)).toEqual({ a: 0, b: 0, c: 0, tainted: 0 });
    // A new session launched with memory holds it again.
    store.restartSession(run.id, true);
    expect(legs(run.id)).toEqual({ a: 0, b: 1, c: 0, tainted: 0 });
  });

  it("follows an Access change on the next call", () => {
    const { bot, run } = startRun();
    db.prepare("UPDATE bots SET control = 'browser', access = 'full' WHERE id = ?").run(bot.id);
    expect(store.policy.check(run, "browser_click", { index: 1 }).kind).toBe("allow");
    db.prepare("UPDATE bots SET access = 'supervised' WHERE id = ?").run(bot.id);
    expect(store.policy.check(run, "browser_click", { index: 1 }).kind).toBe("approve");
  });
});

describe("turn scope", () => {
  const keyRun = (key: string) => {
    const { run } = startRun();
    db.prepare(
      "UPDATE wakes SET idempotency_key = ? WHERE id = (SELECT wake_id FROM runs WHERE id = ?)",
    ).run(key, run.id);
    return run;
  };
  const turnScope = { kind: "deny", reason: "turn_scope" };

  it("a nudge turn may use only follow_up, report_progress and ask_user", () => {
    const run = keyRun(`message:nudge:${crypto.randomUUID()}:2026-11-23`);
    expect(store.policy.check(run, "report_progress", {}).kind).toBe("allow");
    expect(store.policy.check(run, "Bash", { command: "ls" })).toEqual(turnScope);
    expect(store.policy.check(run, "delegate", {})).toEqual(turnScope);
    expect(lastAudit()).toMatchObject({ status: "deny", reason: "turn_scope", tool: "delegate" });
    expect(store.policy.check(run, "create_bot", {})).toEqual(turnScope);
    expect(store.policy.check(run, "start_item", {})).toEqual(turnScope);
  });

  it("a prep turn may not use the team or meeting tools", () => {
    const run = keyRun(`prep:${crypto.randomUUID()}`);
    expect(store.policy.check(run, "create_bot", {})).toEqual(turnScope);
    expect(store.policy.check(run, "schedule_meeting", {})).toEqual(turnScope);
  });

  it("a normal turn can fork, and a fork turn can't", () => {
    store.setAccountConcurrency("fake", 2);
    expect(store.policy.check(startRun().run, "run_fork", {}).kind).toBe("allow");
    const run = keyRun(`task:fork:${crypto.randomUUID()}`);
    expect(store.policy.check(run, "run_fork", {})).toEqual(turnScope);
    expect(store.policy.check(run, "delegate", {}).kind).toBe("allow");
  });

  it("a fork turn may not use the team or meeting tools", () => {
    const run = keyRun(`task:fork:${crypto.randomUUID()}`);
    for (const { name } of [...teamTools, ...meetingTools]) {
      expect(store.policy.check(run, name, {})).toEqual(turnScope);
    }
  });

  it("every bot tool has a rule, since the broker refuses unlisted tools", () => {
    expect(botTools.map(({ name }) => name).filter((name) => !ruleFor(name))).toEqual([]);
  });

  // An engine never calls a tool missing from its list: Codex hides it, and Claude refuses it.
  it("both engines list every bee tool beebotd serves, and nothing else", () => {
    const served = [...memoryTools, ...botTools, ...teamTools, ...meetingTools].map(
      ({ name }) => name,
    );
    const screen = new Set([...browserToolNames, ...computerToolNames, ...cuaToolNames]);
    const claude = claudeTools.map((name) => name.replace(/^mcp__bee__/, ""));
    expect(new Set(codexTools)).toEqual(new Set(served));
    expect(new Set(claude.filter((name) => !screen.has(name)))).toEqual(new Set(served));
    expect(claudeTools.every((name) => name.startsWith("mcp__bee__"))).toBe(true);
  });
});

describe("audit", () => {
  it("records who started the run, whether anyone watched, and only a digest of the input", () => {
    const { run } = startRun(false);
    store.policy.check(run, "send_message", { text: "the secret plan" });
    const entry = lastAudit();
    expect(entry).toMatchObject({
      runId: run.id,
      initiator: "human",
      attended: false,
      status: "allow",
      tool: "send_message",
    });
    expect(entry?.digest).toMatch(/^[0-9a-f]{64}$/);
    const raw = JSON.stringify(db.prepare("SELECT * FROM audit_log").all());
    expect(raw).not.toContain("secret plan");
  });

  it("keeps no digest of typed input", () => {
    const { bot, run } = startRun();
    db.prepare("UPDATE bots SET control = 'browser' WHERE id = ?").run(bot.id);
    store.policy.check(run, "browser_type", { text: "hunter2" });
    expect(lastAudit()).toMatchObject({ tool: "browser_type", digest: null });
  });

  it("filters to rows nobody watched", () => {
    const watched = startRun(true);
    store.policy.check(watched.run, "notify", { text: "x" });
    store.finishRun(watched.run.id, "boot", {
      status: "Completed",
      reason: null,
      reply: "done",
      tools: [],
    });
    const page = store.policy.auditPage({ unattended: true, limit: 200 });
    expect(page.entries.every(({ attended }) => attended === false)).toBe(true);
    const alone = startRun(false);
    store.policy.check(alone.run, "notify", { text: "x" });
    const after = store.policy.auditPage({ unattended: true, limit: 200 });
    expect(after.entries.some(({ runId }) => runId === alone.run.id)).toBe(true);
    expect(after.entries.some(({ runId }) => runId === watched.run.id)).toBe(false);
  });

  it("reports the first row an edit or a delete broke", () => {
    const { run } = startRun();
    store.policy.check(run, "notify", { text: "x" });
    store.policy.check(run, "memory_get", { id: "x" });
    expect(store.policy.auditPage({ unattended: false, limit: 1 }).brokenRowId).toBeNull();
    const ids = store.policy
      .auditPage({ unattended: false, limit: 200 })
      .entries.map(({ id }) => id)
      .reverse();
    const [, second, third] = ids;

    db.prepare("UPDATE audit_log SET status = 'deny' WHERE id = ?").run(second ?? 0);
    expect(store.policy.auditPage({ unattended: false, limit: 1 }).brokenRowId).toBe(second);

    db.prepare("DELETE FROM audit_log WHERE id = ?").run(second ?? 0);
    expect(store.policy.auditPage({ unattended: false, limit: 1 }).brokenRowId).toBe(third);
  });

  it("names the initiator from the wake", () => {
    expect(initiatorOf("human", "message:1")).toBe("human");
    expect(initiatorOf("continue", "continue:1")).toBe("human");
    expect(initiatorOf("continue", "recover:1")).toBe("system");
    expect(initiatorOf("routine", "firing:1")).toBe("routine");
    expect(initiatorOf("task", "task:1")).toBe("bot");
    expect(initiatorOf("mention", "message:1")).toBe("bot");
  });

  it("reads its query from the URL and refuses junk", () => {
    const url = (search: string) => new URL(`http://h/audit${search}`);
    expect(auditQuery(url("?unattended=1"))).toMatchObject({ unattended: true });
    expect(auditQuery(url("?botId=nope"))).toBeUndefined();
    expect(auditQuery(url("?before=-1"))).toBeUndefined();
  });
});

describe("control mode", () => {
  it("grants the browser and the desktop by the bot's control mode alone", () => {
    const { bot, run } = startRun();
    store.policy.setBotManifest(bot.id, ["browser", "computer"]);
    const reason = (tool: string) => {
      const decision = store.policy.check(run, tool, {});
      return decision.kind === "deny" ? decision.reason : "granted";
    };
    const granted = () => [reason("browser_snapshot"), reason("computer_screenshot")];
    expect(granted()).toEqual(["not_granted", "not_granted"]);
    store.policy.setBotControl(bot.id, "browser");
    expect(granted()).toEqual(["granted", "not_granted"]);
    store.policy.setBotControl(bot.id, "computer");
    expect(granted()).toEqual(["granted", "granted"]);
    store.policy.setBotControl(bot.id, "host");
    expect(granted()).toEqual(["not_granted", "granted"]);
  });

  it("records a change, and nothing when it's the same", () => {
    const { bot } = startRun();
    store.policy.setBotControl(bot.id, "host");
    store.policy.setBotControl(bot.id, "host");
    const changes = store.policy
      .auditPage({ unattended: false, limit: 10 })
      .entries.filter(({ status }) => status === "control_set");
    expect(changes.map(({ reason }) => reason)).toEqual(["host"]);
  });
});

describe("the bot_control migration", () => {
  it("gives a desktop to a box bot or one with the browser grant, and drops the grant", () => {
    const old = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-control-"));
    const before = new DatabaseSync(NodePath.join(old, "beebot.db"));
    try {
      migrate(
        before,
        migrations.findIndex(({ name }) => name === "bot_control"),
      );
      const insert = before.prepare(
        `INSERT INTO bots (id, name, personality, status, created_at, boundary, manifest)
         VALUES (?, 'Ada', '', 'ready', 'then', ?, ?)`,
      );
      insert.run("granted", "host", '["browser","gmail.send"]');
      insert.run("boxed", "box", "[]");
      insert.run("plain", "host", '["gmail.send"]');
      migrate(before);
      const rows = before.prepare("SELECT id, control, manifest FROM bots ORDER BY id").all();
      expect(rows).toEqual([
        { id: "boxed", control: "computer", manifest: "[]" },
        { id: "granted", control: "computer", manifest: '["gmail.send"]' },
        { id: "plain", control: "none", manifest: '["gmail.send"]' },
      ]);
    } finally {
      before.close();
      NodeFS.rmSync(old, { recursive: true, force: true });
    }
  });
});

describe("the access_only migration", () => {
  it("keeps a Reader or Researcher asking, and drops the profile", () => {
    const old = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-access-"));
    const before = new DatabaseSync(NodePath.join(old, "beebot.db"));
    try {
      migrate(
        before,
        migrations.findIndex(({ name }) => name === "access_only"),
      );
      const insert = before.prepare(
        `INSERT INTO bots (id, name, personality, status, created_at, access, profile)
         VALUES (?, 'Ada', '', 'ready', 'then', 'full', ?)`,
      );
      for (const profile of ["reader", "researcher", "operator"]) {
        insert.run(profile, profile);
      }
      migrate(before);
      expect(before.prepare("SELECT id, access FROM bots ORDER BY id").all()).toEqual([
        { id: "operator", access: "full" },
        { id: "reader", access: "supervised" },
        { id: "researcher", access: "supervised" },
      ]);
      const columns = before.prepare("SELECT name FROM pragma_table_info('bots')").all();
      expect(columns).not.toContainEqual({ name: "profile" });
    } finally {
      before.close();
      NodeFS.rmSync(old, { recursive: true, force: true });
    }
  });
});
