/**
 * Brain query — natural language Q&A over the claude-mem knowledge base.
 *
 * Flow:
 *   1. FTS5 candidate retrieval: pull the top-N observations matching the
 *      question across observations_fts + session_summaries_fts.
 *   2. Assemble a compact context doc from those candidates.
 *   3. POST the question + context to the OpenAI Chat Completions API.
 *   4. Return answer text + candidate IDs so the UI can highlight them.
 *
 * Requires OPENAI_API_KEY in the environment. If absent, the endpoint
 * returns a helpful error rather than failing silently.
 *
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const brainDb = require('./brain-db');

const CANDIDATE_LIMIT = 50;
const MAX_CONTEXT_CHARS = 60000;
const NARRATIVE_SLICE = 1400;
const OPENAI_MODEL = process.env.BRAIN_MODEL || 'gpt-4o-mini';
const OPENAI_TIMEOUT_MS = 90 * 1000;

// ─── API key loading ─────────────────────────────────────────
// Priority: env var > ~/.myrlin/config.json > null.
// When env is set but config isn't, we persist the key once so server
// restarts without the env var still work.

const CONFIG_DIR = path.join(os.homedir(), '.myrlin');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')); } catch (_) { return {}; }
}

function writeConfigKey(key) {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const cfg = readConfig();
    if (cfg.openaiApiKey === key) return;
    cfg.openaiApiKey = key;
    const tmp = CONFIG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, CONFIG_FILE);
  } catch (err) {
    console.error('[brain] failed to persist openaiApiKey:', err.message);
  }
}

function getOpenAIKey() {
  const fromEnv = process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim();
  if (fromEnv) {
    // Opportunistic persist: only write if not already stored.
    const cfg = readConfig();
    if (!cfg.openaiApiKey) writeConfigKey(fromEnv);
    return fromEnv;
  }
  const cfg = readConfig();
  return (cfg.openaiApiKey && cfg.openaiApiKey.trim()) || null;
}

/** Public helper so the server can surface key status on startup. */
function openAIKeyStatus() {
  const k = getOpenAIKey();
  if (!k) return { set: false, source: null };
  if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim()) return { set: true, source: 'env' };
  return { set: true, source: 'config' };
}

const STOPWORDS = new Set([
  'a','an','and','or','but','the','is','are','was','were','be','been','being',
  'to','of','in','on','at','by','for','with','from','as','that','this','these',
  'those','it','its','i','you','we','they','he','she','them','us','our','your',
  'do','does','did','doing','done','have','has','had','having','can','could',
  'should','would','will','shall','may','might','must','if','then','than',
  'what','why','how','when','where','who','which','whose','whom','so','just',
  'about','over','under','into','out','up','down','here','there','not','no'
]);

/**
 * Escape a user question for safe use inside an FTS5 MATCH expression.
 * Strategy: extract [A-Za-z0-9_]+ tokens, drop common English stopwords,
 * quote each remaining token, OR them together. bm25() re-ranks by
 * relevance, so OR is the right trade-off (recall > precision).
 */
