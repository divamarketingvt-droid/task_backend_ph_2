import mongoose from "mongoose";
import Task from "../models/Task.js";
import { generateReferenceId } from "./referenceIdService.js";
import { notifyTaskAssigned, reminderTimeOf } from "./taskNotificationService.js";
import { advanceSpocSteps } from "./spocService.js";

/* =========================================================
   Recurring tasks
   A task of type "recurring" repeats: Daily · Weekly · Monthly · Every 3 months · Every 6 months · Yearly.
   When one is COMPLETED, the next one is created automatically for the same person(s):
     • next start = start + the interval, but never before the day after this one ends
     • the same length (start → end) as this one
     e.g. Daily, 2 → 4 done → 5 → 7 · Weekly 2 → 4 → 9 → 11 · Monthly Nov 2 → 4 → Dec 2 → 4
   Created once per occurrence (recurrence.nextTaskId), so completing / reopening / completing again
   never makes a second copy. Stops after the optional "repeat until" day.
========================================================= */

export const RECURRENCE_STEP = {
  "Every day": { days: 1 },
  "Every week": { days: 7 },
  "Every month": { months: 1 },
  "Every 3 months": { months: 3 },
  "Every 6 months": { months: 6 },
  "Every year": { months: 12 },
};

const DAY = 86400000;
const utcDay = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const addDays = (d, n) => new Date(d.getTime() + n * DAY);
// add months, keeping the day (Jan 31 + 1 month → Feb 28/29)
const addMonths = (d, n) => {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), last)));
};
const step = (d, interval) => {
  const s = RECURRENCE_STEP[interval] || RECURRENCE_STEP["Every week"];
  return s.months ? addMonths(d, s.months) : addDays(d, s.days);
};
const dayKey = (d) => d.toISOString().slice(0, 10);

/** Start / end days of the next occurrence ("YYYY-MM-DD"), from this one's start / end. */
export const nextOccurrenceDates = ({ startDate, dueDate }, interval) => {
  if (!dueDate) return null;
  const end = utcDay(new Date(dueDate));
  const start = startDate ? utcDay(new Date(startDate)) : end;
  const length = Math.max(0, Math.round((end - start) / DAY));
  let nextStart = step(start, interval);
  const dayAfterEnd = addDays(end, 1);
  if (nextStart < dayAfterEnd) nextStart = dayAfterEnd; // never overlaps the one before
  return { startDate: dayKey(nextStart), dueDate: dayKey(addDays(nextStart, length)) };
};

const shiftCustomAt = (customAt, days) => {
  // "YYYY-MM-DDTHH:mm" → same time, `days` later
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(customAt || "");
  if (!m) return null;
  return `${dayKey(addDays(new Date(`${m[1]}T00:00:00.000Z`), days))}T${m[2]}`;
};

/**
 * The just-completed task → its next occurrence (or null when it is not recurring,
 * already has one, has no due date, or the series has ended). Never throws.
 */
