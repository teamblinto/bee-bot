import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { type BoxLayout, createAccountGate, credentialMapping } from "./boxEngine.ts";
import {
  type BoxAttach,
  type BoxExec,
  type BoxRuntime,
  createFakeBoxRuntime,
} from "./boxRuntime.ts";
import { readyBoxRuntime } from "./boxHost.ts";
import { boxTurnArgs, createBoxEngineProbe, createClaudeRunTurn } from "./claude.ts";
import { createCodexRunTurn } from "./codex.ts";
import type { BotLaunch, RunTurn } from "./engine.ts";

const fixtures = NodePath.join(import.meta.dirname, "fixtures");
const fakeClaude = NodePath.join(fixtures, "claude", "fake-claude.mjs");
const fakeCodex = NodePath.join(fixtures, "codex", "fake-codex.mjs");
const token = "run-token-that-must-stay-secret";
const permissions = { url: "http://127.0.0.1:9/mcp", token };

let dataDir: string;
let logPath: string;

beforeEach(() => {
  dataDir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-box-")));
  logPath = NodePath.join(dataDir, "fake-cli.log");
});

afterEach(async () => {
  await vi.waitFor(() => NodeFS.rmSync(dataDir, { recursive: true, force: true }));
});

const launchFor = (botId: string, engineAccountId: string, lane: BotLaunch["lane"]): BotLaunch => ({
  botId,
  name: "Ada",
  personality: "Terse.",
  engineAccountId,
  lane,
  model: "opus",
  effort: null,
  mode: "build",
  control: "none",
  projectPath: null,
  memory: "",
  skills: [],
  skillsDir: "/skills",
  connectors: [],
  team: { self: "Ada", roster: [], rooms: [] },
});

// The fake runtime runs the box's command on this machine, so the box's paths are this machine's.
function testLayout(botId: string): BoxLayout {
  const beeDir = NodePath.join(dataDir, "bee", botId);
  return {
    home: NodePath.join(dataDir, "home"),
    workdir: dataDir,
    claudeBinary: NodePath.join(dataDir, "no-claude-here"),
    credentialDir: "/run/bee/credential",
    beeDir: { host: () => beeDir, box: beeDir },
    apiLane: "http://proxy.test:8080",
    beeUrl: (hostUrl) => `http://proxy.test:8080/bee${new URL(hostUrl).pathname}`,
    env: Object.fromEntries(
      ["PATH", "Path", "SystemRoot", "TEMP", "TMP"].flatMap((name) =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]],
      ),
    ),
  };
}

const cleanExit = (): BoxAttach => {
  const stream = new PassThrough();
  stream.end();
  return { stream, exited: Promise.resolve(0) };
};

type Seen = { botId: string; exec: BoxExec; attach: BoxAttach };

// A fake runtime that answers CODEX_HOME's preparation itself, records every engine attach, and
// lets a test act on one.
async function boxRuntime(botIds: string[], onAttach: (seen: Seen) => void = () => {}) {
  const fake = createFakeBoxRuntime();
  for (const id of botIds) {
    await fake.create(id);
    await fake.start(id);
  }
  const prepared: string[][] = [];
  const runtime: BoxRuntime = {
    ...fake,
    writeBotFile: async (botId, name, content) => {
      const dir = testLayout(botId).beeDir.box;
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, name), content);
    },
    execAttach: async (botId, exec) => {
      if (exec.argv[0] === "sh") {
        prepared.push(exec.argv);
        return cleanExit();
      }
      const attach = await fake.execAttach(botId, exec);
      onAttach({ botId, exec, attach });
      return attach;
    },
  };
  return { runtime, prepared };
}

type Entry = { pid?: number; args?: string[]; env?: string[]; mcpConfig?: string };
const logged = (): Entry =>
  NodeFS.readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .reduce<Entry>((all, line) => Object.assign(all, JSON.parse(line) as Entry), {});

const noop = () => {};
function turn(
  runTurn: RunTurn,
  launch: BotLaunch,
  signal = new AbortController().signal,
  onDelivered = noop,
) {
  return runTurn({
    prompt: "the owner's private question",
    sessionId: "00000000-0000-4000-8000-000000000001",
    resume: false,
    launch,
    signal,
    onDelta: noop,
    onToolStart: noop,
    onToolEnd: noop,
    onThinking: noop,
    onRateLimit: noop,
    permissions,
    onDelivered,
    onSessionId: noop,
    approve: async () => ({ behavior: "deny", message: "no" }),
  });
}

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

