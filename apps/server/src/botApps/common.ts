import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { LeftOut } from "@beebot/contracts";

import type { BotBundle } from "../importBots.ts";
import { listDir, readSkillFiles } from "../importFiles.ts";

export type AppContext = {
  home: string;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  // Where a routine with no zone of its own runs.
  timezone: string;
};

export type AppBot = { id: string; name: string; lastUsedAt: string | null };
export type ReadBot = { bundle: BotBundle; leftOut: LeftOut[] };

// Read-only and tolerant: a missing part is an empty part, never an error.
export type BotAppReader = {
  find: (context: AppContext) => Promise<{ found: boolean; bots: AppBot[] }>;
  read: (context: AppContext, botId: string) => Promise<ReadBot | undefined>;
};

export const emptyBundle = (sourceKey: string, name: string): BotBundle => ({
  sourceKey,
  name,
  personality: "",
  skills: [],
  routines: [],
  memories: [],
  apps: [],
  chats: [],
});

export const iso = (value: unknown) => {
  const time =
    typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : null;
};

export const latest = (times: readonly (string | null)[]) =>
  times.reduce<string | null>((best, time) => (time && (!best || time > best) ? time : best), null);

// Another app's database, while that app may be writing it.
export function readDatabase<T>(path: string, work: (db: DatabaseSync) => T): T | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return work(db);
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

// Folders holding a SKILL.md, `depth` levels down at most (Hermes has a category level).
export async function readSkillsIn(
  root: string,
  within: string,
  depth: number,
  skip: ReadonlySet<string> = new Set(),
) {
  const skills: BotBundle["skills"] = [];
  const leftOut: LeftOut[] = [];
  const walk = async (folder: string, level: number) => {
    for (const entry of await listDir(folder)) {
      if (entry.name.startsWith(".") || !entry.isDirectory() || skip.has(entry.name)) {
        continue;
      }
      const path = NodePath.join(folder, entry.name);
      const hasSkill = (await listDir(path)).some(({ name }) => name === "SKILL.md");
      if (hasSkill) {
        const read = await readSkillFiles(path, within);
        if ("files" in read) {
          skills.push({ name: entry.name, files: read.files });
        } else {
          leftOut.push({ kind: "skill", name: entry.name, reason: read.problem });
        }
      } else if (level < depth) {
        await walk(path, level + 1);
      }
    }
  };
  await walk(root, 1);
  return { skills, leftOut };
}

// Bullets or paragraphs of a markdown notes file, headings left out.
export function splitNotes(text: string) {
  const items: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const item = current.join("\n").trim();
    if (item) {
      items.push(item);
    }
    current = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line) || !line.trim()) {
      flush();
    } else if (/^[-*+]\s+/.test(line)) {
      flush();
      current.push(line.replace(/^[-*+]\s+/, ""));
    } else {
      current.push(line);
    }
  }
  flush();
  return items;
}

const dayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

// Weekdays as 0-6 or names, to a cron day field.
export function dayField(days: readonly (number | string)[] | null | undefined) {
  if (!days || days.length === 0 || days.length === 7) {
    return "*";
  }
  const numbers = days.map((day) =>
    typeof day === "number" ? day : dayNames.indexOf(day.slice(0, 3).toLowerCase()),
  );
  return numbers.every((day) => day >= 0 && day <= 6)
    ? [...new Set(numbers)].sort().join(",")
    : null;
}

// Every `minutes`, as a cron pattern, when cron can say it. Null otherwise.
export function everyMinutes(minutes: number, days = "*", hours = "*") {
  if (!Number.isInteger(minutes) || minutes <= 0) {
    return null;
  }
  if (minutes < 60 && 60 % minutes === 0) {
    return `*/${minutes} ${hours} * * ${days}`;
  }
  if (minutes % 60 === 0 && 24 % (minutes / 60) === 0 && hours === "*") {
    return minutes === 1440 ? `0 0 * * ${days}` : `0 */${minutes / 60} * * ${days}`;
  }
  return null;
}

// "HH:MM" on these days.
export function dailyAt(time: string, days = "*") {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  return match ? `${Number(match[2])} ${Number(match[1])} * * ${days}` : null;
}

export function routineLeftOut(name: string): LeftOut {
  return { kind: "routine", name: name.slice(0, 80) || "Routine", reason: "unsupported" };
}

// shortcut: block mappings, `- ` lists and `[a, b]` lists of plain or quoted scalars, which is what
// Hermes writes for these keys. Anchors, multi-line strings and flow maps read as nothing; take a
// YAML parser if a key Bee Bot reads needs them.
export function parseYamlSubset(text: string): unknown {
  const lines = text
    .split(/\r?\n/)
    .map((raw) => raw.replace(/\s+#.*$/, "").replace(/^#.*$/, ""))
    .filter((line) => line.trim() && line.trim() !== "---")
    .map((line) => ({ indent: line.length - line.trimStart().length, text: line.trim() }));
  let index = 0;
  const scalar = (raw: string): unknown => {
    const value = raw.trim();
    if (/^".*"$/.test(value)) {
      try {
        return JSON.parse(value);
      } catch {
        return value.slice(1, -1);
      }
    }
    if (/^'.*'$/.test(value)) {
      return value.slice(1, -1).replaceAll("''", "'");
    }
    if (value === "{}") {
      return {};
    }
    if (/^\[.*\]$/.test(value)) {
      const inner = value.slice(1, -1).trim();
      return inner ? inner.split(",").map((part) => scalar(part)) : [];
    }
    if (value === "true" || value === "false") {
      return value === "true";
    }
    if (value === "null" || value === "~" || value === "") {
      return null;
    }
    return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
  };
  const block = (indent: number): unknown => {
    const first = lines[index];
    if (!first || first.indent < indent) {
      return null;
    }
    if (first.text.startsWith("- ") || first.text === "-") {
      const list: unknown[] = [];
      while (lines[index]?.indent === first.indent && /^-(\s|$)/.test(lines[index]?.text ?? "")) {
        const item = (lines[index]?.text ?? "").slice(1).trim();
        index += 1;
        list.push(item ? scalar(item) : block(first.indent + 1));
      }
      return list;
    }
    const map: Record<string, unknown> = {};
    while (lines[index] && lines[index]?.indent === first.indent) {
      const line = lines[index]?.text ?? "";
      const match = /^("[^"]*"|'[^']*'|[^:]+):(?:\s+(.*))?$/.exec(line);
      index += 1;
      if (!match?.[1]) {
        continue;
      }
      const key = String(scalar(match[1]));
      const listHere =
        lines[index]?.indent === first.indent && /^-(\s|$)/.test(lines[index]?.text ?? "");
      map[key] = match[2] ? scalar(match[2]) : block(listHere ? first.indent : first.indent + 1);
    }
    return map;
  };
  return block(0);
}
