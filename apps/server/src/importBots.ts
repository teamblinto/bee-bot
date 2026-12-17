import {
  ApprovalTool,
  Bot,
  type LeftOut,
  type MemoryType,
  type MoveCounts,
  type MoveParts,
} from "@beebot/contracts";
import { z } from "zod";

import { parseMcpServers, secretName } from "./connectors.ts";
import { openHistory } from "./history.ts";
import { scheduleProblem } from "./routines.ts";
import { prepareSkill } from "./skills.ts";
import type { EventStore } from "./store.ts";
import type { JobProgress } from "./transfer.ts";
import type { CommandResult } from "./team.ts";
import type { Vault } from "./vault.ts";

export type BundleApp = { name: string } & (
  | { url: string; headers?: Record<string, string> }
  | { command: string; args: string[]; env?: Record<string, string> }
);

// A bot from another app or from a backup, in Bee Bot's terms. Untrusted: every part goes through
// the same checks as the owner's own commands.
export type BotBundle = {
  // "openmausbot:<id>", null for a backup.
  sourceKey: string | null;
  name: string;
  personality: string;
  engineAccountId?: string;
  model?: string;
  avatarSeed?: number;
  skills: { name: string; files: { path: string; bytes: Uint8Array }[] }[];
  routines: { name: string; prompt: string; cron: string; timezone: string }[];
  memories: { text: string; type: MemoryType }[];
  apps: BundleApp[];
  chats: { messages: { author: "human" | "bot"; body: string; createdAt: string }[] }[];
  // Always allowed rules, from a backup.
  allowed?: { tools: string[] };
};

export type ImportDeps = {
  store: EventStore;
  vault: Vault;
  // The server's own, which validates like `create-bot`.
  createBot: (input: {
    name: string;
    personality: string;
    engineAccountId?: "claude" | "codex" | "fake";
    model?: string;
    avatarSeed?: number;
    spawnKey?: string;
  }) => CommandResult;
  removeBotFiles: (botId: string, dmRoomId: string) => Promise<void>;
};

export const maxHistory = 2000;
const maxName = 80;
const maxPersonality = 4000;
const maxBody = 32_000;

export const emptyCounts = (): Record<keyof MoveParts, number> => ({
  skills: 0,
  routines: 0,
  memories: 0,
  apps: 0,
  chats: 0,
});

