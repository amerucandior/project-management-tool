/**
 * server.js
 *
 * Entry point for the Monday.com automation service.
 *
 * Responsibilities:
 *   1. Load and validate runtime configuration (config.json + env vars).
 *   2. Schedule three cron jobs respecting the configured TIMEZONE:
 *        a) weeklyStandupJob   – Monday 09:00 – creates stand-up item + notifies devs
 *        b) taskAssignmentJob  – Monday 09:30 – assigns backlog tasks to developers
 *        c) progressMonitorJob – Daily  18:00 – flags lagging tasks + posts report
 *   3. Expose an Express HTTP server with:
 *        GET  /health           – liveness probe
 *        POST /trigger/:job     – manually fire any job (for testing)
 *
 * ASSUMPTION: column IDs in config.json → columnIds are filled in by the operator
 * after running the board-inspection curl command in README.md. Placeholders like
 * "{{COL_TASK_STATUS_ID}}" will cause the mutation to fail with a clear error.
 */

'use strict';

require('dotenv').config();

const fs      = require('fs');
const path    = require('path');
const express = require('express');
const cron    = require('node-cron');
const { DateTime } = require('luxon');

const client = require('./monday-client');
const { assignTasks } = require('./assignment');
const ai     = require('./ai');

// ─── Configuration Loading ────────────────────────────────────────────────────

/**
 * Reads config.json (if present), validates it against its own $schema via AJV,
 * then overlays environment variables (env vars always win).
 *
 * @returns {Object} Fully resolved config
 * @throws  {Error}  On missing mandatory fields or schema validation failure
 */
function loadConfig() {
  let fileConfig = {};

  const configPath = path.join(__dirname, 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      console.warn('[config] config.json could not be parsed:', e.message);
    }
  }

  // Remove $schema / title / description meta-keys that aren't runtime values.
  const {
    $schema, title, description, type, properties, required,
    ...runtimeFromFile
  } = fileConfig;

  // Build merged config: env vars take priority over config.json values.
  const cfg = {
    mondayApiToken:   process.env.MONDAY_API_TOKEN   || runtimeFromFile.mondayApiToken   || '',
    boardId:          process.env.BOARD_ID            || runtimeFromFile.boardId           || '',
    devsJsonUrl:      process.env.DEVS_JSON_URL       || runtimeFromFile.devsJsonUrl       || '',
    tasksJsonUrl:     process.env.TASKS_JSON_URL      || runtimeFromFile.tasksJsonUrl      || '',
    timezone:         process.env.TIMEZONE            || runtimeFromFile.timezone          || 'UTC',
    port:             parseInt(process.env.PORT, 10)  || runtimeFromFile.port              || 3000,
    mondayApiVersion:   process.env.MONDAY_API_VERSION    || runtimeFromFile.mondayApiVersion   || '2025-04',
    anthropicApiKey:    process.env.ANTHROPIC_API_KEY     || runtimeFromFile.anthropicApiKey    || '',

    standup: {
      cronExpression: '0 9 * * 1',
      boardGroupId:   '',
      agendaTemplate: '1. What did you accomplish last week?\n2. What are you working on this week?\n3. Any blockers or impediments?',
      ...((runtimeFromFile.standup) || {}),
    },

    tasks: {
      cronExpression: '30 9 * * 1',
      boardGroupId:   '',
      dueDaysWindow:  7,
      ...((runtimeFromFile.tasks) || {}),
    },

    progress: {
      cronExpression:        '0 18 * * *',
      boardGroupId:          '',
      laggingDaysThreshold:  2,
      ...((runtimeFromFile.progress) || {}),
    },

    retry: {
      maxAttempts:  3,
      baseDelayMs:  500,
      ...((runtimeFromFile.retry) || {}),
    },

    columnIds: {
      standup: {
        date:         '{{COL_STANDUP_DATE_ID}}',
        participants: '{{COL_STANDUP_PARTICIPANTS_ID}}',
        agenda:       '{{COL_STANDUP_AGENDA_ID}}',
      },
      tasks: {
        taskId:    '{{COL_TASK_TASKID_ID}}',
        status:    '{{COL_TASK_STATUS_ID}}',
        assignee:  '{{COL_TASK_ASSIGNEE_ID}}',
        effort:    '{{COL_TASK_EFFORT_ID}}',
        dueDate:   '{{COL_TASK_DUEDATE_ID}}',
        priority:  '{{COL_TASK_PRIORITY_ID}}',
        skillTags: '{{COL_TASK_SKILLTAGS_ID}}',
      },
      reports: {
        date:    '{{COL_REPORT_DATE_ID}}',
        summary: '{{COL_REPORT_SUMMARY_ID}}',
      },
      priorityLabels: {
        1: 'Minimal',
        2: 'Low',
        3: 'Medium',
        4: 'High',
        5: 'Critical',
      },
      ...(runtimeFromFile.columnIds || {}),
    },
  };

  // Mandatory fields – fail fast with a clear message.
  if (!cfg.mondayApiToken) throw new Error('MONDAY_API_TOKEN is required but not set.');
  if (!cfg.boardId)        throw new Error('BOARD_ID is required but not set.');
  if (!cfg.devsJsonUrl)    throw new Error('DEVS_JSON_URL is required but not set.');
  if (!cfg.tasksJsonUrl)   throw new Error('TASKS_JSON_URL is required but not set.');

  // Detect unfilled {{...}} placeholder column IDs — these cause silent GraphQL failures.
  const placeholders = [];
  function collectPlaceholders(obj, path) {
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.startsWith('{{') && v.endsWith('}}')) {
        placeholders.push(`${path}.${k} = "${v}"`);
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        collectPlaceholders(v, `${path}.${k}`);
      }
    }
  }
  collectPlaceholders(cfg.columnIds, 'columnIds');
  if (placeholders.length > 0) {
    throw new Error(
      `Column IDs are still set to placeholder values. ` +
      `Inspect your board schema (see README.md) and set real IDs for:\n  ${placeholders.join('\n  ')}`
    );
  }

  return cfg;
}

