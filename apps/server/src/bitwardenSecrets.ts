import * as NodeCrypto from "node:crypto";

import { z } from "zod";

import {
  type FreshLogin,
  type ManagerLogin,
  ManagerProblem,
  type Provider,
  siteHost,
} from "./passwordManagers.ts";
import type { Vault } from "./vault.ts";

// Bitwarden Secrets Manager over its HTTP API with a machine account's access token, kept in the
// vault. A secret is a login only while its note names a site in `url:` or `site:` lines (optional
// `username:`); its value is the password.
export const secretsTokenName = "pm:bitwarden-secrets:token";
const timeoutMs = 20_000;
const maxBody = 16 * 1024 * 1024;
const batch = 100;
const renewEarlyMs = 60_000;

type Key = { enc: Buffer; mac: Buffer };
type Token = { clientId: string; clientSecret: string; key: Key };
type Session = { bearer: string; organizationId: string; key: Key; endsAt: number };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const base64 = /^[A-Za-z0-9+/]+={0,2}$/;
const bytes = (text: string | undefined) =>
  text !== undefined && base64.test(text) ? Buffer.from(text, "base64") : null;

const splitKey = (key: Buffer): Key => ({ enc: key.subarray(0, 32), mac: key.subarray(32, 64) });

// `0.<client id>.<client secret>:<base64 16-byte seed>`.
export function parseAccessToken(raw: string): Token | null {
  const [head = "", seedText, extra] = raw.trim().split(":");
  if (extra !== undefined) return null;
  const [version, clientId = "", clientSecret = "", ...rest] = head.split(".");
  const seed = bytes(seedText);
  if (version !== "0" || !uuid.test(clientId) || !clientSecret || rest.length > 0) return null;
  if (/\s/.test(clientSecret) || seed?.length !== 16) return null;
  const key = Buffer.from(
    NodeCrypto.hkdfSync("sha256", seed, "bitwarden-accesstoken", "sm-access-token", 64),
  );
  return { clientId, clientSecret, key: splitKey(key) };
}

