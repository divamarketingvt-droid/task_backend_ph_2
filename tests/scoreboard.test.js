// Task score as a percentage (each approved task is out of 10) and who may see whose score.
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
const board = async (who) => {
  const r = await fetch(base + "/api/tasks/scoreboard", { headers: { Authorization: `Bearer ${T[who]}` } });
  const data = await r.json();
  assert.equal(r.status, 200, JSON.stringify(data));
  return data.data;
};
const names = (d) => d.leaderboard.map((r) => r.name).sort();

before(async () => {
  await mongoose.connect(mongod.getUri());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const mk = (o) => User.create({ password: "Pass@123", status: "Active", emailVerified: true, ...o });
  U.super = await mk({ name: "Super", email: "s@e.io", role: "SuperAdmin" });
  U.admin = await mk({ name: "Shiva", email: "admin@e.io", role: "Admin" });
  const org = { admin_id: U.admin._id, createdBy: U.admin._id };
  U.manager = await mk({ name: "Manager Sales", email: "m@e.io", role: "Manager", department: "Sales", ...org });
  U.nithya = await mk({ name: "Nithya", email: "n1@e.io", role: "User", department: "Sales", ...org });
  U.nithish = await mk({ name: "Nithish", email: "n2@e.io", role: "User", department: "Finance", ...org });
  U.otherAdmin = await mk({ name: "Other Admin", email: "o@e.io", role: "Admin" });
  U.outsider = await mk({ name: "Outsider", email: "x@e.io", role: "User", admin_id: U.otherAdmin._id, createdBy: U.otherAdmin._id });
  for (const k of Object.keys(U)) T[k] = jwt.sign({ id: U[k]._id, role: U[k].role }, process.env.JWT_SECRET);

  const done = (user, reviewScore, i) =>
    Task.create({
      name: `${user.name} task ${i}`,
      assignedTo: user._id,
      assignedBy: U.admin._id,
      admin_id: U.admin._id,
      status: "Completed",
      completedAt: new Date(),
      reviewScore,
    });
  // Nithya: 5 tasks → 45 / 50 = 90 %
  for (const [i, s] of [9, 10, 8, 9, 9].entries()) await done(U.nithya, s, i);
  // Nithish: 3 tasks → 25 / 30 = 83.3 %
  for (const [i, s] of [8, 9, 8].entries()) await done(U.nithish, s, i);
  // an open task does not count
  await Task.create({ name: "open", assignedTo: U.nithish._id, assignedBy: U.admin._id, admin_id: U.admin._id, status: "In Progress" });
});
after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
});

test("score is a percentage of 10 per approved task", async () => {
  const n1 = await board("nithya");
  assert.deepEqual(n1.me.taskScore, { scored: 5, earned: 45, possible: 50, percent: 90 });
  const n2 = await board("nithish");
  assert.deepEqual(n2.me.taskScore, { scored: 3, earned: 25, possible: 30, percent: 83.3 });
});

test("staff see only their own score", async () => {
  const d = await board("nithya");
  assert.equal(d.scope, "self");
  assert.deepEqual(names(d), ["Nithya"]);
  assert.deepEqual(names(await board("nithish")), ["Nithish"]);
});

test("Manager sees only their own department", async () => {
  const d = await board("manager");
  assert.equal(d.scope, "department");
  assert.equal(d.department, "Sales");
  assert.deepEqual(names(d), ["Manager Sales", "Nithya"]);
});

test("Admin sees everyone in the organization, ranked by percentage", async () => {
  const d = await board("admin");
  assert.equal(d.scope, "organization");
  assert.deepEqual(names(d), ["Manager Sales", "Nithish", "Nithya", "Shiva"]);
  assert.deepEqual(d.leaderboard.slice(0, 2).map((r) => [r.name, r.taskScore.percent]), [["Nithya", 90], ["Nithish", 83.3]]);
  assert.ok(!names(d).includes("Outsider"));
});

test("Super Admin sees everyone", async () => {
  const d = await board("super");
  assert.equal(d.scope, "all");
  assert.ok(names(d).includes("Outsider") && names(d).includes("Nithya") && names(d).includes("Nithish"));
});
