import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { type EventStore, openEventStore } from "./store.ts";
import {
  createVaultItems,
  hostMatches,
  noPasswordManagers,
  type PasswordManagers,
  vaultHost,
} from "./vaultItems.ts";
import { openVault } from "./vaultStore.ts";

const password = "Hunter2-Correct-Horse";
const cardNumber = "4242424242424242";
// Four digits, so random ciphertext bytes almost never spell it.
const cvc = "7319";

let dataDir: string;
let store: EventStore;

beforeEach(() => {
  dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-vault-items-"));
  store = openEventStore(dataDir);
});

afterEach(() => {
  store.close();
  NodeFS.rmSync(dataDir, { recursive: true, force: true });
});

function setup(managers: PasswordManagers = noPasswordManagers) {
  const vault = openVault(store.vaultStore, {
    status: "ready",
    key: NodeCrypto.randomBytes(32).toString("base64"),
  });
  let changes = 0;
  const items = createVaultItems({
    db: store.db,
    transaction: store.tx.transaction,
    vault,
    managers,
    onChange: () => {
      changes += 1;
    },
  });
  const bot = (control: "browser" | "computer" = "browser") => {
    const { id } = store.createBot({ name: "Ada", personality: "", engineAccountId: "fake" });
    store.policy.setBotControl(id, control);
    return id;
  };
  const login = (host: string, username: string, botIds: string[] = [], pass = password) =>
    items.run({
      type: "save-vault-item",
      item: { kind: "login", host, username, password: pass },
      botIds,
    });
  return { items, vault, bot, login, changes: () => changes };
}

const contactInput = {
  kind: "contact",
  name: "",
  email: "alex@acme.dev",
  phone: "",
  company: "",
  address: "",
  address2: "",
  city: "",
  region: "",
  postalCode: "",
  country: "",
} as const;

const idOf = (result: { body: object }) => (result.body as { itemId: string }).itemId;

// Every byte the database keeps, WAL included.
function databaseText() {
  return NodeFS.readdirSync(dataDir)
    .filter((name) => name.startsWith("beebot.db"))
    .map((name) => NodeFS.readFileSync(NodePath.join(dataDir, name)).toString("latin1"))
    .join("");
}

describe("hosts", () => {
  it("keeps a bare lowercase host, and refuses one without a dot", () => {
    expect(vaultHost("HTTPS://www.GitHub.com:443/login?x=1")).toBe("github.com");
    expect(vaultHost("accounts.google.com/")).toBe("accounts.google.com");
    expect(vaultHost("localhost")).toBeUndefined();
    expect(vaultHost("[::1]")).toBeUndefined();
    expect(vaultHost("")).toBeUndefined();
  });

  it("matches the saved host or a subdomain, over https only", () => {
    expect(hostMatches("https://github.com/login", "github.com")).toBe(true);
    expect(hostMatches("https://gist.github.com/", "github.com")).toBe(true);
    expect(hostMatches("http://github.com/login", "github.com")).toBe(false);
    expect(hostMatches("https://evilgithub.com/", "github.com")).toBe(false);
    expect(hostMatches("https://github.com.evil.example/", "github.com")).toBe(false);
    expect(hostMatches("https://github.com/", "gist.github.com")).toBe(false);
  });
});

