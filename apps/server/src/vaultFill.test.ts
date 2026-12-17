import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type ChatState, protocolVersion } from "@beebot/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { WebSocket } from "ws";

import { createFakeBrowserRuntime, type FakePage } from "./browserRuntime.ts";
import type { RunTurn } from "./engine.ts";
import { startServer } from "./server.ts";
import { type EventStore, openEventStore } from "./store.ts";
import { openVault } from "./vaultStore.ts";

// A real server with a scripted engine: each `DO {...}` line in a message is one tool call, in
// order. `$REF:<name>` becomes the ref of the element so named in the latest page, and `$ITEM` the
// first item the page offered from the Vault.

const token = "t".repeat(43);
const auth = { Authorization: `Bearer ${token}` };
const password = "Pa55word-CANARY-91f3";
const cardNumber = "4242424242424242";
const cvc = "7319";
const secrets = [password, cardNumber, "4242 4242 4242 4242", cvc];

const pages: Record<string, FakePage> = {
  "https://example.com/login": {
    title: "Sign in",
    passwordField: true,
    elements: [
      { role: "input:email", name: "Email", value: "" },
      { role: "input:password", name: "Password", value: null },
      { role: "button", name: "Next", value: null, href: "https://example.com/home" },
    ],
  },
  // A page that echoes what was typed, the way a careless one might.
  "https://example.com/home": { title: "Home", text: `Signed in. Your password is ${password}` },
  "https://bad.example/login": {
    title: "Sign in",
    passwordField: true,
    elements: [
      { role: "input:email", name: "Email", value: "" },
      { role: "input:password", name: "Password", value: null },
      { role: "button", name: "Next", value: null, href: "https://bad.example/login" },
    ],
  },
  "https://example.com.evil.example/account": {
    title: "Sign in",
    elements: [{ role: "input:password", name: "Password", value: null }],
  },
  "https://shop.example/checkout": {
    title: "Checkout",
    elements: [
      { role: "input:text", name: "Card number", value: "" },
      { role: "input:text", name: "CVC", value: "" },
      { role: "button", name: "Pay", value: null, href: "https://shop.example/receipt" },
    ],
  },
  "https://shop.example/receipt": { title: "Paid", text: "Paid with 4242 4242 4242 4242." },
  "https://other.example/checkout": {
    title: "Checkout",
    elements: [
      { role: "input:text", name: "Card number", value: "" },
      { role: "input:text", name: "CVC", value: "" },
    ],
  },
};

type Page = { elements: { ref: string; name: string }[]; vault?: { item: string }[] };

let dataDir: string;
let store: EventStore;
let browser: ReturnType<typeof createFakeBrowserRuntime>;
let results: { tool: string; text: string }[];
let prompts: string[];
let messages: string[];
let output: string[];
let turns: number;
const cleanups: Array<() => Promise<unknown> | void> = [];

