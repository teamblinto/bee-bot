import * as NodeCrypto from "node:crypto";

import {
  HandoffClientMessage,
  type HandoffReason,
  type HandoffServerMessage,
  type ServerMessage,
} from "@beebot/contracts";
import type { WebSocket } from "ws";
import { z } from "zod";

import type { Execute } from "./approvals.ts";
import type { AuditRecord } from "./audit.ts";
import type { PolicyDecision } from "./broker.ts";
import { detectChallenge } from "./browserChallenge.ts";
import {
  afterSnapshot,
  botMay,
  elementRef,
  freshLease,
  giveLease,
  type Desk,
  type Lease,
  parseRef,
  takeLease,
} from "./browserLease.ts";
import {
  addSecret,
  flushTyping,
  noTyping,
  redact,
  shownTyping,
  trackTyping,
  type Typing,
} from "./browserRedact.ts";
import type {
  BrowserRuntime,
  BrowserSession,
  PageSnapshot,
  PageState,
  ScreenTarget,
} from "./browserRuntime.ts";
import type { DesktopControl } from "./display.ts";
import type { EventStore } from "./store.ts";
import { type Takeover, takeoverTtlMs } from "./takeovers.ts";
import { handoffRequested, trackUsage } from "./usageEvents.ts";
import { FillField, hostMatches, numberForms, type VaultItems } from "./vaultItems.ts";

const text = { type: "string" };
const ref = { type: "string", description: "An element ref from your latest snapshot" };
const schema = (properties: Record<string, object>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
});

export const browserTools = [
  {
    name: "browser_navigate",
    description: "Opens an http or https URL in your browser and returns a snapshot of the page.",
    inputSchema: schema({ url: text }),
  },
  {
    name: "browser_snapshot",
    description: "Returns the page's text and its interactive elements, each with a ref.",
    inputSchema: schema({}),
  },
  {
    name: "browser_click",
    description: "Clicks an element by its ref, then returns a new snapshot.",
    inputSchema: schema({ ref }),
  },
  {
    name: "browser_type",
    description: "Types text into an element by its ref, then returns a new snapshot.",
    inputSchema: schema({ ref, text }),
  },
  {
    name: "browser_back",
    description: "Goes back one page in your browser's history, then returns a new snapshot.",
    inputSchema: schema({}),
  },
];

// Ids and refs only: the model never sends or receives a saved value.
export const fillTool = {
  name: "browser_fill",
  description:
    "Types a saved Vault item into fields of the page, by the item's id from your latest " +
    "snapshot's `vault` list and the fields' refs. You never see the values. Fields: a login's " +
    "username, password; a card's number, expiry (MM/YY), expiry_month, expiry_year (4 digits), " +
    "cvc, holder; a contact's name, given_name, family_name, email, phone, company, address, " +
    "address2, city, region, postal_code, country. A password goes only into a password field, " +
    "and a login only on its own site over https. Fields inside an iframe can't be reached. Then " +
    "returns a new snapshot.",
  inputSchema: {
    type: "object",
    properties: {
      item: { type: "string", description: "An item id from the snapshot's `vault` list" },
      fields: {
        type: "array",
        items: schema({ ref, field: { type: "string", enum: FillField.options } }),
      },
    },
    required: ["item", "fields"],
  },
};

// Asking grants nothing: the owner decides whether to take over, and the bot waits either way.
export const takeoverTool = {
  name: "request_takeover",
  description:
    "Asks the owner to take over your computer for a step only a person can do, such as a sign-in " +
    "through a native dialog. Your turn ends and you wait until they hand control back.",
  inputSchema: schema({ reason: { type: "string", description: "What the owner should do" } }),
};

export const browserToolNames = new Set(
  [...browserTools, fillTool, takeoverTool].map(({ name }) => name),
);

const Args = {
  browser_navigate: z.object({ url: z.string().trim().min(1).max(2048) }),
  browser_snapshot: z.object({}),
  browser_click: z.object({ ref: z.string().max(32) }),
  browser_type: z.object({ ref: z.string().max(32), text: z.string().max(4000) }),
  browser_back: z.object({}),
  browser_fill: z.object({
    item: z.string().max(300),
    // The page's host when the bot asked, set by the broker: an approval holds for that site only.
    host: z.string().max(253).optional(),
    fields: z
      .array(z.object({ ref: z.string().max(32), field: FillField }))
      .min(1)
      .max(12),
  }),
  request_takeover: z.object({ reason: z.string().trim().min(1).max(300) }),
};
type BrowserTool = keyof typeof Args;
const isBrowserTool = (name: string): name is BrowserTool => Object.hasOwn(Args, name);

