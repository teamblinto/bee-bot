import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { skillMd } from "./fixtures/fakeHome.ts";
import { type BotBundle, type ImportDeps, importBots, maxHistory } from "./importBots.ts";
import { openEventStore } from "./store.ts";
import { createMemoryVault } from "./vault.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

function setUp() {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-import-"));
  const store = openEventStore(dataDir);
  cleanups.push(() => NodeFS.rmSync(dataDir, { recursive: true, force: true }));
  cleanups.push(() => store.close());
  const vault = createMemoryVault();
  const deps: ImportDeps = {
    store,
    vault,
    createBot: ({ engineAccountId: _engine, model: _model, ...input }) => ({
      status: 200,
      body: store.createBot({ ...input, engineAccountId: "fake" }),
    }),
    removeBotFiles: () => Promise.resolve(),
  };
  return { store, vault, deps };
}

const all = { skills: true, routines: true, memories: true, apps: true, chats: true };
const options = (replace = new Map<number, string>()) => ({
  replace,
  parts: all,
  progress: () => {},
});

const scout = (overrides: Partial<BotBundle> = {}): BotBundle => ({
  sourceKey: "openmausbot:b1",
  name: "Scout",
  personality: "Careful.",
  skills: [
    { name: "research", files: [{ path: "SKILL.md", bytes: Buffer.from(skillMd("research")) }] },
  ],
  routines: [
    { name: "Morning", prompt: "news", cron: "0 8 * * *", timezone: "UTC" },
    { name: "Too often", prompt: "x", cron: "* * * * *", timezone: "UTC" },
  ],
  memories: [
    { text: "Likes tea", type: "user" },
    { text: "x".repeat(2001), type: "project" },
  ],
  apps: [
    { name: "github", command: "npx", args: ["gh"], env: { TOKEN: "abc" } },
    { name: "plain", url: "http://insecure.example.com" },
  ],
  chats: [
    {
      messages: [
        { author: "human", body: "hi", createdAt: "2026-01-01T00:00:00.000Z" },
        { author: "bot", body: "hello", createdAt: "2026-01-01T00:00:01.000Z" },
      ],
    },
  ],
  ...overrides,
});

describe("importBots", () => {
  it("makes a supervised bot with routines off, apps off and history that wakes nobody", async () => {
    const { store, vault, deps } = setUp();
    store.createBot({ name: "Scout", personality: "", engineAccountId: "fake" });

    const result = await importBots(deps, [scout()], options());

    expect(result.bots).toEqual([
      { botId: expect.any(String), name: "Scout", as: "Scout 2", replaced: false },
    ]);
    const botId = result.bots[0]?.botId ?? "";
    expect(store.getBot(botId)).toMatchObject({ access: "supervised", control: "none" });
    expect(result.counts).toEqual({ skills: 1, routines: 1, memories: 1, apps: 1, chats: 1 });
    expect(result.leftOut).toEqual([
      { kind: "routine", name: "Too often", reason: "unsupported" },
      { kind: "memory", name: expect.any(String), reason: "too_large" },
      { kind: "app", name: "plain", reason: "invalid" },
    ]);
    const state = store.state();
    expect(state.routines.find((routine) => routine.botId === botId)?.enabled).toBe(false);
    expect(state.skills.find(({ name }) => name === "research")).toMatchObject({
      source: "import",
      botIds: [],
      reviewedSha256: null,
    });
    const app = state.connectors.find(({ name }) => name === "github");
    expect(app).toMatchObject({ enabled: false, ownerBotId: botId, envKeys: ["TOKEN"] });
    expect(await vault.get(`connector:${app?.id}:secret`)).toBe(
      JSON.stringify({ env: { TOKEN: "abc" } }),
    );

    const roomId = store.getBot(botId)?.roomId;
    const messages = state.messages.filter((message) => message.roomId === roomId);
    expect(messages.map(({ author, body, createdAt }) => [author, body, createdAt])).toEqual([
      ["human", "hi", "2026-01-01T00:00:00.000Z"],
      ["bot", "hello", "2026-01-01T00:00:01.000Z"],
    ]);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM wakes").get()).toEqual({ n: 0 });
    const scope = store.db
      .prepare(
        "SELECT acked_event_seq AS acked, delivered_event_seq AS delivered FROM scopes WHERE room_id = ?",
      )
      .get(roomId ?? "");
    const last = store.db
      .prepare("SELECT MAX(event_seq) AS seq FROM messages WHERE room_id = ?")
      .get(roomId ?? "");
    expect(scope).toEqual({ acked: last?.seq, delivered: last?.seq });
  });

  it("moves a bot once", async () => {
    const { deps } = setUp();
    await importBots(deps, [scout()], options());
    const again = await importBots(deps, [scout()], options());
    expect(again.bots).toEqual([]);
    expect(again.leftOut).toEqual([{ kind: "bot", name: "Scout", reason: "exists" }]);
  });

  it("keeps the newest 2,000 messages and says how many were left out", async () => {
    const { store, deps } = setUp();
    const messages = Array.from({ length: maxHistory + 5 }, (_, index) => ({
      author: "human" as const,
      body: `m${index}`,
      createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
    }));
    const result = await importBots(deps, [scout({ chats: [{ messages }] })], options());
    const roomId = store.getBot(result.bots[0]?.botId ?? "")?.roomId;
    const kept = store.state().messages.filter((message) => message.roomId === roomId);
    expect(kept).toHaveLength(maxHistory);
    expect(kept[0]?.body).toBe("m5");
    expect(result.leftOut).toContainEqual({
      kind: "chat",
      name: "5 older messages",
      reason: "too_large",
    });
  });

  it("leaves nothing behind when a bot fails half way, and goes on with the next", async () => {
    const { store, deps } = setUp();
    vi.spyOn(store, "addMemory").mockImplementationOnce(() => {
      throw new Error("disk");
    });
    const result = await importBots(
      deps,
      [scout(), scout({ sourceKey: "openmausbot:b2", name: "Wren", skills: [], memories: [] })],
      options(),
    );
    expect(result.bots.map(({ name }) => name)).toEqual(["Wren"]);
    expect(result.leftOut).toContainEqual({ kind: "bot", name: "Scout", reason: "failed" });
    const state = store.state();
    expect(state.bots.map(({ name }) => name)).toEqual(["Wren"]);
    expect(state.skills).toEqual([]);
    expect(state.connectors.map(({ name }) => name)).toEqual(["github"]);
    expect(state.connectors[0]?.ownerBotId).toBe(result.bots[0]?.botId);
  });

  it("replaces a bot only once the new one is whole", async () => {
    const { store, deps } = setUp();
    const ada = store.createBot({ name: "Ada", personality: "", engineAccountId: "fake" });
    const result = await importBots(
      deps,
      [scout({ sourceKey: null, name: "Ada" })],
      options(new Map([[0, ada.id]])),
    );
    expect(result.bots).toEqual([
      { botId: expect.any(String), name: "Ada", as: "Ada", replaced: true },
    ]);
    expect(store.getBot(ada.id)).toBeUndefined();
  });
});
