/**
 * Lead guidance: the team's own text, or the app-wide one from Settings.
 *
 * Parity with PandaCode's `src-tauri/src/architect.rs` and
 * `src-tauri/src/architect/profiles.rs`:
 *
 *  - `rules` (architect.rs:724-738): "A team's own guidance wins; otherwise
 *    the app-wide one from Settings applies." Blank counts as none, and the
 *    team's text replaces the app-wide one, it is not added to it.
 *  - `set_lead_guidance` (profiles.rs:337-353) and `TeamConfig::validate`
 *    (architect.rs:426-430): guidance is plain text. It is trimmed, blank
 *    means none, and a NUL byte is the only thing refused. There is no
 *    length bound (`architect/tests.rs:2437-2470`: 20 000 characters pass).
 */

function fail(message) {
  const error = new Error(message);
  error.code = 'AGENT_HUB_INVALID';
  return error;
}

function plain(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * normalizeLeadGuidance(value) -> string
 *
 * The stored form of a guidance: trimmed, '' when none. Throws
 * AGENT_HUB_INVALID for anything but a string, or for a NUL byte.
 */
export function normalizeLeadGuidance(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw fail('lead guidance must be a string');
  const trimmed = value.trim();
  if (trimmed.includes('\0')) throw fail('Lead guidance must be plain text.');
  return trimmed;
}

/**
 * resolveLeadGuidance(state, profile) -> string
 *
 * The guidance a lead is given: the team's own (`profile.leadGuidance`) when
 * it says anything, else the app-wide one (`state.defaults.leadGuidance`).
 * '' when neither does. Never throws, whatever a state file holds: a corrupt
 * library must not stop the rules from going out (architect.rs:725).
 */
export function resolveLeadGuidance(state, profile) {
  return plain(profile?.leadGuidance) || plain(state?.defaults?.leadGuidance);
}
