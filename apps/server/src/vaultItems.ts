import * as NodeCrypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import {
  type Command,
  type OpenedVaultItem,
  type PasswordManager,
  PasswordManagerId,
  VaultCard,
  VaultContact,
  type VaultItemInput,
  type VaultItemKind,
  type VaultView,
  vaultCommands,
} from "@beebot/contracts";
import { z } from "zod";

import type { Vault } from "./vault.ts";
import { VaultError } from "./vaultStore.ts";

const VaultCommand = z.discriminatedUnion("type", [...vaultCommands]);
export type VaultCommand = z.infer<typeof VaultCommand>;
const types = new Set<string>(vaultCommands.map((command) => command.shape.type.value));
export const isVaultCommand = (command: Command): command is VaultCommand =>
  types.has(command.type);

const managerCommands = new Set([
  "start-password-manager",
  "cancel-password-manager",
  "save-password-manager",
  "unlock-password-manager",
  "disconnect-password-manager",
]);
type ManagerCommand = Extract<
  VaultCommand,
  {
    type:
      | "start-password-manager"
      | "cancel-password-manager"
      | "save-password-manager"
      | "unlock-password-manager"
      | "disconnect-password-manager";
  }
>;
const isManagerCommand = (command: VaultCommand): command is ManagerCommand =>
  managerCommands.has(command.type);

export type FillCandidate = { itemId: string; kind: "login"; title: string; detail: string };

// What `passwordManagers.ts` offers. Item ids are `<manager>:<their id>`.
export type PasswordManagers = {
  view: () => Promise<PasswordManager[]>;
  run: (command: ManagerCommand) => Promise<{ status: number; body: object }>;
  candidates: (botId: string, host: string) => Promise<FillCandidate[]>;
  read: (botId: string, itemId: string, field: "username" | "password") => Promise<string | null>;
  hostOf: (itemId: string) => string | null;
  close: () => void;
};

export const noPasswordManagers: PasswordManagers = {
  view: async () => [],
  run: async () => ({ status: 501, body: { code: "not_implemented" } }),
  candidates: async () => [],
  read: async () => null,
  hostOf: () => null,
  close: () => {},
};

export const fillFields = {
  login: ["username", "password"],
  card: ["number", "expiry", "expiry_month", "expiry_year", "cvc", "holder"],
  contact: [
    "name",
    "given_name",
    "family_name",
    "email",
    "phone",
    "company",
    "address",
    "address2",
    "city",
    "region",
    "postal_code",
    "country",
  ],
} as const;
export const FillField = z.enum([...fillFields.login, ...fillFields.card, ...fillFields.contact]);
export type FillField = z.infer<typeof FillField>;

