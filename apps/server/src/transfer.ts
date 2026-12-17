import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  type AiAppId,
  type AppBotPreview,
  BotAppId,
  type Command,
  type LeftOut,
  type MoveParts,
  type TransferJob,
  type TransferProblem,
  type TransferResult,
  type TransferView,
  transferCommands,
} from "@beebot/contracts";
import { z } from "zod";

import { type AiAppsContext, codexMcpList, type FoundTool, scanAiApps } from "./aiApps.ts";
import { createBackups } from "./backup.ts";
import type { AppContext, BotAppReader } from "./botApps/common.ts";
import { grokBot } from "./botApps/grokbot.ts";
import { hermes } from "./botApps/hermes.ts";
import { openMausBot } from "./botApps/openmausbot.ts";
import { secretName } from "./connectors.ts";
import {
  bundleCounts,
  freeName,
  type ImportDeps,
  importBots,
  movedBot,
  takenNames,
} from "./importBots.ts";

const TransferCommand = z.discriminatedUnion("type", [...transferCommands]);
export type TransferCommand = z.infer<typeof TransferCommand>;
const types = new Set<string>(transferCommands.map((command) => command.shape.type.value));
export const isTransferCommand = (command: Command): command is TransferCommand =>
  types.has(command.type);

// A refusal the owner can act on. Anything else thrown ends the job as `failed`.
export class TransferError extends Error {
  readonly problem: TransferProblem;
  constructor(problem: TransferProblem) {
    super(problem);
    this.problem = problem;
  }
}

export type JobProgress = (phase: TransferJob["phase"], done: number, total: number) => void;

// One job at a time. Its last state stays until the next starts, so a client that opens late
// still learns how it ended.
export function createJobs(onJob: (job: TransferJob | null) => void) {
  let current: TransferJob | null = null;
  const set = (job: TransferJob) => {
    current = job;
    onJob(job);
  };
  return {
    current: () => current,
    start(
      kind: TransferJob["kind"],
      work: (progress: JobProgress) => Promise<TransferResult>,
    ): { status: number; body: object } {
      if (current?.status === "running") {
        return { status: 409, body: { code: "transfer_busy" } };
      }
      const id = NodeCrypto.randomUUID();
      const base = { id, kind, problem: null, result: null };
      set({ ...base, status: "running", phase: "bots", done: 0, total: 0 });
      let last = 0;
      const progress: JobProgress = (phase, done, total) => {
        // At most a few messages a second, but always the last one.
        const now = Date.now();
        if (now - last < 200 && done < total) {
          return;
        }
        last = now;
        set({ ...base, status: "running", phase, done, total });
      };
      void work(progress).then(
        (result) => set({ ...(current ?? base), ...base, status: "done", result } as TransferJob),
        (error: unknown) => {
          const problem = error instanceof TransferError ? error.problem : "failed";
          if (!(error instanceof TransferError)) {
            console.error(`beebotd: ${kind} failed: ${(error as Error)?.name}`);
          }
          set({ ...(current ?? base), ...base, status: "failed", problem } as TransferJob);
        },
      );
      return { status: 200, body: { jobId: id } };
    },
  };
}

export type TransferDeps = {
  onJob: (job: TransferJob | null) => void;
  importDeps: ImportDeps;
  // Server mode: no owner's computer to look on.
  serverMode: boolean;
  // Connect afresh and list its tools now.
  refreshConnector: (connectorId: string) => Promise<void>;
  // Close its connection and stop its box.
  stopConnector: (connectorId: string) => void;
  backup: Omit<Parameters<typeof createBackups>[0], "jobs" | keyof ImportDeps>;
  // Tests point these at a fake home.
  context?: Partial<AiAppsContext & AppContext>;
};

const readers = { openmausbot: openMausBot, hermes, grokbot: grokBot } satisfies Record<
  BotAppId,
  BotAppReader
>;

