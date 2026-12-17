// @vitest-environment jsdom
import type { Bot, VaultItem, VaultView } from "@beebot/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ConnectionState } from "../serverConnection";

const { postCommand, fetchVault } = vi.hoisted(() => ({
  postCommand: vi.fn(),
  fetchVault: vi.fn(),
}));
vi.mock("../serverConnection", () => ({ postCommand, fetchVault }));

const { VaultPage } = await import("./VaultPage");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const bot = (id: string, name: string, control: Bot["control"]) => ({ id, name, control }) as Bot;
const bots = [
  bot("ada", "Ada", "browser"),
  bot("max", "Max", "browser"),
  bot("rex", "Rex", "none"),
  bot("pip", "Pip", "computer"),
];

const item = (
  id: string,
  kind: VaultItem["kind"],
  title: string,
  detail: string,
  botIds: string[],
) => ({
  id,
  kind,
  title,
  detail,
  botIds,
  lastUsedAt: null,
  lastUsedBotId: null,
  createdAt: "2026-12-01T00:00:00.000Z",
});

const view: VaultView = {
  items: [
    item("1", "login", "github.com", "alex@acme.dev", ["ada", "max"]),
    item("2", "login", "linear.app", "alex@acme.dev", ["ada"]),
    item("3", "login", "vercel.com", "ops@acme.dev", []),
    item("4", "card", "Work Visa", "Visa •••• 4242", ["max"]),
    item("5", "contact", "Alex Kim", "alex@acme.dev", []),
  ],
  managers: [
    {
      id: "1password",
      supported: true,
      status: "off",
      account: null,
      vaults: [],
      vaultIds: [],
      botIds: [],
    },
  ],
  allowed: [],
};

const connection = { chat: { bots }, vaultRevision: 0 } as unknown as ConnectionState;

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  postCommand.mockReset();
  fetchVault.mockReset();
  HTMLDialogElement.prototype.showModal = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show(result: unknown = { ok: true, view }) {
  fetchVault.mockResolvedValue(result);
  await act(async () => root.render(<VaultPage connection={connection} onOpenKeys={vi.fn()} />));
}

const rows = () =>
  [...host.querySelectorAll("[data-vault-row]")].map(
    (row) => row.querySelector("span span")?.textContent,
  );
const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent?.replace(/\s+/g, " ").trim() === name ||
      candidate.getAttribute("aria-label") === name,
  ) as HTMLButtonElement;