// Lowercase, without protocol, path, port or `www.`. A host without a dot is refused.
export function vaultHost(raw: string) {
  const typed = raw.trim().toLowerCase();
  const host = URL.parse(/^[a-z][a-z\d+.-]*:\/\//.test(typed) ? typed : `https://${typed}`)
    ?.hostname.replace(/^www\./, "")
    .replace(/\.$/, "");
  return host && host.includes(".") && !host.startsWith("[") ? host : undefined;
}

// https only, and the page's host is the saved one or a subdomain of it.
export function hostMatches(pageUrl: string, saved: string) {
  const url = URL.parse(pageUrl);
  return (
    url?.protocol === "https:" && (url.hostname === saved || url.hostname.endsWith(`.${saved}`))
  );
}

const secretName = (id: string) => `item:${id}`;

const LoginSecret = z.object({ username: z.string(), password: z.string() });
const CardSecret = VaultCard.omit({ kind: true, number: true, cvc: true }).extend({
  number: z.string(),
  cvc: z.string(),
});
const ContactSecret = VaultContact.omit({ kind: true });

const ItemRow = z.object({
  id: z.string(),
  kind: z.enum(["login", "card", "contact"]),
  title: z.string(),
  detail: z.string(),
  botIds: z.string().transform((text) => z.array(z.string()).parse(JSON.parse(text))),
  lastUsedAt: z.string().nullable(),
  lastUsedBotId: z.string().nullable(),
  createdAt: z.string(),
});
type ItemRow = z.infer<typeof ItemRow>;
const AllowedRow = z.object({
  botId: z.string(),
  itemId: z.string(),
  title: z.string(),
  detail: z.string(),
});
const ControlRow = z.object({ control: z.string() });

function brandOf(number: string) {
  if (/^4/.test(number)) return "Visa";
  if (/^(5[1-5]|2[2-7])/.test(number)) return "Mastercard";
  if (/^3[47]/.test(number)) return "Amex";
  if (/^6/.test(number)) return "Discover";
  return "Card";
}

const managerOf = (itemId: string) => {
  const prefix = itemId.slice(0, itemId.indexOf(":"));
  return PasswordManagerId.safeParse(prefix).success ? prefix : undefined;
};

// A card number as pages echo it back: plain, and grouped with spaces or dashes.
export function numberForms(number: string) {
  const groups =
    number.length === 15
      ? [number.slice(0, 4), number.slice(4, 10), number.slice(10)]
      : (number.match(/.{1,4}/g) ?? []);
  return [number, groups.join(" "), groups.join("-")];
}

const allowOnceMs = 10 * 60_000;

const refusal = (error: unknown) => {
  if (error instanceof VaultError) {
    return { status: 409, body: { code: `vault_${error.problem}` } };
  }
  throw error;
};

export type FillTarget = {
  kind: VaultItemKind;
  // A login's saved host. Null for cards and contacts, which fill on any https page.
  host: string | null;
  title: string;
  detail: string;
};

export function createVaultItems({
  db,
  transaction,
  vault,
  managers = noPasswordManagers,
  onChange,
  now = Date.now,
}: {
  db: DatabaseSync;
  transaction: <T>(work: () => T) => T;
  vault: Vault;
  managers?: PasswordManagers;
  onChange: () => void;
  now?: () => number;
}) {
  const columns = `i.id, i.kind, i.title, i.detail, i.last_used_at AS lastUsedAt,
    i.last_used_bot_id AS lastUsedBotId, i.created_at AS createdAt,
    (SELECT json_group_array(b.bot_id) FROM vault_item_bots b WHERE b.item_id = i.id) AS botIds`;
  const selectItems = db.prepare(`SELECT ${columns} FROM vault_items i ORDER BY i.rowid`);
  const selectItem = db.prepare(`SELECT ${columns} FROM vault_items i WHERE i.id = ?`);
  const selectLogins = db.prepare(
    "SELECT id, title, detail FROM vault_items WHERE kind = 'login' AND title = ?",
  );
  const insertItem = db.prepare(
    "INSERT INTO vault_items (id, kind, title, detail, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  const updateItem = db.prepare(
    "UPDATE vault_items SET kind = ?, title = ?, detail = ? WHERE id = ?",
  );
  const deleteItem = db.prepare("DELETE FROM vault_items WHERE id = ?");
  const deleteBots = db.prepare("DELETE FROM vault_item_bots WHERE item_id = ?");
  const insertBot = db.prepare("INSERT INTO vault_item_bots (item_id, bot_id) VALUES (?, ?)");
  const selectControl = db.prepare("SELECT control FROM bots WHERE id = ?");
  const selectAllowed = db.prepare(
    "SELECT bot_id AS botId, item_id AS itemId, title, detail FROM vault_allowed ORDER BY rowid",
  );
  const selectAllow = db.prepare("SELECT 1 FROM vault_allowed WHERE bot_id = ? AND item_id = ?");
  const insertAllow = db.prepare(
    `INSERT INTO vault_allowed (bot_id, item_id, title, detail) VALUES (?, ?, ?, ?)
     ON CONFLICT (bot_id, item_id) DO UPDATE SET title = excluded.title, detail = excluded.detail`,
  );
  const deleteAllow = db.prepare("DELETE FROM vault_allowed WHERE bot_id = ? AND item_id = ?");
  // A login's allow is its id; a contact's is `<id>@<host>`, as it fills on any site.
  const renameAllows = db.prepare(
    `UPDATE vault_allowed SET title = ?,
       detail = CASE WHEN item_id = ? THEN ? ELSE detail END
     WHERE item_id = ? OR item_id LIKE ? || '@%'`,
  );
  const deleteAllowsOf = db.prepare(
    "DELETE FROM vault_allowed WHERE item_id = ? OR item_id LIKE ? || '@%'",
  );
  const markUsed = db.prepare(
    "UPDATE vault_items SET last_used_at = ?, last_used_bot_id = ? WHERE id = ?",
  );

  // `<bot> <item> <host>` to when the owner allowed it once, in memory only.
  const allowedOnce = new Map<string, number>();

  const getItem = (id: string) => {
    const row = selectItem.get(id);
    return row ? ItemRow.parse(row) : undefined;
  };
  const controlOf = (botId: string) => {
    const row = selectControl.get(botId);
    return row ? ControlRow.parse(row).control : undefined;
  };

  async function readSecret<T>(id: string, schema: z.ZodType<T>) {
    const text = await vault.get(secretName(id));
    return text === undefined ? undefined : schema.parse(JSON.parse(text));
  }

  // What a save stores: the row's title and detail, and the secret's JSON.
  async function prepare(input: VaultItemInput, existing: ItemRow | undefined) {
    if (input.kind === "login") {
      const host = vaultHost(input.host);
      if (!host) {
        return { code: "bad_host" } as const;
      }
      const sameHost = existing?.kind === "login" && existing.title === host;
      const duplicate = z
        .array(z.object({ id: z.string(), detail: z.string() }))
        .parse(selectLogins.all(host))
        .some(({ id, detail }) => id !== existing?.id && detail === input.username);
      if (duplicate) {
        return { code: "duplicate_item" } as const;
      }
      let { password } = input;
      if (password === undefined && sameHost && existing) {
        password = (await readSecret(existing.id, LoginSecret))?.password;
      }
      if (password === undefined) {
        return { code: "password_required" } as const;
      }
      const secret = { username: input.username, password };
      return { kind: "login", title: host, detail: input.username, secret } as const;
    }
    if (input.kind === "card") {
      const saved =
        existing?.kind === "card" ? await readSecret(existing.id, CardSecret) : undefined;
      const number = input.number ?? saved?.number;
      if (number === undefined) {
        return { code: "number_required" } as const;
      }
      const cvc = input.cvc ?? saved?.cvc ?? "";
      const brand = brandOf(number);
      const secret = {
        label: input.label,
        holder: input.holder,
        expiry: input.expiry,
        number,
        cvc,
      };
      const detail = `${brand} •••• ${number.slice(-4)}`;
      return { kind: "card", title: input.label || brand, detail, secret } as const;
    }
    const { kind: _kind, ...secret } = input;
    return { kind: "contact", title: input.name, detail: input.email, secret } as const;
  }

  async function save(command: Extract<VaultCommand, { type: "save-vault-item" }>) {
    const existing = command.itemId === undefined ? undefined : getItem(command.itemId);
    if (command.itemId !== undefined && !existing) {
      return { status: 404, body: { code: "unknown_item" } };
    }
    const botIds = [...new Set(command.botIds)];
    for (const botId of botIds) {
      const control = controlOf(botId);
      if (control === undefined) {
        return { status: 409, body: { code: "unknown_bot" } };
      }
      // Only a browser-only bot can't see the page's pixels or a terminal beside it. One ticked
      // before its control changed stays, and is refused at fill time.
      if (control !== "browser" && !existing?.botIds.includes(botId)) {
        return { status: 409, body: { code: "bot_not_browser" } };
      }
    }
    const prepared = await prepare(command.item, existing);
    if ("code" in prepared) {
      return { status: 409, body: { code: prepared.code } };
    }
    const id = existing?.id ?? NodeCrypto.randomUUID();
    // Secret first: a crash leaves an unused secret, never a row without one.
    try {
      await vault.put(secretName(id), JSON.stringify(prepared.secret));
    } catch (error) {
      return refusal(error);
    }
    try {
      transaction(() => {
        if (existing) {
          updateItem.run(prepared.kind, prepared.title, prepared.detail, id);
          deleteBots.run(id);
        } else {
          insertItem.run(
            id,
            prepared.kind,
            prepared.title,
            prepared.detail,
            new Date().toISOString(),
          );
        }
        for (const botId of botIds) {
          insertBot.run(id, botId);
        }
        // An Always allow names a site, and a card never keeps one.
        if (existing && (prepared.kind === "card" || existing.title !== prepared.title)) {
          deleteAllowsOf.run(id, id);
        } else {
          renameAllows.run(prepared.title, id, prepared.detail, id, id);
        }
      });
    } catch (error) {
      if (!existing) {
        await vault.delete(secretName(id)).catch(() => {});
      }
      throw error;
    }
    onChange();
    return { status: 200, body: { itemId: id } };
  }

  async function open(itemId: string): Promise<{ status: number; body: object }> {
    const row = getItem(itemId);
    if (!row) {
      return { status: 404, body: { code: "unknown_item" } };
    }
    if (row.kind === "login") {
      const opened: OpenedVaultItem = {
        item: { kind: "login", host: row.title, username: row.detail },
      };
      return { status: 200, body: opened };
    }
    try {
      if (row.kind === "card") {
        const secret = await readSecret(row.id, CardSecret);
        if (!secret) {
          return { status: 404, body: { code: "unknown_item" } };
        }
        const { number, cvc, ...rest } = secret;
        const opened: OpenedVaultItem = {
          item: { kind: "card", ...rest, last4: number.slice(-4), hasCvc: cvc !== "" },
        };
        return { status: 200, body: opened };
      }
      const secret = await readSecret(row.id, ContactSecret);
      if (!secret) {
        return { status: 404, body: { code: "unknown_item" } };
      }
      const opened: OpenedVaultItem = { item: { kind: "contact", ...secret } };
      return { status: 200, body: opened };
    } catch (error) {
      return refusal(error);
    }
  }

  async function remove(itemId: string) {
    if (!getItem(itemId)) {
      return { status: 404, body: { code: "unknown_item" } };
    }
    transaction(() => {
      deleteBots.run(itemId);
      deleteAllowsOf.run(itemId, itemId);
      deleteItem.run(itemId);
    });
    onChange();
    // Rows first: a crash leaves an orphan secret, never a row whose secret is gone.
    await vault.delete(secretName(itemId)).catch(() => {});
    return { status: 200, body: { ok: true } };
  }

  async function importLogins(logins: { host: string; username: string; password: string }[]) {
    const seen = new Set(
      z
        .array(z.object({ title: z.string(), detail: z.string() }))
        .parse(db.prepare("SELECT title, detail FROM vault_items WHERE kind = 'login'").all())
        .map(({ title, detail }) => JSON.stringify([title, detail])),
    );
    const fresh: { id: string; host: string; username: string; password: string }[] = [];
    for (const login of logins) {
      const host = vaultHost(login.host);
      const key = JSON.stringify([host, login.username]);
      if (host && !seen.has(key)) {
        seen.add(key);
        fresh.push({ ...login, host, id: NodeCrypto.randomUUID() });
      }
    }
    const written: string[] = [];
    try {
      for (const { id, username, password } of fresh) {
        await vault.put(secretName(id), JSON.stringify({ username, password }));
        written.push(id);
      }
      const at = new Date().toISOString();
      transaction(() => {
        for (const { id, host, username } of fresh) {
          insertItem.run(id, "login", host, username, at);
        }
      });
    } catch (error) {
      await Promise.allSettled(written.map((id) => vault.delete(secretName(id))));
      return refusal(error);
    }
    if (fresh.length > 0) {
      onChange();
    }
    return { status: 200, body: { added: fresh.length, skipped: logins.length - fresh.length } };
  }

  // Why this bot can't fill from this item, in words for it, or what the item is.
  function fillable(botId: string, itemId: string): FillTarget | string {
    if (controlOf(botId) !== "browser") {
      return "Only a bot that uses its browser alone can fill from the Vault.";
    }
    if (managerOf(itemId)) {
      const host = managers.hostOf(itemId);
      return host
        ? { kind: "login", host, title: host, detail: "" }
        : "That saved item isn't there. Take a new snapshot.";
    }
    const row = getItem(itemId);
    if (!row?.botIds.includes(botId)) {
      return "That saved item isn't there, or this bot may not use it. Take a new snapshot.";
    }
    return {
      kind: row.kind,
      host: row.kind === "login" ? row.title : null,
      title: row.title,
      detail: row.detail,
    };
  }

  async function readValue(
    botId: string,
    itemId: string,
    kind: VaultItemKind,
    field: FillField,
  ): Promise<string | undefined> {
    if (managerOf(itemId)) {
      return field === "username" || field === "password"
        ? ((await managers.read(botId, itemId, field)) ?? undefined)
        : undefined;
    }
    if (kind === "login") {
      const secret = await readSecret(itemId, LoginSecret);
      return field === "username" || field === "password" ? secret?.[field] : undefined;
    }
    if (kind === "card") {
      const secret = await readSecret(itemId, CardSecret);
      const [month, year] = secret?.expiry.split("/") ?? [];
      const values: Partial<Record<FillField, string | undefined>> = {
        number: secret?.number,
        expiry: secret?.expiry,
        expiry_month: month,
        expiry_year: year && `20${year}`,
        cvc: secret?.cvc,
        holder: secret?.holder,
      };
      return values[field];
    }
    const secret = await readSecret(itemId, ContactSecret);
    const [given = "", ...family] = secret?.name.split(/\s+/) ?? [];
    const values: Partial<Record<FillField, string | undefined>> = {
      ...(secret && {
        name: secret.name,
        given_name: given,
        family_name: family.join(" "),
        email: secret.email,
        phone: secret.phone,
        company: secret.company,
        address: secret.address,
        address2: secret.address2,
        city: secret.city,
        region: secret.region,
        postal_code: secret.postalCode,
        country: secret.country,
      }),
    };
    return values[field];
  }

  const onceKey = (botId: string, itemId: string, host: string) => `${botId} ${itemId} ${host}`;
  const allowKey = (target: FillTarget, itemId: string, host: string) =>
    target.kind === "login" ? itemId : `${itemId}@${host}`;

  return {
    view: async (): Promise<VaultView> => {
      const items = selectItems.all().map((row) => ItemRow.parse(row));
      const allowed = z.array(AllowedRow).parse(selectAllowed.all());
      const managerViews = await managers.view().catch((error: unknown) => {
        console.error(`beebotd: password managers unavailable: ${(error as Error)?.name}`);
        return [];
      });
      return { items, managers: managerViews, allowed };
    },

    run: async (command: VaultCommand): Promise<{ status: number; body: object }> => {
      if (isManagerCommand(command)) {
        return managers.run(command);
      }
      switch (command.type) {
        case "save-vault-item":
          return save(command);
        case "open-vault-item":
          return open(command.itemId);
        case "delete-vault-item":
          return remove(command.itemId);
        case "import-vault-logins":
          return importLogins(command.logins);
        case "forget-vault-allow":
          if (deleteAllow.run(command.botId, command.itemId).changes > 0) {
            onChange();
          }
          return { status: 200, body: { ok: true } };
      }
      return { status: 400, body: { code: "invalid_command" } };
    },

    fillable,

    // What the bot may fill on this page, for its snapshot: logins for this host, and its cards
    // and contacts when the page has fields.
    offers: async (botId: string, pageUrl: string, inputs: boolean) => {
      if (controlOf(botId) !== "browser") {
        return [];
      }
      const url = URL.parse(pageUrl);
      if (url?.protocol !== "https:") {
        return [];
      }
      const mine = selectItems
        .all()
        .map((row) => ItemRow.parse(row))
        .filter(({ botIds }) => botIds.includes(botId))
        .filter(({ kind, title }) => (kind === "login" ? hostMatches(pageUrl, title) : inputs));
      const linked = await managers.candidates(botId, url.hostname).catch(() => []);
      return [...mine, ...linked.map(({ itemId: id, ...rest }) => ({ id, ...rest }))].map(
        ({ id, kind, title, detail }) => ({ item: id, kind, title, detail }),
      );
    },

    // Read only once the call runs. An answer of words is a refusal.
    values: async (botId: string, itemId: string, fields: FillField[]) => {
      const target = fillable(botId, itemId);
      if (typeof target === "string") {
        return target;
      }
      const allowed: readonly string[] = fillFields[target.kind];
      const wrong = fields.find((field) => !allowed.includes(field));
      if (wrong) {
        return `A saved ${target.kind} has no ${wrong}. Use: ${allowed.join(", ")}.`;
      }
      const values: string[] = [];
      for (const field of fields) {
        const value = await readValue(botId, itemId, target.kind, field);
        if (!value) {
          return `That saved ${target.kind} has no ${field}.`;
        }
        values.push(value);
      }
      return values;
    },

    // A login or contact the owner allowed always, or once on this host in the last 10 minutes.
    preapproved: (botId: string, itemId: string, host: string) => {
      const target = fillable(botId, itemId);
      if (typeof target === "string" || target.kind === "card") {
        return false;
      }
      const at = allowedOnce.get(onceKey(botId, itemId, host));
      return (
        selectAllow.get(botId, allowKey(target, itemId, host)) !== undefined ||
        (at !== undefined && now() - at < allowOnceMs)
      );
    },

    allowedOnce: (botId: string, itemId: string, host: string) => {
      allowedOnce.set(onceKey(botId, itemId, host), now());
    },

    // "Always allow" from an approval card, on the host it was approved for: never for a card.
    allowAlways: (botId: string, itemId: string, host: string) => {
      const target = fillable(botId, itemId);
      if (typeof target === "string" || target.kind === "card" || !host) {
        return false;
      }
      const detail = target.kind === "login" ? target.detail : host;
      insertAllow.run(botId, allowKey(target, itemId, host), target.title, detail);
      onChange();
      return true;
    },

    used: (botId: string, itemId: string) => {
      if (!managerOf(itemId) && markUsed.run(new Date().toISOString(), botId, itemId).changes > 0) {
        onChange();
      }
    },

    // The approval card's words. `host` is the page's, which the broker adds to the call.
    describe: (input: Record<string, unknown>) => {
      const itemId = typeof input.item === "string" ? input.item : "";
      const on = typeof input.host === "string" && input.host ? ` on ${input.host}` : "";
      const row = managerOf(itemId) ? undefined : getItem(itemId);
      const host = row ? null : managers.hostOf(itemId);
      if (row?.kind === "login") {
        return `Type the saved login for ${row.title}${row.detail && ` (${row.detail})`}`;
      }
      if (row?.kind === "card") {
        return `Type the saved card ${row.title} (${row.detail})${on}`;
      }
      if (row) {
        return `Type the saved contact info for ${row.title}${on}`;
      }
      return host ? `Type the saved login for ${host}` : undefined;
    },

    close: () => managers.close(),
  };
}

export type VaultItems = ReturnType<typeof createVaultItems>;
