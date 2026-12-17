import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { z } from "zod";

import { engineEnv } from "./engineEnv.ts";
import {
  type FreshLogin,
  ManagerProblem,
  type Provider,
  type Run,
  siteHost,
} from "./passwordManagers.ts";

// Bitwarden through `bw` in a private app-data folder. The personal API key is used once to log in;
// the master password unlocks and is never stored, nor is the session key, so after a restart it is
// Locked until the owner unlocks again.
const timeoutMs = 60_000;
const personal = "personal";
const defaultServer = "https://vault.bitwarden.com";
const maxItems = 5000;

const Status = z.object({ userEmail: z.string().nullable().optional() });
const Organizations = z.array(z.object({ id: z.string(), name: z.string() }));
const Item = z.object({
  id: z.string(),
  organizationId: z.string().nullable().optional(),
  name: z.string(),
  type: z.number(),
  login: z
    .object({
      username: z.string().nullable().optional(),
      password: z.string().nullable().optional(),
      uris: z
        .array(z.object({ uri: z.string().nullable().optional() }))
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});
type Item = z.infer<typeof Item>;

// Never shown: bw's words only pick one of the fixed problems.
function problemOf(output: string): ManagerProblem {
  if (/not logged in|vault is locked/i.test(output)) return new ManagerProblem("locked");
  if (
    /invalid master password|client_id|client_secret|invalid_client|invalid_grant|incorrect|username or password/i.test(
      output,
    )
  ) {
    return new ManagerProblem("bad_credentials");
  }
  if (
    /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|certificate|network/i.test(
      output,
    )
  ) {
    return new ManagerProblem("unreachable");
  }
  return new ManagerProblem("failed");
}

const isLoopback = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

function loginOf(item: Item): FreshLogin | null {
  if (item.type !== 1 || !item.login) return null;
  const hosts = [
    ...new Set((item.login.uris ?? []).flatMap(({ uri }) => (uri ? (siteHost(uri) ?? []) : []))),
  ];
  if (hosts.length === 0) return null;
  return {
    id: item.id,
    vaultId: item.organizationId ?? personal,
    title: item.name,
    username: item.login.username ?? "",
    password: item.login.password ?? "",
    hosts,
  };
}

export function createBitwarden(run: Run, baseDir: string): Provider {
  const liveDir = NodePath.join(baseDir, "bitwarden");
  const pendingDir = NodePath.join(baseDir, "bitwarden-pending");
  let session: string | null = null;
  let pendingSession: string | null = null;

  async function bw(
    dir: string,
    args: string[],
    options: {
      secrets?: Record<string, string> | undefined;
      signal?: AbortSignal | undefined;
      maxBytes?: number | undefined;
    } = {},
  ) {
    const env = {
      ...engineEnv(process.env),
      BITWARDENCLI_APPDATA_DIR: dir,
      BW_NOINTERACTION: "true",
      NODE_OPTIONS: "",
      ...options.secrets,
    };
    const result = await run([...args, "--nointeraction"], {
      env,
      timeoutMs,
      signal: options.signal,
      maxBytes: options.maxBytes,
    });
    if (result.code !== 0) throw problemOf(`${result.stderr}\n${result.stdout}`);
    return result.stdout;
  }

  async function json<T>(schema: z.ZodType<T>, text: Promise<string>) {
    const raw = await text;
    try {
      return schema.parse(JSON.parse(raw));
    } catch {
      throw new ManagerProblem("failed");
    }
  }

  // Leaves nothing signed in behind: a logout that fails still loses its folder.
  async function forget(dir: string) {
    await bw(dir, ["logout"]).catch(() => {});
    await NodeFS.rm(dir, { recursive: true, force: true });
  }

  async function open(dir: string, key: string, signal?: AbortSignal) {
    const secrets = { BW_SESSION: key };
    const status = await json(Status, bw(dir, ["status"], { secrets, signal }));
    const organizations = await json(
      Organizations,
      bw(dir, ["list", "organizations"], { secrets, signal }),
    );
    return {
      account: status.userEmail ?? null,
      vaults: [
        { id: personal, name: "My vault" },
        ...organizations.map(({ id, name }) => ({ id, name })),
      ],
    };
  }

  async function unlock(dir: string, masterPassword: string, signal?: AbortSignal) {
    const key = (
      await bw(dir, ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], {
        secrets: { BW_PASSWORD: masterPassword },
        signal,
      })
    ).trim();
    if (!key) throw new ManagerProblem("failed");
    return key;
  }

  async function withSession<T>(work: (key: string) => Promise<T>) {
    if (!session) throw new ManagerProblem("locked");
    try {
      return await work(session);
    } catch (error) {
      if (error instanceof ManagerProblem && error.problem === "locked") session = null;
      throw error;
    }
  }

  return {
    start: async (command, signal) => {
      const { clientId, clientSecret, masterPassword } = command;
      if (!clientId || !clientSecret || !masterPassword) {
        throw new ManagerProblem("bad_credentials");
      }
      const server = new URL(command.serverUrl ?? defaultServer);
      if (server.protocol !== "https:" && !isLoopback(server)) {
        throw new ManagerProblem("unreachable");
      }
      pendingSession = null;
      await forget(pendingDir);
      await NodeFS.mkdir(pendingDir, { recursive: true });
      try {
        await bw(pendingDir, ["config", "server", server.href.replace(/\/$/, "")], { signal });
        await bw(pendingDir, ["login", "--apikey"], {
          secrets: { BW_CLIENTID: clientId, BW_CLIENTSECRET: clientSecret },
          signal,
        });
        const key = await unlock(pendingDir, masterPassword, signal);
        const opened = await open(pendingDir, key, signal);
        pendingSession = key;
        return opened;
      } catch (error) {
        await forget(pendingDir);
        throw error;
      }
    },
    // The old account is signed out only once the new one worked.
    commit: async () => {
      if (!pendingSession) throw new ManagerProblem("failed");
      await forget(liveDir);
      await NodeFS.rename(pendingDir, liveDir);
      session = pendingSession;
      pendingSession = null;
    },
    discard: async () => {
      pendingSession = null;
      await forget(pendingDir);
    },
    unlock: async ({ masterPassword }, signal) => {
      if (!masterPassword) throw new ManagerProblem("bad_credentials");
      const key = await unlock(liveDir, masterPassword, signal);
      const opened = await open(liveDir, key, signal);
      session = key;
      return opened;
    },
    unlocked: () => session !== null,
    list: (_account, vaultIds) =>
      withSession(async (key) => {
        const secrets = { BW_SESSION: key };
        await bw(liveDir, ["sync"], { secrets });
        const items = await json(
          z.array(Item),
          bw(liveDir, ["list", "items"], { secrets, maxBytes: 64 * 1024 * 1024 }),
        );
        return items
          .slice(0, maxItems)
          .flatMap((item) => loginOf(item) ?? [])
          .filter((login) => vaultIds.includes(login.vaultId))
          .map(({ password: _password, ...login }) => login);
      }),
    read: (_account, id) =>
      withSession(async (key) => {
        let raw: string;
        try {
          raw = await bw(liveDir, ["get", "item", id], { secrets: { BW_SESSION: key } });
        } catch (error) {
          if (error instanceof ManagerProblem && error.problem === "failed") return null;
          throw error;
        }
        return loginOf(await json(Item, Promise.resolve(raw)));
      }),
    disconnect: async () => {
      session = null;
      await forget(liveDir);
    },
  };
}
