import type { TransferJob, TransferView } from "@beebot/contracts";
import { Bot, CircleX, Download, FileText, Import } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { getPreferences, readPreferences, savePreferences } from "../preferences";
import {
  backupUrl,
  type ConnectionState,
  fetchTransfer,
  getConnectionState,
  postCommand,
  subscribeToConnection,
  uploadBackup,
} from "../serverConnection";
import { showToast } from "../toast";
import { captionClass, Line, PageTitle, Section } from "./SettingsParts";
import { BackupPanel, type Upload } from "./transfer/BackupPanel";
import { type ExportOutcome, ExportPanel } from "./transfer/ExportPanel";
import { MovePanel } from "./transfer/MovePanel";
import { appNames, count, jobFor, secondaryButton, startedJobs } from "./transfer/parts";
import {
  bringInRow,
  bringInToast,
  BringInPanel,
  importedSkills,
  importedTools,
  SkillsAndTools,
  SkillsListPanel,
  startBringIn,
  ToolBotsPanel,
} from "./transfer/SkillsTools";
import { iconProps } from "./ui";

type Kind = TransferJob["kind"];
type Open =
  | { type: "move" | "bring-in" | "restore" | "backup" | "skills" }
  | { type: "tool"; toolId: string };
type SavedBackup = { url: string; fileName: string; size: number };

// Each ended job is announced once, even if the page mounts again.
const announced = new Set<string>();

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

export function lastBackupLine(iso: string | null, now = new Date()) {
  if (!iso) {
    return "Never backed up";
  }
  const date = new Date(iso);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const when =
    date.toDateString() === now.toDateString()
      ? "today"
      : date.toDateString() === yesterday.toDateString()
        ? "yesterday"
        : day.format(date);
  return `Last backup: ${when}, ${clock.format(date)}`;
}

// What the backup carried of this window's preferences, checked the way stored ones are.
function applyAppSettings(settings: Record<string, unknown>) {
  savePreferences({ ...getPreferences(), ...settings });
  savePreferences(readPreferences());
}

async function saveBackupFile({ url, fileName, size }: SavedBackup): Promise<ExportOutcome> {
  const save = window.beeDesktop?.saveBackup;
  if (!save) {
    Object.assign(document.createElement("a"), { href: url, download: fileName }).click();
    return { status: "saved", fileName, path: null, size };
  }
  const saved = await save(url, fileName).catch(() => ({ error: "failed" as const }));
  return saved === null
    ? { status: "cancelled", fileName }
    : "error" in saved
      ? { status: saved.error === "disk_full" ? "full" : "failed", fileName }
      : { status: "saved", fileName, path: saved.path, size: saved.size };
}

