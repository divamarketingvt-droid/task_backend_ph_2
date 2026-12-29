// Old tasks from the Zoho CRM tab show the Super Admin as "Assigned by", while the real person is
// only named in the description ("Task assigned by: Anbumozhi"). This puts that person in place.
//   Preview (changes nothing):  node src/scripts/fixZohoAssignedBy.js
//   Apply:                      node src/scripts/fixZohoAssignedBy.js --apply
// Only tasks assigned by a Super Admin are touched, and only when the name matches one active member.
import "dotenv/config";
import mongoose from "mongoose";
import { pathToFileURL } from "url";
import Task from "../models/Task.js";
import User from "../models/User.js";
import { assignerFromDescription } from "../controllers/taskController.js";

export const fixZohoAssignedBy = async ({ apply = false } = {}) => {
  const supers = await User.find({ role: "SuperAdmin" }).select("_id").lean();
  const isSuper = (id) => supers.some((s) => String(s._id) === String(id));
  const tasks = await Task.find({
    assignedBy: { $in: supers.map((s) => s._id) },
    description: /task assigned by\s*:/i,
  }).select("name description admin_id assignedBy createdBy").lean();

  const fixed = [];
  const skipped = [];
  for (const t of tasks) {
    const person = await assignerFromDescription(t.description, t.admin_id);
    if (!person) {
      skipped.push({ id: String(t._id), name: t.name });
      continue;
    }
    fixed.push({ id: String(t._id), name: t.name, assignedBy: person.name });
    if (!apply) continue;
    const set = { assignedBy: person._id };
    if (!t.createdBy || isSuper(t.createdBy)) Object.assign(set, { createdBy: person._id, createdByName: person.name });
    await Task.updateOne({ _id: t._id, assignedBy: t.assignedBy }, { $set: set }, { timestamps: false });
  }
  return { fixed, skipped };
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.includes("--apply");
  try {
    await mongoose.connect(process.env.MONGO_URI);
    const { fixed, skipped } = await fixZohoAssignedBy({ apply });
    fixed.forEach((f) => console.log(`${apply ? "fixed" : "would fix"}: ${f.name} -> ${f.assignedBy}`));
    skipped.forEach((f) => console.log(`skipped (name not found or not unique): ${f.name}`));
    console.log(`${fixed.length} ${apply ? "fixed" : "to fix"}, ${skipped.length} skipped`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
  await mongoose.disconnect();
  process.exit();
}
