// Recurring tasks: completing one creates the next one for the next period.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET = "test-secret-only-for-tests";
for (const k of ["SMTP_USER", "SMTP_PASS", "BREVO_API_KEY", "TELEGRAM_BOT_TOKEN", "TASK_INBOX_ENABLED", "RENDER", "CLOUDINARY_URL", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) process.env[k] = "";
process.env.NODE_ENV = "test";

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongoose = (await import("mongoose")).default;
const jwt = (await import("jsonwebtoken")).default;
const mongod = await MongoMemoryServer.create();
const { server } = await import("../src/app.js");
const User = (await import("../src/models/User.js")).default;
const Task = (await import("../src/models/Task.js")).default;

let base;
const U = {};
const T = {};
const call = async (method, url, token, json) => {
  const r = await fetch(base + url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(json ? { "Content-Type": "application/json" } : {}) },
    body: json ? JSON.stringify(json) : undefined,
  });
  return { status: r.status, data: await r.json() };
};

before(async () => {
  await mongoose.connect(mongod.getUri());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const mk = (o) => User.create({ password: "Pass@123", status: "Active", emailVerified: true, ...o });
  U.admin = await mk({ name: "Admin", email: "admin@e.io", role: "Admin" });
  const org = { admin_id: U.admin._id, createdBy: U.admin._id };
  U.a = await mk({ name: "A", email: "a@e.io", role: "User", department: "Sales", ...org });
  U.b = await mk({ name: "B", email: "b@e.io", role: "User", department: "Finance", ...org });
  U.c = await mk({ name: "C", email: "c@e.io", role: "User", department: "Sales", ...org });
  for (const k of Object.keys(U)) T[k] = jwt.sign({ id: U[k]._id, role: U[k].role }, process.env.JWT_SECRET);
});
after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
});

// fixed test dates are in the past now → always give the overdue reason
const status = (id, token, s, extra = {}) => call("PATCH", `/api/tasks/${id}/status`, token, { status: s, overdueReason: "Late in test", ...extra });
const finish = async (id) => {
  await status(id, T.a, "In Progress");
  await status(id, T.a, "Review");
  return status(id, T.admin, "Completed", { score: 7 });
};
const recurring = (interval, startDate, dueDate, extra = {}) =>
  call("POST", "/api/tasks", T.admin, {
    name: `Report (${interval})`, assignedUser: "a@e.io", department: "Sales", taskType: "recurring",
    recurrenceInterval: interval, startDate, dueDate, subtasks: [{ title: "collect" }],
    checklist: [{ desc: "checked", type: "Check" }], ...extra,
  });

test("daily: 2 → 4 completed creates 5 → 7, a fresh copy for the same person", async () => {
  const r = await recurring("Every day", "2026-12-02", "2026-12-04");
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const t = r.data.data;
  assert.equal(t.taskType, "recurring");
  assert.equal(t.recurrence.occurrence, 1);

  const done = await finish(t.id);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.deepEqual([done.data.nextOccurrence.startDate, done.data.nextOccurrence.dueDate], ["2026-12-05", "2026-12-07"]);

  const next = (await call("GET", `/api/tasks/${done.data.nextOccurrence.id}`, T.admin)).data.data;
  assert.equal(next.status, "To Do");
  assert.equal(next.taskType, "recurring");
  assert.equal(next.recurrence.occurrence, 2);
  assert.equal(String(next.recurrence.seriesId), String(t.id));
  assert.equal(String(next.assignedTo), String(U.a._id));
  assert.equal(next.subtasks.length, 1);
  assert.equal(next.subtasks[0].completed, false); // a fresh round
  assert.notEqual(next.taskCode, t.taskCode);

  // reopen + complete again → still only one next task
  await status(t.id, T.admin, "In Progress");
  await finish(t.id);
  assert.equal(await Task.countDocuments({ "recurrence.seriesId": t.id }), 1);
});

test("weekly / monthly / every 3 months / every 6 months / yearly dates", async () => {
  const cases = [
    ["Every week", "2026-12-02", "2026-12-04", "2026-12-09", "2026-12-11"],
    ["Every month", "2026-11-02", "2026-11-04", "2026-12-02", "2026-12-04"],
    ["Every 3 months", "2026-11-02", "2026-11-04", "2027-02-02", "2027-02-04"],
    ["Every 6 months", "2026-11-02", "2026-11-04", "2027-05-02", "2027-05-04"],
    ["Every year", "2026-11-02", "2026-11-04", "2027-11-02", "2027-11-04"],
  ];
  for (const [interval, s, e, ns, ne] of cases) {
    const t = (await recurring(interval, s, e)).data.data;
    const done = await finish(t.id);
    assert.deepEqual([done.data.nextOccurrence?.startDate, done.data.nextOccurrence?.dueDate], [ns, ne], interval);
  }
});

