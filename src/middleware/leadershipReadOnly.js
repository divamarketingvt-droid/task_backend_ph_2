// src/middleware/leadershipReadOnly.js
// MD / CEO accounts (role "Leadership") see the whole organization but change nothing.
// Every request that writes is refused here, whatever the route — except the person's
// own things: chat messages, notifications, push / Telegram / mailbox links, saved
// report views and page-view tracking. (Own profile and password live under /api/auth.)
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const OWN_THINGS = [
  "/api/chat",
  "/api/notifications",
  "/api/push",
  "/api/telegram",
  "/api/mail",
  "/api/reports/save",
  "/api/reports/history",
  "/api/activity/view",
  "/api/activity/logout",
];

export const isViewOnlyRole = (user) => user?.role === "Leadership";

export const leadershipReadOnly = (req, res, next) => {
  if (!isViewOnlyRole(req.user) || READ_METHODS.has(req.method)) return next();
  const path = String(req.originalUrl || "").split("?")[0];
  if (OWN_THINGS.some((p) => path === p || path.startsWith(`${p}/`))) return next();
  return res.status(403).json({
    success: false,
    message: "MD / CEO accounts can view only. Ask your App Admin to make this change.",
  });
};
