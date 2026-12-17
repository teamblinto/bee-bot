import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import type { LeftOut } from "@beebot/contracts";
import { z } from "zod";

import { maxHistory, type BundleApp } from "../importBots.ts";
import { exists, listDir, readJson, readText } from "../importFiles.ts";
import {
  type AppContext,
  type BotAppReader,
  emptyBundle,
  everyMinutes,
  iso,
  latest,
  parseYamlSubset,
  readDatabase,
  readSkillsIn,
  routineLeftOut,
} from "./common.ts";

// Hermes Agent: a home folder (`HERMES_HOME`, else `~/.hermes`) is one agent, and each
// `profiles/<name>/` is another with the same layout: `SOUL.md`, `config.yaml` (model, timezone,
// `mcp_servers`), `skills/[<category>/]<skill>/`, `memories/{MEMORY,USER}.md` (entries split by a
// `§` line), `cron/jobs.json`, and `state.db` (sessions and messages). `.env`, `auth.json` and
// token stores are never opened.

const maxText = 1024 * 1024;
const rootId = "default";

async function homeOf(context: AppContext) {
  const candidates = [
    context.env.HERMES_HOME,
    NodePath.join(context.home, ".hermes"),
    context.platform === "win32"
      ? NodePath.join(
          context.env.LOCALAPPDATA || NodePath.join(context.home, "AppData", "Local"),
          "hermes",
        )
      : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate && (await exists(candidate))) {
      return candidate;
    }
  }
  return undefined;
}

const markers = ["SOUL.md", "config.yaml", "state.db", "memories", "cron", "skills"];

async function agents(home: string) {
  const found: { id: string; name: string; folder: string }[] = [];
  const holdsAgent = async (folder: string) =>
    (await listDir(folder)).some(({ name }) => markers.includes(name));
  if (await holdsAgent(home)) {
    found.push({ id: rootId, name: "Hermes", folder: home });
  }
  for (const entry of await listDir(NodePath.join(home, "profiles"))) {
    const folder = NodePath.join(home, "profiles", entry.name);
    if (entry.isDirectory() && !entry.name.startsWith(".") && (await holdsAgent(folder))) {
      found.push({ id: `profile:${entry.name}`, name: entry.name.slice(0, 80), folder });
    }
  }
  return found;
}

const Config = z
  .object({
    model: z.union([z.string(), z.object({ default: z.string().nullish() }).loose()]).nullish(),
    timezone: z.string().nullish(),
    mcp_servers: z.record(z.string(), z.unknown()).nullish(),
  })
  .loose();

async function readConfig(folder: string) {
  const text = await readText(NodePath.join(folder, "config.yaml"), maxText);
  return Config.safeParse(text === undefined ? {} : parseYamlSubset(text)).data ?? {};
}

const Server = z
  .object({
    command: z.string().optional(),
    args: z.array(z.unknown()).nullish(),
    env: z.record(z.string(), z.unknown()).nullish(),
    url: z.string().optional(),
    headers: z.record(z.string(), z.unknown()).nullish(),
  })
  .loose();

const strings = (values: Record<string, unknown> | null | undefined) =>
  Object.fromEntries(
    Object.entries(values ?? {}).flatMap(([key, value]) =>
      value === null || typeof value === "object" ? [] : [[key, String(value)]],
    ),
  );

function readApps(servers: Record<string, unknown>, leftOut: LeftOut[]) {
  const apps: BundleApp[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    const server = Server.safeParse(raw).data;
    if (server?.command) {
      const args = (server.args ?? []).map(String);
      apps.push({ name, command: server.command, args, env: strings(server.env) });
    } else if (server?.url) {
      apps.push({ name, url: server.url, headers: strings(server.headers) });
    } else {
      leftOut.push({ kind: "app", name, reason: "unsupported" });
    }
  }
  return apps;
}

const Job = z
  .object({
    name: z.string().nullish(),
    prompt: z.string(),
    schedule: z
      .object({
        kind: z.string(),
        expr: z.string().nullish(),
        minutes: z.number().nullish(),
        display: z.string().nullish(),
      })
      .loose(),
  })
  .loose();

const Row = z.object({
  session: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  timestamp: z.number(),
});

const textMessages = `FROM messages WHERE role IN ('user', 'assistant')
  AND content IS NOT NULL AND content <> ''`;

