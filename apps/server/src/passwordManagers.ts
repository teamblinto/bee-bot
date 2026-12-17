import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  type PasswordManager,
  type PasswordManagerId,
  type PasswordManagerProblem,
  type StartedPasswordManager,
  type vaultCommands,
} from "@beebot/contracts";
import { z } from "zod";

import { createBitwarden } from "./bitwarden.ts";
import { createBitwardenSecrets } from "./bitwardenSecrets.ts";
import { createOnePassword } from "./onePassword.ts";
import type { Vault } from "./vault.ts";

export type PasswordManagerCommand = Extract<
  z.infer<(typeof vaultCommands)[number]>,
  { manager: PasswordManagerId }
>;
export type StartCommand = Extract<PasswordManagerCommand, { type: "start-password-manager" }>;

export type FillCandidate = { itemId: string; kind: "login"; title: string; detail: string };

// What a provider reports. `locked` means the owner has to unlock or approve again; `cancelled`
// means Bee stopped it. Neither carries provider output, which may quote anything.
export class ManagerProblem extends Error {
  readonly problem: PasswordManagerProblem | "locked" | "cancelled";
  constructor(problem: PasswordManagerProblem | "locked" | "cancelled") {
    super(`password manager: ${problem}`);
    this.problem = problem;
  }
}

// A login as listed: never with a value. `vaultId` is "" where the manager has no vaults.
export type ManagerLogin = {
  id: string;
  vaultId: string;
  title: string;
  username: string;
  hosts: string[];
};
export type FreshLogin = ManagerLogin & { password: string };

export type Provider = {
  // Leaves what it opened pending until `commit` or `discard`.
  start(command: StartCommand, signal: AbortSignal): Promise<StartedPasswordManager>;
  commit(): Promise<void>;
  discard(): Promise<void>;
  unlock(
    input: { account: string | null; masterPassword?: string | undefined },
    signal: AbortSignal,
  ): Promise<StartedPasswordManager>;
  unlocked(): boolean;
  list(account: string | null, vaultIds: readonly string[]): Promise<ManagerLogin[]>;
  read(account: string | null, id: string): Promise<FreshLogin | null>;
  disconnect(): Promise<void>;
};

