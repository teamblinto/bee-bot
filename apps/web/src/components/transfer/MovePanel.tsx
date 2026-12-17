import {
  AppBotPreview,
  type BotApp,
  type BotAppId,
  type MoveParts,
  type TransferJob,
} from "@beebot/contracts";
import { Bot } from "lucide-react";
import { useState } from "react";

import { postCommand } from "../../serverConnection";
import { Banner, Panel, Problem } from "../SettingsParts";
import {
  andList,
  appNames,
  CheckRow,
  Checks,
  CloseButton,
  count,
  headingClass,
  leftOutLine,
  primaryButton,
  quietClass,
  RadioCard,
  Running,
  secondaryButton,
  startedJobs,
  textClass,
} from "./parts";

const parts = [
  {
    key: "skills",
    one: "skill",
    many: "skills",
    help: (name: string) => `Instructions ${name} follows`,
  },
  { key: "routines", one: "routine", many: "routines", help: () => "Paused until you check them" },
  {
    key: "memories",
    one: "memory",
    many: "memories",
    help: (name: string) => `What ${name} remembers about your work`,
  },
  { key: "apps", one: "app", many: "apps", help: (name: string) => `Apps ${name} is connected to` },
  { key: "chats", one: "chat", many: "chats", help: () => "With their run history" },
] as const;

const phaseLabels: Partial<Record<TransferJob["phase"], string>> = {
  skills: "skills",
  routines: "routines",
  memories: "memories",
  apps: "apps",
  chats: "chats",
};

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

export function lastUsedLine(iso: string | null, now = Date.now()) {
  if (!iso) {
    return "Never used";
  }
  const days = Math.round((Date.parse(iso) - now) / 86_400_000);
  const [value, unit] =
    days > -14
      ? [days, "day" as const]
      : days > -60
        ? [Math.round(days / 7), "week" as const]
        : days > -730
          ? [Math.round(days / 30), "month" as const]
          : [Math.round(days / 365), "year" as const];
  return `Last used ${relative.format(value, unit)}`;
}

function failureLine(problem: TransferJob["problem"], name: string, app: string) {
  return problem === "not_found"
    ? `${name} is no longer in ${app}. Look again.`
    : problem === "busy"
      ? "Bee Bot is busy moving, restoring or saving something else. Try again when it’s done."
      : `Bee Bot couldn’t read ${name} from ${app}. Close ${app} and try again.`;
}

