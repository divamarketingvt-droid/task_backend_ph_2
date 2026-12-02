import CustomRole from "../models/CustomRole.js";
import User from "../models/User.js";
import { BUILT_IN_ROLES } from "../config/permissions.js";

// The roles are fixed: someone added with only a level gets this title
export const DEFAULT_TITLE = { Leadership: "MD", Manager: "Manager", User: "Executive" };

/* Every organization gets the standard job titles (MD, CEO, Manager, … Intern) as roles.
   Idempotent: a title the organization already has (same name, any case) is only marked
   built-in and put in order — its level and permissions are left as they are. */
const done = new Set(); // organizations already checked in this process

export const ensureBuiltInRoles = async (adminId) => {
  if (!adminId) return;
  const key = String(adminId);
  if (done.has(key)) return;
  await Promise.all(
    BUILT_IN_ROLES.map(async (r) => {
      try {
        await CustomRole.updateOne(
          { admin_id: adminId, name: r.name },
          {
            $set: { builtIn: true, rank: r.rank },
            $setOnInsert: { baseRole: r.baseRole, description: r.description, permissions: null },
          },
          { upsert: true, collation: { locale: "en", strength: 2 } }
        );
      } catch (err) {
        if (err.code !== 11000) throw err; // created at the same moment by another request
      }
    })
  );
  // members who have no title yet (accounts made before the roles were fixed) get their level's one
  const roles = await CustomRole.find({ admin_id: adminId, builtIn: true }).select("name").lean();
  const idOf = Object.fromEntries(roles.map((r) => [r.name, r._id]));
  await Promise.all(
    Object.entries(DEFAULT_TITLE).map(([level, title]) =>
      idOf[title]
        ? User.updateMany(
            { role: level, customRole: null, $or: [{ admin_id: adminId }, { createdBy: adminId, admin_id: null }] },
            { $set: { customRole: idOf[title] } }
          )
        : null
    )
  );
  done.add(key);
};

/** The standard role a member gets: the picked one, or their level's default title. */
export const standardRoleFor = async (orgId, level) => {
  await ensureBuiltInRoles(orgId);
  return CustomRole.findOne({ admin_id: orgId, builtIn: true, name: DEFAULT_TITLE[level] || DEFAULT_TITLE.User }).lean();
};

// forget the cache (tests / an organization being deleted)
export const resetBuiltInRoleCache = () => done.clear();
