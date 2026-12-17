import { useSyncExternalStore } from "react";

const choices = {
  theme: ["light", "dark", "system"],
  width: ["narrow", "default", "wide", "full"],
  text: ["small", "default", "large"],
  density: ["comfortable", "compact"],
  volume: ["quiet", "normal", "loud"],
} as const;

type Choices = { [K in keyof typeof choices]: (typeof choices)[K][number] };
export type SoundKind = "waiting" | "failed" | "finished";
export type Preferences = Choices & { sounds: Record<SoundKind, boolean> };

// The theme stays out: it has its own key, and "Reset to defaults" leaves it alone.
export const defaultSettings: Omit<Preferences, "theme"> = {
  width: "default",
  text: "default",
  density: "comfortable",
  volume: "normal",
  sounds: { waiting: true, failed: true, finished: false },
};

const themeKey = "beebot.theme";
const settingsKey = "beebot.settings";
const sidebarKey = "beebot.sidebarCollapsed";

// Storage can be missing or throw (private windows, blocked site data): fall back to defaults.
function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  } catch {
    // Not remembered; the choice still applies for this session.
  }
}

const darkQuery = () =>
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;

const pick = <T>(known: readonly T[], saved: unknown, fallback: T) =>
  known.find((choice) => choice === saved) ?? fallback;

function readSettings(): Record<string, unknown> {
  try {
    return Object(JSON.parse(read(settingsKey) ?? "{}"));
  } catch {
    return {};
  }
}

// Another version may have written what's stored, so each unknown value falls back on its own.
export function readPreferences(): Preferences {
  const saved = readSettings();
  const savedSounds: Record<string, unknown> = Object(saved.sounds);
  const sound = (kind: SoundKind) => {
    const on = savedSounds[kind];
    return typeof on === "boolean" ? on : defaultSettings.sounds[kind];
  };
  return {
    theme: pick<Choices["theme"]>(choices.theme, read(themeKey), "system"),
    width: pick<Choices["width"]>(choices.width, saved.width, defaultSettings.width),
    text: pick<Choices["text"]>(choices.text, saved.text, defaultSettings.text),
    density: pick<Choices["density"]>(choices.density, saved.density, defaultSettings.density),
    volume: pick<Choices["volume"]>(choices.volume, saved.volume, defaultSettings.volume),
    sounds: { waiting: sound("waiting"), failed: sound("failed"), finished: sound("finished") },
  };
}

// `data-theme` always holds the resolved mode, so the stylesheet has one dark selector.
function applyPreferences({ theme, width, text, density }: Preferences) {
  const dark = theme === "dark" || (theme === "system" && darkQuery()?.matches === true);
  Object.assign(document.documentElement.dataset, {
    theme: dark ? "dark" : "light",
    width,
    text,
    density,
  });
}

let preferences = readPreferences();
const listeners = new Set<() => void>();

export const getPreferences = () => preferences;

export function savePreferences(change: Partial<Preferences>) {
  preferences = { ...preferences, ...change };
  const { theme, ...settings } = preferences;
  write(themeKey, theme === "system" ? null : theme);
  write(settingsKey, JSON.stringify(settings));
  applyPreferences(preferences);
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const usePreferences = () => useSyncExternalStore(subscribe, getPreferences);

export const readSidebarCollapsed = () => read(sidebarKey) === "true";

export const saveSidebarCollapsed = (collapsed: boolean) =>
  write(sidebarKey, collapsed ? "true" : null);

if (typeof document !== "undefined") {
  applyPreferences(preferences);
  darkQuery()?.addEventListener("change", () => applyPreferences(preferences));
}
