/**
 * __tests__/assignment.test.js
 *
 * Unit tests for the pure functions in assignment.js.
 * No I/O, no network calls, no Monday.com dependency.
 *
 * Run with:  npm test
 */

'use strict';

const { scoreDevForTask, isDevAvailable, assignTasks } = require('../assignment');

// ─── Fixtures ─────────────────────────────────────────────────────────────────

/** @type {import('../assignment').Developer} */
const devAlice = {
  id: 1,
  name: 'Alice Chen',
  role: 'backend',
  skill_tags: ['nodejs', 'react', 'postgres'],
  skill_level: 4,
  max_concurrent_tasks: 3,
};

/** @type {import('../assignment').Developer} */
const devBob = {
  id: 2,
  name: 'Bob Smith',
  role: 'backend',
  skill_tags: ['python', 'django', 'postgres'],
  skill_level: 3,
  max_concurrent_tasks: 2,
};

/** @type {import('../assignment').Developer} */
const devCarol = {
  id: 3,
  name: 'Carol Davis',
  role: 'frontend',
  skill_tags: ['react', 'css', 'html'],
  skill_level: 2,
  max_concurrent_tasks: 2,
};

/** @type {import('../assignment').Task} */
const taskNodejs = {
  id: 'T-001',
  title: 'Migrate auth service to Node.js',
  description: 'Rewrite legacy auth in Node.js/Express.',
  required_skill_tags: ['nodejs', 'postgres'],
  estimated_effort_hours: 16,
  due_date: '2025-05-02T00:00:00.000Z',
  priority: 5,
};

/** @type {import('../assignment').Task} */
const taskReact = {
  id: 'T-002',
  title: 'Build dashboard React components',
  description: 'Implement analytics dashboard with React.',
  required_skill_tags: ['react', 'css'],
  estimated_effort_hours: 8,
  due_date: '2025-05-05T00:00:00.000Z',
  priority: 3,
};

/** @type {import('../assignment').Task} */
const taskPostgres = {
  id: 'T-003',
  title: 'Database indexing optimisation',
  description: 'Add missing indexes to postgres.',
  required_skill_tags: ['postgres'],
  estimated_effort_hours: 4,
  due_date: '2025-04-30T00:00:00.000Z',
  priority: 4,
};

// ─── scoreDevForTask ──────────────────────────────────────────────────────────

describe('scoreDevForTask', () => {
  test('awards +2 for each matching skill tag', () => {
    // Alice has ['nodejs','react','postgres']; task requires ['nodejs','postgres']
    // tag matches: 2 → +4; skill_level 4-1 = +3; active = 0
    expect(scoreDevForTask(devAlice, taskNodejs, {})).toBe(4 + 3 - 0);
  });

  test('awards skill_level proficiency bonus (skill_level - 1)', () => {
    // Bob has no nodejs/postgres: 0 tag matches; skill_level 3-1 = +2; active = 0
    // BUT bob has postgres → +2 tag match; total = 2 + 2 - 0 = 4
    expect(scoreDevForTask(devBob, taskNodejs, {})).toBe(2 + 2 - 0); // postgres match + level bonus
  });

  test('applies -1 penalty per active task', () => {
    const counts = { 1: 2 }; // Alice has 2 active tasks
    // 4 tag bonus + 3 level bonus - 2 active = 5
    expect(scoreDevForTask(devAlice, taskNodejs, counts)).toBe(4 + 3 - 2);
  });

  test('score can be negative with many active tasks and no matching tags', () => {
    // Carol has ['react','css','html'], task requires ['nodejs','postgres'] — 0 matches
    // skill_level 2-1 = +1; active = 2 → score = 0 + 1 - 2 = -1
    const counts = { 3: 2 };
    expect(scoreDevForTask(devCarol, taskNodejs, counts)).toBe(0 + 1 - 2);
  });

  test('tag comparison is case-insensitive', () => {
    const devUpper = { ...devAlice, skill_tags: ['NodeJS', 'POSTGRES'] };
    const taskLower = { ...taskNodejs, required_skill_tags: ['nodejs', 'postgres'] };
    // Both tags match: +4; level 4-1 = +3
    expect(scoreDevForTask(devUpper, taskLower, {})).toBe(7);
  });

  test('handles empty skill_tags arrays gracefully', () => {
    const devEmpty = { ...devAlice, skill_tags: [] };
    // 0 tag matches; level bonus 3; active 0
    expect(scoreDevForTask(devEmpty, taskNodejs, {})).toBe(3);
  });

  test('handles empty required_skill_tags gracefully', () => {
    const taskNoTags = { ...taskNodejs, required_skill_tags: [] };
    // 0 tag matches; level bonus 3
    expect(scoreDevForTask(devAlice, taskNoTags, {})).toBe(3);
  });
});