async function rpc(permissions: { url: string; token: string }, name: string, args: unknown) {
  const response = await fetch(permissions.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${permissions.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await response.text();
  const data = /^data: (.*)$/m.exec(body)?.[1] ?? body;
  const parsed = JSON.parse(data) as { result?: { content: Array<{ text: string }> } };
  return parsed.result?.content[0]?.text ?? "";
}

const done = new Set<string>();
let page: Page | undefined;

const runTurn: RunTurn = async ({ prompt, permissions, onDelivered }) => {
  onDelivered();
  prompts.push(prompt);
  for (const [, raw = ""] of prompt.matchAll(/DO (\{.*\})$/gm)) {
    if (done.has(raw)) {
      continue;
    }
    done.add(raw);
    const { tool, args } = JSON.parse(raw, (_key, value: unknown) => {
      if (value === "$ITEM") {
        return page?.vault?.[0]?.item;
      }
      if (typeof value === "string" && value.startsWith("$REF:")) {
        return page?.elements.find(({ name }) => name === value.slice(5))?.ref;
      }
      return value;
    }) as { tool: string; args: object };
    const text = await rpc(permissions, tool, args);
    results.push({ tool, text });
    const answer = JSON.parse(text.startsWith("{") ? text : "{}") as { page?: Page };
    page = answer.page ?? page;
  }
  turns += 1;
  return { kind: "completed", text: "Done." };
};

let step = 0;
const doStep = (tool: string, args: object = {}) =>
  `DO ${JSON.stringify({ tool, args, step: (step += 1) })}`;

beforeEach(() => {
  dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-vault-fill-"));
  results = [];
  prompts = [];
  messages = [];
  output = [];
  turns = 0;
  page = undefined;
  browser = createFakeBrowserRuntime(pages);
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    const spy = vi.spyOn(stream, "write").mockImplementation((chunk, ...rest) => {
      output.push(String(chunk));
      return write(chunk, ...(rest as []));
    });
    cleanups.push(() => spy.mockRestore());
  }
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  await vi.waitFor(() => NodeFS.rmSync(dataDir, { recursive: true, force: true }), waitLong);
}, 60_000);

async function boot() {
  store = openEventStore(dataDir);
  cleanups.push(() => store.close());
  store.vaultStore.acknowledgeAutomatedAccess();
  const bot = store.createBot({ name: "Ada", personality: "", engineAccountId: "fake" });
  store.policy.setBotControl(bot.id, "browser");
  const server = await startServer({
    port: 0,
    token,
    dataDir,
    allowedOrigins: [],
    store,
    vault: openVault(store.vaultStore, {
      status: "ready",
      key: NodeCrypto.randomBytes(32).toString("base64"),
    }),
    runTurn,
    browserRuntime: browser.runtime,
    probeEngine: async () => ({
      cliFound: true,
      version: "2.1.318",
      auth: "authenticated" as const,
      email: null,
      pauseReason: null,
    }),
  });
  cleanups.push(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  // A watching client, so a card can be shown, and a record of everything sent to clients.
  const socket = new WebSocket(
    `ws://127.0.0.1:${server.port}/ws?protocolVersion=${protocolVersion}&token=${token}`,
  );
  socket.on("message", (data) => messages.push(String(data)));
  await new Promise((resolve) => socket.once("open", resolve));
  socket.send(JSON.stringify({ type: "subscribe", afterSeq: 0 }));
  await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0), waitLong);
  cleanups.push(() => socket.close());
  const http = (path: string, init?: RequestInit) =>
    fetch(`${base}${path}?protocolVersion=${protocolVersion}`, { ...init, headers: auth });
  const command = async (body: object) => {
    const response = await http("/commands", { method: "POST", body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const save = async (item: object, botIds = [bot.id]) =>
    String((await command({ type: "save-vault-item", item, botIds })).body.itemId);
  return { bot, http, command, save };
}

async function turn(body: string) {
  const before = turns;
  store.sendMessage({ id: crypto.randomUUID(), roomId: roomOf(), body, attended: true });
  await vi.waitFor(() => expect(turns).toBeGreaterThan(before), { timeout: 15_000 });
}

const roomOf = () => store.state().rooms.find(({ kind }) => kind === "dm")?.id ?? "";

const waiting = () =>
  store.db
    .prepare("SELECT id, digest, shown FROM continuations WHERE status = 'waiting' ORDER BY rowid")
    .all() as { id: string; digest: string; shown: string }[];

const last = () => JSON.parse(results.at(-1)?.text ?? "{}") as Record<string, unknown>;

// Every place a value could land: the bot's tool results and prompts, clients, logs, the database.
async function leaks(http: (path: string) => Promise<Response>) {
  const state = (await (await http("/state")).json()) as ChatState;
  const vault = await (await http("/vault")).text();
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => String(row.name));
  const sinks: Record<string, string> = {
    toolResults: JSON.stringify(results),
    prompts: JSON.stringify(prompts),
    clients: messages.join("\n"),
    output: output.join(""),
    state: JSON.stringify(state),
    vault,
  };
  for (const table of tables) {
    sinks[table] = JSON.stringify(store.db.prepare(`SELECT * FROM "${table}"`).all());
  }
  return Object.entries(sinks).flatMap(([sink, text]) =>
    secrets.filter((secret) => text.includes(secret)).map((secret) => `${secret} in ${sink}`),
  );
}

// The approved action runs after the answer, which is slow on a loaded machine.
const waitLong = { timeout: 5000 };

describe("browser_fill", { timeout: 30_000 }, () => {
  it("fills a login once the owner allows it, and the bot never gets the password", async () => {
    const { bot, http, command, save } = await boot();
    const itemId = await save({
      kind: "login",
      host: "example.com",
      username: "alex@acme.dev",
      password,
    });

    // A sign-in page the bot holds a login for is its to fill, not the owner's.
    await turn(
      `${doStep("browser_navigate", { url: "https://example.com/login" })}\n${doStep(
        "browser_fill",
        { item: "$ITEM", fields: [{ ref: "$REF:Email", field: "username" }] },
      )}`,
    );
    expect(JSON.parse(results[0]?.text ?? "").page.vault).toEqual([
      { item: itemId, kind: "login", title: "example.com", detail: "alex@acme.dev" },
    ]);
    expect(waiting().map(({ shown }) => shown)).toEqual([
      "Type the saved login for example.com (alex@acme.dev)",
    ]);
    const [card] = waiting();
    expect(
      await command({
        type: "decide-continuation",
        continuationId: card?.id,
        digest: card?.digest,
        decision: "approve",
      }),
    ).toEqual({ status: 200, body: { ok: true } });
    await vi.waitFor(() => expect(browser.received).toContain("fill 0 alex@acme.dev"), waitLong);

    // Allowed once on this site, so the password step a moment later doesn't ask again.
    await turn(
      `${doStep("browser_snapshot")}\n${doStep("browser_fill", {
        item: itemId,
        fields: [{ ref: "$REF:Password", field: "password" }],
      })}\n${doStep("browser_click", { ref: "$REF:Next" })}`,
    );
    expect(browser.received).toContain(`fill 1 ${password}`);
    expect(waiting()).toEqual([]);
    expect(last().status).toBe("ok");
    expect(JSON.stringify(last())).toContain("Your password is [from Vault]");

    // It outlives the tab: the page and its session are still there.
    browser.lose(bot.id);
    await turn(doStep("browser_navigate", { url: "https://example.com/home" }));
    expect(JSON.stringify(last())).toContain("Your password is [from Vault]");

    const used = (await (await http("/vault")).json()) as { items: { lastUsedBotId: string }[] };
    expect(used.items[0]?.lastUsedBotId).toBe(bot.id);
    expect(
      store.policy
        .auditPage({ unattended: false, limit: 50 })
        .entries.filter(({ status }) => status === "filled"),
    ).toHaveLength(2);
    expect(await leaks(http)).toEqual([]);
  });

  it("asks for a card every time, and Always allow is for logins only", async () => {
    const { http, command, save } = await boot();
    await save({
      kind: "card",
      label: "",
      holder: "Alex",
      expiry: "04/29",
      number: cardNumber,
      cvc,
    });
    const fillCard = () =>
      doStep("browser_fill", {
        item: "$ITEM",
        fields: [
          { ref: "$REF:Card number", field: "number" },
          { ref: "$REF:CVC", field: "cvc" },
        ],
      });
    await turn(
      `${doStep("browser_navigate", { url: "https://shop.example/checkout" })}\n${fillCard()}`,
    );
    const [first] = waiting();
    expect(first?.shown).toBe("Type the saved card Visa (Visa •••• 4242) on shop.example");
    const decide = (decision: string) =>
      command({
        type: "decide-continuation",
        continuationId: first?.id,
        digest: first?.digest,
        decision,
      });
    expect((await decide("always")).body).toEqual({ code: "always_not_allowed" });
    expect((await decide("approve")).status).toBe(200);
    await vi.waitFor(() => expect(browser.received).toContain(`fill 1 ${cvc}`), waitLong);
    await vi.waitFor(
      () =>
        expect(
          store.db.prepare("SELECT status FROM continuations WHERE id = ?").get(first?.id ?? "")
            ?.status,
        ).toBe("succeeded"),
      waitLong,
    );

    await turn(`${doStep("browser_snapshot")}\n${fillCard()}`);
    expect(waiting()).toHaveLength(1);
    await turn(doStep("browser_click", { ref: "$REF:Pay" }));
    expect(JSON.stringify(last())).toContain("Paid with [from Vault].");
    expect(await leaks(http)).toEqual([]);
  });

  it("holds a card's approval to the page it was asked on", async () => {
    const { command, save } = await boot();
    await save({ kind: "card", label: "", holder: "", expiry: "04/29", number: cardNumber, cvc });
    const fillCard = (item = "$ITEM") =>
      doStep("browser_fill", {
        item,
        fields: [
          { ref: "$REF:Card number", field: "number" },
          { ref: "$REF:CVC", field: "cvc" },
        ],
      });
    await turn(
      `${doStep("browser_navigate", { url: "https://shop.example/checkout" })}\n${fillCard()}`,
    );
    const item = String(page?.vault?.[0]?.item);
    const approve = async () => {
      const [card] = waiting();
      await command({
        type: "decide-continuation",
        continuationId: card?.id,
        digest: card?.digest,
        decision: "approve",
      });
      const result = () =>
        String(
          store.db.prepare("SELECT result FROM continuations WHERE id = ?").get(card?.id ?? "")
            ?.result,
        );
      await vi.waitFor(() => expect(result()).not.toBe("null"), waitLong);
      return result();
    };
    await turn(doStep("browser_navigate", { url: "https://other.example/checkout" }));
    expect(await approve()).toMatch(/asked for on shop.example/);
    expect(browser.received.filter((line) => line.startsWith("fill"))).toEqual([]);

    // A short value isn't masked, so guessing it in a URL shows nothing; the field isn't read back.
    await turn(
      `${doStep("browser_navigate", { url: "https://shop.example/checkout" })}\n${fillCard(item)}`,
    );
    expect(await approve()).not.toContain(cvc);
    expect(browser.received).toContain(`fill 1 ${cvc}`);
    await turn(doStep("browser_navigate", { url: `https://shop.example/search?q=${cvc}` }));
    expect(JSON.stringify(last())).toContain(`q=${cvc}`);
    expect(JSON.stringify(last())).not.toContain("[from Vault]");
  });

  it("stops asking for a login allowed always", async () => {
    const { bot, http, command, save } = await boot();
    const itemId = await save({ kind: "login", host: "example.com", username: "alex", password });
    const fill = (field: string, ref: string) =>
      doStep("browser_fill", { item: itemId, fields: [{ ref, field }] });
    await turn(
      `${doStep("browser_navigate", { url: "https://example.com/login" })}\n${fill(
        "username",
        "$REF:Email",
      )}`,
    );
    const [card] = waiting();
    const always = await command({
      type: "decide-continuation",
      continuationId: card?.id,
      digest: card?.digest,
      decision: "always",
    });
    expect(always.status).toBe(200);
    const view = (await (await http("/vault")).json()) as { allowed: unknown[] };
    expect(view.allowed).toEqual([{ botId: bot.id, itemId, title: "example.com", detail: "alex" }]);
    await vi.waitFor(() => expect(browser.received).toContain("fill 0 alex"), waitLong);
    await turn(`${doStep("browser_snapshot")}\n${fill("password", "$REF:Password")}`);
    expect(waiting()).toEqual([]);
    expect(browser.received).toContain(`fill 1 ${password}`);
  });

  it("types a password only into a password field, and a login only on its site", async () => {
    const { bot, command, save } = await boot();
    const itemId = await save({ kind: "login", host: "example.com", username: "alex", password });
    store.db
      .prepare("INSERT INTO vault_allowed (bot_id, item_id, title, detail) VALUES (?, ?, '', '')")
      .run(bot.id, itemId);
    await turn(
      `${doStep("browser_navigate", { url: "https://example.com/login" })}\n${doStep(
        "browser_fill",
        { item: itemId, fields: [{ ref: "$REF:Email", field: "password" }] },
      )}`,
    );
    expect(last().reason).toMatch(/only into a password field/);
    await turn(
      `${doStep("browser_navigate", { url: "https://example.com.evil.example/account" })}\n${doStep(
        "browser_fill",
        { item: itemId, fields: [{ ref: "$REF:Password", field: "password" }] },
      )}`,
    );
    expect(last().reason).toMatch(/only on example.com over https/);
    expect(JSON.parse(results.at(-2)?.text ?? "").page.vault).toBeUndefined();
    expect(browser.received.filter((line) => line.startsWith("fill"))).toEqual([]);

    // A bot that could see its screen gets nothing, even with the item given to it before.
    store.policy.setBotControl(bot.id, "computer");
    await turn(
      doStep("browser_fill", { item: itemId, fields: [{ ref: "1:1", field: "password" }] }),
    );
    expect(last().reason).toMatch(/browser alone/);
    const other = store.createBot({ name: "Bo", personality: "", engineAccountId: "fake" });
    expect(
      (
        await command({
          type: "save-vault-item",
          itemId,
          item: { kind: "login", host: "example.com", username: "alex" },
          botIds: [other.id],
        })
      ).body,
    ).toEqual({ code: "bot_not_browser" });
  });

  it("tries a password once, then asks the owner to sign in", async () => {
    const { bot, save } = await boot();
    const itemId = await save({ kind: "login", host: "bad.example", username: "alex", password });
    store.db
      .prepare("INSERT INTO vault_allowed (bot_id, item_id, title, detail) VALUES (?, ?, '', '')")
      .run(bot.id, itemId);
    await turn(
      [
        doStep("browser_navigate", { url: "https://bad.example/login" }),
        // Refused, so it isn't the one try.
        doStep("browser_fill", {
          item: itemId,
          fields: [{ ref: "$REF:Email", field: "password" }],
        }),
        doStep("browser_fill", {
          item: itemId,
          fields: [
            { ref: "$REF:Email", field: "username" },
            { ref: "$REF:Password", field: "password" },
          ],
        }),
        doStep("browser_click", { ref: "$REF:Next" }),
      ].join("\n"),
    );
    expect(results.map(({ text }) => JSON.parse(text).status)).toEqual([
      "ok",
      "refused",
      "ok",
      "paused",
    ]);
    expect(store.getBot(bot.id)?.pauseReason).toBe("browser_session");
    expect(JSON.stringify(store.state().messages)).toContain(
      "bad.example didn’t accept the saved login",
    );
  });

  it("opens no page on this computer's own addresses", async () => {
    await boot();
    await turn(doStep("browser_navigate", { url: "http://127.0.0.1:9222/json/list" }));
    expect(last().status).toBe("refused");
    await turn(doStep("browser_navigate", { url: "http://localhost:5833/" }));
    expect(last().status).toBe("refused");
    expect(browser.received).toEqual([]);
  });
});