function readChats(folder: string, leftOut: LeftOut[]) {
  const rows = readDatabase(NodePath.join(folder, "state.db"), (db) => {
    const total = z
      .object({ n: z.number() })
      .parse(db.prepare(`SELECT COUNT(*) AS n ${textMessages}`).get()).n;
    if (total > maxHistory) {
      leftOut.push({
        kind: "chat",
        name: `${total - maxHistory} older messages`,
        reason: "too_large",
      });
    }
    return db
      .prepare(
        `SELECT session_id AS session, role, content, timestamp ${textMessages}
         ORDER BY timestamp DESC LIMIT ?`,
      )
      .all(maxHistory)
      .flatMap((row) => Row.safeParse(row).data ?? []);
  });
  const chats = new Map<string, { author: "human" | "bot"; body: string; createdAt: string }[]>();
  for (const row of (rows ?? []).reverse()) {
    // Seconds since 1970, as a float.
    const createdAt = iso(row.timestamp * 1000);
    if (createdAt) {
      const chat = chats.get(row.session) ?? [];
      chat.push({ author: row.role === "user" ? "human" : "bot", body: row.content, createdAt });
      chats.set(row.session, chat);
    }
  }
  return [...chats.values()].map((messages) => ({ messages }));
}

async function lastUsed(folder: string) {
  const newest = readDatabase(
    NodePath.join(folder, "state.db"),
    (db) =>
      z
        .object({ at: z.number().nullable() })
        .parse(db.prepare("SELECT MAX(timestamp) AS at FROM messages").get()).at,
  );
  const touched = await Promise.all(
    ["SOUL.md", "config.yaml"].map((name) =>
      NodeFS.stat(NodePath.join(folder, name)).then(
        (stats) => iso(stats.mtimeMs),
        () => null,
      ),
    ),
  );
  return latest([newest === null || newest === undefined ? null : iso(newest * 1000), ...touched]);
}

export const hermes: BotAppReader = {
  async find(context) {
    const home = await homeOf(context);
    if (!home) {
      return { found: false, bots: [] };
    }
    const found = await agents(home);
    const bots = await Promise.all(
      found.map(async ({ id, name, folder }) => ({ id, name, lastUsedAt: await lastUsed(folder) })),
    );
    return { found: true, bots };
  },

  async read(context, botId) {
    const home = await homeOf(context);
    const agent = home && (await agents(home)).find(({ id }) => id === botId);
    if (!home || !agent) {
      return undefined;
    }
    const { folder } = agent;
    const leftOut: LeftOut[] = [];
    const bundle = emptyBundle(`hermes:${agent.id}`, agent.name);
    bundle.personality = (await readText(NodePath.join(folder, "SOUL.md"), maxText)) ?? "";
    const config = await readConfig(folder);
    const model = typeof config.model === "string" ? config.model : config.model?.default;
    if (model) {
      bundle.model = model;
    }
    // Skills Hermes ships itself are listed in `.bundled_manifest` as `name` or `name:hash`.
    const bundled = new Set(
      ((await readText(NodePath.join(folder, "skills", ".bundled_manifest"), maxText)) ?? "")
        .split(/\r?\n/)
        .map((line) => line.split(":")[0]?.trim() ?? "")
        .filter(Boolean),
    );
    const skills = await readSkillsIn(NodePath.join(folder, "skills"), folder, 2, bundled);
    bundle.skills = skills.skills;
    leftOut.push(...skills.leftOut);
    const timezone = config.timezone || context.timezone;
    const jobs = z
      .object({ jobs: z.array(z.unknown()) })
      .loose()
      .safeParse(await readJson(NodePath.join(folder, "cron", "jobs.json"), maxText)).data?.jobs;
    for (const job of (jobs ?? []).flatMap((raw) => Job.safeParse(raw).data ?? [])) {
      const name = job.name || job.schedule.display || "Routine";
      const cron =
        job.schedule.kind === "cron"
          ? job.schedule.expr
          : job.schedule.kind === "interval" && job.schedule.minutes
            ? everyMinutes(job.schedule.minutes)
            : null;
      if (cron) {
        bundle.routines.push({ name, prompt: job.prompt, cron, timezone });
      } else {
        leftOut.push(routineLeftOut(name));
      }
    }
    for (const [file, type] of [
      ["MEMORY.md", "project"],
      ["USER.md", "user"],
    ] as const) {
      const text = (await readText(NodePath.join(folder, "memories", file), maxText)) ?? "";
      for (const entry of text.split(/\r?\n§\r?\n/)) {
        if (entry.trim()) {
          bundle.memories.push({ text: entry.trim(), type });
        }
      }
    }
    bundle.apps = readApps(config.mcp_servers ?? {}, leftOut);
    bundle.chats = readChats(folder, leftOut);
    return { bundle, leftOut };
  },
};
