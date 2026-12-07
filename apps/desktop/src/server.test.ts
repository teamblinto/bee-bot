import { EventEmitter } from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, expect, it, vi } from "vite-plus/test";

import { openLog, sendUsage, startServer } from "./server.ts";

class FakeChild extends EventEmitter {
  lines: unknown[] = [];
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = {
    writable: true,
    on: () => {},
    write: (line: string) => this.lines.push(JSON.parse(line)),
  };
}

const children: FakeChild[] = [];

vi.mock("electron", () => ({ dialog: { showErrorBox: () => {} } }));
vi.mock("node:child_process", () => ({
  spawn: () => {
    const child = new FakeChild();
    children.push(child);
    return child;
  },
}));

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-desktop-"));

afterEach(() => {
  vi.unstubAllGlobals();
});

it("holds usage lines while no server is up and writes them after the next bootstrap", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 200 }));
  for (let index = 0; index < 60; index += 1) {
    sendUsage("app_launched", { server_ready_ms: index });
  }
  await startServer({ entry: "server.cjs", dataDir: tempDir(), allowedOrigins: [] });
  const [first] = children;
  expect(first?.lines).toHaveLength(51);
  expect(first?.lines[0]).toHaveProperty("token");
  expect(first?.lines[1]).toEqual({
    usage: { event: "app_launched", properties: { server_ready_ms: 10 } },
  });

  vi.useFakeTimers();
  first?.emit("exit", 1, null);
  vi.runAllTimers();
  const second = children[1];
  expect(second?.lines).toHaveLength(2);
  expect(second?.lines[0]).toHaveProperty("token");
  expect(second?.lines[1]).toMatchObject({
    usage: {
      event: "server_crashed",
      properties: { exit_code: 1, signal: null, will_restart: true },
    },
  });

  vi.useRealTimers();
});

it("moves an oversized log aside, replacing the previous one, and appends to a small one", async () => {
  const dir = tempDir();
  const path = NodePath.join(dir, "beebotd.log");
  const old = NodePath.join(dir, "beebotd.old.log");
  NodeFS.writeFileSync(old, "older");
  NodeFS.writeFileSync(path, "x".repeat(5 * 1024 * 1024 + 1));

  const write = async (text: string) => {
    const log = openLog(dir);
    await new Promise<void>((resolve) => log.end(text, resolve));
  };
  await write("first\n");
  expect(NodeFS.statSync(old).size).toBe(5 * 1024 * 1024 + 1);
  await write("second\n");
  expect(NodeFS.readFileSync(path, "utf8")).toBe("first\nsecond\n");
});
