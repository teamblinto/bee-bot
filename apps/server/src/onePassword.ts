import { z } from "zod";

import { engineEnv } from "./engineEnv.ts";
import {
  type FreshLogin,
  ManagerProblem,
  type Provider,
  type Run,
  siteHost,
} from "./passwordManagers.ts";

// 1Password through `op` and its desktop app integration: the owner approves Bee in 1Password, which
// keeps the authorization per invoking process (on Windows the PID of beebotd), for 10 minutes of
// inactivity and at most 12 hours. Bee stores nothing secret.
const approvalMs = 2 * 60_000;
const maxItemsPerVault = 1000;

const Account = z.object({ email: z.string(), account_uuid: z.string() });
const VaultList = z.array(z.object({ id: z.string(), name: z.string() }));
const Urls = z.array(z.object({ href: z.string() })).optional();
const ItemList = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    vault: z.object({ id: z.string() }),
    additional_information: z.string().optional(),
    urls: Urls,
  }),
);
const Item = z.object({
  id: z.string(),
  title: z.string(),
  vault: z.object({ id: z.string() }),
  fields: z
    .array(z.object({ purpose: z.string().optional(), value: z.string().optional() }))
    .optional(),
  urls: Urls,
});

const hostsOf = (urls: z.infer<typeof Urls>) => [
  ...new Set((urls ?? []).flatMap(({ href }) => siteHost(href) ?? [])),
];

// Never shown: op's words only pick one of the fixed problems.
function problemOf(stderr: string): ManagerProblem {
  if (/dismissed|denied|declined|cancel/i.test(stderr)) return new ManagerProblem("denied");
  if (
    /no accounts configured|LostConnectionToApp|connectionreset|connect to (the )?1password app/i.test(
      stderr,
    )
  ) {
    return new ManagerProblem("not_set_up");
  }
  if (/not signed in|sign in|session|authoriz|locked/i.test(stderr))
    return new ManagerProblem("locked");
  if (/network|timeout|dial tcp|no such host/i.test(stderr))
    return new ManagerProblem("unreachable");
  return new ManagerProblem("failed");
}

const isGone = (stderr: string) => /isn't an item|not found|no item|doesn't exist/i.test(stderr);

export function createOnePassword(run: Run): Provider {
  let approved = false;
  // op takes an account by its ID; Bee keeps the email the owner sees.
  const accountIds = new Map<string, string>();

  async function op<T>(
    schema: z.ZodType<T>,
    args: string[],
    options: { signal?: AbortSignal | undefined; maxBytes?: number | undefined } = {},
  ): Promise<T> {
    const result = await run([...args, "--format", "json"], {
      env: engineEnv(process.env),
      timeoutMs: approvalMs,
      ...options,
    });
    if (result.code !== 0) throw problemOf(result.stderr);
    try {
      return schema.parse(JSON.parse(result.stdout));
    } catch {
      throw new ManagerProblem("failed");
    }
  }

  async function accounts(signal?: AbortSignal) {
    const list = await op(z.array(Account), ["account", "list"], { signal });
    for (const account of list) accountIds.set(account.email, account.account_uuid);
    return list;
  }

  async function accountId(email: string | null) {
    if (email && !accountIds.has(email)) await accounts();
    const id = email ? accountIds.get(email) : undefined;
    if (!id) throw new ManagerProblem("not_set_up");
    return id;
  }

  // Any command that needs the account makes 1Password ask the owner, if it hasn't approved Bee yet.
  async function open(email: string | null, signal: AbortSignal) {
    try {
      const id = await accountId(email);
      const vaults = await op(VaultList, ["vault", "list", "--account", id], { signal });
      approved = true;
      return {
        account: email,
        vaults: vaults.map(({ id: vaultId, name }) => ({ id: vaultId, name })),
      };
    } catch (error) {
      approved = false;
      throw error;
    }
  }

  async function guarded<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof ManagerProblem &&
        ["locked", "denied", "not_set_up"].includes(error.problem)
      ) {
        approved = false;
        throw new ManagerProblem("locked");
      }
      throw error;
    }
  }

  return {
    start: async (_command, signal) => {
      // shortcut: the first account the 1Password app offers; offer a choice once owners ask.
      const [first] = await accounts(signal);
      if (!first) throw new ManagerProblem("not_set_up");
      return open(first.email, signal);
    },
    commit: async () => {},
    discard: async () => {},
    unlock: (input, signal) => open(input.account, signal),
    unlocked: () => approved,
    list: (account, vaultIds) =>
      guarded(async () => {
        const id = await accountId(account);
        const logins = [];
        for (const vaultId of vaultIds) {
          const items = await op(
            ItemList,
            ["item", "list", "--vault", vaultId, "--categories", "Login", "--account", id],
            { maxBytes: 16 * 1024 * 1024 },
          );
          for (const item of items.slice(0, maxItemsPerVault)) {
            const hosts = hostsOf(item.urls);
            if (hosts.length === 0) continue;
            logins.push({
              id: item.id,
              vaultId: item.vault.id,
              title: item.title,
              username: item.additional_information ?? "",
              hosts,
            });
          }
        }
        return logins;
      }),
    read: (account, itemId) =>
      guarded(async (): Promise<FreshLogin | null> => {
        const id = await accountId(account);
        const result = await run(
          ["item", "get", itemId, "--account", id, "--reveal", "--format", "json"],
          { env: engineEnv(process.env), timeoutMs: approvalMs },
        );
        if (result.code !== 0) {
          if (isGone(result.stderr)) return null;
          throw problemOf(result.stderr);
        }
        let item: z.infer<typeof Item>;
        try {
          item = Item.parse(JSON.parse(result.stdout));
        } catch {
          throw new ManagerProblem("failed");
        }
        const value = (purpose: string) =>
          item.fields?.find((field) => field.purpose === purpose)?.value ?? "";
        return {
          id: item.id,
          vaultId: item.vault.id,
          title: item.title,
          username: value("USERNAME"),
          password: value("PASSWORD"),
          hosts: hostsOf(item.urls),
        };
      }),
    disconnect: async () => {
      approved = false;
      accountIds.clear();
    },
  };
}
