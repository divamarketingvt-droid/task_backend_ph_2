// App rate limits: failed logins, forgot-password, per-user API calls.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.JWT_SECRET = "test-secret-only-for-tests";
for (const k of ["SMTP_USER", "SMTP_PASS", "BREVO_API_KEY", "TELEGRAM_BOT_TOKEN", "TASK_INBOX_ENABLED", "RENDER", "CLOUDINARY_URL"]) process.env[k] = "";
process.env.NODE_ENV = "test";
process.env.RATE_LIMIT_TEST = "true";
process.env.LOGIN_FAIL_LIMIT_PER_EMAIL = "3";
process.env.API_RATE_LIMIT_PER_MIN = "5";

const { MongoMemoryServer } = await import("mongodb-memory-server");
const mongoose = (await import("mongoose")).default;
const jwt = (await import("jsonwebtoken")).default;
const mongod = await MongoMemoryServer.create();
const { server } = await import("../src/app.js");
const User = (await import("../src/models/User.js")).default;

let base;
let admin;
before(async () => {
  await mongoose.connect(mongod.getUri());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await User.create({ name: "Admin", email: "admin@e.io", role: "Admin", password: "Pass@123", status: "Active", emailVerified: true });
});
after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
});

const login = (email, password) =>
  fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) });

test("failed logins are limited per email; a correct login is not counted", async () => {
  assert.equal((await login("admin@e.io", "Pass@123")).status, 200);
  for (let i = 0; i < 3; i++) assert.notEqual((await login("admin@e.io", "wrong")).status, 429);
  const blocked = await login("admin@e.io", "Pass@123");
  assert.equal(blocked.status, 429);
  assert.equal((await blocked.json()).code, "too_many_attempts");
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  // another email from the same place still works
  assert.notEqual((await login("other@e.io", "wrong")).status, 429);
});

test("logged-in API calls are limited per user", async () => {
  const token = jwt.sign({ id: admin._id, role: "Admin" }, process.env.JWT_SECRET);
  const get = () => fetch(`${base}/api/notifications`, { headers: { Authorization: `Bearer ${token}` } });
  for (let i = 0; i < 5; i++) assert.notEqual((await get()).status, 429);
  const r = await get();
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("ratelimit-limit"), "5");
});
