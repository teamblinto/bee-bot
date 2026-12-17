import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type BackupPreview,
  type Bot,
  type EngineStatus,
  protocolVersion,
  type Room,
  ServerMessage,
  type TransferJob,
} from "@beebot/contracts";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import { openAudit } from "./audit.ts";
import { openBackup, readLines } from "./backupFile.ts";
import { startServer } from "./server.ts";
import { openEventStore } from "./store.ts";
import { openVault } from "./vaultStore.ts";

const token = "t".repeat(43);
const auth = { Authorization: `Bearer ${token}` };
const vaultKey = NodeCrypto.randomBytes(32).toString("base64");
const healthy: EngineStatus = {
  cliFound: true,
  version: "2.1.318",
  auth: "authenticated",
  email: null,
  pauseReason: null,
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function start() {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-backup-"));
  const store = openEventStore(dataDir);
  const server = await startServer({
    port: 0,
    token,
    dataDir,
    allowedOrigins: [],
    store,
    probeEngine: () => Promise.resolve(healthy),
    vault: openVault(store.vaultStore, { status: "ready", key: vaultKey }),
  });
  cleanups.push(async () => {
    await server.close();
    store.close();
    NodeFS.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.port}`;
  const command = async (body: object) => {
    const response = await fetch(`${base}/commands?protocolVersion=${protocolVersion}`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  // Resolves with the job once it has ended.
  const job = () =>
    new Promise<TransferJob>((resolve, reject) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${server.port}/ws?protocolVersion=${protocolVersion}&token=${token}`,
      );
      socket.on("message", (data: Buffer) => {
        const message = ServerMessage.parse(JSON.parse(data.toString()));
        if (message.type === "transfer-job" && message.job && message.job.status !== "running") {
          socket.close();
          resolve(message.job);
        }
      });
      socket.on("open", () => socket.send(JSON.stringify({ type: "subscribe", afterSeq: 0 })));
      socket.on("error", reject);
    });
  const run = async (body: object) => {
    const started = await command(body);
    expect(started.status).toBe(200);
    return job();
  };
  const upload = async (bytes: Buffer) => {
    const response = await fetch(`${base}/transfer/backup?protocolVersion=${protocolVersion}`, {
      method: "POST",
      headers: auth,
      body: bytes,
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { uploadId: string }).uploadId;
  };
  const createBot = async (name: string) =>
    (await command({ type: "create-bot", name, personality: `I am ${name}.` })).body as Bot;
  return { store, base, dataDir, command, run, upload, createBot };
}
type Server = Awaited<ReturnType<typeof start>>;

async function exportFrom(server: Server, password = "correct horse") {
  const job = await server.run({ type: "create-backup", password, appSettings: { theme: "dark" } });
  expect(job).toMatchObject({ status: "done", result: { kind: "backup" } });
  const result = job.result as { backupId: string; ticket: string; fileName: string };
  const url = `${server.base}/transfer/backup/${result.backupId}?ticket=${result.ticket}`;
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const bytes = Buffer.from(await response.arrayBuffer());
  // The ticket works once.
  expect((await fetch(url)).status).toBe(404);
  return { bytes, result };
}

async function contentOf(bytes: Buffer, password: string) {
  const path = NodePath.join(NodeOS.tmpdir(), `beebot-read-${NodeCrypto.randomUUID()}.beebot`);
  NodeFS.writeFileSync(path, bytes);
  try {
    const lines: string[] = [];
    for await (const line of readLines(path, await openBackup(path, password), {
      lineBytes: 1 << 26,
      totalBytes: 1 << 30,
    })) {
      lines.push(line);
    }
    return lines.join("\n");
  } finally {
    NodeFS.rmSync(path, { force: true });
  }
}

function addMessages(server: Server, roomId: string, botId: string) {
  const insert = server.store.db.prepare(
    `INSERT INTO messages (id, room_id, author, body, tools, bot_id, hop, mentions, event_seq,
       created_at) VALUES (?, ?, ?, ?, '[]', ?, 0, '[]', 0, ?)`,
  );
  insert.run(crypto.randomUUID(), roomId, "human", "Plan the launch", null, "2026-11-01T10:00:00Z");
  insert.run(crypto.randomUUID(), roomId, "bot", "On it", botId, "2026-11-01T10:01:00Z");
}