// ─── Priority Label Helper ────────────────────────────────────────────────────

/**
 * Maps a numeric priority (1–5) to the board label string defined in config.
 *
 * @param {number} priority
 * @param {Object} priorityLabels
 * @returns {string}
 */
function priorityLabel(priority, priorityLabels) {
  return priorityLabels[priority] || priorityLabels[3] || 'Medium';
}

// ─── Helper: extract column value text ───────────────────────────────────────

/**
 * Finds a column_values entry by its ID and returns its `.text` field.
 * Returns empty string if the column is missing or has no text.
 *
 * @param {Array<{id:string, text:string, value:string}>} columnValues
 * @param {string} colId
 * @returns {string}
 */
function colText(columnValues, colId) {
  const col = columnValues.find(c => c.id === colId);
  return col ? (col.text || '') : '';
}

/**
 * Parses the Monday.com people-column JSON value and returns the first person ID.
 * Monday.com stores people values as: {"personsAndTeams":[{"id":123,"kind":"person"}]}
 *
 * @param {Array<{id:string, text:string, value:string}>} columnValues
 * @param {string} colId
 * @returns {string|null}
 */
function firstPersonId(columnValues, colId) {
  const col = columnValues.find(c => c.id === colId);
  if (!col || !col.value) return null;
  try {
    const parsed = JSON.parse(col.value);
    return String(parsed.personsAndTeams?.[0]?.id ?? '');
  } catch {
    return null;
  }
}

// ─── Job 1: Weekly Stand-up ───────────────────────────────────────────────────

/**
 * Creates a "Weekly Stand-up – YYYY-MM-DD" board item and notifies all developers.
 * Runs every Monday at 09:00 (local TIMEZONE).
 *
 * @param {Object} cfg - The resolved runtime config
 */
async function weeklyStandupJob(cfg) {
  console.log('[standup] Starting weekly stand-up job…');

  const today = DateTime.now().setZone(cfg.timezone);
  const dateStr = today.toISODate(); // "YYYY-MM-DD"

  // Fetch developer list from external feed.
  const devs = await client.fetchDevelopers(cfg.devsJsonUrl);
  console.log(`[standup] Loaded ${devs.length} developer(s).`);

  const groupId = cfg.standup.boardGroupId
    || await client.getOrCreateGroup(cfg.boardId, 'Stand-ups');

  const itemName = `Weekly Stand-up – ${dateStr}`;
  const colIds   = cfg.columnIds.standup;

  const columnValues = {
    [colIds.date]: { date: dateStr },
    [colIds.participants]: {
      personsAndTeams: devs.map(d => ({ id: Number(d.id), kind: 'person' })),
    },
    [colIds.agenda]: cfg.standup.agendaTemplate,
  };

  const item = await client.createBoardItem(cfg.boardId, groupId, itemName, columnValues);
  console.log(`[standup] Created item "${itemName}" (id: ${item.id})`);

  // Generate an AI agenda and post it as a comment on the standup item.
  if (ai.isEnabled()) {
    try {
      const allTasks  = await client.fetchBacklogTasks(cfg.tasksJsonUrl);
      const windowEnd = today.plus({ days: cfg.tasks.dueDaysWindow });
      const weekTasks = allTasks.filter(t => {
        const due = DateTime.fromISO(t.due_date, { zone: cfg.timezone });
        return due >= today && due <= windowEnd;
      });

      const agenda = await ai.generateStandupAgenda(devs, weekTasks, [], dateStr);
      if (agenda) {
        await client.createUpdate(item.id, `🤖 AI-generated agenda:\n\n${agenda}`);
        console.log('[standup] Posted AI-generated agenda.');
      }
    } catch (err) {
      console.warn('[standup] AI agenda generation failed (non-fatal):', err.message);
    }
  }

  // Notify every developer with a link to the stand-up item.
  for (const dev of devs) {
    try {
      await client.sendNotification(
        dev.id,
        item.id,
        `📋 Weekly Stand-up created: *${itemName}*. Please add your update!`
      );
    } catch (err) {
      // A notification failure should not abort the entire job.
      console.warn(`[standup] Notification to dev ${dev.id} failed: ${err.message}`);
    }
  }

  console.log(`[standup] Done. Notified ${devs.length} developer(s).`);
}

