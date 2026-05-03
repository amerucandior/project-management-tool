# Monday.com Automation Service

Weekly stand-up creation, developer task assignment, and daily progress monitoring — all automated on Monday.com. Optionally enhanced with Claude AI for intelligent task assignment, stand-up agendas, and progress narratives.

## Prerequisites

- Node.js ≥ 18
- A Monday.com account with a Personal API Token (scopes: `boards:read`, `boards:write`, `items:read`, `items:write`, `users:read`, `notifications:write`)
- A Monday.com board with the following columns added manually:
  - **Stand-ups group**: Date, People (Participants), Text (Agenda)
  - **Tasks group**: Text (Task ID), Status, People (Assignee), Numbers (Effort), Date (Due Date), Status (Priority), Text (Skill Tags)
  - **Reports group**: Date, Text (Summary)
- (Optional) An Anthropic API key for AI-powered features

## Setup

```bash
# 1. Install dependencies
npm install

# 2. Copy the environment template
cp .env.example .env

# 3. Fill in your values in .env
#    MONDAY_API_TOKEN, BOARD_ID, DEVS_JSON_URL, TASKS_JSON_URL, TIMEZONE
#    ANTHROPIC_API_KEY (optional — enables AI features)

# 4. Discover your board's column IDs (replace YOUR_BOARD_ID and YOUR_TOKEN)
curl -s -X POST https://api.monday.com/v2 \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "API-Version: 2025-04" \
  -H "Content-Type: application/json" \
  -d '{"query":"{ boards(ids:[YOUR_BOARD_ID]) { columns { id title type } } }"}' | jq .

# 5. Paste the real column IDs into the columnIds block at the bottom of config.json
#    (the top-level block, not inside "properties")

# 6. Start the server
npm start
```

If any column ID is still a `{{placeholder}}` at startup, the server will exit immediately with a list of exactly which IDs need filling in.

## config.json — Column IDs

Column IDs live in the **top-level** `columnIds` block of `config.json`:

```json
{
  "columnIds": {
    "standup": {
      "date":         "date_xxxxxxxx",
      "participants": "multiple_person_xxxxxxxx",
      "agenda":       "text_xxxxxxxx"
    },
    "tasks": {
      "taskId":    "text_xxxxxxxx",
      "status":    "color_xxxxxxxx",
      "assignee":  "multiple_person_xxxxxxxx",
      "effort":    "numeric_xxxxxxxx",
      "dueDate":   "date_xxxxxxxx",
      "priority":  "color_xxxxxxxx",
      "skillTags": "text_xxxxxxxx"
    },
    "reports": {
      "date":    "date_xxxxxxxx",
      "summary": "text_xxxxxxxx"
    }
  }
}
```

> The `properties` section of `config.json` is a JSON Schema for documentation only — values inside it are not read at runtime.

## Data Feed Schemas

### DEVS_JSON_URL — plain JSON array:
```json
[
  {
    "id": 4616627,
    "name": "Alice Chen",
    "role": "backend",
    "skill_tags": ["nodejs", "react", "postgres"],
    "skill_level": 4,
    "max_concurrent_tasks": 3
  }
]
```
> `id` must be the developer's Monday.com user ID. Run `{ users { id name email } }` to look them up.

### TASKS_JSON_URL — plain JSON array:
```json
[
  {
    "id": "TASK-001",
    "title": "Migrate auth service",
    "description": "Full description posted as a board comment.",
    "required_skill_tags": ["nodejs", "postgres"],
    "estimated_effort_hours": 16,
    "due_date": "2026-05-10T00:00:00.000Z",
    "priority": 5
  }
]
```
> Both files must be **plain arrays** — do not wrap them in an object. Skill tags are matched case-insensitively.
> Tasks whose `due_date` is in the past are ignored by the assignment job. Only tasks due within `tasks.dueDaysWindow` days (default: 7) are scheduled.

## AI Features (Optional)

Set `ANTHROPIC_API_KEY` in `.env` to enable Claude-powered enhancements:

| Feature | Job | Behaviour without key |
|---|---|---|
| Intelligent task assignment | Task Assignment | Falls back to deterministic scorer |
| Stand-up agenda generation | Weekly Stand-up | Skipped, no agenda comment posted |
| Progress narrative summary | Progress Monitor | Raw JSON report only |

All AI calls degrade gracefully — the jobs complete successfully without the key.

## Running

```bash
npm start          # production
npm run dev        # development (auto-restarts on file changes)
npm test           # unit tests (pure assignment logic, no Monday.com calls)
```

The server listens on port 3000 (configurable via `PORT` env var).

## Cron Schedule

| Job | Default Schedule | Timezone |
|---|---|---|
| Weekly Stand-up | Monday 09:00 | `TIMEZONE` env var |
| Task Assignment | Monday 09:30 | `TIMEZONE` env var |
| Progress Monitor | Daily 18:00 | `TIMEZONE` env var |

Schedules can be overridden in `config.json` under `standup.cronExpression`, `tasks.cronExpression`, `progress.cronExpression`.

## Manual Triggers (Testing)

Fire any job immediately without waiting for the cron schedule:

```bash
curl -X POST http://localhost:3000/trigger/standup
curl -X POST http://localhost:3000/trigger/assignment
curl -X POST http://localhost:3000/trigger/progress
```

The HTTP response returns immediately; watch the server terminal for per-step logs and any API errors.

## Health Check

```
GET /health
→ { "status": "ok", "uptime": 42.3, "timezone": "America/New_York", "boardId": "..." }
```

## Deployment on Monday.com Apps Framework

```bash
# Install the Monday Apps CLI
npm install -g @mondaycom/apps-cli

# Authenticate
mapps init

# Set environment variables
mapps code:env --set MONDAY_API_TOKEN=xxxx
mapps code:env --set BOARD_ID=your_board_id
mapps code:env --set DEVS_JSON_URL=https://...
mapps code:env --set TASKS_JSON_URL=https://...
mapps code:env --set TIMEZONE=America/New_York
mapps code:env --set ANTHROPIC_API_KEY=sk-ant-...  # optional

# Push and deploy
mapps code:push
```
