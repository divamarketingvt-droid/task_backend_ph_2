import mongoose from "mongoose";

/* =========================================================
   Positive & Negative (Admin only)
   Topic  — what a remark is about: + "On-time delivery" (+5) / − "Missed deadline" (−5)
   Remark — a topic given to one person, with a note; its points go to (or come off) their score
========================================================= */

export const FEEDBACK_KINDS = ["positive", "negative"];

const topicSchema = new mongoose.Schema(
  {
    admin_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    kind: { type: String, enum: FEEDBACK_KINDS, required: true },
    // always stored as a positive number; the kind gives the sign
    points: { type: Number, min: 0, max: 100, default: 0 },
    description: { type: String, trim: true, maxlength: 500, default: "" },
    active: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);
topicSchema.index({ admin_id: 1, kind: 1, title: 1 });

const remarkSchema = new mongoose.Schema(
  {
    admin_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    userName: { type: String, default: "" },
    topic: { type: mongoose.Schema.Types.ObjectId, ref: "FeedbackTopic", default: null },
    // copied so the remark still reads right if the topic is renamed or removed later
    topicTitle: { type: String, required: true },
    kind: { type: String, enum: FEEDBACK_KINDS, required: true },
    points: { type: Number, default: 0 }, // signed: +5 / −5
    // what really changed on the person's score (a score never goes below 0) — undone exactly on delete
    appliedPoints: { type: Number, default: 0 },
    note: { type: String, trim: true, maxlength: 1000, default: "" },
    givenBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    givenByName: { type: String, default: "" },
  },
  { timestamps: true }
);
remarkSchema.index({ admin_id: 1, createdAt: -1 });

export const FeedbackTopic = mongoose.models.FeedbackTopic || mongoose.model("FeedbackTopic", topicSchema);
export const FeedbackRemark = mongoose.models.FeedbackRemark || mongoose.model("FeedbackRemark", remarkSchema);
