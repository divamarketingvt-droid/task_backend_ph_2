// Monthly Task daily checklist: the same items under every day; the assignee ticks today's
// items and may change the list (today on); earlier days keep theirs.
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
const MonthlyProgress = (await import("../src/models/MonthlyProgress.js")).default;
const { todayIn } = await import("../src/services/monthlyTaskService.js");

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
const shift = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const today = todayIn("Asia/Kolkata");

before(async () => {
  await mongoose.connect(mongod.getUri());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const mk = (o) => User.create({ password: "Pass@123", status: "Active", emailVerified: true, ...o });
  U.admin = await mk({ name: "Admin", email: "admin@mc.io", role: "Admin" });
  const org = { admin_id: U.admin._id, createdBy: U.admin._id };
  U.a = await mk({ name: "Asha", email: "a@mc.io", role: "User", department: "Sales", ...org });
  U.b = await mk({ name: "Bala", email: "b@mc.io", role: "User", department: "Sales", ...org });
  for (const k of Object.keys(U)) T[k] = jwt.sign({ id: U[k]._id, role: U[k].role }, process.env.JWT_SECRET);
});
after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
});

let taskId;

test("the creator sets the daily checklist; every day shows the same items", async () => {
  const r = await call("POST", "/api/tasks", T.admin, {
    name: "Calls", taskType: "monthly", assignedUser: String(U.a._id), department: "Sales",
    monthly: { startDate: shift(today, -2), endDate: shift(today, 5), target: 50, checklist: ["Call 5 clients", "  ", "Update CRM", "Send report"] },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const task = await Task.findOne({ name: "Calls" }).lean();
  taskId = String(task._id);
  assert.deepEqual(task.monthly.checklist.map((i) => i.text), ["Call 5 clients", "Update CRM", "Send report"]);

  const g = await call("GET", `/api/tasks/${taskId}/monthly`, T.a);
  assert.equal(g.status, 200);
  assert.equal(g.data.data.monthly.checklist.length, 3);
  assert.equal(g.data.data.days.length, 8);
  assert.ok(g.data.data.days.every((d) => d.checklist.length === 3 && d.checklistDone === 0));
  assert.equal(g.data.data.canEditChecklist, true);
});

test("the assignee ticks today's items (count stays); not other days; others can't", async () => {
  const g = (await call("GET", `/api/tasks/${taskId}/monthly`, T.a)).data.data;
  const items = g.days.find((d) => d.date === today).checklist;
  const r = await call("PUT", `/api/tasks/${taskId}/monthly/${today}`, T.a, {
    checklist: [{ itemId: items[0].itemId, done: true }, { itemId: items[2].itemId, done: true }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const day = r.data.data.days.find((d) => d.date === today);
  assert.deepEqual(day.checklist.map((i) => i.done), [true, false, true]);
  assert.equal(day.checklistDone, 2);
  assert.equal(day.count, 0);

  // a count saved later keeps the ticks
  const c = await call("PUT", `/api/tasks/${taskId}/monthly/${today}`, T.a, { count: 4 });
  assert.equal(c.data.data.days.find((d) => d.date === today).checklistDone, 2);
  assert.equal(c.data.data.monthly.totalCompleted, 4);

  assert.equal((await call("PUT", `/api/tasks/${taskId}/monthly/${shift(today, -1)}`, T.a, { checklist: [] })).status, 403);
  assert.equal((await call("PUT", `/api/tasks/${taskId}/monthly/${today}`, T.b, { checklist: [] })).status, 404); // not in Bala's scope
  // the creator can correct an earlier day
  const fix = await call("PUT", `/api/tasks/${taskId}/monthly/${shift(today, -1)}`, T.admin, { checklist: [{ text: "Update CRM", done: true }] });
  assert.equal(fix.status, 200, JSON.stringify(fix.data));
  assert.equal(fix.data.data.days.find((d) => d.date === shift(today, -1)).checklistDone, 1);
});

test("the assignee changes the list: today keeps its ticks, earlier days keep theirs", async () => {
  const g = (await call("GET", `/api/tasks/${taskId}/monthly`, T.a)).data.data;
  const [call5, crm] = g.monthly.checklist;
  const r = await call("PUT", `/api/tasks/${taskId}/monthly-checklist`, T.a, {
    items: [{ _id: call5.id, text: "Call 5 clients" }, { _id: crm.id, text: "Update CRM" }, { text: "Follow up leads" }, { text: "Plan tomorrow" }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const days = r.data.data.days;
  const todayRow = days.find((d) => d.date === today);
  assert.deepEqual(todayRow.checklist.map((i) => i.text), ["Call 5 clients", "Update CRM", "Follow up leads", "Plan tomorrow"]);
  assert.deepEqual(todayRow.checklist.map((i) => i.done), [true, false, false, false]); // "Send report" removed
  assert.equal(days.find((d) => d.date === shift(today, 3)).checklist.length, 4); // later days: new list
  const yesterday = days.find((d) => d.date === shift(today, -1));
  assert.deepEqual(yesterday.checklist.map((i) => i.text), ["Call 5 clients", "Update CRM", "Send report"]); // kept

  assert.equal((await call("PUT", `/api/tasks/${taskId}/monthly-checklist`, T.a, { items: "nope" })).status, 400);
  assert.equal((await call("PUT", `/api/tasks/${taskId}/monthly-checklist`, T.a, { items: Array.from({ length: 31 }, (_, i) => `x${i}`) })).status, 400);
});

test("a completed task's checklist is locked", async () => {
  await Task.updateOne({ _id: taskId }, { status: "Completed" });
  assert.equal((await call("PUT", `/api/tasks/${taskId}/monthly-checklist`, T.a, { items: ["x"] })).status, 403);
  assert.equal((await call("PUT", `/api/tasks/${taskId}/monthly/${today}`, T.a, { checklist: [] })).status, 409);
  assert.equal(await MonthlyProgress.countDocuments({ task: taskId }), 2);
});
