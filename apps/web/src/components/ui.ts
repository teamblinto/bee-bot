import { createLucideIcon } from "lucide-react";

// The design's drawing of Lucide's sun-moon. Newer Lucide versions redrew it.
export const SystemTheme = createLucideIcon("system-theme", [
  ["path", { d: "M12 8a2.83 2.83 0 0 0 4 4 4 4 0 1 1-4-4", key: "moon" }],
  ["path", { d: "M12 2v2", key: "n" }],
  ["path", { d: "M12 20v2", key: "s" }],
  ["path", { d: "m4.9 4.9 1.4 1.4", key: "nw" }],
  ["path", { d: "m17.7 17.7 1.4 1.4", key: "se" }],
  ["path", { d: "M2 12h2", key: "w" }],
  ["path", { d: "M20 12h2", key: "e" }],
  ["path", { d: "m6.3 17.7-1.4 1.4", key: "sw" }],
  ["path", { d: "m19.1 4.9-1.4 1.4", key: "ne" }],
]);

export const iconProps = { size: 16, strokeWidth: 2, "aria-hidden": true } as const;

export const switchClass =
  "relative h-[18px] w-8 shrink-0 cursor-pointer appearance-none rounded-full bg-edge-strong transition-colors before:absolute before:top-0.5 before:left-0.5 before:size-3.5 before:rounded-full before:bg-card before:transition-transform checked:bg-brand-fill checked:before:translate-x-3.5";

export const columnClass = "mx-auto w-full max-w-[calc(var(--chat-width)+2rem)] px-4";
