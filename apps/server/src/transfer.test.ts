import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { TransferJob } from "@beebot/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createConnectorHub } from "./connectorHub.ts";
import { prepareTools } from "./connectors.ts";
import { fakeHome, skillMd, writeFile } from "./fixtures/fakeHome.ts";
import type { ImportDeps } from "./importBots.ts";
import { openEventStore } from "./store.ts";
import { createTransfer } from "./transfer.ts";
import { createMemoryVault } from "./vault.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function setUp({ serverMode = false } = {}) {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-transfer-"));
  cleanups.push(() => NodeFS.rmSync(dataDir, { recursive: true, force: true }));
  const store = openEventStore(dataDir);
  cleanups.push(() => store.close());
  const home = fakeHome(cleanups);
  const vault = createMemoryVault();
  const importDeps: ImportDeps = {
    store,
    vault,
    createBot: ({ engineAccountId: _engine, model: _model, ...input }) => ({
      status: 200,
      body: store.createBot({ ...input, engineAccountId: "fake" }),
    }),
    removeBotFiles: () => Promise.resolve(),
  };
  const jobs: TransferJob[] = [];
  const refreshConnector = vi.fn((id: string) => {
    const slug = store.connectors.getConnector(id)?.slug ?? "x";
    const listed = [{ name: "search", inputSchema: { type: "object" } }];
    store.connectors.saveTools(id, prepareTools(slug, listed));
    return Promise.resolve();
  });
  const stopConnector = vi.fn();
  let codexServers: unknown = [];
  const transfer = createTransfer({
    onJob: (job) => job && jobs.push(job),
    importDeps,
    serverMode,
    refreshConnector,
    stopConnector,
    backup: { dataDir, appVersion: "1.0.0" },
    context: {
      home,
      env: {},
      platform: "linux",
      timezone: "UTC",
      codexMcp: () => Promise.resolve(codexServers),
    },
  });
  cleanups.push(() => transfer.close());
  const finished = async () => {
    await vi.waitFor(() => expect(jobs.at(-1)?.status).not.toBe("running"));
    return jobs.at(-1);
  };
  const setCodex = (servers: unknown) => {
    codexServers = servers;
  };
  return { store, vault, home, transfer, finished, refreshConnector, stopConnector, setCodex };
}

describe("skills and tools", () => {
  it("lists names, brings in what is new by looking again, and lands tools switched off", async () => {
    const { store, vault, home, transfer, finished, setCodex } = setUp();
    writeFile(NodePath.join(home, ".claude", "skills", "review", "SKILL.md"), skillMd("review"));
    writeFile(
      NodePath.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { github: { command: "npx", args: ["gh"], env: { T: "v" } } } }),
    );
    setCodex([
      { name: "docs", transport: { type: "streamable_http", url: "https://docs.example.com" } },
    ]);

    const before = await transfer.view();
    expect(before).toMatchObject({
      local: true,
      skills: [{ name: "review", app: "claude", present: false }],
      tools: [
        { name: "github", app: "claude", present: false },
        { name: "docs", app: "codex", present: false },
      ],
    });
    expect(JSON.stringify(before)).not.toContain("npx");
    expect(before.botApps.map(({ id, found }) => `${id}:${found}`)).toEqual([
      "openmausbot:false",
      "hermes:false",
      "grokbot:false",
    ]);

    // Found after the page looked: bring-in looks again.
    writeFile(NodePath.join(home, ".claude", "skills", "later", "SKILL.md"), skillMd("later"));
    expect(await transfer.run({ type: "bring-in", skills: true, tools: true })).toMatchObject({
      status: 200,
    });
    expect((await finished())?.result).toEqual({
      kind: "bring-in",
      skills: 2,
      tools: 2,
      leftOut: [],
    });

    const state = store.state();
    expect(state.skills.map(({ name, source, botIds }) => [name, source, botIds])).toEqual([
      ["later", "claude", []],
      ["review", "claude", []],
    ]);
    const github = state.connectors.find(({ name }) => name === "github");
    expect(github).toMatchObject({
      enabled: false,
      importedFrom: "claude",
      grants: [],
      ownerBotId: null,
    });
    expect(await vault.get(`connector:${github?.id}:secret`)).toBe(
      JSON.stringify({ env: { T: "v" } }),
    );
    const after = await transfer.view();
    expect([...after.skills, ...after.tools].every(({ present }) => present)).toBe(true);
  });

  it("looks for nothing in server mode", async () => {
    const { home, transfer } = setUp({ serverMode: true });
    writeFile(NodePath.join(home, ".claude", "skills", "review", "SKILL.md"), skillMd("review"));
    expect(await transfer.view()).toMatchObject({ local: false, skills: [], tools: [] });
    expect(await transfer.run({ type: "bring-in", skills: true, tools: true })).toMatchObject({
      status: 404,
    });
  });
});

