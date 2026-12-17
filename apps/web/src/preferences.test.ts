// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  defaultSettings,
  getPreferences,
  readPreferences,
  readSidebarCollapsed,
  savePreferences,
  saveSidebarCollapsed,
} from "./preferences";

afterEach(() => {
  vi.restoreAllMocks();
  savePreferences({ theme: "system", ...defaultSettings });
  localStorage.clear();
});

it("remembers the theme and applies the resolved mode to the page", () => {
  expect(readPreferences().theme).toBe("system");
  savePreferences({ theme: "dark" });
  expect(readPreferences().theme).toBe("dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  savePreferences({ theme: "light" });
  expect(document.documentElement.dataset.theme).toBe("light");
  savePreferences({ theme: "system" });
  expect(readPreferences().theme).toBe("system");
});

it("remembers the other settings, and a reset leaves the theme alone", () => {
  savePreferences({ theme: "dark", width: "wide", text: "large", density: "compact" });
  savePreferences({ sounds: { waiting: false, failed: true, finished: true }, volume: "loud" });
  expect(readPreferences()).toEqual(getPreferences());
  expect(document.documentElement.dataset).toMatchObject({
    width: "wide",
    text: "large",
    density: "compact",
  });
  savePreferences(defaultSettings);
  expect(readPreferences()).toEqual({ theme: "dark", ...defaultSettings });
});

it("falls back one value at a time when stored settings are unknown", () => {
  localStorage.setItem(
    "beebot.settings",
    JSON.stringify({ width: "huge", text: "small", sounds: { waiting: "yes", finished: true } }),
  );
  expect(readPreferences()).toMatchObject({
    width: "default",
    text: "small",
    sounds: { waiting: true, failed: true, finished: true },
  });
  for (const broken of ["{", "null", "[]", '{"sounds":null}']) {
    localStorage.setItem("beebot.settings", broken);
    expect(readPreferences()).toEqual({ theme: "system", ...defaultSettings });
  }
});

it("keeps working when storage throws", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  savePreferences({ theme: "dark" });
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(getPreferences().theme).toBe("dark");
  expect(readPreferences().theme).toBe("system");
  saveSidebarCollapsed(true);
  expect(readSidebarCollapsed()).toBe(false);
});
