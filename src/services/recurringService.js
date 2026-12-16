import mongoose from "mongoose";
import Task from "../models/Task.js";
import { generateReferenceId } from "./referenceIdService.js";
import { notifyTaskAssigned, reminderTimeOf } from "./taskNotificationService.js";
import { advanceSpocSteps } from "./spocService.js";

/* =========================================================
   Recurring tasks
   A task of type "recurring" repeats:
     • fixed: Daily · Weekly · Monthly · Every 3 months · Every 6 months · Yearly
     • "Weekly on days"   — on the chosen week days, e.g. Mon · Wed · Fri
     • "Monthly on dates" — on the chosen dates, e.g. 5th · 20th (31 = the month's last day)
     • "Custom"           — every N days / weeks / months / years; weeks can pick week days,
                            months can pick dates (e.g. every 2 weeks on Tue · Thu)
   When one is COMPLETED, the next one is created automatically for the same person(s):
     • fixed: next start = start + the interval, but never before the day after this one ends
     • rule-based: the first matching day after this one ends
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
export const RULE_INTERVALS = ["Weekly on days", "Monthly on dates", "Custom"];
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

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
const lastDayOfMonth = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
// Monday of d's week (weeks run Monday → Sunday)
const weekStart = (d) => addDays(d, -((d.getUTCDay() + 6) % 7));
const monthsBetween = (a, b) => (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());

const uniqSorted = (list, min, max) =>
  [...new Set((Array.isArray(list) ? list : String(list ?? "").split(","))
    .filter((v) => v !== null && String(v).trim() !== "")
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n >= min && n <= max))].sort((a, b) => a - b);

/**
 * The repeat rule a task is saved with, from the form:
 *   recurrenceWeekdays [0…6] · recurrenceMonthDays [1…31] · recurrenceEvery N · recurrenceUnit day|week|month|year
 * → { rule } (the fields to keep in task.recurrence) or { error }.
 * Fixed intervals ("Every day"…) have no rule: { rule: {} }.
 */
export const parseRecurrenceRule = (interval, body = {}) => {
  if (!RULE_INTERVALS.includes(interval)) return { rule: {} };
  const weekdays = uniqSorted(body.recurrenceWeekdays, 0, 6);
  const monthDays = uniqSorted(body.recurrenceMonthDays, 1, 31);
  if (interval === "Weekly on days") {
    if (!weekdays.length) return { error: "Pick at least one day of the week it repeats on" };
    return { rule: { weekdays, every: 1, unit: "week" } };
  }
  if (interval === "Monthly on dates") {
    if (!monthDays.length) return { error: "Pick at least one date of the month it repeats on" };
    return { rule: { monthDays, every: 1, unit: "month" } };
  }
  // Custom
  const every = Number(body.recurrenceEvery);
  const unit = String(body.recurrenceUnit || "");
  if (!Number.isInteger(every) || every < 1 || every > 365) return { error: "Custom repeat: “every” must be a whole number from 1 to 365" };
  if (!["day", "week", "month", "year"].includes(unit)) return { error: "Custom repeat: choose days, weeks, months or years" };
  return {
    rule: {
      every,
      unit,
      ...(unit === "week" && weekdays.length ? { weekdays } : {}),
      ...(unit === "month" && monthDays.length ? { monthDays } : {}),
    },
  };
};

/** "Mon, Wed" · "5th, 20th" · "every 2 weeks on Tue" — for notes / labels. */
export const describeRecurrence = (interval, r = {}) => {
  const ord = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
  const days = (r.weekdays || []).map((d) => WEEKDAY_NAMES[d]).join(", ");
  const dates = (r.monthDays || []).map(ord).join(", ");
  if (interval === "Weekly on days") return `weekly on ${days}`;
  if (interval === "Monthly on dates") return `monthly on the ${dates}`;
  if (interval === "Custom") {
    const n = r.every || 1;
    const base = n === 1 ? `every ${r.unit}` : `every ${n} ${r.unit}s`;
    return `${base}${days && r.unit === "week" ? ` on ${days}` : ""}${dates && r.unit === "month" ? ` on the ${dates}` : ""}`;
  }
  return String(interval || "").toLowerCase();
};