describe("switched-off connectors", () => {
  it("are never started, listed to a bot or granted, until switched on", async () => {
    const { store, transfer, refreshConnector, stopConnector } = setUp();
    const ada = store.createBot({ name: "Ada", personality: "", engineAccountId: "fake" });
    const added = store.connectors.addConnector({
      name: "github",
      transport: "stdio",
      url: null,
      command: "npx",
      args: [],
      auth: "none",
      ownerBotId: null,
      headerKeys: [],
      envKeys: [],
      status: "unreachable",
      lastError: null,
      enabled: false,
    });
    if (typeof added === "string") {
      throw new Error(added);
    }
    const hub = createConnectorHub({
      connectors: store.connectors,
      policy: store.policy,
      vault: createMemoryVault(),
    });
    cleanups.push(() => hub.close());

    await hub.refresh(added.id);
    expect(store.connectors.getConnector(added.id)).toMatchObject({
      status: "unreachable",
      lastError: null,
    });
    expect(store.connectors.setBotConnector(ada.id, added.id, true, "*", [])).toBe("connector_off");
    expect(await hub.toolsFor(ada.id)).toEqual([]);

    const on = await transfer.run({
      type: "set-connector-enabled",
      connectorId: added.id,
      enabled: true,
      botIds: [ada.id],
    });
    expect(on.status).toBe(200);
    expect(refreshConnector).toHaveBeenCalledWith(added.id);
    const enabled = store.connectors.getConnector(added.id);
    expect(enabled).toMatchObject({
      enabled: true,
      grants: [{ botId: ada.id, tools: "*", allowWrites: [] }],
    });
    expect(enabled?.reviewedHash).toBe(enabled?.toolsHash);
    expect(store.connectors.connectorGrants(ada.id)).toHaveLength(1);

    await transfer.run({
      type: "set-connector-enabled",
      connectorId: added.id,
      enabled: false,
      botIds: [],
    });
    expect(store.connectors.getConnector(added.id)).toMatchObject({ enabled: false, grants: [] });
    expect(store.connectors.connectorGrants(ada.id)).toEqual([]);
    expect(stopConnector).toHaveBeenCalledWith(added.id);
  });
});

describe("moving a bot", () => {
  it("previews, moves, and refuses a second move of the same bot", async () => {
    const { store, home, transfer, finished } = setUp();
    store.createBot({ name: "Wren", personality: "", engineAccountId: "fake" });
    writeFile(
      NodePath.join(home, "Downloads", "grok-bot-export.json"),
      JSON.stringify({
        format: "grok-bot-export",
        version: 1,
        bots: [
          {
            name: "Wren",
            instructions: "Mail.",
            memories: ["Tea"],
            routines: [{ name: "On mail" }],
          },
        ],
      }),
    );
    expect((await transfer.view()).botApps[2]).toMatchObject({
      id: "grokbot",
      found: true,
      bots: [{ id: "wren", name: "Wren" }],
    });
    expect(await transfer.run({ type: "inspect-app-bot", app: "grokbot", botId: "wren" })).toEqual({
      status: 200,
      body: {
        name: "Wren",
        arrivesAs: "Wren 2",
        counts: { skills: 0, routines: 0, memories: 1, apps: 0, chats: 0 },
      },
    });

    const include = { skills: true, routines: false, memories: true, apps: true, chats: true };
    await transfer.run({ type: "move-app-bot", app: "grokbot", botId: "wren", include });
    const job = await finished();
    expect(job).toMatchObject({ kind: "move", status: "done" });
    expect(job?.result).toEqual({
      kind: "move",
      app: "grokbot",
      botId: expect.any(String),
      name: "Wren 2",
      counts: { skills: 0, routines: 0, memories: 1, apps: 0, chats: 0 },
      // Routines weren't asked for, so the one that couldn't come isn't reported.
      leftOut: [],
    });
    expect(await transfer.run({ type: "inspect-app-bot", app: "grokbot", botId: "wren" })).toEqual({
      status: 409,
      body: { code: "transfer_already_moved", name: "Wren 2" },
    });
    expect(
      await transfer.run({ type: "inspect-app-bot", app: "hermes", botId: "default" }),
    ).toEqual({
      status: 404,
      body: { code: "transfer_not_found" },
    });
  });
});
