// Overdue reason when finishing late · Admin-set remark points · Admin's "everyone" notifications ·
// full task export (Excel / PDF data) with the right visibility.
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
const daysAgo = (n) => new Date(Date.now() - n * 86400000);

before(async () => {
  await mongoose.connect(mongod.getUri());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const mk = (o) => User.create({ password: "Pass@123", status: "Active", emailVerified: true, ...o });
  U.super = await mk({ name: "Super", email: "s@e.io", role: "SuperAdmin" });
  U.admin = await mk({ name: "Shiva", email: "admin@e.io", role: "Admin" });
  const org = { admin_id: U.admin._id, createdBy: U.admin._id };
  U.manager = await mk({ name: "Mani", email: "m@e.io", role: "Manager", department: "Sales", ...org });
  U.nithya = await mk({ name: "Nithya", email: "n1@e.io", role: "User", department: "Sales", ...org });
  U.nithish = await mk({ name: "Nithish", email: "n2@e.io", role: "User", department: "Finance", ...org });
  U.other = await mk({ name: "Other Admin", email: "o@e.io", role: "Admin" });
  for (const k of Object.keys(U)) T[k] = jwt.sign({ id: U[k]._id, role: U[k].role }, process.env.JWT_SECRET);
});
after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
});

test("finishing a late task needs the overdue reason (once); on-time tasks don't", async () => {
  const late = await Task.create({
    name: "Late report", assignedTo: U.nithya._id, assignedBy: U.admin._id, admin_id: U.admin._id,
    status: "In Progress", startDate: daysAgo(5), dueDate: daysAgo(2),
  });
  let r = await call("PATCH", `/api/tasks/${late._id}/status`, T.nithya, { status: "Review" });
  assert.equal(r.status, 400);
  assert.equal(r.data.code, "OVERDUE_REASON_REQUIRED");
  r = await call("PATCH", `/api/tasks/${late._id}/status`, T.nithya, { status: "Review", overdueReason: "Client sent data late" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  // approving it from Review does not ask again
  r = await call("PATCH", `/api/tasks/${late._id}/status`, T.admin, { status: "Completed", score: 8 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const saved = await Task.findById(late._id).lean();
  assert.equal(saved.overdueReason.text, "Client sent data late");
  assert.equal(saved.overdueReason.byName, "Nithya");

  const onTime = await Task.create({
    name: "On time", assignedTo: U.nithya._id, assignedBy: U.admin._id, admin_id: U.admin._id,
    status: "In Progress", dueDate: new Date(Date.now() + 3 * 86400000),
  });
  r = await call("PATCH", `/api/tasks/${onTime._id}/status`, T.nithya, { status: "Review" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test("Admin sets the points of a Positive / Negative remark", async () => {
  const topic = (await call("POST", "/api/feedback/topics", T.admin, { title: "Great client call", kind: "positive", points: 5 })).data.data;
  const before = (await User.findById(U.nithish._id).lean()).points || 0;
  let r = await call("POST", "/api/feedback/remarks", T.admin, { user: String(U.nithish._id), topic: topic._id, points: 3, note: "Good" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.data.points, 3);
  assert.equal((await User.findById(U.nithish._id).lean()).points, before + 3);
  // no number → the topic's points
  r = await call("POST", "/api/feedback/remarks", T.admin, { user: String(U.nithish._id), topic: topic._id });
  assert.equal(r.data.data.points, 5);
  assert.equal((await call("POST", "/api/feedback/remarks", T.admin, { user: String(U.nithish._id), topic: topic._id, points: 500 })).status, 400);
  assert.equal((await call("POST", "/api/feedback/remarks", T.manager, { user: String(U.nithish._id), topic: topic._id, points: 2 })).status, 403);
});

test("Admin / Super Admin see everyone's notifications; others only their own", async () => {
  await Notification.create({ recipient: U.nithya._id, admin_id: U.admin._id, type: "task_assigned", taskName: "A", message: "for Nithya" });
  await Notification.create({ recipient: U.nithish._id, admin_id: U.admin._id, type: "task_assigned", taskName: "B", message: "for Nithish" });
  await Notification.create({ recipient: U.other._id, admin_id: U.other._id, type: "task_assigned", taskName: "C", message: "other org" });

  const mine = (await call("GET", "/api/notifications", T.nithya)).data.data.map((n) => n.message);
  assert.ok(mine.includes("for Nithya") && !mine.includes("for Nithish"));
  assert.equal((await call("GET", "/api/notifications?scope=all", T.nithya)).status, 403);
  assert.equal((await call("GET", "/api/notifications?scope=all", T.manager)).status, 403);

  const adminAll = (await call("GET", "/api/notifications?scope=all&limit=100", T.admin)).data.data;
  const msgs = adminAll.map((n) => n.message);
  assert.ok(msgs.includes("for Nithya") && msgs.includes("for Nithish") && !msgs.includes("other org"));
  assert.equal(adminAll.find((n) => n.message === "for Nithya").recipientName, "Nithya");

  const superAll = (await call("GET", "/api/notifications?scope=all&limit=100", T.super)).data.data.map((n) => n.message);
  assert.ok(superAll.includes("other org") && superAll.includes("for Nithya"));
});

test("task export has every detail; Manager only gets their department", async () => {
  await Task.create({
    name: "Full detail", description: "Prepare the deck", assignedTo: U.nithya._id, assignedBy: U.admin._id, admin_id: U.admin._id,
    status: "In Progress", startDate: daysAgo(3), dueDate: daysAgo(1),
    subtasks: [{ title: "Collect numbers", completed: true }, { title: "Design slides" }],
    checklist: [{ desc: "Check spelling", done: true }],
    spocSteps: [{ title: "Legal check", user: U.manager._id, userName: "Mani", status: "active" }],
    attachments: [{ name: "brief.pdf", size: 1200 }],
    reviewComments: [{ decision: "comment", text: "Use the new logo", byName: "Shiva" }],
  });
  await Task.create({ name: "Finance work", assignedTo: U.nithish._id, assignedBy: U.admin._id, admin_id: U.admin._id, status: "To Do" });

  const r = await call("GET", "/api/reports/task-export", T.admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const t = r.data.data.tasks.find((x) => x.name === "Full detail");
  assert.equal(t.assigneeName, "Nithya");
  assert.equal(t.description, "Prepare the deck");
  assert.deepEqual(t.subtaskList.map((s) => [s.title, s.completed]), [["Collect numbers", true], ["Design slides", false]]);
  assert.deepEqual(t.checklistItems.map((c) => c.text), ["Check spelling"]);
  assert.deepEqual(t.sopSteps.map((s) => [s.title, s.owner]), [["Legal check", "Mani"]]);
  assert.deepEqual(t.files.map((f) => f.name), ["brief.pdf"]);
  assert.equal(t.comments[0].text, "Use the new logo");
  assert.equal(t.timeliness, "overdue");
  assert.ok(t.startDate && t.endDate);
  assert.ok(r.data.data.tasks.some((x) => x.name === "Finance work"));

  const m = await call("GET", "/api/reports/task-export?department=Finance", T.manager);
  assert.equal(m.status, 200);
  assert.ok(m.data.data.tasks.every((x) => x.assigneeDepartment === "Sales"), "manager stays in own department");
  assert.equal((await call("GET", "/api/reports/task-export", T.nithya)).status, 403); // Team Members have no report access by default
});