export function createTransfer(deps: TransferDeps) {
  const jobs = createJobs(deps.onJob);
  const backups = createBackups({ ...deps.importDeps, ...deps.backup, jobs });
  const { store } = deps.importDeps;
  const local = !deps.serverMode;
  const context = {
    home: NodeOS.homedir(),
    env: process.env,
    platform: process.platform,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    codexMcp: codexMcpList(),
    ...deps.context,
  };
  const ok = (body: object) => ({ status: 200, body });
  const refused = (status: number, code: string, extra: object = {}) => ({
    status,
    body: { code, ...extra },
  });

  const skillPresent = (name: string) => store.getSkill(name) !== undefined;
  const toolPresent = (name: string, app: AiAppId) =>
    store.connectors
      .listConnectors()
      .some((connector) => connector.importedFrom === app && connector.name === name);

  async function view(): Promise<TransferView> {
    const lastBackupAt = backups.lastBackupAt();
    if (!local) {
      const botApps = BotAppId.options.map((id) => ({ id, found: false, bots: [] }));
      return { local, botApps, skills: [], tools: [], lastBackupAt };
    }
    const botApps = await Promise.all(
      BotAppId.options.map(async (id) => ({
        id,
        ...(await readers[id].find(context).catch(() => ({ found: false, bots: [] }))),
      })),
    );
    const scan = await scanAiApps(context);
    return {
      local,
      botApps,
      skills: scan.skills.map(({ name, app }) => ({ name, app, present: skillPresent(name) })),
      tools: scan.tools.map(({ name, app }) => ({ name, app, present: toolPresent(name, app) })),
      lastBackupAt,
    };
  }

  // The reader's own notes about parts the owner didn't ask for are dropped.
  const kindOfPart = {
    skill: "skills",
    routine: "routines",
    memory: "memories",
    app: "apps",
    chat: "chats",
  } as const;
  const wanted = (parts: MoveParts) => (item: LeftOut) =>
    !(item.kind in kindOfPart) || parts[kindOfPart[item.kind as keyof typeof kindOfPart]];

  async function inspect(app: BotAppId, botId: string) {
    const read = local ? await readers[app].read(context, botId).catch(() => undefined) : undefined;
    if (!read) {
      return refused(404, "transfer_not_found");
    }
    const { bundle } = read;
    const moved = bundle.sourceKey === null ? undefined : movedBot(store, bundle.sourceKey);
    if (moved) {
      return refused(409, "transfer_already_moved", { name: moved.name });
    }
    const preview: AppBotPreview = {
      name: bundle.name,
      arrivesAs: freeName(bundle.name, takenNames(store)),
      counts: bundleCounts(bundle),
    };
    return ok(preview);
  }

  function move(app: BotAppId, botId: string, parts: MoveParts) {
    if (!local) {
      return refused(404, "transfer_not_found");
    }
    return jobs.start("move", async (progress) => {
      const read = await readers[app].read(context, botId).catch(() => undefined);
      if (!read) {
        throw new TransferError("not_found");
      }
      const imported = await importBots(deps.importDeps, [read.bundle], {
        replace: new Map(),
        parts,
        progress,
      });
      const bot = imported.bots[0];
      if (!bot) {
        throw new TransferError("failed");
      }
      return {
        kind: "move",
        app,
        botId: bot.botId,
        name: bot.as,
        counts: imported.counts,
        leftOut: [...read.leftOut.filter(wanted(parts)), ...imported.leftOut],
      };
    });
  }

  // The server looks again; nothing named by the client is trusted.
  function bringIn(skills: boolean, tools: boolean) {
    if (!local) {
      return refused(404, "transfer_not_found");
    }
    return jobs.start("bring-in", async (progress) => {
      const scan = await scanAiApps(context);
      const leftOut = scan.leftOut.filter((item) => (item.kind === "skill" ? skills : tools));
      const newSkills = skills ? scan.skills.filter(({ name }) => !skillPresent(name)) : [];
      const newTools = tools ? scan.tools.filter(({ name, app }) => !toolPresent(name, app)) : [];
      const added = { skills: 0, tools: 0 };
      for (const [index, skill] of newSkills.entries()) {
        const result = store.addSkill(skill.prepared, skill.app);
        if (typeof result === "string") {
          leftOut.push({
            kind: "skill",
            name: skill.name,
            reason: result === "skill_exists" ? "exists" : "failed",
          });
        } else {
          added.skills += 1;
        }
        progress("skills", index + 1, newSkills.length);
      }
      for (const [index, tool] of newTools.entries()) {
        if (await addTool(tool)) {
          added.tools += 1;
        } else {
          leftOut.push({ kind: "tool", name: tool.name, reason: "failed" });
        }
        progress("tools", index + 1, newTools.length);
      }
      return { kind: "bring-in", ...added, leftOut };
    });
  }

  // Off, shared, unreviewed and granted to no bot; values only in the vault.
  async function addTool({ name, app, entry }: FoundTool) {
    const connector = store.connectors.addConnector({
      name,
      transport: entry.transport,
      url: entry.url,
      command: entry.command,
      args: entry.args,
      auth: Object.keys(entry.headers).length > 0 ? "headers" : "none",
      ownerBotId: null,
      headerKeys: Object.keys(entry.headers),
      envKeys: Object.keys(entry.env),
      status: "unreachable",
      lastError: null,
      enabled: false,
      importedFrom: app,
    });
    if (typeof connector === "string") {
      return false;
    }
    const stdio = entry.transport === "stdio";
    const values = stdio ? entry.env : entry.headers;
    if (Object.keys(values).length > 0) {
      try {
        await deps.importDeps.vault.put(
          secretName(connector.id),
          JSON.stringify(stdio ? { env: entry.env } : { headers: entry.headers }),
        );
      } catch {
        store.connectors.deleteConnector(connector.id);
        return false;
      }
    }
    return true;
  }

  // On: the owner chose it and these bots just now, so its tools count as reviewed and the bots get
  // all of them, writes still asking. Off: every bot loses it and it stops.
  async function setEnabled(connectorId: string, enabled: boolean, botIds: readonly string[]) {
    const connector = store.connectors.getConnector(connectorId);
    if (!connector) {
      return refused(404, "not_found");
    }
    if (!enabled) {
      store.connectors.setConnectorEnabled(connectorId, false);
      deps.stopConnector(connectorId);
      return ok(store.connectors.getConnector(connectorId) ?? connector);
    }
    if (botIds.length === 0 || botIds.some((botId) => !store.getBot(botId))) {
      return refused(
        botIds.length === 0 ? 400 : 404,
        botIds.length === 0 ? "bad_request" : "not_found",
      );
    }
    if (connector.ownerBotId !== null && botIds.some((botId) => botId !== connector.ownerBotId)) {
      return refused(409, "connector_private");
    }
    store.connectors.setConnectorEnabled(connectorId, true);
    await deps.refreshConnector(connectorId);
    const refreshed = store.connectors.getConnector(connectorId);
    if (refreshed?.toolsHash) {
      store.connectors.reviewConnector(connectorId, refreshed.toolsHash, refreshed.readOnlyTools);
    }
    for (const botId of botIds) {
      store.connectors.setBotConnector(botId, connectorId, true, "*", []);
    }
    return ok(store.connectors.getConnector(connectorId) ?? connector);
  }

  async function run(command: TransferCommand): Promise<{ status: number; body: object }> {
    switch (command.type) {
      case "inspect-app-bot":
        return inspect(command.app, command.botId);
      case "move-app-bot":
        return move(command.app, command.botId, command.include);
      case "bring-in":
        return bringIn(command.skills, command.tools);
      case "set-connector-enabled":
        return setEnabled(command.connectorId, command.enabled, command.botIds);
      default:
        return (await backups.run(command)) ?? refused(400, "bad_request");
    }
  }

  return {
    view,
    job: (): TransferJob | null => jobs.current(),
    run,
    // `POST /transfer/backup`: the raw file, answered with `{ uploadId }`.
    receiveBackup: backups.receiveBackup,
    // `GET /transfer/backup/:id?ticket=`, the one route a browser opens without the bearer token.
    sendBackup: backups.sendBackup,
    close: backups.close,
  };
}
