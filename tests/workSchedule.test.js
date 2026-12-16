// Work Scheduler entries: own work per day; Admin sees the whole organization.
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
  U.other = await mk({ name: "Other Admin", email: "o@e.io", role: "Admin" });
  for (const k of Object.keys(U)) T[k] = jwt.sign({ id: U[k]._id, role: U[k].role }, process.env.JWT_SECRET);
});
after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
});

test("plan own work; others can't see or change it; Admin sees everyone's", async () => {
  const r = await call("POST", "/api/work-schedules", T.a, { title: "Client calls", date: "2026-12-10", startTime: "10:00", endTime: "11:30", notes: "3 calls" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const id = r.data.data.id;
  assert.equal(r.data.data.userName, "A");
  await call("POST", "/api/work-schedules", T.b, { title: "Invoices", date: "2026-12-11" });

  const mineA = (await call("GET", "/api/work-schedules?from=2026-12-01&to=2026-12-31", T.a)).data.data;
  assert.deepEqual(mineA.map((e) => e.title), ["Client calls"]);
  assert.equal((await call("PATCH", `/api/work-schedules/${id}`, T.b, { status: "Done" })).status, 404);

  const all = (await call("GET", "/api/work-schedules", T.admin)).data.data;
  assert.deepEqual(all.map((e) => e.title).sort(), ["Client calls", "Invoices"]);
  assert.equal((await call("GET", "/api/work-schedules", T.other)).data.data.length, 0); // another organization
  const onlyB = (await call("GET", `/api/work-schedules?user=${U.b._id}`, T.admin)).data.data;
  assert.deepEqual(onlyB.map((e) => e.title), ["Invoices"]);

  // owner marks it done; Admin can edit and delete
  assert.equal((await call("PATCH", `/api/work-schedules/${id}`, T.a, { status: "Done" })).data.data.status, "Done");
  assert.equal((await call("PATCH", `/api/work-schedules/${id}`, T.admin, { title: "Client calls (3)" })).status, 200);
  assert.equal((await call("DELETE", `/api/work-schedules/${id}`, T.admin)).status, 200);
});

test("Admin plans work for a member; members can't plan for others; bad input refused", async () => {
  const r = await call("POST", "/api/work-schedules", T.admin, { title: "Stock check", date: "2026-12-12", user: String(U.a._id) });
  assert.equal(r.status, 201);
  assert.equal(r.data.data.userName, "A");
  const seen = (await call("GET", "/api/work-schedules?mine=1", T.a)).data.data.map((e) => e.title);
  assert.ok(seen.includes("Stock check"));

  assert.equal((await call("POST", "/api/work-schedules", T.a, { title: "X", date: "2026-12-12", user: String(U.b._id) })).status, 403);
  assert.equal((await call("POST", "/api/work-schedules", T.other, { title: "X", date: "2026-12-12", user: String(U.a._id) })).status, 404);
  assert.equal((await call("POST", "/api/work-schedules", T.a, { title: "", date: "2026-12-12" })).status, 400);
  assert.equal((await call("POST", "/api/work-schedules", T.a, { title: "X", date: "12/12/2026" })).status, 400);
  assert.equal((await call("POST", "/api/work-schedules", T.a, { title: "X", date: "2026-12-12", startTime: "15:00", endTime: "09:00" })).status, 400);
});
