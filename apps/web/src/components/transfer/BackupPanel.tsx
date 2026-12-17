import { BackupPreview, type TransferJob } from "@beebot/contracts";
import { CircleX } from "lucide-react";
import { useId, useState } from "react";

import { postCommand } from "../../serverConnection";
import { Banner, FileChip, Panel, Problem, Progress } from "../SettingsParts";
import { iconProps } from "../ui";
import {
  andList,
  CloseButton,
  count,
  headingClass,
  primaryButton,
  quietClass,
  Running,
  secondaryButton,
  startedJobs,
  textClass,
} from "./parts";

export type Upload = {
  file: File;
  fraction: number;
  uploadId?: string;
  error?: { code: string; message: string };
};

const dayFormat = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});
const shortDay = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

const versionOf = (body: unknown) =>
  body && typeof body === "object" && "version" in body && typeof body.version === "string"
    ? body.version
    : undefined;

export function restoredLine(result: Extract<TransferJob["result"], { kind: "restore" }>) {
  const head = `Restored ${count(result.bots.length, "bot", "bots")}, ${count(result.chats, "chat", "chats")} and ${count(result.rooms, "Room", "Rooms")}.`;
  const kept = result.bots
    .filter(({ name, as, replaced }) => !replaced && as !== name)
    .map(({ name, as }) => `${as} was kept beside the ${name} already here.`);
  const replaced = result.bots.filter(({ replaced }) => replaced).map(({ name }) => name);
  return [
    head,
    ...kept,
    ...(replaced.length > 0
      ? [`${andList(replaced)} ${replaced.length === 1 ? "was" : "were"} replaced.`]
      : []),
  ].join(" ");
}

