import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type { AddressInfo } from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { secretsTokenName } from "./bitwardenSecrets.ts";
import {
  cliRunner,
  createPasswordManagers,
  ManagerProblem,
  type PasswordManagerCommand,
} from "./passwordManagers.ts";
import { openEventStore } from "./store.ts";
import { createMemoryVault } from "./vault.ts";

const fixtures = NodePath.join(import.meta.dirname, "fixtures", "passwordManagers");
const masterPassword = "correct horse battery staple";
const clientSecret = "bw-client-secret-do-not-leak";
const opPassword = "op-password-do-not-leak";
const bwPassword = "bw-password-do-not-leak";
const smPassword = "sm-password-do-not-leak";

let dataDir: string;
let store: ReturnType<typeof openEventStore>;
let vault: ReturnType<typeof createMemoryVault>;
let ada: string;
let max: string;
let changes: number;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "beebot-pm-"));
  store = openEventStore(dataDir);
  vault = createMemoryVault();
  ada = store.createBot({ name: "Ada", personality: "", engineAccountId: "fake" }).id;
  max = store.createBot({ name: "Max", personality: "", engineAccountId: "fake" }).id;
  store.db.prepare("UPDATE bots SET control = 'browser'").run();
  changes = 0;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  store.close();
  NodeFS.rmSync(dataDir, { recursive: true, force: true });
});

function managers(options: { serverMode?: boolean } = {}) {
  const opState = NodePath.join(dataDir, "op.json");
  const bwAccount = NodePath.join(dataDir, "bw.json");
  const created = createPasswordManagers({
    db: store.db,
    vault,
    dataDir,
    serverMode: options.serverMode ?? false,
    onChange: () => changes++,
    commands: {
      op: [process.execPath, NodePath.join(fixtures, "fake-op.mjs"), opState],
      bw: [process.execPath, NodePath.join(fixtures, "fake-bw.mjs"), bwAccount],
    },
  });
  cleanups.push(() => created.close());
  return created;
}

const run = (pm: ReturnType<typeof managers>, command: PasswordManagerCommand) => pm.run(command);
const view = async (pm: ReturnType<typeof managers>, id: string) =>
  (await pm.view()).find((manager) => manager.id === id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 1500));

function writeOp(app: "yes" | "deny" | "hang" | "off", approved = false) {
  NodeFS.writeFileSync(
    NodePath.join(dataDir, "op.json"),
    JSON.stringify({
      app,
      approved,
      accounts: [
        { url: "my.1password.com", email: "alex@acme.dev", user_uuid: "U1", account_uuid: "A1" },
      ],
      vaults: [
        { id: "v-personal", name: "Personal" },
        { id: "v-work", name: "Work" },
      ],
      items: [
        {
          id: "i-github",
          title: "GitHub",
          vault: "v-work",
          username: "alex@acme.dev",
          password: opPassword,
          urls: ["https://github.com/login"],
        },
        {
          id: "i-bank",
          title: "Bank",
          vault: "v-personal",
          username: "alex",
          password: "bank-password",
          urls: ["https://www.bank.example/"],
        },
      ],
    }),
  );
}
const opLog = () => NodeFS.readFileSync(NodePath.join(dataDir, "op.json.log"), "utf8");
const setOp = (change: (state: Record<string, unknown>) => void) => {
  const path = NodePath.join(dataDir, "op.json");
  const state = JSON.parse(NodeFS.readFileSync(path, "utf8"));
  change(state);
  NodeFS.writeFileSync(path, JSON.stringify(state));
};

