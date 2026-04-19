/**
 * Read-only wrapper around the claude-mem SQLite database.
 *
 * claude-mem persists all observations, session summaries, and prompts to
 * ~/.claude-mem/claude-mem.db. This module opens the DB read-only so we can
 * surface that data to the Brain tab without disturbing the claude-mem worker
 * (which writes concurrently in WAL mode).
 *
 * If claude-mem is not installed, every method returns a "not available"
 * response rather than throwing — callers can render an empty Brain tab
 * with an install hint.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_DB_PATH = path.join(os.homedir(), '.claude-mem', 'claude-mem.db');

let _db = null;
let _unavailableReason = null;

function getDbPath() {
  return process.env.CLAUDE_MEM_DB || DEFAULT_DB_PATH;
}

/**
 * Lazily open the DB read-only. Returns the sqlite instance or null if
 * unavailable. Cached for the lifetime of the process.
 */
function getDb() {
  if (_db) return _db;
  if (_unavailableReason) return null;

  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    _unavailableReason = `claude-mem database not found at ${dbPath}`;
    return null;
  }

  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (err) {
    _unavailableReason = 'node:sqlite unavailable — Node 22+ required';
    return null;
  }

  try {
    _db = new DatabaseSync(dbPath, { readOnly: true });
    return _db;
  } catch (err) {
    _unavailableReason = `failed to open claude-mem.db: ${err.message}`;
    return null;
  }
}

/** Report availability + path. Never throws. */
function status() {
  const dbPath = getDbPath();
  const exists = fs.existsSync(dbPath);
  if (!exists) return { available: false, reason: 'database file not found', dbPath };
  const db = getDb();
  if (!db) return { available: false, reason: _unavailableReason, dbPath };
  return { available: true, dbPath };
}

/** High-level counts for the Brain tab header strip. */
function getStats() {
  const db = getDb();
  if (!db) return { available: false, reason: _unavailableReason };

  const one = (sql) => {
    try { return db.prepare(sql).get(); } catch (_) { return null; }
  };

  const obs = one('SELECT COUNT(*) AS c FROM observations');
  const summ = one('SELECT COUNT(*) AS c FROM session_summaries');
  const sdk = one('SELECT COUNT(*) AS c FROM sdk_sessions');
  const prompts = one('SELECT COUNT(*) AS c FROM user_prompts');

  return {
    available: true,
    observations: obs ? obs.c : 0,
    sessionSummaries: summ ? summ.c : 0,
    sdkSessions: sdk ? sdk.c : 0,
    userPrompts: prompts ? prompts.c : 0,
  };
}

/** Rows per distinct project, highest first. Source for default filter chips. */
function getProjectsBreakdown(limit = 50) {
  const db = getDb();
  if (!db) return [];
  try {
    return db
      .prepare(
        `SELECT project, COUNT(*) AS count FROM observations
         WHERE project IS NOT NULL
         GROUP BY project
         ORDER BY count DESC
         LIMIT ?`
      )
      .all(limit);
  } catch (_) {
    return [];
  }
}

/**
 * Run a read-only SQL statement and return all rows. Returns null when the
 * DB is unavailable or the statement errors — callers render empty state.
 * Use positional placeholders ('?') only; we don't enable named params.
 */
function _query(sql, params = []) {
  const db = getDb();
  if (!db) return null;
  try {
    return db.prepare(sql).all(...params);
  } catch (err) {
    return null;
  }
}

/** Close + reset — used by tests to swap env between runs. */
function _reset() {
  if (_db) {
    try { _db.close(); } catch (_) {}
  }
  _db = null;
  _unavailableReason = null;
}

module.exports = {
  status,
  getStats,
  getProjectsBreakdown,
  _query,
  _reset,
};
