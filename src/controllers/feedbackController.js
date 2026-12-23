import mongoose from "mongoose";
import User from "../models/User.js";
import { FEEDBACK_KINDS, FeedbackRemark, FeedbackTopic } from "../models/Feedback.js";
import { ASSIGNABLE_ROLES } from "../config/permissions.js";

/* =========================================================
   Positive & Negative — Admin / SuperAdmin only (routes/feedbackRoutes.js)
   GET    /api/feedback/topics                 list (both kinds)
   POST   /api/feedback/topics                 { title, kind, points, description }
   PUT    /api/feedback/topics/:id             same fields + active
   DELETE /api/feedback/topics/:id             (remarks already given keep their text)
   GET    /api/feedback/remarks?user=&kind=    newest first + per-person totals
   POST   /api/feedback/remarks                { user, topic, points?, note } → points (Admin's number, else the topic's) added to / taken off the score
   DELETE /api/feedback/remarks/:id            undoes the points exactly
   GET    /api/feedback/people                 members who can receive remarks
========================================================= */

const fail = (res, status, message) => res.status(status).json({ success: false, message });

// App Admin / MD / CEO → own organization; SuperAdmin → the organization picked with ?adminId / body.adminId
const orgOf = (req) => {
  if (req.user.role !== "SuperAdmin") return req.adminId;
  const pick = req.query.adminId || req.body?.adminId;
  return pick && mongoose.isValidObjectId(pick) ? pick : null;
};
const needOrg = (req, res) => {
  const org = orgOf(req);
  if (!org) fail(res, 400, "Pick the organization (adminId)");
  return org;
};

const memberFilter = (orgId) => ({
  role: { $in: ASSIGNABLE_ROLES }, // MD / CEO are not scored
  $or: [{ admin_id: orgId }, { createdBy: orgId, admin_id: null }],
});

const cleanTopic = (body, { partial = false } = {}) => {
  const out = {};
  if (!partial || body.title !== undefined) {
    const title = String(body.title || "").trim().slice(0, 120);
    if (!title) return { error: "Enter the topic name" };
    out.title = title;
  }
  if (!partial || body.kind !== undefined) {
    if (!FEEDBACK_KINDS.includes(body.kind)) return { error: "Pick Positive or Negative" };
    out.kind = body.kind;
  }
  if (!partial || body.points !== undefined) {
    const points = Math.abs(Math.round(Number(body.points) || 0));
    if (points > 100) return { error: "Points can be 0–100" };
    out.points = points;
  }
  if (body.description !== undefined) out.description = String(body.description || "").trim().slice(0, 500);
  if (partial && body.active !== undefined) out.active = Boolean(body.active);
  return { value: out };
};

/* ---------- topics ---------- */
export const listTopics = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  const topics = await FeedbackTopic.find({ admin_id: org }).sort({ kind: -1, title: 1 }).lean();
  const counts = await FeedbackRemark.aggregate([
    { $match: { admin_id: new mongoose.Types.ObjectId(String(org)), topic: { $ne: null } } },
    { $group: { _id: "$topic", n: { $sum: 1 } } },
  ]);
  const used = new Map(counts.map((c) => [String(c._id), c.n]));
  res.json({ success: true, data: topics.map((t) => ({ ...t, remarkCount: used.get(String(t._id)) || 0 })) });
};

