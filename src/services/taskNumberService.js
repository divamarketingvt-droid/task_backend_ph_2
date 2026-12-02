import Counter from "../models/Counter.js";

/* =========================================================
   Task numbers (shown next to the department reference ID)
   Every task in an organization gets the next number: Task1, Task2, Task3…
   Its subtasks continue from it: Task1.1, Task1.2…
   Copies of one shared task (several assignees) carry the same task number.
   Numbers go up atomically, so two tasks created at once never share one.
========================================================= */

const taskKey = (orgId) => `taskno:${orgId || "none"}`;
const subtaskKey = (orgId, taskNo) => `subtaskno:${orgId || "none"}:${taskNo}`;

export const taskCode = (taskNo) => (taskNo ? `Task${taskNo}` : "");
export const subtaskCode = (taskNo, no) => (taskNo && no ? `Task${taskNo}.${no}` : "");

/** Next task number in this organization (reserves it). */
export const nextTaskNo = async (orgId) => {
  const counter = await Counter.findOneAndUpdate({ key: taskKey(orgId) }, { $inc: { seq: 1 } }, { upsert: true, new: true });
  return counter.seq;
};

/** Reserves `count` subtask numbers under one task; returns the first. */
export const reserveSubtaskNos = async (orgId, taskNo, count = 1) => {
  if (!taskNo || count < 1) return null;
  const counter = await Counter.findOneAndUpdate(
    { key: subtaskKey(orgId, taskNo) },
    { $inc: { seq: count } },
    { upsert: true, new: true }
  );
  return counter.seq - count + 1;
};

/** Gives every subtask in the list that has no number yet the next one (in place). */
export const numberSubtasks = async (orgId, taskNo, subtasks = []) => {
  const missing = subtasks.filter((s) => !s.no);
  if (!taskNo || !missing.length) return subtasks;
  let next = await reserveSubtaskNos(orgId, taskNo, missing.length);
  for (const s of missing) s.no = next++;
  return subtasks;
};

/** Task number + numbered subtasks for a new task (use once, then share across its copies). */
export const numberNewTask = async (orgId, subtasks = []) => {
  const taskNo = await nextTaskNo(orgId);
  await numberSubtasks(orgId, taskNo, subtasks);
  return taskNo;
};

/** "Task12" → { taskNo: 12 }, "task12.3" → { taskNo: 12, subNo: 3 }; null if it isn't a task code. */
export const parseTaskCode = (text) => {
  const m = String(text || "").trim().match(/^#?task\s*-?\s*(\d+)(?:\.(\d+))?$/i);
  return m ? { taskNo: Number(m[1]), subNo: m[2] ? Number(m[2]) : null } : null;
};
