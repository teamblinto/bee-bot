import type * as NodeHttp from "node:http";

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { pipeline } from "node:stream/promises";

import {
  AuditInitiator,
  type BackupPreview,
  type LeftOut,
  LimitOverrides,
  MemoryType,
  ResponderMode,
  type TransferResult,
} from "@beebot/contracts";
import { z } from "zod";

import { auditHash } from "./audit.ts";
import { openBackup, type OpenedBackup, readLines, writeBackup } from "./backupFile.ts";
import { freeName, type ImportDeps, importBots, takenNames } from "./importBots.ts";
import { readSkillFolder, skillFolder } from "./skills.ts";
import {
  type createJobs,
  type JobProgress,
  type TransferCommand,
  TransferError,
} from "./transfer.ts";

const maxUploadBytes = 4 * 1024 ** 3;
const lineLimits = { lineBytes: 64 * 1024 ** 2, totalBytes: 32 * 1024 ** 3 };
const maxEntries = { bot: 1000, room: 1000, message: 5_000_000, audit: 5_000_000 };
const ticketMs = 10 * 60_000;
const keepMs = 60 * 60_000;
const batch = 500;

const Id = z.string().min(1).max(100);
const Meta = z.object({
  t: z.literal("meta"),
  madeAt: z.string().max(40),
  madeOn: z.string().max(200),
  bots: z.array(z.object({ id: Id, name: z.string().max(200) })).max(maxEntries.bot),
  chats: z.number().int().min(0),
  rooms: z.number().int().min(0),
  auditSince: z.string().max(40).nullable(),
  settings: z.object({ limits: LimitOverrides, leadsActWithoutAsking: z.boolean() }),
  appSettings: z.record(z.string(), z.unknown()),
});
const RoomLine = z.object({
  t: z.literal("room"),
  id: Id,
  name: z.string().max(200),
  members: z.array(Id).max(100),
  defaultBotId: Id.nullable(),
  responderMode: ResponderMode,
  leadBotId: Id.nullable(),
  bulletin: z.string().max(100_000),
  limits: LimitOverrides,
});
const MessageLine = z.object({
  t: z.literal("message"),
  roomId: Id,
  author: z.enum(["human", "bot"]),
  botId: Id.nullable(),
  body: z.string(),
  createdAt: z.string().max(40),
});
const AuditLine = z.object({
  t: z.literal("audit"),
  runId: z.string().max(100).nullable(),
  botId: z.string().max(100).nullable(),
  initiator: AuditInitiator.nullable(),
  attended: z.boolean().nullable(),
  status: z.string().max(100),
  reason: z.string().max(10_000).nullable(),
  tool: z.string().max(500).nullable(),
  digest: z.string().max(100_000).nullable(),
  createdAt: z.string().max(40),
});
// A bot's DM messages follow it as message lines with its `roomId`.
const BotLine = z.object({
  t: z.literal("bot"),
  id: Id,
  roomId: Id,
  name: z.string().max(200),
  personality: z.string().max(100_000),
  engineAccountId: z.string().max(100),
  model: z.string().max(200),
  avatarSeed: z.number().int(),
  skills: z
    .array(
      z.object({
        name: z.string().max(200),
        files: z.array(z.object({ path: z.string().max(1000), bytes: z.base64() })).max(1000),
      }),
    )
    .max(1000),
  routines: z
    .array(
      z.object({
        name: z.string().max(200),
        prompt: z.string().max(100_000),
        cron: z.string().max(200),
        timezone: z.string().max(100),
      }),
    )
    .max(1000),
  memories: z.array(z.object({ text: z.string().max(10_000), type: MemoryType })).max(100_000),
  allowed: z.array(z.string().max(100)).max(1000),
});
const Line = z.discriminatedUnion("t", [Meta, BotLine, RoomLine, MessageLine, AuditLine]);
type Line = z.infer<typeof Line>;
type Meta = z.infer<typeof Meta>;

const backupName = (at: Date) => `Bee Bot backup ${at.toISOString().slice(0, 10)}.beebot`;

type Upload = { path: string; at: number; opened?: OpenedBackup; meta?: Meta };
type Ready = { path: string; ticket: string; fileName: string; size: number; expires: number };

