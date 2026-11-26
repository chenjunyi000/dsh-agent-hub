import { createHash } from 'node:crypto';

export const TOKEN_SAVER_PACKS = Object.freeze(['caveman', 'lean-code', 'quiet-tools', 'rtk']);
export const TOKEN_SAVER_LEVELS = Object.freeze(['lite', 'full', 'ultra']);

const SECTION = 'tokenSaver';
export const TOKEN_SAVER_NOTICE_KIND = 'token-saver';

const HEADER = 'Response style (PandaCode token saver';
const REMIND_EVERY = 8;
const HISTORY_LIMIT = 16;
const SESSION_LIMIT = 2048;
const BASE = { packs: [], level: 'full' };
const STYLES = {
  lite: 'Answer first in brief, grammatical sentences. Skip greetings, preambles, recaps and offers of further help. Preserve technical details, paths, numbers and error text.',
  full: 'Use terse Caveman replies. Lead with the result and keep the technical substance. Drop articles, fillers, pleasantries and hedging. Use precise terms, short phrases and unchanged code blocks.',
  ultra: 'Use a telegraphic style. Give the answer, reason and next step in that order. Keep one point per line, prefer diffs or commands to prose, and skip narration between routine tool calls. Never drop negation or qualifiers such as only. Preserve code, paths, numbers and errors verbatim.',
};
const GUIDANCE = {
  rtk: 'RTK is installed. For compatible shell commands, use RTK to reduce output: rtk git status, rtk git diff, rtk git log, rtk ls, or rtk npm test. If RTK rejects a command, run the original command. Keep the workspace and approval rules for the underlying operation.',
  'lean-code': 'Write the least code that fully solves the task. Reuse existing helpers, standard libraries and platform features first. Avoid speculative abstractions and unrequested options. Show changed lines with enough context to understand the diff.',
  'quiet-tools': 'Limit tool output to what the task needs. Search with targeted patterns, read the relevant line ranges, use quiet options when available and cap long output. Reuse reads while the file is unchanged and start verification with the tests closest to the change.',
};
const EXCEPTIONS = 'Use full sentences for warnings, irreversible actions, ordered steps, user questions and material written to files, commits, pull requests or documentation.';

const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const validId = id => typeof id === 'string' && id.trim() && id.length <= 256 && !id.includes('\0');

function preferences(value) {
  return {
    packs: TOKEN_SAVER_PACKS.filter(id => Array.isArray(value?.packs) && value.packs.includes(id)),
    level: TOKEN_SAVER_LEVELS.includes(value?.level) ? value.level : BASE.level,
  };
}

function applyPatch(previous, patch) {
  if (!record(patch) || Object.keys(patch).some(key => key !== 'packs' && key !== 'level')) {
    throw invalid('Choose Token Saver packs or a reply level.');
  }
  if (Object.hasOwn(patch, 'packs') && (!Array.isArray(patch.packs) || patch.packs.length > TOKEN_SAVER_PACKS.length
    || patch.packs.some(id => !TOKEN_SAVER_PACKS.includes(id)))) {
    throw invalid('Choose supported Token Saver packs.');
  }
  if (Object.hasOwn(patch, 'level') && !TOKEN_SAVER_LEVELS.includes(patch.level)) {
    throw invalid('Choose a supported Token Saver reply level.');
  }
  return preferences({ ...previous, ...patch });
}

