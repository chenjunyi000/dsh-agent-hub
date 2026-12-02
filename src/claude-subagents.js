/**
 * Claude Code's native background subagents (sidechains), as read-only roster
 * rows for the team panel.
 *
 * Claude Code persists one native subagent per directory on disk:
 *
 *   ~/.claude/projects/<project-slug>/<parentSessionId>/subagents/
 *     agent-<agentId>.meta.json    agentType, toolUseId, requestShape, model …
 *     agent-<agentId>.jsonl        the child's transcript (`isSidechain: true`)
 *
 * This module reads the metadata file and only the timestamps of the first and
 * last transcript records. It never parses, stores or returns message content,
 * tool input, prompts or reasoning: `readClaudeSubagents()` returns roster rows
 * shaped as
 *
 *   {
 *     id: 'claude:<agentId>',
 *     name,                      // meta.description, else agentType, else a label
 *     kind: 'claude-sidechain',
 *     background,                // meta.requestShape === 'background'
 *     model,                     // meta.model, else meta.pickedEffortModel, else null
 *     finished,                  // meta.finished === true
 *     startedAt, updatedAt,      // ms from the transcript's first/last record
 *     source: { toolUseId, requestShape, parentSessionId },
 *   }
 *
 * Reading is best effort: a missing directory, a denied path or a corrupt file
 * yields fewer rows (often none) and never an exception. Every path segment is
 * checked before it is joined, and the resolved `subagents/` directory has to
 * be a direct child of the resolved parent-session directory inside the
 * canonical `<claudeHome>/projects` root. Nothing here writes, spawns a
 * process or touches the network.
 *
 * Wiring (architect-owned, deliberately not done here): pass the Claude profile
 * directory as `claudeHome` and the running CLI session id as
 * `parentSessionId`. Omit `projectSlug` to let this module find the one project
 * slug that owns that session.
 */
import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

/** Default roster size and the hard cap for one call. */
export const CLAUDE_SUBAGENT_LIMITS = Object.freeze({ default: 20, max: 50 });

const DEFAULT_LIMIT = CLAUDE_SUBAGENT_LIMITS.default;
const MAX_LIMIT = CLAUDE_SUBAGENT_LIMITS.max;

const ID_PATTERN = /^[\w.-]{1,80}$/;
const DOT_SEGMENT = /^\.+$/;
const META_NAME = /^agent-([\w.-]{1,80})\.meta\.json$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

/** A metadata file is tiny; anything bigger is corrupt or not a metadata file. */
const MAX_META_BYTES = 256 * 1024;
/** Only this much of either end of a transcript is inspected (timestamps only). */
const MAX_EDGE_BYTES = 64 * 1024;

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A single path segment that is safe to join: no separators, `.` or `..`. */
export function isSafeClaudeId(value) {
  return typeof value === 'string'
    && ID_PATTERN.test(value)
    && !DOT_SEGMENT.test(value);
}

/** Project slugs are not session ids: a real slug may be long, so only require
 * one safe path segment. */
function isSafeSegment(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 255
    && !value.includes('\0')
    && value !== '.'
    && value !== '..'
    && !value.includes('/')
    && !value.includes('\\');
}

/** `undefined`/non-numeric → 20, otherwise 0…50 (fractions truncated). */
export function clampClaudeSubagentLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(0, Math.trunc(value)));
}

/** Strip control characters, collapse whitespace and cap a short display field. */
function text(value, max) {
  if (typeof value !== 'string') return '';
  return Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' '))
    .slice(0, max).join('').replace(/\s+/g, ' ').trim();
}

function timestamp(value) {
  const time = typeof value === 'string' && RFC3339.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(time) ? time : null;
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The display row for one agent, or null when the ids are unsafe. Pure: the
 * caller supplies the metadata and the two transcript timestamps.
 */
export function claudeSubagentRow({ agentId, meta, parentSessionId, startedAt = null, updatedAt = null } = {}) {
  if (!isSafeClaudeId(agentId) || !isSafeClaudeId(parentSessionId) || !isRecord(meta)) return null;
  const description = text(meta.description, 160);
  const agentType = text(meta.agentType, 120);
  return {
    id: `claude:${agentId}`,
    name: description || agentType || `Claude subagent ${agentId}`,
    kind: 'claude-sidechain',
    background: meta.requestShape === 'background',
    model: text(meta.model, 160) || text(meta.pickedEffortModel, 160) || null,
    finished: meta.finished === true,
    startedAt: Number.isSafeInteger(startedAt) ? startedAt : null,
    updatedAt: Number.isSafeInteger(updatedAt) ? updatedAt : null,
    source: {
      toolUseId: text(meta.toolUseId, 200) || null,
      requestShape: text(meta.requestShape, 60) || null,
      parentSessionId,
    },
  };
}

/** Parse a transcript record for its `timestamp` only; nothing else is kept. */
function lineTimestamp(line) {
  const value = line.trim();
  if (!value) return null;
  try {
    const record = JSON.parse(value);
    return isRecord(record) ? timestamp(record.timestamp) : null;
  } catch {
    // A cut-off or corrupt line: the bounded timestamp token is still enough.
  }
  const matches = value.match(/"timestamp"\s*:\s*"([^"\\]{1,64})"/g);
  if (!matches || matches.length === 0) return null;
  const match = /"timestamp"\s*:\s*"([^"\\]{1,64})"/.exec(matches[matches.length - 1]);
  return timestamp(match?.[1]);
}

function firstLineTimestamp(value) {
  const end = value.indexOf('\n');
  return lineTimestamp(end === -1 ? value : value.slice(0, end));
}

