import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { pathToFileURL } from "node:url";

import { type Command, protocolVersion } from "@beebot/contracts";
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  safeStorage,
  shell,
  Tray,
} from "electron";

import { doNotDisturb } from "./doNotDisturb.ts";
import { watchNotices } from "./notices.ts";
import { sendError, sendIdle, sendPower, sendUsage, startServer, stopServer } from "./server.ts";
import { checkForUpdates, quitAndInstall, startUpdates, updateState } from "./updates.ts";
import { loadVaultKey } from "./vault.ts";

const devServerUrl = app.isPackaged ? undefined : process.env.VITE_DEV_SERVER_URL;

// The server inherits this: boxd's sources and the box image ship beside the app, not in a repo.
if (app.isPackaged) {
  process.env.BEEBOT_BOX_ROOT = NodePath.join(process.resourcesPath, "box");
}

// Windows drops notifications from an app whose ID doesn't match its Start Menu shortcut.
if (process.platform === "win32") {
  app.setAppUserModelId("com.teamblinto.beebot");
  // A bot uses this PC only while Bee Bot's window can be seen. Without this, Chromium calls a
  // window covered by the apps the bot opens hidden, and the bot would stop itself.
  app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
}

// Takes this PC back from whatever bot is using it, like the panel's Take control. Three modifiers
// and a letter: on every keyboard, reserved by nothing in Windows, and unlikely to clash with apps.
const stopShortcut = "Ctrl+Alt+Shift+X";
const foregroundReportMs = 30 * 60_000;

let connection: Awaited<ReturnType<typeof startServer>>;
let serverStopped = false;
let quitting = false;
let installingUpdate = false;
let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let stopNotices: (() => void) | undefined;
let idleTimer: NodeJS.Timeout | undefined;
let foregroundReportedAt = -Infinity;
// Electron drops a notification's click handler once nothing holds the notification.
const shownNotifications = new Set<Notification>();

// Listening replaces Electron's own dialog for an uncaught main-process error, so this shows one.
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
  sendError(error);
  dialog.showErrorBox(
    "Bee Bot hit an error",
    "Something went wrong. Restart Bee Bot if it stops working.",
  );
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
  sendError(reason);
});

function reportForeground() {
  if (Date.now() - foregroundReportedAt < foregroundReportMs) {
    return;
  }
  foregroundReportedAt = Date.now();
  sendUsage("app_foregrounded", {});
}

function createWindow() {
  const window = new BrowserWindow({
    show: false,
    autoHideMenuBar: true,
    icon: beeIcon(256, true),
    minWidth: 360,
    minHeight: 620,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: NodePath.join(__dirname, "preload.cjs"),
    },
  });
  mainWindow = window;

  window.once("ready-to-show", () => window.show());
  window.on("show", reportForeground);
  window.on("focus", reportForeground);
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = undefined;
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (["http:", "https:"].includes(URL.parse(url)?.protocol ?? "")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const query = {
    serverUrl: connection.url,
    token: connection.token,
    ...(globalShortcut.isRegistered(stopShortcut) && { stopShortcut }),
  };
  const webIndex = NodePath.join(
    __dirname,
    app.isPackaged ? "../web/index.html" : "../../web/dist/index.html",
  );
  const isApp = (url: URL | null) =>
    devServerUrl
      ? url?.origin === new URL(devServerUrl).origin
      : url?.protocol === "file:" && url.pathname === pathToFileURL(webIndex).pathname;
  window.webContents.on("will-navigate", (event) => {
    if (!isApp(URL.parse(event.url))) {
      event.preventDefault();
    }
  });

  if (devServerUrl) {
    void window.loadURL(`${devServerUrl}?${new URLSearchParams(query)}`);
  } else {
    void window.loadFile(webIndex, { query });
  }
}

