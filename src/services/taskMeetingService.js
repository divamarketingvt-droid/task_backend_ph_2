import mongoose from "mongoose";
import Meeting from "../models/Meeting.js";
import { attachOrgUsers, meetingAccess } from "../middleware/orgScope.js";
import Task from "../models/Task.js";
import { createVideoRoomAndSendInvitation, isReservedRoomValid, videoLinkFor } from "./videoRoomService.js";
import { taskCode } from "./taskNumberService.js";

/* =========================================================
   Meeting for a task — chosen in the task form ("Schedule a meeting")
   Only when switched on: the task's assignees are invited, Online / Hybrid
   meetings get the video call link by email, and every copy of the task
   links to the same meeting.
========================================================= */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const TYPES = ["Online", "Offline", "Hybrid"];

/** { value: null } when no meeting was asked for, { value } when valid, { error } otherwise. */
export const parseTaskMeeting = (input) => {
  if (!input || typeof input !== "object" || input.enabled === false) return { value: null };
  // an existing meeting from MoM
  if (input.meetingId !== undefined) {
    return mongoose.isValidObjectId(input.meetingId)
      ? { value: { meetingId: String(input.meetingId) } }
      : { error: "Pick a meeting from MoM" };
  }
  const meetingDate = String(input.meetingDate || "").trim();
  const startTime = String(input.startTime || "").trim();
  const endTime = String(input.endTime || "").trim();
  const meetingType = TYPES.includes(input.meetingType) ? input.meetingType : "Online";
  const location = String(input.location || "").trim().slice(0, 300);

  if (!DATE.test(meetingDate) || Number.isNaN(Date.parse(`${meetingDate}T00:00:00Z`))) {
    return { error: "Pick the meeting date" };
  }
  if (!HHMM.test(startTime)) return { error: "Pick the meeting start time" };
  if (endTime && !HHMM.test(endTime)) return { error: "The meeting end time is not valid" };
  if (endTime && endTime <= startTime) return { error: "The meeting must end after it starts" };
  if (meetingType === "Offline" && !location) return { error: "Enter where the offline meeting takes place" };

  const videoRoomId = meetingType !== "Offline" && input.videoRoomId ? String(input.videoRoomId) : "";
  return {
    value: {
      // link generated in the form ("Generate link") — checked in checkReservedRoom
      videoRoomId,
      videoRoomToken: videoRoomId ? String(input.videoRoomToken || "") : "",
      title: String(input.title || "").trim().slice(0, 200),
      agenda: String(input.agenda || "").trim().slice(0, 5000),
      meetingDate,
      startTime,
      endTime,
      meetingType,
      location,
    },
  };
};

/**
 * Creates the meeting for freshly created task copies (one per assignee) and links them to it.
 * Never throws: the tasks are already saved, so a problem comes back as a warning.
 */
export const createTaskMeeting = async ({ tasks, users, creatorId, options }) => {
  const first = tasks[0];
  try {
    const attendees = users
      .filter(Boolean)
      .filter((u, i, all) => all.findIndex((x) => String(x._id) === String(u._id)) === i)
      .map((u) => ({ name: u.name || u.email || "Member", email: u.email || "", userId: u._id, department: u.department || "" }));

    const code = taskCode(first.taskNo);
    const meeting = await Meeting.create({
      title: options.title || `${code ? `${code} · ` : ""}${first.name}`,
      agenda: options.agenda || first.description || "",
      meetingDate: new Date(`${options.meetingDate}T00:00:00.000Z`),
      startTime: options.startTime,
      endTime: options.endTime,
      meetingType: options.meetingType,
      location: options.location,
      attendees,
      departments: first.departments?.length ? first.departments : first.department ? [first.department] : [],
      task: {
        taskId: first._id,
        taskGroupId: first.taskGroupId || null,
        taskNo: first.taskNo || null,
        referenceId: first.referenceId || "",
        name: first.name,
      },
      // the link already shown in the form (otherwise one is made below)
      ...(options.videoRoomId
        ? { videoRoomId: options.videoRoomId, videoLink: videoLinkFor(options.videoRoomId), videoProvider: "webrtc" }
        : {}),
      createdBy: creatorId,
    });

    await Task.updateMany({ _id: { $in: tasks.map((t) => t._id) } }, { $set: { meeting: meeting._id } }, { timestamps: false });

    let warning = null;
    if (meeting.meetingType !== "Offline") {
      try {
        const result = await createVideoRoomAndSendInvitation(meeting);
        warning = result.emailWarning || null;
      } catch (error) {
        console.error("Task meeting invitation failed:", error.message);
        warning = error.message;
      }
    }
    return { meeting, warning };
  } catch (error) {
    console.error("Task meeting failed:", error.message);
    return { meeting: null, warning: `The task was created, but the meeting could not be: ${error.message}` };
  }
};