// The sidecar's own egress policy still applies: this only keeps the bot to web pages.
export function resolveUrl(raw: string) {
  const url = URL.parse(raw);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    return undefined;
  }
  return url;
}

// This computer's own addresses, where the browser's DevTools and other local servers listen.
export function isLoopback(url: URL) {
  const host = url.hostname;
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127\.|^0\.0\.0\.0$/.test(host) ||
    host === "[::1]" ||
    host === "[::]" ||
    host.startsWith("[::ffff:7f") ||
    host.startsWith("[::ffff:127.")
  );
}

// What the owner typed in the address bar. A bare host such as `example.com` means https.
export function ownerUrl(raw: string) {
  const typed = raw.trim();
  const relative = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `//${typed}`;
  // Only the base's scheme is used: a scheme-relative address replaces its host.
  return resolveUrl(URL.parse(relative, "https://127.0.0.1")?.href ?? "");
}

const executable =
  /\.(exe|msi|msix|bat|cmd|com|scr|ps1|vbs|js|jse|wsf|hta|cpl|lnk|jar|sh|bash|run|bin|appimage|deb|rpm|apk|dmg|pkg|app|command)$/i;

// Downloads land in one folder of the sidecar, named by GUID, and nothing opens them. A refused one
// is cancelled, but a small file can finish first: it is still never offered to the bot.
export const downloadAllowed = (name: string) => !executable.test(name.trim());

const digestOf = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

const answer = (fields: Record<string, unknown>) => JSON.stringify(fields);
export const refused = (reason: string) =>
  answer({ status: "refused", reason, note: "This is an answer, not an error. Tell the user." });
const endTurn = "End your turn now. The owner was asked to step in.";

export type BrowserRun = { id: string; botId: string; attended: boolean };

export type HandoffPeer = { send: (message: HandoffServerMessage) => void };

export type Activity = Omit<Extract<ServerMessage, { type: "activity" }>, "type" | "botId">;

export type BrowserDeps = {
  runtime: BrowserRuntime;
  // The broker's check, which keeps the session's legs and audits the call.
  check: (run: BrowserRun, tool: string, args: unknown) => PolicyDecision;
  appendAudit: (record: AuditRecord) => void;
  // Sets or clears the bot's `browser_session` pause.
  setPaused: (botId: string, paused: boolean) => void;
  notify: (run: BrowserRun, text: string) => void;
  // A continuation: answers the bot now, and calls `perform` once the owner approves.
  requestApproval: (run: BrowserRun, tool: string, args: Record<string, unknown>) => string;
  desktop: Pick<DesktopControl, "take" | "give">;
  takeovers: {
    request: (run: BrowserRun, reason: string) => Takeover;
    take: (botId: string) => Takeover | undefined;
    // Completing one resumes the bot that asked, and so does expiry, after `release` lifts the
    // pause.
    complete: (botId: string) => Takeover | undefined;
    expire: (id: string, release: () => void) => Takeover | undefined;
    cancel: (botId: string) => Takeover | undefined;
  };
  takeoverTtlMs?: number;
  // What the bot just did on its screen, for the owner's overlay.
  activity?: (botId: string, activity: Activity) => void;
  vault?: Pick<
    VaultItems,
    "fillable" | "offers" | "values" | "preapproved" | "allowedOnce" | "used"
  >;
  now?: () => number;
};

type Tab = {
  session: BrowserSession;
  lease: Lease;
  typing: Typing;
  requested: { reason: HandoffReason; note: string | null } | null;
  downloads: string[];
  peers: Set<HandoffPeer>;
  holder: HandoffPeer | null;
  stopScreencast: Promise<() => Promise<void>> | null;
  page: PageState | null;
  stopWatch: Promise<() => void> | null;
  // The address of the latest snapshot.
  url: string;
};

const notices: Record<HandoffReason, (detail: string) => string> = {
  login: (host) => `${host} wants a sign-in. Open Browser in my menu, take control and sign in.`,
  captcha: (host) => `${host} wants a person to solve a challenge. Open Browser in my menu.`,
  hand_off: (reason) => `This browser step is yours to do: ${reason}. Open Browser in my menu.`,
  takeover: (reason) => `Please take over my computer: ${reason}. Open Browser in my menu.`,
};
const notAccepted = (host: string) =>
  `${host} didn’t accept the saved login. Open Browser in my menu, take control and sign in.`;

