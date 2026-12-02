// Roles: Super Admin, App Admin, MD, CEO, Manager, Assistant Manager, TL, Assistant TL,
// Senior Executive, Executive, Trainee, Intern. MD / CEO see everything and change nothing;
// only the App Admin / Super Admin give roles and access.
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
const CustomRole = (await import("../src/models/CustomRole.js")).default;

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
const sign = (u) => jwt.sign({ id: u._id, role: u.role }, process.env.JWT_SECRET);

before(async () => {
  await mongoose.connect(mongod.getUri());
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  const mk = (o) => User.create({ password: "Pass@123", status: "Active", emailVerified: true, ...o });
  U.admin = await mk({ name: "Admin", email: "admin@r.io", role: "Admin" });
  const org = { admin_id: U.admin._id, createdBy: U.admin._id };
  U.manager = await mk({ name: "Mona", email: "m@r.io", role: "Manager", department: "Sales", ...org });
  U.a = await mk({ name: "A", email: "a@r.io", role: "User", department: "Finance", ...org });
  U.other = await mk({ name: "Other Admin", email: "o@r.io", role: "Admin" });
  for (const k of Object.keys(U)) T[k] = sign(U[k]);
});
after(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongod.stop();
});

const roleId = async (name) => (await CustomRole.findOne({ admin_id: U.admin._id, name }).lean())._id;