function ftsQuery(q) {
  const tokens = String(q || '')
    .toLowerCase()
    .split(/[^A-Za-z0-9_]+/)
    .filter(t => t.length >= 2 && t.length <= 64 && !STOPWORDS.has(t))
    .slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map(t => '"' + t.replace(/"/g, '""') + '"').join(' OR ');
}

/**
 * Run FTS5 search across observations + session_summaries.
 * Returns ranked candidate rows with a score column (bm25, lower is better).
 */
function retrieveCandidates(question) {
  const match = ftsQuery(question);
  if (!match) return [];

  const obs = brainDb._query(
    `SELECT 'observation' AS kind, o.id, o.title, o.subtitle, o.project,
            o.memory_session_id, o.narrative, o.facts, bm25(observations_fts) AS score
       FROM observations_fts
       JOIN observations o ON o.rowid = observations_fts.rowid
      WHERE observations_fts MATCH ?
      ORDER BY score ASC
      LIMIT ?`,
    [match, CANDIDATE_LIMIT]
  ) || [];

  const summ = brainDb._query(
    `SELECT 'summary' AS kind, s.id, s.request AS title, s.learned AS subtitle, s.project,
            s.memory_session_id, s.completed AS narrative, s.notes AS facts,
            bm25(session_summaries_fts) AS score
       FROM session_summaries_fts
       JOIN session_summaries s ON s.rowid = session_summaries_fts.rowid
      WHERE session_summaries_fts MATCH ?
      ORDER BY score ASC
      LIMIT ?`,
    [match, CANDIDATE_LIMIT]
  ) || [];

  // Merge + re-sort by bm25
  return [...obs, ...summ]
    .sort((a, b) => (a.score ?? 0) - (b.score ?? 0))
    .slice(0, CANDIDATE_LIMIT);
}

/** Assemble a context block from the retrieved candidates. */
function buildContextBlock(candidates) {
  const parts = [];
  let total = 0;
  for (const c of candidates) {
    const piece = [
      `## [${c.kind}#${c.id}] ${c.title || ''}`,
      c.project ? `project: ${c.project}` : '',
      c.subtitle ? `summary: ${c.subtitle}` : '',
      c.narrative ? `detail: ${String(c.narrative).slice(0, NARRATIVE_SLICE)}` : '',
    ].filter(Boolean).join('\n');
    if (total + piece.length > MAX_CONTEXT_CHARS) break;
    parts.push(piece);
    total += piece.length;
  }
  return parts.join('\n\n');
}

/** Call the OpenAI Chat Completions API with a system+user prompt. */
async function askOpenAI(systemPrompt, userPrompt) {
  const apiKey = getOpenAIKey();
  if (!apiKey) throw new Error('OPENAI_API_KEY not set (env or ~/.myrlin/config.json → openaiApiKey)');

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS);
  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.2,
        max_tokens: 700,
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`OpenAI ${resp.status}: ${text.slice(0, 400)}`);
    }
    const data = await resp.json();
    return String(data.choices?.[0]?.message?.content || '').trim();
  } finally {
    clearTimeout(t);
  }
}

/**
 * Answer a user question grounded in claude-mem observations.
 * Returns { answer, citedNodeIds, candidates, tookMs, error? }.
 */
async function answerQuestion(question) {
  const started = Date.now();
  const stats = brainDb.getStats();
  if (!stats.available) {
    return { answer: '', citedNodeIds: [], candidates: [], error: 'claude-mem database unavailable' };
  }

  const candidates = retrieveCandidates(question);
  if (candidates.length === 0) {
    return {
      answer: 'No matches found in the knowledge base for that question.',
      citedNodeIds: [],
      candidates: [],
      tookMs: Date.now() - started,
    };
  }

  const citedNodeIds = candidates.map(c => `${c.kind}:${c.id}`);
  const contextBlock = buildContextBlock(candidates);

  const systemPrompt = [
    'You are the Genly project brain, answering questions grounded in claude-mem observations.',
    'Answer the user question using ONLY the context provided.',
    'Cite specific observations as [observation#123] or summaries as [summary#45] where relevant.',
    'If the context does not cover the question, say so plainly — do not invent.',
    'Keep answers concise (under 400 words). Prefer bullet points for multi-part answers.',
  ].join(' ');

  const userPrompt = [
    '--- CONTEXT ---',
    contextBlock,
    '--- END CONTEXT ---',
    '',
    'Question: ' + question,
  ].join('\n');

  try {
    const answer = await askOpenAI(systemPrompt, userPrompt);
    return {
      answer,
      citedNodeIds,
      candidates: candidates.map(c => ({ kind: c.kind, id: c.id, title: c.title, project: c.project })),
      model: OPENAI_MODEL,
      tookMs: Date.now() - started,
    };
  } catch (e) {
    return {
      answer: '',
      citedNodeIds,
      candidates: candidates.map(c => ({ kind: c.kind, id: c.id, title: c.title, project: c.project })),
      error: 'OpenAI call failed: ' + e.message,
      tookMs: Date.now() - started,
    };
  }
}

module.exports = { answerQuestion, ftsQuery, retrieveCandidates, openAIKeyStatus, getOpenAIKey };