// A type 2 EncString, `2.<iv>|<data>|<mac>`: AES-256-CBC, HMAC-SHA256 checked before decrypting.
export function decryptEncString(text: unknown, key: Key): Buffer {
  if (typeof text !== "string" || !text.startsWith("2.")) throw new ManagerProblem("failed");
  const parts = text.slice(2).split("|");
  const [iv, data, mac] = parts.map(bytes);
  if (parts.length !== 3 || iv?.length !== 16 || !data?.length || data.length % 16 !== 0) {
    throw new ManagerProblem("failed");
  }
  const expected = NodeCrypto.createHmac("sha256", key.mac).update(iv).update(data).digest();
  if (mac?.length !== 32 || !NodeCrypto.timingSafeEqual(mac, expected)) {
    throw new ManagerProblem("failed");
  }
  const decipher = NodeCrypto.createDecipheriv("aes-256-cbc", key.enc, iv);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

// bitwarden.com and bitwarden.eu answer on their own hosts, a self-hosted server under its address.
export function secretsServer(serverUrl: string | undefined) {
  const url = new URL(serverUrl ?? "https://vault.bitwarden.com");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  const cloud = /^(vault\.)?(bitwarden\.(com|eu))$/.exec(url.hostname)?.[2];
  if (cloud) return { identity: `https://identity.${cloud}`, api: `https://api.${cloud}` };
  const base = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  return { identity: `${base}/identity`, api: `${base}/api` };
}

export function loginFromNote(note: string) {
  const hosts: string[] = [];
  let username = "";
  for (const line of note.split(/\r?\n/)) {
    const match = /^\s*(url|site|username)\s*:\s*(.*?)\s*$/i.exec(line);
    if (!match) continue;
    const [, word = "", text = ""] = match;
    if (word.toLowerCase() === "username") username ||= text;
    else {
      const host = siteHost(text);
      if (host && !hosts.includes(host)) hosts.push(host);
    }
  }
  return hosts.length > 0 ? { hosts, username } : null;
}

async function bodyOf(response: Response) {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) break;
    size += next.value.length;
    if (size > maxBody) {
      await reader?.cancel();
      throw new ManagerProblem("failed");
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const Secret = z.object({
  id: z.string(),
  key: z.string(),
  value: z.string().optional(),
  note: z.string().nullable().optional(),
});

function createClient(token: Token, server: { identity: string; api: string }) {
  let session: Session | null = null;

  async function send(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
  ) {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers: { accept: "application/json", ...init.headers },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ManagerProblem("unreachable");
    }
    const text = await bodyOf(response).catch(() => {
      throw new ManagerProblem("unreachable");
    });
    return { status: response.status, text };
  }

  function parse(answer: { status: number; text: string }) {
    if (answer.status === 400 || answer.status === 401 || answer.status === 403) {
      throw new ManagerProblem("bad_credentials");
    }
    if (answer.status === 429 || answer.status >= 500) throw new ManagerProblem("unreachable");
    if (answer.status < 200 || answer.status >= 300) throw new ManagerProblem("failed");
    try {
      return JSON.parse(answer.text) as unknown;
    } catch {
      throw new ManagerProblem("failed");
    }
  }

  async function login(): Promise<Session> {
    const form = new URLSearchParams({
      scope: "api.secrets",
      client_id: token.clientId,
      client_secret: token.clientSecret,
      grant_type: "client_credentials",
    });
    const reply = z
      .object({ access_token: z.string(), expires_in: z.number(), encrypted_payload: z.string() })
      .safeParse(
        parse(
          await send(`${server.identity}/connect/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
            body: form.toString(),
          }),
        ),
      );
    if (!reply.success) throw new ManagerProblem("failed");
    const { access_token: bearer, expires_in: expiresIn, encrypted_payload: payload } = reply.data;
    let organizationId: unknown;
    try {
      organizationId = JSON.parse(
        Buffer.from(bearer.split(".")[1] ?? "", "base64url").toString("utf8"),
      ).organization;
    } catch {
      throw new ManagerProblem("failed");
    }
    if (typeof organizationId !== "string" || !uuid.test(organizationId)) {
      throw new ManagerProblem("failed");
    }
    // Bitwarden checks only the client secret: a token with a changed seed signs in but opens nothing.
    let orgKey: Buffer | null;
    try {
      const { encryptionKey } = JSON.parse(decryptEncString(payload, token.key).toString("utf8"));
      orgKey = bytes(typeof encryptionKey === "string" ? encryptionKey : undefined);
    } catch {
      throw new ManagerProblem("bad_credentials");
    }
    if (orgKey?.length !== 64) throw new ManagerProblem("failed");
    session = {
      bearer,
      organizationId,
      key: splitKey(orgKey),
      endsAt: Date.now() + expiresIn * 1000 - renewEarlyMs,
    };
    return session;
  }

  async function call(method: string, path: (session: Session) => string, body?: object) {
    for (let attempt = 0; ; attempt++) {
      const current = session && session.endsAt > Date.now() ? session : await login();
      const answer = await send(`${server.api}${path(current)}`, {
        method,
        headers: {
          authorization: `Bearer ${current.bearer}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (answer.status === 401 && attempt === 0) {
        session = null;
        continue;
      }
      return { answer, key: current.key };
    }
  }

  const text = (value: unknown, key: Key) => decryptEncString(value, key).toString("utf8");

  // A missing one answers 404 for the whole batch, so a failed batch is split until it is found.
  async function byIds(
    ids: string[],
  ): Promise<Array<{ id: string; name: string; value: string; note: string }>> {
    if (ids.length === 0) return [];
    if (ids.length > batch) {
      return [...(await byIds(ids.slice(0, batch))), ...(await byIds(ids.slice(batch)))];
    }
    const { answer, key } = await call("POST", () => "/secrets/get-by-ids", { ids });
    if (answer.status === 404) {
      if (ids.length === 1) return [];
      const half = Math.ceil(ids.length / 2);
      return [...(await byIds(ids.slice(0, half))), ...(await byIds(ids.slice(half)))];
    }
    const data = z.object({ data: z.array(Secret) }).safeParse(parse(answer));
    if (!data.success) throw new ManagerProblem("failed");
    return data.data.data.map((secret) => ({
      id: secret.id,
      name: text(secret.key, key),
      value: secret.value ? text(secret.value, key) : "",
      note: secret.note ? text(secret.note, key) : "",
    }));
  }

  async function ids() {
    const { answer } = await call(
      "GET",
      (current) => `/organizations/${current.organizationId}/secrets`,
    );
    const list = z
      .object({ secrets: z.array(z.object({ id: z.string() })) })
      .safeParse(parse(answer));
    if (!list.success) throw new ManagerProblem("failed");
    return list.data.secrets.map(({ id }) => id).filter((id) => uuid.test(id));
  }

  const asLogin = (secret: { id: string; name: string; value: string; note: string }) => {
    const login = loginFromNote(secret.note);
    return login
      ? { id: secret.id, vaultId: "", title: secret.name, password: secret.value, ...login }
      : null;
  };

  return {
    login,
    list: async (): Promise<ManagerLogin[]> =>
      (await byIds(await ids())).flatMap((secret) => {
        const login = asLogin(secret);
        if (!login) return [];
        const { password: _password, ...rest } = login;
        return [rest];
      }),
    read: async (id: string): Promise<FreshLogin | null> => {
      if (!uuid.test(id)) return null;
      const [secret] = await byIds([id]);
      return secret ? asLogin(secret) : null;
    },
  };
}

const Stored = z.object({ token: z.string(), serverUrl: z.string().optional() });

export function createBitwardenSecrets(vault: Vault): Provider {
  let client: ReturnType<typeof createClient> | null = null;
  let pending: { stored: z.infer<typeof Stored>; client: ReturnType<typeof createClient> } | null =
    null;
  let rejected = false;

  function clientFor(stored: z.infer<typeof Stored>) {
    const token = parseAccessToken(stored.token);
    if (!token) throw new ManagerProblem("bad_credentials");
    const server = secretsServer(stored.serverUrl);
    if (!server) throw new ManagerProblem("unreachable");
    return createClient(token, server);
  }

  async function current() {
    if (client) return client;
    const raw = await vault.get(secretsTokenName);
    if (!raw) throw new ManagerProblem("locked");
    client = clientFor(Stored.parse(JSON.parse(raw)));
    return client;
  }

  async function use<T>(work: (live: ReturnType<typeof createClient>) => Promise<T>) {
    try {
      return await work(await current());
    } catch (error) {
      if (error instanceof ManagerProblem && error.problem === "bad_credentials") {
        rejected = true;
        throw new ManagerProblem("locked");
      }
      throw error;
    }
  }

  return {
    start: async (command) => {
      if (!command.token) throw new ManagerProblem("bad_credentials");
      const stored = { token: command.token, serverUrl: command.serverUrl };
      const next = clientFor(stored);
      await next.login();
      await next.list();
      pending = { stored, client: next };
      return { account: null, vaults: [] };
    },
    commit: async () => {
      if (!pending) throw new ManagerProblem("failed");
      await vault.put(secretsTokenName, JSON.stringify(pending.stored));
      client = pending.client;
      pending = null;
      rejected = false;
    },
    discard: async () => {
      pending = null;
    },
    unlock: async () => {
      client = null;
      const live = await current();
      await live.login();
      rejected = false;
      return { account: null, vaults: [] };
    },
    unlocked: () => !rejected,
    list: () => use((live) => live.list()),
    read: (_account, id) => use((live) => live.read(id)),
    disconnect: async () => {
      client = null;
      pending = null;
      rejected = false;
      await vault.delete(secretsTokenName);
    },
  };
}
