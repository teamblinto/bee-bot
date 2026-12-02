import { oneLine } from "./memory.ts";
import { escapeLabels } from "./tasks.ts";

export function responsibilityFrame(input: {
  goalId: string;
  title: string;
  successCriteria: string | null;
  slot: string;
  timezone: string;
  lateMinutes: number;
  progressAt: string | null;
  openChildren: number;
}) {
  const { goalId, title, slot, timezone, lateMinutes } = input;
  return [
    `[Goal check "${oneLine(title)}": scheduled_for ${slot} (${timezone}), late_by ${lateMinutes} minutes, goal_id ${goalId}]`,
    "",
    "This is your scheduled check on a standing goal you own. It has no end; each check moves it a step.",
    `Success criteria: ${escapeLabels(input.successCriteria ?? "none written")}`,
    `Last progress: ${input.progressAt ?? "none yet"}. Open subtasks: ${input.openChildren}.`,
    "Do the next useful step now. When you made real progress, call report_progress with this goal_id. If nothing needs doing, reply with exactly NO_RESPONSE — don't report that you checked.",
  ].join("\n");
}

export function nudgeFrame(
  tasks: Array<{ id: string; goal: string; status: string; lastProgress: string }>,
) {
  return [
    "[Daily check-in] These tasks you own have had no progress for over 24 hours:",
    ...tasks.map(
      (task) =>
        `- ${task.id} "${oneLine(task.goal)}" (${task.status}, last progress ${task.lastProgress})`,
    ),
    "For each: report_progress if you're still on it, follow_up to ask, answer or cancel, or ask_user if you need the owner. If nothing needs doing, reply with exactly NO_RESPONSE.",
  ].join("\n");
}
