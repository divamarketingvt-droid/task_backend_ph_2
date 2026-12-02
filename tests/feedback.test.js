// Positive & Negative: Admin-only topics and remarks; points go to / come off the score.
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

const score = async (id) => (await User.findById(id).select("points").lean()).points || 0;

test("only Admin can use Positive & Negative", async () => {
  assert.equal((await call("GET", "/api/feedback/topics", T.a)).status, 403);
  assert.equal((await call("POST", "/api/feedback/topics", T.a, { title: "x", kind: "positive", points: 1 })).status, 403);
  assert.equal((await call("GET", "/api/feedback/topics", T.admin)).status, 200);
});

test("topics, remarks and the score", async () => {
  const good = await call("POST", "/api/feedback/topics", T.admin, { title: "On-time delivery", kind: "positive", points: 5 });
  assert.equal(good.status, 201, JSON.stringify(good.data));
  const bad = (await call("POST", "/api/feedback/topics", T.admin, { title: "Missed deadline", kind: "negative", points: -8 })).data.data;
  assert.equal(bad.points, 8); // stored as a size; the kind gives the sign
  assert.equal((await call("POST", "/api/feedback/topics", T.admin, { title: "on-time DELIVERY", kind: "positive", points: 1 })).status, 409);
  assert.equal((await call("POST", "/api/feedback/topics", T.admin, { title: "x", kind: "meh" })).status, 400);

  const start = await score(U.a._id);
  const plus = await call("POST", "/api/feedback/remarks", T.admin, { user: String(U.a._id), topic: good.data.data._id, note: "Great work" });
  assert.equal(plus.status, 201, JSON.stringify(plus.data));
  assert.equal(await score(U.a._id), start + 5);

  // −8 on a score of 5 stops at 0 — and deleting gives back exactly what was taken
  const minus = await call("POST", "/api/feedback/remarks", T.admin, { user: String(U.a._id), topic: bad._id });
  assert.equal(minus.data.data.points, -8);
  assert.equal(await score(U.a._id), Math.max(0, start + 5 - 8));
  await call("DELETE", `/api/feedback/remarks/${minus.data.data._id}`, T.admin);
  assert.equal(await score(U.a._id), start + 5);

  const list = await call("GET", "/api/feedback/remarks", T.admin);
  assert.equal(list.data.data.length, 1);
  const mine = list.data.totals.find((t) => String(t._id) === String(U.a._id));
  assert.deepEqual([mine.positive, mine.negative, mine.net], [1, 0, 5]);

  // deleting a topic keeps the remarks already given
  await call("DELETE", `/api/feedback/topics/${good.data.data._id}`, T.admin);
  const after = await call("GET", "/api/feedback/remarks", T.admin);
  assert.equal(after.data.data[0].topicTitle, "On-time delivery");

  // off topic → can't be given
  await call("PUT", `/api/feedback/topics/${bad._id}`, T.admin, { active: false });
  assert.equal((await call("POST", "/api/feedback/remarks", T.admin, { user: String(U.a._id), topic: bad._id })).status, 400);
});
