import type { Bot, VaultItem, VaultItemKind } from "@beebot/contracts";

export type Tab = "all" | VaultItemKind;
// "all", "none" (shared with no bot), or a bot's ID.
export type BotFilter = string;

export function filterItems(
  items: VaultItem[],
  { query, bot, tab }: { query: string; bot: BotFilter; tab: Tab },
) {
  const q = query.trim().toLowerCase();
  // Newest first, so a saved or imported item shows at the top.
  const shown = items
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    .filter(
      (item) =>
        (!q || item.title.toLowerCase().includes(q) || item.detail.toLowerCase().includes(q)) &&
        (bot === "all" || (bot === "none" ? item.botIds.length === 0 : item.botIds.includes(bot))),
    );
  const count = (kind: VaultItemKind) => shown.filter((item) => item.kind === kind).length;
  return {
    rows: tab === "all" ? shown : shown.filter((item) => item.kind === tab),
    counts: {
      all: shown.length,
      login: count("login"),
      card: count("card"),
      contact: count("contact"),
    },
  };
}

export const botNames = (ids: string[], bots: Bot[]) =>
  bots.filter((bot) => ids.includes(bot.id)).map((bot) => bot.name);

const day = 86_400_000;

export function lastUsedLine(item: VaultItem, bots: Bot[], now: number) {
  if (!item.lastUsedAt) {
    return "Never used";
  }
  const who = bots.find((bot) => bot.id === item.lastUsedBotId)?.name ?? "a bot";
  const used = new Date(item.lastUsedAt);
  const minutes = Math.floor((now - used.getTime()) / 60_000);
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const when =
    minutes < 1
      ? "just now"
      : minutes < 60
        ? `${minutes}m ago`
        : minutes < 24 * 60
          ? `${Math.floor(minutes / 60)}h ago`
          : used.getTime() >= midnight - day
            ? "yesterday"
            : used.getTime() >= midnight - 6 * day
              ? `${Math.ceil((midnight - used.getTime()) / day)} days ago`
              : used.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return `Last used by ${who} · ${when}`;
}
