// Chat presence: who is online right now (has the app open) and when others were last seen.
// A person is "online" while at least one of their browser tabs holds a Socket.IO connection.
// When the last tab closes, User.lastSeenAt is set and everyone in the organization is told.
import User from "../models/User.js";

const openTabs = new Map(); // userId → number of open connections

export const orgRoomOf = (user) => {
  if (!user) return null;
  if (user.role === "SuperAdmin") return "org:all";
  const org = user.admin_id || (user.role === "Admin" ? user._id : user.createdBy);
  return org ? `org:${String(org)}` : null;
};

export const isOnline = (userId) => (openTabs.get(String(userId)) || 0) > 0;

// adds { online, lastSeenAt } to a user (plain object)
export const withPresence = (u) =>
  u && u._id ? { ...u, online: isOnline(u._id), lastSeenAt: u.lastSeenAt || null } : u;

const announce = (io, user, payload) => {
  const room = orgRoomOf(user);
  let target = io.to("org:all"); // the Super Admin sees every organization
  if (room && room !== "org:all") target = io.to(room).to("org:all");
  target.emit("presence:update", payload);
};

export const userConnected = (io, user) => {
  const id = String(user._id);
  const before = openTabs.get(id) || 0;
  openTabs.set(id, before + 1);
  if (before === 0) announce(io, user, { userId: id, online: true, lastSeenAt: null });
};

export const userDisconnected = async (io, user) => {
  const id = String(user._id);
  const left = (openTabs.get(id) || 1) - 1;
  if (left > 0) {
    openTabs.set(id, left);
    return;
  }
  openTabs.delete(id);
  const now = new Date();
  await User.updateOne({ _id: user._id }, { $set: { lastSeenAt: now } }).catch(() => {});
  announce(io, user, { userId: id, online: false, lastSeenAt: now.toISOString() });
};

export const resetPresence = () => openTabs.clear();