const vaultMask = "[from Vault]";
const minMasked = 6;
const unmasked: ReadonlySet<string> = new Set(["cvc", "expiry", "expiry_month", "expiry_year"]);
const passwordTryMs = 10 * 60_000;
const fieldRoles =
  /^input:(text|email|tel|number|password|search|url)?$|^(textarea|select|textbox|combobox)$/;

const takeoverAudit = (takeover: Takeover | undefined) =>
  takeover && { runId: takeover.runId, reason: `takeover:${takeover.id}` };

export function createBrowserBroker(deps: BrowserDeps) {
  const tabs = new Map<string, Promise<Tab>>();
  // Opened tabs, for the wall's synchronous checks.
  const opened = new Map<string, Tab>();
  // The desktop's side of the lease, by bot: a lost tab must not forget that the owner still
  // drives, or that the bot hasn't looked since the handback.
  const desks = new Map<string, Desk>();
  // Values filled from the Vault, by bot: they outlive a lost tab, since the page and profile do.
  const filled = new Map<string, Typing>();
  // `<bot> <host>` to the last password fill there, and whether the bot acted on the page since.
  const passwordTries = new Map<string, { at: number; acted: boolean }>();
  const now = deps.now ?? Date.now;
  const triedPassword = (botId: string, host: string) => {
    const tried = passwordTries.get(`${botId} ${host}`);
    return tried && now() - tried.at < passwordTryMs ? tried : undefined;
  };

  function open(botId: string) {
    const existing = tabs.get(botId);
    if (existing) {
      return existing;
    }
    const opening = deps.runtime
      .open(botId, (name) => {
        const allowed = downloadAllowed(name);
        deps.appendAudit({
          runId: null,
          botId,
          status: allowed ? "download" : "download_refused",
          reason: null,
          tool: "browser_download",
          initiator: "system",
          digest: digestOf(name),
        });
        if (allowed) {
          void opening.then((tab) => tab.downloads.push(name));
        }
        return allowed;
      })
      .then((session): Tab => ({
        session,
        lease: freshLease,
        typing: noTyping,
        requested: null,
        downloads: [],
        peers: new Set(),
        holder: null,
        stopScreencast: null,
        page: null,
        stopWatch: null,
        url: "about:blank",
      }));
    tabs.set(botId, opening);
    opening.then(
      (tab) => {
        opened.set(botId, tab);
        void tab.session.closed.then(() => lost(botId, opening, tab));
      },
      () => tabs.delete(botId),
    );
    return opening;
  }

  // The browser went away, with its box or after a failure: watchers stop seeing a stale page, and
  // a person's control ends.
  function lost(botId: string, opening: Promise<Tab>, tab: Tab) {
    if (tabs.get(botId) === opening) {
      tabs.delete(botId);
    }
    if (opened.get(botId) === tab) {
      opened.delete(botId);
    }
    for (const peer of tab.peers) {
      peer.send({ type: "unavailable" });
    }
    void handBack(botId, tab);
  }

  function leaseMessage(tab: Tab, peer: HandoffPeer): HandoffServerMessage {
    return {
      type: "lease",
      holder: tab.lease.holder,
      mine: tab.holder === peer,
      leaseId: tab.holder === peer ? tab.lease.leaseId : null,
      requested: tab.requested?.reason ?? null,
      note: tab.requested?.note ?? null,
    };
  }

  function broadcastLease(tab: Tab) {
    for (const peer of tab.peers) {
      peer.send(leaseMessage(tab, peer));
    }
  }

  async function snapshot(tab: Tab) {
    const page = await tab.session.snapshot();
    tab.lease = afterSnapshot(tab.lease);
    tab.url = page.url;
    return page;
  }

  // Everything the bot reads of the page passes through here, so nothing the owner typed reaches it.
  function present(botId: string, tab: Tab, page: PageSnapshot) {
    const clean = (value: string) =>
      redact(redact(value, tab.typing), filled.get(botId) ?? noTyping, vaultMask);
    return {
      url: clean(page.url),
      title: clean(page.title),
      text: clean(page.text),
      elements: page.elements.map(({ role, name, value }, index) => ({
        ref: elementRef(tab.lease.generation, index),
        role,
        name: clean(name),
        ...(value !== null && value !== "" && { value: clean(value) }),
      })),
      downloads: tab.downloads,
    };
  }

  function requestHandoff(
    run: BrowserRun,
    tab: Tab,
    reason: HandoffReason,
    note: string | null,
    notice = notices[reason](note ?? "A site"),
  ) {
    tab.requested = { reason, note };
    trackUsage(handoffRequested(reason, note));
    deps.setPaused(run.botId, true);
    deps.notify(run, notice);
    broadcastLease(tab);
  }

  // A takeover that ended without the owner: its notice and the pause go, unless something else
  // has since asked for the owner.
  function dropTakeover(botId: string, tab: Tab | undefined) {
    if (tab?.requested && tab.requested.reason !== "takeover") {
      return;
    }
    deps.setPaused(botId, false);
    if (tab?.requested) {
      tab.requested = null;
      broadcastLease(tab);
    }
  }

  // Expiry lifts the pause and wakes the bot, so a request nobody answers can't leave it stuck.
  function requestTakeover(run: BrowserRun, tab: Tab, reason: string) {
    const takeover = deps.takeovers.request(run, reason);
    requestHandoff(run, tab, "takeover", takeover.reason);
    setTimeout(() => {
      deps.takeovers.expire(takeover.id, () => dropTakeover(run.botId, tab));
    }, deps.takeoverTtlMs ?? takeoverTtlMs).unref();
    return answer({ status: "paused", reason: "takeover", note: endTurn });
  }

  // A login page the bot holds a saved login for is its to fill, once: if the bot acted after
  // filling the password and still sees a sign-in, the site didn't take it.
  async function observe(run: BrowserRun, tab: Tab, justFilled = false) {
    const page = await snapshot(tab);
    const hostname = URL.parse(page.url)?.hostname ?? "";
    const inputs = page.elements.some(({ role }) => fieldRoles.test(role));
    const vault = (await deps.vault?.offers(run.botId, page.url, inputs)) ?? [];
    const challenge = detectChallenge(page);
    if (challenge === "login" && !justFilled && triedPassword(run.botId, hostname)?.acted) {
      requestHandoff(run, tab, "login", hostname, notAccepted(hostname));
      return answer({ status: "paused", reason: challenge, note: endTurn });
    }
    if (challenge && !(challenge === "login" && vault.some(({ kind }) => kind === "login"))) {
      const host = URL.parse(page.url)?.host ?? "A site";
      requestHandoff(run, tab, challenge, host);
      return answer({ status: "paused", reason: challenge, note: endTurn });
    }
    const presented = present(run.botId, tab, page);
    return answer({ status: "ok", page: vault.length > 0 ? { ...presented, vault } : presented });
  }

  async function fill(
    run: BrowserRun,
    tab: Tab,
    { item, fields, host }: z.infer<typeof Args.browser_fill>,
    approved: boolean,
  ) {
    const vault = deps.vault;
    if (!vault) {
      return refused("The Vault isn't available.");
    }
    // Before the refs: a page that moved since the owner said yes is a different site to fill.
    const hostname = URL.parse(tab.url)?.hostname ?? "";
    if (!host || hostname !== host) {
      return refused(`This was asked for on ${host || "another page"}. Take a new snapshot.`);
    }
    const indexes: number[] = [];
    for (const { ref } of fields) {
      const may = botMay(tab.lease, ref);
      if (may === "human_has_control") {
        return refused("The owner has control of the browser. Try again later.");
      }
      const index = parseRef(ref)?.index;
      if (may === "stale_ref" || index === undefined) {
        const page = await snapshot(tab);
        return answer({
          status: "stale_ref",
          note: "The page changed since that ref. Here is a fresh snapshot: act again.",
          page: present(run.botId, tab, page),
        });
      }
      indexes.push(index);
    }
    const target = vault.fillable(run.botId, item);
    if (typeof target === "string") {
      return refused(target);
    }
    const password = fields.some(({ field }) => field === "password");
    if (password && triedPassword(run.botId, hostname)) {
      requestHandoff(run, tab, "login", hostname, notAccepted(hostname));
      return answer({ status: "paused", reason: "login", note: endTurn });
    }
    const values = await vault.values(
      run.botId,
      item,
      fields.map(({ field }) => field),
    );
    if (typeof values === "string") {
      return refused(values);
    }
    // Masked before anything is typed, so no snapshot can carry a value back. A short value would
    // make the mask an oracle (guess it in a URL, see where the mask lands), so it isn't masked:
    // the filled field's value is never read back instead.
    filled.set(
      run.botId,
      values
        .flatMap((value, at) => {
          const field = fields[at]?.field ?? "cvc";
          if (unmasked.has(field) || value.length < minMasked) {
            return [];
          }
          return field === "number" ? numberForms(value) : [value];
        })
        .reduce(addSecret, filled.get(run.botId) ?? noTyping),
    );
    for (const [at, { field }] of fields.entries()) {
      let why = "";
      const accept = ({ url, password: isPassword }: { url: string; password: boolean }) => {
        const page = URL.parse(url);
        const onSite =
          page?.protocol === "https:" &&
          page.hostname === host &&
          (target.host === null || hostMatches(url, target.host));
        if (!onSite) {
          why =
            target.host === null
              ? `This was allowed for ${host} only.`
              : `This saved login is typed only on ${target.host} over https.`;
        } else if (field === "password" && !isPassword) {
          why = "A saved password goes only into a password field.";
        }
        return why === "";
      };
      const spot = await tab.session.fill(indexes[at] ?? -1, values[at] ?? "", accept);
      if (spot === null) {
        return refused("That element is gone. Take a new snapshot.");
      }
      if (spot === "refused") {
        return refused(`${why || "The page changed."} Nothing more was typed.`);
      }
      if (field === "password") {
        passwordTries.set(`${run.botId} ${hostname}`, { at: now(), acted: false });
      }
      deps.activity?.(run.botId, {
        kind: "type",
        x: Math.min(1, Math.max(0, spot.x)),
        y: Math.min(1, Math.max(0, spot.y)),
        text: "•••",
      });
    }
    if (approved && target.kind !== "card") {
      vault.allowedOnce(run.botId, item, hostname);
    }
    vault.used(run.botId, item);
    deps.appendAudit({
      runId: run.id,
      botId: run.botId,
      status: "filled",
      reason: null,
      tool: fillTool.name,
      initiator: "bot",
      attended: run.attended,
      digest: digestOf({ item, fields }),
    });
    return observe(run, tab, true);
  }

  // Acts without asking the broker: for a call it allowed, or one the owner approved.
  async function perform(run: BrowserRun, tool: BrowserTool, args: unknown, approved = false) {
    const tab = await open(run.botId);
    if (tool === "browser_fill") {
      const parsed = Args.browser_fill.safeParse(args);
      return parsed.success
        ? fill(run, tab, parsed.data, approved)
        : refused(`invalid_arguments for ${tool}`);
    }
    const parsed = Args[tool].safeParse(args);
    if (!parsed.success) {
      return refused(`invalid_arguments for ${tool}`);
    }
    const data: Record<string, string> = parsed.data;
    if (tool !== "browser_snapshot") {
      for (const [key, tried] of passwordTries) {
        if (key.startsWith(`${run.botId} `)) {
          tried.acted = true;
        }
      }
    }
    const may = botMay(tab.lease, data.ref);
    if (may === "human_has_control") {
      return refused("The owner has control of the browser. Try again later.");
    }
    const index = data.ref === undefined ? undefined : parseRef(data.ref)?.index;
    if (may === "stale_ref" || (data.ref !== undefined && index === undefined)) {
      const page = await snapshot(tab);
      return answer({
        status: "stale_ref",
        note: "The page changed since that ref. Here is a fresh snapshot: act again.",
        page: present(run.botId, tab, page),
      });
    }
    let target: ScreenTarget | null | undefined;
    if (tool === "browser_navigate") {
      await tab.session.navigate(data.url ?? "");
    } else if (tool === "browser_click") {
      target = await tab.session.click(index ?? -1);
    } else if (tool === "browser_type") {
      target = await tab.session.type(index ?? -1, data.text ?? "");
    } else if (tool === "browser_back") {
      await tab.session.history("back");
    }
    if (target === null) {
      return refused("That element is gone. Take a new snapshot.");
    }
    if (target) {
      const typed = tool === "browser_type" ? (data.text ?? "") : undefined;
      deps.activity?.(run.botId, {
        kind: typed === undefined ? "click" : "type",
        x: Math.min(1, Math.max(0, target.x)),
        y: Math.min(1, Math.max(0, target.y)),
        text: typed === undefined ? null : shownTyping(typed, tab.typing, target.secret),
      });
    }
    return observe(run, tab);
  }

  async function call(run: BrowserRun, name: string, args: unknown) {
    if (!isBrowserTool(name)) {
      return refused(`unknown tool ${name}`);
    }
    const parsed = Args[name].safeParse(args);
    if (!parsed.success) {
      return refused(`invalid_arguments for ${name}`);
    }
    const data = parsed.data;
    if ("url" in data) {
      const url = resolveUrl(data.url);
      if (!url) {
        return refused("Only http and https URLs without credentials can be opened.");
      }
      if (isLoopback(url)) {
        return refused("Pages on this computer's own addresses can't be opened.");
      }
    }
    // Checked before the owner is asked, and again as each value goes in.
    const pageUrl = opened.get(run.botId)?.url ?? "";
    if ("item" in data) {
      const target = deps.vault?.fillable(run.botId, data.item) ?? "The Vault isn't available.";
      if (typeof target === "string") {
        return refused(target);
      }
      if (target.host !== null && !hostMatches(pageUrl, target.host)) {
        return refused(`This saved login is typed only on ${target.host} over https.`);
      }
    }
    // Before the sidecar is touched, so a bot without the grant never opens a page.
    let decision = deps.check(run, name, data);
    if (decision.kind === "deny") {
      return refused(decision.reason);
    }
    // Allowed always, or once on this site a moment ago: the owner already said yes.
    const hostname = URL.parse(pageUrl)?.hostname ?? "";
    // The host comes from the page, never from the bot.
    const input = "item" in data ? { ...data, host: hostname } : data;
    if (
      decision.kind === "approve" &&
      "item" in data &&
      deps.vault?.preapproved(run.botId, data.item, hostname)
    ) {
      decision = { kind: "allow" };
    }
    // `perform` checks who holds the browser once the owner has approved.
    if (decision.kind === "approve") {
      return deps.requestApproval(run, name, input);
    }
    let tab: Tab;
    try {
      tab = await open(run.botId);
    } catch (error) {
      console.error(`beebotd: browser unavailable: ${(error as Error)?.name}`);
      return refused("browser_unavailable");
    }
    if (tab.lease.holder === "human") {
      deps.appendAudit({
        runId: run.id,
        botId: run.botId,
        status: "refused",
        reason: "human_has_control",
        tool: name,
        initiator: "bot",
        attended: run.attended,
      });
      return refused("The owner has control of the browser. Try again later.");
    }
    switch (decision.kind) {
      case "hand_off":
        requestHandoff(run, tab, "hand_off", decision.reason);
        return answer({ status: "handed_off", reason: decision.reason, note: endTurn });
      case "allow":
        if (name === "request_takeover") {
          return requestTakeover(run, tab, "reason" in data ? data.reason : "");
        }
        try {
          return await perform(run, name, input);
        } catch (error) {
          // The next call opens the sidecar's page afresh, in case the browser restarted.
          console.error(`beebotd: browser ${name} failed: ${(error as Error)?.name}`);
          tabs.delete(run.botId);
          opened.delete(run.botId);
          void tab.session.close().catch(() => {});
          return refused("browser_unavailable");
        }
    }
  }

  // Back to the bot. The page is checked again, and the pause lifts once nothing wants a person. A
  // takeover the owner took is done, and its bot resumes.
  async function handBack(botId: string, tab: Tab) {
    const { leaseId } = tab.lease;
    const given = leaseId ? giveLease(tab.lease, leaseId) : undefined;
    if (!leaseId || !given?.lease) {
      return;
    }
    tab.lease = given.lease;
    desks.set(botId, { holder: "bot", mustObserve: true });
    tab.holder = null;
    tab.typing = flushTyping(tab.typing);
    const desktop = deps.desktop.give(leaseId);
    const requested = tab.requested?.reason;
    try {
      const settled =
        requested === "hand_off" ||
        requested === "takeover" ||
        !detectChallenge(await tab.session.snapshot());
      if (settled) {
        tab.requested = null;
        deps.setPaused(botId, false);
      }
    } catch (error) {
      console.error(`beebotd: browser check after handback failed: ${(error as Error)?.name}`);
    }
    deps.appendAudit({
      runId: null,
      botId,
      status: "handoff_returned",
      reason: requested ?? null,
      tool: desktop ? "desktop" : null,
      initiator: "human",
      attended: true,
      ...takeoverAudit(deps.takeovers.complete(botId)),
    });
    broadcastLease(tab);
  }

  function receive(botId: string, tab: Tab, peer: HandoffPeer, raw: string) {
    let message: HandoffClientMessage | undefined;
    try {
      message = HandoffClientMessage.safeParse(JSON.parse(raw)).data;
    } catch {
      message = undefined;
    }
    // Never logged, not even when malformed: it can hold what the owner typed.
    if (!message) {
      return;
    }
    if (message.type === "take") {
      const taken = takeLease(tab.lease, NodeCrypto.randomUUID());
      if (taken.lease) {
        tab.lease = taken.lease;
        desks.set(botId, { holder: "human", mustObserve: true });
        tab.holder = peer;
        const desktop = deps.desktop.take(botId, taken.lease.leaseId);
        deps.appendAudit({
          runId: null,
          botId,
          status: "handoff_taken",
          reason: tab.requested?.reason ?? null,
          tool: desktop ? "desktop" : null,
          initiator: "human",
          attended: true,
          ...takeoverAudit(deps.takeovers.take(botId)),
        });
      }
      broadcastLease(tab);
      return;
    }
    if (tab.holder !== peer) {
      return;
    }
    if (message.type === "give") {
      void handBack(botId, tab);
    } else if (message.type === "input") {
      tab.typing = trackTyping(tab.typing, message.input);
      tab.session.input(message.input).catch(() => {});
    } else if (message.type === "text") {
      tab.typing = addSecret(flushTyping(tab.typing), message.text);
      tab.session.insertText(message.text).catch(() => {});
    } else if (message.type === "navigate") {
      const url = ownerUrl(message.url);
      if (url) {
        tab.session.navigate(url.href).catch(() => {});
      }
    } else if (message.type === "history") {
      tab.session.history(message.direction).catch(() => {});
    } else {
      tab.session.reload().catch(() => {});
    }
  }

  // A socket that watches the bot's browser, and may take control of it.
  async function attach(botId: string, peer: HandoffPeer) {
    let tab: Tab;
    try {
      tab = await open(botId);
    } catch (error) {
      console.error(`beebotd: browser unavailable: ${(error as Error)?.name}`);
      peer.send({ type: "unavailable" });
      return { receive: () => {}, detach: () => {} };
    }
    tab.peers.add(peer);
    peer.send(leaseMessage(tab, peer));
    // Frames go only to the owner's sockets: never stored, and never to the bot.
    tab.stopScreencast ??= tab.session.screencast((frame) => {
      for (const watcher of tab.peers) {
        watcher.send({ type: "frame", ...frame });
      }
    });
    tab.stopScreencast.catch(() => {
      tab.stopScreencast = null;
    });
    if (tab.page) {
      peer.send({ type: "page", ...tab.page });
    }
    tab.stopWatch ??= tab.session.watchPage((page) => {
      tab.page = page;
      for (const watcher of tab.peers) {
        watcher.send({ type: "page", ...page });
      }
    });
    tab.stopWatch.catch(() => {
      tab.stopWatch = null;
    });
    return {
      receive: (raw: string) => receive(botId, tab, peer, raw),
      detach: () => {
        tab.peers.delete(peer);
        if (tab.holder === peer) {
          void handBack(botId, tab);
        }
        if (tab.peers.size === 0 && tab.stopScreencast) {
          void tab.stopScreencast.then((stop) => stop()).catch(() => {});
          tab.stopScreencast = null;
        }
        if (tab.peers.size === 0 && tab.stopWatch) {
          void tab.stopWatch.then((stop) => stop()).catch(() => {});
          tab.stopWatch = null;
          tab.page = null;
        }
      },
    };
  }

  return {
    call,
    // A stopped bot's takeover is cancelled, and nothing is left waiting on the owner.
    stop: async (botId: string) => {
      if (deps.takeovers.cancel(botId)) {
        dropTakeover(botId, await tabs.get(botId)?.catch(() => undefined));
      }
    },
    perform: (run: BrowserRun, tool: string, args: unknown, approved = false) =>
      isBrowserTool(tool)
        ? perform(run, tool, args, approved)
        : Promise.resolve(refused(`unknown tool ${tool}`)),
    attach,
    held: (botId: string) => opened.get(botId)?.lease.holder === "human",
    // The same lease covers the desktop, for the computer tools.
    lease: (botId: string) => desks.get(botId) ?? { holder: "bot" as const, mustObserve: false },
    observed: (botId: string) => {
      if (desks.get(botId)?.holder === "bot") {
        desks.delete(botId);
      }
    },
    // A thumbnail from a tab that is already open, while the bot has control.
    screenshot: async (botId: string) => {
      const tab = opened.get(botId);
      if (!tab || tab.lease.holder === "human") {
        throw new Error("no open tab");
      }
      return Buffer.from(await tab.session.screenshot(), "base64");
    },
    close: async () => {
      const open = [...tabs.values()];
      tabs.clear();
      opened.clear();
      await Promise.allSettled(open.map(async (tab) => (await tab).session.close()));
    },
  };
}

