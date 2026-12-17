import * as NodeChild from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type { AiAppId, LeftOut } from "@beebot/contracts";
import { z } from "zod";

import { type ImportEntry, parseMcpServers } from "./connectors.ts";
import { listDir, readJson, readSkillFiles } from "./importFiles.ts";
import { prepareSkill, type SkillFile } from "./skills.ts";

// Skills and MCP servers in Claude Code and Codex on this computer. The page gets names only.

export type AiAppsContext = {
  home: string;
  env: Record<string, string | undefined>;
  // Codex's own view of its MCP servers, so no TOML parser is needed. Null when codex is missing.
  codexMcp: () => Promise<unknown>;
};

export type FoundSkill = {
  name: string;
  app: AiAppId;
  prepared: Exclude<ReturnType<typeof prepareSkill>, { error: string }>;
};
export type FoundTool = { name: string; app: AiAppId; entry: ImportEntry };

const maxClaudeJson = 128 * 1024 * 1024;
const maxSkillsPerApp = 500;

export function codexMcpList(command = "codex") {
  return () =>
    new Promise<unknown>((resolve) => {
      NodeChild.execFile(
        command,
        ["mcp", "list", "--json"],
        { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
        (error, stdout) => {
          try {
            resolve(error ? null : JSON.parse(stdout));
          } catch {
            resolve(null);
          }
        },
      );
    });
}

const skillRoots = (context: AiAppsContext): [AiAppId, string, string][] => [
  ["claude", NodePath.join(context.home, ".claude", "skills"), context.home],
  [
    "codex",
    NodePath.join(context.env.CODEX_HOME || NodePath.join(context.home, ".codex"), "skills"),
    context.env.CODEX_HOME || context.home,
  ],
];

async function findSkills(context: AiAppsContext, leftOut: LeftOut[]) {
  const found: FoundSkill[] = [];
  const names = new Set<string>();
  for (const [app, root, within] of skillRoots(context)) {
    const entries = (await listDir(root))
      .filter(
        (entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()),
      )
      .slice(0, maxSkillsPerApp);
    for (const entry of entries) {
      const read = await readSkillFiles(NodePath.join(root, entry.name), within);
      const prepared =
        "files" in read ? prepareSkill(read.files satisfies SkillFile[]) : { error: read.problem };
      if ("error" in prepared) {
        leftOut.push({
          kind: "skill",
          name: entry.name,
          reason: /too_large|too_many/.test(prepared.error) ? "too_large" : "invalid",
        });
      } else if (!names.has(prepared.name)) {
        // The first app wins a name both have.
        names.add(prepared.name);
        found.push({ name: prepared.name, app, prepared });
      }
    }
  }
  return found;
}

const McpServers = z.record(z.string(), z.unknown());

const CodexServer = z.object({
  name: z.string(),
  transport: z.union([
    z.object({
      type: z.literal("stdio"),
      command: z.string(),
      args: z.array(z.string()).nullish(),
      env: z.record(z.string(), z.string()).nullish(),
    }),
    z.object({
      type: z.literal("streamable_http"),
      url: z.string(),
      http_headers: z.record(z.string(), z.string()).nullish(),
    }),
  ]),
});

// Codex's shape in the shape a pasted `mcpServers` has.
function codexServers(listed: unknown) {
  const servers: Record<string, unknown> = {};
  for (const item of Array.isArray(listed) ? listed : []) {
    const server = CodexServer.safeParse(item).data;
    if (!server) {
      continue;
    }
    const { transport } = server;
    servers[server.name] =
      transport.type === "stdio"
        ? { command: transport.command, args: transport.args ?? [], env: transport.env ?? {} }
        : { type: "http", url: transport.url, headers: transport.http_headers ?? {} };
  }
  return servers;
}

// Same command and arguments but other accounts in `env` are two servers, not one.
export const identity = (entry: ImportEntry) =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        entry.url,
        entry.command,
        entry.args,
        Object.entries(entry.env).sort(),
        Object.entries(entry.headers).sort(),
      ]),
    )
    .digest("hex");

async function findTools(context: AiAppsContext, leftOut: LeftOut[]) {
  const claudeJson = z
    .object({ mcpServers: McpServers.optional() })
    .loose()
    .safeParse(await readJson(NodePath.join(context.home, ".claude.json"), maxClaudeJson)).data;
  const sources: [AiAppId, Record<string, unknown>][] = [
    ["claude", claudeJson?.mcpServers ?? {}],
    ["codex", codexServers(await context.codexMcp().catch(() => null))],
  ];
  const found: FoundTool[] = [];
  const seen = new Set<string>();
  for (const [app, servers] of sources) {
    const parsed = parseMcpServers(JSON.stringify({ mcpServers: servers }));
    if ("error" in parsed) {
      continue;
    }
    for (const { key } of parsed.refused) {
      leftOut.push({ kind: "tool", name: key, reason: "invalid" });
    }
    for (const entry of parsed.entries) {
      const id = identity(entry);
      if (!seen.has(id)) {
        seen.add(id);
        found.push({ name: entry.key.slice(0, 80) || "App", app, entry });
      }
    }
  }
  return found;
}

export async function scanAiApps(context: AiAppsContext) {
  const leftOut: LeftOut[] = [];
  const [skills, tools] = [await findSkills(context, leftOut), await findTools(context, leftOut)];
  return { skills, tools, leftOut };
}
