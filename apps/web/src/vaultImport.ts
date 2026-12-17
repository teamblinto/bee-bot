// Reading password exports in the browser: the file never goes to the server whole, only its logins.

export type ImportedLogin = { host: string; username: string; password: string };

// RFC 4180: quoted fields may hold commas, quotes ("") and line breaks. Null for an unclosed quote.
export function parseCsv(text: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"' && field === "") {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (quoted) {
    return null;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
}

// Header names of Chrome, Edge, Firefox, Safari, 1Password, Bitwarden, LastPass and Dashlane exports,
// lowercased with everything but letters and digits removed. The first one present wins.
const columns = {
  url: ["url", "loginuri", "website", "uri", "urls", "loginurl"],
  username: ["username", "loginusername", "login", "email", "user", "username1"],
  password: ["password", "loginpassword"],
};

// Saved hosts are lowercased, without protocol, port, path or `www.`. Null when it isn't one.
export function hostOf(text: string) {
  const value = text.trim();
  if (!value) {
    return null;
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(value)?.[1]?.toLowerCase();
  if (scheme && scheme !== "http" && scheme !== "https") {
    return null;
  }
  let host: string;
  try {
    host = new URL(scheme ? value : `https://${value}`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^www\./, "");
  return isHost(host) ? host : null;
}

const loginKey = (host: string, username: string) => `${host}\n${username.toLowerCase()}`;

export type ReadResult =
  | { kind: "bad" }
  | { kind: "logins"; logins: ImportedLogin[]; skipped: number };

// `saved` are the logins already in the Vault, as host and username: those are skipped.
export function readLogins(
  text: string,
  saved: ReadonlyArray<{ host: string; username: string }>,
): ReadResult {
  const rows = parseCsv(text);
  const header = rows?.[0]?.map((name) => name.toLowerCase().replace(/[^a-z0-9]/g, ""));
  if (!rows || !header) {
    return { kind: "bad" };
  }
  const find = (names: string[]) =>
    names.map((name) => header.indexOf(name)).find((index) => index >= 0) ?? -1;
  const url = find(columns.url);
  const username = find(columns.username);
  const password = find(columns.password);
  // Bitwarden puts cards, notes and identities in the same file.
  const type = header.indexOf("type");
  if (url < 0 || password < 0) {
    return { kind: "bad" };
  }
  const have = new Set(saved.map((login) => loginKey(login.host, login.username)));
  const seen = new Set<string>();
  const logins: ImportedLogin[] = [];
  let skipped = 0;
  for (const cells of rows.slice(1)) {
    const host = hostOf(cells[url] ?? "");
    const secret = cells[password] ?? "";
    if (!host || !secret || (type >= 0 && (cells[type] ?? "").trim().toLowerCase() !== "login")) {
      continue;
    }
    const name = (username >= 0 ? (cells[username] ?? "") : "").trim().slice(0, 500);
    const key = loginKey(host, name);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (have.has(key)) {
      skipped += 1;
    } else {
      logins.push({ host, username: name, password: secret.slice(0, 4096) });
    }
  }
  return { kind: "logins", logins, skipped };
}

// What the owner typed as a website, the way the Vault saves it. It may still not be a host.
export const cleanHost = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d*$/, "")
    .replace(/^www\./, "");

export const isHost = (host: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host);
