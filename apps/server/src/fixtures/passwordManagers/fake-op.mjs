// A stand-in for 1Password's `op` with the desktop app integration, so tests never touch the real one.
// Usage: node fake-op.mjs <state file> ...<op args>. The state file says how the "app" answers and
// records whether the owner approved; every call is appended to `<state file>.log`.
import * as NodeFS from "node:fs";

const [statePath = "", ...args] = process.argv.slice(2);
const state = JSON.parse(NodeFS.readFileSync(statePath, "utf8"));
NodeFS.appendFileSync(
  `${statePath}.log`,
  `${JSON.stringify({ args, env: Object.keys(process.env) })}\n`,
);

const fail = (text) => {
  process.stderr.write(`[ERROR] 2026/12/17 10:00:00 ${text}\n`);
  process.exit(1);
};
const answer = (value) => process.stdout.write(JSON.stringify(value));
const flag = (name) => args[args.indexOf(name) + 1];

if (args[0] === "account" && args[1] === "list") {
  if (state.app === "off") fail("No accounts configured for use with 1Password CLI.");
  answer(state.accounts);
  process.exit(0);
}

if (!state.approved) {
  if (state.app === "deny") fail("authorization prompt dismissed, please try again");
  if (state.app === "hang") setInterval(() => {}, 1000);
  else {
    state.approved = true;
    NodeFS.writeFileSync(statePath, JSON.stringify(state));
  }
}

if (state.approved) {
  if (args[0] === "vault" && args[1] === "list") answer(state.vaults);
  else if (args[0] === "item" && args[1] === "list") {
    answer(
      state.items
        .filter((item) => item.vault === flag("--vault"))
        .map((item) => ({
          id: item.id,
          title: item.title,
          category: "LOGIN",
          vault: { id: item.vault, name: "x" },
          additional_information: item.username,
          urls: item.urls.map((href) => ({ primary: true, href })),
        })),
    );
  } else if (args[0] === "item" && args[1] === "get") {
    const item = state.items.find((candidate) => candidate.id === args[2]);
    if (!item) fail(`"${args[2]}" isn't an item. Specify the item with its UUID, name, or domain.`);
    answer({
      id: item.id,
      title: item.title,
      category: "LOGIN",
      vault: { id: item.vault, name: "x" },
      fields: [
        {
          id: "username",
          type: "STRING",
          purpose: "USERNAME",
          label: "username",
          value: item.username,
        },
        {
          id: "password",
          type: "CONCEALED",
          purpose: "PASSWORD",
          label: "password",
          value: item.password,
        },
      ],
      urls: item.urls.map((href) => ({ primary: true, href })),
    });
  } else fail(`unknown command ${args.join(" ")}`);
}
