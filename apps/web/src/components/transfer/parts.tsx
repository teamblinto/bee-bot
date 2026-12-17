import type { AiAppId, BotAppId, LeftOut, TransferJob } from "@beebot/contracts";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { formatCount } from "../../labels";
import { captionClass, Progress, smallButton } from "../SettingsParts";
import { checkboxClass } from "../SidePanel";
import { iconProps } from "../ui";

export const appNames: Record<BotAppId, string> = {
  openmausbot: "OpenMausBot",
  hermes: "Hermes",
  grokbot: "Grok Bot",
};
export const aiAppNames: Record<AiAppId, string> = { claude: "Claude Code", codex: "Codex" };

export const secondaryButton = `${smallButton} button-outline`;
export const primaryButton = `${smallButton} button-primary`;
export const textClass = "text-body-s";
export const quietClass = "text-body-s text-ink-secondary";
export const headingClass = "text-title-s font-semibold";

export const andList = (items: string[]) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

export const count = (n: number, one: string, many: string) =>
  `${formatCount(n)} ${n === 1 ? one : many}`;

// Jobs this window started, with the name its panel shows, so a reload never repeats a toast.
export const startedJobs = new Map<string, string>();

export const jobFor = (job: TransferJob | null, jobId: string | undefined) =>
  job && job.id === jobId ? job : undefined;

const reasons: Record<LeftOut["reason"], string> = {
  invalid: "Bee Bot couldn’t read it",
  exists: "it’s already here",
  unsupported: "Bee Bot has no app that matches it yet",
  too_large: "it’s too large",
  failed: "it didn’t copy",
};
const kinds: Record<LeftOut["kind"], [string, string]> = {
  skill: ["skill", "skills"],
  routine: ["routine", "routines"],
  memory: ["memory", "memories"],
  app: ["app", "apps"],
  chat: ["chat", "chats"],
  bot: ["bot", "bots"],
  tool: ["tool", "tools"],
};

// One sentence per kind, then each item with why, as the design's partial move has it.
export function leftOutLine(leftOut: LeftOut[], botName: string) {
  return Object.entries(kinds)
    .map(([kind, [one, many]]) => ({
      kind,
      one,
      many,
      items: leftOut.filter((item) => item.kind === kind),
    }))
    .filter(({ items }) => items.length > 0)
    .map(({ kind, one, many, items }) => {
      const head = `${count(items.length, one, many)} didn’t come over.`;
      const shown = items.slice(0, 5).map(({ name, reason }) => {
        const tail =
          kind === "app" && reason === "unsupported"
            ? `, so ${botName}’s routines that used it are paused`
            : "";
        return `${name}: ${reasons[reason]}${tail}.`;
      });
      const more = items.length > 5 ? [`And ${formatCount(items.length - 5)} more.`] : [];
      return [head, ...shown, ...more].join(" ");
    })
    .join(" ");
}

// A choice drawn as a card: dot, icon, title over caption.
export function RadioCard({
  name,
  icon: Icon,
  title,
  caption,
  checked,
  disabled = false,
  onChange,
}: {
  name: string;
  icon: LucideIcon;
  title: string;
  caption: string;
  checked: boolean;
  disabled?: boolean;
  onChange: () => void;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-card border border-edge p-3 transition-colors hover:bg-hover has-checked:border-focus has-checked:bg-brand-surface has-disabled:cursor-not-allowed has-disabled:bg-disabled has-disabled:text-ink-disabled has-disabled:hover:bg-disabled">
      <input
        type="radio"
        name={name}
        className={checkboxClass}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
      <Icon
        {...iconProps}
        className={`mt-0.5 shrink-0 ${disabled ? "text-ink-disabled" : "text-ink-secondary"}`}
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-body-s font-medium">{title}</span>
        <span className={disabled ? "text-caption" : captionClass}>{caption}</span>
      </span>
    </label>
  );
}

export function CheckRow({
  title,
  caption,
  checked,
  disabled = false,
  onChange,
}: {
  title: string;
  caption?: string | undefined;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label
      className={`flex min-h-6 items-start gap-2.5 ${disabled ? "cursor-not-allowed text-ink-disabled" : "cursor-pointer"}`}
    >
      <input
        type="checkbox"
        className={checkboxClass}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="flex min-w-0 flex-col">
        <span className="text-body-s">{title}</span>
        {caption && <span className={disabled ? "text-caption" : captionClass}>{caption}</span>}
      </span>
    </label>
  );
}

export function Checks({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <legend className="field-label pb-0.5">{legend}</legend>
      {children}
    </fieldset>
  );
}

// A running job: what it does now, how far, and that the panel may close.
export function Running({
  title,
  label,
  amount,
  done,
  total,
  note,
}: {
  title: string;
  label: string;
  amount: string;
  done: number;
  total: number;
  note: string;
}) {
  return (
    <>
      <h4 className={headingClass}>{title}</h4>
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <span role="status" className={`${textClass} min-w-0 truncate`}>
            {label}
          </span>
          <span className={`shrink-0 ${captionClass}`}>{amount}</span>
        </div>
        <Progress label={title} done={done} total={total} />
      </div>
      <p className={quietClass}>{note}</p>
    </>
  );
}

export function CloseButton({ onClose, label = "Close" }: { onClose: () => void; label?: string }) {
  return (
    <button type="button" className={secondaryButton} onClick={onClose}>
      {label}
    </button>
  );
}