export function TransferPage({
  connection,
  onOpenChat,
  onOpenVault,
}: {
  connection: ConnectionState;
  onOpenChat: (botId: string) => void;
  onOpenVault: () => void;
}) {
  const connected = connection.status === "connected";
  const { bots, skills, connectors } = connection.chat;
  const job = connection.transferJob;
  // Undefined while it looks.
  const [view, setView] = useState<TransferView | "failed">();
  const [open, setOpen] = useState<Open>();
  const [jobs, setJobs] = useState<Partial<Record<Kind, string>>>({});
  const [upload, setUpload] = useState<Upload>();
  const [picks, setPicks] = useState(0);
  const [exported, setExported] = useState<ExportOutcome>();
  const [backup, setBackup] = useState<SavedBackup>();
  const fileInput = useRef<HTMLInputElement>(null);
  const uploading = useRef<File>(undefined);

  useEffect(() => {
    if (!connected) {
      return;
    }
    let current = true;
    void fetchTransfer().then((next) => current && setView(next ?? "failed"));
    return () => {
      current = false;
    };
  }, [connected]);

  const look = () => void fetchTransfer().then((next) => setView(next ?? "failed"));
  const lookAgain = () => {
    setView(undefined);
    look();
  };

  // A job someone else started still shows while it runs.
  const tracked = (kind: Kind) =>
    jobFor(
      job,
      jobs[kind] ?? (job?.kind === kind && job.status === "running" ? job.id : undefined),
    );
  const setJob = (kind: Kind, jobId: string | undefined) =>
    setJobs((was) => ({ ...was, [kind]: jobId }));

  async function saveFile(saved: SavedBackup, announce: boolean) {
    setExported({ status: "saving", fileName: saved.fileName });
    const outcome = await saveBackupFile(saved);
    setExported(outcome);
    if (outcome.status === "saved") {
      const { path } = outcome;
      const show = window.beeDesktop?.showInFolder;
      showToast(
        "Backup saved",
        path && show ? { label: "Show in folder", onSelect: () => void show(path) } : undefined,
      );
    } else if (announce) {
      showToast("Bee Bot couldn’t save the backup", {
        label: "Open",
        onSelect: () => setOpen({ type: "backup" }),
      });
    }
  }

  const onEnded = useEffectEvent((ended: TransferJob) => {
    const panelOpen = open?.type === ended.kind;
    const reopen = { label: "Open", onSelect: () => setOpen({ type: ended.kind }) };
    const { result } = ended;
    look();
    if (ended.status === "failed" || !result) {
      if (!panelOpen) {
        const what = {
          move: `Bee Bot couldn’t move ${startedJobs.get(ended.id) || "the bot"}`,
          "bring-in": "Bee Bot couldn’t bring in skills and tools",
          restore: "Bee Bot couldn’t restore the backup",
          backup: "Bee Bot couldn’t save the backup",
        }[ended.kind];
        showToast(what, reopen);
      }
      return;
    }
    if (result.kind === "move") {
      showToast(`${result.name} moved from ${appNames[result.app]}`, {
        label: "Open chat",
        onSelect: () => onOpenChat(result.botId),
      });
    } else if (result.kind === "bring-in") {
      if (panelOpen) {
        setOpen(undefined);
        setJob("bring-in", undefined);
      }
      showToast(bringInToast(result));
    } else if (result.kind === "restore") {
      if (result.appSettings) {
        applyAppSettings(result.appSettings);
      }
      showToast(`Backup restored · ${count(result.bots.length, "bot", "bots")}`);
    } else {
      const saved = {
        url: backupUrl(result.backupId, result.ticket),
        fileName: result.fileName,
        size: result.size,
      };
      setBackup(saved);
      void saveFile(saved, !panelOpen);
    }
  });

  // Checked on every server message, so a job that ended while the page was away is still announced.
  const checkEnded = useEffectEvent(() => {
    const latest = getConnectionState().transferJob;
    if (
      latest &&
      latest.status !== "running" &&
      startedJobs.has(latest.id) &&
      !announced.has(latest.id)
    ) {
      announced.add(latest.id);
      onEnded(latest);
    }
  });
  useEffect(() => {
    const stop = subscribeToConnection(() => checkEnded());
    return () => {
      stop();
    };
  }, []);

  function close(kind: Kind) {
    const followed = tracked(kind);
    if (
      kind === "restore" &&
      upload?.uploadId &&
      followed?.status !== "running" &&
      followed?.status !== "done"
    ) {
      void postCommand({ type: "discard-backup", uploadId: upload.uploadId });
    }
    if (kind === "restore" && followed?.status !== "running") {
      setUpload(undefined);
      uploading.current = undefined;
    }
    if (kind === "backup" && exported?.status !== "saving" && followed?.status !== "running") {
      setExported(undefined);
    }
    if (followed && followed.status !== "running") {
      setJob(kind, undefined);
    }
    setOpen(undefined);
  }

  function chooseFile(file: File) {
    if (upload?.uploadId) {
      void postCommand({ type: "discard-backup", uploadId: upload.uploadId });
    }
    uploading.current = file;
    setUpload({ file, fraction: 0 });
    setPicks((n) => n + 1);
    setJob("restore", undefined);
    setOpen({ type: "restore" });
    if (!/\.beebot$/i.test(file.name)) {
      return;
    }
    void uploadBackup(file, (fraction) =>
      setUpload((was) => (was?.file === file ? { ...was, fraction } : was)),
    ).then((result) => {
      if (uploading.current !== file) {
        if (result.ok) {
          void postCommand({ type: "discard-backup", uploadId: result.uploadId });
        }
        return;
      }
      setUpload({
        file,
        fraction: 1,
        ...(result.ok
          ? { uploadId: result.uploadId }
          : { error: { code: result.code ?? "", message: result.message } }),
      });
    });
  }

  const scanning = view === undefined;
  const failed = view === "failed";
  const loaded = typeof view === "object" ? view : undefined;
  const local = loaded?.local !== false;
  const desktopOnly = "Works in the Bee Bot desktop app";
  const looking = (
    <span role="status" className={captionClass}>
      Looking on this computer…
    </span>
  );

  const foundApps = loaded?.botApps.filter(({ found, bots }) => found && bots.length > 0) ?? [];
  const moveRow = scanning ? (
    <Line icon={Bot} title="Move from another bot app" caption={looking} />
  ) : !local ? (
    <Line icon={Bot} title="Move from another bot app" caption={desktopOnly} />
  ) : failed || foundApps.length === 0 ? (
    <Line
      icon={Bot}
      title="Move from another bot app"
      caption={
        failed
          ? "Bee Bot couldn’t look on this computer"
          : "No other bot apps found on this computer"
      }
    >
      <RowButton connected={connected} onClick={lookAgain}>
        Look again
      </RowButton>
    </Line>
  ) : (
    <Line
      icon={Bot}
      title="Move from another bot app"
      caption={`Found ${foundApps.map(({ id }) => appNames[id]).join(", ")}`}
    >
      <RowButton connected={connected} onClick={() => setOpen({ type: "move" })}>
        Move…
      </RowButton>
    </Line>
  );

  const row = loaded && local ? bringInRow(loaded, skills, connectors) : undefined;
  const skillsRow = scanning ? (
    <Line
      icon={Import}
      title="Skills and tools"
      caption={
        <span
          aria-label="Looking on this computer"
          className="mt-1 block h-3 w-60 max-w-full animate-pulse rounded-xs bg-raised motion-reduce:animate-none"
        />
      }
    />
  ) : !local ? (
    <Line icon={Import} title="Skills and tools" caption={desktopOnly} />
  ) : !row ? (
    <Line icon={Import} title="Skills and tools" caption="Bee Bot couldn’t look on this computer">
      <RowButton connected={connected} onClick={lookAgain}>
        Look again
      </RowButton>
    </Line>
  ) : (
    <Line icon={Import} title="Skills and tools" caption={row.caption}>
      {row.action === "look" ? (
        <RowButton connected={connected} onClick={lookAgain}>
          Look again
        </RowButton>
      ) : row.action === "panel" ? (
        <RowButton connected={connected} onClick={() => setOpen({ type: "bring-in" })}>
          Bring in…
        </RowButton>
      ) : (
        <RowButton
          connected={connected}
          onClick={async () => {
            const started = await startBringIn(true, false);
            if ("error" in started) {
              showToast(started.error);
            } else {
              setJob("bring-in", started.jobId);
              setOpen({ type: "bring-in" });
            }
          }}
        >
          {`Bring in ${row.n}`}
        </RowButton>
      )}
    </Line>
  );

  const tool = open?.type === "tool" ? connectors.find(({ id }) => id === open.toolId) : undefined;
  const imported = importedSkills(skills);

  return (
    <>
      <PageTitle title="Import & export">
        <p className="text-body-s text-ink-secondary">
          Bring your bots and their work into Bee Bot, or take a backup out. Everything stays on
          this computer until you save a backup.
        </p>
      </PageTitle>
      <div className="flex flex-col gap-6 pt-6">
        {!connected && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-card bg-danger-surface px-4 py-3 text-body-s"
          >
            <CircleX {...iconProps} className="shrink-0 text-danger-status" />
            <b className="font-medium whitespace-nowrap text-danger">Can’t reach Bee Bot</b>
            <span>Moving, bringing in, restoring and exporting start again when it’s back.</span>
          </div>
        )}
        <Section title="Bring in">
          {moveRow}
          {skillsRow}
          <Line
            icon={FileText}
            title="Import a backup"
            caption="Restore bots and chats from a .beebot file"
          >
            <RowButton connected={connected} onClick={() => fileInput.current?.click()}>
              Choose file…
            </RowButton>
          </Line>
          <input
            ref={fileInput}
            type="file"
            accept=".beebot"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) {
                chooseFile(file);
              }
            }}
          />
        </Section>
        <SkillsAndTools
          skills={imported}
          tools={importedTools(connectors)}
          bots={bots}
          connected={connected}
          onView={() => setOpen({ type: "skills" })}
          onChooseBots={(chosen) => setOpen({ type: "tool", toolId: chosen.id })}
        />
        <Section title="Take out">
          <Line
            icon={Download}
            title="Export a full backup"
            caption={`Password-protected. Saved logins are left out. · ${lastBackupLine(loaded?.lastBackupAt ?? null)}`}
          >
            <RowButton connected={connected} onClick={() => setOpen({ type: "backup" })}>
              Export…
            </RowButton>
          </Line>
        </Section>
      </div>

      {open?.type === "move" && loaded && (
        <MovePanel
          apps={loaded.botApps}
          connected={connected}
          job={tracked("move")}
          onJob={(jobId) => setJob("move", jobId)}
          onClose={() => close("move")}
          onOpenChat={onOpenChat}
        />
      )}
      {open?.type === "bring-in" && loaded && (
        <BringInPanel
          view={loaded}
          connected={connected}
          job={tracked("bring-in")}
          onJob={(jobId) => setJob("bring-in", jobId)}
          onClose={() => close("bring-in")}
        />
      )}
      {open?.type === "restore" && upload && (
        <BackupPanel
          key={picks}
          upload={upload}
          connected={connected}
          job={tracked("restore")}
          onJob={(jobId) => setJob("restore", jobId)}
          onChooseFile={() => fileInput.current?.click()}
          onOpenVault={onOpenVault}
          onClose={() => close("restore")}
        />
      )}
      {open?.type === "backup" && (
        <ExportPanel
          connected={connected}
          job={tracked("backup")}
          outcome={exported}
          desktop={window.beeDesktop?.saveBackup !== undefined}
          onJob={(jobId) => setJob("backup", jobId)}
          onSaveAgain={() => backup && void saveFile(backup, false)}
          onShowInFolder={(path) => void window.beeDesktop?.showInFolder?.(path)}
          onClose={() => close("backup")}
        />
      )}
      {open?.type === "skills" && (
        <SkillsListPanel skills={imported} onClose={() => setOpen(undefined)} />
      )}
      {tool && (
        <ToolBotsPanel
          key={tool.id}
          tool={tool}
          bots={bots}
          connected={connected}
          onClose={() => setOpen(undefined)}
        />
      )}
    </>
  );
}

function RowButton({
  connected,
  onClick,
  children,
}: {
  connected: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button type="button" className={secondaryButton} disabled={!connected} onClick={onClick}>
      {children}
    </button>
  );
}