export function BackupPanel({
  upload,
  connected,
  job,
  onJob,
  onChooseFile,
  onOpenVault,
  onClose,
}: {
  upload: Upload;
  connected: boolean;
  job: TransferJob | undefined;
  onJob: (jobId: string | undefined) => void;
  onChooseFile: () => void;
  onOpenVault: () => void;
  onClose: () => void;
}) {
  const passwordId = useId();
  const [password, setPassword] = useState("");
  const [wrong, setWrong] = useState(false);
  const [refusal, setRefusal] = useState<{ code: string; message: string; version?: string }>();
  const [preview, setPreview] = useState<BackupPreview>();
  const [picks, setPicks] = useState<Record<string, "keep" | "replace">>({});
  const [busy, setBusy] = useState(false);
  const title = "Import a backup";
  const { file, uploadId } = upload;
  const cancel = <CloseButton label="Cancel" onClose={onClose} />;

  if (job?.status === "running") {
    return (
      <Panel title={title} footer={<CloseButton onClose={onClose} />} onClose={onClose}>
        <Running
          title="Restoring the backup"
          label={`Restoring ${job.phase === "saving" ? "bots" : job.phase}`}
          amount={`${job.done} of ${job.total}`}
          done={job.done}
          total={job.total}
          note="You can close this panel. Restoring carries on and tells you when it’s done."
        />
      </Panel>
    );
  }

  if (job?.status === "done" && job.result?.kind === "restore") {
    return (
      <Panel
        title={title}
        footer={
          <>
            <button
              type="button"
              className={secondaryButton}
              onClick={() => {
                onClose();
                onOpenVault();
              }}
            >
              Open Vault
            </button>
            <button type="button" className={primaryButton} onClick={onClose}>
              Done
            </button>
          </>
        }
        onClose={onClose}
      >
        <h4 className={headingClass}>Backup restored</h4>
        <p className={textClass}>{restoredLine(job.result)}</p>
        <Banner>
          Saved logins aren’t in backups. Add them, and reconnect password managers, in Vault.
        </Banner>
      </Panel>
    );
  }

  const notBackup = !/\.beebot$/i.test(file.name);
  const problem = refusal ?? upload.error;
  if (notBackup || problem) {
    const newer = problem?.code === "transfer_newer_version";
    const version = refusal?.version;
    const text = newer
      ? `This backup was made by a newer Bee Bot${version ? ` (${version})` : ""}. Update Bee Bot to restore this backup.`
      : notBackup ||
          problem?.code === "transfer_not_a_backup" ||
          problem?.code === "transfer_unreadable"
        ? `Bee Bot can’t read ${file.name}. Choose a .beebot backup file.`
        : (problem?.message ?? "That didn’t work. Try again.");
    return (
      <Panel
        title={title}
        footer={
          <>
            {cancel}
            <button type="button" data-autofocus className={primaryButton} onClick={onChooseFile}>
              Choose another file
            </button>
          </>
        }
        onClose={onClose}
      >
        <FileChip name={file.name} />
        <Problem text={text} />
      </Panel>
    );
  }

  if (preview && uploadId) {
    const here = preview.bots.filter(({ keptAs }) => keptAs !== null);
    return (
      <Panel
        title={title}
        footer={
          <>
            {cancel}
            <button type="submit" className={primaryButton} disabled={busy || !connected}>
              Restore
            </button>
          </>
        }
        onClose={onClose}
        onSubmit={async () => {
          setBusy(true);
          const result = await postCommand({
            type: "restore-backup",
            uploadId,
            replace: here.filter(({ id }) => picks[id] === "replace").map(({ id }) => id),
          });
          setBusy(false);
          const jobId =
            result.ok && result.body && typeof result.body === "object" && "jobId" in result.body
              ? String(result.body.jobId)
              : undefined;
          if (jobId) {
            startedJobs.set(jobId, file.name);
            onJob(jobId);
          } else if (!result.ok) {
            setRefusal({ code: result.code ?? "", message: result.message });
          }
        }}
      >
        <FileChip name={file.name} />
        <h4 className={headingClass}>
          Made {dayFormat.format(new Date(preview.madeAt))} on {preview.madeOn}
        </h4>
        <p className="field-label">In this backup</p>
        <p className={textClass}>
          {[
            count(preview.bots.length, "bot", "bots"),
            count(preview.chats, "chat", "chats"),
            count(preview.rooms, "Room", "Rooms"),
            ...(preview.auditSince
              ? [`Audit since ${shortDay.format(new Date(preview.auditSince))}`]
              : []),
            "App settings",
          ].join(" · ")}
        </p>
        <p className={quietClass}>
          Not in any backup: saved logins, password managers, Bee Bot’s own keys.
        </p>
        {here.length > 0 && (
          <h4 className={headingClass}>
            {here.length === 1 ? "1 bot is already here" : `${here.length} bots are already here`}
          </h4>
        )}
        {here.map((bot) => {
          const pick = picks[bot.id] ?? "keep";
          return (
            <fieldset key={bot.id} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
              <legend className="field-label pb-2">{bot.name}</legend>
              <div className="flex flex-wrap gap-x-6 gap-y-2">
                {(["keep", "replace"] as const).map((value) => (
                  <label key={value} className="flex cursor-pointer items-center gap-2 text-body-s">
                    <input
                      type="radio"
                      name={`restore-${bot.id}`}
                      className="size-4 shrink-0 accent-brand-fill"
                      checked={pick === value}
                      onChange={() => setPicks({ ...picks, [bot.id]: value })}
                    />
                    {value === "keep" ? "Keep both" : "Replace"}
                  </label>
                ))}
              </div>
              <p className="text-caption text-ink-secondary">
                {pick === "keep"
                  ? `Arrives as ${bot.keptAs}.`
                  : `${bot.name} here is replaced, with its chats.`}
              </p>
            </fieldset>
          );
        })}
        {job?.status === "failed" && (
          <Problem text="Bee Bot couldn’t restore the backup. Nothing that was already here changed. Try again." />
        )}
      </Panel>
    );
  }

  const uploading = !uploadId;
  return (
    <Panel
      title={title}
      status={
        uploading
          ? `Uploading · ${Math.round(upload.fraction * 100)}%`
          : password
            ? undefined
            : "Type the password first"
      }
      footer={
        <>
          {cancel}
          <button
            type="submit"
            className={primaryButton}
            disabled={!password || uploading || busy || !connected}
          >
            Open backup
          </button>
        </>
      }
      onClose={onClose}
      onSubmit={async () => {
        if (!password || !uploadId) {
          return;
        }
        setBusy(true);
        const result = await postCommand({ type: "open-backup", uploadId, password });
        setBusy(false);
        const parsed = result.ok ? BackupPreview.safeParse(result.body) : undefined;
        if (parsed?.success) {
          setPreview(parsed.data);
        } else if (!result.ok && result.code === "transfer_wrong_password") {
          setWrong(true);
        } else if (!result.ok) {
          const version = versionOf(result.body);
          setRefusal({
            code: result.code ?? "",
            message: result.message,
            ...(version && { version }),
          });
        } else {
          setRefusal({ code: "transfer_unreadable", message: "" });
        }
      }}
    >
      <FileChip name={file.name} />
      {uploading && <Progress label="Uploading the backup" done={upload.fraction} total={1} />}
      <p className={textClass}>This backup is password-protected.</p>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={passwordId} className="field-label">
          Password
        </label>
        <input
          id={passwordId}
          data-autofocus
          type="password"
          autoComplete="off"
          className="field"
          value={password}
          aria-invalid={wrong}
          aria-describedby={wrong ? `${passwordId}-error` : undefined}
          onChange={(event) => {
            setPassword(event.target.value);
            setWrong(false);
          }}
        />
        {wrong && (
          <p
            id={`${passwordId}-error`}
            role="alert"
            className="flex items-center gap-1 text-caption text-danger"
          >
            <CircleX {...iconProps} size={12} className="shrink-0" />
            That password doesn’t open this backup.
          </p>
        )}
      </div>
    </Panel>
  );
}
