/**
 * ai.js
 *
 * Claude-powered enhancements for the three automation jobs.
 * All functions degrade gracefully to null when no API key is configured,
 * allowing callers to fall back to deterministic behaviour.
 *
 * Functions:
 *   initAI(apiKey)            – initialise the Anthropic client once at startup
 *   isEnabled()               – returns true when a client is available
 *   assignTasksWithAI(...)    – intelligent task-to-developer assignment
 *   generateStandupAgenda(...)– context-aware weekly stand-up agenda
 *   generateProgressSummary(.)– narrative daily progress report
 */

'use strict';

const Anthropic = require('@anthropic-ai/sdk');

let _client = null;

// ─── Initialisation ───────────────────────────────────────────────────────────

/**
 * Must be called once at startup before any AI function is used.
 * Safe to call with an empty/undefined key — AI features are simply disabled.
 *
 * @param {string} apiKey - ANTHROPIC_API_KEY value
 */
function initAI(apiKey) {
  if (apiKey) {
    _client = new Anthropic({ apiKey });
    console.log('[ai] Anthropic client initialised — AI features enabled.');
  } else {
    console.log('[ai] No ANTHROPIC_API_KEY — AI features disabled, using deterministic fallbacks.');
  }
}

/** @returns {boolean} */
function isEnabled() {
  return _client !== null;
}

// ─── Task Assignment ──────────────────────────────────────────────────────────

// JSON Schema for the structured assignment response
const ASSIGNMENT_SCHEMA = {
  type: 'object',
  properties: {
    assignments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          task_id:      { type: 'string' },
          developer_id: { type: ['string', 'null'] },
          rationale:    { type: 'string' },
        },
        required: ['task_id', 'developer_id', 'rationale'],
        additionalProperties: false,
      },
    },
  },
  required: ['assignments'],
  additionalProperties: false,
};

/**
 * Uses Claude to assign tasks to developers based on skills, workload, and priorities.
 * Returns the same AssignmentResult[] shape as assignTasks() so callers can swap them
 * interchangeably. Results include an extra `rationale` field when AI was used.
 *
 * Returns null if AI is unavailable or the call fails — caller should fall back to
 * the deterministic assignTasks() in that case.
 *
 * @param {Developer[]}                        devs
 * @param {Task[]}                             tasks              - Already priority-sorted
 * @param {Object.<string|number, number>}     activeTaskCounts   - Live counts from the board
 * @returns {Promise<AssignmentResult[]|null>}
 */
async function assignTasksWithAI(devs, tasks, activeTaskCounts) {
  if (!_client) return null;

  // Stable part of the context — cached across calls when the dev roster doesn't change
  const devsContext = devs.map(d =>
    `- ${d.name} (ID: ${d.id}): ${d.role} | skills: [${d.skill_tags.join(', ')}] | level: ${d.skill_level}/5 | max concurrent tasks: ${d.max_concurrent_tasks}`
  ).join('\n');

  const systemPrompt = `You are a technical project manager assigning development tasks to team members.

TEAM MEMBERS:
${devsContext}

ASSIGNMENT RULES:
1. Respect each developer's max_concurrent_tasks limit. Check current workload before assigning.
2. Match the task's required_skill_tags to each developer's skill_tags — more overlap is better.
3. Higher skill_level developers should handle higher-priority tasks when multiple candidates qualify.
4. Prefer developers with more remaining capacity (lower active/max ratio) when skills are equal.
5. If no developer is eligible (all at capacity or none has required skills), set developer_id to null.
6. Process tasks in the order given — higher-priority tasks are listed first.`;

  // Dynamic part — current workload state and tasks to assign
  const workloadLines = devs.map(d => {
    const active    = activeTaskCounts[d.id] || 0;
    const remaining = d.max_concurrent_tasks - active;
    return `- ${d.name} (ID: ${d.id}): ${active} active, ${remaining} slot(s) remaining`;
  }).join('\n');

  const taskLines = tasks.map(t =>
    `Task ${t.id} | Priority: ${t.priority}/5 | Due: ${t.due_date} | Effort: ${t.estimated_effort_hours}h | Needs: [${t.required_skill_tags.join(', ')}]\n  "${t.title}": ${t.description}`
  ).join('\n\n');

  let response;
  try {
    response = await _client.messages.create({
      model: 'claude-opus-4-7',
      max_tokens: 16000,
      thinking:      { type: 'adaptive' },   // reasoning helps with constraint satisfaction
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: ASSIGNMENT_SCHEMA },
      },
      system: [
        {
          type:          'text',
          text:          systemPrompt,
          cache_control: { type: 'ephemeral' }, // cache stable dev roster across Monday runs
        },
      ],
      messages: [
        {
          role:    'user',
          content: `Current developer workload:\n${workloadLines}\n\nAssign these tasks:\n\n${taskLines}`,
        },
      ],
    });
  } catch (err) {
    console.error('[ai] assignTasksWithAI API call failed:', err.message);
    return null;
  }

  const textBlock = response.content.find(b => b.type === 'text');
  if (!textBlock) {
    console.error('[ai] assignTasksWithAI: no text block in response');
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(textBlock.text);
  } catch (err) {
    console.error('[ai] assignTasksWithAI: failed to parse response JSON:', err.message);
    return null;
  }

  // Build lookup maps
  const devById  = Object.fromEntries(devs.map(d   => [String(d.id), d]));
  const taskById = Object.fromEntries(tasks.map(t  => [t.id, t]));

  // Validate assignments: enforce capacity limits the AI may have overlooked
  const workingCounts = { ...activeTaskCounts };
  const results       = [];

  for (const a of parsed.assignments) {
    const task = taskById[a.task_id];
    if (!task) {
      console.warn(`[ai] AI returned unknown task_id "${a.task_id}" — skipping.`);
      continue;
    }

    let assignedDev = null;
    if (a.developer_id) {
      const dev = devById[String(a.developer_id)];
      if (dev && (workingCounts[dev.id] || 0) < dev.max_concurrent_tasks) {
        assignedDev  = dev;
        workingCounts[dev.id] = (workingCounts[dev.id] || 0) + 1;
      } else {
        console.warn(`[ai] AI assigned "${a.task_id}" to ${a.developer_id} but dev is at capacity — marking unassigned.`);
      }
    }

    results.push({
      task,
      assignedDev,
      score:     assignedDev ? 1 : 0,
      rationale: a.rationale,
    });
  }

  console.log(`[ai] assignTasksWithAI: completed ${results.length} assignment(s). Cache: read=${response.usage.cache_read_input_tokens} write=${response.usage.cache_creation_input_tokens}`);
  return results;
}