function openWindow() {
  if (!connection) {
    return;
  }
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

// The Figma pixel bee (12x12): A is the amber body, K the ink eyes and stripes.
const beeGlyph = [
  "...A....A...",
  "....A..A....",
  "..AAAAAAAA..",
  ".AAAAAAAAAA.",
  ".AAKAAAAKAA.",
  ".AAKAAAAKAA.",
  "AAAAAAAAAAAA",
  ".KKKKKKKKKK.",
  ".AAAAAAAAAA.",
  ".KKKKKKKKKK.",
  "..AAAAAAAA..",
  "..A..AA..A..",
];

// Drawn here so the window and tray need no image asset. Pixels are BGRA, as createFromBitmap expects.
// With `tile`, it's the app icon: the bee on an ink rounded square, as in build/icon.png.
function beeIcon(size: number, tile: boolean, scaleFactor = 1) {
  const pixels = Buffer.alloc(size * size * 4);
  const ink = [0x1a, 0x1a, 0x1a, 0xff];
  const amber = [0x00, 0xb8, 0xea, 0xff];
  const inset = tile ? size * (22.75 / 128) : size / 8;
  const cell = (size - inset * 2) / 12;
  const radius = size * (28 / 128);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const glyph =
        beeGlyph[Math.floor((y + 0.5 - inset) / cell)]?.[Math.floor((x + 0.5 - inset) / cell)];
      const cx = Math.min(Math.max(x + 0.5, radius), size - radius);
      const cy = Math.min(Math.max(y + 0.5, radius), size - radius);
      const inTile = tile && Math.hypot(x + 0.5 - cx, y + 0.5 - cy) <= radius;
      if (glyph === "A") {
        pixels.set(amber, (y * size + x) * 4);
      } else if (glyph === "K" || inTile) {
        pixels.set(ink, (y * size + x) * 4);
      }
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor });
}

function trayMenu() {
  const { status } = updateState();
  return Menu.buildFromTemplate([
    { label: "Open Bee Bot", click: openWindow },
    ...(status === "ready" ? [{ label: "Restart to update", click: installUpdate }] : []),
    ...(status === "idle"
      ? [{ label: "Check for updates…", click: () => checkForUpdates(true) }]
      : []),
    { label: "Quit", click: () => app.quit() },
  ]);
}

function createTray() {
  tray = new Tray(beeIcon(32, false, 2));
  tray.setToolTip("Bee Bot");
  tray.setContextMenu(trayMenu());
  tray.on("click", openWindow);
}

function installUpdate() {
  if (updateState().status === "ready") {
    installingUpdate = true;
    app.quit();
  }
}

// Listening keeps Electron from quitting with the last window: the tray decides when to quit.
app.on("window-all-closed", () => {});

app.on("activate", openWindow);

function takeHostBack() {
  const url = new URL("/commands", connection.url);
  url.searchParams.set("protocolVersion", String(protocolVersion));
  void fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "host-hold", held: true } satisfies Command),
  }).catch(() => {});
}

app.on("will-quit", () => globalShortcut.unregisterAll());

app.on("before-quit", (event) => {
  quitting = true;
  if (serverStopped) {
    return;
  }
  event.preventDefault();
  const update = updateState();
  // autoInstallOnAppQuit installs a downloaded update on any quit. The server flushes this as it stops.
  if (update.status === "ready") {
    sendUsage("update_installed", { from_version: app.getVersion(), to_version: update.version });
  }
  stopNotices?.();
  clearInterval(idleTimer);
  // The installer force-kills every running Bee Bot.exe, the server included, so it starts only
  // once the server has closed its database.
  void stopServer().finally(() => {
    serverStopped = true;
    if (installingUpdate) {
      quitAndInstall();
    }
    app.quit();
  });
});

