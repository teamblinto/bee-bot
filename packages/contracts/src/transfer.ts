import { z } from "zod";

export const BotAppId = z.enum(["openmausbot", "hermes", "grokbot"]);
export type BotAppId = z.infer<typeof BotAppId>;
export const AiAppId = z.enum(["claude", "codex"]);
export type AiAppId = z.infer<typeof AiAppId>;

export const BotApp = z.object({
  id: BotAppId,
  found: z.boolean(),
  bots: z.array(z.object({ id: z.string(), name: z.string(), lastUsedAt: z.string().nullable() })),
});
export type BotApp = z.infer<typeof BotApp>;

// Names only: never a path, a command or a value.
const FoundInAiApp = z.object({
  name: z.string(),
  app: AiAppId,
  // Already brought in.
  present: z.boolean(),
});

// Served at `GET /transfer`, which looks on the computer each time.
export const TransferView = z.object({
  // Whether this server runs on the owner's computer, so it can look for other apps there.
  local: z.boolean(),
  botApps: z.array(BotApp),
  skills: z.array(FoundInAiApp),
  tools: z.array(FoundInAiApp),
  lastBackupAt: z.string().nullable(),
});
export type TransferView = z.infer<typeof TransferView>;

export const MoveParts = z.object({
  skills: z.boolean(),
  routines: z.boolean(),
  memories: z.boolean(),
  apps: z.boolean(),
  chats: z.boolean(),
});
export type MoveParts = z.infer<typeof MoveParts>;
export const MoveCounts = z.record(
  z.enum(["skills", "routines", "memories", "apps", "chats"]),
  z.number(),
);
export type MoveCounts = z.infer<typeof MoveCounts>;

// `inspect-app-bot` answers this.
export const AppBotPreview = z.object({
  name: z.string(),
  // Its name here, which differs when the name is taken.
  arrivesAs: z.string(),
  counts: MoveCounts,
});
export type AppBotPreview = z.infer<typeof AppBotPreview>;

// `open-backup` answers this.
export const BackupPreview = z.object({
  madeAt: z.string(),
  madeOn: z.string(),
  bots: z.array(z.object({ id: z.string(), name: z.string(), keptAs: z.string().nullable() })),
  chats: z.number(),
  rooms: z.number(),
  auditSince: z.string().nullable(),
});
export type BackupPreview = z.infer<typeof BackupPreview>;

export const TransferProblem = z.enum([
  "unreadable",
  "wrong_password",
  "newer_version",
  "not_a_backup",
  "disk_full",
  "too_large",
  "not_found",
  "busy",
  "failed",
]);
export type TransferProblem = z.infer<typeof TransferProblem>;

// Something that didn't come over, in names the owner knows.
export const LeftOut = z.object({
  kind: z.enum(["skill", "routine", "memory", "app", "chat", "bot", "tool"]),
  name: z.string(),
  reason: z.enum(["invalid", "exists", "unsupported", "too_large", "failed"]),
});
export type LeftOut = z.infer<typeof LeftOut>;

export const TransferResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("move"),
    app: BotAppId,
    botId: z.string(),
    name: z.string(),
    counts: MoveCounts,
    leftOut: z.array(LeftOut),
  }),
  z.object({
    kind: z.literal("bring-in"),
    skills: z.number(),
    tools: z.number(),
    leftOut: z.array(LeftOut),
  }),
  z.object({
    kind: z.literal("restore"),
    bots: z.array(z.object({ name: z.string(), as: z.string(), replaced: z.boolean() })),
    chats: z.number(),
    rooms: z.number(),
    // What the web app saved in its own storage, handed back to it.
    appSettings: z.record(z.string(), z.unknown()).nullable(),
    leftOut: z.array(LeftOut),
  }),
  z.object({
    kind: z.literal("backup"),
    // Download it at `GET /transfer/backup/:backupId?ticket=`.
    backupId: z.string(),
    ticket: z.string(),
    fileName: z.string(),
    size: z.number(),
  }),
]);
export type TransferResult = z.infer<typeof TransferResult>;

// One at a time. Sent on subscribe and on every change, never persisted.
export const TransferJob = z.object({
  id: z.string(),
  kind: z.enum(["move", "bring-in", "restore", "backup"]),
  status: z.enum(["running", "done", "failed"]),
  phase: z.enum(["bots", "skills", "tools", "routines", "memories", "apps", "chats", "saving"]),
  done: z.number(),
  total: z.number(),
  problem: TransferProblem.nullable(),
  result: TransferResult.nullable(),
});
export type TransferJob = z.infer<typeof TransferJob>;

const BackupPassword = z.string().min(1).max(1024);

// Each job answers `{ jobId }`, or 409 `{ code: "transfer_<problem>" }`.
export const transferCommands = [
  z.object({ type: z.literal("inspect-app-bot"), app: BotAppId, botId: z.string().max(300) }),
  z.object({
    type: z.literal("move-app-bot"),
    app: BotAppId,
    botId: z.string().max(300),
    include: MoveParts,
  }),
  // The server looks again: names from the client are never trusted.
  z.object({ type: z.literal("bring-in"), skills: z.boolean(), tools: z.boolean() }),
  // On, it is connected for the first time and given to these bots. Off, they all lose it.
  z.object({
    type: z.literal("set-connector-enabled"),
    connectorId: z.uuid(),
    enabled: z.boolean(),
    botIds: z.array(z.uuid()).max(1000),
  }),
  z.object({
    type: z.literal("create-backup"),
    password: BackupPassword,
    appSettings: z.record(z.string(), z.unknown()),
  }),
  // `uploadId` is what `POST /transfer/backup` answered.
  z.object({ type: z.literal("open-backup"), uploadId: z.uuid(), password: BackupPassword }),
  z.object({
    type: z.literal("restore-backup"),
    uploadId: z.uuid(),
    // Backup bot ids whose namesake here is replaced. The rest are kept beside it.
    replace: z.array(z.string()).max(1000),
  }),
  z.object({ type: z.literal("discard-backup"), uploadId: z.uuid() }),
] as const;