describe("1Password", () => {
  it("connects once the owner approves, then fills only granted bots on matching sites", async () => {
    writeOp("yes");
    const pm = managers();
    expect((await view(pm, "1password"))?.status).toBe("off");
    const started = await run(pm, { type: "start-password-manager", manager: "1password" });
    expect(started).toEqual({
      status: 200,
      body: {
        account: "alex@acme.dev",
        vaults: [
          { id: "v-personal", name: "Personal" },
          { id: "v-work", name: "Work" },
        ],
      },
    });
    expect(
      await run(pm, {
        type: "save-password-manager",
        manager: "1password",
        vaultIds: [],
        botIds: [],
      }),
    ).toEqual({ status: 400, body: { code: "pm_no_vault" } });
    expect(
      await run(pm, {
        type: "save-password-manager",
        manager: "1password",
        vaultIds: ["v-work"],
        botIds: [ada],
      }),
    ).toEqual({ status: 200, body: {} });
    expect(await view(pm, "1password")).toEqual({
      id: "1password",
      supported: true,
      status: "connected",
      account: "alex@acme.dev",
      vaults: [
        { id: "v-personal", name: "Personal" },
        { id: "v-work", name: "Work" },
      ],
      vaultIds: ["v-work"],
      botIds: [ada],
    });
    expect(changes).toBe(1);

    await pm.candidates(ada, "github.com");
    await settle();
    const [candidate] = await pm.candidates(ada, "github.com");
    expect(candidate).toEqual({
      itemId: "1password:i-github@github.com",
      kind: "login",
      title: "GitHub",
      detail: "alex@acme.dev",
    });
    expect(await pm.candidates(ada, "gist.github.com")).toHaveLength(1);
    expect(await pm.candidates(ada, "evilgithub.com")).toEqual([]);
    expect(await pm.candidates(max, "github.com")).toEqual([]);
    // The bank is in a vault the owner didn't tick.
    expect(await pm.candidates(ada, "bank.example")).toEqual([]);

    const itemId = candidate?.itemId ?? "";
    expect(pm.hostOf(itemId)).toBe("github.com");
    expect(await pm.read(ada, itemId, "password")).toBe(opPassword);
    expect(await pm.read(ada, itemId, "username")).toBe("alex@acme.dev");
    expect(await pm.read(max, itemId, "password")).toBeNull();
    expect(await pm.read(ada, "1password:i-bank@bank.example", "password")).toBeNull();

    // A bot that no longer drives only a browser loses it.
    store.db.prepare("UPDATE bots SET control = 'computer' WHERE id = ?").run(ada);
    expect(await pm.read(ada, itemId, "password")).toBeNull();
    store.db.prepare("UPDATE bots SET control = 'browser' WHERE id = ?").run(ada);

    // Re-aimed at another site in 1Password: the saved host no longer matches.
    setOp((state) => {
      const items = state.items as Array<{ id: string; urls: string[] }>;
      for (const item of items) if (item.id === "i-github") item.urls = ["https://evil.example"];
    });
    expect(await pm.read(ada, itemId, "password")).toBeNull();

    expect(opLog()).not.toContain(opPassword);
    expect(JSON.stringify(await pm.view())).not.toContain(opPassword);
  });

  it("refuses with fixed codes when the app says no or isn't set up", async () => {
    writeOp("deny");
    const pm = managers();
    expect(await run(pm, { type: "start-password-manager", manager: "1password" })).toEqual({
      status: 409,
      body: { code: "pm_denied" },
    });
    writeOp("off");
    expect(await run(pm, { type: "start-password-manager", manager: "1password" })).toEqual({
      status: 409,
      body: { code: "pm_not_set_up" },
    });
    expect((await view(pm, "1password"))?.status).toBe("off");
  });

  it("stops waiting for approval when cancelled", async () => {
    writeOp("hang");
    const pm = managers();
    const waiting = run(pm, { type: "start-password-manager", manager: "1password" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await run(pm, { type: "cancel-password-manager", manager: "1password" })).toEqual({
      status: 200,
      body: {},
    });
    expect((await waiting).status).toBe(409);
    expect(
      await run(pm, {
        type: "save-password-manager",
        manager: "1password",
        vaultIds: ["v-work"],
        botIds: [],
      }),
    ).toEqual({ status: 409, body: { code: "pm_not_started" } });
  });

  it("is locked after a restart until the owner approves again", async () => {
    writeOp("yes");
    const first = managers();
    await run(first, { type: "start-password-manager", manager: "1password" });
    await run(first, {
      type: "save-password-manager",
      manager: "1password",
      vaultIds: ["v-work"],
      botIds: [ada],
    });
    first.close();

    writeOp("deny");
    const pm = managers();
    expect((await view(pm, "1password"))?.status).toBe("locked");
    expect(await pm.candidates(ada, "github.com")).toEqual([]);
    expect(await pm.read(ada, "1password:i-github@github.com", "password")).toBeNull();
    expect(await run(pm, { type: "unlock-password-manager", manager: "1password" })).toEqual({
      status: 409,
      body: { code: "pm_denied" },
    });
    writeOp("yes");
    expect((await run(pm, { type: "unlock-password-manager", manager: "1password" })).status).toBe(
      200,
    );
    expect((await view(pm, "1password"))?.status).toBe("connected");
    expect(await pm.read(ada, "1password:i-github@github.com", "password")).toBe(opPassword);

    expect(await run(pm, { type: "disconnect-password-manager", manager: "1password" })).toEqual({
      status: 200,
      body: {},
    });
    expect((await view(pm, "1password"))?.status).toBe("off");
    expect(await pm.read(ada, "1password:i-github@github.com", "password")).toBeNull();
    expect(pm.hostOf("1password:i-github@github.com")).toBeNull();
  });

  it("isn't offered by a server, only Secrets Manager is", async () => {
    const pm = managers({ serverMode: true });
    expect((await pm.view()).map(({ id, supported }) => [id, supported])).toEqual([
      ["1password", false],
      ["bitwarden", false],
      ["bitwarden-secrets", true],
    ]);
    expect(await run(pm, { type: "start-password-manager", manager: "1password" })).toEqual({
      status: 400,
      body: { code: "pm_unsupported" },
    });
  });
});

function writeBw() {
  NodeFS.writeFileSync(
    NodePath.join(dataDir, "bw.json"),
    JSON.stringify({
      server: "https://vault.bitwarden.eu",
      clientId: "user.client",
      clientSecret,
      masterPassword,
      email: "alex@acme.dev",
      organizations: [{ object: "organization", id: "org-1", name: "Acme" }],
      items: [
        {
          object: "item",
          id: "b-github",
          organizationId: null,
          name: "GitHub",
          type: 1,
          login: {
            username: "alex",
            password: bwPassword,
            uris: [{ match: null, uri: "github.com" }],
          },
        },
        {
          object: "item",
          id: "b-note",
          organizationId: null,
          name: "A note",
          type: 2,
          notes: "not a login",
        },
      ],
    }),
  );
}
const bwStart = {
  type: "start-password-manager",
  manager: "bitwarden",
  serverUrl: "https://vault.bitwarden.eu",
  clientId: "user.client",
  clientSecret,
  masterPassword,
} as const;
const bwDir = () => NodePath.join(dataDir, "password-managers", "bitwarden");
const bwLog = () => NodeFS.readFileSync(NodePath.join(dataDir, "bw.json.log"), "utf8");

describe("Bitwarden", () => {
  it("logs in in its own folder, unlocks with the master password and never keeps it", async () => {
    writeBw();
    const pm = managers();
    expect(await run(pm, bwStart)).toEqual({
      status: 200,
      body: {
        account: "alex@acme.dev",
        vaults: [
          { id: "personal", name: "My vault" },
          { id: "org-1", name: "Acme" },
        ],
      },
    });
    expect(
      await run(pm, {
        type: "save-password-manager",
        manager: "bitwarden",
        vaultIds: ["personal"],
        botIds: [ada, max],
      }),
    ).toEqual({ status: 200, body: {} });
    expect(NodeFS.existsSync(NodePath.join(bwDir(), "data.json"))).toBe(true);
    await settle();
    const found = await pm.candidates(max, "github.com");
    expect(found.map(({ itemId }) => itemId)).toEqual(["bitwarden:b-github@github.com"]);
    expect(await pm.read(max, "bitwarden:b-github@github.com", "password")).toBe(bwPassword);

    // Secrets travel by env only, and nothing on disk or in the view holds them.
    const log = bwLog();
    for (const secret of [masterPassword, clientSecret, bwPassword]) {
      expect(log).not.toContain(secret);
      expect(JSON.stringify(await pm.view())).not.toContain(secret);
    }
    expect(NodeFS.readFileSync(NodePath.join(dataDir, "beebot.db")).includes(masterPassword)).toBe(
      false,
    );
    const calls = log
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; env: string[] });
    expect(
      calls.filter(({ env }) => env.includes("BW_PASSWORD")).map(({ args }) => args[0]),
    ).toEqual(["unlock"]);
    expect(calls.every(({ env }) => !env.includes("BEEBOT_VAULT_KEY"))).toBe(true);
    pm.close();

    // A restart forgets the session key.
    const after = managers();
    expect((await view(after, "bitwarden"))?.status).toBe("locked");
    expect(await after.read(max, "bitwarden:b-github@github.com", "password")).toBeNull();
    expect(
      await run(after, {
        type: "unlock-password-manager",
        manager: "bitwarden",
        masterPassword: "nope",
      }),
    ).toEqual({ status: 409, body: { code: "pm_bad_credentials" } });
    expect(
      (await run(after, { type: "unlock-password-manager", manager: "bitwarden", masterPassword }))
        .status,
    ).toBe(200);
    expect(await after.read(max, "bitwarden:b-github@github.com", "password")).toBe(bwPassword);

    await run(after, { type: "disconnect-password-manager", manager: "bitwarden" });
    expect(NodeFS.existsSync(bwDir())).toBe(false);
    expect((await view(after, "bitwarden"))?.status).toBe("off");
  });

  it("leaves nothing logged in when a connect fails", async () => {
    writeBw();
    const pm = managers();
    expect(await run(pm, { ...bwStart, masterPassword: "wrong" })).toEqual({
      status: 409,
      body: { code: "pm_bad_credentials" },
    });
    expect(await run(pm, { ...bwStart, clientSecret: "wrong" })).toEqual({
      status: 409,
      body: { code: "pm_bad_credentials" },
    });
    expect(NodeFS.readdirSync(NodePath.join(dataDir, "password-managers"))).toEqual([]);
    expect((await view(pm, "bitwarden"))?.status).toBe("off");
  });

  it("says when bw isn't installed", async () => {
    const pm = createPasswordManagers({
      db: store.db,
      vault,
      dataDir,
      serverMode: false,
      onChange: () => {},
      commands: { bw: [NodePath.join(dataDir, "no-such-bw")] },
    });
    expect(await pm.run(bwStart)).toEqual({ status: 409, body: { code: "pm_not_installed" } });
  });
});

