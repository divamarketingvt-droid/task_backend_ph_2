// Dependency: a task with requireSubtasksDone goes to Review only after all its subtasks are completed.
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

test("with Dependency on, Review waits for all subtasks (quick + full)", async () => {
  const t = (await call("POST", "/api/tasks", T.admin, {
    name: "Release", assignedUser: "a@e.io", department: "Sales", requireSubtasksDone: true,
    subtasks: [{ title: "one" }, { title: "two" }],
  })).data.data;
  assert.equal(t.requireSubtasksDone, true);
  // a full subtask under it, for C
  const child = (await call("POST", "/api/tasks", T.admin, { name: "Child", assignedUser: "c@e.io", department: "Sales", parentTask: t.id })).data.data;

  await status(t.id, T.a, "In Progress");
  let r = await status(t.id, T.a, "Review");
  assert.equal(r.status, 409);
  assert.equal(r.data.code, "SUBTASKS_PENDING");
  assert.match(r.data.message, /finish all 3 subtasks first \(0 done, 3 left\)/);

  // tick the quick subtasks
  const subs = (await call("GET", `/api/tasks/${t.id}`, T.admin)).data.data.subtasks;
  for (const s of subs) await call("PATCH", `/api/tasks/${t.id}/subtasks/${s._id}`, T.a, { completed: true });
  r = await status(t.id, T.a, "Review");
  assert.equal(r.status, 409);
  assert.match(r.data.message, /2 done, 1 left/);

  // finish the full subtask
  await status(child.id, T.c, "In Progress");
  await status(child.id, T.c, "Review");
  assert.equal((await status(child.id, T.admin, "Completed", { score: 8 })).status, 200);

  r = await status(t.id, T.a, "Review");
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test("without Dependency, nothing changes; turning it on later works; going back is never blocked", async () => {
  const t = (await call("POST", "/api/tasks", T.admin, {
    name: "Free", assignedUser: "a@e.io", department: "Sales", subtasks: [{ title: "x" }],
  })).data.data;
  assert.equal(t.requireSubtasksDone, false);
  await status(t.id, T.a, "In Progress");
  assert.equal((await status(t.id, T.a, "Review")).status, 200);
  assert.equal((await status(t.id, T.admin, "In Progress")).status, 200); // back from Review: fine

  await call("PUT", `/api/tasks/${t.id}`, T.admin, { requireSubtasksDone: true });
  assert.equal((await status(t.id, T.a, "Review")).status, 409);
  // Dependency on but no subtasks at all → not blocked
  const empty = (await call("POST", "/api/tasks", T.admin, { name: "Empty", assignedUser: "a@e.io", department: "Sales", requireSubtasksDone: true })).data.data;
  await status(empty.id, T.a, "In Progress");
  assert.equal((await status(empty.id, T.a, "Review")).status, 200);
});
