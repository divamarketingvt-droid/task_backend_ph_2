import mongoose from "mongoose";

// Work Scheduler: a person's planned work for a day (title, time slot, notes).
// Shown on the Dashboard "Work Scheduler" card next to the tasks due that day.
// The owner sees their own; Admin / MD-CEO see everyone's in the organization (Tasks → Schedules).
export const SCHEDULE_STATUSES = ["Planned", "Done"];

const workScheduleSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    admin_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    department: { type: String, default: "", trim: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/, index: true }, // local day "YYYY-MM-DD"
    startTime: { type: String, default: "", match: /^$|^\d{2}:\d{2}$/ },
    endTime: { type: String, default: "", match: /^$|^\d{2}:\d{2}$/ },
    notes: { type: String, default: "", trim: true, maxlength: 2000 },
    status: { type: String, enum: SCHEDULE_STATUSES, default: "Planned" },
    task: { type: mongoose.Schema.Types.ObjectId, ref: "Task", default: null }, // optional: the task this work is for
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true }
);

workScheduleSchema.index({ admin_id: 1, date: 1 });

export default mongoose.models.WorkSchedule || mongoose.model("WorkSchedule", workScheduleSchema);
