import {
  OpenedVaultItem,
  type PasswordManager,
  type PasswordManagerId,
  type VaultItem,
  type VaultItemKind,
  type VaultView,
} from "@beebot/contracts";
import {
  ChevronDown,
  CircleCheck,
  CircleX,
  Contact,
  CreditCard,
  Ellipsis,
  Globe,
  Import,
  KeyRound,
  ListFilter,
  Lock,
  Plus,
  Search,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { type ConnectionState, fetchVault, postCommand } from "../serverConnection";
import { showToast } from "../toast";
import { captionClass, Line, PageTitle, Problem, Section } from "./SettingsParts";
import { iconProps } from "./ui";
import { type BotFilter, botNames, filterItems, lastUsedLine, type Tab } from "./vault/filter";
import { ImportPanel } from "./vault/ImportPanel";
import { useImportJob } from "./vault/importJob";
import { type Opened, ItemPanel } from "./vault/ItemPanel";
import { LearnMore } from "./vault/LearnMore";
import { clock, ManagerPanel, managerNames } from "./vault/ManagerPanel";
import {
  andList,
  Confirm,
  EmptyBlock,
  Menu,
  type MenuItem,
  primaryButton,
  secondaryButton,
  smallGhost,
} from "./vault/parts";

type PanelState =
  | { type: "item"; kind: VaultItemKind; item?: VaultItem; opened?: Opened }
  | { type: "import" }
  | { type: "manager"; id: PasswordManagerId; mode: "connect" | "manage" | "unlock" }
  | { type: "learn" };

type DialogState =
  | { type: "delete"; item: VaultItem }
  | { type: "disconnect"; manager: PasswordManager };

const kindIcons = { login: Globe, card: CreditCard, contact: Contact };
const kindNouns = { login: "login", card: "card", contact: "contact info" };
const managerOrder: PasswordManagerId[] = ["1password", "bitwarden", "bitwarden-secrets"];
const managerLines = {
  "1password": "Bots can use logins from vaults you choose.",
  bitwarden: "Bots can use logins from your Bitwarden account.",
  "bitwarden-secrets": "Bots can use keys and tokens from a machine account.",
};
// A saved row stays green this long, then fades.
const freshMs = 2040;

const tabClass =
  "-mb-px inline-flex items-center gap-1.5 border-b-2 border-transparent px-2.5 py-2 text-body-s text-ink-secondary hover:text-ink focus-visible:-outline-offset-2 aria-pressed:border-brand-fill aria-pressed:text-ink";

function Skeleton() {
  return (
    <div role="status" aria-label="Loading saved items">
      {[0, 1, 2, 3].map((row) => (
        <div
          key={row}
          className="flex min-h-14 items-center gap-3 border-b border-edge-subtle pr-3 pl-3"
        >
          {[
            "size-4 rounded-full",
            "flex-1",
            "h-2.5 w-[72px] rounded-field",
            "h-2.5 w-[120px] rounded-field",
          ].map((shape, index) =>
            index === 1 ? (
              <span key={shape} className="flex flex-1 flex-col gap-1.5">
                <span className="h-3 w-28 animate-pulse rounded-field bg-raised" />
                <span className="h-2.5 w-[88px] animate-pulse rounded-field bg-raised" />
              </span>
            ) : (
              <span key={shape} className={`animate-pulse bg-raised ${shape}`} />
            ),
          )}
        </div>
      ))}
    </div>
  );
}

export function VaultPage({
  connection,
  onOpenKeys,
}: {
  connection: ConnectionState;
  onOpenKeys: () => void;
}) {
  const bots = connection.chat.bots;
  // `problem` is why the last read failed. A failed read keeps the view it had.
  const [loaded, setLoaded] = useState<{
    key: string;
    view?: VaultView | undefined;
    problem?: string;
  }>();
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<Tab>("all");
  const [botFilter, setBotFilter] = useState<BotFilter>("all");
  const [panel, setPanel] = useState<PanelState>();
  const [dialog, setDialog] = useState<DialogState>();
  const [waiting, setWaiting] = useState<number | null>(null);
  const [fresh, setFresh] = useState<{
    ids?: string[];
    before?: ReadonlySet<string>;
    until: number;
  }>();
  const [now, setNow] = useState(Date.now);
  const focusFresh = useRef(false);
  const job = useImportJob();
  const key = `${connection.vaultRevision}:${attempt}:${job?.status}`;
  const view = loaded?.view;
  const problem = loaded?.problem;

  useEffect(() => {
    let live = true;
    void fetchVault().then((result) => {
      if (live) {
        setLoaded((last) =>
          result.ok
            ? { key, view: result.view }
            : { key, view: last?.view, problem: result.detail },
        );
        setNow(Date.now());
      }
    });
    return () => {
      live = false;
    };
  }, [key]);

  const importedUntil = job?.status === "done" ? (job.finishedAt ?? 0) + freshMs : 0;
  const freshUntil = Math.max(fresh?.until ?? 0, importedUntil);
  useEffect(() => {
    const wait = freshUntil - Date.now();
    if (wait <= 0) {
      return;
    }
    const timer = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [freshUntil]);

  // J and K move through the rows, as everywhere else outside the sidebar and text fields.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (
        (event.key !== "j" && event.key !== "k") ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (event.target instanceof Element &&
          event.target.closest(
            "input, textarea, select, [contenteditable], aside, dialog, [popover]",
          ))
      ) {
        return;
      }
      const rows = [...document.querySelectorAll<HTMLElement>("[data-vault-row]")];
      if (rows.length === 0) {
        return;
      }
      const at = rows.indexOf(document.activeElement as HTMLElement);
      const next =
        at < 0 ? 0 : event.key === "j" ? Math.min(rows.length - 1, at + 1) : Math.max(0, at - 1);
      event.preventDefault();
      rows[next]?.focus();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const items = view?.items ?? [];
  const isFresh = (item: VaultItem) =>
    (fresh !== undefined &&
      now < fresh.until &&
      (fresh.ids?.includes(item.id) ||
        (fresh.before !== undefined && !fresh.before.has(item.id)))) ||
    (job?.status === "done" && now < importedUntil && !job.before.has(item.id));
  const { rows, counts } = filterItems(items, { query, bot: botFilter, tab });

  const focusFirstRow = () =>
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>("[data-vault-row], [data-vault-empty] button")?.focus(),
    );

  async function openItem(item: VaultItem) {
    const result = await postCommand({ type: "open-vault-item", itemId: item.id });
    const opened = result.ok ? OpenedVaultItem.safeParse(result.body) : undefined;
    if (opened?.success) {
      setPanel({ type: "item", kind: item.kind, item, opened: opened.data.item });
    } else {
      showToast(result.ok ? "Bee Bot couldn’t open that item." : result.message);
    }
  }

  const newItem = (kind: VaultItemKind) => setPanel({ type: "item", kind });
  const newMenu: MenuItem[] = [
    { label: "Login", icon: Globe, onSelect: () => newItem("login") },
    { label: "Card", icon: CreditCard, onSelect: () => newItem("card") },
    { label: "Contact info", icon: Contact, onSelect: () => newItem("contact") },
    "separator",
    { label: "Import from a file", icon: Import, onSelect: () => setPanel({ type: "import" }) },
  ];

  async function deleteItem(item: VaultItem) {
    const result = await postCommand({ type: "delete-vault-item", itemId: item.id });
    if (!result.ok) {
      showToast(result.message);
      return;
    }
    if (panel?.type === "item" && panel.item?.id === item.id) {
      setPanel(undefined);
    }
    setLoaded(
      (last) =>
        last?.view && {
          ...last,
          view: { ...last.view, items: last.view.items.filter((other) => other.id !== item.id) },
        },
    );
    setAttempt(attempt + 1);
    showToast(item.kind === "login" ? `${item.title} login deleted` : `${item.title} deleted`);
    focusFirstRow();
  }

  async function disconnect(manager: PasswordManager) {
    const result = await postCommand({ type: "disconnect-password-manager", manager: manager.id });
    showToast(result.ok ? `${managerNames[manager.id].name} disconnected` : result.message);
    setAttempt(attempt + 1);
  }

  async function unlock(manager: PasswordManager) {
    if (manager.id === "bitwarden") {
      setPanel({ type: "manager", id: manager.id, mode: "unlock" });
      return;
    }
    const { name } = managerNames[manager.id];
    const result = await postCommand({ type: "unlock-password-manager", manager: manager.id });
    showToast(result.ok ? `${name} unlocked. Bots can use its logins again.` : result.message);
    setAttempt(attempt + 1);
  }

  function itemRow(item: VaultItem) {
    const Icon = kindIcons[item.kind];
    const open = panel?.type === "item" && panel.item?.id === item.id;
    const names = botNames(item.botIds, bots);
    const green = isFresh(item);
    return (
      <li
        key={item.id}
        className={`flex items-center gap-3 border-b pr-3 transition-colors duration-[360ms] hover:bg-hover motion-reduce:transition-none ${open ? "rounded-row border-transparent bg-hover" : "border-edge-subtle"} ${green ? "bg-success-surface" : ""}`}
      >
        <button
          type="button"
          data-vault-row
          ref={(row) => {
            if (row && green && focusFresh.current) {
              focusFresh.current = false;
              row.focus();
            }
          }}
          className="grid min-h-[55px] min-w-0 flex-1 grid-cols-[16px_minmax(0,1fr)_160px_180px] items-center gap-x-3 rounded-row py-2 pl-3 text-left @max-[640px]:grid-cols-[16px_minmax(0,1fr)] @max-[640px]:items-start @max-[640px]:gap-y-0.5"
          onClick={() => void openItem(item)}
        >
          <Icon {...iconProps} className="text-ink-secondary @max-[640px]:mt-0.5" />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-body-s font-medium">{item.title}</span>
            {item.detail && <span className={`truncate ${captionClass}`}>{item.detail}</span>}
          </span>
          <span className={`truncate ${captionClass} @max-[640px]:col-start-2`}>
            {names.join(", ") || "No bots yet"}
          </span>
          <span className={`truncate ${captionClass} @max-[640px]:col-start-2`}>
            {lastUsedLine(item, bots, now)}
          </span>
        </button>
        <Menu
          label={item.title}
          buttonLabel={`More for ${item.title}`}
          buttonClass="button button-icon button-sm shrink-0"
          button={<Ellipsis {...iconProps} />}
          items={[
            { label: "Edit", onSelect: () => void openItem(item) },
            { label: "Delete", danger: true, onSelect: () => setDialog({ type: "delete", item }) },
          ]}
        />
      </li>
    );
  }

  const nouns = { all: "items", login: "logins", card: "cards", contact: "contact info" };
  const searchHelp = {
    all: "Search looks at names, websites, usernames and emails.",
    login: "Search looks at websites and usernames.",
    card: "Search looks at card names and their last digits.",
    contact: "Search looks at names and emails.",
  };
  let list;
  if (!view && problem) {
    list = (
      <Problem text="Bee Bot couldn’t open the Vault on this computer." detail={problem}>
        <button
          type="button"
          className={secondaryButton}
          onClick={() => {
            setLoaded(undefined);
            setAttempt(attempt + 1);
          }}
        >
          Try again
        </button>
      </Problem>
    );
  } else if (!view) {
    list = <Skeleton />;
  } else if (items.length === 0) {
    list = (
      <div data-vault-empty>
        <EmptyBlock
          icon={Lock}
          title="Nothing saved yet"
          text="Save a login so your bots can sign in for you. They never see the password."
        >
          <button type="button" className={primaryButton} onClick={() => newItem("login")}>
            <Plus {...iconProps} size={14} />
            New login
          </button>
          <button type="button" className={smallGhost} onClick={() => setPanel({ type: "import" })}>
            Import from a file
          </button>
        </EmptyBlock>
      </div>
    );
  } else if (rows.length > 0) {
    list = (
      <ul aria-label="Saved items" className="@container">
        {rows.map(itemRow)}
      </ul>
    );
  } else if (query.trim()) {
    list = (
      <EmptyBlock
        icon={Search}
        title={`No ${nouns[tab]} match “${query.trim()}”`}
        text={searchHelp[tab]}
      >
        <button type="button" className={smallGhost} onClick={() => setQuery("")}>
          Clear search
        </button>
      </EmptyBlock>
    );
  } else if (botFilter !== "all") {
    list = (
      <EmptyBlock
        icon={ListFilter}
        title={
          botFilter === "none"
            ? `Every one of these ${nouns[tab]} is shared with a bot`
            : `No ${nouns[tab]} shared with ${botNames([botFilter], bots)[0] ?? "this bot"}`
        }
      >
        <button type="button" className={smallGhost} onClick={() => setBotFilter("all")}>
          Show all bots
        </button>
      </EmptyBlock>
    );
  } else {
    const kind = tab === "all" ? "login" : tab;
    list = (
      <EmptyBlock icon={kindIcons[kind]} title={`No ${nouns[tab]} saved yet`}>
        <button type="button" className={primaryButton} onClick={() => newItem(kind)}>
          <Plus {...iconProps} size={14} />
          New {kindNouns[kind]}
        </button>
      </EmptyBlock>
    );
  }

  const filterItemsMenu: MenuItem[] = [
    { label: "All bots", checked: botFilter === "all", onSelect: () => setBotFilter("all") },
    {
      label: "Not shared with a bot",
      checked: botFilter === "none",
      onSelect: () => setBotFilter("none"),
    },
    ...(bots.length > 0 ? (["separator"] as const) : []),
    ...bots.map((bot) => ({
      label: bot.name,
      checked: botFilter === bot.id,
      onSelect: () => setBotFilter(bot.id),
    })),
  ];
  const tools = view && items.length > 0 && (
    <>
      <label className="relative flex min-w-40 flex-1 items-center sm:max-w-60 sm:basis-40">
        <Search {...iconProps} className="pointer-events-none absolute left-3 text-ink-secondary" />
        <input
          type="search"
          className="field h-9 pl-9 [&::-webkit-search-cancel-button]:appearance-none"
          placeholder="Search saved items"
          aria-label="Search saved items"
          spellCheck={false}
          autoComplete="off"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <Menu
        label="Filter by bot"
        buttonLabel="Filter by bot"
        pressed={botFilter !== "all"}
        buttonClass="button button-outline button-icon min-h-9 w-9 shrink-0 aria-pressed:border-focus aria-pressed:bg-brand-surface aria-pressed:text-brand-icon"
        button={<ListFilter {...iconProps} />}
        items={filterItemsMenu}
      />
      <Menu
        label="New item"
        buttonClass={`${primaryButton} shrink-0`}
        button={
          <>
            New item
            <ChevronDown {...iconProps} size={14} />
          </>
        }
        items={newMenu}
      />
    </>
  );

  const managers = managerOrder.flatMap(
    (id) => view?.managers.find((manager) => manager.id === id) ?? [],
  );
  const panelManager =
    panel?.type === "manager" ? managers.find((manager) => manager.id === panel.id) : undefined;

  function managerStatus(manager: PasswordManager) {
    const { name } = managerNames[manager.id];
    if (panelManager?.id === manager.id && waiting !== null) {
      return (
        <p>
          {manager.id === "1password"
            ? `Waiting for you to approve in ${name}…`
            : manager.id === "bitwarden"
              ? `Signing in to ${name}…`
              : "Checking the token…"}{" "}
          · {clock(waiting)}
        </p>
      );
    }
    if (!manager.supported) {
      return <p>Works in the Bee Bot desktop app, on your own computer.</p>;
    }
    if (manager.status === "connected") {
      const names = botNames(manager.botIds, bots).join(", ") || "No bots yet";
      const vaults = manager.vaultIds.length;
      return (
        <p className="flex items-center gap-1">
          <CircleCheck {...iconProps} size={12} className="shrink-0 text-success-status" />
          {manager.id === "bitwarden-secrets"
            ? `Connected · ${names}`
            : `Connected${manager.account ? ` · ${manager.account}` : ""} · ${vaults} ${vaults === 1 ? "vault" : "vaults"} · ${names}`}
        </p>
      );
    }
    if (manager.status === "locked") {
      return (
        <p className="flex items-center gap-1 text-danger">
          <CircleX {...iconProps} size={12} className="shrink-0" />
          Locked · bots can’t use its logins until you unlock {name}.
        </p>
      );
    }
    return null;
  }

  function managerActions(manager: PasswordManager) {
    const { name, short } = managerNames[manager.id];
    if (!manager.supported) {
      return null;
    }
    if (manager.status === "off") {
      return (
        <button
          type="button"
          className={`${secondaryButton} shrink-0`}
          onClick={() => setPanel({ type: "manager", id: manager.id, mode: "connect" })}
        >
          Connect {short}
        </button>
      );
    }
    return (
      <>
        {manager.status === "locked" ? (
          <button
            type="button"
            className={`${secondaryButton} shrink-0`}
            onClick={() => void unlock(manager)}
          >
            Try again
          </button>
        ) : (
          <button
            type="button"
            className={`${secondaryButton} shrink-0`}
            onClick={() => setPanel({ type: "manager", id: manager.id, mode: "manage" })}
          >
            Manage
          </button>
        )}
        <Menu
          label={name}
          buttonLabel={`More for ${name}`}
          buttonClass="button button-icon button-sm shrink-0"
          button={<Ellipsis {...iconProps} />}
          items={[
            {
              label: "Disconnect",
              danger: true,
              onSelect: () => setDialog({ type: "disconnect", manager }),
            },
          ]}
        />
      </>
    );
  }

  function closeItemPanel() {
    setPanel(undefined);
  }

  return (
    <div className="flex flex-col gap-6">
      <PageTitle title="Vault">
        <p className="text-body-s text-ink-secondary">
          Logins, cards and contact info your bots can use. Saved on this computer only.
        </p>
        <p className="flex items-center gap-2 text-body-s text-ink-secondary">
          <Lock {...iconProps} className="shrink-0" />
          <span className="min-w-0">
            Bots get a password typed into the page, never as text they can read.
          </span>
          <button
            type="button"
            className="shrink-0 text-brand hover:underline"
            onClick={() => setPanel({ type: "learn" })}
          >
            Learn more
          </button>
        </p>
      </PageTitle>

      <Section title="Saved items" actions={tools || null}>
        {view && items.length > 0 && (
          <div className="mb-1 flex gap-1 border-b border-edge-subtle">
            {(["all", "login", "card"] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={tab === value}
                className={tabClass}
                onClick={() => setTab(value)}
              >
                {{ all: "All", login: "Logins", card: "Payments" }[value]}
                <span className="tabular-nums">{counts[value]}</span>
              </button>
            ))}
            <Menu
              label="More"
              align="left"
              pressed={tab === "contact"}
              buttonClass={tabClass}
              button={
                <>
                  {tab === "contact" ? (
                    <>
                      Contact info <span className="tabular-nums">{counts.contact}</span>
                    </>
                  ) : (
                    "More"
                  )}
                  <ChevronDown {...iconProps} size={14} />
                </>
              }
              items={[
                {
                  label: `Contact info ${counts.contact}`,
                  icon: Contact,
                  onSelect: () => setTab("contact"),
                },
              ]}
            />
          </div>
        )}
        {list}
      </Section>

      <Section title="Password managers">
        {managerOrder.map((id) => {
          const manager = managers.find((other) => other.id === id);
          return (
            <Line
              key={id}
              icon={Lock}
              title={managerNames[id].name}
              caption={
                <>
                  <p>{managerLines[id]}</p>
                  {manager && managerStatus(manager)}
                </>
              }
            >
              {manager && managerActions(manager)}
            </Line>
          );
        })}
      </Section>

      <Section title="Bee Bot’s own keys">
        <div className="flex items-center gap-3 border-b border-edge-subtle py-3">
          <KeyRound {...iconProps} className="shrink-0 text-ink-secondary" />
          <p className="min-w-0 flex-1 text-body-s">
            Anthropic and OpenAI keys for boxed bots are in Usage.
          </p>
          <button type="button" className={`${secondaryButton} shrink-0`} onClick={onOpenKeys}>
            Open Keys and boxes
          </button>
        </div>
      </Section>

      {panel?.type === "item" && (
        <ItemPanel
          key={panel.item?.id ?? panel.kind}
          kind={panel.kind}
          item={panel.item}
          opened={panel.opened}
          items={items}
          bots={bots}
          onClose={closeItemPanel}
          onDelete={(item) => setDialog({ type: "delete", item })}
          onSaved={(toast, itemId) => {
            setPanel(undefined);
            setQuery("");
            focusFresh.current = true;
            setFresh({
              ...(itemId ? { ids: [itemId] } : { before: new Set(items.map((item) => item.id)) }),
              until: Date.now() + freshMs,
            });
            setAttempt(attempt + 1);
            showToast(toast);
          }}
        />
      )}
      {panel?.type === "import" && (
        <ImportPanel
          items={items}
          onClose={closeItemPanel}
          onDone={() => {
            setPanel(undefined);
            focusFirstRow();
          }}
        />
      )}
      {panel?.type === "manager" && panelManager && (
        <ManagerPanel
          key={`${panel.id}-${panel.mode}`}
          manager={panelManager}
          mode={panel.mode}
          bots={bots}
          onWaiting={setWaiting}
          onClose={() => {
            setPanel(undefined);
            setWaiting(null);
            setAttempt(attempt + 1);
          }}
        />
      )}
      {panel?.type === "learn" && <LearnMore onClose={closeItemPanel} />}

      {dialog?.type === "delete" && (
        <Confirm
          title={
            dialog.item.kind === "contact"
              ? `Delete ${dialog.item.title}?`
              : `Delete the ${dialog.item.title} ${kindNouns[dialog.item.kind]}?`
          }
          confirmLabel={`Delete ${kindNouns[dialog.item.kind]}`}
          onConfirm={() => void deleteItem(dialog.item)}
          onClose={() => setDialog(undefined)}
        >
          {deleteText(dialog.item, botNames(dialog.item.botIds, bots))}
        </Confirm>
      )}
      {dialog?.type === "disconnect" && (
        <Confirm
          title={`Disconnect ${managerNames[dialog.manager.id].name}?`}
          confirmLabel="Disconnect"
          onConfirm={() => void disconnect(dialog.manager)}
          onClose={() => setDialog(undefined)}
        >
          {`${andList(botNames(dialog.manager.botIds, bots)) || "Bots"} can’t use ${dialog.manager.id === "bitwarden-secrets" ? "keys and tokens" : "logins"} from ${managerNames[dialog.manager.id].name} until you connect it again. Nothing in ${managerNames[dialog.manager.id].name} changes.`}
        </Confirm>
      )}
    </div>
  );
}

function deleteText(item: VaultItem, names: string[]) {
  const who = andList(names);
  const lead = !who
    ? ""
    : item.kind === "login"
      ? `${who} won’t be able to sign in to ${item.title} on their own. Their Always allow for it is removed too. `
      : item.kind === "card"
        ? `${who} won’t be able to use this card. `
        : `${who} won’t be able to fill in this contact info. Their Always allow for it is removed too. `;
  return `${lead}This can’t be undone.`;
}
