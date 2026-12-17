import type {
  Bot,
  PasswordManager,
  PasswordManagerId,
  StartedPasswordManager,
} from "@beebot/contracts";
import { CircleCheck } from "lucide-react";
import { useEffect, useState } from "react";

import { postCommand } from "../../serverConnection";
import { showToast } from "../../toast";
import { Panel, Problem } from "../SettingsParts";
import { iconProps } from "../ui";
import {
  BotChecks,
  Checks,
  primaryButton,
  secondaryButton,
  SecretField,
  Spinner,
  TextField,
} from "./parts";

export const managerNames = {
  "1password": { name: "1Password", short: "1Password" },
  bitwarden: { name: "Bitwarden", short: "Bitwarden" },
  "bitwarden-secrets": { name: "Bitwarden Secrets Manager", short: "Secrets Manager" },
} satisfies Record<PasswordManagerId, { name: string; short: string }>;

export const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

type Step =
  | { step: "start" }
  | { step: "waiting"; since: number }
  | { step: "failed"; code: string }
  | { step: "choose"; started?: StartedPasswordManager }
  | { step: "unlock" };

// What a `pm_<problem>` refusal means to the owner.
function problemLine(id: PasswordManagerId, code: string) {
  const { name } = managerNames[id];
  const cli =
    id === "1password" ? "1Password command line app (op)" : "Bitwarden command line app (bw)";
  switch (code) {
    case "pm_denied":
      return `${name} didn’t approve the connection.`;
    case "pm_not_installed":
      return id === "bitwarden"
        ? "Bee Bot can’t find the Bitwarden CLI (bw) on this computer. Install the standalone bw from bitwarden.com, then try again."
        : `Bee Bot can’t find the ${cli} on this computer. Install it, then try again.`;
    case "pm_not_set_up":
      return "Turn on “Integrate with 1Password CLI” in 1Password’s Developer settings, sign in to 1Password, then try again.";
    case "pm_timed_out":
      return `${name} didn’t answer in time. Try again, and approve Bee Bot in ${name}.`;
    case "pm_bad_credentials":
      return id === "bitwarden-secrets"
        ? "Bitwarden didn’t accept this token. Check you copied all of it."
        : id === "bitwarden"
          ? "Bitwarden didn’t accept these. Check the client ID, client secret and master password."
          : `${name} didn’t accept the sign-in.`;
    case "pm_unreachable":
      return `Bee Bot can’t reach ${name}. Check your connection${id === "bitwarden" ? " and the server URL" : ""}, then try again.`;
    default:
      return `${name} didn’t connect.`;
  }
}