export type Run = (
  args: readonly string[],
  options: {
    env: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
    maxBytes?: number | undefined;
  },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

// No shell, a named environment, bounded output and time. ENOENT means the CLI isn't installed.
export function cliRunner(command: readonly string[]): Run {
  const [file = "", ...prefix] = command;
  return (args, { env, timeoutMs, signal, maxBytes = 4 * 1024 * 1024 }) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ManagerProblem("cancelled"));
        return;
      }
      const child = NodeChildProcess.spawn(file, [...prefix, ...args], {
        env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let failure: ManagerProblem | null = null;
      const stop = (problem: ManagerProblem) => {
        failure ??= problem;
        child.kill();
      };
      const collect = (into: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) stop(new ManagerProblem("failed"));
        else into.push(chunk);
      };
      child.stdout.on("data", collect(out));
      child.stderr.on("data", collect(err));
      const timer = setTimeout(() => stop(new ManagerProblem("timed_out")), timeoutMs);
      const onAbort = () => stop(new ManagerProblem("cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
      child.once("error", (error: NodeJS.ErrnoException) => {
        failure ??= new ManagerProblem(error.code === "ENOENT" ? "not_installed" : "failed");
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (failure) reject(failure);
        else {
          resolve({
            code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        }
      });
    });
}

// A saved site as the Vault keeps hosts: lowercased, without protocol, path, port or `www.`.
// Anything but http(s) or a bare host is no website; a host without a dot is refused.
export function siteHost(raw: string): string | null {
  const text = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return host.includes(".") && !host.endsWith(".") ? host : null;
}

export const hostMatches = (page: string, saved: string) =>
  page === saved || page.endsWith(`.${saved}`);

const loginsMaxAgeMs = 5 * 60_000;
const managerIds = ["1password", "bitwarden", "bitwarden-secrets"] as const;
const itemIdPattern = /^(1password|bitwarden-secrets|bitwarden):([^@:]+)@([a-z0-9.-]+)$/;

const Row = z.object({
  id: z.enum(managerIds),
  account: z.string().nullable(),
  vaults: z
    .string()
    .transform((text) =>
      z.array(z.object({ id: z.string(), name: z.string() })).parse(JSON.parse(text)),
    ),
  vaultIds: z.string().transform((text) => z.array(z.string()).parse(JSON.parse(text))),
});
type Row = z.infer<typeof Row>;

export function createPasswordManagers(deps: {
  db: DatabaseSync;
  vault: Vault;
  dataDir: string;
  serverMode: boolean;
  onChange: () => void;
  // Tests run stand-ins; production finds `op` and `bw` on PATH.
  commands?: { op?: readonly string[]; bw?: readonly string[] };
}) {
  const { db, vault, serverMode, onChange } = deps;
  const providers: Record<PasswordManagerId, Provider> = {
    "1password": createOnePassword(cliRunner(deps.commands?.op ?? ["op"])),
    bitwarden: createBitwarden(
      cliRunner(deps.commands?.bw ?? ["bw"]),
      NodePath.join(deps.dataDir, "password-managers"),
    ),
    "bitwarden-secrets": createBitwardenSecrets(vault),
  };
  const supported = (id: PasswordManagerId) => id === "bitwarden-secrets" || !serverMode;

  const selectRows = db.prepare(
    "SELECT id, account, vaults, vault_ids AS vaultIds FROM password_managers",
  );
  const selectBots = db.prepare(
    "SELECT manager_id AS managerId, bot_id AS botId FROM password_manager_bots ORDER BY bot_id",
  );
  const selectGranted = db.prepare(
    `SELECT 1 FROM password_manager_bots g JOIN bots b ON b.id = g.bot_id
     WHERE g.manager_id = ? AND g.bot_id = ? AND b.control = 'browser'`,
  );
  const countBots = db.prepare(
    "SELECT count(*) AS n FROM bots WHERE id IN (SELECT value FROM json_each(?))",
  );
  const upsertRow = db.prepare(
    `INSERT INTO password_managers (id, account, vaults, vault_ids, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET account = excluded.account, vaults = excluded.vaults,
       vault_ids = excluded.vault_ids`,
  );
  const updateVaults = db.prepare("UPDATE password_managers SET vaults = ? WHERE id = ?");
  const deleteBots = db.prepare("DELETE FROM password_manager_bots WHERE manager_id = ?");
  const insertBot = db.prepare(
    "INSERT INTO password_manager_bots (manager_id, bot_id) VALUES (?, ?)",
  );
  const deleteRow = db.prepare("DELETE FROM password_managers WHERE id = ?");
  const deleteAllowed = db.prepare("DELETE FROM vault_allowed WHERE item_id LIKE ?");

  const rowOf = (id: PasswordManagerId): Row | undefined =>
    z
      .array(Row)
      .parse(selectRows.all())
      .find((row) => row.id === id);

  function transaction(work: () => void) {
    db.exec("BEGIN IMMEDIATE");
    try {
      work();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // A start or unlock in flight, and what a finished start opened, until saved or cancelled.
  const pending = new Map<
    PasswordManagerId,
    { controller: AbortController; started?: StartedPasswordManager }
  >();
  const caches = new Map<
    PasswordManagerId,
    { at: number; logins: ManagerLogin[]; loading?: Promise<void> }
  >();
  // Bumped whenever a connection ends or changes, so an older list can't land after it.
  const generations = new Map<PasswordManagerId, number>();
  const generation = (id: PasswordManagerId) => generations.get(id) ?? 0;
  const renew = (id: PasswordManagerId) => {
    generations.set(id, generation(id) + 1);
    caches.delete(id);
  };

  function stopPending(id: PasswordManagerId) {
    const entry = pending.get(id);
    pending.delete(id);
    entry?.controller.abort();
    return entry;
  }

  const refusal = (error: unknown) => {
    const problem = error instanceof ManagerProblem ? error.problem : "failed";
    return {
      status: 409,
      body: { code: `pm_${problem === "locked" || problem === "cancelled" ? "failed" : problem}` },
    };
  };

  // Lists in the background: a snapshot never waits on a CLI, and nothing here asks the owner to
  // approve. A provider that needs approval again shows Locked.
  function refresh(id: PasswordManagerId) {
    const row = rowOf(id);
    const provider = providers[id];
    const cache = caches.get(id);
    if (!row || !provider.unlocked() || cache?.loading) return;
    const at = generation(id);
    const loading = provider
      .list(row.account, row.vaultIds)
      .then((logins) => {
        if (generation(id) === at) caches.set(id, { at: Date.now(), logins });
      })
      .catch((error: unknown) => {
        if (generation(id) !== at) return;
        caches.set(id, { at: Date.now(), logins: cache?.logins ?? [] });
        if (error instanceof ManagerProblem && error.problem === "locked") onChange();
      });
    caches.set(id, { at: cache?.at ?? 0, logins: cache?.logins ?? [], loading });
  }

  const granted = (id: PasswordManagerId, botId: string) =>
    selectGranted.get(id, botId) !== undefined;

  async function run(command: PasswordManagerCommand): Promise<{ status: number; body: object }> {
    const id = command.manager;
    const provider = providers[id];
    if (!supported(id)) return { status: 400, body: { code: "pm_unsupported" } };
    switch (command.type) {
      case "start-password-manager": {
        const previous = stopPending(id);
        if (previous?.started) await provider.discard();
        const controller = new AbortController();
        pending.set(id, { controller });
        try {
          const started = await provider.start(command, controller.signal);
          if (pending.get(id)?.controller !== controller) {
            throw new ManagerProblem("cancelled");
          }
          pending.set(id, { controller, started });
          return { status: 200, body: started };
        } catch (error) {
          if (pending.get(id)?.controller === controller) pending.delete(id);
          return refusal(error);
        }
      }
      case "cancel-password-manager": {
        if (stopPending(id)?.started) await provider.discard();
        return { status: 200, body: {} };
      }
      case "save-password-manager": {
        const started = pending.get(id)?.started;
        const row = rowOf(id);
        if (!started && !row) return { status: 409, body: { code: "pm_not_started" } };
        const offered = started?.vaults ?? row?.vaults ?? [];
        const vaultIds = [...new Set(command.vaultIds)];
        if (id !== "bitwarden-secrets") {
          if (vaultIds.length === 0) return { status: 400, body: { code: "pm_no_vault" } };
          if (!vaultIds.every((vaultId) => offered.some((offer) => offer.id === vaultId))) {
            return { status: 400, body: { code: "pm_unknown_vault" } };
          }
        }
        const botIds = [...new Set(command.botIds)];
        const { n } = z.object({ n: z.number() }).parse(countBots.get(JSON.stringify(botIds)));
        if (n !== botIds.length) return { status: 400, body: { code: "unknown_bot" } };
        if (started) {
          pending.delete(id);
          try {
            await provider.commit();
          } catch (error) {
            await provider.discard();
            return refusal(error);
          }
          renew(id);
        }
        transaction(() => {
          upsertRow.run(
            id,
            started ? started.account : (row?.account ?? null),
            JSON.stringify(offered),
            JSON.stringify(id === "bitwarden-secrets" ? [] : vaultIds),
            new Date().toISOString(),
          );
          deleteBots.run(id);
          for (const botId of botIds) insertBot.run(id, botId);
        });
        caches.delete(id);
        refresh(id);
        onChange();
        return { status: 200, body: {} };
      }
      case "unlock-password-manager": {
        const row = rowOf(id);
        if (!row) return { status: 409, body: { code: "pm_not_connected" } };
        stopPending(id);
        const controller = new AbortController();
        pending.set(id, { controller });
        try {
          const opened = await provider.unlock(
            { account: row.account, masterPassword: command.masterPassword },
            controller.signal,
          );
          if (id !== "bitwarden-secrets") updateVaults.run(JSON.stringify(opened.vaults), id);
          return { status: 200, body: opened };
        } catch (error) {
          return refusal(error);
        } finally {
          if (pending.get(id)?.controller === controller) pending.delete(id);
          caches.delete(id);
          refresh(id);
          onChange();
        }
      }
      case "disconnect-password-manager": {
        if (stopPending(id)?.started) await provider.discard();
        renew(id);
        transaction(() => {
          deleteBots.run(id);
          deleteRow.run(id);
          deleteAllowed.run(`${id}:%`);
        });
        await provider.disconnect().catch(() => {});
        onChange();
        return { status: 200, body: {} };
      }
    }
  }

  function parseItemId(itemId: string) {
    const match = itemIdPattern.exec(itemId);
    if (!match) return null;
    const [, manager = "", theirId = "", host = ""] = match;
    return { manager: z.enum(managerIds).parse(manager), theirId, host };
  }

  return {
    view: async (): Promise<PasswordManager[]> => {
      const rows = z.array(Row).parse(selectRows.all());
      const bots = z
        .array(z.object({ managerId: z.string(), botId: z.string() }))
        .parse(selectBots.all());
      return managerIds.map((id) => {
        const row = rows.find((candidate) => candidate.id === id);
        return {
          id,
          supported: supported(id),
          status: !row ? "off" : providers[id].unlocked() ? "connected" : "locked",
          account: row?.account ?? null,
          vaults: row?.vaults ?? [],
          vaultIds: row?.vaultIds ?? [],
          botIds: row ? bots.filter((bot) => bot.managerId === id).map((bot) => bot.botId) : [],
        };
      });
    },
    run,
    candidates: async (botId: string, host: string): Promise<FillCandidate[]> => {
      const page = host.toLowerCase();
      const found: FillCandidate[] = [];
      for (const id of managerIds) {
        const row = rowOf(id);
        if (!row || !supported(id) || !granted(id, botId) || !providers[id].unlocked()) continue;
        const cache = caches.get(id);
        if (!cache || Date.now() - cache.at > loginsMaxAgeMs) refresh(id);
        for (const login of cache?.logins ?? []) {
          if (id !== "bitwarden-secrets" && !row.vaultIds.includes(login.vaultId)) continue;
          const saved = login.hosts.find((candidate) => hostMatches(page, candidate));
          if (saved) {
            found.push({
              itemId: `${id}:${login.id}@${saved}`,
              kind: "login",
              title: login.title,
              detail: login.username,
            });
          }
        }
      }
      return found;
    },
    // Fetched now, never from the list: the bot's grant, the ticked vault and the site are checked
    // against the item as it is in the manager at this moment.
    read: async (
      botId: string,
      itemId: string,
      field: "username" | "password",
    ): Promise<string | null> => {
      const parsed = parseItemId(itemId);
      if (!parsed) return null;
      const { manager, theirId, host } = parsed;
      const row = rowOf(manager);
      const provider = providers[manager];
      if (!row || !supported(manager) || !granted(manager, botId) || !provider.unlocked()) {
        return null;
      }
      const at = generation(manager);
      let login: FreshLogin | null;
      try {
        login = await provider.read(row.account, theirId);
      } catch (error) {
        if (error instanceof ManagerProblem && error.problem === "locked") onChange();
        return null;
      }
      if (!login || generation(manager) !== at || !rowOf(manager)) return null;
      if (manager !== "bitwarden-secrets" && !row.vaultIds.includes(login.vaultId)) return null;
      if (!login.hosts.includes(host)) return null;
      const value = field === "password" ? login.password : login.username;
      return value === "" ? null : value;
    },
    hostOf: (itemId: string): string | null => {
      const parsed = parseItemId(itemId);
      return parsed && rowOf(parsed.manager) ? parsed.host : null;
    },
    close: () => {
      for (const id of managerIds) {
        if (stopPending(id)?.started) void providers[id].discard();
      }
    },
  };
}