describe("credentialMapping", () => {
  const base = { accountId: "claude", dataDir: "/data", layout: { credentialDir: "/run/bee/c" } };

  // The account's directory on the host is where the old variable kept the credential file, and
  // where CLAUDE_CONFIG_DIR keeps it, so a login made before the switch is still found.
  it("points Claude at the account's shared directory with CLAUDE_CONFIG_DIR", () => {
    expect(credentialMapping({ ...base, engine: "claude" })).toEqual({
      hostDir: NodePath.join("/data", "credentials", "claude"),
      boxDir: "/run/bee/c",
      env: { CLAUDE_CONFIG_DIR: "/run/bee/c" },
      link: undefined,
    });
  });

  it("links Codex's auth.json into the shared directory, never mounting the file", () => {
    const mapping = credentialMapping({ ...base, accountId: "codex", engine: "codex" });
    expect(mapping).toMatchObject({ env: {}, link: "/run/bee/c/auth.json" });
  });
});

describe("createAccountGate", () => {
  it("holds a second session on the same account until the first lets go", async () => {
    const gate = createAccountGate();
    const first = await gate("codex", new AbortController().signal);
    let second: (() => void) | undefined;
    const waiting = gate("codex", new AbortController().signal).then((release) => {
      second = release;
    });
    const other = await gate("codex-2", new AbortController().signal);
    expect(other).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second).toBeUndefined();
    first?.();
    await waiting;
    expect(second).toBeDefined();
  });

  it("lets a waiter that gave up pass its place on", async () => {
    const gate = createAccountGate();
    const first = await gate("codex", new AbortController().signal);
    const quitting = new AbortController();
    const gaveUp = gate("codex", quitting.signal);
    const third = gate("codex", new AbortController().signal);
    quitting.abort();
    expect(await gaveUp).toBeUndefined();
    first?.();
    expect(await third).toBeDefined();
  });
});

describe("Claude in a box", () => {
  const botId = "bot-claude";

  it("launches through exec-attach with dontAsk, an exact allowlist and a blocking broker hook", async () => {
    const { runtime } = await boxRuntime([botId]);
    const runTurn = createClaudeRunTurn({
      command: [process.execPath, fakeClaude, "success", logPath],
      dataDir,
      box: { runtime, layout: testLayout(botId) },
    });
    expect(await turn(runTurn, launchFor(botId, "claude", "subscription"))).toMatchObject({
      kind: "completed",
    });
    const { args = [], env = [], mcpConfig = "" } = logged();
    const flag = (name: string) => args[args.indexOf(name) + 1];
    expect(flag("--permission-mode")).toBe("dontAsk");
    expect(flag("--setting-sources")).toBe("");
    expect(flag("--allowedTools")?.split(",")).toEqual([
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "Bash",
      ...[
        "memory_search",
        "memory_get",
        "memory_propose",
        "memory_forget",
        "send_message",
        "notify",
        "delegate",
        "handoff",
        "read_bot_activity",
        "ask_user",
        "create_routine",
        "create_goal",
        "update_goal",
        "run_fork",
        "schedule_wakeup",
        "wait_until",
        "report_progress",
        "share_file",
        "follow_up",
        "task_status",
        "browser_navigate",
        "browser_snapshot",
        "browser_click",
        "browser_type",
        "browser_back",
        "request_takeover",
        "computer_screenshot",
        "computer_click",
        "computer_type",
        "computer_key",
        "computer_scroll",
        "computer_drag",
        "computer_windows",
        "computer_open",
        "computer_look",
        "computer_desktop",
        "computer_window_click",
        "computer_window_type",
        "computer_window_key",
        "computer_window_scroll",
        "computer_window_drag",
      ].map((name) => `mcp__bee__${name}`),
    ]);
    expect(args).not.toContain("--permission-prompt-tool");
    expect(JSON.parse(flag("--settings") ?? "")).toMatchObject({
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "http",
                url: "http://proxy.test:8080/bee/hooks/pre-tool-use",
                onFailure: "block",
                allowedEnvVars: ["BEE_RUN_TOKEN"],
              },
            ],
          },
        ],
      },
    });
    expect(JSON.parse(mcpConfig)).toMatchObject({
      mcpServers: { bee: { url: "http://proxy.test:8080/bee/mcp" } },
    });
    expect(JSON.stringify(args)).not.toContain(token);
    expect(JSON.stringify(args)).not.toContain("private question");
    expect(env).toContain("BEE_RUN_TOKEN");
    expect(env).toContain("CLAUDE_CONFIG_DIR");
    expect(env).not.toContain("ANTHROPIC_API_KEY");
  });

  it("points the API lane at the proxy with a placeholder, and accepts that as the lane's key", async () => {
    const { runtime } = await boxRuntime([botId]);
    const runTurn = createClaudeRunTurn({
      command: [process.execPath, fakeClaude, "gate-proxy-key", logPath],
      dataDir,
      box: { runtime, layout: testLayout(botId) },
    });
    expect(await turn(runTurn, launchFor(botId, "claude", "api_key"))).toMatchObject({
      kind: "completed",
    });
    const { env = [] } = logged();
    expect(env).toEqual(expect.arrayContaining(["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"]));
  });

  it("ends the turn and the process when the attach drops", async () => {
    let drop = noop;
    const { runtime } = await boxRuntime([botId], ({ attach }) => {
      drop = () => attach.stream.destroy(new Error("attach dropped"));
    });
    const runTurn = createClaudeRunTurn({
      command: [process.execPath, fakeClaude, "hang", logPath],
      dataDir,
      box: { runtime, layout: testLayout(botId) },
    });
    const started = Date.now();
    const outcome = await turn(runTurn, launchFor(botId, "claude", "subscription"), undefined, () =>
      setTimeout(() => drop(), 100),
    );
    expect(outcome).toEqual({ kind: "failed" });
    expect(Date.now() - started).toBeLessThan(4000);
    const { pid = 0 } = logged();
    await vi.waitFor(() => expect(gone(pid)).toBe(true));
  });

  it("keeps the persona off argv", () => {
    const args = boxTurnArgs(
      "/run/bee/bot/persona.md",
      "s",
      false,
      {
        model: "opus",
        effort: null,
        mode: "plan",
      },
      { mcp: "m", hook: "h", connectors: "c" },
    );
    expect(args[args.indexOf("--append-system-prompt-file") + 1]).toBe("/run/bee/bot/persona.md");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
  });
});

