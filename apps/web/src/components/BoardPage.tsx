import type { Bot, Command, Task } from "@beebot/contracts";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, ListTodo, Plus } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";

import { boardColumnNames, boardColumns } from "../board";
import { goalRows } from "../goals";
import { nextDueLine, shortTime } from "../labels";
import { defaultPreset, presetCron, scheduleLine } from "../routineSchedule";
import { type ConnectionState, postCommand } from "../serverConnection";
import { ScheduleFields } from "./RoutinesPanel";
import { errorClass, fieldLabelClass } from "./SidePanel";
import { iconProps } from "./ui";

const goalStateLines = {
  active: "On",
  paused: "Paused",
  awaiting_approval: "Waiting for your approval",
  closed: "Closed",
};

function Goals({
  rows,
  bots,
  connected,
  nameOf,
}: {
  rows: ReturnType<typeof goalRows>;
  bots: Bot[];
  connected: boolean;
  nameOf: (id: string) => string;
}) {
  const sending = useRef(false);
  const [creating, setCreating] = useState(false);
  const [botId, setBotId] = useState("");
  const [title, setTitle] = useState("");
  const [criteria, setCriteria] = useState("");
  const [preset, setPreset] = useState(defaultPreset);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const disabled = busy || !connected;
  const chosenBot = bots.some(({ id }) => id === botId) ? botId : (bots[0]?.id ?? "");

  // State updates arrive by event, so a success only has to tidy up here.
  async function send(command: Command, onDone = () => {}) {
    if (sending.current) {
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    const result = await postCommand(command);
    sending.current = false;
    setBusy(false);
    if (result.ok) {
      onDone();
    } else {
      setError(result.message);
    }
  }

  function closeForm() {
    setCreating(false);
    setTitle("");
    setCriteria("");
    setPreset(defaultPreset);
    setTried(false);
    setError(undefined);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!chosenBot || !title.trim() || !preset.time) {
      setTried(true);
      return;
    }
    void send(
      {
        type: "create-goal",
        botId: chosenBot,
        title,
        successCriteria: criteria.trim() || null,
        cron: presetCron(preset),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      closeForm,
    );
  }

  const alert = error && (
    <p role="alert" className={errorClass}>
      {error}
    </p>
  );

  return (
    <section aria-label="Goals" className="flex flex-col gap-2">
      <div className="flex items-center gap-3">
        <h3 className="text-label font-medium text-ink-secondary">Goals · {rows.length}</h3>
        {!creating && (
          <button
            type="button"
            className="button button-sm button-outline"
            disabled={disabled || bots.length === 0}
            onClick={() => setCreating(true)}
          >
            <Plus {...iconProps} />
            New goal
          </button>
        )}
      </div>
      {creating ? (
        <form
          aria-label="New goal"
          className="surface flex max-w-[560px] flex-col gap-4 p-4"
          noValidate
          onSubmit={submit}
        >
          <label className={fieldLabelClass}>
            Bot
            <select
              className="field font-normal"
              value={chosenBot}
              onChange={(event) => setBotId(event.target.value)}
            >
              {bots.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name}
                </option>
              ))}
            </select>
          </label>
          <label className={fieldLabelClass}>
            Goal
            <input
              autoFocus
              className="field font-normal"
              maxLength={80}
              placeholder="For example, Staging health"
              aria-invalid={tried && !title.trim()}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className={fieldLabelClass}>
            Success criteria
            <textarea
              className="field resize-none font-normal"
              maxLength={2000}
              rows={2}
              value={criteria}
              onChange={(event) => setCriteria(event.target.value)}
            />
          </label>
          <ScheduleFields preset={preset} tried={tried} onChange={setPreset} />
          {alert}
          <div className="flex justify-end gap-2">
            <button type="button" className="button" onClick={closeForm}>
              Cancel
            </button>
            <button type="submit" className="button button-primary" disabled={disabled}>
              Save and turn on
            </button>
          </div>
        </form>
      ) : (
        alert
      )}
      <ul className="flex flex-col gap-2">
        {rows.map(({ task, routine, state }) => (
          <li
            key={task.id}
            className="flex flex-wrap items-start gap-3 rounded-row border border-edge-subtle bg-background p-3 text-caption text-ink-secondary"
          >
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <p className="text-body-s font-medium wrap-anywhere text-ink">{task.goal}</p>
              <p>
                {nameOf(task.ownerBotId)} · {scheduleLine(routine)} · {goalStateLines[state]}
              </p>
              {task.doneWhen && <p>Done when {task.doneWhen}</p>}
              <p>
                {nextDueLine(routine)} · Last progress{" "}
                {task.progressAt ? shortTime(task.progressAt) : "none yet"}
              </p>
            </div>
            {state !== "closed" && (
              <div className="flex gap-2">
                {state !== "awaiting_approval" && (
                  <button
                    type="button"
                    className="button button-sm button-outline"
                    disabled={disabled}
                    onClick={() =>
                      void send({
                        type: "update-goal",
                        goalId: task.id,
                        status: state === "active" ? "paused" : "active",
                      })
                    }
                  >
                    {state === "active" ? "Pause" : "Resume"}
                  </button>
                )}
                <button
                  type="button"
                  className="button button-sm button-outline"
                  disabled={disabled}
                  onClick={() =>
                    void send({ type: "update-goal", goalId: task.id, status: "done" })
                  }
                >
                  Close
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Card({
  task,
  blocked,
  nameOf,
}: {
  task: Task;
  blocked: boolean;
  nameOf: (id: string) => string;
}) {
  const summary = task.outcome?.summary;
  return (
    <li className="flex flex-col gap-1 rounded-row border border-edge-subtle bg-background p-3 text-caption text-ink-secondary">
      <p className="text-body-s font-medium text-ink">{task.goal.split("\n")[0]}</p>
      <p>
        {nameOf(task.ownerBotId)} ← {nameOf(task.requesterBotId)}
        {task.origin !== "human" && ` · ${task.origin}`}
      </p>
      {task.doneWhen && <p>Done when {task.doneWhen}</p>}
      {task.progressAt && <p>Last progress {shortTime(task.progressAt)}</p>}
      {blocked && <p>Blocked by {task.blockedBy.length}</p>}
      {summary && <p>{summary.length > 200 ? `${summary.slice(0, 200)}…` : summary}</p>}
    </li>
  );
}

export function BoardPage({ connection }: { connection: ConnectionState }) {
  const { bots, tasks, routines } = connection.chat;
  const goals = goalRows(tasks, routines);
  const work = tasks.filter((task) => !goals.some((goal) => goal.task === task));
  const columns = boardColumns(work);
  const nameOf = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "Unknown bot";

  return (
    <main className="flex h-dvh flex-col bg-background text-ink">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-edge-subtle px-6 max-md:px-3">
        <Link to="/" className="button button-sm button-outline">
          <ArrowLeft {...iconProps} />
          Back to chats
        </Link>
        <h2 className="text-title-s font-semibold">Board</h2>
      </header>
      <div className="shrink-0 border-b border-edge-subtle p-6 max-md:p-3">
        <Goals
          rows={goals}
          bots={bots.filter(({ archivedAt }) => !archivedAt)}
          connected={connection.status === "connected"}
          nameOf={nameOf}
        />
      </div>
      {work.length === 0 ? (
        <div className="m-auto flex flex-col items-center gap-4 p-6 text-center">
          <span className="flex size-12 items-center justify-center rounded-full bg-sidebar">
            <ListTodo {...iconProps} size={24} />
          </span>
          <p className="text-body-s text-ink-secondary">No work in progress.</p>
        </div>
      ) : (
        <div className="scroller grid min-h-0 flex-1 gap-4 overflow-y-auto p-6 max-md:p-3 md:grid-cols-5">
          {Object.entries(boardColumnNames).map(([key, title]) => {
            const column = columns[key as keyof typeof columns];
            return (
              <section key={key} aria-label={title} className="flex min-w-0 flex-col gap-2">
                <h3 className="text-label font-medium text-ink-secondary">
                  {title} · {column.length}
                </h3>
                <ul className="flex flex-col gap-2">
                  {column.map((task) => (
                    <Card key={task.id} task={task} blocked={key === "blocked"} nameOf={nameOf} />
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </main>
  );
}