function lastLineTimestamp(value) {
  const lines = value.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim()) return lineTimestamp(lines[index]);
  }
  return null;
}

async function readJson(file) {
  const handle = await open(file, READ_FLAGS).catch(() => null);
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_META_BYTES) return null;
    const value = JSON.parse(await handle.readFile('utf8'));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * First and last transcript timestamps. Only a bounded head and tail are read;
 * the records are discarded after their `timestamp` is extracted, so message
 * text never enters the returned rows.
 */
async function readTimestamps(file) {
  const empty = { startedAt: null, updatedAt: null };
  const handle = await open(file, READ_FLAGS).catch(() => null);
  if (!handle) return empty;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return empty;
    const headSize = Math.min(info.size, MAX_EDGE_BYTES);
    const head = Buffer.alloc(headSize);
    const headRead = await handle.read(head, 0, headSize, 0);
    const headText = head.toString('utf8', 0, headRead.bytesRead);
    const startedAt = firstLineTimestamp(headText);
    let updatedAt = lastLineTimestamp(headText);
    if (info.size > headRead.bytesRead) {
      const tailSize = Math.min(info.size, MAX_EDGE_BYTES);
      const tail = Buffer.alloc(tailSize);
      const tailRead = await handle.read(tail, 0, tailSize, info.size - tailSize);
      updatedAt = lastLineTimestamp(tail.toString('utf8', 0, tailRead.bytesRead));
    }
    return { startedAt, updatedAt: updatedAt ?? startedAt };
  } catch {
    return empty;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function canonicalProjects(claudeHome) {
  if (typeof claudeHome !== 'string' || claudeHome.length === 0 || claudeHome.includes('\0')
    || !path.isAbsolute(claudeHome)) return null;
  const home = await realpath(claudeHome).catch(() => null);
  if (!home) return null;
  const projects = await realpath(path.join(home, 'projects')).catch(() => null);
  return projects && isWithin(home, projects) ? projects : null;
}

/** Resolve one `<slug>/<parentSessionId>` directory, or null if it is not a
 * directory directly named after the session inside the canonical root. */
async function canonicalSession(projects, candidate, parentSessionId) {
  const session = await realpath(candidate).catch(() => null);
  if (!session || path.basename(session) !== parentSessionId || !isWithin(projects, session)) return null;
  return session;
}

async function sessionsOf(projects, projectSlug, parentSessionId) {
  if (projectSlug !== null) {
    return [await canonicalSession(projects, path.join(projects, projectSlug, parentSessionId), parentSessionId)]
      .filter(Boolean);
  }
  const entries = await readdir(projects, { withFileTypes: true }).catch(() => []);
  const sessions = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const session = await canonicalSession(projects, path.join(projects, entry.name, parentSessionId), parentSessionId);
    if (session) sessions.push(session);
  }
  return sessions;
}

async function rowsInSession(session, parentSessionId) {
  const directory = await realpath(path.join(session, 'subagents')).catch(() => null);
  if (!directory || path.dirname(directory) !== session) return [];
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  const rows = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = META_NAME.exec(entry.name);
    if (!match || !isSafeClaudeId(match[1])) continue;
    const agentId = match[1];
    const meta = await readJson(path.join(directory, entry.name));
    if (!meta) continue;
    const log = files.has(`agent-${agentId}.jsonl`) ? path.join(directory, `agent-${agentId}.jsonl`) : null;
    const times = log ? await readTimestamps(log) : { startedAt: null, updatedAt: null };
    const row = claudeSubagentRow({
      agentId, meta, parentSessionId, startedAt: times.startedAt, updatedAt: times.updatedAt,
    });
    if (row) rows.push(row);
  }
  return rows;
}

function compareRows(left, right) {
  const leftTime = left.updatedAt ?? left.startedAt;
  const rightTime = right.updatedAt ?? right.startedAt;
  if (leftTime !== rightTime) {
    if (leftTime === null) return 1;
    if (rightTime === null) return -1;
    return rightTime - leftTime;
  }
  const leftStart = left.startedAt ?? -1;
  const rightStart = right.startedAt ?? -1;
  if (leftStart !== rightStart) return rightStart - leftStart;
  return left.id.localeCompare(right.id);
}

/**
 * Read native Claude Code background subagents for one parent CLI session.
 *
 * @param {object} options
 * @param {string} options.claudeHome       Claude profile directory (…/.claude).
 * @param {string} [options.projectSlug]    Claude project directory; omit to
 *                                          find it from parentSessionId.
 * @param {string} options.parentSessionId  The parent CLI session id.
 * @param {number} [options.limit=20]       Rows to return; capped at 50.
 * @returns {Promise<object[]>} newest first; [] on any invalid input or I/O error.
 */
export async function readClaudeSubagents(options = {}) {
  try {
    const { claudeHome, projectSlug = null, parentSessionId, limit } = options ?? {};
    if (!isSafeClaudeId(parentSessionId)) return [];
    const slug = typeof projectSlug === 'string' && projectSlug.length > 0 ? projectSlug : null;
    if (slug !== null && !isSafeSegment(slug)) return [];
    const projects = await canonicalProjects(claudeHome);
    if (!projects) return [];
    const sessions = await sessionsOf(projects, slug, parentSessionId);
    const rows = [];
    const seen = new Set();
    for (const session of sessions) {
      if (seen.has(session)) continue;
      seen.add(session);
      rows.push(...await rowsInSession(session, parentSessionId));
    }
    return rows.sort(compareRows).slice(0, clampClaudeSubagentLimit(limit));
  } catch {
    return [];
  }
}
