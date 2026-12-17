import type { TransferJob } from "@beebot/contracts";
import { CircleX } from "lucide-react";
import { useId, useState } from "react";

import { getPreferences } from "../../preferences";
import { postCommand } from "../../serverConnection";
import { FileChip, Panel, Problem } from "../SettingsParts";
import { iconProps } from "../ui";
import {
  CloseButton,
  headingClass,
  primaryButton,
  quietClass,
  Running,
  secondaryButton,
  startedJobs,
  textClass,
} from "./parts";

export type ExportOutcome =
  | { status: "saving"; fileName: string }
  | { status: "saved"; fileName: string; path: string | null; size: number }
  | { status: "full" | "failed" | "cancelled"; fileName: string };

const inIt = [
  "All bots, with their skills, routines, memories and Always allowed rules",
  "Chats and run history",
  "Rooms",
  "Audit history",
  "App settings",
];
const leftOut = [
  "Saved logins: passwords never leave this computer.",
  "Password managers: reconnect them after you restore.",
  "Bee Bot’s own keys: add them again in Usage.",
];

export function formatSize(bytes: number) {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit > 0 && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export const defaultFileName = (now = new Date()) =>
  `Bee Bot backup ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}.beebot`;

export function passwordRule(password: string, confirm: string) {
  return !password || !confirm
    ? "Set a password first"
    : password !== confirm
      ? "The passwords must match"
      : undefined;
}

const problemLines = {
  full: "Bee Bot couldn’t save the backup. There isn’t enough space on this disk.",
  failed: "Bee Bot couldn’t save the backup.",
  cancelled: "The backup wasn’t saved: no place was chosen.",
};

export function ExportPanel({
  connected,
  job,
  outcome,
  desktop,
  onJob,
  onSaveAgain,
  onShowInFolder,
  onClose,
}: {
  connected: boolean;
  job: TransferJob | undefined;
  outcome: ExportOutcome | undefined;
  // Whether the desktop app saves the file, so it can show it and offer another place.
  desktop: boolean;
  onJob: (jobId: string | undefined) => void;
  onSaveAgain: () => void;
  onShowInFolder: (path: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const title = "Export a full backup";
  const fileName = outcome?.fileName ?? defaultFileName();

  if (job?.status === "running" || outcome?.status === "saving") {
    const share = job?.status === "running" && job.total > 0 ? job.done / job.total : 1;
    return (
      <Panel title={title} footer={<CloseButton onClose={onClose} />} onClose={onClose}>
        <Running
          title="Saving backup"
          label={fileName}
          amount={`${Math.round(share * 100)}%`}
          done={share}
          total={1}
          note="You can close this panel. Saving carries on and tells you when it’s done."
        />
      </Panel>
    );
  }

  if (outcome?.status === "saved") {
    const { path } = outcome;
    const shown = path
      ? path.split(/[\\/]/).filter(Boolean).slice(-2).join(" › ")
      : outcome.fileName;
    return (
      <Panel
        title={title}
        footer={
          <>
            {path && desktop && (
              <button
                type="button"
                className={secondaryButton}
                onClick={() => onShowInFolder(path)}
              >
                Show in folder
              </button>
            )}
            <button type="button" className={primaryButton} onClick={onClose}>
              Done
            </button>
          </>
        }
        onClose={onClose}
      >
        <h4 className={headingClass}>Backup saved</h4>
        <FileChip name={`${shown} · ${formatSize(outcome.size)}`} />
        <p className={quietClass}>Keep the password somewhere safe. Bee Bot can’t recover it.</p>
      </Panel>
    );
  }

  if (outcome) {
    return (
      <Panel
        title={title}
        footer={
          <>
            <CloseButton label="Cancel" onClose={onClose} />
            {desktop && (
              <button type="button" className={primaryButton} onClick={onSaveAgain}>
                Choose another place
              </button>
            )}
          </>
        }
        onClose={onClose}
      >
        <p className={textClass}>{outcome.fileName}</p>
        <Problem text={problemLines[outcome.status]}>
          <button type="button" data-autofocus className={secondaryButton} onClick={onSaveAgain}>
            Try again
          </button>
        </Problem>
      </Panel>
    );
  }

  const rule = passwordRule(password, confirm);
  const save = async () => {
    if (rule) {
      setMismatch(rule === "The passwords must match");
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await postCommand({
      type: "create-backup",
      password,
      appSettings: { ...getPreferences() },
    });
    setBusy(false);
    const jobId =
      result.ok && result.body && typeof result.body === "object" && "jobId" in result.body
        ? String(result.body.jobId)
        : undefined;
    if (!jobId) {
      setError(result.ok ? "That didn’t start. Try again." : result.message);
      return;
    }
    startedJobs.set(jobId, defaultFileName());
    onJob(jobId);
  };

  return (
    <Panel
      title={title}
      status={rule}
      footer={
        <>
          <CloseButton label="Cancel" onClose={onClose} />
          <button type="submit" className={primaryButton} disabled={!!rule || busy || !connected}>
            Save backup…
          </button>
        </>
      }
      onClose={onClose}
      onSubmit={() => void save()}
    >
      <p className="field-label">In it</p>
      <ul className={textClass}>
        {inIt.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <p className="field-label">Left out</p>
      <ul className={quietClass}>
        {leftOut.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-password`} className="field-label">
          Password
        </label>
        <input
          id={`${id}-password`}
          data-autofocus
          type="password"
          autoComplete="new-password"
          className="field"
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
            if (event.target.value === confirm) {
              setMismatch(false);
            }
          }}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-confirm`} className="field-label">
          Confirm password
        </label>
        <input
          id={`${id}-confirm`}
          type="password"
          autoComplete="new-password"
          className="field"
          value={confirm}
          aria-invalid={mismatch}
          aria-describedby={`${id}-confirm-help`}
          onChange={(event) => {
            setConfirm(event.target.value);
            if (event.target.value === password) {
              setMismatch(false);
            }
          }}
          onBlur={() => setMismatch(!!password && !!confirm && password !== confirm)}
          // A disabled Save stops Enter from submitting, so Enter shows the mismatch here.
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              setMismatch(!!password && !!confirm && password !== confirm);
            }
          }}
        />
        {mismatch ? (
          <p
            id={`${id}-confirm-help`}
            role="alert"
            className="flex items-center gap-1 text-caption text-danger"
          >
            <CircleX {...iconProps} size={12} className="shrink-0" />
            The passwords don’t match.
          </p>
        ) : (
          <p id={`${id}-confirm-help`} className="field-help">
            Bee Bot can’t recover this password. Without it, nobody can open the backup, including
            you.
          </p>
        )}
      </div>
      {job?.status === "failed" && !error && (
        <Problem text="Bee Bot couldn’t make the backup. Try again." />
      )}
      {error && <Problem text={error} />}
    </Panel>
  );
}
