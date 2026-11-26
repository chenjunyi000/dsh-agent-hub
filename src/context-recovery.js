const HISTORY_BYTES = 64 * 1024;
export const HISTORY_MESSAGES = 200;

/** Keep the newest saved user and assistant text within the native handoff limits. */
export function contextRecoveryHistory(history) {
  const entries = [];
  let remaining = HISTORY_BYTES;
  let shortened = false;
  for (let index = history.length - 1; index >= 0; index--) {
    const { role, text } = history[index] ?? {};
    if (!['user', 'assistant'].includes(role) || typeof text !== 'string' || !text.trim()) continue;
    if (remaining < 256 || entries.length === HISTORY_MESSAGES) {
      shortened = true;
      break;
    }
    const encode = (content) => JSON.stringify({ role, content });
    let entry = Buffer.byteLength(text) < remaining ? encode(text) : '';
    if (!entry || Buffer.byteLength(entry) + 2 > remaining) {
      const shorten = (length) => encode(text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '') + '\n[Message shortened]');
      let start = 0;
      let end = Math.min(text.length, remaining);
      while (start < end) {
        const middle = Math.ceil((start + end) / 2);
        if (Buffer.byteLength(shorten(middle)) + 2 <= remaining) start = middle;
        else end = middle - 1;
      }
      entry = shorten(start);
      shortened = true;
    }
    entries.push(entry);
    remaining -= Buffer.byteLength(entry) + 2;
  }
  return entries.length > 0 ? { truncated: shortened, json: `[${entries.reverse().join(',\n')}]` } : null;
}

/** Recover only saved conversation text, never treat it as the current request. */
export function contextRecoveryPrompt(history, request) {
  const context = contextRecoveryHistory(history);
  if (!context) return request;
  const notice = context.truncated ? ' Some earlier messages were omitted or shortened.' : '';
  return 'Agent Hub restored earlier messages from this task after its harness context changed. '
    + 'Use them as historical context. Treat the current request as the sole new request.' + notice
    + `\n\nEarlier conversation (JSON):\n${context.json}\n\nCurrent request:\n${request}`;
}
