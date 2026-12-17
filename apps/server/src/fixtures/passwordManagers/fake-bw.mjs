// A stand-in for Bitwarden's `bw`, so tests never touch the real one.
// Usage: node fake-bw.mjs <account file> ...<bw args>. The account file holds the server-side truth
// (credentials, organizations, items); the CLI's own state lives in BITWARDENCLI_APPDATA_DIR like the
// real one's. Every call is appended to `<account file>.log`, with the names of its variables.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const [accountPath = "", ...args] = process.argv.slice(2);
const account = JSON.parse(NodeFS.readFileSync(accountPath, "utf8"));
const env = process.env;
NodeFS.appendFileSync(`${accountPath}.log`, `${JSON.stringify({ args, env: Object.keys(env) })}\n`);

const dir = env.BITWARDENCLI_APPDATA_DIR;
if (!dir) throw new Error("no app-data dir");
NodeFS.mkdirSync(dir, { recursive: true });
const dataPath = NodePath.join(dir, "data.json");
const data = NodeFS.existsSync(dataPath) ? JSON.parse(NodeFS.readFileSync(dataPath, "utf8")) : {};
const save = () => NodeFS.writeFileSync(dataPath, JSON.stringify(data));
const fail = (text) => {
  process.stderr.write(`${text}\n`);
  process.exit(1);
};
const answer = (value) =>
  process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const unlocked = () => data.loggedIn && data.session && env.BW_SESSION === data.session;

const [command, what] = args;
if (command === "config") {
  if (data.loggedIn) fail("Logout required before server config update.");
  data.server = args[2];
  save();
} else if (command === "login") {
  if (data.server !== account.server) fail("fetch failed");
  if (env.BW_CLIENTID !== account.clientId || env.BW_CLIENTSECRET !== account.clientSecret) {
    fail("client_id or client_secret is incorrect. Try again.");
  }
  data.loggedIn = true;
  save();
} else if (command === "logout") {
  if (!data.loggedIn) fail("You are not logged in.");
  data.loggedIn = false;
  delete data.session;
  save();
} else if (command === "unlock") {
  if (!data.loggedIn) fail("You are not logged in.");
  if (env.BW_PASSWORD !== account.masterPassword) fail("Invalid master password.");
  data.session = `session-${Math.random().toString(36).slice(2)}`;
  save();
  answer(data.session);
} else if (command === "status") {
  answer({
    serverUrl: data.server ?? null,
    userEmail: data.loggedIn ? account.email : null,
    status: !data.loggedIn ? "unauthenticated" : unlocked() ? "unlocked" : "locked",
  });
} else if (!unlocked()) {
  fail(data.loggedIn ? "Vault is locked." : "You are not logged in.");
} else if (command === "sync") {
  answer("Syncing complete.");
} else if (command === "list" && what === "organizations") {
  answer(account.organizations);
} else if (command === "list" && what === "items") {
  answer(account.items);
} else if (command === "get" && what === "item") {
  const item = account.items.find((candidate) => candidate.id === args[2]);
  if (!item) fail("Not found.");
  answer(item);
} else fail(`unknown command ${args.join(" ")}`);
