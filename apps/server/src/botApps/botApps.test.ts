import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { fakeHome as makeHome, skillMd, writeFile } from "../fixtures/fakeHome.ts";
import type { AppContext } from "./common.ts";
import { parseYamlSubset } from "./common.ts";
import { grokBot } from "./grokbot.ts";
import { hermes } from "./hermes.ts";
import { openMausBot } from "./openmausbot.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

const contextFor = (home: string): AppContext => ({
  home,
  env: {},
  platform: "linux",
  timezone: "Europe/Berlin",
});

function database(path: string, sql: string) {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}

describe("OpenMausBot", () => {
  it("reads a bot's soul, skills, routines, memories, apps and chats", async () => {
    const home = makeHome(cleanups);
    const data = NodePath.join(home, ".openmausbot");
    writeFile(
      NodePath.join(data, "bots.json"),
      JSON.stringify([
        {
          id: "b1",
          name: "Scout",
          soul: "Be careful.",
          threadId: "t1",
          createdAt: 1000,
          modelSelection: { instanceId: "x", model: "gpt-9" },
          tasks: [{ threadId: "t1", createdAt: 1000, updatedAt: 2000 }],
        },
        { id: "b2", name: "Elsewhere", home: { place: "other" } },
      ]),
    );
    writeFile(
      NodePath.join(data, "routines.json"),
      JSON.stringify({
        version: 1,
        routines: [
          {
            name: "Cron",
            prompt: "p",
            botId: "b1",
            schedule: { type: "cron", expression: "0 9 * * 1", timeZone: "UTC" },
          },
          {
            name: "Daily",
            prompt: "p",
            botId: "b1",
            schedule: { type: "daily", time: "07:30", weekdays: [1, 2] },
          },
          {
            name: "Hourly",
            prompt: "p",
            botId: "b1",
            schedule: { type: "interval", everyMinutes: 120 },
          },
          { name: "Once", prompt: "p", botId: "b1", schedule: { type: "once", at: 5 } },
          {
            name: "Theirs",
            prompt: "p",
            botId: "b9",
            schedule: { type: "cron", expression: "0 9 * * *", timeZone: "UTC" },
          },
        ],
      }),
    );
    writeFile(
      NodePath.join(data, "config.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["gh"], env: { TOKEN: "abc", SAVED: "vault:1" } },
          theirs: { type: "http", url: "https://x.example.com", bot: "b9" },
        },
      }),
    );
    const workspace = NodePath.join(data, "workspaces", "b1");
    writeFile(NodePath.join(workspace, "MEMORY.md"), "# Notes\n- likes tea\n- works late\n");
    writeFile(NodePath.join(workspace, "memory", "billing.md"), "Invoices go out monthly.\n");
    writeFile(NodePath.join(workspace, "skills", "research", "SKILL.md"), skillMd("research"));
    database(
      NodePath.join(data, "registry.db"),
      `CREATE TABLE threads (thread_id TEXT, owner_kind TEXT, owner_id TEXT, seq INTEGER, record TEXT);
       INSERT INTO threads VALUES ('t2', 'bot', 'b1', 1, '{}');`,
    );
    database(
      NodePath.join(data, "messages.db"),
      `CREATE TABLE messages (thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT);
       INSERT INTO messages VALUES ('t1', 'm1', 1000, 'user', 'text', 'hi', '{}');
       INSERT INTO messages VALUES ('t1', 'm2', 2000, 'bot', 'text', 'hello', '{}');
       INSERT INTO messages VALUES ('t1', 'm3', 2500, 'bot', 'activity', 'ran a tool', '{}');
       INSERT INTO messages VALUES ('t2', 'm4', 3000, 'user', 'text', 'again', '{}');
       INSERT INTO messages VALUES ('t2', 'm5', 3500, 'user', 'text', 'from a bot', '{"peerAsk":{}}');
       INSERT INTO messages VALUES ('t9', 'm6', 9000, 'user', 'text', 'other bot', '{}');`,
    );
    const context = contextFor(home);

    expect(await openMausBot.find(context)).toEqual({
      found: true,
      bots: [{ id: "b1", name: "Scout", lastUsedAt: new Date(3500).toISOString() }],
    });
    const read = await openMausBot.read(context, "b1");
    const bundle = read?.bundle;
    expect(bundle).toMatchObject({
      sourceKey: "openmausbot:b1",
      name: "Scout",
      personality: "Be careful.",
      model: "gpt-9",
    });
    expect(bundle?.skills.map(({ name }) => name)).toEqual(["research"]);
    expect(bundle?.routines).toEqual([
      { name: "Cron", prompt: "p", cron: "0 9 * * 1", timezone: "UTC" },
      { name: "Daily", prompt: "p", cron: "30 7 * * 1,2", timezone: "Europe/Berlin" },
      { name: "Hourly", prompt: "p", cron: "0 */2 * * *", timezone: "Europe/Berlin" },
    ]);
    expect(bundle?.memories.map(({ text }) => text)).toEqual([
      "likes tea",
      "works late",
      "Invoices go out monthly.",
    ]);
    expect(bundle?.apps).toEqual([
      { name: "github", command: "npx", args: ["gh"], env: { TOKEN: "abc" } },
    ]);
    expect(
      bundle?.chats.map(({ messages }) => messages.map(({ author, body }) => `${author}:${body}`)),
    ).toEqual([["human:hi", "bot:hello"], ["human:again"]]);
    expect(read?.leftOut).toEqual([{ kind: "routine", name: "Once", reason: "unsupported" }]);
  });

  it("is not found without its data folder", async () => {
    expect(await openMausBot.find(contextFor(makeHome(cleanups)))).toEqual({
      found: false,
      bots: [],
    });
  });
});

