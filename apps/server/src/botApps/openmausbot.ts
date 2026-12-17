import * as NodePath from "node:path";

import type { LeftOut } from "@beebot/contracts";
import { z } from "zod";

import { maxHistory, type BundleApp } from "../importBots.ts";
import { exists, listDir, readJson, readText } from "../importFiles.ts";
import {
  type AppContext,
  type BotAppReader,
  dailyAt,
  dayField,
  emptyBundle,
  everyMinutes,
  iso,
  latest,
  readDatabase,
  readSkillsIn,
  routineLeftOut,
  splitNotes,
} from "./common.ts";

// OpenMausBot keeps everything under one data folder: `bots.json`, `routines.json`, `config.json`
// (MCP servers), `messages.db` (chats) and `workspaces/<botId>/` (memory files and skills). Its
// credential files (`logins*`, `*-key`, `mcp-oauth*`, `providers/`, `hook-tokens/`) are never
// opened.

const maxJson = 16 * 1024 * 1024;
const maxNotes = 1024 * 1024;

const dataDir = (context: AppContext) =>
  context.env.OMB_DATA_DIR || NodePath.join(context.home, ".openmausbot");

const Time = z.union([z.number(), z.string()]).nullish();
const BotEntry = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string(),
    soul: z.string().nullish(),
    threadId: z.string().nullish(),
    createdAt: Time,
    home: z.unknown().optional(),
    mcpServers: z.array(z.string()).nullish(),
    modelSelection: z.object({ model: z.string().nullish() }).loose().nullish(),
    tasks: z
      .array(z.object({ threadId: z.string(), createdAt: Time, updatedAt: Time }).loose())
      .nullish(),
  })
  .loose();
type BotEntry = z.infer<typeof BotEntry>;

async function readBots(context: AppContext) {
  const raw = await readJson(NodePath.join(dataDir(context), "bots.json"), maxJson);
  return (
    (Array.isArray(raw) ? raw : [])
      .flatMap((entry) => BotEntry.safeParse(entry).data ?? [])
      // A stand-in for a bot that lives in another place is not a bot of this app.
      .filter((bot) => bot.home === undefined)
  );
}

function threadIds(context: AppContext, bot: BotEntry) {
  const ids = new Set([
    ...(bot.threadId ? [bot.threadId] : []),
    ...(bot.tasks ?? []).map(({ threadId }) => threadId),
  ]);
  const rows = readDatabase(NodePath.join(dataDir(context), "registry.db"), (db) =>
    db
      .prepare("SELECT thread_id AS id FROM threads WHERE owner_kind = 'bot' AND owner_id = ?")
      .all(bot.id),
  );
  for (const row of rows ?? []) {
    const id = z.object({ id: z.string() }).safeParse(row).data?.id;
    if (id) {
      ids.add(id);
    }
  }
  return [...ids];
}

const Message = z.object({
  thread: z.string(),
  at: z.number(),
  role: z.enum(["user", "bot"]),
  text: z.string(),
  json: z.string().nullable(),
});

const fromThreads = `FROM messages WHERE kind = 'text' AND role IN ('user', 'bot')
  AND thread_id IN (SELECT value FROM json_each(?))`;

function lastUsed(context: AppContext, bot: BotEntry) {
  const threads = threadIds(context, bot);
  const newest = readDatabase(
    NodePath.join(dataDir(context), "messages.db"),
    (db) =>
      z
        .object({ at: z.number().nullable() })
        .parse(db.prepare(`SELECT MAX(at) AS at ${fromThreads}`).get(JSON.stringify(threads))).at,
  );
  return latest([
    iso(newest),
    iso(bot.createdAt),
    ...(bot.tasks ?? []).map(({ updatedAt }) => iso(updatedAt)),
  ]);
}

const Schedule = z.discriminatedUnion("type", [
  z.object({ type: z.literal("cron"), expression: z.string(), timeZone: z.string() }).loose(),
  z
    .object({
      type: z.literal("interval"),
      everyMinutes: z.number(),
      weekdays: z.array(z.number()).nullish(),
      window: z.object({ start: z.string(), end: z.string() }).nullish(),
    })
    .loose(),
  z
    .object({ type: z.literal("daily"), time: z.string(), weekdays: z.array(z.number()).nullish() })
    .loose(),
  z.object({ type: z.literal("weekly"), time: z.string(), weekdays: z.array(z.unknown()) }).loose(),
]);
const Routine = z
  .object({ name: z.string(), prompt: z.string(), botId: z.string(), schedule: z.unknown() })
  .loose();

function cronOf(raw: unknown, timezone: string) {
  const schedule = Schedule.safeParse(raw).data;
  if (!schedule) {
    return null;
  }
  if (schedule.type === "cron") {
    return { cron: schedule.expression, timezone: schedule.timeZone || timezone };
  }
  const days = dayField(
    z.array(z.union([z.number(), z.string()])).safeParse(schedule.weekdays).data,
  );
  if (days === null) {
    return null;
  }
  if (schedule.type === "interval") {
    const start = schedule.window && /^(\d{1,2})/.exec(schedule.window.start)?.[1];
    const end = schedule.window && /^(\d{1,2})/.exec(schedule.window.end)?.[1];
    const hours =
      start && end ? `${Number(start)}-${Math.max(Number(start), Number(end) - 1)}` : "*";
    const cron = everyMinutes(schedule.everyMinutes, days, hours);
    return cron ? { cron, timezone } : null;
  }
  const cron = dailyAt(schedule.time, days);
  return cron ? { cron, timezone } : null;
}

