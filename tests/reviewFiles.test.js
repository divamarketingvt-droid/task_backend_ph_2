// Send for review with files: the files go with the note and into the task's attachments.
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

import fs from "node:fs";
import path from "node:path";
const { UPLOAD_DIR } = await import("../src/controllers/taskController.js");

const sendForReview = async (id, token, note, files = [], status = "Review") => {
  const form = new FormData();
  form.append("status", status);
  form.append("note", note);
  form.append("overdueReason", "Late in test"); // fixed test dates are in the past now
  files.forEach(([name, text, type]) => form.append("files", new Blob([text], { type }), name));
  const r = await fetch(`${base}/api/tasks/${id}/status`, { method: "PATCH", headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: r.status, data: await r.json() };
};
const newTask = async () =>
  (await call("POST", "/api/tasks", T.admin, { name: "Report", assignedUser: "a@e.io", department: "Sales", startDate: "2026-12-02", dueDate: "2026-12-04" })).data.data;

test("files sent with Send for review are kept with the note and in the attachments", async () => {
  const t = await newTask();
  await call("PATCH", `/api/tasks/${t.id}/status`, T.a, { status: "In Progress" });
  const r = await sendForReview(t.id, T.a, "Report attached", [["report.pdf", "%PDF-1.4 test", "application/pdf"]]);
  assert.equal(r.status, 200, JSON.stringify(r.data));

  const after = (await call("GET", `/api/tasks/${t.id}`, T.admin)).data.data;
  assert.equal(after.status, "Review");
  const submitted = after.reviewComments.find((c) => c.decision === "submitted");
  assert.equal(submitted.text, "Report attached");
  assert.equal(submitted.attachments.length, 1);
  assert.equal(submitted.attachments[0].name, "report.pdf");
  assert.ok(submitted.attachments[0].url.startsWith("/api/tasks/attachments/"));
  assert.ok(after.attachments.some((a) => a.name === "report.pdf"));
  assert.ok(fs.existsSync(path.join(UPLOAD_DIR, submitted.attachments[0].filename)));

  // the reviewer can download it
  const dl = await fetch(base + submitted.attachments[0].url, { headers: { Authorization: `Bearer ${T.admin}` } });
  assert.equal(dl.status, 200);
});

test("files with any other status change are refused and removed", async () => {
  const t = await newTask();
  const before = new Set(fs.readdirSync(UPLOAD_DIR));
  const r = await sendForReview(t.id, T.a, "", [["x.pdf", "%PDF-1.4", "application/pdf"]], "In Progress");
  assert.equal(r.status, 400);
  await new Promise((ok) => setTimeout(ok, 200));
  const leftovers = fs.readdirSync(UPLOAD_DIR).filter((f) => !before.has(f));
  assert.deepEqual(leftovers, []);
  // plain JSON status changes still work
  assert.equal((await call("PATCH", `/api/tasks/${t.id}/status`, T.a, { status: "In Progress" })).status, 200);
});