export type BrowserBroker = ReturnType<typeof createBrowserBroker>;

export const ApprovedCall = z.object({ input: z.record(z.string(), z.unknown()) });
const Answer = z.object({ status: z.string() });

// The owner approved it, so it runs as attended. Only a page actually acted on counts as done.
export function browserExecutors(broker: Pick<BrowserBroker, "perform">) {
  const execute: Execute = async ({ botId, runId, tool, payload }) => {
    const { input } = ApprovedCall.parse(JSON.parse(payload));
    const text = await broker.perform({ id: runId, botId, attended: true }, tool, input, true);
    return { ok: Answer.safeParse(JSON.parse(text)).data?.status === "ok", output: text };
  };
  return [...browserTools, fillTool].map(({ name }) => [name, execute] as const);
}

const handedBack =
  "The owner finished the takeover and handed control back. What you saw before is stale: take " +
  "a fresh snapshot or screenshot before you act.";
const notTaken =
  "The owner didn't take over in time, so nothing on your computer changed. Carry on without " +
  "that step, or tell them what you still need.";
const restarted =
  "Bee restarted, so the takeover ended. Your computer may have changed: take a fresh snapshot " +
  "or screenshot before you act, and ask again if you still need the owner.";

// Answers the bot's waiting reply in its room, like a continuation's outcome. The fixed ID makes a
// repeat a no-op.
function resumeTakeover(store: EventStore, takeover: Takeover | undefined, body: string) {
  const target = takeover && store.takeovers.takeoverTarget(takeover.id);
  if (takeover && target) {
    store.sendMessage({
      id: `takeover:${takeover.id}`,
      roomId: target.roomId,
      body,
      attended: true,
      ...(target.replyToId && { replyToId: target.replyToId }),
    });
  }
  return takeover;
}

