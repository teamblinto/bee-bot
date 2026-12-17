import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { scanAiApps } from "./aiApps.ts";
import { fakeHome as makeHome, skillMd, writeFile } from "./fixtures/fakeHome.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});
const fakeHome = () => makeHome(cleanups);

describe("scanAiApps", () => {
  it("finds skills and servers by name, skipping what a skill may not carry", async () => {
    const home = fakeHome();
    const claude = NodePath.join(home, ".claude", "skills");
    writeFile(NodePath.join(claude, "review", "SKILL.md"), skillMd("review"));
    writeFile(NodePath.join(claude, "review", "notes.md"), "notes");
    writeFile(NodePath.join(claude, "review", ".git", "config"), "hidden");
    writeFile(NodePath.join(claude, "review", "api-key.txt"), "sk-live-123");
    writeFile(NodePath.join(claude, "broken", "SKILL.md"), "no front matter");
    writeFile(NodePath.join(home, ".codex", "skills", "review", "SKILL.md"), skillMd("review"));
    writeFile(NodePath.join(home, ".codex", "skills", "deploy", "SKILL.md"), skillMd("deploy"));
    writeFile(NodePath.join(home, ".codex", "skills", ".system", "x", "SKILL.md"), skillMd("x"));
    writeFile(
      NodePath.join(home, ".claude.json"),
      JSON.stringify({
        projects: { "/somewhere": { history: ["long"] } },
        mcpServers: {
          github: { command: "npx", args: ["gh"], env: { TOKEN: "one" } },
          docs: { type: "http", url: "https://docs.example.com/mcp" },
          bad: { url: "http://plain.example.com" },
        },
      }),
    );
    const codexMcp = () =>
      Promise.resolve([
        // The same command for another account is another server.
        {
          name: "github",
          transport: { type: "stdio", command: "npx", args: ["gh"], env: { TOKEN: "two" } },
        },
        // The very same server is listed once.
        {
          name: "docs2",
          transport: { type: "streamable_http", url: "https://docs.example.com/mcp" },
        },
        { name: "odd", transport: { type: "websocket" } },
      ]);

    const scan = await scanAiApps({ home, env: {}, codexMcp });

    expect(scan.skills.map(({ name, app }) => `${app}:${name}`)).toEqual([
      "claude:review",
      "codex:deploy",
    ]);
    const review = scan.skills[0]?.prepared.files.map(({ path }) => path).sort();
    expect(review).toEqual(["SKILL.md", "notes.md"]);
    expect(scan.tools.map(({ name, app }) => `${app}:${name}`)).toEqual([
      "claude:github",
      "claude:docs",
      "codex:github",
    ]);
    expect(scan.leftOut).toEqual(
      expect.arrayContaining([
        { kind: "skill", name: "broken", reason: "invalid" },
        { kind: "tool", name: "bad", reason: "invalid" },
      ]),
    );
  });

  it("finds nothing in an empty home or without codex", async () => {
    const scan = await scanAiApps({
      home: fakeHome(),
      env: {},
      codexMcp: () => Promise.reject(new Error("ENOENT")),
    });
    expect(scan).toEqual({ skills: [], tools: [], leftOut: [] });
  });
});