export const createNextOccurrence = async (task, actor = null) => {
  try {
    if (!task || task.taskType !== "recurring" || task.isTaskBank || task.status !== "Completed") return null;
    if (task.recurrence?.nextTaskId) return null;
    const dates = nextOccurrenceDates(task, task.recurrenceInterval);
    if (!dates) return null;
    if (task.recurrence?.until && new Date(`${dates.startDate}T00:00:00.000Z`) > utcDay(new Date(task.recurrence.until))) {
      return null; // "repeat until" reached
    }

    // claim this occurrence first, so two quick "Completed" clicks can't create two copies
    const claimId = new mongoose.Types.ObjectId();
    const claimed = await Task.updateOne(
      { _id: task._id, "recurrence.nextTaskId": null },
      { $set: { "recurrence.nextTaskId": claimId } },
      { timestamps: false }
    );
    if (!claimed.modifiedCount) return null;

    // a shared task (one copy per person): every person's next copy shares one new group
    let nextGroupId = null;
    if (task.taskGroupId) {
      await Task.updateMany(
        { taskGroupId: task.taskGroupId, "recurrence.nextGroupId": null },
        { $set: { "recurrence.nextGroupId": new mongoose.Types.ObjectId() } },
        { timestamps: false }
      );
      nextGroupId = (await Task.findOne({ taskGroupId: task.taskGroupId, "recurrence.nextGroupId": { $ne: null } })
        .select("recurrence.nextGroupId")
        .lean())?.recurrence?.nextGroupId;
    }
    // copies of the next shared occurrence share one reference ID / task number
    const sibling = nextGroupId
      ? await Task.findOne({ taskGroupId: nextGroupId }).select("referenceId taskNo").lean()
      : null;

    const shiftDays = Math.round(
      (new Date(`${dates.startDate}T00:00:00.000Z`) - utcDay(new Date(task.startDate || task.dueDate))) / DAY
    );
    const occurrence = (task.recurrence?.occurrence || 1) + 1;
    const spocSteps = (task.spocSteps || []).map((st) => ({ title: st.title, user: st.user, userName: st.userName, status: "locked" }));
    advanceSpocSteps(spocSteps);
    const actorName = actor?.name || "BizBoard";

    const next = await Task.create({
      _id: claimId,
      name: task.name,
      referenceId: sibling?.referenceId || (await generateReferenceId(task.admin_id, task.department)),
      ...(sibling?.taskNo ? { taskNo: sibling.taskNo } : {}),
      description: task.description,
      department: task.department,
      departments: task.departments,
      departmentIds: task.departmentIds,
      admin_id: task.admin_id,
      assignedTo: task.assignedTo,
      assignedBy: task.assignedBy,
      assignedAt: new Date(),
      taskGroupId: nextGroupId,
      startDate: new Date(`${dates.startDate}T00:00:00.000Z`),
      startTime: task.startTime || "",
      dueDate: new Date(`${dates.dueDate}T00:00:00.000Z`),
      dueTime: task.dueTime || "",
      reminders: (task.reminders || [])
        .map((r) => ({ title: r.title, customAt: shiftCustomAt(r.customAt, shiftDays) }))
        .filter((r) => r.customAt)
        .map((r) => ({ ...r, at: reminderTimeOf({}, "custom", r.customAt).at })) // in the task time zone
        .filter((r) => r.at instanceof Date && !Number.isNaN(r.at.getTime())),
      priority: task.priority,
      complexity: task.complexity,
      reward: task.reward,
      taskType: "recurring",
      recurring: true,
      recurrenceInterval: task.recurrenceInterval,
      recurrence: {
        seriesId: task.recurrence?.seriesId || task._id,
        occurrence,
        until: task.recurrence?.until || null,
      },
      attachments: task.attachments,
      // a fresh round: the same steps, nothing ticked yet
      subtasks: (task.subtasks || []).map((st) => ({ title: st.title, assignedTo: st.assignedTo, assignedBy: st.assignedBy, assignedByName: st.assignedByName, assignedAt: new Date() })),
      checklist: (task.checklist || []).map((c) => ({ desc: c.desc, type: c.type, employee: c.employee })),
      customFields: (task.customFields || []).map((f) => {
        const o = f.toObject ? f.toObject() : f;
        return { ...o, value: o.type === "labels" ? [] : o.type === "checkbox" ? false : null };
      }),
      spocSteps,
      requireSubtasksDone: Boolean(task.requireSubtasksDone),
      status: "To Do",
      statusHistory: [
        {
          from: null,
          to: "To Do",
          changedBy: actor?._id || null,
          changedByName: actorName,
          note: `Recurring (${task.recurrenceInterval.toLowerCase()}): #${occurrence} — created when #${task.referenceId || occurrence - 1} was completed`,
        },
      ],
    });
    if (next.assignedTo) notifyTaskAssigned(next._id, task.assignedBy);
    return next;
  } catch (error) {
    console.error("Recurring task: could not create the next one:", error.message);
    // let a later completion try again
    await Task.updateOne({ _id: task._id }, { $set: { "recurrence.nextTaskId": null } }, { timestamps: false }).catch(() => {});
    return null;
  }
};
