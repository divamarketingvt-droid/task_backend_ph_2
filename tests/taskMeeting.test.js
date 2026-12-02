// "Schedule a meeting" in the task form: only when switched on, a meeting is created for the task.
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
const Meeting = (await import("../src/models/Meeting.js")).default;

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

const due = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
const start = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
const baseTask = (extra) => ({ assignedUser: "a@e.io", department: "Sales", startDate: start, dueDate: due, ...extra });

test("no meeting unless the option is switched on", async () => {
  const r = await call("POST", "/api/tasks", T.admin, baseTask({ name: "No meeting" }));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.data.meeting, null);
  const off = await call("POST", "/api/tasks", T.admin, baseTask({ name: "Off", meeting: { enabled: false, meetingDate: start } }));
  assert.equal(off.data.data.meeting, null);
  assert.equal(await Meeting.countDocuments(), 0);
});

test("invalid meeting details stop the task from being created", async () => {
  const before = await Task.countDocuments();
  const noTime = await call("POST", "/api/tasks", T.admin, baseTask({ name: "Bad", meeting: { enabled: true, meetingDate: start } }));
  assert.equal(noTime.status, 400);
  assert.match(noTime.data.message, /start time/);
  const backwards = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "Bad", meeting: { enabled: true, meetingDate: start, startTime: "11:00", endTime: "10:00" },
  }));
  assert.equal(backwards.status, 400);
  const offlineNoPlace = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "Bad", meeting: { enabled: true, meetingDate: start, startTime: "10:00", meetingType: "Offline" },
  }));
  assert.equal(offlineNoPlace.status, 400);
  assert.equal(await Task.countDocuments(), before);
});

test("switched on: one meeting for every copy, assignees invited, shown on the task", async () => {
  const r = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "Launch plan",
    assignedUser: undefined,
    assignedUsers: ["a@e.io", "c@e.io"],
    meeting: { enabled: true, meetingDate: start, startTime: "10:00", endTime: "10:30", meetingType: "Offline", location: "Room 2", agenda: "Kick-off" },
  }));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const [t1, t2] = r.data.data;
  assert.ok(t1.meeting?.id);
  assert.equal(String(t1.meeting.id), String(t2.meeting.id));
  assert.equal(t1.meeting.meetingDate, start);
  assert.equal(t1.meeting.startTime, "10:00");
  assert.equal(t1.meeting.location, "Room 2");

  const meeting = await Meeting.findById(t1.meeting.id).lean();
  assert.equal(meeting.title, `${t1.taskCode} · Launch plan`);
  assert.equal(meeting.agenda, "Kick-off");
  assert.deepEqual(meeting.attendees.map((a) => a.email).sort(), ["a@e.io", "c@e.io"]);
  assert.equal(String(meeting.task.taskId), String(t1.id));

  // still there after an edit and in the list
  const edited = await call("PUT", `/api/tasks/${t1.id}`, T.admin, { name: "Launch plan v2" });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(String(edited.data.data.meeting?.id), String(t1.meeting.id));
  const list = await call("GET", "/api/tasks", T.a);
  assert.ok(list.data.data.some((t) => t.meeting && String(t.meeting.id) === String(t1.meeting.id)));
  // the assignee sees the meeting in their meetings list
  const mine = await call("GET", "/api/meetings", T.a);
  assert.ok(mine.data.data.some((m) => String(m._id) === String(t1.meeting.id)));
});

test("an online meeting gets a video call link", async () => {
  const r = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "Online sync", meeting: { enabled: true, meetingDate: start, startTime: "15:00", meetingType: "Online" },
  }));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.ok(r.data.data.meeting.videoLink, JSON.stringify(r.data));
});