// A restart ends every open takeover, and each bot that asked hears so.
export const recoverTakeovers = (store: EventStore) =>
  store.recoverTakeovers().map((takeover) => resumeTakeover(store, takeover, restarted));

export function storeBrowserDeps(store: EventStore) {
  return {
    check: (run: BrowserRun, tool: string, args: unknown) => store.policy.check(run, tool, args),
    appendAudit: store.appendAudit,
    // The owner's own pause, or one for the engine, is left alone.
    setPaused: (botId: string, paused: boolean) => {
      const bot = store.getBot(botId);
      if (paused && bot?.status === "ready") {
        store.setBotPause(botId, "browser_session");
      } else if (!paused && bot?.pauseReason === "browser_session") {
        store.setBotPause(botId, null);
      }
    },
    notify: (run: BrowserRun, text: string) => {
      const grant = store.tasks.runGrant(run.id);
      const room = store.tasks.dmRoom(run.botId);
      if (grant && room) {
        const { chainId, hop, depth } = grant;
        store.tasks.postFrom({ botId: run.botId, chainId, hop, depth }, room, "notify", text);
      }
    },
    takeovers: {
      request: (run: BrowserRun, reason: string) =>
        store.takeovers.requestTakeover(run.botId, run.id, reason),
      take: (botId: string) => store.takeovers.moveTakeover(botId, "waiting", "taken"),
      complete: (botId: string) =>
        resumeTakeover(
          store,
          store.takeovers.moveTakeover(botId, "taken", "completed"),
          handedBack,
        ),
      // A paused bot's wake is refused, so the pause lifts before the answer is posted.
      expire: (id: string, release: () => void) => {
        const takeover = store.takeovers.expireTakeover(id);
        if (takeover) {
          release();
        }
        return resumeTakeover(store, takeover, notTaken);
      },
      cancel: (botId: string) =>
        store.takeovers.moveTakeover(botId, "waiting", "cancelled") ??
        store.takeovers.moveTakeover(botId, "taken", "cancelled"),
    },
  } satisfies Omit<BrowserDeps, "runtime" | "requestApproval" | "desktop">;
}

export const noBrowser: BrowserRuntime = {
  open: () => Promise.reject(new Error("no_sidecar")),
};

// A slow viewer drops frames rather than queueing them.
const maxBufferedFrameBytes = 1_000_000;

export function serveHandoff(broker: BrowserBroker, client: WebSocket, botId: string) {
  const linking = broker.attach(botId, {
    send: (message) => {
      if (
        client.readyState === client.OPEN &&
        (message.type !== "frame" || client.bufferedAmount < maxBufferedFrameBytes)
      ) {
        client.send(JSON.stringify(message));
      }
    },
  });
  client.on("message", (data) => void linking.then((link) => link.receive(String(data))));
  client.on("close", () => void linking.then((link) => link.detach()));
  client.on("error", () => client.terminate());
}
