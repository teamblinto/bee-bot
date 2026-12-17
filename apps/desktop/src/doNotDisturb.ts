import { execFile } from "node:child_process";

// Electron can't read Do Not Disturb. Windows 11 reports it as 1 (priority only) or 2 (alarms only).
const script =
  "[int][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]::GetDefault().NotificationMode";

// shortcut: reads Windows only, add macOS and Linux checks when those builds ship.
export function doNotDisturb() {
  if (process.platform !== "win32") {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 5000 },
      // A Windows too old to report it lands here without a number, and sounds still play.
      (error, stdout) => resolve(!error && Number(stdout) > 0),
    );
  });
}
