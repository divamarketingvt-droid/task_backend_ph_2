import mongoose from "mongoose";

// Organization-defined roles (like departments): e.g. "Consultant", "Team Lead".
// Each sits on a base access level (Manager / User) and may override its permissions.
const customRoleSchema = new mongoose.Schema(
  {
    admin_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    name: { type: String, required: [true, "Role name is required"], trim: true, maxlength: 60 },
    description: { type: String, trim: true, default: "", maxlength: 300 },
    baseRole: { type: String, enum: ["Leadership", "Manager", "User"], default: "User" },
    // One of BUILT_IN_ROLES (MD, CEO, … Intern): name and level are fixed, it cannot be deleted
    builtIn: { type: Boolean, default: false },
    // order on the Roles / Users pages (built-in titles highest first, then the organization's own)
    rank: { type: Number, default: 100 },
    // null → same permissions as the base role in this organization
    permissions: { type: mongoose.Schema.Types.Mixed, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, minimize: false }
);

customRoleSchema.index(
  { admin_id: 1, name: 1 },
  { unique: true, collation: { locale: "en", strength: 2 } } // case-insensitive per org
);

export default mongoose.models.CustomRole || mongoose.model("CustomRole", customRoleSchema);