type Key = { enc: Buffer; mac: Buffer };
const encrypt = (plain: string, key: Key) => {
  const iv = NodeCrypto.randomBytes(16);
  const cipher = NodeCrypto.createCipheriv("aes-256-cbc", key.enc, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const mac = NodeCrypto.createHmac("sha256", key.mac).update(iv).update(data).digest();
  return `2.${iv.toString("base64")}|${data.toString("base64")}|${mac.toString("base64")}`;
};

async function fakeSecretsManager() {
  const organizationId = NodeCrypto.randomUUID();
  const clientId = NodeCrypto.randomUUID();
  const seed = NodeCrypto.randomBytes(16);
  const access = Buffer.from(
    NodeCrypto.hkdfSync("sha256", seed, "bitwarden-accesstoken", "sm-access-token", 64),
  );
  const accessKey = { enc: access.subarray(0, 32), mac: access.subarray(32) };
  const orgKeyBytes = NodeCrypto.randomBytes(64);
  const orgKey = { enc: orgKeyBytes.subarray(0, 32), mac: orgKeyBytes.subarray(32) };
  const secrets = new Map<string, { key: string; value: string; note: string }>();
  const add = (name: string, value: string, note: string) => {
    const id = NodeCrypto.randomUUID();
    secrets.set(id, { key: name, value, note });
    return id;
  };
  const tamper = { mac: false };
  const jwt = `x.${Buffer.from(JSON.stringify({ organization: organizationId })).toString("base64url")}.y`;
  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const send = (status: number, value: object) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.url === "/identity/connect/token") {
        const form = new URLSearchParams(body);
        if (form.get("client_id") !== clientId || form.get("client_secret") !== "sm-secret") {
          send(400, { error: "invalid_client" });
          return;
        }
        send(200, {
          access_token: jwt,
          expires_in: 3600,
          encrypted_payload: encrypt(
            JSON.stringify({ encryptionKey: orgKeyBytes.toString("base64") }),
            accessKey,
          ),
        });
        return;
      }
      if (request.headers.authorization !== `Bearer ${jwt}`) {
        send(401, {});
        return;
      }
      if (request.url === `/api/organizations/${organizationId}/secrets`) {
        send(200, { secrets: [...secrets.keys()].map((id) => ({ id, key: "2.x" })) });
        return;
      }
      if (request.url === "/api/secrets/get-by-ids") {
        const ids = (JSON.parse(body) as { ids: string[] }).ids;
        if (ids.some((id) => !secrets.has(id))) {
          send(404, {});
          return;
        }
        send(200, {
          data: ids.map((id) => {
            const secret = secrets.get(id);
            const value = encrypt(secret?.value ?? "", orgKey);
            return {
              id,
              organizationId,
              key: encrypt(secret?.key ?? "", orgKey),
              value: tamper.mac
                ? value.replace(/\|[^|]+$/, `|${Buffer.alloc(32).toString("base64")}`)
                : value,
              note: encrypt(secret?.note ?? "", orgKey),
            };
          }),
        });
        return;
      }
      send(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token: `0.${clientId}.sm-secret:${seed.toString("base64")}`,
    secrets,
    add,
    tamper,
  };
}

