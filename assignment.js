/**
 * assignment.js
 *
 * Pure, side-effect-free scoring and task-assignment engine.
 * No I/O, no config reads, no Monday.com API calls.
 * All inputs are passed in; all outputs are returned.
 *
 * ASSUMPTION: Developer IDs are Monday.com user IDs (integers stored as strings
 * or numbers). The caller is responsible for fetching active task counts from
 * the Monday.com board before invoking these functions.
 */

'use strict';

// JSDoc Type Definitions 

/**
 * @typedef {Object} Developer
 * @property {string|number} id             - Monday.com user ID
 * @property {string}        name           - Display name
 * @property {string}        role           - Role label (e.g. "frontend")
 * @property {string[]}      skill_tags     - Lowercase skill identifiers
 * @property {number}        skill_level    - Proficiency 1–5 (5 = expert)
 * @property {number}        max_concurrent_tasks - Max tasks the dev can hold simultaneously
 */

/**
 * @typedef {Object} Task
 * @property {string}   id                    - Unique task identifier
 * @property {string}   title                 - Short display title
 * @property {string}   description           - Full task description (posted as a comment)
 * @property {string[]} required_skill_tags   - Skills needed for this task
 * @property {number}   estimated_effort_hours
 * @property {string}   due_date              - ISO-8601 date string
 * @property {number}   priority              - 1–5 (5 = highest)
 */

/**
 * @typedef {Object} AssignmentResult
 * @property {Task}            task        - The task being assigned
 * @property {Developer|null}  assignedDev - The chosen developer, or null if none available
 * @property {number}          score       - Score of the winning developer (0 if unassigned)
 */

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Returns the number of active tasks currently assigned to a developer.
 * Safely defaults to 0 for developers not yet in the map.
 *
 * @param {string|number} devId
 * @param {Object.<string|number, number>} activeTaskCounts - { devId: count }
 * @returns {number}
 */
function getActiveCount(devId, activeTaskCounts) {
  return activeTaskCounts[devId] || 0;
}

// ─── Core Scoring Function ────────────────────────────────────────────────────

/**
 * Computes a numeric compatibility score for a single developer against a single task.
 *
 * Scoring rules:
 *   +2  for each tag in task.required_skill_tags that also appears in dev.skill_tags
 *   +(dev.skill_level - 1)  global proficiency bonus (0 for skill_level=1 … 4 for skill_level=5)
 *   -(active task count)    one point penalty per task already assigned to the dev
 *
 * A higher score = better match. Scores can be negative (many active tasks, no matching tags).
 *
 * @param {Developer} dev
 * @param {Task}      task
 * @param {Object.<string|number, number>} activeTaskCounts
 * @returns {number}
 */
function scoreDevForTask(dev, task, activeTaskCounts) {
  let score = 0;

  // Tag-match bonus: +2 per overlapping skill tag (case-insensitive comparison)
  const devTagSet = new Set((dev.skill_tags || []).map(t => t.toLowerCase()));
  for (const tag of (task.required_skill_tags || [])) {
    if (devTagSet.has(tag.toLowerCase())) {
      score += 2;
    }
  }

  // Proficiency bonus: ranges from 0 (skill_level=1) to 4 (skill_level=5)
  score += (dev.skill_level - 1);

  // Active-task penalty: -1 per task currently assigned to this developer
  score -= getActiveCount(dev.id, activeTaskCounts);

  return score;
}

// ─── Availability Check ───────────────────────────────────────────────────────

/**
 * Returns true if the developer has not yet reached their maximum concurrent task limit.
 *
 * @param {Developer} dev
 * @param {Object.<string|number, number>} activeTaskCounts
 * @returns {boolean}
 */
function isDevAvailable(dev, activeTaskCounts) {
  return getActiveCount(dev.id, activeTaskCounts) < dev.max_concurrent_tasks;
}

// ─── Tiebreak Helper ──────────────────────────────────────────────────────────

/**
 * Deterministic tiebreak when two developers have identical scores:
 *   1. Prefer the one with fewer active tasks (lower count = more bandwidth).
 *   2. Fall back to alphabetical name order (ensures repeatable results in tests).
 *
 * @param {Developer} a
 * @param {Developer} b
 * @param {Object.<string|number, number>} activeTaskCounts
 * @returns {number} negative = a wins, positive = b wins
 */
function tiebreak(a, b, activeTaskCounts) {
  const diff = getActiveCount(a.id, activeTaskCounts) - getActiveCount(b.id, activeTaskCounts);
  if (diff !== 0) return diff;
  return a.name.localeCompare(b.name);
}

// ─── Main Assignment Function ─────────────────────────────────────────────────

/**
 * Assigns each task in `tasks` to the best available developer from `devs`.
 *
 * Processing order:
 *   Tasks are sorted by priority DESC (5 first), then due_date ASC (soonest deadline first).
 *   This ensures the most critical / most urgent tasks are matched against the full
 *   developer pool before lower-priority tasks consume capacity.
 *
 * Per task:
 *   1. Filter to developers who have not reached max_concurrent_tasks.
 *   2. Score each available developer.
 *   3. Pick the highest scorer (tiebreak: fewer active tasks → alphabetical name).
 *   4. If no developer is available, mark assignedDev as null and emit a warning.
 *   5. Increment the local active-task count for the winner so subsequent tasks
 *      reflect the capacity consumed by earlier assignments in this batch.
 *
 * Note: `activeTaskCounts` is NOT mutated. A local copy is maintained.
 *
 * @param {Developer[]} devs
 * @param {Task[]}      tasks
 * @param {Object.<string|number, number>} activeTaskCounts - counts from the live board
 * @returns {AssignmentResult[]}
 */
function assignTasks(devs, tasks, activeTaskCounts) {
  // Work on a shallow copy so callers' count map is never mutated.
  const counts = Object.assign({}, activeTaskCounts);

  // Sort: priority DESC (5 first), then due_date ASC (earliest deadline first).
  const sortedTasks = [...tasks].sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return new Date(a.due_date) - new Date(b.due_date);
  });

  /** @type {AssignmentResult[]} */
  const results = [];

  for (const task of sortedTasks) {
    // Find developers who still have capacity.
    const available = devs.filter(d => isDevAvailable(d, counts));

    if (available.length === 0) {
      console.warn(`[assignment] No available developer for task "${task.id}" (${task.title})`);
      results.push({ task, assignedDev: null, score: 0 });
      continue;
    }

    // Score and rank available developers.
    const ranked = available
      .map(dev => ({ dev, score: scoreDevForTask(dev, task, counts) }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return tiebreak(a.dev, b.dev, counts);
      });

    const winner = ranked[0].dev;
    const winnerScore = ranked[0].score;

    // Consume one capacity slot for the winner in this batch.
    counts[winner.id] = (counts[winner.id] || 0) + 1;

    results.push({ task, assignedDev: winner, score: winnerScore });
  }

  return results;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
  scoreDevForTask,
  isDevAvailable,
  assignTasks,
};
