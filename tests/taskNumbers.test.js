// Task numbers: Task1, Task2… per organization; subtasks Task1.1, Task1.2…
// shown next to the department reference ID (FF1), which stays as it is.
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
const { backfillTaskNumbers } = await import("../src/services/referenceIdService.js");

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

test("tasks are numbered Task1, Task2… across departments; subtasks Task1.1…", async () => {
  const one = await call("POST", "/api/tasks", T.admin, {
    name: "First", assignedUser: "a@e.io", department: "Sales", subtasks: [{ title: "s1" }, { title: "s2" }],
  });
  assert.equal(one.status, 201, JSON.stringify(one.data));
  const two = await call("POST", "/api/tasks", T.admin, { name: "Second", assignedUser: "b@e.io", department: "Finance" });
  assert.equal(two.status, 201, JSON.stringify(two.data));

  const t1 = one.data.data;
  assert.equal(t1.taskCode, "Task1");
  assert.equal(two.data.data.taskCode, "Task2");
  assert.deepEqual(t1.subtasks.map((s) => s.code), ["Task1.1", "Task1.2"]);

  // added later → next number; editing keeps the numbers
  const added = await call("POST", `/api/tasks/${t1.id}/subtasks`, T.admin, { title: "s3" });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.deepEqual(added.data.data[0].subtasks.map((s) => s.code), ["Task1.1", "Task1.2", "Task1.3"]);

  const subs = added.data.data[0].subtasks;
  const edited = await call("PUT", `/api/tasks/${t1.id}`, T.admin, {
    subtasks: [subs[0], subs[2], { title: "s4" }].map((s) => ({ _id: s._id, title: s.title })),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  const after = (await call("GET", `/api/tasks/${t1.id}`, T.admin)).data.data;
  assert.deepEqual(after.subtasks.map((s) => s.code), ["Task1.1", "Task1.3", "Task1.4"]);
  assert.equal(after.taskCode, "Task1");
});

test("copies of a shared task share one task number", async () => {
  const r = await call("POST", "/api/tasks", T.admin, {
    name: "Shared", assignedUsers: ["a@e.io", "c@e.io"], department: "Sales", subtasks: [{ title: "x" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const codes = r.data.data.map((t) => t.taskCode);
  assert.equal(codes.length, 2);
  assert.equal(codes[0], codes[1]);
  assert.equal(codes[0], "Task3");
  assert.deepEqual(r.data.data.map((t) => t.subtasks[0].code), ["Task3.1", "Task3.1"]);
});

test("search by Task number finds the task", async () => {
  const r = await call("GET", "/api/tasks?search=Task2", T.admin);
  assert.equal(r.status, 200);
  const list = r.data.data || r.data.tasks || [];
  assert.ok(list.some((t) => t.name === "Second"), JSON.stringify(list.map((t) => t.name)));
});

test("older tasks get numbers without changing their reference IDs", async () => {
  await Task.collection.insertOne({
    name: "Old", referenceId: "FF9", admin_id: U.admin._id, isTaskBank: false, assignedTo: U.a._id,
    status: "To Do", subtasks: [{ _id: new mongoose.Types.ObjectId(), title: "old sub", completed: false }],
    createdAt: new Date(), updatedAt: new Date(),
  });
  const { numbered } = await backfillTaskNumbers();
  assert.equal(numbered, 1);
  const old = await Task.findOne({ name: "Old" }).lean();
  assert.equal(old.referenceId, "FF9");
  assert.equal(old.taskNo, 4);
  assert.equal(old.subtasks[0].no, 1);
  assert.equal((await backfillTaskNumbers()).numbered, 0); // second run changes nothing
});

test("subtask made with the full task form: Task<n>.<m>, linked to its main task", async () => {
  const main = (await call("POST", "/api/tasks", T.admin, { name: "Main", assignedUser: "a@e.io", department: "Sales" })).data.data;
  const quick = await call("POST", `/api/tasks/${main.id}/subtasks`, T.admin, { title: "quick one" });
  assert.equal(quick.data.data[0].subtasks[0].code, `${main.taskCode}.1`);

  const sub = await call("POST", "/api/tasks", T.admin, {
    name: "Full subtask", description: "All the details", priority: "High",
    assignedUser: "b@e.io", department: "Finance", parentTask: main.id,
    checklist: [{ desc: "check it", type: "Check" }],
  });
  assert.equal(sub.status, 201, JSON.stringify(sub.data));
  const s = sub.data.data;
  assert.equal(s.taskCode, `${main.taskCode}.2`); // continues after the quick subtask
  assert.equal(String(s.parentTask), String(main.id));
  assert.equal(s.parentName, "Main");
  assert.equal(s.parentCode, main.taskCode);
  assert.equal(s.priority, "High");
  assert.equal(s.description, "All the details");

  // shared subtask: both copies carry the same number
  const shared = await call("POST", "/api/tasks", T.admin, {
    name: "Shared sub", assignedUsers: ["a@e.io", "c@e.io"], department: "Sales", parentTask: main.id,
  });
  assert.equal(shared.status, 201, JSON.stringify(shared.data));
  assert.deepEqual(shared.data.data.map((t) => t.taskCode), [`${main.taskCode}.3`, `${main.taskCode}.3`]);

  // no sub-subtasks; only managers / the assigner may add one
  const nested = await call("POST", "/api/tasks", T.admin, { name: "x", assignedUser: "b@e.io", department: "Finance", parentTask: s.id });
  assert.equal(nested.status, 400);
  const bad = await call("POST", "/api/tasks", T.admin, { name: "x", assignedUser: "b@e.io", department: "Finance", parentTask: "nope" });
  assert.equal(bad.status, 400);

  // the new task count never moved: the next main task is the next whole number
  const next = (await call("POST", "/api/tasks", T.admin, { name: "Next", assignedUser: "a@e.io", department: "Sales" })).data.data;
  assert.equal(next.taskNo, main.taskNo + 1);
});

test("rework reason is saved with the rework task and can be corrected", async () => {
  const original = (await call("POST", "/api/tasks", T.admin, { name: "Report", assignedUser: "a@e.io", department: "Sales" })).data.data;
  const r = await call("POST", "/api/tasks", T.admin, {
    name: "Report (rework)", assignedUser: "a@e.io", department: "Sales", taskType: "rework",
    reworkOf: original.id, reworkReason: "Totals on page 2 are wrong",
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.data.reworkOf.reason, "Totals on page 2 are wrong");

  const fixed = await call("PUT", `/api/tasks/${r.data.data.id}`, T.admin, { reworkReason: "Totals and dates are wrong" });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
  assert.equal(fixed.data.data.reworkOf.reason, "Totals and dates are wrong");
});