export function MovePanel({
  apps,
  connected,
  job,
  onJob,
  onClose,
  onOpenChat,
}: {
  apps: BotApp[];
  connected: boolean;
  // The job this panel follows, if any.
  job: TransferJob | undefined;
  onJob: (jobId: string | undefined) => void;
  onClose: () => void;
  onOpenChat: (botId: string) => void;
}) {
  const [step, setStep] = useState<"app" | "bot" | "what">("app");
  const [appId, setAppId] = useState<BotAppId>();
  const [botId, setBotId] = useState<string>();
  const [preview, setPreview] = useState<AppBotPreview>();
  const [include, setInclude] = useState<MoveParts>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const app = apps.find(({ id }) => id === appId);
  const appName = appId ? appNames[appId] : "";
  const name = preview?.name ?? "";
  const ticked = parts.filter(({ key }) => include?.[key]);
  const title = "Move from another bot app";

  async function inspect() {
    if (!appId || !botId) {
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await postCommand({ type: "inspect-app-bot", app: appId, botId });
    setBusy(false);
    const parsed = result.ok ? AppBotPreview.safeParse(result.body) : undefined;
    if (!result.ok || !parsed?.success) {
      setError(result.ok ? "Bee Bot couldn’t read that bot. Try again." : result.message);
      return;
    }
    const counts = parsed.data.counts;
    setPreview(parsed.data);
    setInclude({
      skills: counts.skills > 0,
      routines: counts.routines > 0,
      memories: counts.memories > 0,
      apps: counts.apps > 0,
      chats: counts.chats > 0,
    });
    setStep("what");
  }

  async function move() {
    if (!appId || !botId || !include || !preview || ticked.length === 0) {
      return;
    }
    setBusy(true);
    setError(undefined);
    const result = await postCommand({ type: "move-app-bot", app: appId, botId, include });
    setBusy(false);
    const jobId =
      result.ok && result.body && typeof result.body === "object" && "jobId" in result.body
        ? String(result.body.jobId)
        : undefined;
    if (!jobId) {
      setError(result.ok ? "That didn’t start. Try again." : result.message);
      return;
    }
    startedJobs.set(jobId, preview.arrivesAs);
    onJob(jobId);
  }

  if (job?.status === "running") {
    const arriving = startedJobs.get(job.id) ?? "The bot";
    return (
      <Panel title={title} footer={<CloseButton onClose={onClose} />} onClose={onClose}>
        <Running
          title={`Moving ${arriving}`}
          label={`Moving ${phaseLabels[job.phase] ?? "bots"}`}
          amount={`${job.done} of ${job.total}`}
          done={job.done}
          total={job.total}
          note={`You can close this panel. ${arriving} appears in your sidebar when it’s done.`}
        />
      </Panel>
    );
  }

  if (job?.status === "done" && job.result?.kind === "move") {
    const { result } = job;
    const from = appNames[result.app];
    const came = parts.flatMap(({ key, one, many }) => {
      const n = result.counts[key];
      return n > 0 ? [count(n, one, many)] : [];
    });
    return (
      <Panel
        title={title}
        footer={
          <>
            <CloseButton onClose={onClose} />
            <button
              type="button"
              className={primaryButton}
              onClick={() => {
                onClose();
                onOpenChat(result.botId);
              }}
            >
              Open {result.name}’s chat
            </button>
          </>
        }
        onClose={onClose}
      >
        <h4 className={headingClass}>
          {result.name} moved from {from}
        </h4>
        <p className={textClass}>
          {came.length > 0 ? `${andList(came)} came over.` : `${result.name} came over on its own.`}
        </p>
        {result.leftOut.length > 0 ? (
          <Banner>{leftOutLine(result.leftOut, result.name)}</Banner>
        ) : (
          <p className={quietClass}>
            {result.name} has no computer yet. Choose where it works in {result.name}’s settings.
          </p>
        )}
      </Panel>
    );
  }

  if (job) {
    const who = startedJobs.get(job.id) ?? (name || "the bot");
    return (
      <Panel
        title={title}
        footer={
          <>
            <button type="button" className={secondaryButton} onClick={() => onJob(undefined)}>
              Back
            </button>
            <button type="button" className={primaryButton} disabled>
              Move {who}
            </button>
          </>
        }
        onClose={onClose}
      >
        <p className="field-label">
          {who} from {appName || "the other app"}
        </p>
        <Problem text={failureLine(job.problem, who, appName || "the other app")}>
          <button
            type="button"
            data-autofocus
            className={secondaryButton}
            disabled={!connected}
            onClick={() => onJob(undefined)}
          >
            Try again
          </button>
        </Problem>
      </Panel>
    );
  }

  const back = (to: "app" | "bot") => (
    <button
      type="button"
      className={secondaryButton}
      onClick={() => {
        setError(undefined);
        setStep(to);
      }}
    >
      Back
    </button>
  );

  if (step === "what" && preview && include) {
    const none = ticked.length === 0;
    return (
      <Panel
        title={title}
        status={none ? "Choose what comes over" : undefined}
        footer={
          <>
            {back("bot")}
            <button type="submit" className={primaryButton} disabled={none || busy || !connected}>
              Move {name}
            </button>
          </>
        }
        onClose={onClose}
        onSubmit={() => void move()}
      >
        <Checks legend={`${name} comes over with:`}>
          {parts.map(({ key, one, many, help }) => {
            const n = preview.counts[key];
            return (
              <CheckRow
                key={key}
                title={count(n, one, many)}
                caption={help(name)}
                checked={include[key]}
                disabled={n === 0}
                onChange={(checked) => setInclude({ ...include, [key]: checked })}
              />
            );
          })}
        </Checks>
        <p className={quietClass}>
          {name} arrives as a new bot with no computer. Choose where it works after it moves.
        </p>
        <p className={quietClass}>
          {appName} isn’t changed. {name} stays there too.
        </p>
        {preview.arrivesAs !== name && (
          <p className={quietClass}>
            You already have a bot called {name}. This one arrives as {preview.arrivesAs}.
          </p>
        )}
        {error && <Problem text={error} />}
      </Panel>
    );
  }

  if (step === "bot" && app) {
    return (
      <Panel
        title={title}
        footer={
          <>
            {back("app")}
            <button type="submit" className={primaryButton} disabled={!botId || busy || !connected}>
              Next
            </button>
          </>
        }
        onClose={onClose}
        onSubmit={() => void inspect()}
      >
        <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
          <legend className="field-label pb-3">Bots in {appName}</legend>
          {app.bots.map((bot) => (
            <RadioCard
              key={bot.id}
              name="move-bot"
              icon={Bot}
              title={bot.name}
              caption={lastUsedLine(bot.lastUsedAt)}
              checked={botId === bot.id}
              onChange={() => setBotId(bot.id)}
            />
          ))}
        </fieldset>
        {error && <Problem text={error} />}
      </Panel>
    );
  }

  return (
    <Panel
      title={title}
      status={appId ? undefined : "Choose an app first"}
      footer={
        <>
          <CloseButton label="Cancel" onClose={onClose} />
          <button type="submit" className={primaryButton} disabled={!appId}>
            Next
          </button>
        </>
      }
      onClose={onClose}
      onSubmit={() => {
        if (appId) {
          setBotId(undefined);
          setStep("bot");
        }
      }}
    >
      <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
        <legend className="field-label pb-3">Choose the app</legend>
        {apps.map((each) => {
          const usable = each.found && each.bots.length > 0;
          return (
            <RadioCard
              key={each.id}
              name="move-app"
              icon={Bot}
              title={appNames[each.id]}
              caption={
                !each.found
                  ? "Not found on this computer"
                  : each.bots.length === 0
                    ? "No bots in it"
                    : count(each.bots.length, "bot", "bots")
              }
              checked={appId === each.id}
              disabled={!usable}
              onChange={() => setAppId(each.id)}
            />
          );
        })}
      </fieldset>
    </Panel>
  );
}
