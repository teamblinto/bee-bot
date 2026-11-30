import { activeTaskStatuses, type Routine, type Task } from "@beebot/contracts";

const active: readonly string[] = activeTaskStatuses;

function goalState(
  task: Task,
  routine: Routine,
): "active" | "paused" | "awaiting_approval" | "closed" {
  if (!active.includes(task.status)) {
    return "closed";
  }
  if (routine.enabled) {
    return "active";
  }
  return routine.approvedAt === null ? "awaiting_approval" : "paused";
}

export function goalRows(tasks: Task[], routines: Routine[]) {
  return tasks.flatMap((task) => {
    const routine = routines.find(({ taskId }) => taskId === task.id);
    return routine ? [{ task, routine, state: goalState(task, routine) }] : [];
  });
}
