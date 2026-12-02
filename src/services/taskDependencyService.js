import Task from "../models/Task.js";

/* =========================================================
   Dependency: "finish all subtasks before Review"
   A task with requireSubtasksDone can only go to Review / Completed once every one of its
   subtasks is completed — the quick subtasks inside it AND the full subtasks under it
   (Task7.1, Task7.2…). A shared subtask (one copy per person) is done when every copy is done.
========================================================= */

const GATED = ["Review", "Completed"];

/** { done, total } of a task's subtasks (both kinds). */
export const subtaskProgress = async (task) => {
  const quick = task.subtasks || [];
  let total = quick.length;
  let done = quick.filter((s) => s.completed).length;

  const childFilter = task.taskGroupId
    ? { $or: [{ parentTask: task._id }, { parentGroupId: task.taskGroupId }] }
    : { parentTask: task._id };
  const children = await Task.find({ ...childFilter, isTaskBank: { $ne: true } })
    .select("status taskGroupId")
    .lean();
  // copies of one shared subtask count once — done when all its copies are done
  const units = new Map();
  children.forEach((c) => {
    const key = String(c.taskGroupId || c._id);
    units.set(key, (units.get(key) ?? true) && c.status === "Completed");
  });
  total += units.size;
  done += [...units.values()].filter(Boolean).length;
  return { done, total };
};

/**
 * Message to show when this status change must wait for the subtasks, or null when it may go ahead.
 * Moving back (Review → In Progress, reopening) is never blocked.
 */
export const dependencyBlock = async (task, nextStatus) => {
  if (!task.requireSubtasksDone || !GATED.includes(nextStatus) || GATED.includes(task.status)) return null;
  const { done, total } = await subtaskProgress(task);
  if (!total || done >= total) return null;
  const left = total - done;
  return `This task depends on its subtasks: finish all ${total} subtask${total === 1 ? "" : "s"} first (${done} done, ${left} left), then send it for ${nextStatus === "Completed" ? "completion" : "Review"}.`;
};