function render(delivery) {
  if (!delivery) return '';
  const { packs, level } = preferences(delivery);
  if (!packs.length) return HEADER + '): off. Answer in your normal style again.';
  const lines = packs.map(id => id === 'caveman' ? STYLES[level] : GUIDANCE[id]);
  if (packs.includes('caveman')) lines.push(EXCEPTIONS);
  return HEADER + ', applies to this whole thread until changed):\n' + lines.join('\n\n');
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Keep generated guidance separate from the human message in the host transcript.
export function tokenSaverNotice(messageId, text) {
  return {
    id: 'agent-hub-token-saver-' + hash(messageId).slice(0, 32),
    role: 'user',
    source: { kind: TOKEN_SAVER_NOTICE_KIND, form: 'notice', summary: 'Token Saver', messageId },
    content: [{ type: 'text', text }],
  };
}

export function createTokenSaver({ store, now = Date.now }) {
  function load() {
    const saved = store.getSection(SECTION);
    return {
      defaults: record(saved?.defaults) ? preferences(saved.defaults) : null,
      sessions: new Map(record(saved?.sessions) ? Object.entries(saved.sessions).slice(-SESSION_LIMIT) : []),
    };
  }

  function save({ defaults, sessions }) {
    store.setSection(SECTION, { defaults, sessions: Object.fromEntries([...sessions].slice(-SESSION_LIMIT)) });
  }

  function setSession(state, id, value) {
    state.sessions.delete(id);
    state.sessions.set(id, value);
    save(state);
  }

  function get(id) {
    if (!validId(id)) throw invalid('Choose a session.');
    const state = load();
    return preferences(state.sessions.get(id) ?? state.defaults);
  }

  function update(id, patch) {
    if (!validId(id)) throw invalid('Choose a session.');
    const state = load();
    const previous = state.sessions.get(id);
    const next = applyPatch(preferences(previous ?? state.defaults), patch);
    setSession(state, id, { ...previous, ...next });
    return next;
  }

  function defaults() {
    return load().defaults;
  }

  function setDefaults(value) {
    const state = load();
    state.defaults = value === null ? null : applyPatch(BASE, value);
    save(state);
    return state.defaults;
  }

  function context(id, { turn, routeKey = '', messageId, rtkAvailable = false } = {}) {
    if (!validId(id)) return '';
    const occurrence = validId(messageId) ? ['message', messageId] : Number.isSafeInteger(turn) && turn >= 0 ? ['turn', turn] : null;
    if (!occurrence) return '';
    const state = load();
    const previous = state.sessions.get(id);
    const saved = preferences(previous ?? state.defaults);
    const route = typeof routeKey === 'string' && routeKey ? hash(routeKey) : '';
    const admission = hash(JSON.stringify([route, occurrence]));
    const history = Array.isArray(previous?.history) ? previous.history.slice(-HISTORY_LIMIT) : [];
    const seen = history.find(item => item?.admission === admission);
    if (seen) return render(seen.delivery);

    const effective = { ...saved, packs: saved.packs.filter(id => id !== 'rtk' || rtkAvailable) };
    const key = effective.packs.length ? effective.packs.join(',') + ':' + saved.level : '';
    const changed = key !== (previous?.sentKey ?? '');
    // Freeze the defaults at first admission. A muted session with no pending
    // off transition does not need a disk write for every subsequent message.
    if (!key && !changed) {
      if (!previous) setSession(state, id, saved);
      return '';
    }
    const switched = route !== (previous?.route ?? '');
    const turns = Number.isSafeInteger(previous?.turns) && previous.turns >= 0 ? previous.turns + 1 : 1;
    const delivery = changed || (key && (switched || turns >= REMIND_EVERY)) ? effective : null;
    const next = {
      ...saved, sentKey: key, route, turns: delivery ? 0 : Math.min(turns, REMIND_EVERY),
      ...(changed ? { changedAt: now() } : Number.isFinite(previous?.changedAt) ? { changedAt: previous.changedAt } : {}),
      history: [...history, { admission, delivery }].slice(-HISTORY_LIMIT),
    };
    setSession(state, id, next);
    return render(delivery);
  }

  function measurementSince(id, { rtkAvailable = false } = {}) {
    if (!validId(id)) throw invalid('Choose a session.');
    const row = load().sessions.get(id);
    const saved = preferences(row);
    const effective = saved.packs.filter(pack => pack !== 'rtk' || rtkAvailable);
    const key = effective.join(',') + ':' + saved.level;
    return effective.length && row?.sentKey === key && Number.isSafeInteger(row.changedAt) ? row.changedAt : null;
  }

  return { get, update, defaults, setDefaults, context, measurementSince };
}
