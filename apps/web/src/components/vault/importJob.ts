import { maxImportedLogins } from "@beebot/contracts";
import { useSyncExternalStore } from "react";

import { postCommand } from "../../serverConnection";
import { showToast } from "../../toast";
import type { ImportedLogin } from "../../vaultImport";

// Outlives the panel and the page: an import carries on when either closes.
export type ImportJob = {
  file: string;
  total: number;
  sent: number;
  added: number;
  // Already saved when the file was read, plus any the server found saved since.
  skipped: number;
  status: "running" | "done" | "failed";
  problem?: string;
  // Item IDs from before it started, so the page can tell the new rows.
  before: ReadonlySet<string>;
  finishedAt?: number;
};

let job: ImportJob | null = null;
const listeners = new Set<() => void>();

function set(next: ImportJob | null) {
  job = next;
  for (const listener of listeners) {
    listener();
  }
}

export const clearImportJob = () => job?.status !== "running" && set(null);

export const loginsImportedLine = (added: number, skipped: number) =>
  `${added} ${added === 1 ? "login" : "logins"} imported${skipped ? ` · ${skipped} skipped` : ""}`;

export async function runImport(
  file: string,
  logins: ImportedLogin[],
  skipped: number,
  before: ReadonlySet<string>,
) {
  set({ file, total: logins.length, sent: 0, added: 0, skipped, status: "running", before });
  for (let start = 0; start < logins.length; start += maxImportedLogins) {
    const part = logins.slice(start, start + maxImportedLogins);
    const result = await postCommand({ type: "import-vault-logins", logins: part });
    const current = job;
    if (!current) {
      return;
    }
    if (!result.ok) {
      set({ ...current, status: "failed", problem: result.message, finishedAt: Date.now() });
      showToast(`Bee Bot couldn’t import all of ${file}`);
      return;
    }
    const answer: { added?: unknown; skipped?: unknown } =
      result.body && typeof result.body === "object" ? result.body : {};
    set({
      ...current,
      sent: current.sent + part.length,
      added: current.added + (typeof answer.added === "number" ? answer.added : part.length),
      skipped: current.skipped + (typeof answer.skipped === "number" ? answer.skipped : 0),
    });
  }
  const done = job;
  if (done) {
    set({ ...done, status: "done", finishedAt: Date.now() });
    showToast(loginsImportedLine(done.added, done.skipped));
  }
}

export const useImportJob = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => job,
  );