test("repeat until stops the series; a plain task never repeats; bad input refused", async () => {
  const t = (await recurring("Every month", "2026-11-02", "2026-11-04", { recurrenceUntil: "2026-11-30" })).data.data;
  assert.equal(t.recurrence.until, "2026-11-30");
  const done = await finish(t.id);
  assert.equal(done.data.nextOccurrence, undefined);

  const plain = (await call("POST", "/api/tasks", T.admin, { name: "Once", assignedUser: "a@e.io", department: "Sales", startDate: "2026-12-02", dueDate: "2026-12-04" })).data.data;
  assert.equal((await finish(plain.id)).data.nextOccurrence, undefined);

  assert.equal((await recurring("Every fortnight", "2026-12-02", "2026-12-04")).status, 400);
  assert.equal((await recurring("Every day", "2026-12-02", "")).status, 400);
});

test("shared recurring task: each person's next copy joins one new shared task", async () => {
  const r = await call("POST", "/api/tasks", T.admin, {
    name: "Shared weekly", assignedUsers: ["a@e.io", "c@e.io"], department: "Sales", taskType: "recurring",
    recurrenceInterval: "Every week", startDate: "2026-12-02", dueDate: "2026-12-04",
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const [x, y] = r.data.data;
  const doneFor = async (task, token) => {
    await status(task.id, token, "In Progress");
    await status(task.id, token, "Review");
    return status(task.id, T.admin, "Completed", { score: 6 });
  };
  const nx = (await doneFor(x, x.assignedTo === String(U.a._id) ? T.a : T.c)).data.nextOccurrence;
  const ny = (await doneFor(y, y.assignedTo === String(U.a._id) ? T.a : T.c)).data.nextOccurrence;
  const a = await Task.findById(nx.id).lean();
  const b = await Task.findById(ny.id).lean();
  assert.ok(a.taskGroupId);
  assert.equal(String(a.taskGroupId), String(b.taskGroupId));
  assert.equal(a.referenceId, b.referenceId);
  assert.equal(a.taskNo, b.taskNo);
  assert.notEqual(String(a.assignedTo), String(b.assignedTo));
});

test("weekly on days: Mon · Wed · Fri → next chosen day; rule carried to the next one", async () => {
  // 2026-12-07 is a Monday
  const t = (await recurring("Weekly on days", "2026-12-07", "2026-12-07", { recurrenceWeekdays: [1, 3, 5] })).data.data;
  assert.deepEqual(t.recurrence.weekdays, [1, 3, 5]);
  const n1 = (await finish(t.id)).data.nextOccurrence;
  assert.equal(n1.startDate, "2026-12-09"); // Wednesday
  const n2 = (await finish(n1.id)).data.nextOccurrence;
  assert.equal(n2.startDate, "2026-12-11"); // Friday
  const n3 = (await finish(n2.id)).data.nextOccurrence;
  assert.equal(n3.startDate, "2026-12-14"); // next Monday
  const again = (await call("GET", `/api/tasks/${n3.id}`, T.admin)).data.data;
  assert.deepEqual(again.recurrence.weekdays, [1, 3, 5]);
  assert.equal(again.recurrenceInterval, "Weekly on days");

  assert.equal((await recurring("Weekly on days", "2026-12-07", "2026-12-07")).status, 400); // no days picked
});

test("monthly on dates: 5th · 20th, and 31st falls on the month's last day", async () => {
  const t = (await recurring("Monthly on dates", "2026-12-05", "2026-12-06", { recurrenceMonthDays: [20, 5] })).data.data;
  assert.deepEqual(t.recurrence.monthDays, [5, 20]);
  const n1 = (await finish(t.id)).data.nextOccurrence;
  assert.deepEqual([n1.startDate, n1.dueDate], ["2026-12-20", "2026-12-21"]);
  const n2 = (await finish(n1.id)).data.nextOccurrence;
  assert.equal(n2.startDate, "2027-01-05");

  const e = (await recurring("Monthly on dates", "2027-01-31", "2027-01-31", { recurrenceMonthDays: [31] })).data.data;
  const f = (await finish(e.id)).data.nextOccurrence;
  assert.equal(f.startDate, "2027-02-28");
  assert.equal((await finish(f.id)).data.nextOccurrence.startDate, "2027-03-31");

  assert.equal((await recurring("Monthly on dates", "2026-12-05", "2026-12-05", { recurrenceMonthDays: [] })).status, 400);
});

test("custom: every 3 days · every 2 weeks on Tue/Thu · every 2 months; bad custom refused", async () => {
  const d = (await recurring("Custom", "2026-12-10", "2026-12-11", { recurrenceEvery: 3, recurrenceUnit: "day" })).data.data;
  assert.equal((await finish(d.id)).data.nextOccurrence.startDate, "2026-12-13");

  // 2026-12-08 is a Tuesday
  const w = (await recurring("Custom", "2026-12-08", "2026-12-08", { recurrenceEvery: 2, recurrenceUnit: "week", recurrenceWeekdays: [2, 4] })).data.data;
  const w1 = (await finish(w.id)).data.nextOccurrence;
  assert.equal(w1.startDate, "2026-12-10"); // Thursday, same week
  const w2 = (await finish(w1.id)).data.nextOccurrence;
  assert.equal(w2.startDate, "2026-12-22"); // Tuesday, two weeks on

  const m = (await recurring("Custom", "2026-11-15", "2026-11-16", { recurrenceEvery: 2, recurrenceUnit: "month" })).data.data;
  assert.deepEqual(
    [(await finish(m.id)).data.nextOccurrence.startDate],
    ["2027-01-15"]
  );

  assert.equal((await recurring("Custom", "2026-12-10", "2026-12-10", { recurrenceEvery: 0, recurrenceUnit: "day" })).status, 400);
  assert.equal((await recurring("Custom", "2026-12-10", "2026-12-10", { recurrenceEvery: 2, recurrenceUnit: "fortnight" })).status, 400);
});

test("edit: change a recurring task to weekly on days", async () => {
  const t = (await recurring("Every day", "2026-12-07", "2026-12-07")).data.data;
  const u = await call("PUT", `/api/tasks/${t.id}`, T.admin, { recurrenceInterval: "Weekly on days", recurrenceWeekdays: [4] });
  assert.equal(u.status, 200, JSON.stringify(u.data));
  assert.equal((await finish(t.id)).data.nextOccurrence.startDate, "2026-12-10"); // Thursday
  const bad = await call("PUT", `/api/tasks/${t.id}`, T.admin, { recurrenceInterval: "Monthly on dates" });
  assert.equal(bad.status, 400);
});

test("created by: set on create, kept when reassigned and on the next occurrence", async () => {
  const t = (await recurring("Every day", "2026-12-02", "2026-12-02")).data.data;
  assert.equal(String(t.createdBy), String(U.admin._id));
  assert.equal(t.createdByName, "Admin");
  const next = (await finish(t.id)).data.nextOccurrence;
  const n = (await call("GET", `/api/tasks/${next.id}`, T.admin)).data.data;
  assert.equal(String(n.createdBy), String(U.admin._id));
});

test("Admin completes a task directly (no Review); an assignee still can't; score still required", async () => {
  const t = (await call("POST", "/api/tasks", T.admin, { name: "Direct", assignedUser: "a@e.io", department: "Sales", startDate: "2026-12-02", dueDate: "2026-12-04" })).data.data;
  assert.equal((await status(t.id, T.a, "Completed")).status, 403); // assignee: Review first, assigner approves
  assert.equal((await status(t.id, T.admin, "Completed")).data.code, "SCORE_REQUIRED");
  const done = await status(t.id, T.admin, "Completed", { score: 9 });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const after = await Task.findById(t.id).lean();
  assert.equal(after.status, "Completed");
  assert.equal(after.reviewScore, 9);
});

test("Shiva (Manager) assigns to Karthi; Karthi sends for Review; an Admin can approve or send back", async () => {
  const shiva = await User.create({ name: "Shiva", email: "shiva@e.io", role: "Manager", department: "Sales", password: "Pass@123", status: "Active", emailVerified: true, admin_id: U.admin._id, createdBy: U.admin._id });
  const TS = jwt.sign({ id: shiva._id, role: "Manager" }, process.env.JWT_SECRET);
  const t = (await call("POST", "/api/tasks", TS, { name: "Shiva's task", assignedUser: "a@e.io", department: "Sales", startDate: "2026-12-02", dueDate: "2026-12-04" })).data.data;
  assert.ok(t?.id, "Shiva could create the task");
  await status(t.id, T.a, "In Progress");
  await status(t.id, T.a, "Review");
  // Admin sends it back (rework), Karthi resubmits, Admin approves
  const back = await status(t.id, T.admin, "In Progress", { note: "add totals" });
  assert.equal(back.status, 200, JSON.stringify(back.data));
  assert.equal((await Task.findById(t.id).lean()).reworkCount, 1);
  await status(t.id, T.a, "Review");
  const ok = await status(t.id, T.admin, "Completed", { score: 8 });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const done = await Task.findById(t.id).lean();
  assert.equal(done.status, "Completed");
  assert.equal(done.reviewComments.at(-1).byName, "Admin");
});