describe("Hermes", () => {
  it("reads the home agent and each profile", async () => {
    const home = makeHome(cleanups);
    const root = NodePath.join(home, ".hermes");
    writeFile(NodePath.join(root, "SOUL.md"), "You are terse.");
    writeFile(
      NodePath.join(root, "config.yaml"),
      [
        "model:",
        "  default: some-model # chosen",
        "  provider: x",
        "timezone: 'Asia/Tokyo'",
        "mcp_servers:",
        "  github:",
        "    command: npx",
        "    args:",
        "    - -y",
        "    - gh",
        "    env:",
        '      TOKEN: "abc"',
        "  docs:",
        "    url: https://docs.example.com/mcp",
        "    headers: {}",
      ].join("\n"),
    );
    writeFile(NodePath.join(root, "skills", "research", "web", "SKILL.md"), skillMd("web"));
    writeFile(NodePath.join(root, "skills", "shipped", "SKILL.md"), skillMd("shipped"));
    writeFile(NodePath.join(root, "skills", ".bundled_manifest"), "shipped:abc123\n");
    writeFile(NodePath.join(root, "memories", "MEMORY.md"), "first note\n§\nsecond note\n");
    writeFile(NodePath.join(root, "memories", "USER.md"), "Likes short answers");
    writeFile(
      NodePath.join(root, "cron", "jobs.json"),
      JSON.stringify({
        jobs: [
          {
            id: "1",
            name: "Morning",
            prompt: "news",
            schedule: { kind: "cron", expr: "0 8 * * *" },
          },
          { id: "2", name: "Often", prompt: "check", schedule: { kind: "interval", minutes: 30 } },
          { id: "3", name: "Once", prompt: "x", schedule: { kind: "once", run_at: "2026-01-01" } },
        ],
      }),
    );
    database(
      NodePath.join(root, "state.db"),
      `CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
       INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s1', 'user', 'hi', 100.5);
       INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s1', 'assistant', '', 101);
       INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s1', 'tool', 'out', 102);
       INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s1', 'assistant', 'hello', 103);`,
    );
    writeFile(NodePath.join(root, "profiles", "work", "SOUL.md"), "Work mode.");
    const context = contextFor(home);

    const found = await hermes.find(context);
    expect(found.bots.map(({ id, name }) => `${id}=${name}`)).toEqual([
      "default=Hermes",
      "profile:work=work",
    ]);
    // The files were just written, so they are newer than the last message.
    expect(found.bots[0]?.lastUsedAt).toMatch(/^\d{4}-/);
    const read = await hermes.read(context, "default");
    expect(read?.bundle).toMatchObject({ personality: "You are terse.", model: "some-model" });
    expect(read?.bundle.skills.map(({ name }) => name)).toEqual(["web"]);
    expect(read?.bundle.routines).toEqual([
      { name: "Morning", prompt: "news", cron: "0 8 * * *", timezone: "Asia/Tokyo" },
      { name: "Often", prompt: "check", cron: "*/30 * * * *", timezone: "Asia/Tokyo" },
    ]);
    expect(read?.bundle.memories).toEqual([
      { text: "first note", type: "project" },
      { text: "second note", type: "project" },
      { text: "Likes short answers", type: "user" },
    ]);
    expect(read?.bundle.apps).toEqual([
      { name: "github", command: "npx", args: ["-y", "gh"], env: { TOKEN: "abc" } },
      { name: "docs", url: "https://docs.example.com/mcp", headers: {} },
    ]);
    expect(read?.bundle.chats).toEqual([
      {
        messages: [
          { author: "human", body: "hi", createdAt: new Date(100_500).toISOString() },
          { author: "bot", body: "hello", createdAt: new Date(103_000).toISOString() },
        ],
      },
    ]);
    expect(read?.leftOut).toEqual([{ kind: "routine", name: "Once", reason: "unsupported" }]);
    expect((await hermes.read(context, "profile:work"))?.bundle.personality).toBe("Work mode.");
  });
});