describe("Codex in a box", () => {
  it("gets its own CODEX_HOME with the rules cleared, and an untrusted workspace", async () => {
    const { runtime, prepared } = await boxRuntime(["bot-codex"]);
    const layout = testLayout("bot-codex");
    const runTurn = createCodexRunTurn({
      command: [process.execPath, fakeCodex, "success", logPath],
      dataDir,
      box: { runtime, layout },
    });
    expect(await turn(runTurn, launchFor("bot-codex", "codex", "subscription"))).toMatchObject({
      kind: "completed",
    });
    const codexHome = `${layout.home}/.codex`;
    expect(prepared).toEqual([
      [
        "sh",
        "-c",
        expect.stringContaining('rm -rf "$1/rules"'),
        "sh",
        codexHome,
        "/run/bee/credential/auth.json",
      ],
    ]);
    const { args = [], env = [] } = logged();
    expect(args.join(" ")).toContain(`${JSON.stringify(dataDir)}={trust_level="untrusted"}`);
    expect(args).toContain('forced_login_method="chatgpt"');
    expect(env).toContain("CODEX_HOME");
    expect(JSON.stringify(args)).not.toContain(token);
  });

  it("sends the API lane to the proxy with no login and no key in the box", async () => {
    const { runtime, prepared } = await boxRuntime(["bot-codex"]);
    const runTurn = createCodexRunTurn({
      command: [process.execPath, fakeCodex, "gate-logged-out", logPath],
      dataDir,
      box: { runtime, layout: testLayout("bot-codex") },
    });
    expect(await turn(runTurn, launchFor("bot-codex", "codex", "api_key"))).toMatchObject({
      kind: "completed",
    });
    expect(prepared[0]?.at(-1)).toBe("");
    const { args = [], env = [] } = logged();
    expect(args).toContain('model_provider="bee"');
    expect(args.join(" ")).toContain('base_url = "http://proxy.test:8080/openai/v1"');
    expect(args.join(" ")).not.toContain("forced_login_method");
    expect(env.filter((name) => /OPENAI|API_KEY/i.test(name))).toEqual([]);
  });

  it("makes a second subscription bot on the same account wait for the first app-server to go", async () => {
    const events: string[] = [];
    const { runtime } = await boxRuntime(["bot-a", "bot-b"], ({ botId, attach }) => {
      events.push(`${botId} attached`);
      void attach.exited.then(() => events.push(`${botId} gone`));
    });
    // Ignores the end of stdin, so it outlives its turn until the kill.
    const runTurn = createCodexRunTurn({
      command: [process.execPath, fakeCodex, "linger-after-stdin", logPath],
      dataDir,
      box: { runtime, layout: testLayout("bot-a") },
    });
    const first = turn(runTurn, launchFor("bot-a", "codex", "subscription"));
    await vi.waitFor(() => expect(events).toContain("bot-a attached"));
    const second = turn(runTurn, launchFor("bot-b", "codex", "subscription"));
    expect(await first).toMatchObject({ kind: "completed" });
    expect(await second).toMatchObject({ kind: "completed" });
    expect(events.indexOf("bot-b attached")).toBeGreaterThan(events.indexOf("bot-a gone"));
    expect(events.indexOf("bot-a gone")).toBeGreaterThan(-1);
  });

  it("ends the turn when the attach drops", async () => {
    let drop = noop;
    const { runtime } = await boxRuntime(["bot-codex"], ({ attach }) => {
      drop = () => attach.stream.destroy(new Error("attach dropped"));
    });
    const runTurn = createCodexRunTurn({
      command: [process.execPath, fakeCodex, "hang", logPath],
      dataDir,
      box: { runtime, layout: testLayout("bot-codex") },
    });
    const outcome = await turn(
      runTurn,
      launchFor("bot-codex", "codex", "subscription"),
      undefined,
      () => setTimeout(() => drop(), 100),
    );
    expect(outcome).toEqual({ kind: "failed" });
    const { pid = 0 } = logged();
    await vi.waitFor(() => expect(gone(pid)).toBe(true));
  });
});

