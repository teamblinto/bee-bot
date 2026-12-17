import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import type { ClaudeUpdate, EngineStatus } from "@beebot/contracts";

import { childEnv } from "./claude.ts";
import { killTree, type RunTurn } from "./engine.ts";

// The download is about 300 MB.
const updateTimeoutMs = 15 * 60_000;
const outputTailChars = 4096;

// Runs `claude update` with no window. `said` is the last line it printed, for the owner's screen.
export function runClaudeUpdate(
  command: readonly string[],
  cwd: string,
  timeoutMs = updateTimeoutMs,
) {
  return new Promise<{ ok: boolean; said: string | null }>((resolve) => {
    const [file = "", ...prefix] = command;
    const child = NodeChildProcess.spawn(file, [...prefix, "update"], {
      cwd,
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const tail = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const) {
      child[name].setEncoding("utf8");
      child[name].on("data", (chunk: string) => {
        tail[name] = (tail[name] + chunk).slice(-outputTailChars);
      });
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        killTree(child.pid);
      }
    }, timeoutMs);
    const settle = (ok: boolean) => {
      clearTimeout(timer);
      const text = NodeUtil.stripVTControlCharacters(tail.stderr.trim() || tail.stdout.trim());
      const said =
        text
          .split(/[\r\n]+/)
          .pop()
          ?.trim()
          .slice(0, 300) || null;
      resolve({ ok, said: timedOut ? "The update took too long and was stopped." : said });
    };
    child.once("error", () => settle(false));
    // Not `close`: a process the updater leaves behind can hold the pipes open.
    child.once("exit", (code) => settle(code === 0));
  });
}

const notStarting = ({ pauseReason }: EngineStatus) =>
  pauseReason === "cli_failed" || pauseReason === "cli_missing";

// One update at a time, in the background. It counts as done only once the CLI answers again.
export function createClaudeUpdater({
  update,
  probe,
  onVerified,
  onChange,
}: {
  update: () => ReturnType<typeof runClaudeUpdate>;
  probe: () => Promise<EngineStatus>;
  onVerified: (status: EngineStatus) => void;
  onChange: (state: ClaudeUpdate) => void;
}) {
  let state: ClaudeUpdate = { status: "idle" };
  let running: Promise<void> | undefined;
  let closed = false;

  function set(next: ClaudeUpdate) {
    state = next;
    onChange(next);
  }

  async function run(): Promise<ClaudeUpdate> {
    const before = await probe();
    const { ok, said } = await update();
    const after = await probe();
    if (closed) {
      return state;
    }
    if (!ok || notStarting(after)) {
      console.error(`beebotd: Claude Code update failed. It said: ${said ?? "nothing"}`);
      return { status: "failed", detail: said };
    }
    onVerified(after);
    return { status: "done", version: after.version, changed: after.version !== before.version };
  }

  return {
    state: () => state,
    start: () => {
      if (running) {
        return;
      }
      set({ status: "updating" });
      running = run()
        .catch((error: unknown): ClaudeUpdate => {
          console.error(`beebotd: Claude Code update failed: ${(error as Error)?.name}`);
          return { status: "failed", detail: null };
        })
        .then((next) => {
          running = undefined;
          if (!closed) {
            set(next);
          }
        });
    },
    // A turn that met the swap never sent its prompt, so it runs again once the update has ended.
    across:
      (runTurn: RunTurn): RunTurn =>
      async (turn) => {
        const atStart = running;
        const outcome = await runTurn(turn);
        const update = running ?? atStart;
        const missed =
          outcome.kind === "auth_failed" &&
          (outcome.pauseReason === "cli_failed" || outcome.pauseReason === "cli_missing");
        if (!update || !missed) {
          return outcome;
        }
        const { signal } = turn;
        await Promise.race([
          update,
          new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
            if (signal.aborted) {
              resolve();
            }
          }),
        ]);
        return signal.aborted ? { kind: "failed" } : runTurn(turn);
      },
    close: () => {
      closed = true;
    },
  };
}
