// Account emails: verification (with one-time password reveal link) and
// forgot-password notifications to the responsible administrator.
import nodemailer from "nodemailer";
import { frontendUrl as appFrontendUrl } from "../config/urls.js";

const isTest = process.env.NODE_ENV === "test";

// In tests nothing leaves the machine — messages are captured in sentMessages.
export const sentMessages = [];

const smtpUser = () => process.env.SMTP_USER?.trim();
const smtpPass = () => process.env.SMTP_PASS?.trim().replace(/\s+/g, "");

// The "From" address. It must be a sender verified in Brevo (or the Gmail account itself).
// A Brevo SMTP login (xxxx@smtp-brevo.com) is NOT a valid sender — Brevo rejects it — so the
// sender comes from MAIL_FROM_EMAIL (or MAIL_FROM), and SMTP_USER only when it is a real mailbox.
export const mailFrom = () => {
  const explicit = (process.env.MAIL_FROM_EMAIL || process.env.MAIL_FROM || "").trim();
  if (explicit) return explicit;
  const user = smtpUser() || "";
  return /@smtp-brevo\.com$/i.test(user) ? "" : user;
};
export const mailFromName = (fallback = "BizBoard") =>
  (process.env.MAIL_FROM_NAME || "").trim() || fallback;
/** e.g. "Task Management" <you@gmail.com> */
export const fromHeader = (name) => `"${mailFromName(name).replace(/"/g, "")}" <${mailFrom() || "no-reply@bizboard.local"}>`;

let transporter = null;
export const getTransporter = () => {
  if (isTest) return nodemailer.createTransport({ jsonTransport: true });
  if (!transporter) {
    const port = Number(process.env.SMTP_PORT || 587);
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port,
      secure: port === 465,
      auth: { user: smtpUser(), pass: smtpPass() },
      // Render's free plan blocks outgoing SMTP (ports 25 / 465 / 587). Fail fast instead of
      // holding the request for minutes — the admin then gets the link to share by hand.
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    });
  }
  return transporter;
};

// FRONTEND_URL, or the Vercel address in production (src/config/urls.js)
export const frontendUrl = () => appFrontendUrl();

export const escapeHtml = (value = "") =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const layout = (title, body) => `
<div style="background:#F2F8FA;padding:32px 12px;font-family:Segoe UI,Arial,sans-serif;color:#123B5D">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #D5E7EE">
    <div style="background:linear-gradient(135deg,#002858,#109080);padding:22px 26px;color:#fff">
      <div style="display:inline-block;padding:5px 9px;border-radius:9px;background:#fff">
        <img src="${frontendUrl()}/images/bizboard-logo.png" alt="BizBoard TaskFlow" height="22" style="display:block;height:22px;width:auto;border:0;font-size:12px;font-weight:700;color:#0b5160">
      </div>
      <div style="font-size:20px;font-weight:700;margin-top:4px">${escapeHtml(title)}</div>
    </div>
    <div style="padding:24px 26px;font-size:14px;line-height:1.6">${body}</div>
  </div>
</div>`;

export const button = (href, label) =>
  `<p style="margin:22px 0"><a href="${href}" style="background:#16A6B8;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:700;display:inline-block">${escapeHtml(label)}</a></p>`;

// Optional: send over HTTPS with Brevo's free plan (300 emails/day) — works where SMTP
// ports are blocked (Render free). Set BREVO_API_KEY (+ MAIL_FROM, a sender verified in Brevo).
const brevoKey = () => process.env.BREVO_API_KEY?.trim();

const sendWithBrevo = async ({ to, subject, text, html }) => {
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": brevoKey(), "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { name: mailFromName(), email: mailFrom() },
        to: [{ email: to }],
        subject,
        textContent: text,
        htmlContent: html,
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) return { sent: true };
    console.error(`[accountEmail] Brevo "${subject}" to ${to} failed: ${r.status} ${(await r.text()).slice(0, 200)}`);
  } catch (err) {
    console.error(`[accountEmail] Brevo "${subject}" to ${to} failed:`, err.message);
  }
  return { sent: false, reason: "The email could not be delivered" };
};

export const send = async ({ to, subject, text, html }) => {
  if (!isTest && brevoKey() && mailFrom()) return sendWithBrevo({ to, subject, text, html });
  if (!isTest && (!smtpUser() || !smtpPass())) {
    console.warn(`[accountEmail] SMTP not configured — "${subject}" to ${to} not sent`);
    return { sent: false, reason: "Email server (SMTP) is not configured" };
  }
  if (!isTest && !mailFrom()) {
    console.warn(`[accountEmail] MAIL_FROM_EMAIL not set — "${subject}" to ${to} not sent`);
    return { sent: false, reason: "No sender address (MAIL_FROM_EMAIL) is configured" };
  }
  try {
    await getTransporter().sendMail({
      from: fromHeader(),
      to,
      subject,
      text,
      html,
    });
    if (isTest) sentMessages.push({ to, subject, text, html });
    return { sent: true };
  } catch (err) {
    console.error(`[accountEmail] "${subject}" to ${to} failed:`, err.message);
    return { sent: false, reason: "The email could not be delivered" };
  }
};

// reason: "welcome" (new account) | "reset" (admin set a new password)
export const sendVerificationEmail = (user, token, reason = "welcome") => {
  const link = `${frontendUrl()}/verify-email/${token}`;
  const isReset = reason === "reset";
  const subject = isReset ? "Your password was reset — verify to view it" : "Verify your email to activate your account";
  const intro = isReset
    ? "Your administrator has set a new password for your account."
    : "An administrator has created an account for you.";
  const text = `Hi ${user.name},

${intro}
Open this link to verify your email. Your password will be shown ONCE, for 30 seconds:
${link}

The link expires in 24 hours and works only once. If you did not expect this email, ignore it.`;
  const html = layout(isReset ? "Password reset" : "Welcome aboard", `
    <p>Hi <strong>${escapeHtml(user.name)}</strong>,</p>
    <p>${intro} Verify your email address (<strong>${escapeHtml(user.email)}</strong>) to continue.</p>
    ${button(link, isReset ? "Verify & view new password" : "Verify email & view password")}
    <p style="color:#6E8799;font-size:12px">For your security the password is not included in this email.
    After verification it is shown <strong>once, for 30 seconds</strong>, then destroyed.
    This link expires in 24 hours and can be used only once.</p>`);
  // the link comes back too: if the email fails, the administrator can share it by hand
  return send({ to: user.email, subject, text, html }).then((result) => ({ ...result, link }));
};

export const sendResetRequestNotification = (admin, requester) => {
  const link = `${frontendUrl()}/dashboard/users`;
  const subject = `Password reset requested by ${requester.name}`;
  const text = `Hi ${admin.name},

${requester.name} (${requester.email}) forgot their password and asked for a reset.
Open the Users page to set a new password: ${link}

The user will receive a verification email to view the new password.`;
  const html = layout("Password reset request", `
    <p>Hi <strong>${escapeHtml(admin.name)}</strong>,</p>
    <p><strong>${escapeHtml(requester.name)}</strong> (${escapeHtml(requester.email)}) forgot their password and requested a reset.</p>
    ${button(link, "Open Users page")}
    <p style="color:#6E8799;font-size:12px">Set a new password from the request list. The user then receives a one-time verification link to view it.</p>`);
  return send({ to: admin.email, subject, text, html });
};