// "Scout" taken: "Scout 2", then "Scout 3".
export function freeName(name: string, taken: ReadonlySet<string>) {
  const base = name.trim().slice(0, maxName) || "Bot";
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? "" : ` ${index}`;
    const candidate = `${base.slice(0, maxName - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
}

export function takenNames(store: EventStore) {
  return new Set(store.botIds().map((id) => store.getBot(id)?.name.toLowerCase() ?? ""));
}

// The bot an earlier move made from this source, if it is still here.
export function movedBot(store: EventStore, sourceKey: string) {
  return z
    .object({ id: z.string(), name: z.string() })
    .optional()
    .parse(
      store.db.prepare("SELECT id, name FROM bots WHERE spawn_key = ?").get(moveKey(sourceKey)),
    );
}

const moveKey = (sourceKey: string) => `move:${sourceKey}`;

// What comes over, newest kept, oldest first.
export function newestMessages(chats: BotBundle["chats"]) {
  const all = chats.flatMap((chat, index) =>
    chat.messages
      .map((message) => ({ ...message, body: message.body.trim().slice(0, maxBody), chat: index }))
      .filter(({ body, createdAt }) => body && !Number.isNaN(Date.parse(createdAt))),
  );
  all.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const kept = all.slice(-maxHistory);
  return {
    kept,
    dropped: all.length - kept.length,
    chats: new Set(kept.map(({ chat }) => chat)).size,
  };
}

export const bundleCounts = (bundle: BotBundle): MoveCounts => ({
  skills: bundle.skills.length,
  routines: bundle.routines.length,
  memories: bundle.memories.length,
  apps: bundle.apps.length,
  chats: newestMessages(bundle.chats).chats,
});

// Each bundle becomes a new bot: supervised, no computer, routines off, skills added but on for no
// bot until reviewed, apps as switched-off connectors of its own, chats as inert history. A bundle
// that fails leaves nothing of itself behind and the others go on.
export async function importBots(
  deps: ImportDeps,
  bundles: BotBundle[],
  options: { replace: Map<number, string>; parts: MoveParts; progress: JobProgress },
) {
  const { store, vault } = deps;
  const { parts, progress } = options;
  const history = openHistory(store.db, store.tx);
  const counts = emptyCounts();
  const leftOut: LeftOut[] = [];
  const bots: { botId: string; name: string; as: string; replaced: boolean }[] = [];
  const total = bundles.reduce(
    (sum, bundle) =>
      sum +
      1 +
      (parts.skills ? bundle.skills.length : 0) +
      (parts.routines ? bundle.routines.length : 0) +
      (parts.memories ? bundle.memories.length : 0) +
      (parts.apps ? bundle.apps.length : 0) +
      (parts.chats ? 1 : 0),
    0,
  );
  let done = 0;
  const step = (phase: Parameters<JobProgress>[0]) => {
    done += 1;
    progress(phase, done, total);
  };

  for (const [index, bundle] of bundles.entries()) {
    const replacing = options.replace.get(index);
    const name = bundle.name.trim().slice(0, maxName) || "Bot";
    if (bundle.sourceKey !== null && movedBot(store, bundle.sourceKey)) {
      leftOut.push({ kind: "bot", name, reason: "exists" });
      continue;
    }
    const as = replacing && store.getBot(replacing) ? name : freeName(name, takenNames(store));
    const made = { skills: [] as string[], counts: emptyCounts(), leftOut: [] as LeftOut[] };
    let botId: string | undefined;
    try {
      botId = createBot(deps, bundle, as);
      step("bots");
      if (parts.skills) {
        for (const skill of bundle.skills) {
          importSkill(store, skill, made);
          step("skills");
        }
      }
      if (parts.routines) {
        for (const routine of bundle.routines) {
          importRoutine(store, botId, routine, made);
          step("routines");
        }
      }
      if (parts.memories) {
        for (const { text, type } of bundle.memories) {
          const trimmed = text.trim();
          if (!trimmed || trimmed.length > 2000) {
            made.leftOut.push({
              kind: "memory",
              name: memoryName(trimmed),
              reason: trimmed ? "too_large" : "invalid",
            });
          } else if (store.addMemory({ botId, text: trimmed, type })) {
            made.counts.memories += 1;
          }
          step("memories");
        }
      }
      if (parts.apps) {
        for (const app of bundle.apps) {
          await importApp(store, vault, botId, app, made);
          step("apps");
        }
      }
      if (parts.chats) {
        const { kept, dropped, chats } = newestMessages(bundle.chats);
        history.importHistory(
          botId,
          kept.map(({ author, body, createdAt }) => ({ author, body, createdAt })),
        );
        made.counts.chats = chats;
        if (dropped > 0) {
          made.leftOut.push({
            kind: "chat",
            name: `${dropped} older messages`,
            reason: "too_large",
          });
        }
        step("chats");
      }
      for (const tool of bundle.allowed?.tools ?? []) {
        const parsed = ApprovalTool.safeParse(tool);
        if (parsed.success) {
          store.grantTool(botId, parsed.data);
        }
      }
    } catch (error) {
      console.error(`beebotd: importing a bot failed: ${(error as Error)?.name}`);
      await undo(deps, botId, made.skills);
      leftOut.push({ kind: "bot", name, reason: "failed" });
      continue;
    }
    // Only once the new one is whole: a failed import never costs the bot it would replace.
    let replaced = false;
    if (replacing) {
      const roomId = store.getBot(replacing)?.roomId;
      if (roomId && store.deleteBot(replacing) === "deleted") {
        await deps.removeBotFiles(replacing, roomId);
        replaced = true;
      }
    }
    for (const key of Object.keys(counts) as (keyof MoveParts)[]) {
      counts[key] += made.counts[key];
    }
    leftOut.push(...made.leftOut);
    bots.push({ botId, name, as, replaced });
  }
  return { bots, counts, leftOut };
}

function createBot(deps: ImportDeps, bundle: BotBundle, name: string) {
  const engine = z.enum(["claude", "codex", "fake"]).safeParse(bundle.engineAccountId).data;
  const input = {
    name,
    personality: bundle.personality.trim().slice(0, maxPersonality),
    ...(engine && { engineAccountId: engine }),
    ...(bundle.avatarSeed !== undefined && { avatarSeed: bundle.avatarSeed }),
    ...(bundle.sourceKey !== null && { spawnKey: moveKey(bundle.sourceKey) }),
  };
  // Another app's model is rarely one Bee Bot offers: then the engine's default.
  let result = bundle.model ? deps.createBot({ ...input, model: bundle.model }) : undefined;
  if (!result || result.status !== 200) {
    result = deps.createBot(input);
  }
  const bot = Bot.safeParse(result.body).data;
  if (result.status !== 200 || !bot) {
    throw new Error("bot_refused");
  }
  deps.store.setBotEngine(bot.id, {
    model: bot.model,
    effort: bot.effort,
    mode: bot.mode,
    access: "supervised",
  });
  return bot.id;
}

type Made = { skills: string[]; counts: Record<keyof MoveParts, number>; leftOut: LeftOut[] };

function importSkill(store: EventStore, skill: BotBundle["skills"][number], made: Made) {
  const prepared = prepareSkill(
    skill.files.map(({ path, bytes }) => ({ path, bytes: Buffer.from(bytes) })),
  );
  if ("error" in prepared) {
    made.leftOut.push({ kind: "skill", name: skill.name, reason: "invalid" });
    return;
  }
  const added = store.addSkill(prepared, "import");
  if (typeof added !== "string") {
    made.skills.push(prepared.name);
    made.counts.skills += 1;
  } else if (store.getSkill(prepared.name)?.sha256 === prepared.sha256) {
    // The very same skill is already here.
    made.counts.skills += 1;
  } else {
    made.leftOut.push({
      kind: "skill",
      name: prepared.name,
      reason: added === "skill_exists" ? "exists" : "failed",
    });
  }
}

function importRoutine(
  store: EventStore,
  botId: string,
  routine: BotBundle["routines"][number],
  made: Made,
) {
  const name = routine.name.trim().slice(0, 80) || "Routine";
  const prompt = routine.prompt.trim().slice(0, maxBody);
  const schedule = { cron: routine.cron.trim(), timezone: routine.timezone.trim() };
  if (
    !prompt ||
    schedule.cron.length > 100 ||
    scheduleProblem(schedule, new Date().toISOString())
  ) {
    made.leftOut.push({ kind: "routine", name, reason: "unsupported" });
    return;
  }
  store.createRoutine({ botId, name, prompt, ...schedule, enabled: false, skipIfLaterMins: null });
  made.counts.routines += 1;
}

// Through the same parser as a pasted `mcpServers`, then off, the bot's own, secrets in the vault.
async function importApp(
  store: EventStore,
  vault: Vault,
  botId: string,
  app: BundleApp,
  made: Made,
) {
  const name = app.name.trim().slice(0, 80) || "App";
  const parsed = parseMcpServers(JSON.stringify({ mcpServers: { [name]: app } }));
  const entry = "entries" in parsed ? parsed.entries[0] : undefined;
  if (!entry) {
    made.leftOut.push({ kind: "app", name, reason: "invalid" });
    return;
  }
  const connector = store.connectors.addConnector({
    name,
    transport: entry.transport,
    url: entry.url,
    command: entry.command,
    args: entry.args,
    auth: Object.keys(entry.headers).length > 0 ? "headers" : "none",
    ownerBotId: botId,
    headerKeys: Object.keys(entry.headers),
    envKeys: Object.keys(entry.env),
    status: "unreachable",
    lastError: null,
    enabled: false,
  });
  if (typeof connector === "string") {
    made.leftOut.push({ kind: "app", name, reason: "failed" });
    return;
  }
  const local = entry.transport === "stdio";
  const values = local ? entry.env : entry.headers;
  if (Object.keys(values).length > 0) {
    try {
      await vault.put(
        secretName(connector.id),
        JSON.stringify(local ? { env: entry.env } : { headers: entry.headers }),
      );
    } catch {
      store.connectors.deleteConnector(connector.id);
      made.leftOut.push({ kind: "app", name, reason: "failed" });
      return;
    }
  }
  made.counts.apps += 1;
}

async function undo(deps: ImportDeps, botId: string | undefined, skills: readonly string[]) {
  for (const name of skills) {
    deps.store.deleteSkill(name);
  }
  const roomId = botId && deps.store.getBot(botId)?.roomId;
  if (botId && roomId && deps.store.deleteBot(botId) === "deleted") {
    await deps.removeBotFiles(botId, roomId);
  }
}

const memoryName = (text: string) => {
  const words = text.split(/\s+/).slice(0, 6).join(" ");
  return words.length > 40 ? `${words.slice(0, 40)}…` : words || "A memory";
};
