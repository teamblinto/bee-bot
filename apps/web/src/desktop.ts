import type { DesktopUpdateState } from "@beebot/contracts";
import { useEffect, useState } from "react";

declare global {
  interface Window {
    // Set by the desktop app's preload. A plain browser has none; older desktop builds lack the optional ones.
    beeDesktop?: {
      pickFolder: () => Promise<string | null>;
      doNotDisturb?: () => Promise<boolean>;
      // Streams a backup the server made from its ticket URL into a file the owner picks. Null when
      // they cancel.
      saveBackup?: (
        url: string,
        fileName: string,
      ) => Promise<{ path: string; size: number } | { error: "disk_full" | "failed" } | null>;
      // Only for a path saveBackup returned.
      showInFolder?: (path: string) => void;
      updates?: {
        getState: () => Promise<DesktopUpdateState>;
        onState: (listener: (state: DesktopUpdateState) => void) => () => void;
        install: () => Promise<void>;
      };
    };
  }
}

export function useDesktopUpdate() {
  const [state, setState] = useState<DesktopUpdateState>();
  useEffect(() => {
    const updates = window.beeDesktop?.updates;
    if (!updates) {
      return;
    }
    const unsubscribe = updates.onState(setState);
    void updates.getState().then((initial) => setState((pushed) => pushed ?? initial));
    return unsubscribe;
  }, []);
  return state;
}
