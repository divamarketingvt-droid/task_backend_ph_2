/* =========================================================
   SPOC steps of a task
   The task creator lists steps, each with a SPOC (single point of contact):
     1. Collect documents — Ravi   ✓ done
     2. Verify & approve  — Priya  ▶ active   (opens only after step 1 is done)
     3. Send to client    — Arun   🔒 locked
   Only the active step's SPOC (or whoever manages the task) can mark it done;
   that opens the next step. The task's own status is not changed by the steps.
========================================================= */

export const MAX_SPOC_STEPS = 20;

/**
 * Form input [{ title, user }] → steps ready to save, or { error }.
 * `resolveUser(input)` finds the person in the organization (throws a user-facing error).
 */
export const parseSpocSteps = async (input, resolveUser) => {
  if (input === undefined || input === null || input === "") return { steps: null }; // not sent
  if (!Array.isArray(input)) return { error: "SPOC steps must be a list" };
  const rows = input.filter((r) => r && (String(r.title || "").trim() || r.user));
  if (rows.length > MAX_SPOC_STEPS) return { error: `A task can have up to ${MAX_SPOC_STEPS} SPOC steps` };

  const steps = [];
  for (const [i, row] of rows.entries()) {
    const title = String(row.title || "").trim().slice(0, 200);
    if (!title) return { error: `SPOC step ${i + 1}: enter what this step is` };
    if (!row.user) return { error: `SPOC step ${i + 1}: pick the SPOC (person) for this step` };
    let user;
    try {
      user = await resolveUser(row.user);
    } catch (error) {
      return { error: `SPOC step ${i + 1}: ${error.message}` };
    }
    if (!user) return { error: `SPOC step ${i + 1}: the SPOC was not found in your organization` };
    steps.push({ ...(row._id ? { _id: String(row._id) } : {}), title, user: user._id, userName: user.name || user.email || "" });
  }
  return { steps };
};

/**
 * Locks / opens steps in order: every step before the first unfinished one is done,
 * that one is active, the rest wait. Returns the step that was just opened (or null).
 */
export const advanceSpocSteps = (steps) => {
  let opened = null;
  let foundActive = false;
  steps.forEach((step, index) => {
    if (step.status === "done") return;
    if (!foundActive) {
      foundActive = true;
      if (step.status !== "active") {
        step.status = "active";
        step.activatedAt = new Date();
        opened = { step, stepNo: index + 1 };
      }
    } else {
      step.status = "locked";
      step.activatedAt = null;
    }
  });
  return opened;
};

/** Keeps finished steps as they were when the creator edits the list. */
export const mergeSpocSteps = (existing = [], incoming = []) => {
  const byId = new Map(existing.map((s) => [String(s._id), s]));
  return incoming.map((row) => {
    const old = row._id ? byId.get(String(row._id)) : null;
    if (old?.status === "done") {
      // a finished step stays exactly as it was done
      return {
        _id: old._id, title: old.title, user: old.user, userName: old.userName, status: "done",
        activatedAt: old.activatedAt, completedAt: old.completedAt, completedBy: old.completedBy,
        completedByName: old.completedByName, note: old.note,
      };
    }
    const sameStep = old && String(old.user) === String(row.user);
    return {
      ...(old ? { _id: old._id } : {}),
      title: row.title,
      user: row.user,
      userName: row.userName,
      // the open step stays open for the same person; a new person gets it as a newly opened step
      status: sameStep ? old.status : "locked",
      activatedAt: sameStep ? old.activatedAt : null,
    };
  });
};

export const shapeSpocSteps = (steps = []) =>
  steps.map((s, i) => ({
    _id: s._id,
    stepNo: i + 1,
    title: s.title,
    user: s.user?._id || s.user || null,
    userName: s.user?.name || s.userName || "",
    status: s.status,
    activatedAt: s.activatedAt || null,
    completedAt: s.completedAt || null,
    completedByName: s.completedByName || "",
    note: s.note || "",
  }));
