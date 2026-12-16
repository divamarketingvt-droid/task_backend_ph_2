// "Connect my email" requests: new request → the organization's Admin(s) (dashboard + email);
// connected / declined → the employee (dashboard + email).
import User from "../models/User.js";
import Notification from "../models/Notification.js";
import { send, layout, button, escapeHtml, frontendUrl } from "./accountEmailService.js";

const safe = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    console.error("[mailRequest]", err.message);
    return null;
  }
};

const PROVIDER_LABEL = { gmail: "Gmail", zoho: "Zoho Mail", yahoo: "Yahoo Mail", custom: "Other (IMAP)" };

/** The Admin(s) who handle a member's request: their organization's Admin; an org-less user → Super Admins. */
export const handlersFor = async (orgId) =>
  orgId
    ? User.find({ _id: orgId, role: "Admin", status: "Active" }).select("name email preferences")
    : User.find({ role: "SuperAdmin", status: "Active" }).select("name email preferences");

export const notifyAdminsMailRequest = safe(async (request, requester) => {
  const admins = await handlersFor(request.admin_id);
  const link = `${frontendUrl()}/dashboard`;
  const provider = PROVIDER_LABEL[request.provider] || "";
  await Promise.all(
    admins.map((a) =>
      Notification.create({
        recipient: a._id,
        admin_id: request.admin_id || null,
        type: "mail_request",
        actor: requester._id,
        actorName: requester.name,
        taskName: request.email,
        message: `${requester.name} asked to connect ${request.email}${provider ? ` (${provider})` : ""} to the Email page`,
      }).catch(() => null)
    )
  );
  await Promise.all(
    admins
      .filter((a) => a.preferences?.emailNotifications !== false)
      .map((a) =>
        send({
          to: a.email,
          subject: `Email connection requested by ${requester.name}`,
          text: `Hi ${a.name},\n\n${requester.name} (${requester.email}) asked you to connect their mailbox ${request.email}${provider ? ` (${provider})` : ""} to BizBoard.${request.note ? `\n\nNote: ${request.note}` : ""}\n\nOpen your dashboard to connect it (you enter the mailbox app password) or decline: ${link}`,
          html: layout("Email connection request", `
            <p>Hi <strong>${escapeHtml(a.name)}</strong>,</p>
            <p><strong>${escapeHtml(requester.name)}</strong> (${escapeHtml(requester.email)}) asked you to connect their mailbox to BizBoard.</p>
            <table style="width:100%;border-collapse:collapse;margin:12px 0;font-size:13px">
              <tr><td style="padding:5px 0;color:#6E8799;width:110px">Mailbox</td><td><strong>${escapeHtml(request.email)}</strong></td></tr>
              ${provider ? `<tr><td style="padding:5px 0;color:#6E8799">Provider</td><td>${escapeHtml(provider)}</td></tr>` : ""}
            </table>
            ${request.note ? `<div style="padding:12px 14px;background:#F2FBFC;border-left:3px solid #16A6B8;border-radius:6px;white-space:pre-wrap">${escapeHtml(request.note)}</div>` : ""}
            ${button(link, "Open dashboard")}
            <p style="color:#6E8799;font-size:12px">Employees never see the mailbox password: you enter the app password when you connect it.</p>`),
        })
      )
  );
});

export const notifyEmployeeMailResult = safe(async (request, employee, { connected, adminName, reason = "" }) => {
  const link = `${frontendUrl()}/dashboard/email`;
  await Notification.create({
    recipient: employee._id,
    admin_id: request.admin_id || null,
    type: connected ? "mail_connected" : "mail_declined",
    actorName: adminName,
    taskName: request.email,
    message: connected
      ? `${adminName} connected your mailbox ${request.email}`
      : `${adminName} declined connecting ${request.email}${reason ? `: ${reason}` : ""}`,
  }).catch(() => null);
  const prefs = await User.findById(employee._id).select("preferences").lean();
  if (prefs?.preferences?.emailNotifications === false) return;
  await send({
    to: employee.email,
    subject: connected ? "Your mailbox is connected" : "Your email connection request was declined",
    text: connected
      ? `Hi ${employee.name},\n\n${adminName} connected your mailbox ${request.email}. Open the Email page: ${link}`
      : `Hi ${employee.name},\n\n${adminName} declined connecting ${request.email}.${reason ? `\nReason: ${reason}` : ""}`,
    html: layout(connected ? "Mailbox connected" : "Request declined", `
      <p>Hi <strong>${escapeHtml(employee.name)}</strong>,</p>
      <p>${connected
        ? `<strong>${escapeHtml(adminName)}</strong> connected your mailbox <strong>${escapeHtml(request.email)}</strong>.`
        : `<strong>${escapeHtml(adminName)}</strong> declined connecting <strong>${escapeHtml(request.email)}</strong>.`}</p>
      ${!connected && reason ? `<div style="padding:12px 14px;background:#FEF2F2;border-left:3px solid #DC2626;border-radius:6px;white-space:pre-wrap">${escapeHtml(reason)}</div>` : ""}
      ${connected ? button(link, "Open Email") : ""}`),
  });
});