const Server = z
  .object({
    bot: z.string().nullish(),
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .loose();

// A value kept in OpenMausBot's own vault is a pointer this side can't open: it is left out.
const plain = (values: Record<string, string> | undefined) =>
  Object.fromEntries(
    Object.entries(values ?? {}).filter(([, value]) => !value.startsWith("vault:")),
  );

async function readApps(context: AppContext, bot: BotEntry) {
  const config = z
    .object({ mcpServers: z.record(z.string(), z.unknown()).optional() })
    .loose()
    .safeParse(await readJson(NodePath.join(dataDir(context), "config.json"), maxJson)).data;
  const apps: BundleApp[] = [];
  const leftOut: LeftOut[] = [];
  for (const [name, raw] of Object.entries(config?.mcpServers ?? {})) {
    const server = Server.safeParse(raw).data;
    if (!server || (server.bot && server.bot !== bot.id)) {
      continue;
    }
    if (bot.mcpServers && !bot.mcpServers.includes(name)) {
      continue;
    }
    if (server.command) {
      apps.push({ name, command: server.command, args: server.args ?? [], env: plain(server.env) });
    } else if (server.url) {
      apps.push({ name, url: server.url, headers: plain(server.headers) });
    } else {
      leftOut.push({ kind: "app", name, reason: "unsupported" });
    }
  }
  return { apps, leftOut };
}

async function readMemories(folder: string) {
  const texts = [await readText(NodePath.join(folder, "MEMORY.md"), maxNotes)];
  const topics = (await listDir(NodePath.join(folder, "memory"))).filter(
    (entry) => entry.isFile() && entry.name.endsWith(".md"),
  );
  for (const topic of topics) {
    texts.push(await readText(NodePath.join(folder, "memory", topic.name), maxNotes));
  }
  return texts.flatMap((text, index) =>
    splitNotes(text ?? "").map((item) => ({
      text: item,
      type: index === 0 ? ("project" as const) : ("reference" as const),
    })),
  );
}

function readChats(context: AppContext, bot: BotEntry, leftOut: LeftOut[]) {
  const threads = JSON.stringify(threadIds(context, bot));
  const rows = readDatabase(NodePath.join(dataDir(context), "messages.db"), (db) => {
    const total = z
      .object({ n: z.number() })
      .parse(db.prepare(`SELECT COUNT(*) AS n ${fromThreads}`).get(threads)).n;
    if (total > maxHistory) {
      leftOut.push({
        kind: "chat",
        name: `${total - maxHistory} older messages`,
        reason: "too_large",
      });
    }
    return db
      .prepare(
        `SELECT thread_id AS thread, at, role, text, json ${fromThreads} ORDER BY at DESC LIMIT ?`,
      )
      .all(threads, maxHistory)
      .flatMap((row) => Message.safeParse(row).data ?? []);
  });
  const chats = new Map<string, { author: "human" | "bot"; body: string; createdAt: string }[]>();
  for (const row of (rows ?? []).reverse()) {
    // A question another bot asked is not the owner's.
    const createdAt = iso(row.at);
    if (!createdAt || (row.role === "user" && row.json?.includes('"peerAsk"'))) {
      continue;
    }
    const chat = chats.get(row.thread) ?? [];
    chat.push({ author: row.role === "user" ? "human" : "bot", body: row.text, createdAt });
    chats.set(row.thread, chat);
  }
  return [...chats.values()].map((messages) => ({ messages }));
}

export const openMausBot: BotAppReader = {
  async find(context) {
    if (!(await exists(NodePath.join(dataDir(context), "bots.json")))) {
      return { found: false, bots: [] };
    }
    const bots = (await readBots(context)).map((bot) => ({
      id: bot.id,
      name: bot.name.trim().slice(0, 80) || "Bot",
      lastUsedAt: lastUsed(context, bot),
    }));
    return { found: true, bots };
  },

  async read(context, botId) {
    const bot = (await readBots(context)).find(({ id }) => id === botId);
    if (!bot) {
      return undefined;
    }
    const leftOut: LeftOut[] = [];
    const bundle = emptyBundle(`openmausbot:${bot.id}`, bot.name.trim().slice(0, 80) || "Bot");
    bundle.personality = bot.soul ?? "";
    if (bot.modelSelection?.model) {
      bundle.model = bot.modelSelection.model;
    }
    const workspace = NodePath.join(dataDir(context), "workspaces", bot.id);
    const skills = await readSkillsIn(NodePath.join(workspace, "skills"), dataDir(context), 1);
    bundle.skills = skills.skills;
    leftOut.push(...skills.leftOut);
    const routines = z
      .object({ routines: z.array(z.unknown()) })
      .loose()
      .safeParse(await readJson(NodePath.join(dataDir(context), "routines.json"), maxJson))
      .data?.routines;
    for (const routine of (routines ?? []).flatMap((raw) => Routine.safeParse(raw).data ?? [])) {
      if (routine.botId !== bot.id) {
        continue;
      }
      const schedule = cronOf(routine.schedule, context.timezone);
      if (schedule) {
        bundle.routines.push({ name: routine.name, prompt: routine.prompt, ...schedule });
      } else {
        leftOut.push(routineLeftOut(routine.name));
      }
    }
    bundle.memories = await readMemories(workspace);
    const apps = await readApps(context, bot);
    bundle.apps = apps.apps;
    leftOut.push(...apps.leftOut);
    bundle.chats = readChats(context, bot, leftOut);
    return { bundle, leftOut };
  },
};
