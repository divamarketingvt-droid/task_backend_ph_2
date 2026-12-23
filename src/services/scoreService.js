// Score, levels and badges ("game" layer on top of task completion).
//   Points for a completed task = the score (1–10) the assigner gives when approving it.
//   Levels come from the total points; achievement badges from the completed tasks.
import mongoose from "mongoose";
import Task from "../models/Task.js";
import User from "../models/User.js";
import { deadlineOf } from "./taskNotificationService.js";

export const LEVELS = [
  { key: "rookie", name: "Rookie", min: 0, icon: "🌱" },
  { key: "bronze", name: "Bronze", min: 50, icon: "🥉" },
  { key: "silver", name: "Silver", min: 150, icon: "🥈" },
  { key: "gold", name: "Gold", min: 300, icon: "🥇" },
  { key: "platinum", name: "Platinum", min: 600, icon: "💠" },
  { key: "diamond", name: "Diamond", min: 1000, icon: "💎" },
  { key: "legend", name: "Legend", min: 2000, icon: "👑" },
];

// target + unit: progress shown in the badge explanation ("7 / 10 tasks on time")
export const BADGES = [
  { key: "first_win", name: "First Win", icon: "🎯", description: "Complete your first task", target: 1, unit: "task completed" },
  { key: "task_hunter", name: "Task Hunter", icon: "⚔️", description: "Complete 10 tasks", target: 10, unit: "tasks completed" },
  { key: "task_master", name: "Task Master", icon: "🏅", description: "Complete 50 tasks", target: 50, unit: "tasks completed" },
  { key: "centurion", name: "Centurion", icon: "🏛️", description: "Complete 100 tasks", target: 100, unit: "tasks completed" },
  { key: "challenge_crusher", name: "Challenge Crusher", icon: "🔥", description: "Complete a task with Complexity Score 80+", target: 80, unit: "highest complexity so far" },
  { key: "flawless", name: "Flawless", icon: "✨", description: "10 tasks approved without any rework", target: 10, unit: "tasks without rework" },
  { key: "on_time", name: "Always On Time", icon: "⏰", description: "10 tasks completed before the deadline", target: 10, unit: "tasks on time" },
  { key: "perfect_10", name: "Perfect 10", icon: "💯", description: "Get a 10/10 score on 5 tasks", target: 5, unit: "tasks scored 10/10" },
  { key: "high_scorer", name: "High Scorer", icon: "⭐", description: "Reach 500 points", target: 500, unit: "points" },
];

export const REVIEW_SCORE_MIN = 1;
export const REVIEW_SCORE_MAX = 10;

/** A valid review score (whole number 1–10) or null. */
export const parseReviewScore = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= REVIEW_SCORE_MIN && n <= REVIEW_SCORE_MAX ? n : null;
};

export const levelFor = (points = 0) => {
  let index = 0;
  LEVELS.forEach((l, i) => {
    if (points >= l.min) index = i;
  });
  const level = LEVELS[index];
  const next = LEVELS[index + 1] || null;
  const progress = next ? Math.round(((points - level.min) / (next.min - level.min)) * 100) : 100;
  return { ...level, next, progress, toNext: next ? next.min - points : 0 };
};

/** How far the person is toward each badge (same numbers the badges are earned from). */
const badgeProgress = (completed, points) => {
  const onTime = completed.filter((t) => {
    const deadline = deadlineOf(t);
    return deadline && t.completedAt && new Date(t.completedAt) <= deadline;
  }).length;
  return {
    first_win: completed.length,
    task_hunter: completed.length,
    task_master: completed.length,
    centurion: completed.length,
    challenge_crusher: completed.reduce((max, t) => Math.max(max, t.complexity || 0), 0),
    flawless: completed.filter((t) => !t.reworkCount).length,
    on_time: onTime,
    perfect_10: completed.filter((t) => t.reviewScore === 10).length,
    high_scorer: points,
  };
};

const earnedBadgeKeys = (completed, points) => {
  const current = badgeProgress(completed, points);
  return BADGES.filter((b) => current[b.key] >= b.target).map((b) => b.key);
};

/** Full score card of one user: points, level, badges (earned + locked), stats. */
export const scoreProfile = async (userId, pointsOverride) => {
  const [user, completed] = await Promise.all([
    User.findById(userId).select("name points").lean(),
    Task.find({ assignedTo: userId, status: "Completed", isTaskBank: { $ne: true } })
      .select("complexity reward reviewScore reworkCount completedAt dueDate dueTime")
      .lean(),
  ]);
  const points = pointsOverride ?? user?.points ?? 0;
  const earned = new Set(earnedBadgeKeys(completed, points));
  const current = badgeProgress(completed, points);
  return {
    userId: String(userId),
    name: user?.name || "",
    points,
    completed: completed.length,
    level: levelFor(points),
    badges: BADGES.map((b) => ({ ...b, earned: earned.has(b.key), current: Math.min(current[b.key] || 0, b.target) })),
    levels: LEVELS,
    earnedKeys: [...earned],
  };
};

/**
 * Task score as a percentage, per person: every approved task is worth 10, so
 * 5 scored tasks = 50 possible; scores 9+10+8+9+9 = 45 → 90%.
 * Only completed tasks that got a review score count (own tasks earn no score).
 * Returns Map userId → { scored, earned, possible, percent }.
 */
export const taskScorePercents = async (userIds = []) => {
  const ids = userIds.map((id) => new mongoose.Types.ObjectId(String(id)));
  const rows = ids.length
    ? await Task.aggregate([
        { $match: { assignedTo: { $in: ids }, status: "Completed", isTaskBank: { $ne: true }, reviewScore: { $ne: null } } },
        { $group: { _id: "$assignedTo", scored: { $sum: 1 }, earned: { $sum: "$reviewScore" } } },
      ])
    : [];
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const result = new Map();
  for (const id of ids) {
    const r = byId.get(String(id));
    const scored = r?.scored || 0;
    const earned = r?.earned || 0;
    const possible = scored * REVIEW_SCORE_MAX;
    result.set(String(id), { scored, earned, possible, percent: possible ? Math.round((earned / possible) * 1000) / 10 : null });
  }
  return result;
};

/** Compare two profiles → what the "you win" screen should announce. */
export const celebrationFor = (before, after, earnedPoints) => ({
  earned: earnedPoints,
  score: after.points,
  level: { name: after.level.name, icon: after.level.icon, progress: after.level.progress, next: after.level.next?.name || null, toNext: after.level.toNext },
  levelUp: before.level.key !== after.level.key && after.points > before.points,
  newBadges: after.badges.filter((b) => b.earned && !before.earnedKeys.includes(b.key)).map(({ key, name, icon, description }) => ({ key, name, icon, description })),
});