const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
function type(input: HTMLInputElement, value: string) {
  act(() => {
    setValue?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const field = (label: string) => {
  const target = [...document.querySelectorAll("label")].find(
    (candidate) => candidate.textContent === label,
  );
  return document.getElementById(target?.htmlFor ?? "") as HTMLInputElement;
};

it("shows skeleton rows until the Vault arrives, then the rows", async () => {
  let answer: (value: unknown) => void = () => undefined;
  fetchVault.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  act(() => root.render(<VaultPage connection={connection} onOpenKeys={vi.fn()} />));
  expect(host.querySelector('[aria-label="Loading saved items"]')).not.toBeNull();
  await act(async () => answer({ ok: true, view }));
  expect(host.querySelector('[aria-label="Loading saved items"]')).toBeNull();
  expect(rows()).toEqual(["github.com", "linear.app", "vercel.com", "Work Visa", "Alex Kim"]);
  expect(host.textContent).toContain("Ada, Max");
  expect(host.textContent).toContain("No bots yet");
});

it("says when the Vault can't be read and tries again", async () => {
  await show({ ok: false, detail: "GET /vault answered 500" });
  expect(host.textContent).toContain("Bee Bot couldn’t open the Vault on this computer.");
  await act(async () => button("Details").click());
  expect(host.textContent).toContain("GET /vault answered 500");
  fetchVault.mockResolvedValue({ ok: true, view });
  await act(async () => button("Try again").click());
  expect(rows()).toHaveLength(5);
});

it("counts each tab, and narrows them by search and by bot", async () => {
  await show();
  const tabs = () =>
    [...host.querySelectorAll("button[aria-pressed]")]
      .map((tab) => tab.textContent)
      .filter((text) => /^(All|Logins|Payments|More|Contact)/.test(text ?? ""));
  expect(tabs()).toEqual(["All5", "Logins3", "Payments1", "More"]);

  act(() => button("Payments1").click());
  expect(rows()).toEqual(["Work Visa"]);
  act(() => button("Contact info 1").click());
  expect(rows()).toEqual(["Alex Kim"]);
  expect(tabs()).toEqual(["All5", "Logins3", "Payments1", "Contact info 1"]);

  act(() => button("All5").click());
  type(host.querySelector('input[type="search"]') as HTMLInputElement, "ACME");
  expect(rows()).toEqual(["github.com", "linear.app", "vercel.com", "Alex Kim"]);
  expect(tabs()).toEqual(["All4", "Logins3", "Payments0", "More"]);

  type(host.querySelector('input[type="search"]') as HTMLInputElement, "4242");
  expect(rows()).toEqual(["Work Visa"]);

  type(host.querySelector('input[type="search"]') as HTMLInputElement, "zzz");
  expect(host.textContent).toContain("No items match “zzz”");
  act(() => button("Clear search").click());

  act(() => button("Max").click());
  expect(rows()).toEqual(["github.com", "Work Visa"]);
  act(() => button("Not shared with a bot").click());
  expect(rows()).toEqual(["vercel.com", "Alex Kim"]);
  expect(tabs()).toEqual(["All2", "Logins1", "Payments0", "More"]);
});

it("checks a new login before saving it, and offers only browser bots", async () => {
  await show();
  act(() => button("Login").click());
  const save = () => act(() => button("Save login").click());

  save();
  expect(document.body.textContent).toContain("Add the website this login is for.");
  expect(document.body.textContent).toContain("Add the password.");

  type(field("Website"), "not a site");
  save();
  expect(document.body.textContent).toContain("That isn’t a web address. Try notasite.com.");

  type(field("Website"), "https://www.GitHub.com/login");
  type(field("Username or email"), "ALEX@acme.dev");
  save();
  expect(document.body.textContent).toContain("You already have this login. Edit it instead.");

  const boxes = [...document.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')];
  expect(boxes.map((box) => box.disabled)).toEqual([false, false, true, true]);
  expect(document.body.textContent).toContain("No computer");
  expect(document.body.textContent).toContain("Sees its whole screen");
  expect(postCommand).not.toHaveBeenCalled();

  postCommand.mockResolvedValue({ ok: true, body: {} });
  fetchVault.mockResolvedValue({ ok: true, view });
  type(field("Username or email"), "second@acme.dev");
  type(field("Password"), "hunter2");
  act(() => boxes[0]?.click());
  await act(async () => button("Save login").click());
  expect(postCommand).toHaveBeenCalledWith({
    type: "save-vault-item",
    item: { kind: "login", host: "github.com", username: "second@acme.dev", password: "hunter2" },
    botIds: ["ada"],
  });
});

it("checks a card's number and expiry", async () => {
  await show();
  act(() => button("Card").click());
  act(() => button("Save card").click());
  expect(document.body.textContent).toContain("Add the card number.");
  expect(document.body.textContent).toContain("Add the expiry date.");
  expect(document.body.textContent).toContain("Each bot asks you every time it uses this card.");

  type(field("Card number"), "4242 4242 4242 4241");
  type(field("Expiry"), "13/27");
  act(() => button("Save card").click());
  expect(document.body.textContent).toContain("That isn’t a card number. Check the digits.");
  expect(document.body.textContent).toContain("Use the month and year, like 08/27.");

  postCommand.mockResolvedValue({ ok: true, body: {} });
  type(field("Card number"), "4242-4242-4242-4242");
  type(field("Expiry"), "8/2027");
  await act(async () => button("Save card").click());
  expect(postCommand).toHaveBeenCalledWith(
    expect.objectContaining({
      item: expect.objectContaining({ number: "4242424242424242", expiry: "08/27", cvc: "" }),
    }),
  );
});

it("opens a saved card without its number and lets the owner replace it", async () => {
  await show();
  postCommand.mockResolvedValue({
    ok: true,
    body: {
      item: {
        kind: "card",
        label: "Work Visa",
        holder: "Alex",
        expiry: "08/27",
        last4: "4242",
        hasCvc: true,
      },
    },
  });
  const row = [...host.querySelectorAll<HTMLElement>("[data-vault-row]")].find((candidate) =>
    candidate.textContent?.includes("Work Visa"),
  );
  await act(async () => row?.click());
  expect(
    [...document.querySelectorAll<HTMLInputElement>("input:disabled")].map((input) => input.value),
  ).toContain("•••• 4242");
  postCommand.mockResolvedValue({ ok: true, body: {} });
  await act(async () => button("Save changes").click());
  expect(postCommand).toHaveBeenLastCalledWith({
    type: "save-vault-item",
    itemId: "4",
    item: { kind: "card", label: "Work Visa", holder: "Alex", expiry: "08/27" },
    botIds: ["max"],
  });
});