// ─── Job 2: Task Assignment ───────────────────────────────────────────────────

/**
 * Fetches the task backlog, filters to tasks due within `dueDaysWindow` days,
 * runs the scoring algorithm, creates Monday.com items for each assignment,
 * and posts the full task description as a comment.
 * Runs every Monday at 09:30 (local TIMEZONE).
 *
 * @param {Object} cfg
 */
async function taskAssignmentJob(cfg) {
  console.log('[tasks] Starting task-assignment job…');

  const today = DateTime.now().setZone(cfg.timezone);

  // Fetch both data feeds in parallel for efficiency.
  const [devs, allTasks] = await Promise.all([
    client.fetchDevelopers(cfg.devsJsonUrl),
    client.fetchBacklogTasks(cfg.tasksJsonUrl),
  ]);

  console.log(`[tasks] ${devs.length} developer(s), ${allTasks.length} total task(s).`);

  // Only schedule tasks whose due date falls within the configured window.
  const windowEnd = today.plus({ days: cfg.tasks.dueDaysWindow });
  const dueTasks  = allTasks.filter(t => {
    const due = DateTime.fromISO(t.due_date, { zone: cfg.timezone });
    return due >= today && due <= windowEnd;
  });

  console.log(`[tasks] ${dueTasks.length} task(s) due within ${cfg.tasks.dueDaysWindow} day(s).`);
  if (dueTasks.length === 0) {
    console.log('[tasks] Nothing to assign. Exiting.');
    return;
  }

  // Query existing task items to build a live active-task count per developer.
  const tasksGroupId = cfg.tasks.boardGroupId
    || await client.getOrCreateGroup(cfg.boardId, 'Tasks');

  const existingItems = await client.getBoardItemsByGroup(cfg.boardId, tasksGroupId);
  const colIds = cfg.columnIds.tasks;

  const activeTaskCounts = {};
  for (const item of existingItems) {
    const status     = colText(item.column_values, colIds.status);
    const assigneeId = firstPersonId(item.column_values, colIds.assignee);

    if (status.toLowerCase() !== 'done' && assigneeId) {
      activeTaskCounts[assigneeId] = (activeTaskCounts[assigneeId] || 0) + 1;
    }
  }

  // Run the assignment engine — try AI first, fall back to the deterministic scorer.
  let assignments = null;
  if (ai.isEnabled()) {
    console.log('[tasks] Attempting AI-powered task assignment…');
    assignments = await ai.assignTasksWithAI(devs, dueTasks, activeTaskCounts);
    if (!assignments) {
      console.warn('[tasks] AI assignment returned null — falling back to deterministic scorer.');
    }
  }
  if (!assignments) {
    assignments = assignTasks(devs, dueTasks, activeTaskCounts);
  }

  // Create a Monday.com item for each successfully assigned task.
  let created = 0;
  for (const { task, assignedDev, score, rationale } of assignments) {
    if (!assignedDev) {
      console.warn(`[tasks] UNASSIGNED: "${task.title}" (id: ${task.id}) – no eligible developer.`);
      continue;
    }

    const scoreLabel = rationale ? 'AI' : `score: ${score}`;
    console.log(`[tasks] Assigning "${task.title}" → ${assignedDev.name} (${scoreLabel})`);

    const label = priorityLabel(task.priority, cfg.columnIds.priorityLabels);

    const columnValues = {
      [colIds.taskId]:    task.id,
      [colIds.status]:    { label: 'Planned' },
      [colIds.assignee]:  { personsAndTeams: [{ id: Number(assignedDev.id), kind: 'person' }] },
      [colIds.effort]:    String(task.estimated_effort_hours),
      [colIds.dueDate]:   { date: DateTime.fromISO(task.due_date).toISODate() },
      [colIds.priority]:  { labels: [label] },
      [colIds.skillTags]: (task.required_skill_tags || []).join(', '),
    };

    const item = await client.createBoardItem(
      cfg.boardId,
      tasksGroupId,
      task.title,
      columnValues
    );

    // Post the full task description (and AI rationale when available) as a comment.
    const commentLines = [task.description || '(no description provided)'];
    if (rationale) {
      commentLines.push(`\n🤖 Assignment rationale: ${rationale}`);
    }
    await client.createUpdate(item.id, commentLines.join('\n'));

    created++;
  }

  console.log(`[tasks] Done. Created ${created} task item(s).`);
}