// rule-based: the first day on or after `from` that the rule allows
const nextRuleDay = (from, rule, anchor) => {
  const every = Math.max(1, Number(rule.every) || 1);
  const unit = rule.unit || "day";
  const weekdays = rule.weekdays?.length ? rule.weekdays : null;
  const monthDays = rule.monthDays?.length ? rule.monthDays : null;

  if (unit === "week" && weekdays) {
    const anchorWeek = weekStart(anchor);
    for (let i = 0, d = from; i < 7 * every + 7; i++, d = addDays(d, 1)) {
      const weeks = Math.round((weekStart(d) - anchorWeek) / (7 * DAY));
      if (weeks % every === 0 && weekdays.includes(d.getUTCDay())) return d;
    }
    return null;
  }
  if (unit === "month" && monthDays) {
    for (let i = 0, d = from; i < 31 * (every + 1) + 31; i++, d = addDays(d, 1)) {
      if (monthsBetween(anchor, d) % every !== 0) continue;
      const date = d.getUTCDate();
      const last = lastDayOfMonth(d);
      // a date the month doesn't have (e.g. 31 in April) falls on its last day
      if (monthDays.includes(date) || (date === last && monthDays.some((m) => m > last))) return d;
    }
    return null;
  }
  // every N days / weeks / months / years, counted from the series' first start
  if (unit === "month" || unit === "year") {
    const n = unit === "year" ? every * 12 : every;
    let k = Math.max(1, Math.floor(monthsBetween(anchor, from) / n));
    while (addMonths(anchor, k * n) < from) k++;
    return addMonths(anchor, k * n);
  }
  const n = unit === "week" ? every * 7 : every;
  const k = Math.max(1, Math.ceil((from - anchor) / (n * DAY)));
  return addDays(anchor, k * n);
};

/** Start / end days of the next occurrence ("YYYY-MM-DD"), from this one's start / end and rule. */
export const nextOccurrenceDates = ({ startDate, dueDate, recurrence }, interval) => {
  if (!dueDate) return null;
  const end = utcDay(new Date(dueDate));
  const start = startDate ? utcDay(new Date(startDate)) : end;
  const length = Math.max(0, Math.round((end - start) / DAY));
  const dayAfterEnd = addDays(end, 1);
  let nextStart;
  if (RULE_INTERVALS.includes(interval)) {
    const anchor = recurrence?.anchor ? utcDay(new Date(recurrence.anchor)) : start;
    nextStart = nextRuleDay(dayAfterEnd, recurrence || {}, anchor);
    if (!nextStart) return null;
  } else {
    nextStart = step(start, interval);
    if (nextStart < dayAfterEnd) nextStart = dayAfterEnd; // never overlaps the one before
  }
  return { startDate: dayKey(nextStart), dueDate: dayKey(addDays(nextStart, length)) };
};

const shiftCustomAt = (customAt, days) => {
  // "YYYY-MM-DDTHH:mm" → same time, `days` later
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(customAt || "");
  if (!m) return null;
  return `${dayKey(addDays(new Date(`${m[1]}T00:00:00.000Z`), days))}T${m[2]}`;
};

/** The rule fields of a task's recurrence, to copy onto the next one / a shared copy. */
export const ruleOf = (task) => {
  const r = task?.recurrence || {};
  return {
    ...(r.weekdays?.length ? { weekdays: [...r.weekdays] } : {}),
    ...(r.monthDays?.length ? { monthDays: [...r.monthDays] } : {}),
    ...(r.every ? { every: r.every } : {}),
    ...(r.unit ? { unit: r.unit } : {}),
    anchor: r.anchor || task?.startDate || task?.dueDate || null,
  };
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
      // the series keeps its creator
      createdBy: task.createdBy || task.assignedBy || null,
      createdByName: task.createdByName || "",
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
        ...ruleOf(task),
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
          note: `Recurring (${describeRecurrence(task.recurrenceInterval, task.recurrence)}): #${occurrence} — created when #${task.referenceId || occurrence - 1} was completed`,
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
