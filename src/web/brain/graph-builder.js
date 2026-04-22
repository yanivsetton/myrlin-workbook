/**
 * Materializes graph nodes + edges from the claude-mem SQLite database.
 *
 * The "Brain" tab renders a force-directed graph of projects, sessions,
 * memories, and files derived from claude-mem's knowledge store. At scale
 * the raw data is too dense to render directly (8k+ observations), so we
 * expose several scopes:
 *
 *   - default           : projects + sessions + top-N files (overview)
 *   - project:{name}    : everything tied to one project
 *   - session:{id}      : everything tied to one session
 *   - file:{path}       : everything referencing one file
 *
 * Only the `default` scope is implemented in this first commit; the rest
 * return empty graphs and are wired up in a follow-up commit.
 *
 * Results are cached in memory with a short TTL — force-graph does not need
 * real-time freshness, and claude-mem writes WAL that settles over seconds.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const fs = require('fs');
const path = require('path');
const brainDb = require('./brain-db');

const GENLY_ROOT = '/home/ubuntu/genly';
const CACHE_TTL_MS = 60 * 1000;
const DEFAULT_TOP_FILES = 300;

// ─── Project → repo path mapping ─────────────────────────────────────

/**
 * Build a map of project-field values (observations.project) to absolute
 * repo paths on disk. We scan /home/ubuntu/genly/* once and add known
 * aliases that don't match directory names.
 */
let _projectMapCache = null;
function getProjectMap() {
  if (_projectMapCache) return _projectMapCache;
  const map = new Map();
  try {
    for (const name of fs.readdirSync(GENLY_ROOT)) {
      const full = path.join(GENLY_ROOT, name);
      try {
        if (fs.statSync(full).isDirectory()) map.set(name, full);
      } catch (_) {}
    }
  } catch (_) {}
  // Genly's own repo lives outside /home/ubuntu/genly
  if (!map.has('myrlin-workbook')) map.set('myrlin-workbook', '/home/ubuntu/myrlin-workbook');
  _projectMapCache = map;
  return map;
}

/** Is `value` a known project that maps to a real repo on disk? */
function isMappedProject(value) {
  return getProjectMap().has(value);
}

// ─── File path canonicalization ──────────────────────────────────────

/**
 * Normalize a single file path reference into a canonical absolute form
 * when possible. Relative paths are prepended with the project's repo
 * root when the project maps; otherwise they stay tagged as relative.
 */
function canonicalizeFile(raw, project) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (raw.startsWith('http')) return null;

  // Absolute paths: strip trailing slash, resolve ..
  if (raw.startsWith('/')) {
    try { return path.resolve(raw); } catch (_) { return raw; }
  }

  const projectMap = getProjectMap();

  // Relative path that already begins with a project directory name
  const firstSeg = raw.split('/')[0];
  if (projectMap.has(firstSeg)) {
    return path.resolve(projectMap.get(firstSeg), raw.slice(firstSeg.length + 1));
  }

  // Relative path inside a project with a clean mapping
  if (project && projectMap.has(project)) {
    return path.resolve(projectMap.get(project), raw);
  }

  // Unresolved — keep a stable tag so the same unresolved ref dedupes
  return `relative:${project || 'unknown'}/${raw}`;
}

/** Parse a JSON-encoded string array safely. */
function parseArray(s) {
  if (!s) return [];
  try { const a = JSON.parse(s); return Array.isArray(a) ? a : []; } catch (_) { return []; }
}

// ─── Graph materialization ───────────────────────────────────────────

let _cache = { ts: 0, scope: null, data: null };

/**
 * Default scope: top-level overview.
 *   Nodes : projects (all distinct) + sessions (all sdk_sessions)
 *           + top-N files by reference count
 *   Edges : project↔session, session↔file, project↔file (aggregated)
 *
 * Return shape is force-graph-friendly:
 *   { nodes: [{id, type, label, meta, weight}],
 *     edges: [{source, target, type, weight}] }
 */