describe("backup", { timeout: 30_000 }, () => {
  it("restores bots, chats, rooms, audit history and settings into another Bee Bot", async () => {
    const source = await start();
    const ada = await source.createBot("Ada");
    const max = await source.createBot("Max");
    const room = (
      await source.command({
        type: "create-room",
        name: "Launch",
        memberIds: [ada.id, max.id],
      })
    ).body as Room;
    addMessages(source, room.id, ada.id);
    addMessages(source, ada.roomId, ada.id);
    source.store.createRoutine({
      botId: ada.id,
      name: "Morning",
      prompt: "Check the inbox",
      cron: "0 9 * * *",
      timezone: "UTC",
      enabled: true,
      skipIfLaterMins: null,
    });
    source.store.addMemory({ botId: ada.id, text: "Alex likes short answers", type: "user" });
    source.store.grantTool(ada.id, "Bash");
    source.store.appendAudit({
      runId: null,
      botId: ada.id,
      status: "allowed",
      reason: null,
      tool: "Bash",
      initiator: "human",
      attended: true,
    });
    await source.command({ type: "set-limits", limits: { hop: 3 } });
    const { bytes, result } = await exportFrom(source);
    expect(result.fileName).toMatch(/^Bee Bot backup \d{4}-\d{2}-\d{2}\.beebot$/);
    const view = await fetch(`${source.base}/transfer?protocolVersion=${protocolVersion}`, {
      headers: auth,
    });
    expect(((await view.json()) as { lastBackupAt: string | null }).lastBackupAt).not.toBeNull();

    const target = await start();
    const adaHere = await target.createBot("Ada");
    const maxHere = await target.createBot("Max");
    target.store.appendAudit({ runId: null, botId: null, status: "allowed", reason: null });
    const uploadId = await target.upload(bytes);
    expect(await target.command({ type: "open-backup", uploadId, password: "wrong" })).toEqual({
      status: 409,
      body: { code: "transfer_wrong_password" },
    });
    const opened = await target.command({
      type: "open-backup",
      uploadId,
      password: "correct horse",
    });
    expect(opened.status).toBe(200);
    const preview = opened.body as BackupPreview;
    expect(preview).toMatchObject({ chats: 4, rooms: 1, madeOn: NodeOS.hostname() });
    expect(preview.bots).toEqual([
      { id: ada.id, name: "Ada", keptAs: "Ada 2" },
      { id: max.id, name: "Max", keptAs: "Max 2" },
    ]);

    const job = await target.run({ type: "restore-backup", uploadId, replace: [max.id] });
    expect(job).toMatchObject({
      status: "done",
      result: {
        kind: "restore",
        bots: [
          { name: "Ada", as: "Ada 2", replaced: false },
          { name: "Max", as: "Max", replaced: true },
        ],
        chats: 4,
        rooms: 1,
        appSettings: { theme: "dark" },
        leftOut: [],
      },
    });
    const state = target.store.state();
    const bots = state.bots.map((bot) => bot.name).sort();
    expect(bots).toEqual(["Ada", "Ada 2", "Max"]);
    expect(state.bots.some((bot) => bot.id === maxHere.id)).toBe(false);
    expect(state.bots.some((bot) => bot.id === adaHere.id)).toBe(true);
    const ada2 = state.bots.find((bot) => bot.name === "Ada 2");
    const max2 = state.bots.find((bot) => bot.name === "Max");
    expect(ada2?.personality).toBe("I am Ada.");
    expect(state.routines).toMatchObject([{ botId: ada2?.id, name: "Morning", enabled: false }]);
    expect(state.memories.map((memory) => memory.text)).toContain("Alex likes short answers");
    expect(
      target.store.db
        .prepare("SELECT tool FROM bot_tool_grants WHERE bot_id = ?")
        .all(ada2?.id ?? ""),
    ).toEqual([{ tool: "Bash" }]);
    const dm = state.messages.filter((message) => message.roomId === ada2?.roomId);
    expect(dm.map((message) => [message.body, message.createdAt, message.botId])).toEqual([
      ["Plan the launch", "2026-11-01T10:00:00Z", null],
      ["On it", "2026-11-01T10:01:00Z", ada2?.id],
    ]);
    const restored = target.store.rooms.listRooms().find((each) => each.name === "Launch");
    expect(restored?.members).toEqual([ada2?.id, max2?.id]);
    expect(state.messages.filter((message) => message.roomId === restored?.id)).toHaveLength(2);
    // History wakes nobody.
    expect(state.runs).toEqual([]);
    expect(target.store.readLimits().hop).toBe(3);
    const { brokenAuditRow, auditPage } = openAudit(target.store.db);
    expect(brokenAuditRow()).toBeNull();
    const audit = auditPage({ unattended: false, limit: 10 });
    expect(audit.map((entry) => entry.tool)).toContain("Bash");
    // The upload is gone once restored.
    expect((await target.command({ type: "restore-backup", uploadId, replace: [] })).body).toEqual({
      code: "transfer_not_found",
    });
  });

  it("refuses a cut file, a newer one and one that isn't a backup", async () => {
    const source = await start();
    await source.createBot("Ada");
    const { bytes } = await exportFrom(source);
    const target = await start();
    const cut = await target.upload(bytes.subarray(0, bytes.length - 20));
    expect(
      (await target.command({ type: "open-backup", uploadId: cut, password: "correct horse" }))
        .body,
    ).toEqual({
      code: "transfer_unreadable",
    });

    const header = Buffer.from(JSON.stringify({ format: 9, appVersion: "2.3.0" }));
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    const newer = await target.upload(
      Buffer.concat([Buffer.from("BEEBOT-BACKUP\n"), length, header]),
    );
    expect(
      (await target.command({ type: "open-backup", uploadId: newer, password: "x" })).body,
    ).toEqual({
      code: "transfer_newer_version",
      version: "2.3.0",
    });

    const zip = await target.upload(Buffer.from("PK\u0003\u0004notes"));
    expect(
      (await target.command({ type: "open-backup", uploadId: zip, password: "x" })).body,
    ).toEqual({
      code: "transfer_not_a_backup",
    });
    expect((await target.command({ type: "discard-backup", uploadId: zip })).status).toBe(200);
    expect(
      (await target.command({ type: "open-backup", uploadId: zip, password: "x" })).body,
    ).toEqual({
      code: "transfer_not_found",
    });
  });

  it("never holds a key, a saved login, a connector secret or a password manager", async () => {
    const source = await start();
    const ada = await source.createBot("Ada");
    const marker = (what: string) => `secret-${what}-${NodeCrypto.randomUUID()}`;
    const apiKey = marker("apikey");
    expect(
      (await source.command({ type: "store-api-key", engineAccountId: "codex", key: apiKey }))
        .status,
    ).toBe(200);
    const bearer = marker("bearer");
    const connector = await source.command({
      type: "add-connector",
      name: "Notes",
      url: "https://notes.example.com/mcp",
      bearer,
    });
    expect(connector.status).toBe(200);
    const login = marker("login");
    await source.store.vaultStore.write(`item:${login}`, Buffer.from(login));
    source.store.db
      .prepare(
        "INSERT INTO vault_items (id, kind, title, detail, created_at) VALUES (?, 'login', ?, ?, 'now')",
      )
      .run(login, login, login);
    const manager = marker("manager");
    source.store.db
      .prepare(
        "INSERT INTO password_managers (id, account, vaults, vault_ids, created_at) VALUES (?, ?, '[]', '[]', 'now')",
      )
      .run("bitwarden", manager);
    addMessages(source, ada.roomId, ada.id);

    const { bytes } = await exportFrom(source, "pw");
    const content = await contentOf(bytes, "pw");
    expect(content).toContain("Plan the launch");
    for (const secret of [apiKey, login, manager, bearer]) {
      expect(content).not.toContain(secret);
    }
  });
});