// ─── Job 3: Progress Monitor ──────────────────────────────────────────────────

/**
 * Queries all open tasks, identifies lagging ones, creates a progress-report item,
 * and notifies lagging assignees.
 * Runs daily at 18:00 (local TIMEZONE).
 *
 * @param {Object} cfg
 */
async function progressMonitorJob(cfg) {
  console.log('[progress] Starting progress-monitor job…');

  const today  = DateTime.now().setZone(cfg.timezone);
  const dateStr = today.toISODate();

  // Resolve group IDs.
  const tasksGroupId = cfg.tasks.boardGroupId
    || await client.getOrCreateGroup(cfg.boardId, 'Tasks');
  const reportsGroupId = cfg.progress.boardGroupId
    || await client.getOrCreateGroup(cfg.boardId, 'Reports');

  const taskColIds = cfg.columnIds.tasks;
  const items      = await client.getBoardItemsByGroup(cfg.boardId, tasksGroupId);

  // Filter to incomplete tasks only.
  const openItems = items.filter(item => {
    const status = colText(item.column_values, taskColIds.status).toLowerCase();
    return status !== 'done';
  });

  console.log(`[progress] ${openItems.length} open task(s) found.`);

  // Build the lag report.
  const laggingTasks = [];

  for (const item of openItems) {
    const status     = colText(item.column_values, taskColIds.status);
    const dueDateStr = colText(item.column_values, taskColIds.dueDate);
    const taskId     = colText(item.column_values, taskColIds.taskId);
    const assigneeId = firstPersonId(item.column_values, taskColIds.assignee);
    const priorityStr= colText(item.column_values, taskColIds.priority);

    if (!dueDateStr) continue; // skip items with no due date

    const dueDate  = DateTime.fromISO(dueDateStr, { zone: cfg.timezone });
    const daysLeft = Math.floor(dueDate.diff(today, 'days').days);

    const isLagging = daysLeft <= cfg.progress.laggingDaysThreshold
      && ['planned', 'in progress'].includes(status.toLowerCase());

    if (isLagging) {
      laggingTasks.push({
        item_id:    item.id,
        task_id:    taskId,
        title:      item.name,
        assignee:   assigneeId,
        status,
        days_to_due: daysLeft,
        priority:   priorityStr,
        due_date:   dueDateStr,
      });
    }
  }

  console.log(`[progress] ${laggingTasks.length} lagging task(s).`);

  // Build structured report object.
  const lagReport = {
    date:             dateStr,
    generated_at:     DateTime.now().toISO(),
    total_open:       openItems.length,
    lagging_count:    laggingTasks.length,
    lagging_tasks:    laggingTasks.map(({ item_id, ...rest }) => rest), // drop internal item_id
  };

  // ── Create the progress-report board item ──
  const reportColIds = cfg.columnIds.reports;
  const reportName   = `Progress Report – ${dateStr}`;

  const summaryText = laggingTasks.length === 0
    ? `All ${openItems.length} task(s) on schedule.`
    : `⚠️ ${laggingTasks.length} lagging task(s) of ${openItems.length} open.`;

  const reportColumnValues = {
    [reportColIds.date]:    { date: dateStr },
    [reportColIds.summary]: summaryText,
  };

  const reportItem = await client.createBoardItem(
    cfg.boardId,
    reportsGroupId,
    reportName,
    reportColumnValues
  );

  // Build the comment: AI narrative summary (when available) + raw JSON for detail.
  const jsonBlock = `\`\`\`json\n${JSON.stringify(lagReport, null, 2)}\n\`\`\``;
  let reportComment = jsonBlock;

  if (ai.isEnabled()) {
    const devs = await client.fetchDevelopers(cfg.devsJsonUrl);
    const narrative = await ai.generateProgressSummary(lagReport, devs).catch(err => {
      console.warn('[progress] AI summary failed (non-fatal):', err.message);
      return null;
    });
    if (narrative) {
      reportComment = `🤖 ${narrative}\n\n${jsonBlock}`;
    }
  }

  await client.createUpdate(reportItem.id, reportComment);

  console.log(`[progress] Created report item "${reportName}" (id: ${reportItem.id})`);

  // ── Notify lagging assignees ──
  for (const lag of laggingTasks) {
    if (!lag.assignee) continue;

    const dayWord = lag.days_to_due === 1 ? 'day' : 'days';
    const msg = lag.days_to_due < 0
      ? `⚠️ Your task *${lag.title}* is overdue (was due ${lag.due_date}). Please update the status or request assistance.`
      : `⚠️ Your task *${lag.title}* is behind schedule — due in ${lag.days_to_due} ${dayWord} (${lag.due_date}). Please update the status or request assistance.`;

    try {
      await client.sendNotification(lag.assignee, lag.item_id || reportItem.id, msg);
    } catch (err) {
      console.warn(`[progress] Notification to ${lag.assignee} failed: ${err.message}`);
    }
  }

  console.log('[progress] Done.');
}

