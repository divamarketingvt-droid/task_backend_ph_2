import express from "express";
import { requirePermission } from "../middleware/permissionMiddleware.js";
import { authorize } from "../middleware/role.js";
import {
  listCustomRoles,
  createCustomRole,
  updateCustomRole,
  deleteCustomRole,
} from "../controllers/customRoleController.js";

const router = express.Router();

router.get("/", requirePermission("users", "view"), listCustomRoles);
// Creating / changing roles = handing out access → App Admin and Super Admin only
const accessGivers = authorize("Admin", "SuperAdmin");
router.post("/", accessGivers, createCustomRole);
router.put("/:id", accessGivers, updateCustomRole);
router.delete("/:id", accessGivers, deleteCustomRole);

export default router;
