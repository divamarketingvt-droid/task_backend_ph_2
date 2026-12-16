// /api/work-schedules — Work Scheduler entries (planned work per day).
// Everyone: their own. Manager: + their department. Admin / MD-CEO: the whole organization. Super Admin: all.
import express from "express";
import mongoose from "mongoose";
import WorkSchedule, { SCHEDULE_STATUSES } from "../models/WorkSchedule.js";
import User from "../models/User.js";
import Task from "../models/Task.js";

const router = express.Router();

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^$|^\d{2}:\d{2}$/;
const validId = (id) => mongoose.Types.ObjectId.isValid(String(id || ""));
const orgOf = (u) => (u.role === "Admin" ? u._id : u.admin_id || u.createdBy || null);
const seesOrg = (u) => ["Admin", "Leadership"].includes(u.role);
// Admin / Super Admin may plan work for someone else in the organization
const plansForOthers = (u) => ["Admin", "SuperAdmin"].includes(u.role);

// which entries this person may see
const visibleFilter = (u) => {
  if (u.role === "SuperAdmin") return {};
  if (seesOrg(u)) return { admin_id: orgOf(u) };
  if (u.role === "Manager" && u.department) {
    return { admin_id: orgOf(u), $or: [{ user: u._id }, { department: u.department }] };
  }
  return { user: u._id };
};

// may change / delete this entry: its owner, or the organization's Admin / a Super Admin
const canEdit = (u, entry) =>
  String(entry.user?._id || entry.user) === String(u._id) ||
  u.role === "SuperAdmin" ||
  (u.role === "Admin" && String(entry.admin_id) === String(u._id));

const shape = (e) => ({
  id: e._id,
  user: e.user?._id || e.user,
  userName: e.user?.name || "",
  department: e.department,
  title: e.title,
  date: e.date,
  startTime: e.startTime,
  endTime: e.endTime,
  notes: e.notes,
  status: e.status,
  task: e.task?._id || e.task || null,
  taskName: e.task?.name || "",
  createdByName: e.createdByName,
  createdAt: e.createdAt,
});

const bad = (res, message, status = 400) => res.status(status).json({ success: false, message });

// fields from the body, checked; partial = only the given ones (PATCH)
const readFields = (body = {}, partial = false) => {
  const out = {};
  if (!partial || body.title !== undefined) {
    const title = String(body.title || "").trim();
    if (!title) return { error: "Enter what the work is" };
    if (title.length > 200) return { error: "The title can be at most 200 characters" };
    out.title = title;
  }
  if (!partial || body.date !== undefined) {
    if (!DAY_RE.test(String(body.date || ""))) return { error: "Pick a valid date" };
    out.date = String(body.date);
  }
  for (const k of ["startTime", "endTime"]) {
    if (body[k] !== undefined) {
      if (!TIME_RE.test(String(body[k] || ""))) return { error: "Times must be HH:MM" };
      out[k] = String(body[k] || "");
    }
  }
  if (body.notes !== undefined) out.notes = String(body.notes || "").trim().slice(0, 2000);
  if (body.status !== undefined) {
    if (!SCHEDULE_STATUSES.includes(body.status)) return { error: "Status must be Planned or Done" };
    out.status = body.status;
  }
  if (body.task !== undefined) {
    if (body.task && !validId(body.task)) return { error: "Invalid task" };
    out.task = body.task || null;
  }
  return { fields: out };
};

const timesOk = (f) => !(f.startTime && f.endTime && f.endTime < f.startTime);

// GET /api/work-schedules?from=YYYY-MM-DD&to=YYYY-MM-DD&user=&mine=1
router.get("/", async (req, res, next) => {
  try {
    const filter = visibleFilter(req.user);
    const { from, to, user, mine, status, search } = req.query;
    if (from || to) {
      if ((from && !DAY_RE.test(from)) || (to && !DAY_RE.test(to))) return bad(res, "Invalid date range");
      filter.date = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    }
    if (mine === "1" || mine === "true") filter.user = req.user._id;
    else if (user) {
      if (!validId(user)) return bad(res, "Invalid user");
      filter.user = new mongoose.Types.ObjectId(String(user));
    }
    if (status && SCHEDULE_STATUSES.includes(status)) filter.status = status;
    if (search) {
      const q = String(search).trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (q) filter.title = { $regex: q, $options: "i" };
    }
    const list = await WorkSchedule.find(filter)
      .populate("user", "name")
      .populate("task", "name")
      .sort({ date: 1, startTime: 1, createdAt: 1 })
      .limit(2000)
      .lean();
    res.json({ success: true, data: list.map(shape) });
  } catch (err) {
    next(err);
  }
});

// POST /api/work-schedules { title, date, startTime?, endTime?, notes?, task?, user? }
router.post("/", async (req, res, next) => {
  try {
    const { fields, error } = readFields(req.body);
    if (error) return bad(res, error);
    if (!timesOk({ startTime: fields.startTime, endTime: fields.endTime })) return bad(res, "The end time is before the start time");

    // whose work: me, or (Admin / Super Admin) someone in the organization
    let owner = req.user;
    if (req.body.user && String(req.body.user) !== String(req.user._id)) {
      if (!plansForOthers(req.user)) return bad(res, "You can only plan your own work", 403);
      if (!validId(req.body.user)) return bad(res, "Invalid user");
      owner = await User.findById(req.body.user).select("name role department admin_id createdBy").lean();
      const sameOrg = owner && (req.user.role === "SuperAdmin" || String(orgOf(owner)) === String(req.user._id));
      if (!sameOrg) return bad(res, "User not found", 404);
    }
    if (fields.task) {
      const task = await Task.findOne({ _id: fields.task, ...req.scope }).select("_id").lean();
      if (!task) return bad(res, "Task not found", 404);
    }

    const entry = await WorkSchedule.create({
      ...fields,
      user: owner._id,
      admin_id: orgOf(owner),
      department: owner.department || "",
      createdBy: req.user._id,
      createdByName: req.user.name || "",
    });
    await entry.populate([{ path: "user", select: "name" }, { path: "task", select: "name" }]);
    res.status(201).json({ success: true, message: "Added to the schedule", data: shape(entry) });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/work-schedules/:id — edit / mark done
router.patch("/:id", async (req, res, next) => {
  try {
    if (!validId(req.params.id)) return bad(res, "Invalid entry");
    const entry = await WorkSchedule.findById(req.params.id);
    if (!entry || !canEdit(req.user, entry)) return bad(res, "Entry not found", 404);
    const { fields, error } = readFields(req.body, true);
    if (error) return bad(res, error);
    if (!timesOk({ startTime: fields.startTime ?? entry.startTime, endTime: fields.endTime ?? entry.endTime })) {
      return bad(res, "The end time is before the start time");
    }
    if (fields.task) {
      const task = await Task.findOne({ _id: fields.task, ...req.scope }).select("_id").lean();
      if (!task) return bad(res, "Task not found", 404);
    }
    Object.assign(entry, fields);
    await entry.save();
    await entry.populate([{ path: "user", select: "name" }, { path: "task", select: "name" }]);
    res.json({ success: true, message: "Schedule updated", data: shape(entry) });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/work-schedules/:id
router.delete("/:id", async (req, res, next) => {
  try {
    if (!validId(req.params.id)) return bad(res, "Invalid entry");
    const entry = await WorkSchedule.findById(req.params.id);
    if (!entry || !canEdit(req.user, entry)) return bad(res, "Entry not found", 404);
    await entry.deleteOne();
    res.json({ success: true, message: "Removed from the schedule" });
  } catch (err) {
    next(err);
  }
});

export default router;