// ─── isDevAvailable ───────────────────────────────────────────────────────────

describe('isDevAvailable', () => {
  test('returns true when active count is below max', () => {
    expect(isDevAvailable(devAlice, { 1: 2 })).toBe(true); // 2 < 3
  });

  test('returns false when active count equals max', () => {
    expect(isDevAvailable(devAlice, { 1: 3 })).toBe(false); // 3 >= 3
  });

  test('returns false when active count exceeds max', () => {
    expect(isDevAvailable(devAlice, { 1: 5 })).toBe(false);
  });

  test('returns true when developer has no active tasks (missing from map)', () => {
    expect(isDevAvailable(devAlice, {})).toBe(true);
  });
});

// ─── assignTasks ─────────────────────────────────────────────────────────────

describe('assignTasks', () => {
  test('assigns task to the highest-scoring developer', () => {
    // Alice scores 7, Bob scores 4, Carol scores 1 for taskNodejs
    const results = assignTasks([devAlice, devBob, devCarol], [taskNodejs], {});
    expect(results[0].assignedDev.id).toBe(devAlice.id);
  });

  test('assigns react/CSS task to Carol over Bob (Carol has matching tags)', () => {
    // Carol: react+css = +4, level 2-1 = +1 → 5
    // Bob: no react/css → 0 + 2 = 2
    // Alice: react = +2, no css → +2, level 4-1=3 → 5 (tie with Carol)
    // Tiebreak: fewer active tasks, then alphabetical → Alice vs Carol same active tasks → Alice < Carol alphabetically? 'Alice' < 'Carol' → Alice wins
    const results = assignTasks([devAlice, devBob, devCarol], [taskReact], {});
    // Both Alice and Carol score 5; tiebreak is alphabetical: Alice wins
    expect(results[0].assignedDev.id).toBe(devAlice.id);
  });

  test('respects max_concurrent_tasks — skips devs at capacity', () => {
    // Bob is at max (2/2). Only Alice or Carol available.
    const counts = { 2: 2 };
    const results = assignTasks([devBob], [taskNodejs], counts);
    expect(results[0].assignedDev).toBeNull();
  });

  test('returns null assignedDev when ALL developers are at capacity', () => {
    const counts = { 1: 3, 2: 2, 3: 2 }; // all at max
    const results = assignTasks([devAlice, devBob, devCarol], [taskNodejs], counts);
    expect(results[0].assignedDev).toBeNull();
  });

  test('processes higher-priority tasks first', () => {
    // Bob has capacity = 2. Assign priority-5 task first, then priority-3.
    // After the first assignment, Bob's count reaches 2 (at max).
    const devBobLimited = { ...devBob, max_concurrent_tasks: 1 };
    const results = assignTasks([devBobLimited], [taskReact, taskNodejs], {});

    // taskNodejs has priority 5, taskReact priority 3 — so taskNodejs should be assigned
    const assignedIds = results.filter(r => r.assignedDev !== null).map(r => r.task.id);
    expect(assignedIds).toContain('T-001'); // taskNodejs assigned
    // Second task has no capacity left
    const unassigned = results.filter(r => r.assignedDev === null).map(r => r.task.id);
    expect(unassigned).toContain('T-002');
  });

  test('increments local active count between assignments in the same batch', () => {
    // Start with Alice having 0 active tasks and max=1.
    // Two tasks: only the first should be assigned to Alice; second gets null.
    const devAliceTight = { ...devAlice, max_concurrent_tasks: 1 };
    const results = assignTasks([devAliceTight], [taskNodejs, taskPostgres], {});
    const assigned   = results.filter(r => r.assignedDev !== null);
    const unassigned = results.filter(r => r.assignedDev === null);
    expect(assigned.length).toBe(1);
    expect(unassigned.length).toBe(1);
  });

  test('does not mutate the original activeTaskCounts map', () => {
    const counts = { 1: 0 };
    const original = { ...counts };
    assignTasks([devAlice], [taskNodejs], counts);
    expect(counts).toEqual(original);
  });

  test('returns one result per input task', () => {
    const results = assignTasks(
      [devAlice, devBob, devCarol],
      [taskNodejs, taskReact, taskPostgres],
      {}
    );
    expect(results.length).toBe(3);
  });
});