function buildDefaultGraph({ topFiles = DEFAULT_TOP_FILES } = {}) {
  const stats = brainDb.getStats();
  if (!stats.available) {
    return { nodes: [], edges: [], meta: { available: false, reason: stats.reason } };
  }

  // Use a fresh lightweight read pass via the brainDb module. We expose a
  // raw query helper below so this module stays decoupled from node:sqlite.
  const projects = brainDb.getProjectsBreakdown(100);
  const sessions = brainDb._query(
    `SELECT id, content_session_id, memory_session_id, project, user_prompt,
            custom_title, started_at_epoch, status
       FROM sdk_sessions
       ORDER BY started_at_epoch DESC
       LIMIT 500`
  ) || [];

  // Count file refs across observations + summaries
  const fileCount = new Map(); // canonical path -> { count, project -> count }
  const sessionFile = new Map(); // session_db_id -> Set(file)

  const obsRows = brainDb._query(
    `SELECT o.project, o.files_read, o.files_modified, o.memory_session_id
       FROM observations o
      WHERE (o.files_read IS NOT NULL AND o.files_read != '[]')
         OR (o.files_modified IS NOT NULL AND o.files_modified != '[]')`
  ) || [];

  const summRows = brainDb._query(
    `SELECT s.project, s.files_read, s.files_edited, s.memory_session_id
       FROM session_summaries s
      WHERE (s.files_read IS NOT NULL AND s.files_read != '[]')
         OR (s.files_edited IS NOT NULL AND s.files_edited != '[]')`
  ) || [];

  // Build a quick memory_session_id -> sdk_session.id lookup
  const msToSessionId = new Map();
  for (const s of sessions) {
    if (s.memory_session_id) msToSessionId.set(s.memory_session_id, s.id);
  }

  function tally(row, readKey, modKey) {
    const files = new Set();
    for (const f of parseArray(row[readKey])) {
      const c = canonicalizeFile(f, row.project);
      if (c) files.add(c);
    }
    for (const f of parseArray(row[modKey])) {
      const c = canonicalizeFile(f, row.project);
      if (c) files.add(c);
    }
    const sessionId = msToSessionId.get(row.memory_session_id);
    for (const c of files) {
      const e = fileCount.get(c) || { count: 0, byProject: new Map() };
      e.count += 1;
      e.byProject.set(row.project, (e.byProject.get(row.project) || 0) + 1);
      fileCount.set(c, e);
      if (sessionId != null) {
        if (!sessionFile.has(sessionId)) sessionFile.set(sessionId, new Set());
        sessionFile.get(sessionId).add(c);
      }
    }
  }

  for (const r of obsRows) tally(r, 'files_read', 'files_modified');
  for (const r of summRows) tally(r, 'files_read', 'files_edited');

  // Top-N files
  const topFileList = [...fileCount.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, topFiles);
  const topFileSet = new Set(topFileList.map(([f]) => f));

  // ─── Build nodes ───
  const nodes = [];

  // Union project names from observations breakdown + sdk_sessions so we
  // never emit edges to a project node that wasn't created.
  const projectCounts = new Map();
  for (const p of projects) projectCounts.set(p.project, p.count);
  for (const s of sessions) {
    if (s.project && !projectCounts.has(s.project)) projectCounts.set(s.project, 0);
  }
  for (const [name, count] of projectCounts) {
    nodes.push({
      id: 'project:' + name,
      type: 'project',
      label: name,
      weight: count || 1,
      meta: { observations: count, mappedPath: getProjectMap().get(name) || null },
    });
  }

  for (const s of sessions) {
    nodes.push({
      id: 'session:' + s.id,
      type: 'session',
      label: s.custom_title || (s.user_prompt ? s.user_prompt.slice(0, 60) : ('session#' + s.id)),
      weight: 1,
      meta: {
        dbId: s.id,
        contentSessionId: s.content_session_id,
        memorySessionId: s.memory_session_id,
        project: s.project,
        startedAtEpoch: s.started_at_epoch,
        status: s.status,
      },
    });
  }

  for (const [f, info] of topFileList) {
    nodes.push({
      id: 'file:' + f,
      type: 'file',
      label: path.basename(f),
      weight: info.count,
      meta: {
        canonicalPath: f,
        refCount: info.count,
        relative: f.startsWith('relative:'),
      },
    });
  }

  // ─── Build edges ───
  const edges = [];

  // project ↔ session
  for (const s of sessions) {
    if (!s.project) continue;
    // Only add if project node exists (it always will if we kept all distinct values)
    edges.push({
      source: 'project:' + s.project,
      target: 'session:' + s.id,
      type: 'project-session',
      weight: 1,
    });
  }

  // session ↔ file (only for files in the top-N slice)
  for (const [sessionId, files] of sessionFile) {
    for (const f of files) {
      if (!topFileSet.has(f)) continue;
      edges.push({
        source: 'session:' + sessionId,
        target: 'file:' + f,
        type: 'session-file',
        weight: 1,
      });
    }
  }

  // project ↔ file (aggregated from fileCount[f].byProject)
  for (const [f, info] of topFileList) {
    for (const [proj, c] of info.byProject) {
      if (!proj) continue;
      edges.push({
        source: 'project:' + proj,
        target: 'file:' + f,
        type: 'project-file',
        weight: c,
      });
    }
  }

  // file ↔ file (co-occurrence: same session touched both files).
  // Weight = number of sessions that touched both. Derived from sessionFile map.
  // Only emit for files in the top-N slice to avoid an n² explosion.
  const pairCount = new Map(); // key "fA|fB" (sorted) -> count
  for (const [, files] of sessionFile) {
    const kept = [...files].filter(f => topFileSet.has(f)).sort();
    for (let i = 0; i < kept.length; i++) {
      for (let j = i + 1; j < kept.length; j++) {
        const k = kept[i] + '|' + kept[j];
        pairCount.set(k, (pairCount.get(k) || 0) + 1);
      }
    }
  }
  for (const [k, count] of pairCount) {
    if (count < 2) continue; // keep the graph readable — drop singleton co-touches
    const [a, b] = k.split('|');
    edges.push({
      source: 'file:' + a,
      target: 'file:' + b,
      type: 'file-file',
      weight: count,
    });
  }

  return {
    nodes,
    edges,
    meta: {
      available: true,
      scope: 'default',
      topFiles,
      counts: {
        projects: projects.length,
        sessions: sessions.length,
        files: topFileList.length,
        nodes: nodes.length,
        edges: edges.length,
      },
    },
  };
}

/** Cached front door. */
function buildGraph(opts = {}) {
  const scope = opts.scope || 'default';
  const now = Date.now();
  if (_cache.scope === scope && now - _cache.ts < CACHE_TTL_MS && !opts.force) {
    return _cache.data;
  }
  let data;
  if (scope === 'default') data = buildDefaultGraph(opts);
  else data = { nodes: [], edges: [], meta: { available: false, reason: `scope '${scope}' not implemented yet` } };
  _cache = { ts: now, scope, data };
  return data;
}

function _invalidate() { _cache = { ts: 0, scope: null, data: null }; }

module.exports = {
  buildGraph,
  canonicalizeFile,
  getProjectMap,
  isMappedProject,
  _invalidate,
};