describe("Claude's login in a server's boxes", () => {
  const login = () => NodePath.join(dataDir, "login", ".credentials.json");
  const fake = createFakeBoxRuntime();
  // Production's runtime, which brings a box up on its first use.
  const runtime = readyBoxRuntime(fake, { account: () => "claude", applyEgress: async () => {} });
  const both = { running: "bot-claude", any: "bot-claude" };
  let hasLogin = vi.fn(async () => NodeFS.existsSync(login()));
  let turn: { ok: boolean; at: number } | undefined;
  let execs = 0;

  function probe(
    boxes: { running?: string; any?: string },
    {
      apiKeySaved = false,
      scenario = "config-dir-login",
      exec = runtime.execIfRunning,
    }: { apiKeySaved?: boolean; scenario?: string; exec?: BoxRuntime["execAttach"] } = {},
  ) {
    const layout = { ...testLayout("bot-claude"), credentialDir: NodePath.dirname(login()) };
    NodeFS.mkdirSync(layout.credentialDir, { recursive: true });
    NodeFS.mkdirSync(layout.home, { recursive: true });
    return createBoxEngineProbe({
      command: [process.execPath, fakeClaude, scenario, logPath],
      layout,
      dataDir,
      claudeBoxes: () => ({ running: boxes.running, any: boxes.any }),
      execIfRunning: (botId, request) => {
        execs += 1;
        return exec(botId, request);
      },
      hasLogin,
      apiKeySaved: () => apiKeySaved,
      lastTurn: () => turn,
    });
  }

  beforeEach(async () => {
    hasLogin = vi.fn(async () => NodeFS.existsSync(login()));
    turn = undefined;
    execs = 0;
    await fake.destroy("bot-claude");
    await fake.create("bot-claude");
  });

  it("asks a running box's CLI live, following its credential folder both ways", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "beebotd-own-dir");
    await fake.start("bot-claude");
    const check = probe(both);
    expect(await check("subscription")).toMatchObject({
      auth: "unauthenticated",
      pauseReason: "auth_failed",
      live: true,
    });
    NodeFS.writeFileSync(login(), "{}");
    expect(await check("subscription")).toEqual({
      cliFound: true,
      version: "2.1.318",
      auth: "authenticated",
      email: "owner@example.com",
      pauseReason: null,
      live: true,
    });
    NodeFS.rmSync(login());
    expect(await check("subscription")).toMatchObject({ auth: "unauthenticated" });
    vi.unstubAllEnvs();
  });

  it("never brings a stopped box up, and then goes by the later of the last answer and turn", async () => {
    await fake.start("bot-claude");
    const check = probe(both);
    NodeFS.writeFileSync(login(), "{}");
    expect(await check("subscription")).toMatchObject({ auth: "authenticated", live: true });
    await fake.stop("bot-claude");

    // The box row can lag: it still says running, and the box isn't.
    const stale = await check("subscription");
    expect(stale).toMatchObject({ auth: "authenticated", email: "owner@example.com" });
    expect(stale).not.toHaveProperty("live");
    turn = { ok: false, at: Date.now() + 1 };
    expect(await check("subscription")).toEqual({
      cliFound: true,
      version: "2.1.318",
      auth: "unknown",
      email: null,
      pauseReason: null,
    });
    turn = { ok: true, at: Date.now() + 2 };
    expect(await check("subscription")).toMatchObject({ auth: "authenticated" });
    NodeFS.rmSync(login());
    expect(await check("subscription")).toMatchObject({
      auth: "unauthenticated",
      pauseReason: "auth_failed",
    });
    expect(await fake.snapshot("bot-claude")).toBe("stopped");
  });

  it("learns nothing from a box CLI that fails or doesn't answer in time", async () => {
    await fake.start("bot-claude");
    const brokenCli = probe(both, { scenario: "broken" });
    NodeFS.writeFileSync(login(), "{}");
    const broken = await brokenCli("subscription");
    expect(broken).toMatchObject({ auth: "unknown", pauseReason: null });
    expect(broken).not.toHaveProperty("live");
    const silent = async () => ({ stream: new PassThrough(), exited: new Promise<null>(() => {}) });
    expect(await probe(both, { exec: silent })("subscription")).toMatchObject({
      auth: "unknown",
      pauseReason: null,
    });
  }, 15_000);

  it("gives up within the deadline while the box's queue is held", async () => {
    await fake.start("bot-claude");
    NodeFS.mkdirSync(NodePath.dirname(login()), { recursive: true });
    NodeFS.writeFileSync(login(), "{}");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A start or stop in the box's queue: its next look waits behind it.
    const busy = readyBoxRuntime(
      { ...fake, snapshot: async (botId) => held.then(() => fake.snapshot(botId)) },
      { account: () => "claude", applyEgress: async () => {} },
    );
    const started = Date.now();
    const answer = await probe(both, { exec: busy.execIfRunning })("subscription");
    expect(answer).toMatchObject({ auth: "unknown", pauseReason: null });
    expect(answer).not.toHaveProperty("live");
    expect(Date.now() - started).toBeLessThan(6000);
    release();
  }, 15_000);

  it("is unknown with no Claude box, a login file but no evidence yet, or boxd down", async () => {
    NodeFS.mkdirSync(NodePath.dirname(login()), { recursive: true });
    NodeFS.writeFileSync(login(), "{}");
    expect(await probe({ any: "bot-claude" })("subscription")).toMatchObject({ auth: "unknown" });
    expect(await probe({})("subscription")).toMatchObject({ auth: "unknown", pauseReason: null });
    hasLogin = vi.fn(async () => Promise.reject(new Error("boxd is down")));
    expect(await probe({ any: "bot-claude" })("subscription")).toMatchObject({ auth: "unknown" });
    expect(execs).toBe(0);
  });

  it("calls the API-key lane ready only after a turn got through with a saved key", async () => {
    await fake.start("bot-claude");
    const keyed = probe(both, { apiKeySaved: true });
    expect(await keyed("api_key")).toMatchObject({ auth: "unknown", pauseReason: null });
    turn = { ok: true, at: Date.now() };
    const ready = await keyed("api_key");
    expect(ready).toMatchObject({ auth: "authenticated", pauseReason: null });
    expect(ready).not.toHaveProperty("live");
    expect(await probe(both)("api_key")).toMatchObject({ auth: "unknown", pauseReason: null });
    turn = { ok: false, at: Date.now() + 1 };
    expect(await keyed("api_key")).toMatchObject({ auth: "unknown", pauseReason: null });
    expect(execs).toBe(0);
    expect(hasLogin).not.toHaveBeenCalled();
  });
});