describe("Grok Bot", () => {
  it("reads exports in Downloads and refuses one holding a credential", async () => {
    const home = makeHome(cleanups);
    const downloads = NodePath.join(home, "Downloads");
    const bot = {
      name: "Wren",
      instructions: "Help with mail.",
      memories: ["Prefers mornings", "prefers  MORNINGS"],
      user_facts: ["Lives in Oslo"],
      skills: [
        { name: "Triage Mail", description: "Sorts mail", instructions: "Read, then sort." },
        { name: "Empty", description: "", instructions: "" },
      ],
      routines: [
        { name: "Digest", instruction: "Summarise", schedule_cron: "0 7 * * *", timezone: "UTC" },
        { name: "On mail", instruction: "React", trigger: "event" },
      ],
      apps: [
        {
          name: "Notion",
          mcp_url: "https://mcp.notion.example.com",
          headers: { Authorization: "x" },
        },
        { name: "Drive" },
      ],
    };
    writeFile(
      NodePath.join(downloads, "grok-bot-export-1.json"),
      JSON.stringify({ format: "grok-bot-export", version: 1, bots: [bot] }),
    );
    writeFile(
      NodePath.join(downloads, "grok-bot-export-2.json"),
      JSON.stringify({
        format: "grok-bot-export",
        version: 1,
        bots: [{ name: "Leaky", api_key: "x" }],
      }),
    );
    const context = contextFor(home);

    const found = await grokBot.find(context);
    expect(found.bots.map(({ id, name }) => `${id}=${name}`)).toEqual(["wren=Wren"]);
    const read = await grokBot.read(context, "wren");
    expect(read?.bundle.skills.map(({ name }) => name)).toEqual(["triage-mail"]);
    expect(read?.bundle.routines).toEqual([
      { name: "Digest", prompt: "Summarise", cron: "0 7 * * *", timezone: "UTC" },
    ]);
    expect(read?.bundle.memories).toEqual([
      { text: "Prefers mornings", type: "project" },
      { text: "Lives in Oslo", type: "user" },
    ]);
    expect(read?.bundle.apps).toEqual([{ name: "Notion", url: "https://mcp.notion.example.com" }]);
    expect(read?.leftOut).toEqual([
      { kind: "skill", name: "Empty", reason: "invalid" },
      { kind: "routine", name: "On mail", reason: "unsupported" },
      { kind: "app", name: "Drive", reason: "unsupported" },
    ]);
  });
});

describe("parseYamlSubset", () => {
  it("reads maps, both list styles and quoted scalars", () => {
    expect(
      parseYamlSubset("a:\n  b: 'x'\n  c: [1, two]\nd:\n- e\n- \"f\"\ng: true # note\n"),
    ).toEqual({ a: { b: "x", c: [1, "two"] }, d: ["e", "f"], g: true });
  });
});