/** The link generated in the form must be this person's own, and not used by another meeting yet. */
export const checkReservedRoom = async (userId, options) => {
  if (!options?.videoRoomId) return null;
  if (!isReservedRoomValid(String(userId), options.videoRoomId, options.videoRoomToken)) {
    return "The meeting link is not valid any more — generate a new one";
  }
  if (await Meeting.exists({ videoRoomId: options.videoRoomId })) {
    return "This meeting link is already used by another meeting — generate a new one";
  }
  return null;
};

/** The MoM meeting picked in the form, if this person may see it (same rules as the Meetings page). */
export const findLinkableMeeting = async (req, meetingId) => {
  if (req.orgUserIds === undefined) {
    await new Promise((resolve, reject) => attachOrgUsers(req, null, (err) => (err ? reject(err) : resolve())));
  }
  const meeting = await Meeting.findOne({ _id: meetingId, ...meetingAccess(req) });
  if (!meeting) return { error: "That meeting was not found in MoM" };
  if (meeting.status === "Cancelled") return { error: "That meeting was cancelled — pick another one" };
  return { meeting };
};

/**
 * Links new task copies to an existing MoM meeting. Assignees who are not attendees yet
 * are added and (for an upcoming online / hybrid meeting) get the invitation.
 * Never throws: the tasks are already saved, so a problem comes back as a warning.
 */
export const linkTaskMeeting = async ({ tasks, users, meeting }) => {
  const first = tasks[0];
  try {
    await Task.updateMany({ _id: { $in: tasks.map((t) => t._id) } }, { $set: { meeting: meeting._id } }, { timestamps: false });

    if (!meeting.task?.taskId) {
      meeting.task = {
        taskId: first._id,
        taskGroupId: first.taskGroupId || null,
        taskNo: first.taskNo || null,
        referenceId: first.referenceId || "",
        name: first.name,
      };
    }
    const known = new Set(
      (meeting.attendees || []).flatMap((a) => [a.userId && String(a.userId), a.email && a.email.toLowerCase()]).filter(Boolean)
    );
    const added = users
      .filter(Boolean)
      .filter((u) => !known.has(String(u._id)) && !(u.email && known.has(u.email.toLowerCase())))
      .filter((u, i, all) => all.findIndex((x) => String(x._id) === String(u._id)) === i);
    added.forEach((u) =>
      meeting.attendees.push({ name: u.name || u.email || "Member", email: u.email || "", userId: u._id, department: u.department || "" })
    );
    await meeting.save();

    let warning = null;
    const newEmails = added.map((u) => String(u.email || "").toLowerCase()).filter(Boolean);
    const upcoming = !["Completed", "Cancelled"].includes(meeting.status);
    if (newEmails.length && upcoming && meeting.meetingType !== "Offline") {
      try {
        const result = await createVideoRoomAndSendInvitation(meeting, { onlyEmails: newEmails });
        warning = result.emailWarning || null;
      } catch (error) {
        console.error("Task meeting invitation failed:", error.message);
        warning = error.message;
      }
    }
    return { meeting, warning };
  } catch (error) {
    console.error("Linking task meeting failed:", error.message);
    return { meeting: null, warning: `The task was created, but it could not be linked to the meeting: ${error.message}` };
  }
};

/** What the task card shows about its meeting. */
export const shapeTaskMeeting = (m) =>
  m && m._id && m.meetingDate !== undefined // populated (a bare id has no fields)
    ? {
        id: m._id,
        title: m.title,
        meetingDate: m.meetingDate ? new Date(m.meetingDate).toISOString().slice(0, 10) : "",
        startTime: m.startTime || "",
        endTime: m.endTime || "",
        meetingType: m.meetingType,
        location: m.location || "",
        videoLink: m.videoLink || "",
        status: m.status,
      }
    : null;
