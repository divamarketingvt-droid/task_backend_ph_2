// API rate limits for the app itself (the Zoho integration API has its own: integrationAuth.js).
// In memory, per instance, fixed windows — no extra package or paid service.
// Limits can be changed in .env without a code change (values below are the defaults).
import { rateLimit } from "./integrationAuth.js";

const envInt = (name, fallback) => {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const MIN = 60 * 1000;
// RATE_LIMIT_DISABLED=true turns these off; the test suite runs without them unless RATE_LIMIT_TEST=true
const off = () =>
  process.env.RATE_LIMIT_DISABLED === "true" ||
  (process.env.NODE_ENV === "test" && process.env.RATE_LIMIT_TEST !== "true");
const skipIfOff = (mw) => (req, res, next) => (off() ? next() : mw(req, res, next));

/* ---------- login: FAILED attempts only (password guessing) ----------
   per email + IP: 10 / 15 min · per IP: 50 / 15 min. A successful login does not count,
   so people sharing one office IP are not locked out by each other's correct logins. */
const failBuckets = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of failBuckets) if (b.resetAt <= now) failBuckets.delete(k);
}, MIN).unref();

const failLimit = ({ prefix, keyOf, limitOf, windowMs }) => (req, res, next) => {
  if (off()) return next();
  const key = keyOf(req);
  if (!key) return next();
  const id = `${prefix}:${key}`;
  const now = Date.now();
  let b = failBuckets.get(id);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    failBuckets.set(id, b);
  }
  const limit = limitOf();
  if (b.count >= limit) {
    const wait = Math.ceil((b.resetAt - now) / 1000);
    res.set("Retry-After", String(wait));
    return res.status(429).json({
      success: false,
      code: "too_many_attempts",
      message: `Too many failed login attempts. Try again in ${Math.ceil(wait / 60)} minute${wait > 60 ? "s" : ""}.`,
    });
  }
  // count it only when the login fails
  res.on("finish", () => {
    if (res.statusCode >= 400 && res.statusCode !== 429) b.count += 1;
  });
  next();
};

const loginEmail = (req) => String(req.body?.email || "").trim().toLowerCase().slice(0, 200);

export const loginLimit = [
  failLimit({
    prefix: "login-ip",
    keyOf: (req) => req.ip,
    limitOf: () => envInt("LOGIN_FAIL_LIMIT_PER_IP", 50),
    windowMs: 15 * MIN,
  }),
  failLimit({
    prefix: "login-email",
    keyOf: (req) => loginEmail(req) && `${loginEmail(req)}|${req.ip}`,
    limitOf: () => envInt("LOGIN_FAIL_LIMIT_PER_EMAIL", 10),
    windowMs: 15 * MIN,
  }),
];

// forgot-password / verify-email: 10 per 15 min per IP
export const accountActionLimit = skipIfOff(
  rateLimit({
    prefix: "account",
    keyOf: (req) => req.ip,
    limitOf: () => envInt("ACCOUNT_ACTION_LIMIT_PER_IP", 10),
    windowMs: 15 * MIN,
  })
);

// public task page from the assignment email: 120 / min per IP
export const publicLinkLimit = skipIfOff(
  rateLimit({
    prefix: "public",
    keyOf: (req) => req.ip,
    limitOf: () => envInt("PUBLIC_RATE_LIMIT_PER_IP", 120),
  })
);

// every logged-in API call: 600 / min per user (runs after authenticate)
export const userApiLimit = skipIfOff(
  rateLimit({
    prefix: "user",
    keyOf: (req) => req.user && String(req.user._id),
    limitOf: () => envInt("API_RATE_LIMIT_PER_MIN", 600),
  })
);

export const resetLoginLimits = () => failBuckets.clear();