export const createTopic = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  const { value, error } = cleanTopic(req.body);
  if (error) return fail(res, 400, error);
  const clash = await FeedbackTopic.exists({
    admin_id: org,
    kind: value.kind,
    title: { $regex: `^${value.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" },
  });
  if (clash) return fail(res, 409, `A ${value.kind} topic named "${value.title}" already exists`);
  const topic = await FeedbackTopic.create({ ...value, admin_id: org, createdBy: req.user._id });
  res.status(201).json({ success: true, message: "Topic added", data: topic });
};

export const updateTopic = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, "Invalid topic");
  const { value, error } = cleanTopic(req.body, { partial: true });
  if (error) return fail(res, 400, error);
  const topic = await FeedbackTopic.findOneAndUpdate({ _id: req.params.id, admin_id: org }, { $set: value }, { new: true });
  if (!topic) return fail(res, 404, "Topic not found");
  res.json({ success: true, message: "Topic updated", data: topic });
};

export const deleteTopic = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, "Invalid topic");
  const topic = await FeedbackTopic.findOneAndDelete({ _id: req.params.id, admin_id: org });
  if (!topic) return fail(res, 404, "Topic not found");
  // remarks already given stay (they carry the topic name)
  await FeedbackRemark.updateMany({ topic: topic._id }, { $set: { topic: null } });
  res.json({ success: true, message: "Topic deleted" });
};

/* ---------- people ---------- */
export const listPeople = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  const people = await User.find({ ...memberFilter(org), status: { $ne: "Inactive" } })
    .select("name email department role points")
    .sort({ name: 1 })
    .lean();
  res.json({ success: true, data: people });
};

/* ---------- remarks ---------- */
export const listRemarks = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  const filter = { admin_id: org };
  if (req.query.user && mongoose.isValidObjectId(req.query.user)) filter.user = req.query.user;
  if (FEEDBACK_KINDS.includes(req.query.kind)) filter.kind = req.query.kind;
  const limit = Math.min(Number(req.query.limit) || 200, 500);
  const remarks = await FeedbackRemark.find(filter).sort({ createdAt: -1 }).limit(limit).lean();

  // per person: how many positive / negative, and the net points from remarks
  const totals = await FeedbackRemark.aggregate([
    { $match: { admin_id: new mongoose.Types.ObjectId(String(org)) } },
    {
      $group: {
        _id: "$user",
        userName: { $last: "$userName" },
        positive: { $sum: { $cond: [{ $eq: ["$kind", "positive"] }, 1, 0] } },
        negative: { $sum: { $cond: [{ $eq: ["$kind", "negative"] }, 1, 0] } },
        net: { $sum: "$points" },
      },
    },
    { $sort: { net: -1, userName: 1 } },
  ]);
  res.json({ success: true, data: remarks, totals });
};

export const createRemark = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  const { user: userId, topic: topicId } = req.body;
  if (!mongoose.isValidObjectId(userId)) return fail(res, 400, "Pick the person");
  if (!mongoose.isValidObjectId(topicId)) return fail(res, 400, "Pick a topic");
  const [person, topic] = await Promise.all([
    User.findOne({ _id: userId, ...memberFilter(org) }).select("name email points"),
    FeedbackTopic.findOne({ _id: topicId, admin_id: org }),
  ]);
  if (!person) return fail(res, 404, "That person is not in your organization");
  if (!topic) return fail(res, 404, "Topic not found");
  if (!topic.active) return fail(res, 400, "This topic is switched off");

  // the Admin sets the points for this remark (the topic's points are only the suggestion)
  let amount = topic.points;
  if (req.body.points !== undefined && req.body.points !== null && req.body.points !== "") {
    const n = Math.abs(Math.round(Number(req.body.points)));
    if (!Number.isFinite(n) || n > 100) return fail(res, 400, "Points can be 0–100");
    amount = n;
  }
  const signed = topic.kind === "negative" ? -amount : amount;
  // the score never goes below 0 — remember what really changed so a delete undoes exactly that
  const before = person.points || 0;
  const after = Math.max(0, before + signed);
  const applied = after - before;
  if (applied) await User.updateOne({ _id: person._id }, { $inc: { points: applied } });

  const remark = await FeedbackRemark.create({
    admin_id: org,
    user: person._id,
    userName: person.name || person.email,
    topic: topic._id,
    topicTitle: topic.title,
    kind: topic.kind,
    points: signed,
    appliedPoints: applied,
    note: String(req.body.note || "").trim().slice(0, 1000),
    givenBy: req.user._id,
    givenByName: req.user.name || req.user.email || "",
  });
  res.status(201).json({
    success: true,
    message: `${topic.kind === "positive" ? "Positive" : "Negative"} remark given to ${remark.userName}${signed ? ` (${signed > 0 ? "+" : ""}${signed} points)` : ""}`,
    data: remark,
    score: after,
  });
};

export const deleteRemark = async (req, res) => {
  const org = needOrg(req, res);
  if (!org) return;
  if (!mongoose.isValidObjectId(req.params.id)) return fail(res, 400, "Invalid remark");
  const remark = await FeedbackRemark.findOneAndDelete({ _id: req.params.id, admin_id: org });
  if (!remark) return fail(res, 404, "Remark not found");
  if (remark.appliedPoints) {
    const user = await User.findByIdAndUpdate(remark.user, { $inc: { points: -remark.appliedPoints } }, { new: true }).select("points");
    if (user && user.points < 0) await User.updateOne({ _id: user._id }, { points: 0 });
  }
  res.json({ success: true, message: "Remark removed and its points undone" });
};
