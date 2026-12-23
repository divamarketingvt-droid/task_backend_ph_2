import express from "express";
import {
  login,
  getMyProfile,
  updateMyProfile,
  updateMyPreferences,
  changePassword,
  verifyEmail,
  forgotPassword,
} from "../controllers/authController.js";
import { authenticate } from "../middleware/auth.js";
import { requirePermission } from "../middleware/permissionMiddleware.js";
import { decryptLoginBody, getLoginKey } from "../services/loginEncryption.js";
import { loginLimit, accountActionLimit } from "../middleware/apiRateLimit.js";

const router = express.Router();

// Public key the login page uses to encrypt { email, password } before sending
router.get("/login-key", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data: getLoginKey() });
});
// { encrypted } is decrypted first; the login logic itself is unchanged
router.post("/login", decryptLoginBody, ...loginLimit, login); // failed logins are rate limited
// Public — one-time email verification + password reveal, and forgot-password requests
router.post("/verify-email", accountActionLimit, verifyEmail);
router.post("/forgot-password", accountActionLimit, forgotPassword);
router.get("/me", authenticate, getMyProfile);
router.put("/me", authenticate, requirePermission("settings", "edit"), updateMyProfile);
router.put("/me/preferences", authenticate, requirePermission("settings", "edit"), updateMyPreferences);
// Password change is account security — always allowed for the account owner
router.put("/change-password", authenticate, changePassword);

export default router;
