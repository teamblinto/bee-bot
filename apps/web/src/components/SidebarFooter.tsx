import {
  CircleCheck,
  CircleDashed,
  CircleX,
  Download,
  LoaderCircle,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from "lucide-react";

import { useDesktopUpdate } from "../desktop";
import { connectionLines, engineFix } from "../labels";
import { savePreferences, usePreferences } from "../preferences";
import { type ConnectionState, sendCommand } from "../serverConnection";
import { remainingPercent } from "../usageLimits";
import { Tooltip } from "./Tooltip";
import { iconProps, switchClass, SystemTheme } from "./ui";

function statusLine({ status, engine, claudeUpdate }: ConnectionState) {
  if (status === "connecting") {
    return { Icon: LoaderCircle, text: connectionLines.connecting, tone: "busy" } as const;
  }
  if (status === "connected" && claudeUpdate.status === "updating") {
    return { Icon: LoaderCircle, text: "Updating Claude Code…", tone: "busy" } as const;
  }
  const problem =
    status === "connected" ? engine && engineFix(engine)?.label : connectionLines[status];
  if (problem) {
    return { Icon: CircleX, text: problem, tone: "error" } as const;
  }
  if (engine?.auth === "unknown") {
    return { Icon: CircleDashed, text: "Claude login not checked", tone: "neutral" } as const;
  }
  const updated =
    claudeUpdate.status === "done" && claudeUpdate.changed && claudeUpdate.version
      ? ` · updated to ${claudeUpdate.version}`
      : "";
  const text = engine ? `Claude ready${updated}` : "Connected";
  return { Icon: CircleCheck, text, tone: "ok" } as const;
}

const iconTones = {
  busy: "motion-safe:animate-spin",
  error: "text-danger-status",
  neutral: "",
  ok: "text-success-status",
};

const themes = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "Match system", Icon: SystemTheme },
] as const;

function ThemeSwitch() {
  const { theme } = usePreferences();
  return (
    <div role="group" aria-label="Theme" className="flex gap-0.5 rounded-field bg-raised p-0.5">
      {themes.map(({ value, label, Icon }) => (
        <Tooltip key={value} label={label}>
          <button
            type="button"
            aria-label={label}
            aria-pressed={theme === value}
            className="flex size-6 items-center justify-center rounded-xs border border-transparent text-ink-secondary transition-colors hover:text-ink aria-pressed:border-edge-subtle aria-pressed:bg-card aria-pressed:text-ink"
            onClick={() => savePreferences({ theme: value })}
          >
            <Icon {...iconProps} />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

function UpdateLine() {
  const update = useDesktopUpdate();
  if (update?.status === "downloading") {
    return (
      <p className="flex items-center gap-2 text-caption text-ink-secondary">
        <Download {...iconProps} size={12} className="shrink-0" />
        Downloading update · {Math.round(update.percent)}%
      </p>
    );
  }
  if (update?.status === "ready") {
    return (
      <button
        type="button"
        className="flex items-center gap-2 self-start rounded-xs text-caption text-ink-secondary transition-colors hover:text-ink"
        onClick={() => void window.beeDesktop?.updates?.install()}
      >
        <RefreshCw {...iconProps} size={12} className="shrink-0 text-brand-icon" />
        Update ready · Restart
      </button>
    );
  }
  return null;
}

function PlanMeter({ connection, onUsage }: { connection: ConnectionState; onUsage: () => void }) {
  const week = connection.chat.usageLimits
    .find(({ accountId }) => accountId === "claude")
    ?.windows.find(({ kind }) => kind === "weekly");
  const remaining = week && remainingPercent(week);
  if (remaining === undefined || remaining === null) {
    return null;
  }
  const used = 100 - remaining;
  const atLimit = used === 100;
  return (
    <button
      type="button"
      className={`flex w-full flex-col gap-1 rounded-xs text-left text-caption ${atLimit ? "text-danger" : "text-ink-secondary"}`}
      onClick={onUsage}
    >
      {atLimit ? "Plan · limit reached this week" : `Plan · ${used}% of this week`}
      <span className="h-1 w-full overflow-hidden rounded-full bg-raised">
        <span
          className={`block h-full rounded-full forced-colors:bg-[CanvasText] ${atLimit ? "bg-danger-status" : "bg-brand-fill"}`}
          style={{ width: `${used}%` }}
        />
      </span>
    </button>
  );
}

export function SidebarFooter({
  connection,
  settingsOpen,
  onUsage,
  onSettings,
}: {
  connection: ConnectionState;
  settingsOpen: boolean;
  onUsage: () => void;
  onSettings: () => void;
}) {
  const status = statusLine(connection);
  return (
    <div className="flex shrink-0 flex-col gap-3 border-t border-edge-subtle px-2 pt-3">
      <p
        role="status"
        data-status={connection.status}
        className={`flex items-center gap-2 text-caption ${status.tone === "error" ? "text-danger" : "text-ink-secondary"}`}
      >
        <status.Icon {...iconProps} size={12} className={`shrink-0 ${iconTones[status.tone]}`} />
        {status.text}
      </p>
      <UpdateLine />
      <PlanMeter connection={connection} onUsage={onUsage} />
      <label className="flex cursor-pointer items-center justify-between gap-2 text-caption text-ink-secondary">
        Share usage data
        <input
          type="checkbox"
          role="switch"
          className={switchClass}
          checked={connection.chat.usageData === true}
          onChange={(event) =>
            void sendCommand({ type: "set-usage-data", on: event.target.checked })
          }
        />
      </label>
      <div className="flex items-center justify-between">
        <ThemeSwitch />
        <Tooltip label="Settings">
          <button
            type="button"
            aria-label="Settings"
            aria-current={settingsOpen}
            className="button button-icon"
            onClick={onSettings}
          >
            <Settings {...iconProps} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