// ─── Stand-up Agenda ─────────────────────────────────────────────────────────

/**
 * Generates a context-aware stand-up agenda based on this week's tasks and
 * any at-risk items. Returns a plain-text string to be posted as a board comment.
 * Returns null if AI is unavailable or the call fails.
 *
 * @param {Developer[]} devs
 * @param {Task[]}      weekTasks    - Tasks due within the configured window
 * @param {Object[]}    laggingTasks - From the previous progressMonitorJob run (optional, may be empty)
 * @param {string}      dateStr      - "YYYY-MM-DD" for today
 * @returns {Promise<string|null>}
 */
async function generateStandupAgenda(devs, weekTasks, laggingTasks, dateStr) {
  if (!_client) return null;

  const teamNames = devs.map(d => d.name).join(', ');

  const upcoming = weekTasks.length > 0
    ? weekTasks.map(t =>
        `• [P${t.priority}] ${t.title} — due ${t.due_date.slice(0, 10)}, needs: [${t.required_skill_tags.join(', ')}]`
      ).join('\n')
    : '(no tasks scheduled this week)';

  const atRisk = laggingTasks.length > 0
    ? laggingTasks.map(t =>
        `• ${t.title} — ${t.days_to_due >= 0 ? `${t.days_to_due}d remaining` : 'OVERDUE'} (status: ${t.status})`
      ).join('\n')
    : '(none)';

  let response;
  try {
    response = await _client.messages.create({
      model:         'claude-opus-4-7',
      max_tokens:    1024,
      output_config: { effort: 'low' },
      system: 'You write concise, focused engineering stand-up agendas. Plain text only — no markdown headers or bold. Keep it under 200 words. Be specific: call out critical or at-risk items by name. End with the three standard stand-up questions.',
      messages: [
        {
          role:    'user',
          content: `Date: ${dateStr}\nTeam: ${teamNames}\n\nTasks due this week:\n${upcoming}\n\nAt-risk / lagging tasks:\n${atRisk}\n\nWrite the stand-up agenda.`,
        },
      ],
    });
  } catch (err) {
    console.error('[ai] generateStandupAgenda API call failed:', err.message);
    return null;
  }

  const textBlock = response.content.find(b => b.type === 'text');
  return textBlock ? textBlock.text.trim() : null;
}

// ─── Progress Summary ─────────────────────────────────────────────────────────

/**
 * Generates a human-readable narrative summary of the daily progress report.
 * Returns null if AI is unavailable or the call fails.
 *
 * @param {Object}   lagReport  - The structured report object built in progressMonitorJob
 * @param {Developer[]} devs    - Developer list for ID→name mapping
 * @returns {Promise<string|null>}
 */
async function generateProgressSummary(lagReport, devs) {
  if (!_client) return null;

  // Enrich the lagging tasks with developer names for better narrative quality
  const devById = Object.fromEntries((devs || []).map(d => [String(d.id), d.name]));
  const enrichedReport = {
    ...lagReport,
    lagging_tasks: lagReport.lagging_tasks.map(t => ({
      ...t,
      assignee_name: t.assignee ? (devById[String(t.assignee)] || `dev_${t.assignee}`) : 'unassigned',
    })),
  };

  let response;
  try {
    response = await _client.messages.create({
      model:         'claude-opus-4-7',
      max_tokens:    512,
      output_config: { effort: 'low' },
      system: 'You are an engineering project manager writing daily progress summaries. Write 3-5 plain-text sentences. No markdown. Highlight what needs immediate attention and name specific tasks and people when relevant.',
      messages: [
        {
          role:    'user',
          content: `Write a progress summary for this daily report:\n\n${JSON.stringify(enrichedReport, null, 2)}`,
        },
      ],
    });
  } catch (err) {
    console.error('[ai] generateProgressSummary API call failed:', err.message);
    return null;
  }

  const textBlock = response.content.find(b => b.type === 'text');
  return textBlock ? textBlock.text.trim() : null;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

module.exports = {
  initAI,
  isEnabled,
  assignTasksWithAI,
  generateStandupAgenda,
  generateProgressSummary,
};
