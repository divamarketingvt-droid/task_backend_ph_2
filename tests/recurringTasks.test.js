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

const status = (id, token, s, extra = {}) => call("PATCH", `/api/tasks/${id}/status`, token, { status: s, ...extra });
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