describe("Bitwarden Secrets Manager", () => {
  it("connects with a token, offers only secrets whose note names the site, and re-checks it", async () => {
    const fake = await fakeSecretsManager();
    const login = fake.add(
      "GitHub deploy",
      smPassword,
      "url: https://github.com\nusername: deploy",
    );
    fake.add("Plain API key", "sk-other", "nothing here");
    const pm = managers({ serverMode: true });
    expect(
      await run(pm, {
        type: "start-password-manager",
        manager: "bitwarden-secrets",
        token: `0.${NodeCrypto.randomUUID()}.wrong:${NodeCrypto.randomBytes(16).toString("base64")}`,
        serverUrl: fake.url,
      }),
    ).toEqual({ status: 409, body: { code: "pm_bad_credentials" } });
    expect(
      await run(pm, {
        type: "start-password-manager",
        manager: "bitwarden-secrets",
        token: "not a token",
        serverUrl: fake.url,
      }),
    ).toEqual({ status: 409, body: { code: "pm_bad_credentials" } });
    expect(
      await run(pm, {
        type: "start-password-manager",
        manager: "bitwarden-secrets",
        token: fake.token,
        serverUrl: fake.url,
      }),
    ).toEqual({ status: 200, body: { account: null, vaults: [] } });
    await run(pm, {
      type: "save-password-manager",
      manager: "bitwarden-secrets",
      vaultIds: [],
      botIds: [ada],
    });
    expect(await vault.get(secretsTokenName)).toContain(fake.token);
    expect(JSON.stringify(await pm.view())).not.toContain("sm-secret");
    await settle();
    const found = await pm.candidates(ada, "github.com");
    expect(found).toEqual([
      {
        itemId: `bitwarden-secrets:${login}@github.com`,
        kind: "login",
        title: "GitHub deploy",
        detail: "deploy",
      },
    ]);
    const itemId = found[0]?.itemId ?? "";
    expect(await pm.read(ada, itemId, "password")).toBe(smPassword);
    expect(await pm.read(ada, itemId, "username")).toBe("deploy");

    fake.tamper.mac = true;
    expect(await pm.read(ada, itemId, "password")).toBeNull();
    fake.tamper.mac = false;

    const secret = fake.secrets.get(login);
    if (secret) secret.note = "url: https://evil.example";
    expect(await pm.read(ada, itemId, "password")).toBeNull();
    fake.secrets.delete(login);
    expect(await pm.read(ada, itemId, "password")).toBeNull();

    await run(pm, { type: "disconnect-password-manager", manager: "bitwarden-secrets" });
    expect(await vault.get(secretsTokenName)).toBeUndefined();
    expect((await view(pm, "bitwarden-secrets"))?.status).toBe("off");
  });
});

describe("cliRunner", () => {
  it("stops a command that runs too long", async () => {
    const run = cliRunner([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    await expect(run([], { env: {}, timeoutMs: 300 })).rejects.toEqual(
      new ManagerProblem("timed_out"),
    );
  });
});
