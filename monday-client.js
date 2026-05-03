/**
 * monday-client.js
 *
 * Thin wrapper around the Monday.com GraphQL API (v2).
 * Every exported function is async and automatically retried with exponential
 * back-off on transient failures (network errors, 5xx responses).
 *
 * ASSUMPTION: This module is initialised once at server start via `init(config)`.
 * The resolved config object (see config.json schema) is expected to contain:
 *   config.mondayApiToken    – Bearer token
 *   config.mondayApiVersion  – API-Version header value (e.g. "2025-04")
 *   config.retry             – { maxAttempts, baseDelayMs }
 *
 * WHY axios instead of monday-sdk-js: The official SDK does not expose a clean
 * way to set the `API-Version` header required since the 2025-04 release, so
 * raw axios POST calls are used throughout.
 */

'use strict';

const axios = require('axios');
const fs    = require('fs');
const path  = require('path');

const MONDAY_API_URL = 'https://api.monday.com/v2';

// Module-level config reference set by init().
let _cfg = null;

// ─── Initialisation ───────────────────────────────────────────────────────────

/**
 * Must be called before any other function in this module.
 * Stores the resolved config so every helper can read it without prop-drilling.
 *
 * @param {Object} config - The fully resolved runtime config object.
 */
function init(config) {
  _cfg = config;
}

// ─── Retry / Back-off ─────────────────────────────────────────────────────────

/**
 * Calls `fn` up to `maxAttempts` times with exponential back-off + ±10% jitter.
 * Delays:  attempt 1 → baseDelayMs, attempt 2 → 2×base, attempt 3 → 4×base …
 * Throws the last error after all attempts are exhausted.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {number} [maxAttempts=3]
 * @param {number} [baseDelayMs=500]
 * @returns {Promise<T>}
 */
async function retryWithBackoff(fn, maxAttempts = 3, baseDelayMs = 500) {
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;

      if (attempt === maxAttempts) break;

      // Exponential delay with ±10 % jitter to avoid thundering-herd retries.
      const raw = baseDelayMs * Math.pow(2, attempt - 1);
      const jittered = raw * (0.9 + Math.random() * 0.2);

      console.warn(
        `[monday-client] Attempt ${attempt}/${maxAttempts} failed: ${err.message}. ` +
        `Retrying in ${Math.round(jittered)}ms…`
      );

      await new Promise(r => setTimeout(r, jittered));
    }
  }

  throw lastError;
}

// ─── Core GraphQL Executor ────────────────────────────────────────────────────

/**
 * Sends a GraphQL query or mutation to Monday.com.
 * Automatically injects auth headers and retries on failure.
 *
 * @param {string} query      - GraphQL query/mutation string
 * @param {Object} [variables={}]
 * @returns {Promise<Object>} - The `data` field from the GraphQL response
 * @throws {Error} if the response contains GraphQL-level errors
 */
async function mondayQuery(query, variables = {}) {
  const { maxAttempts, baseDelayMs } = _cfg.retry;

  return retryWithBackoff(async () => {
    const response = await axios.post(
      MONDAY_API_URL,
      { query, variables },
      {
        headers: {
          'Authorization': `Bearer ${_cfg.mondayApiToken}`,
          'API-Version':   _cfg.mondayApiVersion,
          'Content-Type':  'application/json',
        },
        timeout: 15000, // 15 s hard timeout per request
      }
    );

    const body = response.data;

    // Monday.com returns HTTP 200 even for GraphQL errors – check explicitly.
    if (body.errors && body.errors.length > 0) {
      const messages = body.errors.map(e => e.message).join('; ');
      throw new Error(`Monday.com GraphQL error: ${messages}`);
    }

    return body.data;
  }, maxAttempts, baseDelayMs);
}

// ─── External JSON Fetch Helpers ──────────────────────────────────────────────

/**
 * Reads JSON from either a local file path or an HTTP(S) URL.
 * Local paths (anything that doesn't start with "http") are resolved
 * relative to the project root so you can set DEVS_JSON_URL=./devs.json.
 *
 * @param {string} urlOrPath
 * @returns {Promise<any>}
 */
async function readJson(urlOrPath) {
  if (!urlOrPath.startsWith('http')) {
    const abs = path.resolve(__dirname, urlOrPath);
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  }
  const { data } = await axios.get(urlOrPath, { timeout: 10000 });
  return data;
}

/**
 * Fetches the developer list from DEVS_JSON_URL (HTTP) or a local file path.
 *
 * @param {string} urlOrPath
 * @returns {Promise<import('./assignment').Developer[]>}
 */
async function fetchDevelopers(urlOrPath) {
  const { maxAttempts, baseDelayMs } = _cfg.retry;

  return retryWithBackoff(async () => {
    const data = await readJson(urlOrPath);
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error(`DEVS_JSON_URL did not return a non-empty array (got: ${typeof data})`);
    }
    return data;
  }, maxAttempts, baseDelayMs);
}

/**
 * Fetches the task backlog from TASKS_JSON_URL (HTTP) or a local file path.
 *
 * @param {string} urlOrPath
 * @returns {Promise<import('./assignment').Task[]>}
 */
async function fetchBacklogTasks(urlOrPath) {
  const { maxAttempts, baseDelayMs } = _cfg.retry;

  return retryWithBackoff(async () => {
    const data = await readJson(urlOrPath);
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error(`TASKS_JSON_URL did not return a non-empty array (got: ${typeof data})`);
    }
    return data;
  }, maxAttempts, baseDelayMs);
}

// ─── Board / Group Operations ─────────────────────────────────────────────────

/**
 * Returns all groups on the specified board.
 *
 * @param {string} boardId
 * @returns {Promise<Array<{id: string, title: string}>>}
 */
