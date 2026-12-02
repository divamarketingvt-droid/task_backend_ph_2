// SPOC steps: each step has its own SPOC; step 2 opens only after step 1 is done.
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
const Notification = (await import("../src/models/Notification.js")).default;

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

const tok = (k) => T[k];
const steps = () => [
  { title: "Collect documents", user: "a@e.io" },
  { title: "Verify & approve", user: "b@e.io" },
  { title: "Send to client", user: "c@e.io" },
];

test("steps open one after another; only the active step's SPOC can finish it", async () => {
  const r = await call("POST", "/api/tasks", T.admin, { name: "Onboarding", assignedUser: "a@e.io", department: "Sales", spocSteps: steps() });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const t = r.data.data;
  assert.deepEqual(t.spocSteps.map((s) => s.status), ["active", "locked", "locked"]);
  assert.deepEqual(t.spocSteps.map((s) => s.userName), ["A", "B", "C"]);
  assert.ok(await Notification.exists({ recipient: U.a._id, type: "task_spoc" }));

  // B (Finance, not assignee) can see the task because they are a SPOC
  assert.equal((await call("GET", `/api/tasks/${t.id}`, tok("b"))).status, 200);

  // step 2 can't be done before step 1
  const early = await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[1]._id}`, tok("b"), { done: true });
  assert.equal(early.status, 400);
  assert.match(early.data.message, /Step 1 must be done/);

  // B is not step 1's SPOC
  assert.equal((await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[0]._id}`, tok("b"), { done: true })).status, 403);

  const one = await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[0]._id}`, tok("a"), { done: true, note: "All collected" });
  assert.equal(one.status, 200, JSON.stringify(one.data));
  const after1 = one.data.data[0].spocSteps;
  assert.deepEqual(after1.map((s) => s.status), ["done", "active", "locked"]);
  assert.equal(after1[0].note, "All collected");
  assert.equal(after1[0].completedByName, "A");
  assert.ok(await Notification.exists({ recipient: U.b._id, type: "task_spoc" }));
  assert.equal(one.data.data[0].status, "To Do"); // the task's own status is not changed

  // the creator can reopen the last finished step
  const reopen = await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[0]._id}`, T.admin, { done: false });
  assert.equal(reopen.status, 200, JSON.stringify(reopen.data));
  assert.deepEqual(reopen.data.data[0].spocSteps.map((s) => s.status), ["active", "locked", "locked"]);
  // a SPOC can't reopen
  await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[0]._id}`, tok("a"), { done: true });
  assert.equal((await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[0]._id}`, tok("a"), { done: false })).status, 403);

  // finish all
  await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[1]._id}`, tok("b"), { done: true });
  const last = await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[2]._id}`, tok("c"), { done: true });
  assert.equal(last.data.message, "All SPOC steps are done");
  assert.deepEqual(last.data.data[0].spocSteps.map((s) => s.status), ["done", "done", "done"]);
});

test("editing keeps finished steps and opens the right one", async () => {
  const t = (await call("POST", "/api/tasks", T.admin, { name: "Edit flow", assignedUser: "a@e.io", department: "Sales", spocSteps: steps() })).data.data;
  await call("PATCH", `/api/tasks/${t.id}/spoc/${t.spocSteps[0]._id}`, tok("a"), { done: true });
  const cur = (await call("GET", `/api/tasks/${t.id}`, T.admin)).data.data.spocSteps;
  // drop step 2, rename step 3
  const r = await call("PUT", `/api/tasks/${t.id}`, T.admin, {
    spocSteps: [
      { _id: cur[0]._id, title: "changed?", user: "a@e.io" },
      { _id: cur[2]._id, title: "Send to client (email)", user: "c@e.io" },
    ],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const s = r.data.data.spocSteps;
  assert.equal(s[0].title, "Collect documents"); // a finished step is not changed
  assert.equal(s[0].status, "done");
  assert.equal(s[1].title, "Send to client (email)");
  assert.equal(s[1].status, "active");
});

test("bad SPOC steps are refused", async () => {
  const noUser = await call("POST", "/api/tasks", T.admin, { name: "x", assignedUser: "a@e.io", department: "Sales", spocSteps: [{ title: "Step" }] });
  assert.equal(noUser.status, 400);
  assert.match(noUser.data.message, /pick the SPOC/);
  const stranger = await call("POST", "/api/tasks", T.admin, { name: "x", assignedUser: "a@e.io", department: "Sales", spocSteps: [{ title: "Step", user: "nobody@x.io" }] });
  assert.equal(stranger.status, 400);
});
