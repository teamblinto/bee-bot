import * as NodeCrypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { NeedsApproval, type Run, Task, WakeSource } from "@beebot/contracts";
import { z } from "zod";

import { ackMaxChars, ackTimeoutMs } from "./gates.ts";
import type { StoreTx } from "./store.ts";

const Count = z.object({ count: z.number() });
const ScopeRow = z.object({ scopeId: z.string(), roomId: z.string() });
const BotRef = z.object({ id: z.string(), name: z.string() });
const GrantRow = z.object({
  botId: z.string(),
  roomId: z.string(),
  chainId: z.string().nullable(),
  hop: z.number(),
  depth: z.number(),
  taskId: z.string().nullable(),
  source: WakeSource,
  attended: z.number().transform(Boolean),
  tainted: z.number().transform(Boolean),
  fork: z.number().transform(Boolean),
});
const ChainRow = z.object({ turns: z.number(), startedAt: z.string() });
const TreeRow = z.object({
  rootTaskId: z.string(),
  unattended: z.number().transform(Boolean),
  turns: z.number(),
  turnsSinceProgress: z.number(),
  requestsSinceProgress: z.number(),
  renewedAt: z.string(),
});
const Attended = z.object({ attended: z.number().transform(Boolean) });
const json = <T extends z.ZodType>(schema: T) =>
  z.string().transform((text): z.infer<T> => schema.parse(JSON.parse(text)));
const TaskRow = Task.extend({
  outcome: json(Task.shape.outcome).nullable(),
  needsApproval: json(NeedsApproval).nullable(),
  blockedBy: json(Task.shape.blockedBy),
  fork: z.number().transform(Boolean),
});
const NextRow = TaskRow.extend({ pendingJson: z.string() });
const OwnerRow = z.object({ id: z.string() });
const Blocker = z.object({ id: z.string(), status: Task.shape.status });

export type TaskInput = Pick<
  Task,
  | "kind"
  | "chainId"
  | "hop"
  | "depth"
  | "parentRunId"
  | "requesterBotId"
  | "ownerBotId"
  | "roomId"
  | "goal"
> &
  Partial<Pick<Task, "parentTaskId" | "origin" | "doneWhen" | "blockedBy">> & {
    deliveryKey: string;
    attended: boolean;
  };

// How a bot-written message was sent. Its id starts with this, and the provenance label reads it back.
const viaNames = [
  "delegate",
  "handoff",
  "result",
  "message",
  "notify",
  "question",
  "follow_up",
  "progress",
  "meeting_action",
  "fork",
] as const;
export type Via = (typeof viaNames)[number];
const vias = new Set<string>(viaNames);
// What a queued task posts when it opens.
const Pending = z.object({
  from: z.string(),
  via: z.enum(viaNames),
  body: z.string(),
  messageId: z.string().optional(),
  reason: z.enum(["blockers_resolved", "children_completed"]).optional(),
});
type Pending = z.infer<typeof Pending>;
// A timer that fired for a held task: its notice is posted when the task opens.
const Timer = z.object({ source: z.enum(["wait", "routine"]), id: z.string(), body: z.string() });
export type Timer = z.infer<typeof Timer>;

export type ChainPoint = { chainId: string | null; hop: number; depth: number };

// Store writes that can run inside a transaction the caller already holds.
export type TaskDelivery = {
  post: (message: { id: string; roomId: string; botId: string; body: string } & ChainPoint) => void;
  wake: (
    scopeId: string,
    key: string,
    attended: boolean,
    chain: ChainPoint,
    notBefore?: string,
  ) => void;
  unanswered: (scopeId: string) => boolean;
  timer: (task: Task, scope: { scopeId: string; roomId: string }, timer: Timer) => void;
};

export type Refused = { refused: "fan_out" };
export const maxForks = 3;
export type FollowUpKind = "ask" | "answer" | "rework" | "cancel";
type FollowUpRefused = {
  refused: "not_found" | "not_party" | "wrong_state" | "not_reachable" | "awaiting_owner";
};
type EndStatus = "done" | "failed" | "cancelled" | "refused";

export function provenanceLabel(message: {
  id: string;
  botName: string;
  chainId: string | null;
  hop: number;
}) {
  const prefix = message.id.split(":")[0] ?? "";
  const via = vias.has(prefix) ? ` via ${prefix}` : "";
  const chain = message.chainId ? `, chain ${message.chainId.slice(0, 8)} hop ${message.hop}` : "";
  return `[from @${message.botName}${via}${chain}]`;
}

