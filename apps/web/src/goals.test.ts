import type { Routine, Task } from "@beebot/contracts";
import { expect, it } from "vite-plus/test";

import { goalRows } from "./goals";

const task = (id: string, status: Task["status"]) => ({ id, status }) as Task;
const routine = (id: string, taskId: string | null, fields: Partial<Routine> = {}) =>
  ({ id, taskId, enabled: true, approvedAt: "2026-01-01T00:00:00Z", ...fields }) as Routine;

it("pairs goals with their routines and derives state", () => {
  const goal = task("g", "waiting");
  const plain = task("p", "open");
  const goalRoutine = routine("r1", "g");
  const rows = goalRows([goal, plain], [goalRoutine, routine("r2", null)]);
  expect(rows).toEqual([{ task: goal, routine: goalRoutine, state: "active" }]);

  expect(goalRows([task("g", "done")], [goalRoutine])[0]?.state).toBe("closed");
  expect(goalRows([goal], [routine("r1", "g", { enabled: false })])[0]?.state).toBe("paused");
  expect(
    goalRows([goal], [routine("r1", "g", { enabled: false, approvedAt: null })])[0]?.state,
  ).toBe("awaiting_approval");
});