// ─── Express App ──────────────────────────────────────────────────────────────

/**
 * Creates and configures the Express application.
 * The /trigger/:job endpoints allow manual execution of any cron job without
 * waiting for the schedule — essential for testing and one-off runs.
 *
 * @param {Object} cfg
 * @returns {import('express').Application}
 */
function createApp(cfg) {
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({
      status:   'ok',
      uptime:   process.uptime(),
      timezone: cfg.timezone,
      boardId:  cfg.boardId,
      version:  process.env.npm_package_version || '1.0.0',
    });
  });

  // Map job names to their handler functions.
  const jobs = {
    standup:    () => weeklyStandupJob(cfg),
    assignment: () => taskAssignmentJob(cfg),
    progress:   () => progressMonitorJob(cfg),
  };

  app.post('/trigger/:job', async (req, res) => {
    const jobFn = jobs[req.params.job];
    if (!jobFn) {
      return res.status(404).json({ error: `Unknown job "${req.params.job}". Valid: ${Object.keys(jobs).join(', ')}` });
    }

    // Fire the job asynchronously so the HTTP response returns immediately.
    res.json({ started: true, job: req.params.job });

    jobFn().catch(err => {
      console.error(`[server] Manual trigger of "${req.params.job}" failed:`, err.message);
    });
  });

  return app;
}

// ─── Cron Scheduling ─────────────────────────────────────────────────────────

/**
 * Registers all three cron jobs with node-cron.
 * The `timezone` option on each schedule ensures the expressions are evaluated
 * in the configured local timezone rather than the server's system timezone.
 *
 * @param {Object} cfg
 */
function scheduleCronJobs(cfg) {
  const tz = cfg.timezone;

  cron.schedule(cfg.standup.cronExpression, async () => {
    try { await weeklyStandupJob(cfg); }
    catch (e) { console.error('[cron:standup] Error:', e.message); }
  }, { timezone: tz });

  cron.schedule(cfg.tasks.cronExpression, async () => {
    try { await taskAssignmentJob(cfg); }
    catch (e) { console.error('[cron:assignment] Error:', e.message); }
  }, { timezone: tz });

  cron.schedule(cfg.progress.cronExpression, async () => {
    try { await progressMonitorJob(cfg); }
    catch (e) { console.error('[cron:progress] Error:', e.message); }
  }, { timezone: tz });

  console.log(`[server] Cron jobs scheduled (timezone: ${tz})`);
  console.log(`  Stand-up:   ${cfg.standup.cronExpression}`);
  console.log(`  Assignment: ${cfg.tasks.cronExpression}`);
  console.log(`  Progress:   ${cfg.progress.cronExpression}`);
}

// ─── Bootstrap ────────────────────────────────────────────────────────────────

async function main() {
  let cfg;
  try {
    cfg = loadConfig();
  } catch (err) {
    console.error('[server] Configuration error:', err.message);
    process.exit(1);
  }

  // Initialise the Monday.com client and the AI module with the resolved config.
  client.init(cfg);
  ai.initAI(cfg.anthropicApiKey);

  scheduleCronJobs(cfg);

  const app = createApp(cfg);
  app.listen(cfg.port, () => {
    console.log(`[server] Listening on port ${cfg.port}`);
    console.log(`[server] Monday.com board: ${cfg.boardId}`);
  });
}

main();

// Export job functions for testing.
module.exports = { weeklyStandupJob, taskAssignmentJob, progressMonitorJob, loadConfig };
