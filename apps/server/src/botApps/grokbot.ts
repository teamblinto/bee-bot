import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import type { LeftOut } from "@beebot/contracts";
import { z } from "zod";

import type { BotBundle } from "../importBots.ts";
import { listDir, readText } from "../importFiles.ts";
import { type AppContext, type BotAppReader, emptyBundle, iso, routineLeftOut } from "./common.ts";

// Grok Bot keeps bots in its cloud, so the bot writes its own setup as a `grok-bot-export` JSON
// document the owner saves in Downloads. Untrusted text: a document with a key that looks like it
// holds a credential is refused whole; app headers and env are never read.

const maxFile = 4 * 1024 * 1024;
const maxTotal = 16 * 1024 * 1024;
const maxFiles = 20;

const credentialKey =
  /(^|[_-])(api[_-]?keys?|secrets?|tokens?|passwords?|passwd|cookies?|sessions?|auth|authorization|credentials?|private[_-]?key|access[_-]?key|bearer)($|[_-])/i;

// Anywhere but inside an app's headers or env, whose values are never read.
function holdsCredential(value: unknown, inApp = false): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => holdsCredential(item, inApp));
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return Object.entries(value).some(([key, entry]) => {
    if (inApp && (key === "headers" || key === "env")) {
      return false;
    }
    return credentialKey.test(key) || holdsCredential(entry, inApp || key === "apps");
  });
}

const text = z
  .string()
  .max(256 * 1024)
  .nullish();
const GrokBot = z
  .object({
    name: z.string().min(1).max(200),
    instructions: text,
    memories: z.array(z.string()).nullish(),
    user_facts: z.array(z.string()).nullish(),
    handover: text,
    skills: z
      .array(z.object({ name: z.string(), description: text, instructions: text }).loose())
      .nullish(),
    routines: z
      .array(
        z
          .object({
            name: z.string(),
            instruction: text,
            schedule_cron: z.string().nullish(),
            timezone: z.string().nullish(),
          })
          .loose(),
      )
      .nullish(),
    apps: z.array(z.object({ name: z.string(), mcp_url: z.string().nullish() }).loose()).nullish(),
  })
  .loose();
type GrokBot = z.infer<typeof GrokBot>;
const Export = z.object({
  format: z.literal("grok-bot-export"),
  version: z.literal(1),
  bots: z.array(z.unknown()),
});

// Newest file first, so the newest copy of a bot wins.
async function readExports(context: AppContext) {
  const folder = NodePath.join(context.home, "Downloads");
  const files = [];
  for (const entry of await listDir(folder)) {
    if (entry.isFile() && /^grok-bot-export.*\.json$/i.test(entry.name)) {
      const stats = await NodeFS.lstat(NodePath.join(folder, entry.name)).catch(() => undefined);
      if (stats?.isFile() && stats.size <= maxFile) {
        files.push({ name: entry.name, size: stats.size, at: stats.mtimeMs });
      }
    }
  }
  files.sort((a, b) => b.at - a.at);
  const bots = new Map<string, { bot: GrokBot; at: number }>();
  let total = 0;
  for (const file of files.slice(0, maxFiles)) {
    total += file.size;
    if (total > maxTotal) {
      break;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse((await readText(NodePath.join(folder, file.name), maxFile)) ?? "");
    } catch {
      continue;
    }
    const document = Export.safeParse(parsed).data;
    if (!document || holdsCredential(parsed)) {
      continue;
    }
    for (const raw of document.bots) {
      const bot = GrokBot.safeParse(raw).data;
      const id = bot?.name.trim().toLowerCase();
      if (bot && id && !bots.has(id)) {
        bots.set(id, { bot, at: file.at });
      }
    }
  }
  return bots;
}

const skillSlug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");

function toBundle(id: string, bot: GrokBot, timezone: string) {
  const leftOut: LeftOut[] = [];
  const bundle: BotBundle = emptyBundle(`grokbot:${id}`, bot.name.trim().slice(0, 80));
  bundle.personality = bot.instructions ?? "";
  for (const skill of bot.skills ?? []) {
    const name = skillSlug(skill.name);
    const description = (skill.description ?? "").replace(/\s+/g, " ").trim().slice(0, 1024);
    if (!name || !description || !skill.instructions) {
      leftOut.push({ kind: "skill", name: skill.name.slice(0, 80), reason: "invalid" });
      continue;
    }
    const front = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n`;
    bundle.skills.push({
      name,
      files: [{ path: "SKILL.md", bytes: Buffer.from(`${front}${skill.instructions}\n`) }],
    });
  }
  for (const routine of bot.routines ?? []) {
    if (routine.schedule_cron && routine.instruction) {
      bundle.routines.push({
        name: routine.name,
        prompt: routine.instruction,
        cron: routine.schedule_cron,
        timezone: routine.timezone || timezone,
      });
    } else {
      leftOut.push(routineLeftOut(routine.name));
    }
  }
  const memories = [
    ...(bot.memories ?? []).map((memory) => ({ text: memory, type: "project" as const })),
    ...(bot.user_facts ?? []).map((fact) => ({ text: fact, type: "user" as const })),
    ...(bot.handover ? [{ text: bot.handover, type: "reference" as const }] : []),
  ];
  const seen = new Set<string>();
  bundle.memories = memories.filter(({ text: memory }) => {
    const key = memory.replace(/\s+/g, " ").trim().toLowerCase();
    return key && !seen.has(key) && seen.add(key);
  });
  for (const app of bot.apps ?? []) {
    if (app.mcp_url) {
      bundle.apps.push({ name: app.name, url: app.mcp_url });
    } else {
      // Connected inside Grok Bot only: there is nothing to bring.
      leftOut.push({ kind: "app", name: app.name.slice(0, 80), reason: "unsupported" });
    }
  }
  return { bundle, leftOut };
}

export const grokBot: BotAppReader = {
  async find(context) {
    const bots = await readExports(context);
    return {
      found: bots.size > 0,
      bots: [...bots].map(([id, { bot, at }]) => ({
        id,
        name: bot.name.trim().slice(0, 80),
        lastUsedAt: iso(at),
      })),
    };
  },
  async read(context, botId) {
    const found = (await readExports(context)).get(botId);
    return found && toBundle(botId, found.bot, context.timezone);
  },
};
