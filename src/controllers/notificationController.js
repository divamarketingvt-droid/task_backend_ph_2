import mongoose from "mongoose";
import Notification from "../models/Notification.js";
import User from "../models/User.js";

// Admin → every notification of their organization · Super Admin → every notification.
// Everyone else only ever gets their own.
const everyoneFilter = async (user) => {
  if (user.role === "SuperAdmin") return {};
  const members = await User.find({ $or: [{ _id: user._id }, { admin_id: user._id }, { createdBy: user._id, admin_id: null }] }).distinct("_id");
  return { $or: [{ admin_id: user._id }, { recipient: { $in: members } }] };
};

// GET /api/notifications?unread=true&limit=20  — only MY notifications
// GET /api/notifications?scope=all&limit=50     — Admin / Super Admin: everyone's (read-only feed)
export const getMyNotifications = async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    if (req.query.scope === "all") {
      if (!["Admin", "SuperAdmin"].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: "Only Admin and Super Admin can see everyone's notifications" });
      }
      const filter = await everyoneFilter(req.user);
      if (req.query.type) filter.type = String(req.query.type);
      const [items, unread] = await Promise.all([
        Notification.find(filter).sort({ createdAt: -1 }).limit(limit).populate("recipient", "name department").lean(),
        Notification.countDocuments({ recipient: req.user._id, read: false }),
      ]);
      const data = items.map((n) => ({
        ...n,
        recipientName: n.recipient?.name || "",
        recipientDepartment: n.recipient?.department || "",
        recipient: n.recipient?._id || n.recipient,
        mine: String(n.recipient?._id || n.recipient) === String(req.user._id),
      }));
      return res.json({ success: true, scope: "all", unread, count: data.length, data });
    }
    const filter = { recipient: req.user._id };
    if (req.query.unread === "true") filter.read = false;
    if (req.query.type) filter.type = String(req.query.type);

    const [items, unread] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
      Notification.countDocuments({ recipient: req.user._id, read: false }),
    ]);
    res.json({ success: true, unread, count: items.length, data: items });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH /api/notifications/:id/read
export const markNotificationRead = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid notification ID" });
    }
    const n = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient: req.user._id },
      { read: true },
      { new: true }
    );
    if (!n) return res.status(404).json({ success: false, message: "Notification not found" });
    res.json({ success: true, data: n });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// PATCH /api/notifications/read-all
export const markAllNotificationsRead = async (req, res) => {
  try {
    const r = await Notification.updateMany({ recipient: req.user._id, read: false }, { read: true });
    res.json({ success: true, updated: r.modifiedCount });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