async function start() {
  // The server runs in the owner's session, so it can drive this desktop for `host` bots.
  const hostControl = true;
  const cuaDriver = NodePath.join(
    app.isPackaged ? process.resourcesPath : NodePath.join(__dirname, "../vendor"),
    "cua-driver",
    "cua-driver.exe",
  );
  const hasCuaDriver = process.platform === "win32" && NodeFS.existsSync(cuaDriver);
  const vault = await loadVaultKey(
    safeStorage,
    NodePath.join(app.getPath("userData"), "vault-key"),
  );
  // Both are inlined at build time. A dev build or a build without a key never sends anything.
  const telemetryKey = process.env.BEEBOT_POSTHOG_KEY;
  const telemetryHost = process.env.BEEBOT_POSTHOG_HOST;
  const telemetry =
    app.isPackaged && telemetryKey && telemetryHost && process.env.BEEBOT_TELEMETRY !== "0"
      ? { key: telemetryKey, host: telemetryHost, appVersion: app.getVersion() }
      : undefined;
  const startedAt = Date.now();
  try {
    connection = await startServer({
      entry: NodePath.join(
        __dirname,
        app.isPackaged ? "../server/index.cjs" : "../../server/dist/index.cjs",
      ),
      dataDir: NodePath.join(app.getPath("userData"), "server"),
      allowedOrigins: [devServerUrl ? new URL(devServerUrl).origin : "file://"],
      fakeEngine: Boolean(devServerUrl),
      vault,
      hostControl,
      ...(hasCuaDriver && { cuaDriver }),
      ...(telemetry && { telemetry }),
    });
  } catch {
    app.quit();
    return;
  }
  sendUsage("app_launched", { server_ready_ms: Date.now() - startedAt });
  powerMonitor.on("suspend", () => sendPower("suspend"));
  powerMonitor.on("resume", () => sendPower("resume"));
  if (process.platform === "win32") {
    globalShortcut.register(stopShortcut, takeHostBack);
  }
  if (process.platform === "win32" && hostControl) {
    idleTimer = setInterval(() => sendIdle(powerMonitor.getSystemIdleTime()), 1000);
  }
  createTray();
  createWindow();
  startUpdates((state) => {
    tray?.setContextMenu(trayMenu());
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send("update-state-changed", state);
    }
  });
  stopNotices = watchNotices(connection.url, connection.token, ({ title, body }) => {
    if (!Notification.isSupported() || BrowserWindow.getFocusedWindow()) {
      return;
    }
    // Silent: the web app plays the sounds the owner chose in Settings.
    const notification = new Notification({ title, body, silent: true });
    notification.on("click", openWindow);
    notification.on("close", () => shownNotifications.delete(notification));
    notification.show();
    shownNotifications.add(notification);
  });
}

// For adding a skill from a folder: the server reads the path the owner picked here.
ipcMain.handle("pick-folder", async (event) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  const options = { properties: ["openDirectory" as const] };
  const picked = await (window
    ? dialog.showOpenDialog(window, options)
    : dialog.showOpenDialog(options));
  return picked.canceled ? null : (picked.filePaths[0] ?? null);
});

const savedBackups = new Set<string>();

// The page hands over the server's one-use ticket URL, so the file never passes through it.
ipcMain.handle("save-backup", async (event, url: unknown, fileName: unknown) => {
  const source = typeof url === "string" ? URL.parse(url, connection.url) : null;
  if (
    source?.origin !== new URL(connection.url).origin ||
    !source.pathname.startsWith("/transfer/backup/") ||
    typeof fileName !== "string"
  ) {
    return { error: "failed" };
  }
  const window = BrowserWindow.fromWebContents(event.sender);
  const options = {
    defaultPath: NodePath.join(app.getPath("documents"), NodePath.basename(fileName)),
    filters: [{ name: "Bee Bot backup", extensions: ["beebot"] }],
  };
  const picked = await (window
    ? dialog.showSaveDialog(window, options)
    : dialog.showSaveDialog(options));
  if (picked.canceled || !picked.filePath) {
    return null;
  }
  const path = picked.filePath;
  try {
    const response = await fetch(source);
    if (!response.ok || !response.body) {
      return { error: "failed" };
    }
    // Electron's fetch is typed with the DOM's stream, which is Node's at run time.
    const body = response.body as unknown as NodeWebReadableStream<Uint8Array>;
    await pipeline(Readable.fromWeb(body), NodeFS.createWriteStream(path));
    savedBackups.add(path);
    return { path, size: (await NodeFS.promises.stat(path)).size };
  } catch (error) {
    await NodeFS.promises.rm(path, { force: true }).catch(() => {});
    return { error: (error as NodeJS.ErrnoException).code === "ENOSPC" ? "disk_full" : "failed" };
  }
});

ipcMain.handle("show-in-folder", (_event, path: unknown) => {
  if (typeof path === "string" && savedBackups.has(path)) {
    shell.showItemInFolder(path);
  }
});

ipcMain.handle("do-not-disturb", () => doNotDisturb());
ipcMain.handle("update-state", () => updateState());
ipcMain.handle("update-install", () => installUpdate());

// One server per database: a second one would write events this one never broadcasts.
if (app.requestSingleInstanceLock()) {
  app.on("second-instance", openWindow);
  void app.whenReady().then(start);
} else {
  app.quit();
}