export function createBackups(
  deps: ImportDeps & {
    dataDir: string;
    appVersion: string;
    jobs: ReturnType<typeof createJobs>;
  },
) {
  const { store, dataDir, appVersion, jobs } = deps;
  const { db } = store;
  const dir = NodePath.join(dataDir, "runtime", "backups");
  const uploads = new Map<string, Upload>();
  const ready = new Map<string, Ready>();

  // Nothing here outlives a restart: the ids that point at these files are only in memory.
  NodeFS.rmSync(dir, { recursive: true, force: true });
  NodeFS.mkdirSync(dir, { recursive: true });

  async function sweep() {
    const now = Date.now();
    for (const [id, file] of ready) {
      if (file.expires < now) {
        ready.delete(id);
        await NodeFS.promises.rm(file.path, { force: true });
      }
    }
    for (const [id, upload] of uploads) {
      if (upload.at + keepMs < now) {
        uploads.delete(id);
        await NodeFS.promises.rm(upload.path, { force: true });
      }
    }
    const kept = new Set([...ready.values(), ...uploads.values()].map((file) => file.path));
    for (const name of await NodeFS.promises.readdir(dir).catch(() => [])) {
      const path = NodePath.join(dir, name);
      const stat = await NodeFS.promises.stat(path).catch(() => undefined);
      if (!kept.has(path) && stat && stat.mtimeMs + keepMs < now) {
        await NodeFS.promises.rm(path, { force: true });
      }
    }
  }
  const sweeper = setInterval(() => void sweep().catch(() => {}), 60_000);
  sweeper.unref();

  const selectLastBackup = db.prepare("SELECT last_backup_at AS at FROM settings");
  const updateLastBackup = db.prepare("UPDATE settings SET last_backup_at = ?");
  const selectBots = db.prepare("SELECT id, name FROM bots ORDER BY rowid");
  const selectBotSkills = db.prepare("SELECT name FROM bot_skills WHERE bot_id = ? ORDER BY name");
  const selectRoutines = db.prepare(
    `SELECT name, prompt, cron, timezone FROM routines
     WHERE bot_id = ? AND cron IS NOT NULL AND meeting_json IS NULL ORDER BY rowid`,
  );
  const selectMemories = db.prepare(
    `SELECT text, type FROM memory_items
     WHERE bot_id = ? AND status = 'active' AND scope = 'bot' ORDER BY created`,
  );
  const selectGrants = db.prepare(
    "SELECT tool FROM bot_tool_grants WHERE bot_id = ? ORDER BY tool",
  );
  const selectNamesakes = db.prepare(
    "SELECT id FROM bots WHERE lower(name) = lower(?) ORDER BY rowid",
  );
  const insertMessage = db.prepare(
    `INSERT INTO messages (id, room_id, author, body, tools, worked_ms, bot_id, reply_to_id,
       chain_id, hop, mentions, event_seq, created_at)
     VALUES (?, ?, ?, ?, '[]', NULL, ?, NULL, NULL, 0, '[]', ?, ?)`,
  );
  const advanceScopes = db.prepare(
    `UPDATE scopes SET acked_event_seq = MAX(acked_event_seq, ?1),
       delivered_event_seq = MAX(delivered_event_seq, ?1) WHERE room_id = ?2`,
  );
  const selectGroupRooms = db.prepare("SELECT id FROM rooms WHERE kind = 'group' ORDER BY rowid");
  const selectRoomMessages = db.prepare(
    `SELECT rowid, author, bot_id AS botId, body, created_at AS createdAt FROM messages
     WHERE room_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`,
  );
  const countMessages = db.prepare("SELECT COUNT(*) AS n FROM messages");
  const selectAudit = db.prepare(
    `SELECT id, run_id AS runId, bot_id AS botId, initiator, attended, status, reason, tool,
       digest, created_at AS createdAt FROM audit_log WHERE id > ? ORDER BY id LIMIT ?`,
  );
  const selectFirstAudit = db.prepare("SELECT MIN(created_at) AS at FROM audit_log");
  const selectLastHash = db.prepare("SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1");
  const insertAudit = db.prepare(
    `INSERT INTO audit_log (run_id, bot_id, initiator, attended, status, reason, tool, digest,
       created_at, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const BotName = z.object({ id: z.string(), name: z.string() });
  const MessageRow = z.object({
    rowid: z.number(),
    author: z.enum(["human", "bot"]),
    botId: z.string().nullable(),
    body: z.string(),
    createdAt: z.string(),
  });
  const AuditRow = AuditLine.omit({ t: true, attended: true }).extend({
    id: z.number(),
    attended: z.number().nullable(),
  });

  const lastBackupAt = () =>
    z.object({ at: z.string().nullable() }).parse(selectLastBackup.get()).at;
  const botNames = () => z.array(BotName).parse(selectBots.all());

  function* messageLines(roomId: string): Generator<string> {
    for (let after = 0; ;) {
      const rows = z.array(MessageRow).parse(selectRoomMessages.all(roomId, after, batch));
      for (const { rowid, ...message } of rows) {
        yield `${JSON.stringify({ t: "message", roomId, ...message } satisfies Line)}\n`;
        after = rowid;
      }
      if (rows.length < batch) {
        return;
      }
    }
  }

  async function* exportLines(appSettings: Record<string, unknown>, progress: JobProgress) {
    const line = (value: Line) => `${JSON.stringify(value)}\n`;
    const bots = botNames();
    const groups = z.array(z.object({ id: z.string() })).parse(selectGroupRooms.all());
    const auditSince = z.object({ at: z.string().nullable() }).parse(selectFirstAudit.get()).at;
    const total = bots.length + groups.length + 1;
    yield line({
      t: "meta",
      madeAt: new Date().toISOString(),
      madeOn: NodeOS.hostname(),
      bots,
      chats: z.object({ n: z.number() }).parse(countMessages.get()).n,
      rooms: groups.length,
      auditSince,
      settings: {
        limits: store.readLimits(),
        leadsActWithoutAsking: store.leadsActWithoutAsking(),
      },
      appSettings,
    });
    let done = 0;
    for (const bot of bots) {
      const found = botLine(bot.id);
      if (found) {
        yield line(found);
        yield* messageLines(found.roomId);
      }
      progress("saving", (done += 1), total);
    }
    for (const { id } of groups) {
      const room = store.rooms.getRoom(id);
      if (!room) {
        continue;
      }
      const { name, members, defaultBotId, responderMode, leadBotId, bulletin, limits } = room;
      yield line({
        t: "room",
        id,
        name: name ?? "",
        members,
        defaultBotId,
        responderMode,
        leadBotId,
        bulletin,
        limits,
      });
      yield* messageLines(id);
      progress("saving", (done += 1), total);
    }
    for (let after = 0; ;) {
      const rows = z.array(AuditRow).parse(selectAudit.all(after, batch));
      for (const { id, attended, ...entry } of rows) {
        yield line({ t: "audit", ...entry, attended: attended === null ? null : attended === 1 });
        after = id;
      }
      if (rows.length < batch) {
        break;
      }
    }
    progress("saving", total, total);
  }

  function createBackup(password: string, appSettings: Record<string, unknown>) {
    return jobs.start("backup", async (progress): Promise<TransferResult> => {
      progress("saving", 0, 1);
      const id = NodeCrypto.randomUUID();
      const path = NodePath.join(dir, `export-${id}.beebot`);
      try {
        await writeBackup(path, password, appVersion, exportLines(appSettings, progress));
      } catch (error) {
        await NodeFS.promises.rm(path, { force: true });
        if ((error as NodeJS.ErrnoException).code === "ENOSPC") {
          throw new TransferError("disk_full");
        }
        throw error;
      }
      const madeAt = new Date();
      const fileName = backupName(madeAt);
      const { size } = await NodeFS.promises.stat(path);
      const ticket = NodeCrypto.randomBytes(32).toString("base64url");
      ready.set(id, { path, ticket, fileName, size, expires: Date.now() + ticketMs });
      updateLastBackup.run(madeAt.toISOString());
      return { kind: "backup", backupId: id, ticket, fileName, size };
    });
  }

  // `GET /transfer/backup/:id?ticket=`. The ticket is the only credential, and it works once.
  async function sendBackup(id: string, ticket: string | null, response: NodeHttp.ServerResponse) {
    const file = ready.get(id);
    const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();
    if (
      !file ||
      file.expires < Date.now() ||
      !NodeCrypto.timingSafeEqual(digest(file.ticket), digest(ticket ?? ""))
    ) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ code: "not_found" }));
      return;
    }
    ready.delete(id);
    try {
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": file.size,
        "Content-Disposition": `attachment; filename="${file.fileName}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
      await pipeline(NodeFS.createReadStream(file.path), response);
    } finally {
      await NodeFS.promises.rm(file.path, { force: true });
    }
  }

  // `POST /transfer/backup`: the raw file, into a temp file. Answers `{ uploadId }`.
  async function receiveBackup(request: NodeHttp.IncomingMessage) {
    if (Number(request.headers["content-length"] ?? 0) > maxUploadBytes) {
      request.resume();
      return { status: 413, body: { code: "transfer_too_large" } };
    }
    const id = NodeCrypto.randomUUID();
    const path = NodePath.join(dir, `upload-${id}.beebot`);
    let size = 0;
    try {
      await pipeline(
        request,
        async function* (source: AsyncIterable<Buffer>) {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > maxUploadBytes) {
              throw new TransferError("too_large");
            }
            yield chunk;
          }
        },
        NodeFS.createWriteStream(path, { flags: "wx" }),
      );
    } catch (error) {
      await NodeFS.promises.rm(path, { force: true });
      if (error instanceof TransferError) {
        return { status: 413, body: { code: "transfer_too_large" } };
      }
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") {
        return { status: 409, body: { code: "transfer_disk_full" } };
      }
      throw error;
    }
    uploads.set(id, { path, at: Date.now() });
    return { status: 200, body: { uploadId: id } };
  }

  // Reads every line once, so a cut or tampered file is refused before anything is restored.
  async function verify(path: string, opened: OpenedBackup) {
    const counts = { bot: 0, room: 0, message: 0, audit: 0 };
    let meta: Meta | undefined;
    for await (const line of parsedLines(path, opened)) {
      // The meta line comes first, once.
      if ((line.t === "meta") !== (meta === undefined)) {
        throw new TransferError("unreadable");
      }
      if (line.t === "meta") {
        meta = line;
      } else if ((counts[line.t] += 1) > maxEntries[line.t]) {
        throw new TransferError("too_large");
      }
    }
    if (!meta) {
      throw new TransferError("unreadable");
    }
    return meta;
  }

  async function* parsedLines(path: string, opened: OpenedBackup) {
    for await (const text of readLines(path, opened, lineLimits)) {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new TransferError("unreadable");
      }
      const line = Line.safeParse(raw);
      if (!line.success) {
        throw new TransferError("unreadable");
      }
      yield line.data;
    }
  }

  async function openUpload(uploadId: string, password: string) {
    const upload = uploads.get(uploadId);
    if (!upload) {
      return refusal("not_found");
    }
    try {
      const opened = await openBackup(upload.path, password);
      const meta = await verify(upload.path, opened);
      upload.opened = opened;
      upload.meta = meta;
    } catch (error) {
      if (error instanceof TransferError) {
        const version = (error as { version?: unknown }).version;
        return { status: 409, body: { code: `transfer_${error.problem}`, version } };
      }
      throw error;
    }
    const { meta } = upload;
    const taken = takenNames(store);
    const preview: BackupPreview = {
      madeAt: meta.madeAt,
      madeOn: meta.madeOn,
      bots: meta.bots.map(({ id, name }) => ({
        id,
        name,
        keptAs: taken.has(name.toLowerCase()) ? freeName(name, taken) : null,
      })),
      chats: meta.chats,
      rooms: meta.rooms,
      auditSince: meta.auditSince,
    };
    return { status: 200, body: preview };
  }

  function restoreBackup(uploadId: string, replace: readonly string[]) {
    const upload = uploads.get(uploadId);
    const { opened, meta } = upload ?? {};
    if (!upload || !opened || !meta) {
      return refusal("not_found");
    }
    return jobs.start("restore", async (progress) => {
      const result = await restore(upload.path, opened, meta, new Set(replace), progress);
      uploads.delete(uploadId);
      await NodeFS.promises.rm(upload.path, { force: true });
      return result;
    });
  }

  async function restore(
    path: string,
    opened: OpenedBackup,
    meta: Meta,
    replace: ReadonlySet<string>,
    progress: JobProgress,
  ): Promise<TransferResult> {
    const leftOut: LeftOut[] = [];
    const restored: Array<{ name: string; as: string; replaced: boolean }> = [];
    // Backup bot id -> the id it has here.
    const botIds = new Map<string, string>();
    const roomIds = new Map<string, string>();
    let chats = 0;
    let rooms = 0;
    let botsDone = 0;
    let pending: Array<z.infer<typeof MessageLine>> = [];
    let audit: Array<z.infer<typeof AuditLine>> = [];
    const total = meta.bots.length;

    const flushMessages = () => {
      const byRoom = Map.groupBy(pending, (message) => message.roomId);
      pending = [];
      for (const [roomId, messages] of byRoom) {
        const here = roomIds.get(roomId);
        if (here) {
          chats += addHistory(here, messages, botIds);
        }
      }
    };
    const flushAudit = () => {
      appendAuditHistory(audit, botIds);
      audit = [];
    };

    progress("bots", 0, total);
    for await (const line of parsedLines(path, opened)) {
      if (line.t === "bot") {
        flushMessages();
        const here = new Set(botIds.values());
        const namesake = replace.has(line.id)
          ? z
              .array(z.object({ id: z.string() }))
              .parse(selectNamesakes.all(line.name))
              .find(({ id }) => !here.has(id))?.id
          : undefined;
        const { id, roomId, allowed, skills, t: _t, ...rest } = line;
        const made = await importBots(
          deps,
          [
            {
              ...rest,
              sourceKey: null,
              skills: skills.map((skill) => ({
                name: skill.name,
                files: skill.files.map((file) => ({
                  path: file.path,
                  bytes: Buffer.from(file.bytes, "base64"),
                })),
              })),
              apps: [],
              chats: [],
              allowed: { tools: allowed },
            },
          ],
          {
            replace: new Map(namesake ? [[0, namesake]] : []),
            // DM messages follow as message lines, whole: Move's cap on history doesn't apply.
            parts: { skills: true, routines: true, memories: true, apps: false, chats: false },
            progress: () => {},
          },
        );
        leftOut.push(...made.leftOut);
        const bot = made.bots[0];
        const dm = bot && store.getBot(bot.botId)?.roomId;
        if (bot && dm) {
          botIds.set(id, bot.botId);
          roomIds.set(roomId, dm);
          restored.push({ name: bot.name, as: bot.as, replaced: bot.replaced });
        }
        progress("bots", (botsDone += 1), total);
      } else if (line.t === "room") {
        flushMessages();
        progress("chats", rooms, meta.rooms);
        const memberIds = line.members.flatMap((id) => botIds.get(id) ?? []);
        const room = store.rooms.createGroupRoom({ name: line.name, memberIds });
        if (!room) {
          leftOut.push({ kind: "chat", name: line.name, reason: "failed" });
          continue;
        }
        const mapped = (id: string | null) => (id === null ? null : (botIds.get(id) ?? null));
        const settings = {
          defaultBotId: mapped(line.defaultBotId),
          leadBotId: mapped(line.leadBotId),
          bulletin: line.bulletin,
          limits: line.limits,
        };
        // A mode that needs a missing bot falls back to mentions, which needs none.
        const updated = store.rooms.updateGroupRoom(room.id, {
          ...settings,
          responderMode: line.responderMode,
        });
        if (typeof updated === "string") {
          store.rooms.updateGroupRoom(room.id, { ...settings, responderMode: "mentions" });
        }
        roomIds.set(line.id, room.id);
        rooms += 1;
      } else if (line.t === "message") {
        pending.push(line);
        if (pending.length >= batch) {
          flushMessages();
        }
      } else if (line.t === "audit") {
        audit.push(line);
        if (audit.length >= batch) {
          flushAudit();
        }
      }
    }
    flushMessages();
    flushAudit();
    store.setLimits(meta.settings.limits);
    store.setLeadsActWithoutAsking(meta.settings.leadsActWithoutAsking);
    return {
      kind: "restore",
      bots: restored,
      chats,
      rooms,
      appSettings: meta.appSettings,
      leftOut,
    };
  }

  // Appended after the rows here, each chained to the one before, so the chain still verifies.
  // Rows keep their own time and run; a bot id becomes the restored bot's.
  function appendAuditHistory(
    entries: ReadonlyArray<z.infer<typeof AuditLine>>,
    botIds: ReadonlyMap<string, string>,
  ) {
    store.tx.transaction(() => {
      let prevHash =
        z.object({ hash: z.string() }).optional().parse(selectLastHash.get())?.hash ?? "";
      for (const { t: _t, attended: seen, ...entry } of entries) {
        const row = {
          ...entry,
          botId: entry.botId === null ? null : (botIds.get(entry.botId) ?? entry.botId),
          attended: seen === null ? null : Number(seen),
        };
        const hash = auditHash(prevHash, row);
        insertAudit.run(
          row.runId,
          row.botId,
          row.initiator,
          row.attended,
          row.status,
          row.reason,
          row.tool,
          row.digest,
          row.createdAt,
          prevHash,
          hash,
        );
        prevHash = hash;
      }
    });
  }

  function botLine(id: string): z.infer<typeof BotLine> | undefined {
    const bot = store.getBot(id);
    if (!bot) {
      return undefined;
    }
    const skills = z
      .array(z.object({ name: z.string() }))
      .parse(selectBotSkills.all(id))
      .flatMap(({ name }) => {
        const walked = readSkillFolder(skillFolder(dataDir, name));
        if (!("files" in walked)) {
          return [];
        }
        const files = walked.files.map(({ path, bytes }) => ({
          path,
          bytes: Buffer.from(bytes).toString("base64"),
        }));
        return [{ name, files }];
      });
    return {
      t: "bot",
      id,
      roomId: bot.roomId,
      name: bot.name,
      personality: bot.personality,
      engineAccountId: bot.engineAccountId,
      model: bot.model,
      avatarSeed: bot.avatarSeed,
      skills,
      routines: BotLine.shape.routines.parse(selectRoutines.all(id)),
      memories: BotLine.shape.memories.parse(selectMemories.all(id)),
      allowed: z
        .array(z.object({ tool: z.string() }))
        .parse(selectGrants.all(id))
        .map(({ tool }) => tool),
    };
  }

  // Old messages, oldest first, that wake nobody: every member's cursors move past them.
  function addHistory(
    roomId: string,
    messages: ReadonlyArray<z.infer<typeof MessageLine>>,
    botIds: ReadonlyMap<string, string>,
  ) {
    return store.tx.transaction(() => {
      let last = 0;
      for (const { author, body, createdAt, botId } of messages) {
        const message = {
          id: NodeCrypto.randomUUID(),
          roomId,
          author,
          body,
          tools: [],
          workedMs: null,
          botId: botId === null ? null : (botIds.get(botId) ?? null),
          replyToId: null,
          chainId: null,
          hop: 0,
          attachments: [],
          createdAt,
        };
        last = store.tx.emit({ type: "message.created", message });
        insertMessage.run(message.id, roomId, author, body, message.botId, last, createdAt);
      }
      advanceScopes.run(last, roomId);
      return messages.length;
    });
  }

  return {
    lastBackupAt,
    receiveBackup,
    sendBackup,
    run(command: TransferCommand): Promise<{ status: number; body: object }> | undefined {
      switch (command.type) {
        case "create-backup":
          return Promise.resolve(createBackup(command.password, command.appSettings));
        case "open-backup":
          return openUpload(command.uploadId, command.password);
        case "restore-backup":
          return Promise.resolve(restoreBackup(command.uploadId, command.replace));
        case "discard-backup": {
          const upload = uploads.get(command.uploadId);
          uploads.delete(command.uploadId);
          return (
            upload ? NodeFS.promises.rm(upload.path, { force: true }) : Promise.resolve()
          ).then(() => ({ status: 200, body: { ok: true } }));
        }
        default:
          return undefined;
      }
    },
    close() {
      clearInterval(sweeper);
    },
  };
}

const refusal = (problem: string) => ({ status: 409, body: { code: `transfer_${problem}` } });
