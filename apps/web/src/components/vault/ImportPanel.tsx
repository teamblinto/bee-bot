import type { VaultItem } from "@beebot/contracts";
import { CircleCheck, FileText } from "lucide-react";
import { useRef, useState } from "react";

import { type ImportedLogin, readLogins } from "../../vaultImport";
import { Banner, FileChip, Panel, Problem, Progress } from "../SettingsParts";
import { iconProps } from "../ui";
import { clearImportJob, loginsImportedLine, runImport, useImportJob } from "./importJob";
import { EmptyBlock, primaryButton, secondaryButton } from "./parts";

type Step =
  | { step: "choose" }
  | { step: "reading"; file: string; read: number; size: number }
  | { step: "empty" | "bad"; file: string }
  | { step: "preview"; file: string; logins: ImportedLogin[]; skipped: number }
  | { step: "job" };

const loginCount = (count: number) => `${count} ${count === 1 ? "login" : "logins"}`;

export function ImportPanel({
  items,
  onClose,
  onDone,
}: {
  items: VaultItem[];
  onClose: () => void;
  onDone: () => void;
}) {
  const job = useImportJob();
  const [current, setState] = useState<Step>(() =>
    job?.status === "running" ? { step: "job" } : { step: "choose" },
  );
  // A finished import the page cleared leaves nothing to show.
  const state: Step = current.step === "job" && !job ? { step: "choose" } : current;
  const picker = useRef<HTMLInputElement>(null);
  const reader = useRef<FileReader>(null);

  function read(file: File) {
    reader.current?.abort();
    const next = new FileReader();
    reader.current = next;
    setState({ step: "reading", file: file.name, read: 0, size: file.size });
    next.onprogress = ({ loaded, total }) =>
      setState({ step: "reading", file: file.name, read: loaded, size: total });
    next.onerror = () => setState({ step: "bad", file: file.name });
    next.onload = () => {
      const result = readLogins(
        typeof next.result === "string" ? next.result : "",
        items
          .filter((item) => item.kind === "login")
          .map((item) => ({ host: item.title, username: item.detail })),
      );
      setState(
        result.kind === "bad"
          ? { step: "bad", file: file.name }
          : result.logins.length + result.skipped === 0
            ? { step: "empty", file: file.name }
            : { step: "preview", file: file.name, ...result },
      );
    };
    next.readAsText(file);
  }

  function close() {
    reader.current?.abort();
    onClose();
  }

  const chooseButton = (label: string) => (
    <button
      type="button"
      className={`${secondaryButton} self-start`}
      onClick={() => picker.current?.click()}
    >
      {label}
    </button>
  );
  const waitingFooter = (
    <>
      <button type="button" className={secondaryButton} onClick={close}>
        Cancel
      </button>
      <button type="button" className={primaryButton} disabled>
        Import
      </button>
    </>
  );
  const intro = (
    <p className="text-body-s">
      Choose a .csv file exported from your password manager or browser.
    </p>
  );

  let body;
  let footer = waitingFooter;
  let status: string | undefined;
  if (state.step === "choose") {
    status = "Choose a file first";
    body = (
      <>
        {intro}
        {chooseButton("Choose file…")}
      </>
    );
  } else if (state.step === "reading") {
    body = (
      <>
        {intro}
        <FileChip name={state.file} />
        <div className="flex flex-col gap-2">
          <p role="status" className="text-body-s">
            Reading {state.file}…
          </p>
          <Progress label={`Reading ${state.file}`} done={state.read} total={state.size} />
        </div>
      </>
    );
  } else if (state.step === "empty") {
    body = (
      <>
        <FileChip name={state.file} />
        <EmptyBlock
          icon={FileText}
          title={`No logins in ${state.file}`}
          text="Check you exported logins, not another kind of item."
        >
          {chooseButton("Choose another file")}
        </EmptyBlock>
      </>
    );
  } else if (state.step === "bad") {
    body = (
      <>
        <FileChip name={state.file} />
        <Problem
          text={`Bee Bot can’t read ${state.file}. Choose a .csv file exported from your password manager.`}
          detail="Bee Bot reads comma-separated files whose first line names the columns, with one for the website (url) and one for the password."
        >
          {chooseButton("Choose another file")}
        </Problem>
      </>
    );
  } else if (state.step === "preview") {
    const { file, logins, skipped } = state;
    body = (
      <>
        <FileChip name={file} />
        <h4 className="mt-1 text-title-s font-semibold">
          {loginCount(logins.length + skipped)} in {file}
        </h4>
        {skipped > 0 && (
          <p className="text-body-s">
            {skipped} {skipped === 1 ? "is" : "are"} already saved and will be skipped.
          </p>
        )}
        <p className="text-body-s text-ink-secondary">
          No bot can use them until you choose bots on each login.
        </p>
        <Banner>{file} holds your passwords as plain text. Delete it after importing.</Banner>
      </>
    );
    footer = (
      <>
        <button type="button" className={secondaryButton} onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className={primaryButton}
          disabled={logins.length === 0}
          onClick={() => {
            setState({ step: "job" });
            void runImport(file, logins, skipped, new Set(items.map((item) => item.id)));
          }}
        >
          Import {loginCount(logins.length)}
        </button>
      </>
    );
  } else if (job?.status === "running") {
    body = (
      <>
        <FileChip name={job.file} />
        <div className="flex flex-col gap-2">
          <p className="text-body-s">
            Importing {job.sent} of {job.total}
          </p>
          <Progress label="Importing logins" done={job.sent} total={job.total} />
        </div>
        <p className="text-body-s text-ink-secondary">
          You can close this panel. The import carries on and tells you when it’s done.
        </p>
      </>
    );
    footer = (
      <button type="button" className={secondaryButton} onClick={close}>
        Close
      </button>
    );
  } else if (job?.status === "failed") {
    body = (
      <>
        <FileChip name={job.file} />
        <Problem text={`Bee Bot couldn’t import all of ${job.file}.`} detail={job.problem}>
          <p className="text-body-s text-ink-secondary">
            {loginCount(job.added)} were imported before it stopped. Choose the file again to import
            the rest: the saved ones are skipped.
          </p>
        </Problem>
      </>
    );
    footer = (
      <button
        type="button"
        className={secondaryButton}
        onClick={() => {
          clearImportJob();
          setState({ step: "choose" });
        }}
      >
        Choose file again
      </button>
    );
  } else if (job) {
    body = (
      <>
        <h4 className="mt-1 flex items-center gap-2 text-title-s font-semibold">
          <CircleCheck {...iconProps} className="shrink-0 text-success-status" />
          {loginsImportedLine(job.added, job.skipped)}
        </h4>
        <p className="text-body-s text-ink-secondary">
          {job.skipped > 0 &&
            `${job.skipped} ${job.skipped === 1 ? "was" : "were"} already saved. `}
          No bot can use the new logins until you choose bots on each one.
        </p>
        <Banner>
          <p className="font-medium">Delete {job.file} now.</p>
          <p>It still holds your passwords as plain text.</p>
        </Banner>
      </>
    );
    footer = (
      <button
        type="button"
        className={primaryButton}
        onClick={() => {
          clearImportJob();
          onDone();
        }}
      >
        Done
      </button>
    );
  }

  return (
    <Panel title="Import logins" status={status} footer={footer} onClose={close}>
      {body}
      <input
        ref={picker}
        type="file"
        accept=".csv,text/csv"
        className="hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) {
            read(file);
          }
        }}
      />
    </Panel>
  );
}