async function getBoardGroups(boardId) {
  const data = await mondayQuery(
    /* GraphQL */ `
      query ($boardId: ID!) {
        boards(ids: [$boardId]) {
          groups {
            id
            title
          }
        }
      }
    `,
    { boardId: String(boardId) }
  );

  return data.boards[0]?.groups ?? [];
}

/**
 * Creates a new group on the board.
 *
 * @param {string} boardId
 * @param {string} groupName
 * @returns {Promise<{id: string, title: string}>}
 */
async function createGroup(boardId, groupName) {
  const data = await mondayQuery(
    /* GraphQL */ `
      mutation ($boardId: ID!, $groupName: String!) {
        create_group(board_id: $boardId, group_name: $groupName) {
          id
          title
        }
      }
    `,
    { boardId: String(boardId), groupName }
  );

  return data.create_group;
}

/**
 * Returns the existing group with `groupName` (case-insensitive), or creates it.
 * This makes all group-dependent operations idempotent.
 *
 * @param {string} boardId
 * @param {string} groupName
 * @returns {Promise<string>} group ID
 */
async function getOrCreateGroup(boardId, groupName) {
  const groups = await getBoardGroups(boardId);
  const existing = groups.find(g => g.title.toLowerCase() === groupName.toLowerCase());

  if (existing) return existing.id;

  console.log(`[monday-client] Creating group "${groupName}" on board ${boardId}`);
  const created = await createGroup(boardId, groupName);
  return created.id;
}

// ─── Item Operations ──────────────────────────────────────────────────────────

/**
 * Creates a new item on the board inside the specified group.
 *
 * @param {string} boardId
 * @param {string} groupId
 * @param {string} itemName
 * @param {Object} columnValues - Plain JS object; will be JSON.stringify'd for the mutation.
 * @returns {Promise<{id: string, name: string}>}
 */
async function createBoardItem(boardId, groupId, itemName, columnValues) {
  const data = await mondayQuery(
    /* GraphQL */ `
      mutation ($boardId: ID!, $groupId: String!, $itemName: String!, $columnValues: JSON!) {
        create_item(
          board_id: $boardId,
          group_id: $groupId,
          item_name: $itemName,
          column_values: $columnValues
        ) {
          id
          name
        }
      }
    `,
    {
      boardId:      String(boardId),
      groupId,
      itemName,
      columnValues: JSON.stringify(columnValues),
    }
  );

  return data.create_item;
}

/**
 * Appends a text comment (update) to an existing item.
 * Used to attach full task descriptions and JSON reports to board items.
 *
 * @param {string} itemId
 * @param {string} bodyText - Plain text or Markdown supported by Monday.com updates
 * @returns {Promise<{id: string}>}
 */
async function createUpdate(itemId, bodyText) {
  const data = await mondayQuery(
    /* GraphQL */ `
      mutation ($itemId: ID!, $body: String!) {
        create_update(item_id: $itemId, body: $body) {
          id
        }
      }
    `,
    { itemId: String(itemId), body: bodyText }
  );

  return data.create_update;
}

/**
 * Fetches all items in a given group using cursor-based pagination.
 * Handles boards with more than 500 items per group automatically.
 *
 * @param {string} boardId
 * @param {string} groupId
 * @returns {Promise<Array<Object>>} Array of item objects with id, name, column_values
 */
async function getBoardItemsByGroup(boardId, groupId) {
  const items = [];
  let cursor = null;

  do {
    // First page uses items_page; subsequent pages use next_items_page.
    let data;

    if (!cursor) {
      data = await mondayQuery(
        /* GraphQL */ `
          query ($boardId: ID!, $groupId: String!) {
            boards(ids: [$boardId]) {
              groups(ids: [$groupId]) {
                items_page(limit: 500) {
                  cursor
                  items {
                    id
                    name
                    column_values {
                      id
                      text
                      value
                    }
                  }
                }
              }
            }
          }
        `,
        { boardId: String(boardId), groupId }
      );

      const page = data.boards[0]?.groups[0]?.items_page;
      if (!page) break;

      items.push(...page.items);
      cursor = page.cursor;
    } else {
      data = await mondayQuery(
        /* GraphQL */ `
          query ($cursor: String!) {
            next_items_page(cursor: $cursor, limit: 500) {
              cursor
              items {
                id
                name
                column_values {
                  id
                  text
                  value
                }
              }
            }
          }
        `,
        { cursor }
      );

      const page = data.next_items_page;
      if (!page) break;

      items.push(...page.items);
      cursor = page.cursor;
    }
  } while (cursor);

  return items;
}

// ─── Notification ─────────────────────────────────────────────────────────────

/**
 * Sends a Monday.com in-app notification to a single user, linking to a board item.
 *
 * @param {string|number} userId  - Monday.com user ID (integer)
 * @param {string|number} itemId  - Board item ID the notification links to
 * @param {string}        text    - Notification message text
 * @returns {Promise<{id: string}>}
 */
async function sendNotification(userId, itemId, text) {
  const data = await mondayQuery(
    /* GraphQL */ `
      mutation ($userId: ID!, $itemId: ID!, $text: String!) {
        create_notification(
          user_id: $userId,
          target_id: $itemId,
          text: $text,
          target_type: Project
        ) {
          id
        }
      }
    `,
    {
      userId: String(userId),
      itemId: String(itemId),
      text,
    }
  );

  return data.create_notification;
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  init,
  mondayQuery,
  fetchDevelopers,
  fetchBacklogTasks,
  getBoardGroups,
  createGroup,
  getOrCreateGroup,
  createBoardItem,
  createUpdate,
  getBoardItemsByGroup,
  sendNotification,
};