describe("saving items", () => {
  it("returns no password, card number or CVC, and keeps none in the database", async () => {
    const { items, bot, login } = setup();
    const botId = bot();
    const saved = await login("https://www.GitHub.com/", "alex@acme.dev", [botId]);
    expect(saved.status).toBe(200);
    const card = await items.run({
      type: "save-vault-item",
      item: { kind: "card", label: "", holder: "Alex", expiry: "04/29", number: cardNumber, cvc },
      botIds: [botId],
    });
    const view = await items.view();
    expect(
      view.items.map(({ kind, title, detail, botIds }) => ({ kind, title, detail, botIds })),
    ).toEqual([
      { kind: "login", title: "github.com", detail: "alex@acme.dev", botIds: [botId] },
      { kind: "card", title: "Visa", detail: "Visa •••• 4242", botIds: [botId] },
    ]);
    const opened = await items.run({ type: "open-vault-item", itemId: idOf(card) });
    expect(opened.body).toEqual({
      item: {
        kind: "card",
        label: "",
        holder: "Alex",
        expiry: "04/29",
        last4: "4242",
        hasCvc: true,
      },
    });
    const openedLogin = await items.run({ type: "open-vault-item", itemId: idOf(saved) });
    expect(openedLogin.body).toEqual({
      item: { kind: "login", host: "github.com", username: "alex@acme.dev" },
    });
    const text = JSON.stringify([view, opened, openedLogin, saved, card]) + databaseText();
    expect([password, cardNumber, cvc].filter((secret) => text.includes(secret))).toEqual([]);
  });

  it("refuses a duplicate login, a bad host, a missing password or card number", async () => {
    const { items, login } = setup();
    await login("github.com", "alex");
    expect((await login("www.github.com", "alex")).body).toEqual({ code: "duplicate_item" });
    expect((await login("intranet", "alex")).body).toEqual({ code: "bad_host" });
    const noPassword = await items.run({
      type: "save-vault-item",
      item: { kind: "login", host: "gitlab.com", username: "alex" },
      botIds: [],
    });
    expect(noPassword.body).toEqual({ code: "password_required" });
    const noNumber = await items.run({
      type: "save-vault-item",
      item: { kind: "card", label: "", holder: "", expiry: "04/29" },
      botIds: [],
    });
    expect(noNumber.body).toEqual({ code: "number_required" });
    const unknown = await items.run({
      type: "save-vault-item",
      itemId: NodeCrypto.randomUUID(),
      item: { kind: "login", host: "gitlab.com", username: "alex", password },
      botIds: [],
    });
    expect(unknown).toEqual({ status: 404, body: { code: "unknown_item" } });
  });

  it("keeps the password on an edit, but wants it again when the host changes", async () => {
    const { items, vault, login } = setup();
    const itemId = idOf(await login("github.com", "alex"));
    const edit = (host: string) =>
      items.run({
        type: "save-vault-item",
        itemId,
        item: { kind: "login", host, username: "alex2" },
        botIds: [],
      });
    expect((await edit("github.com")).status).toBe(200);
    expect(JSON.parse((await vault.get(`item:${itemId}`)) ?? "")).toEqual({
      username: "alex2",
      password,
    });
    expect((await edit("evil.example")).body).toEqual({ code: "password_required" });
  });

  it("gives an item only to bots that exist and use their browser alone", async () => {
    const { bot, login } = setup();
    expect((await login("github.com", "a", [NodeCrypto.randomUUID()])).body).toEqual({
      code: "unknown_bot",
    });
    expect((await login("github.com", "a", [bot("computer")])).body).toEqual({
      code: "bot_not_browser",
    });
  });

  it("deletes an item's rows and its secret", async () => {
    const { items, vault, bot, login } = setup();
    const botId = bot();
    const itemId = idOf(await login("github.com", "alex", [botId]));
    items.allowAlways(botId, itemId, "github.com");
    expect((await items.view()).allowed).toHaveLength(1);
    expect(await items.run({ type: "delete-vault-item", itemId })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(await items.view()).toEqual({ items: [], managers: [], allowed: [] });
    expect(await vault.get(`item:${itemId}`)).toBeUndefined();
  });
});

describe("importing logins", () => {
  it("adds new ones and skips duplicates, here or in the file", async () => {
    const { items, login, changes } = setup();
    await login("github.com", "alex");
    const before = changes();
    const result = await items.run({
      type: "import-vault-logins",
      logins: [
        { host: "https://github.com/session", username: "alex", password: "x1-password" },
        { host: "gitlab.com", username: "alex", password: "x2-password" },
        { host: "www.gitlab.com", username: "alex", password: "x3-password" },
        { host: "nodot", username: "alex", password: "x4-password" },
        { host: "gitlab.com", username: "sam", password: "x5-password" },
      ],
    });
    expect(result).toEqual({ status: 200, body: { added: 2, skipped: 3 } });
    expect(changes()).toBe(before + 1);
    const view = await items.view();
    expect(view.items.map(({ title, detail, botIds }) => [title, detail, botIds])).toEqual([
      ["github.com", "alex", []],
      ["gitlab.com", "alex", []],
      ["gitlab.com", "sam", []],
    ]);
    expect(databaseText().includes("x2-password")).toBe(false);
  });
});

describe("filling", () => {
  it("offers logins for the page's host and the bot's cards and contacts on a form", async () => {
    const { items, bot, login } = setup();
    const botId = bot();
    const other = bot();
    const github = idOf(await login("github.com", "alex", [botId]));
    await login("gitlab.com", "alex", [botId]);
    await login("github.com", "sam", [other]);
    const contact = idOf(
      await items.run({
        type: "save-vault-item",
        item: {
          kind: "contact",
          name: "Alex Smith",
          email: "alex@acme.dev",
          phone: "",
          company: "",
          address: "",
          address2: "",
          city: "",
          region: "",
          postalCode: "",
          country: "",
        },
        botIds: [botId],
      }),
    );
    const offered = async (url: string, inputs: boolean) =>
      (await items.offers(botId, url, inputs)).map(({ item }) => item);
    expect(await offered("https://gist.github.com/login", false)).toEqual([github]);
    expect(await offered("https://gist.github.com/login", true)).toEqual([github, contact]);
    expect(await offered("http://github.com/login", true)).toEqual([]);
    expect(await items.values(botId, contact, ["given_name", "family_name"])).toEqual([
      "Alex",
      "Smith",
    ]);
    expect(await items.values(botId, github, ["cvc"])).toMatch(/has no cvc/);
    expect(await items.values(other, github, ["password"])).toMatch(/may not use it/);
  });

  it("refuses a bot with a desktop, even one that was given the item", async () => {
    const { items, bot, login } = setup();
    const botId = bot();
    const itemId = idOf(await login("github.com", "alex", [botId]));
    store.policy.setBotControl(botId, "computer");
    expect(items.fillable(botId, itemId)).toMatch(/browser alone/);
    expect(await items.offers(botId, "https://github.com/", true)).toEqual([]);
  });

  it("never allows a card always, and remembers a login allowed once for 10 minutes", async () => {
    let now = 0;
    const { bot, login, vault } = setup();
    const items = createVaultItems({
      db: store.db,
      transaction: store.tx.transaction,
      vault,
      onChange: () => {},
      now: () => now,
    });
    const botId = bot();
    const itemId = idOf(await login("github.com", "alex", [botId]));
    const card = idOf(
      await items.run({
        type: "save-vault-item",
        item: { kind: "card", label: "Work", holder: "", expiry: "04/29", number: cardNumber },
        botIds: [botId],
      }),
    );
    expect(items.allowAlways(botId, card, "shop.example")).toBe(false);
    items.allowedOnce(botId, card, "shop.example");
    expect(items.preapproved(botId, card, "shop.example")).toBe(false);
    items.allowedOnce(botId, itemId, "github.com");
    expect(items.preapproved(botId, itemId, "github.com")).toBe(true);
    expect(items.preapproved(botId, itemId, "gist.github.com")).toBe(false);
    now += 10 * 60_000;
    expect(items.preapproved(botId, itemId, "github.com")).toBe(false);
    expect(items.allowAlways(botId, itemId, "github.com")).toBe(true);
    expect(items.preapproved(botId, itemId, "gist.github.com")).toBe(true);
  });

  it("keeps a contact's Always allow to the site it was given on", async () => {
    const { items, bot } = setup();
    const botId = bot();
    const contact = idOf(
      await items.run({
        type: "save-vault-item",
        item: { ...contactInput, name: "Alex Smith" },
        botIds: [botId],
      }),
    );
    expect(items.describe({ item: contact, host: "shop.example" })).toBe(
      "Type the saved contact info for Alex Smith on shop.example",
    );
    expect(items.allowAlways(botId, contact, "shop.example")).toBe(true);
    expect(items.preapproved(botId, contact, "shop.example")).toBe(true);
    expect(items.preapproved(botId, contact, "evil.example")).toBe(false);
    expect((await items.view()).allowed).toEqual([
      { botId, itemId: `${contact}@shop.example`, title: "Alex Smith", detail: "shop.example" },
    ]);
    await items.run({ type: "delete-vault-item", itemId: contact });
    expect((await items.view()).allowed).toEqual([]);
  });
});

describe("password managers", () => {
  it("passes their commands on and lists their state", async () => {
    const seen: string[] = [];
    const { items } = setup({
      ...noPasswordManagers,
      view: async () => [
        {
          id: "bitwarden-secrets",
          supported: true,
          status: "off",
          account: null,
          vaults: [],
          vaultIds: [],
          botIds: [],
        },
      ],
      run: async (command) => {
        seen.push(command.type);
        return { status: 409, body: { code: "pm_denied" } };
      },
    });
    expect(await items.run({ type: "cancel-password-manager", manager: "1password" })).toEqual({
      status: 409,
      body: { code: "pm_denied" },
    });
    expect(seen).toEqual(["cancel-password-manager"]);
    expect((await items.view()).managers.map(({ id }) => id)).toEqual(["bitwarden-secrets"]);
  });
});