test("every organization gets the standard roles, in order", async () => {
  const r = await call("GET", "/api/custom-roles", T.admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const names = r.data.data.map((x) => x.name);
  assert.deepEqual(names, ["MD", "CEO", "Manager", "Assistant Manager", "TL", "Assistant TL", "Senior Executive", "Executive", "Trainee", "Intern"]);
  const by = Object.fromEntries(r.data.data.map((x) => [x.name, x.baseRole]));
  assert.equal(by.MD, "Leadership");
  assert.equal(by.CEO, "Leadership");
  assert.equal(by.TL, "Manager");
  assert.equal(by.Intern, "User");
  assert.ok(r.data.data.every((x) => x.builtIn));
  // another organization has its own copies
  const other = await call("GET", "/api/custom-roles", T.other);
  assert.equal(other.data.data.length, 10);
  assert.ok(other.data.data.every((x) => String(x.admin_id) === String(U.other._id)));
});

test("the roles are fixed: no new ones, everyone gets one of the 12", async () => {
  const add = await call("POST", "/api/custom-roles", T.admin, { name: "Consultant" });
  assert.equal(add.status, 403);
  // a person added with only a level gets that level's title
  const r = await call("POST", "/api/users", T.admin, { name: "New", email: "new@r.io", password: "Pass@123", role: "User" });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const made = await User.findById(r.data.data._id).lean();
  assert.equal(String(made.customRole), String(await roleId("Executive")));
  // older accounts without a title get one when the user list loads
  await call("GET", "/api/users", T.admin);
  assert.equal(String((await User.findById(U.manager._id).lean()).customRole), String(await roleId("Manager")));
  assert.equal(String((await User.findById(U.a._id).lean()).customRole), String(await roleId("Executive")));
  // an old organization-made role cannot be given any more
  const legacy = await CustomRole.create({ admin_id: U.admin._id, name: "Old Role", baseRole: "User" });
  const give = await call("PUT", `/api/users/${U.a._id}`, T.admin, { customRoleId: String(legacy._id) });
  assert.equal(give.status, 400);
  // changing only the level → that level's title
  const lvl = await call("PUT", `/api/users/${made._id}`, T.admin, { role: "Manager" });
  assert.equal(lvl.status, 200, JSON.stringify(lvl.data));
  const after = await User.findById(made._id).lean();
  assert.equal(after.role, "Manager");
  assert.equal(String(after.customRole), String(await roleId("Manager")));
});

test("standard roles cannot be deleted, renamed or moved to another level", async () => {
  const md = await roleId("MD");
  assert.equal((await call("DELETE", `/api/custom-roles/${md}`, T.admin)).status, 400);
  assert.equal((await call("PUT", `/api/custom-roles/${md}`, T.admin, { name: "Boss" })).status, 400);
  assert.equal((await call("PUT", `/api/custom-roles/${md}`, T.admin, { baseRole: "Manager" })).status, 400);
  const ok = await call("PUT", `/api/custom-roles/${md}`, T.admin, { description: "Our MD" });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
});

test("only the App Admin / Super Admin manage roles and access", async () => {
  // even a Manager given every users.* permission cannot
  await call("PUT", "/api/permissions/roles/Manager", T.admin, {
    permissions: { users: ["view", "create", "edit", "delete", "assign"], tasks: ["view"] },
  });
  assert.equal((await call("POST", "/api/custom-roles", T.manager, { name: "Lead" })).status, 403);
  assert.equal((await call("PUT", "/api/permissions/roles/User", T.manager, { permissions: {} })).status, 403);
  const tl = await roleId("TL");
  const change = await call("PUT", `/api/users/${U.a._id}`, T.manager, { customRoleId: String(tl) });
  assert.equal(change.status, 403, JSON.stringify(change.data));
  // the App Admin can
  const byAdmin = await call("PUT", `/api/users/${U.a._id}`, T.admin, { customRoleId: String(await roleId("Senior Executive")) });
  assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
  await call("DELETE", "/api/permissions/roles/Manager", T.admin);
});

test("MD / CEO: created by the App Admin, view only permissions", async () => {
  const r = await call("POST", "/api/users", T.admin, {
    name: "Meera MD", email: "md@r.io", password: "Pass@123", role: "User", customRoleId: String(await roleId("MD")),
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.data.role, "Leadership");
  assert.match(r.data.message, /^MD created/);
  U.md = await User.findById(r.data.data._id);
  await User.updateOne({ _id: U.md._id }, { emailVerified: true });
  T.md = sign(U.md);

  // even if the App Admin tries to give MD more, it stays view only
  const save = await call("PUT", `/api/permissions/custom-roles/${await roleId("MD")}`, T.admin, {
    permissions: { tasks: ["view", "create", "edit", "delete"], users: ["view", "edit"] },
  });
  assert.equal(save.status, 200);
  assert.deepEqual(save.data.data.permissions.tasks, ["view"]);
  const me = await call("GET", "/api/auth/me", T.md);
  assert.equal(me.data.data.roleLabel, "MD");
  assert.equal(me.data.data.viewOnly, true);
  assert.deepEqual(me.data.data.permissions.tasks, ["view"]);
  assert.deepEqual(me.data.data.permissions.users, ["view"]);
  await call("PUT", `/api/permissions/custom-roles/${await roleId("MD")}`, T.admin, { reset: true });
});

test("MD / CEO see the whole organization", async () => {
  await Task.create({ name: "Finance task", admin_id: U.admin._id, assignedTo: U.a._id, assignedBy: U.admin._id, department: "Finance", dueDate: new Date() });
  await Task.create({ name: "Sales task", admin_id: U.admin._id, assignedTo: U.manager._id, assignedBy: U.admin._id, department: "Sales", dueDate: new Date() });
  await Task.create({ name: "Elsewhere", admin_id: U.other._id, assignedBy: U.other._id, dueDate: new Date() });
  const r = await call("GET", "/api/tasks", T.md);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const list = r.data.data?.tasks || r.data.data || r.data.tasks;
  const names = list.map((t) => t.name).sort();
  assert.deepEqual(names, ["Finance task", "Sales task"]);

  assert.equal((await call("GET", "/api/users", T.md)).status, 200);
  assert.equal((await call("GET", "/api/permissions/roles", T.md)).status, 200);
  assert.equal((await call("GET", "/api/feedback/topics", T.md)).status, 200);
  assert.equal((await call("GET", "/api/activity/users", T.md)).status, 200);
});

test("MD / CEO cannot change anything", async () => {
  const task = await Task.findOne({ name: "Finance task" });
  const tries = [
    ["POST", "/api/tasks", { name: "x", assignedUser: String(U.a._id) }],
    ["PATCH", `/api/tasks/${task._id}/status`, { status: "Completed" }],
    ["POST", `/api/tasks/${task._id}/comments`, { text: "hi" }],
    ["PUT", `/api/users/${U.a._id}`, { name: "Changed" }],
    ["POST", "/api/departments", { name: "New" }],
    ["POST", "/api/feedback/topics", { title: "x", kind: "positive", points: 1 }],
    ["PUT", "/api/permissions/roles/User", { permissions: {} }],
    ["POST", "/api/custom-roles", { name: "x" }],
    ["POST", "/api/meetings", { title: "x" }],
  ];
  for (const [m, url, body] of tries) {
    const r = await call(m, url, T.md, body);
    assert.equal(r.status, 403, `${m} ${url} → ${r.status} ${JSON.stringify(r.data)}`);
  }
  assert.equal((await Task.findById(task._id)).status, "To Do");
  // their own things still work
  assert.equal((await call("PATCH", "/api/notifications/read-all", T.md)).status, 200);
});

test("MD / CEO are not offered as task assignees", async () => {
  const r = await call("GET", "/api/users/assignable", T.admin);
  assert.ok(!r.data.data.some((u) => String(u._id) === String(U.md._id)));
  const t = await call("POST", "/api/tasks", T.admin, { name: "For MD", assignedUser: String(U.md._id), dueDate: "2030-01-01" });
  assert.notEqual(t.status, 201);
});
