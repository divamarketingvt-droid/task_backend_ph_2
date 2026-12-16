import mongoose from "mongoose";

// "Connect my email" requests. Employees don't hold their mailbox password:
// they ask, and their organization's Admin connects the mailbox for them (or declines).
const mailConnectRequestSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    // organization that handles it (the Admin's id)
    admin_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    provider: { type: String, enum: ["gmail", "zoho", "yahoo", "custom", ""], default: "" },
    note: { type: String, trim: true, maxlength: 500, default: "" },
    status: { type: String, enum: ["Pending", "Connected", "Declined", "Cancelled"], default: "Pending", index: true },
    reason: { type: String, trim: true, maxlength: 500, default: "" }, // why it was declined
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    resolvedByName: { type: String, default: "" },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export default mongoose.models.MailConnectRequest || mongoose.model("MailConnectRequest", mailConnectRequestSchema);
