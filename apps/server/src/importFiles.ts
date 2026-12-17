import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { skillLimits } from "@beebot/contracts";

import type { LeftOut } from "@beebot/contracts";

// Read-only, size-capped reading of other apps' files. Nothing here follows a link inside what it
// copies, opens a hidden file, or opens a file whose name says it holds a credential.

const credentialWords = new Set([
  "secret",
  "secrets",
  "auth",
  "cookie",
  "cookies",
  "token",
  "tokens",
  "credential",
  "credentials",
  "password",
  "passwords",
  "passwd",
  "key",
  "keys",
  "apikey",
  "oauth",
  "env",
  "pem",
  "p12",
  "pfx",
  "keyring",
  "sealed",
  "enc",
]);

export const credentialName = (name: string) =>
  name.startsWith(".") ||
  name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((word) => credentialWords.has(word));

// A regular file, not a link, at most `maxBytes`. Undefined for anything else.
export async function readCapped(path: string, maxBytes: number) {
  try {
    const stats = await NodeFS.lstat(path);
    if (!stats.isFile() || stats.size > maxBytes) {
      return undefined;
    }
    const bytes = await NodeFS.readFile(path);
    return bytes.length > maxBytes ? undefined : bytes;
  } catch {
    return undefined;
  }
}

export async function readText(path: string, maxBytes: number) {
  return (await readCapped(path, maxBytes))?.toString("utf8");
}

export async function readJson(path: string, maxBytes: number): Promise<unknown> {
  const text = await readText(path, maxBytes);
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function listDir(path: string) {
  try {
    return await NodeFS.readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

export const exists = (path: string) =>
  NodeFS.lstat(path).then(
    () => true,
    () => false,
  );

const maxFileBytes = 1024 * 1024;
const maxSkillBytes = 4 * 1024 * 1024;
const maxDepth = 6;

export type ReadFiles =
  | { files: { path: string; bytes: Buffer }[] }
  | { problem: LeftOut["reason"] };

// A skill folder's files. The folder itself may be a link, if it lands inside `within`; inside it
// links, hidden files and credential-named files are skipped, never followed.
export async function readSkillFiles(folder: string, within: string): Promise<ReadFiles> {
  let root: string;
  try {
    root = await NodeFS.realpath(folder);
    const inside = NodePath.relative(await NodeFS.realpath(within), root);
    if (
      inside.startsWith("..") ||
      NodePath.isAbsolute(inside) ||
      !(await NodeFS.stat(root)).isDirectory()
    ) {
      return { problem: "invalid" };
    }
  } catch {
    return { problem: "invalid" };
  }
  const files: { path: string; bytes: Buffer }[] = [];
  let total = 0;
  const walk = async (relative: string, depth: number): Promise<LeftOut["reason"] | undefined> => {
    for (const entry of await listDir(NodePath.join(root, relative))) {
      if (credentialName(entry.name)) {
        continue;
      }
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= maxDepth) {
          continue;
        }
        const failed = await walk(path, depth + 1);
        if (failed) {
          return failed;
        }
      } else if (entry.isFile()) {
        const stats = await NodeFS.lstat(NodePath.join(root, path)).catch(() => undefined);
        if (!stats?.isFile()) {
          continue;
        }
        total += stats.size;
        if (
          stats.size > maxFileBytes ||
          total > maxSkillBytes ||
          files.length >= skillLimits.files
        ) {
          return "too_large";
        }
        const bytes = await readCapped(NodePath.join(root, path), maxFileBytes);
        if (bytes) {
          files.push({ path, bytes });
        }
      }
    }
    return undefined;
  };
  const failed = await walk("", 0);
  return failed ? { problem: failed } : { files };
}