test("pick an existing MoM meeting: linked, no new meeting, assignees added once", async () => {
  const mom = await call("POST", "/api/meetings", T.admin, {
    title: "Weekly review", meetingDate: start, startTime: "09:00", meetingType: "Offline", location: "HQ",
    attendees: [{ name: "A", email: "a@e.io", userId: U.a._id }],
  });
  assert.equal(mom.status, 201, JSON.stringify(mom.data));
  const meetingId = mom.data.data._id;
  const before = await Meeting.countDocuments();

  const r = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "From review", assignedUser: undefined, assignedUsers: ["a@e.io", "c@e.io"], meeting: { enabled: true, meetingId },
  }));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.match(r.data.message, /linked to the meeting/);
  assert.ok(r.data.data.every((t) => String(t.meeting?.id) === String(meetingId)));
  assert.equal(await Meeting.countDocuments(), before);

  const linked = await Meeting.findById(meetingId).lean();
  assert.deepEqual(linked.attendees.map((a) => a.email).sort(), ["a@e.io", "c@e.io"]);
  assert.equal(linked.task.name, "From review");
});

test("a MoM meeting the person cannot see, or a cancelled one, is refused", async () => {
  // A (a User) is not invited to this one
  const other = await call("POST", "/api/meetings", T.admin, {
    title: "Private", meetingDate: start, startTime: "09:00", meetingType: "Offline", location: "HQ", attendees: [],
  });
  const before = await Task.countDocuments();
  const hidden = await call("POST", "/api/tasks", T.a, baseTask({
    name: "x", meeting: { enabled: true, meetingId: other.data.data._id },
  }));
  assert.equal(hidden.status, 400, JSON.stringify(hidden.data));
  assert.match(hidden.data.message, /not found in MoM/);

  await Meeting.updateOne({ _id: other.data.data._id }, { status: "Cancelled" });
  const cancelled = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "x", meeting: { enabled: true, meetingId: other.data.data._id },
  }));
  assert.equal(cancelled.status, 400);
  assert.match(cancelled.data.message, /cancelled/);
  const bad = await call("POST", "/api/tasks", T.admin, baseTask({ name: "x", meeting: { enabled: true, meetingId: "nope" } }));
  assert.equal(bad.status, 400);
  assert.equal(await Task.countDocuments(), before);
});

test("meeting link generated in the form is the one the meeting gets", async () => {
  const gen = await call("POST", "/api/tasks/meeting-link", T.admin);
  assert.equal(gen.status, 200, JSON.stringify(gen.data));
  const { videoRoomId, videoLink, videoRoomToken } = gen.data.data;
  assert.match(videoLink, new RegExp(`/meet/${videoRoomId}$`));

  const r = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "Linked call",
    meeting: { enabled: true, meetingDate: start, startTime: "11:00", meetingType: "Online", videoRoomId, videoRoomToken },
  }));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.data.meeting.videoLink, videoLink);
  assert.equal((await Meeting.findById(r.data.data.meeting.id).lean()).videoRoomId, videoRoomId);

  // the same link cannot be used again
  const again = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "Reuse", meeting: { enabled: true, meetingDate: start, startTime: "12:00", meetingType: "Online", videoRoomId, videoRoomToken },
  }));
  assert.equal(again.status, 400);
  assert.match(again.data.message, /already used/);
});

test("a forged or someone else's meeting link is refused", async () => {
  const mine = (await call("POST", "/api/tasks/meeting-link", T.admin)).data.data;
  const forged = await call("POST", "/api/tasks", T.admin, baseTask({
    name: "Forged", meeting: { enabled: true, meetingDate: start, startTime: "11:00", videoRoomId: "A".repeat(22), videoRoomToken: mine.videoRoomToken },
  }));
  assert.equal(forged.status, 400);
  assert.match(forged.data.message, /not valid/);

  // a plain User may not create tasks here, so check the signature directly
  const { isReservedRoomValid } = await import("../src/services/videoRoomService.js");
  assert.equal(isReservedRoomValid(String(U.a._id), mine.videoRoomId, mine.videoRoomToken), false);
  assert.equal(isReservedRoomValid(String(U.admin._id), mine.videoRoomId, mine.videoRoomToken), true);
});