export function ManagerPanel({
  manager,
  mode,
  bots,
  onClose,
  onWaiting,
}: {
  manager: PasswordManager;
  mode: "connect" | "manage" | "unlock";
  bots: Bot[];
  onClose: () => void;
  // Seconds spent waiting for the manager, for the page's row. Null when not waiting.
  onWaiting: (seconds: number | null) => void;
}) {
  const { id } = manager;
  const { name, short } = managerNames[id];
  const tokenOnly = id === "bitwarden-secrets";
  const [state, setState] = useState<Step>(
    mode === "manage"
      ? { step: "choose" }
      : mode === "unlock"
        ? { step: "unlock" }
        : { step: "start" },
  );
  const [vaultIds, setVaultIds] = useState(mode === "manage" ? manager.vaultIds : []);
  const [botIds, setBotIds] = useState(mode === "manage" ? manager.botIds : []);
  const [secrets, setSecrets] = useState({
    serverUrl: "",
    clientId: "",
    clientSecret: "",
    masterPassword: "",
    token: "",
  });
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (state.step !== "waiting") {
      return;
    }
    const { since } = state;
    const timer = setInterval(() => {
      setNow(Date.now());
      onWaiting(Math.floor((Date.now() - since) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [state, onWaiting]);

  const edit = (change: Partial<typeof secrets>) => {
    setSecrets({ ...secrets, ...change });
    if (state.step === "failed") {
      setState({ step: "start" });
    }
  };

  async function start() {
    if (
      id === "bitwarden" &&
      secrets.serverUrl.trim() &&
      !/^https:\/\/\S+$/.test(secrets.serverUrl.trim())
    ) {
      setProblem("Use an https:// address, or leave it empty for bitwarden.com.");
      return;
    }
    setProblem(undefined);
    const since = Date.now();
    setNow(since);
    setState({ step: "waiting", since });
    onWaiting(0);
    const result = await postCommand({
      type: "start-password-manager",
      manager: id,
      ...(id === "bitwarden" && {
        ...(secrets.serverUrl.trim() && { serverUrl: secrets.serverUrl.trim() }),
        clientId: secrets.clientId.trim(),
        clientSecret: secrets.clientSecret.trim(),
        masterPassword: secrets.masterPassword,
      }),
      ...(tokenOnly && { token: secrets.token.trim() }),
    });
    onWaiting(null);
    setSecrets((typed) => ({ ...typed, masterPassword: "", clientSecret: "", token: "" }));
    if (result.ok) {
      const body: Partial<StartedPasswordManager> =
        result.body && typeof result.body === "object" ? result.body : {};
      setState({
        step: "choose",
        started: { account: body.account ?? null, vaults: body.vaults ?? [] },
      });
    } else {
      setState({ step: "failed", code: result.code ?? "" });
      if (!result.code?.startsWith("pm_")) {
        setProblem(result.message);
      }
    }
  }

  function close() {
    if (state.step === "waiting") {
      void postCommand({ type: "cancel-password-manager", manager: id });
      onWaiting(null);
    }
    onClose();
  }

  async function run(command: Parameters<typeof postCommand>[0], toast?: string) {
    setBusy(true);
    setProblem(undefined);
    const result = await postCommand(command);
    setBusy(false);
    if (result.ok) {
      onClose();
      if (toast) {
        showToast(toast);
      }
    } else {
      setProblem(result.code?.startsWith("pm_") ? problemLine(id, result.code) : result.message);
    }
  }

  const vaults = state.step === "choose" && state.started ? state.started.vaults : manager.vaults;
  const needsVault = !tokenOnly && state.step === "choose" && vaultIds.length === 0;
  const cancel = (
    <button type="button" className={secondaryButton} onClick={close}>
      Cancel
    </button>
  );
  const waitingLine =
    state.step === "waiting" ? (
      <p role="status" className="flex items-center gap-2 text-body-s text-ink-secondary">
        <Spinner />
        {id === "1password"
          ? `Waiting for you to approve in ${name}…`
          : tokenOnly
            ? "Checking the token…"
            : `Signing in to ${name}…`}{" "}
        · {clock(Math.max(0, Math.floor((now - state.since) / 1000)))}
      </p>
    ) : null;
  const failure =
    state.step === "failed" && state.code ? (
      <Problem text={problemLine(id, state.code)} detail={state.code}>
        {id === "1password" && (
          <button type="button" className={secondaryButton} onClick={() => void start()}>
            Try again
          </button>
        )}
      </Problem>
    ) : null;
  const typing = state.step === "start" || state.step === "failed" || state.step === "waiting";

  let body;
  let footer = cancel;
  let status: string | undefined;
  let submit: (() => void) | undefined;

  if (state.step === "choose") {
    body = (
      <>
        {state.started && (
          <p className="flex items-center gap-2 text-body-s">
            <CircleCheck {...iconProps} className="shrink-0 text-success-status" />
            {tokenOnly
              ? `${name} accepted the token`
              : `${name} approved${state.started.account ? ` · ${state.started.account}` : ""}`}
          </p>
        )}
        {!tokenOnly && (
          <Checks
            legend="Vaults"
            caption="Bots can use logins only from the vaults you tick."
            options={vaults.map((vault) => ({ id: vault.id, label: vault.name }))}
            value={vaultIds}
            onChange={setVaultIds}
          />
        )}
        <BotChecks
          bots={bots}
          caption={
            tokenOnly
              ? "Each bot asks you the first time it uses a key or token."
              : "Each bot asks you the first time it uses a login."
          }
          value={botIds}
          onChange={setBotIds}
        />
      </>
    );
    status = needsVault ? "Choose at least one vault" : undefined;
    submit = () =>
      void run(
        {
          type: "save-password-manager",
          manager: id,
          vaultIds: vaults.map((vault) => vault.id).filter((vault) => vaultIds.includes(vault)),
          botIds: bots.filter((bot) => botIds.includes(bot.id)).map((bot) => bot.id),
        },
        mode === "manage" ? undefined : `${name} connected`,
      );
    footer = (
      <>
        {cancel}
        <button type="submit" className={primaryButton} disabled={needsVault || busy}>
          {busy && <Spinner />}
          {mode === "manage" ? "Save changes" : `Connect ${short}`}
        </button>
      </>
    );
  } else if (state.step === "unlock") {
    body = (
      <>
        <p className="text-body-s text-ink-secondary">
          Bitwarden locked when Bee Bot restarted. Type your master password to unlock it. Bee Bot
          keeps it only until it closes.
        </p>
        <SecretField
          label="Master password"
          noun="master password"
          autoFocus
          value={secrets.masterPassword}
          onChange={(masterPassword) => setSecrets({ ...secrets, masterPassword })}
        />
      </>
    );
    submit = () => {
      setSecrets({ ...secrets, masterPassword: "" });
      void run(
        { type: "unlock-password-manager", manager: id, masterPassword: secrets.masterPassword },
        "Bitwarden unlocked. Bots can use its logins again.",
      );
    };
    footer = (
      <>
        {cancel}
        <button type="submit" className={primaryButton} disabled={!secrets.masterPassword || busy}>
          {busy && <Spinner />}
          Unlock
        </button>
      </>
    );
  } else if (id === "1password") {
    body = (
      <>
        <p className="text-body-s text-ink-secondary">
          {name} asks you to approve Bee Bot. Your master password stays in {name}.
        </p>
        {failure ?? (
          <button
            type="button"
            className={`${secondaryButton} self-start`}
            disabled={state.step === "waiting"}
            onClick={() => void start()}
          >
            Open {name}
          </button>
        )}
        {waitingLine}
      </>
    );
  } else if (id === "bitwarden") {
    const ready = Boolean(
      secrets.clientId.trim() && secrets.clientSecret.trim() && secrets.masterPassword,
    );
    body = (
      <>
        <p className="text-body-s text-ink-secondary">
          Bee Bot signs in with your personal API key, then unlocks your vault with your master
          password. It saves neither: after Bee Bot restarts, it asks for the master password again.
          Find the API key in the Bitwarden web app, under Settings › Security › Keys.
        </p>
        <TextField
          label="Server URL"
          placeholder="https://vault.bitwarden.com"
          help="Leave it empty for bitwarden.com."
          value={secrets.serverUrl}
          autoFocus
          onChange={(serverUrl) => edit({ serverUrl })}
        />
        <TextField
          label="Client ID"
          placeholder="user.…"
          value={secrets.clientId}
          onChange={(clientId) => edit({ clientId })}
        />
        <SecretField
          label="Client secret"
          noun="client secret"
          readOnly={state.step === "waiting"}
          value={secrets.clientSecret}
          onChange={(clientSecret) => edit({ clientSecret })}
        />
        <SecretField
          label="Master password"
          noun="master password"
          readOnly={state.step === "waiting"}
          value={secrets.masterPassword}
          onChange={(masterPassword) => edit({ masterPassword })}
        />
        {failure}
        {waitingLine}
      </>
    );
    submit = typing && state.step !== "waiting" ? () => void start() : undefined;
    footer = (
      <>
        {cancel}
        <button
          type="submit"
          className={primaryButton}
          disabled={!ready || state.step === "waiting"}
        >
          {state.step === "waiting" && <Spinner />}
          Connect
        </button>
      </>
    );
  } else {
    const rejected = state.step === "failed" && state.code === "pm_bad_credentials";
    body = (
      <>
        <p className="text-body-s text-ink-secondary">
          Create a machine account in Bitwarden Secrets Manager, then paste its access token here.
        </p>
        <SecretField
          label="Access token"
          noun="token"
          autoFocus
          readOnly={state.step === "waiting"}
          value={secrets.token}
          error={rejected ? problemLine(id, state.code) : undefined}
          onChange={(token) => edit({ token })}
        />
        {!rejected && failure}
      </>
    );
    status = state.step === "waiting" ? "Checking the token…" : undefined;
    submit = secrets.token.trim() && state.step !== "waiting" ? () => void start() : undefined;
    footer = (
      <>
        {cancel}
        <button
          type="submit"
          className={primaryButton}
          aria-busy={state.step === "waiting" || undefined}
          disabled={!secrets.token.trim() || state.step === "waiting"}
        >
          {state.step === "waiting" && <Spinner />}
          Connect
        </button>
      </>
    );
  }

  return (
    <Panel
      title={`Connect ${short}`}
      status={problem ? <span className="text-danger">{problem}</span> : status}
      footer={footer}
      onClose={close}
      {...(submit && { onSubmit: submit })}
    >
      {body}
    </Panel>
  );
}