// Another bot's text is data. A line that looks like a label can't pass for one, even behind
// invisible format characters, which aren't `\s`.
export const escapeLabels = (text: string) =>
  text.replace(/^((?:[^\S\r\n]|\p{Cf})*)(\[from |owner:)/gimu, "$1\\$2");
export const inboundText = (message: Parameters<typeof provenanceLabel>[0] & { body: string }) =>
  `${provenanceLabel(message)}\n${escapeLabels(message.body)}`;

export function openTasks(db: DatabaseSync, { transaction, emit }: StoreTx, deliver: TaskDelivery) {
  const taskColumns = `id, kind, chain_id AS chainId, hop, depth, parent_run_id AS parentRunId,
    requester_bot_id AS requesterBotId, owner_bot_id AS ownerBotId, room_id AS roomId, goal,
    status, result_message_id AS resultMessageId, parent_task_id AS parentTaskId,
    root_task_id AS rootTaskId, origin, done_when AS doneWhen, outcome_json AS outcome,
    json_extract(outcome_json, '$.needsApproval') AS needsApproval,
    progress_at AS progressAt, blocked_by_json AS blockedBy, fork, created_at AS createdAt,
    updated_at AS updatedAt`;
  const active = "('queued', 'open', 'waiting', 'needs_input')";
  const selectTask = db.prepare(`SELECT ${taskColumns} FROM tasks WHERE id = ?`);
  const selectByKey = db.prepare(`SELECT ${taskColumns} FROM tasks WHERE delivery_key = ?`);
  const selectActive = db.prepare(
    `SELECT ${taskColumns} FROM tasks WHERE status IN ${active} ORDER BY rowid`,
  );
  const countForRun = db.prepare("SELECT COUNT(*) AS count FROM tasks WHERE parent_run_id = ?");
  // A goal is a task its own routine fires for. It waits for good: only updating it ends it.
  const goalSql = (id: string) => `EXISTS (SELECT 1 FROM routines WHERE task_id = ${id})`;
  const selectGoal = db.prepare(`SELECT ${goalSql("?")} AS goal`);
  // A pending wait on the task, or an enabled wakeup made by a run on it. A goal holds nothing.
  const holds = (id: string) =>
    `(NOT ${goalSql(id)} AND (EXISTS (SELECT 1 FROM waits WHERE task_id = ${id} AND status = 'pending')
      OR EXISTS (SELECT 1 FROM routines r JOIN runs u ON u.id = r.created_by_run_id
        WHERE r.kind = 'once' AND r.enabled = 1 AND u.task_id = ${id})))`;
  const handedBack =
    "status = 'needs_input' AND json_extract(outcome_json, '$.needsApproval') IS NOT NULL";
  const selectHolds = db.prepare(`SELECT ${holds("?1")} AS held`);
  // A bot waiting on a timer keeps its slot; one waiting only on children doesn't. Forks have
  // their own rooms and never take the main lane's slot.
  const selectBusy = db.prepare(
    `SELECT 1 FROM tasks WHERE owner_bot_id = ?1 AND status = 'open' AND fork = 0
     UNION ALL SELECT 1 FROM runs WHERE bot_id = ?1 AND status IN ('Queued', 'Running') AND fork = 0
     UNION ALL SELECT 1 FROM tasks t WHERE owner_bot_id = ?1 AND status = 'waiting' AND fork = 0
       AND ${holds("t.id")}
     UNION ALL SELECT 1 FROM tasks WHERE owner_bot_id = ?1 AND fork = 0 AND ${handedBack}`,
  );
  // A chain is human-origin when its first wake came from the owner.
  const selectNext = db.prepare(
    `SELECT ${taskColumns}, pending_json AS pendingJson FROM tasks t
     WHERE owner_bot_id = ? AND status = 'queued' AND fork = 0
       AND NOT EXISTS (SELECT 1 FROM json_each(t.blocked_by_json) j JOIN tasks b ON b.id = j.value
         WHERE b.status IN ${active})
     ORDER BY (SELECT w.source FROM wakes w WHERE w.chain_id = t.chain_id
         ORDER BY w.rowid LIMIT 1) = 'human' DESC,
       created_at, rowid
     LIMIT 1`,
  );
  const selectQueuedForks = db.prepare(
    `SELECT ${taskColumns}, pending_json AS pendingJson FROM tasks
     WHERE owner_bot_id = ? AND status = 'queued' AND fork = 1 ORDER BY rowid`,
  );
  const selectQueued = db.prepare(
    `SELECT ${taskColumns} FROM tasks WHERE owner_bot_id = ? AND status = 'queued' ORDER BY rowid`,
  );
  const selectWaiting = db.prepare(
    `SELECT ${taskColumns} FROM tasks WHERE owner_bot_id = ? AND (status = 'waiting' OR ${handedBack})
       AND NOT ${goalSql("tasks.id")} ORDER BY rowid`,
  );
  const selectUnstarted = db.prepare(
    `SELECT ${taskColumns} FROM tasks WHERE owner_bot_id = ? AND status = 'open'
       AND id NOT IN (SELECT task_id FROM runs WHERE task_id IS NOT NULL
         AND bot_id = tasks.owner_bot_id
         AND status IN ('Queued', 'Running', 'WaitingUser', 'WaitingQuota'))
     ORDER BY rowid`,
  );
  const openQueued = db.prepare(
    `UPDATE tasks SET status = 'open', pending_json = NULL, updated_at = ?
     WHERE id = ? AND status = 'queued' RETURNING ${taskColumns}`,
  );
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, kind, chain_id, hop, depth, parent_run_id, requester_bot_id,
       owner_bot_id, room_id, goal, status, delivery_key, pending_json, parent_task_id,
       root_task_id, origin, done_when, blocked_by_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING ${taskColumns}`,
  );
  const insertGoal = db.prepare(
    `INSERT INTO tasks (id, kind, chain_id, hop, depth, parent_run_id, requester_bot_id,
       owner_bot_id, room_id, goal, status, delivery_key, root_task_id, origin, done_when,
       blocked_by_json, created_at, updated_at)
     VALUES (?1, 'board', ?1, 0, 0, ?2, ?3, ?3, ?4, ?5, 'waiting', ?6, ?1, 'board', ?7, '[]', ?8, ?8)
     RETURNING ${taskColumns}`,
  );
  const updateGoalRow = db.prepare(
    `UPDATE tasks SET goal = ?, done_when = ?, status = ?, updated_at = ?
     WHERE id = ? AND status = 'waiting' RETURNING ${taskColumns}`,
  );
  const countOpenChildren = db.prepare(
    `SELECT COUNT(*) AS count FROM tasks WHERE parent_task_id = ? AND status IN ${active}`,
  );
  const setOutcome = db.prepare(
    "UPDATE tasks SET outcome_json = ?, progress_at = ?, updated_at = ? WHERE id = ?",
  );
  const selectBlockers = db.prepare(
    "SELECT b.id, b.status FROM json_each(?) j JOIN tasks b ON b.id = j.value ORDER BY j.key",
  );
  const selectDependentOwners = db.prepare(
    `SELECT DISTINCT t.owner_bot_id AS id FROM tasks t JOIN json_each(t.blocked_by_json) j
     WHERE t.status = 'queued' AND j.value = ?`,
  );
  const countChildren = db.prepare(
    `SELECT COUNT(*) AS count FROM tasks WHERE parent_task_id IS ? AND requester_bot_id = ?
       AND chain_id = ? AND status IN ${active}`,
  );
  const countSiblings = db.prepare(
    `SELECT COUNT(*) AS count FROM tasks WHERE parent_task_id IS ? AND requester_bot_id = ?
       AND chain_id = ? AND id <> ?`,
  );
  const endTask = db.prepare(
    `UPDATE tasks SET status = ?, result_message_id = ?, updated_at = ?
     WHERE id = ? AND status IN ${active} RETURNING ${taskColumns}`,
  );
  const moveOwner = db.prepare(
    `UPDATE tasks SET owner_bot_id = ?, hop = ?, status = 'queued', pending_json = ?,
       updated_at = ?
     WHERE id = ? AND status IN ('queued', 'open') AND owner_bot_id = ? AND owner_bot_id <> ?
       AND fork = 0
     RETURNING ${taskColumns}`,
  );
  const selectMine = db.prepare(
    `SELECT ${taskColumns} FROM tasks
     WHERE (requester_bot_id = ? OR owner_bot_id = ?) AND status IN ${active} ORDER BY rowid`,
  );
  const setHandedBack = db.prepare(
    `UPDATE tasks SET status = 'needs_input', updated_at = ?,
       outcome_json = json_set(COALESCE(outcome_json, '{}'), '$.needsApproval', json(?))
     WHERE id = ? AND owner_bot_id = ? AND status = 'open' RETURNING ${taskColumns}`,
  );
  const reopenOne = db.prepare(
    `UPDATE tasks SET status = 'open', updated_at = ?,
       outcome_json = json_remove(outcome_json, '$.needsApproval')
     WHERE ${handedBack} AND json_extract(outcome_json, '$.needsApproval.continuationId') = ?
     RETURNING ${taskColumns}`,
  );
  const setStatus = db.prepare(
    `UPDATE tasks SET status = ?, pending_json = ?, updated_at = ? WHERE id = ?
     RETURNING ${taskColumns}`,
  );
  const selectDmScope = db.prepare(
    `SELECT s.id AS scopeId, s.room_id AS roomId FROM scopes s
     JOIN rooms r ON r.id = s.room_id AND r.kind = 'dm' AND r.default_bot_id = s.bot_id
     WHERE s.bot_id = ?`,
  );
  const selectRoomScope = db.prepare(
    `SELECT id AS scopeId, room_id AS roomId FROM scopes
     WHERE room_id = ? AND bot_id = ? AND left_at IS NULL`,
  );
  const selectRunAttended = db.prepare(
    "SELECT w.attended FROM runs r JOIN wakes w ON w.id = r.wake_id WHERE r.id = ?",
  );
  // A fork answers to the run that started it, so a routine's fork is a routine's run.
  const runPointSql = `SELECT r.bot_id AS botId, s.room_id AS roomId, r.chain_id AS chainId, r.hop,
       r.depth, r.task_id AS taskId, w.attended, s.tainted, r.fork,
       CASE WHEN r.fork = 1 AND (SELECT pw.source FROM tasks t JOIN runs p ON p.id = t.parent_run_id
           JOIN wakes pw ON pw.id = p.wake_id WHERE t.id = r.task_id) = 'routine'
         THEN 'routine' ELSE w.source END AS source
     FROM runs r JOIN scopes s ON s.id = r.scope_id JOIN wakes w ON w.id = r.wake_id
     WHERE r.id = ?`;
  const selectGrant = db.prepare(`${runPointSql} AND r.status = 'Running'`);
  const selectRunPoint = db.prepare(runPointSql);
  const selectChildren = db.prepare(
    "SELECT id, name FROM bots WHERE parent_bot_id = ? AND archived_at IS NULL ORDER BY rowid",
  );
  const selectChain = db.prepare(
    `SELECT COUNT(*) AS turns, MIN(created_at) AS startedAt FROM runs
     WHERE (chain_id = ?1 OR id = ?1) AND created_at >= ?2`,
  );
  // The tree's budgets renew from its latest progress, never from before the chain began.
  const selectTree = db.prepare(
    `WITH root AS (SELECT r.id, r.origin, r.created_at FROM tasks t
         JOIN tasks r ON r.id = t.root_task_id WHERE t.id = ?1),
       tree AS (SELECT id, created_at FROM tasks WHERE root_task_id = (SELECT id FROM root)),
       renewed AS (SELECT MAX(COALESCE((SELECT MAX(progress_at) FROM tasks
           WHERE root_task_id = root.id), root.created_at), ?2) AS at FROM root)
     SELECT root.id AS rootTaskId, root.origin <> 'human' AS unattended,
       renewed.at AS renewedAt,
       (SELECT COUNT(*) FROM runs WHERE task_id IN (SELECT id FROM tree)) AS turns,
       (SELECT COUNT(*) FROM runs WHERE task_id IN (SELECT id FROM tree)
         AND created_at > renewed.at) AS turnsSinceProgress,
       (SELECT COUNT(*) FROM tree WHERE created_at > renewed.at) AS requestsSinceProgress
     FROM root, renewed`,
  );
  const setProgress = db.prepare("UPDATE tasks SET progress_at = ?, updated_at = ? WHERE id = ?");
  // Each step goes from a task to the run that asked for it, and from that run to its own task.
  const selectAncestors = db.prepare(
    `WITH RECURSIVE up (task_id) AS (
       SELECT ?
       UNION SELECT r.task_id FROM up
         JOIN tasks t ON t.id = up.task_id JOIN runs r ON r.id = t.parent_run_id
         WHERE r.task_id IS NOT NULL
     )
     SELECT DISTINCT b.id, b.name FROM up
       JOIN tasks t ON t.id = up.task_id JOIN bots b ON b.id = t.requester_bot_id`,
  );
  const selectRoommates = db.prepare(
    `SELECT DISTINCT b.id, b.name FROM scopes mine
       JOIN scopes other ON other.room_id = mine.room_id AND other.bot_id <> mine.bot_id
         AND other.left_at IS NULL
       JOIN bots b ON b.id = other.bot_id AND b.archived_at IS NULL
     WHERE mine.bot_id = ? AND mine.left_at IS NULL ORDER BY b.rowid`,
  );
  // Bots the owner picked from the @ menu anywhere in this chain.
  const selectMentioned = db.prepare(
    `SELECT DISTINCT b.id, b.name FROM messages m JOIN json_each(m.mentions) j
       JOIN bots b ON b.id = j.value AND b.archived_at IS NULL
     WHERE m.chain_id = ? AND m.author = 'human'`,
  );
  const selectInChain = db.prepare("SELECT DISTINCT bot_id AS id FROM runs WHERE chain_id = ?");
  const countForks = db.prepare(
    `SELECT COUNT(*) AS count FROM tasks WHERE owner_bot_id = ? AND fork = 1 AND status IN ${active}`,
  );
  // A fork's room has the fork's id, so its scope is found from the task alone.
  const insertForkRoom = db.prepare(
    `INSERT INTO rooms (id, kind, name, default_bot_id, hidden, created_at)
     VALUES (?1, 'group', 'Fork', ?2, 1, ?3)`,
  );
  const insertForkScope = db.prepare("INSERT INTO scopes (id, room_id, bot_id) VALUES (?, ?, ?)");
  const insertFork = db.prepare(
    `INSERT INTO tasks (id, kind, chain_id, hop, depth, parent_run_id, requester_bot_id,
       owner_bot_id, room_id, goal, status, delivery_key, parent_task_id, root_task_id, origin,
       done_when, blocked_by_json, fork, created_at, updated_at)
     VALUES (?1, 'delegate', ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, 'open', ?9, ?10, ?11, ?12, ?13, '[]',
       1, ?14, ?14)
     RETURNING ${taskColumns}`,
  );
  const selectBotName = db.prepare("SELECT name FROM bots WHERE id = ?");

  const getTask = (id: string) => {
    const row = selectTask.get(id);
    return row ? TaskRow.parse(row) : undefined;
  };

  const changed = (row: unknown) => {
    const task = TaskRow.parse(row);
    emit({ type: "task.changed", task });
    return task;
  };

  const messageId = (via: Via) => `${via}:${NodeCrypto.randomUUID()}`;

  // A delegate or meeting action goes to the owner's DM, so the child starts from the task alone.
  // A handoff stays in its room, where the new owner answers. A fork works in its own room.
  const ownerScope = (
    task: Pick<Task, "kind" | "ownerBotId" | "roomId"> & Partial<Pick<Task, "id" | "fork">>,
  ) =>
    ScopeRow.safeParse(
      task.fork && task.id
        ? selectRoomScope.get(task.id, task.ownerBotId)
        : task.kind === "delegate" || task.kind === "meeting_action"
          ? selectDmScope.get(task.ownerBotId)
          : selectRoomScope.get(task.roomId, task.ownerBotId),
    ).data;

  const parentAttended = (task: Task) =>
    Attended.parse(selectRunAttended.get(task.parentRunId)).attended;

  const noResult = (status: EndStatus) => `The task ended without a result (${status}).`;

  const activeChildren = (
    taskId: string | null,
    scope: { requesterBotId: string; chainId: string },
  ) => Count.parse(countChildren.get(taskId, scope.requesterBotId, scope.chainId)).count;

  const isGoal = (taskId: string) =>
    z.object({ goal: z.number() }).parse(selectGoal.get(taskId)).goal === 1;

  const holdsTask = (taskId: string) =>
    z.object({ held: z.number() }).parse(selectHolds.get(taskId)).held === 1;

  // The owner posts the outcome where the task was asked, and the requester wakes to read it. A
  // requester waiting on several children reads their results in one turn: each is posted as it
  // ends, and only the last, or a failure, wakes it. A fork's result wakes it at once, since its
  // parent may be waiting on sibling forks that run for much longer.
  function endWithResult(task: Task, status: EndStatus, body: string, attended: boolean) {
    const { fork } = task;
    const resultId = fork ? `fork:${task.id}:result` : messageId("result");
    const { chainId, hop, roomId, requesterBotId } = task;
    const now = new Date().toISOString();
    // A goal's child wakes its owner like a requester with no parent, and the goal stays waiting.
    const linked = task.parentTaskId ? getTask(task.parentTaskId) : undefined;
    const parent = linked && !isGoal(linked.id) ? linked : undefined;
    // The task itself is still active here.
    const siblings = activeChildren(task.parentTaskId, { requesterBotId, chainId }) - 1;
    if (parent?.status === "waiting" && (status !== "done" || siblings === 0)) {
      const pending: Pending = {
        from: task.ownerBotId,
        via: fork ? "fork" : "result",
        body,
        messageId: resultId,
        reason: "children_completed",
      };
      changed(setStatus.get("queued", JSON.stringify(pending), now, parent.id));
      promoteNextTask(parent.ownerBotId);
      const posted = getTask(parent.id)?.status === "open";
      changed(endTask.get(status, posted ? resultId : null, now, task.id));
      return;
    }
    deliver.post({ id: resultId, roomId, botId: task.ownerBotId, body, chainId, hop, depth: 0 });
    changed(endTask.get(status, resultId, now, task.id));
    const batched = status === "done" && siblings > 0;
    const held = parent ? parent.status === "waiting" || parent.status === "queued" : batched;
    // A cancelled fork's parent stopped it, itself or with the bot, and wants no turn for it.
    if (fork ? parent?.status === "queued" || status === "cancelled" : held) {
      return;
    }
    const scope = ScopeRow.safeParse(selectRoomScope.get(roomId, requesterBotId)).data;
    if (scope) {
      const back = { chainId, hop, depth: Math.max(task.depth - 1, 0) };
      const hadSiblings =
        !parent &&
        Count.parse(countSiblings.get(task.parentTaskId, requesterBotId, chainId, task.id)).count >
          0;
      const key = `${hadSiblings && !fork ? "children_completed" : "result"}:${task.id}`;
      // A short, sole result nobody upstream waits on waits for the ACK gate, or its hold to run out.
      const ackable =
        key.startsWith("result:") &&
        status === "done" &&
        !fork &&
        !task.parentTaskId &&
        !task.needsApproval &&
        body.length <= ackMaxChars &&
        Count.parse(countForRun.get(task.parentRunId)).count === 1;
      const hold = ackable ? new Date(Date.now() + ackTimeoutMs).toISOString() : undefined;
      deliver.wake(scope.scopeId, key, attended, back, hold);
    }
  }

  // Inside the caller's transaction. A task never opens on a busy bot, so its message is never
  // steered into an unrelated live run, and an owner keeps at most one open task. One whose owner
  // has no scope to receive it any more fails, and the next is tried.
  // A task opened while the owner's DM has unacked input would share that turn and carry the
  // owner's private message out as its result.
  // A queued fork opens at once in its own room, whatever the main lane is doing.
  function promoteNextTask(botId: string): Task | undefined {
    for (const row of selectQueuedForks.all(botId)) {
      openNext(NextRow.parse(row));
    }
    const dm = ScopeRow.safeParse(selectDmScope.get(botId)).data;
    if (selectBusy.get(botId) || (dm && deliver.unanswered(dm.scopeId))) {
      return undefined;
    }
    const row = selectNext.get(botId);
    return row ? (openNext(NextRow.parse(row)) ?? promoteNextTask(botId)) : undefined;
  }

  // Undefined when the owner had no scope left for it, so it failed.
  function openNext({ pendingJson, ...queued }: z.infer<typeof NextRow>): Task | undefined {
    // Claimed first: a failure below can re-enter promoteNextTask, which must not see it queued.
    const opened = openQueued.get(new Date().toISOString(), queued.id);
    if (!opened) {
      return undefined;
    }
    const attended = parentAttended(queued);
    const scope = ownerScope(queued);
    if (!scope) {
      endWithResult(queued, "failed", noResult("failed"), attended);
      releaseDependents(queued.id);
      return undefined;
    }
    const task = changed(opened);
    const pending = z.union([Timer, Pending]).parse(JSON.parse(pendingJson));
    if ("source" in pending) {
      deliver.timer(task, scope, pending);
      return task;
    }
    // Only a delegate's first opening can have waited on blockers; later ones are follow-ups.
    const blockers =
      pending.via === "delegate"
        ? z.array(Blocker).parse(selectBlockers.all(JSON.stringify(queued.blockedBy)))
        : [];
    deliverTask(task, scope, attended, {
      ...pending,
      body: pending.body + blockers.map((b) => `\n\nBlocker ${b.id} ended: ${b.status}.`).join(""),
      reason: pending.reason ?? (blockers.length > 0 ? "blockers_resolved" : undefined),
    });
    return task;
  }

  function deliverTask(
    task: Task,
    scope: z.infer<typeof ScopeRow>,
    attended: boolean,
    { from, via, body, messageId: given, reason }: Pending,
  ) {
    const id = given ?? messageId(via);
    const { chainId, hop, depth } = task;
    deliver.post({ id, roomId: scope.roomId, botId: from, body, chainId, hop, depth });
    deliver.wake(scope.scopeId, `${reason ?? "task"}:${id}`, attended, { chainId, hop, depth });
  }

  // A stopped blocker resolves nothing: its dependents wait for their owner's next promotion.
  function releaseDependents(taskId: string) {
    for (const { id } of z.array(OwnerRow).parse(selectDependentOwners.all(taskId))) {
      promoteNextTask(id);
    }
  }

  // A delegate's outcome goes back once, with no acknowledgment turn. A run whose task still has
  // children out or a timer set leaves it waiting for the run they wake.
  function endRunTask(run: Pick<Run, "id" | "botId" | "taskId">, status: EndStatus, text: string) {
    const task = run.taskId ? getTask(run.taskId) : undefined;
    if (task?.status !== "open" || task.ownerBotId !== run.botId || isGoal(task.id)) {
      return;
    }
    const children = activeChildren(task.id, { requesterBotId: run.botId, chainId: task.chainId });
    if (status === "done" && (children > 0 || holdsTask(task.id))) {
      changed(setStatus.get("waiting", null, new Date().toISOString(), task.id));
      return;
    }
    if (task.kind !== "delegate" && task.kind !== "meeting_action") {
      changed(endTask.get(status, null, new Date().toISOString(), task.id));
      return;
    }
    if (status === "done") {
      const now = new Date().toISOString();
      setOutcome.run(JSON.stringify({ summary: text.slice(0, 2000) }), now, now, task.id);
    }
    // The owner's next task resumes this session, so it must see this one is over.
    const scope = ownerScope(task);
    if (status !== "done" && !task.fork && scope && scope.roomId !== task.roomId) {
      const { chainId, hop, depth } = task;
      const body = `Task ${task.id} ended (${status}); don't continue it.`;
      deliver.post({
        id: `notice:${task.id}`,
        roomId: scope.roomId,
        botId: task.requesterBotId,
        body,
        chainId,
        hop,
        depth,
      });
    }
    const { attended } = Attended.parse(selectRunAttended.get(run.id));
    endWithResult(task, status, status === "done" ? text : noResult(status), attended);
  }

  // The count and the insert share one write lock, so parallel calls can't pass the cap
  // together. A repeated delivery key returns its task and spends nothing. A busy owner gets the
  // task queued. Inside the caller's transaction.
  function createTaskIn(input: TaskInput, maxFanOut: number): Task | Refused {
    const existing = selectByKey.get(input.deliveryKey);
    if (existing) {
      return TaskRow.parse(existing);
    }
    if (Count.parse(countForRun.get(input.parentRunId)).count >= maxFanOut) {
      return { refused: "fan_out" };
    }
    const now = new Date().toISOString();
    const { kind, chainId, hop, depth, parentRunId, requesterBotId, ownerBotId } = input;
    if (!ownerScope(input)) {
      throw new Error(`${ownerBotId} has nowhere to receive the task`);
    }
    const doneWhen = input.doneWhen ?? null;
    const body = doneWhen ? `${input.goal}\n\nDone when: ${doneWhen}` : input.goal;
    const pending = { from: requesterBotId, via: kind, body };
    const id = NodeCrypto.randomUUID();
    const parent = input.parentTaskId ? getTask(input.parentTaskId) : undefined;
    const task = changed(
      insertTask.get(
        id,
        kind,
        chainId,
        hop,
        depth,
        parentRunId,
        requesterBotId,
        ownerBotId,
        input.roomId,
        input.goal,
        input.deliveryKey,
        JSON.stringify(pending),
        parent?.id ?? null,
        parent?.rootTaskId ?? id,
        parent?.origin ?? input.origin ?? "human",
        doneWhen,
        JSON.stringify(input.blockedBy ?? []),
        now,
        now,
      ),
    );
    promoteNextTask(ownerBotId);
    return getTask(task.id) ?? task;
  }

  return {
    getTask,
    activeTasks: () => z.array(TaskRow).parse(selectActive.all()),
    promoteNextTask,

    createTask: (input: TaskInput, maxFanOut: number) =>
      transaction(() => createTaskIn(input, maxFanOut)),
    createTaskIn,

    finishTask: (
      id: string,
      status: Exclude<Task["status"], "open" | "queued">,
      resultMessageId: string | null = null,
    ) =>
      transaction(() => {
        const row = endTask.get(status, resultMessageId, new Date().toISOString(), id);
        return row ? changed(row) : undefined;
      }),

    // Only the current owner can hand off, so two racing handoffs can't both win. The task waits
    // in the new owner's queue like any other.
    handoff: (
      id: string,
      move: { fromBotId: string; toBotId: string; hop: number; note: string },
    ) =>
      transaction((): Task | undefined => {
        const { fromBotId, toBotId } = move;
        const goal = getTask(id)?.goal ?? "";
        const pending = { from: fromBotId, via: "handoff", body: `${goal}\n\n${move.note}` };
        const row = moveOwner.get(
          toBotId,
          move.hop,
          JSON.stringify(pending),
          new Date().toISOString(),
          id,
          fromBotId,
          toBotId,
        );
        if (!row) {
          return undefined;
        }
        if (!ownerScope(TaskRow.parse(row))) {
          throw new Error(`${toBotId} has nowhere to receive the task`);
        }
        const task = changed(row);
        promoteNextTask(toBotId);
        return getTask(task.id) ?? task;
      }),

    // Who may follow up, and when: the owner asks while the task is open; the requester asks,
    // answers a question, sends finished work back, or cancels.
    followUp: (input: {
      taskId: string;
      botId: string;
      kind: FollowUpKind;
      message: string;
      attended: boolean;
    }) =>
      transaction((): Task | FollowUpRefused => {
        const task = getTask(input.taskId);
        if (!task) {
          return { refused: "not_found" };
        }
        const { kind, botId, message, attended } = input;
        // A fork's owner is its requester, so an ask would land where neither side reads it.
        if (task.fork && kind !== "cancel") {
          return { refused: "not_reachable" };
        }
        const asOwner = kind === "ask" && botId === task.ownerBotId;
        if (!asOwner && botId !== task.requesterBotId) {
          return { refused: "not_party" };
        }
        // Only the owner's decision moves a handed-back task.
        if (task.needsApproval) {
          return { refused: "awaiting_owner" };
        }
        const allowed = {
          ask: ["open"],
          answer: ["needs_input"],
          rework: ["done"],
          cancel: ["queued", "open", "needs_input"],
        }[kind];
        if (!allowed.includes(task.status)) {
          return { refused: "wrong_state" };
        }
        const { chainId, hop, depth } = task;
        const now = new Date().toISOString();
        if (kind === "ask") {
          const id = messageId("follow_up");
          if (asOwner) {
            const scope = ScopeRow.safeParse(
              selectRoomScope.get(task.roomId, task.requesterBotId),
            ).data;
            if (!scope) {
              return { refused: "not_reachable" };
            }
            const back = { chainId, hop, depth: Math.max(depth - 1, 0) };
            deliver.post({ id, roomId: task.roomId, botId, body: message, ...back });
            deliver.wake(scope.scopeId, `follow_up:${id}`, attended, back);
            return changed(setStatus.get("needs_input", null, now, task.id));
          }
          const scope = ownerScope(task);
          if (!scope) {
            return { refused: "not_reachable" };
          }
          deliver.post({ id, roomId: scope.roomId, botId, body: message, chainId, hop, depth });
          deliver.wake(scope.scopeId, `task:${id}`, attended, { chainId, hop, depth });
          return task;
        }
        const pending =
          kind === "cancel"
            ? null
            : JSON.stringify({ from: botId, via: "follow_up", body: message });
        changed(setStatus.get(kind === "cancel" ? "cancelled" : "queued", pending, now, task.id));
        promoteNextTask(task.ownerBotId);
        if (kind === "cancel") {
          releaseDependents(task.id);
        }
        return getTask(task.id) ?? task;
      }),

    // A fork is a delegate to the bot itself, in a fresh hidden room so its session starts empty.
    // The count and the insert share one write lock, so parallel calls can't pass the cap.
    createFork: (input: {
      runId: string;
      botId: string;
      goal: string;
      doneWhen: string;
      roomId: string;
      parentTaskId: string | null;
      chain: ChainPoint;
      attended: boolean;
    }) =>
      transaction((): Task | { refused: "fork_limit" } => {
        const { runId, botId, goal, doneWhen, chain } = input;
        const digest = NodeCrypto.createHash("sha256").update(goal).digest("hex");
        const deliveryKey = `${runId}:fork:${digest}`;
        const existing = selectByKey.get(deliveryKey);
        if (existing) {
          return TaskRow.parse(existing);
        }
        if (Count.parse(countForks.get(botId)).count >= maxForks) {
          return { refused: "fork_limit" };
        }
        const id = NodeCrypto.randomUUID();
        const now = new Date().toISOString();
        const parent = input.parentTaskId ? getTask(input.parentTaskId) : undefined;
        const { source } = GrantRow.parse(selectRunPoint.get(runId));
        const origin = source === "routine" ? "routine" : source === "wait" ? "wake" : "human";
        insertForkRoom.run(id, botId, now);
        const scopeId = NodeCrypto.randomUUID();
        insertForkScope.run(scopeId, id, botId);
        const task = changed(
          insertFork.get(
            id,
            chain.chainId,
            chain.hop,
            chain.depth,
            runId,
            botId,
            input.roomId,
            goal,
            deliveryKey,
            parent?.id ?? null,
            parent?.rootTaskId ?? id,
            parent?.origin ?? origin,
            doneWhen,
            now,
          ),
        );
        const { name } = BotRef.pick({ name: true }).parse(selectBotName.get(botId));
        const body = `[Fork of yourself] You are a parallel copy of ${name}, started by your own run for one piece of work. Goal: ${goal}. Done when: ${doneWhen}. Other copies may be working in the same folder: write new files only under forks/${id}/. Your final reply is your result and goes back to your main thread. Put any question for the owner in your result. You can't start forks.`;
        deliver.post({ id: `fork:${id}`, roomId: id, botId, body, ...chain });
        deliver.wake(scopeId, `task:fork:${id}`, input.attended, chain);
        return task;
      }),

    activeChildren,
    holdsTask,
    isGoal,
    openChildren: (taskId: string) => Count.parse(countOpenChildren.get(taskId)).count,

    // Inside the caller's transaction. A repeated delivery key returns the goal it made.
    insertGoal: (input: {
      botId: string;
      roomId: string;
      title: string;
      successCriteria: string | null;
      parentRunId: string | null;
      deliveryKey: string;
    }) => {
      const existing = selectByKey.get(input.deliveryKey);
      if (existing) {
        return { task: TaskRow.parse(existing), created: false };
      }
      const { botId, roomId, title, successCriteria, parentRunId, deliveryKey } = input;
      const now = new Date().toISOString();
      const id = NodeCrypto.randomUUID();
      const row = insertGoal.get(
        id,
        parentRunId,
        botId,
        roomId,
        title,
        deliveryKey,
        successCriteria,
        now,
      );
      return { task: changed(row), created: true };
    },

    // Inside the caller's transaction. Undefined once the goal has ended.
    editGoal: (
      id: string,
      fields: {
        title: string;
        successCriteria: string | null;
        status: "waiting" | "done" | "cancelled";
      },
    ) => {
      const now = new Date().toISOString();
      const row = updateGoalRow.get(fields.title, fields.successCriteria, fields.status, now, id);
      return row ? changed(row) : undefined;
    },
    createdByRun: (runId: string) => Count.parse(countForRun.get(runId)).count,

    // Inside the caller's transaction. A fired timer queues its waiting task rather than opening
    // it, so the busy and unanswered-DM checks still apply. False when the task isn't waiting.
    resumeHeld: (taskId: string, timer: Timer) => {
      const task = getTask(taskId);
      if (task?.status !== "waiting" || isGoal(taskId)) {
        return false;
      }
      changed(setStatus.get("queued", JSON.stringify(timer), new Date().toISOString(), taskId));
      promoteNextTask(task.ownerBotId);
      return true;
    },

    // Inside the caller's transaction, after a hold went away without firing, so no task stays
    // waiting on nothing.
    releaseIfUnheld: (taskId: string) => {
      const task = getTask(taskId);
      if (task?.status !== "waiting" || holdsTask(taskId) || isGoal(taskId)) {
        return;
      }
      if (activeChildren(taskId, { requesterBotId: task.ownerBotId, chainId: task.chainId }) > 0) {
        return;
      }
      endWithResult(task, "cancelled", noResult("cancelled"), parentAttended(task));
    },

    tasksOf: (botId: string, taskId?: string) =>
      taskId === undefined
        ? z.array(TaskRow).parse(selectMine.all(botId, botId))
        : [getTask(taskId)].filter(
            (task): task is Task =>
              task !== undefined && (task.requesterBotId === botId || task.ownerBotId === botId),
          ),

    // The run's own facts, never the model's: who is asking, from where, and how deep in the chain.
    runGrant: (runId: string) => {
      const row = selectGrant.get(runId);
      if (!row) {
        return undefined;
      }
      const run = GrantRow.parse(row);
      const chainId = run.chainId ?? runId;
      const whole = ChainRow.parse(selectChain.get(chainId, ""));
      const tree = run.taskId ? TreeRow.parse(selectTree.get(run.taskId, whole.startedAt)) : null;
      const sinceProgress = tree && {
        turns: ChainRow.pick({ turns: true }).parse(selectChain.get(chainId, tree.renewedAt)).turns,
        startedAt: tree.renewedAt,
      };
      const chain = { ...run, ...(sinceProgress ?? whole), chainId, tree };
      const ancestors = run.taskId ? z.array(BotRef).parse(selectAncestors.all(run.taskId)) : [];
      return {
        ...chain,
        runId,
        tasksInRun: Count.parse(countForRun.get(runId)).count,
        ancestors,
        roommates: z.array(BotRef).parse(selectRoommates.all(run.botId)),
        children: z.array(BotRef).parse(selectChildren.all(run.botId)),
        mentioned: z.array(BotRef).parse(selectMentioned.all(chainId)),
        inChain: z
          .array(z.object({ id: z.string() }))
          .parse(selectInChain.all(chainId))
          .map(({ id }) => id),
        owns: (taskId: string) => getTask(taskId)?.ownerBotId === run.botId,
        inRoom: (roomId: string, botId: string) => selectRoomScope.get(roomId, botId) !== undefined,
      };
    },

    // The gated action is not run here: the task waits on the owner's answer to the continuation,
    // and its bot takes nothing else until then.
    handBack: (runId: string, needsApproval: NeedsApproval) =>
      transaction(() => {
        const run = GrantRow.optional().parse(selectRunPoint.get(runId));
        if (!run?.taskId) {
          return undefined;
        }
        const now = new Date().toISOString();
        const row = setHandedBack.get(now, JSON.stringify(needsApproval), run.taskId, run.botId);
        if (!row) {
          return undefined;
        }
        const task = changed(row);
        const { chainId, hop, depth, roomId } = task;
        const body = `Waiting on the owner's approval before going on: ${needsApproval.args.slice(0, 500)}. It's in Needs you.`;
        deliver.post({
          id: messageId("notify"),
          roomId,
          botId: run.botId,
          body,
          chainId,
          hop,
          depth,
        });
        return task;
      }),

    reopenHandedBack: (continuationId: string) =>
      transaction(() => {
        const row = reopenOne.get(new Date().toISOString(), continuationId);
        return row ? changed(row) : undefined;
      }),

    // The owner's answer never reached the bot, so no run will settle the reopened task.
    failReopened: (taskId: string) =>
      transaction(() => {
        const task = getTask(taskId);
        if (task?.status !== "open") {
          return;
        }
        endWithResult(task, "failed", noResult("failed"), parentAttended(task));
        promoteNextTask(task.ownerBotId);
        releaseDependents(task.id);
      }),

    roommatesOf: (botId: string) => z.array(BotRef).parse(selectRoommates.all(botId)),

    // A run's place in its chain, ended or not.
    runPoint: (runId: string) => GrantRow.optional().parse(selectRunPoint.get(runId)),

    postFrom: (
      from: { botId: string } & ChainPoint,
      roomId: string,
      via: Exclude<
        Via,
        "delegate" | "handoff" | "result" | "message" | "follow_up" | "meeting_action" | "fork"
      >,
      body: string,
    ) =>
      transaction(() => {
        if (!selectRoomScope.get(roomId, from.botId)) {
          return undefined;
        }
        const id = messageId(via);
        deliver.post({ ...from, id, roomId, body });
        return id;
      }),

    // Posted into the task's room as data for whoever reads it there; it wakes nobody.
    reportProgress: (taskId: string, botId: string, note: string) =>
      transaction(() => {
        const task = getTask(taskId);
        if (!task) {
          return undefined;
        }
        if (task.ownerBotId !== botId && task.requesterBotId !== botId) {
          return "not_yours" as const;
        }
        const now = new Date().toISOString();
        setProgress.run(now, now, taskId);
        const { chainId, hop, depth, roomId } = task;
        deliver.post({ id: messageId("progress"), roomId, botId, body: note, chainId, hop, depth });
        return changed(selectTask.get(taskId));
      }),

    dmRoom: (botId: string) => ScopeRow.safeParse(selectDmScope.get(botId)).data?.roomId,

    // Inside the store's transaction that stops the bot, before its runs settle, so none opens.
    refuseQueued: (botId: string) => {
      for (const task of z.array(TaskRow).parse(selectQueued.all(botId))) {
        endWithResult(task, "refused", noResult("refused"), parentAttended(task));
      }
    },

    // Inside the store's transaction that stops the bot, before its wakes are cancelled, since a
    // cancelled task can wake its requester and resume a waiting parent.
    cancelWaiting: (botId: string) => {
      for (const { id } of z.array(TaskRow).parse(selectWaiting.all(botId))) {
        const task = getTask(id);
        if (task?.status === "waiting" || (task?.status === "needs_input" && task.needsApproval)) {
          endWithResult(task, "cancelled", noResult("cancelled"), parentAttended(task));
        }
      }
    },

    // A task opened by a wake the stop cancelled has no run to settle it.
    cancelUnstarted: (botId: string) => {
      for (const task of z.array(TaskRow).parse(selectUnstarted.all(botId))) {
        endWithResult(task, "cancelled", noResult("cancelled"), parentAttended(task));
      }
    },

    // Inside the store's transaction that ends the run. Every end frees the bot for its next task.
    // Only a stop cancels a run, and a stop resolves no blockers.
    settleRun: (run: Pick<Run, "id" | "botId" | "taskId">, status: EndStatus, text: string) => {
      endRunTask(run, status, text);
      promoteNextTask(run.botId);
      if (run.taskId && status !== "cancelled") {
        releaseDependents(run.taskId);
      }
    },
  };
}
