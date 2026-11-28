/**
 * The harnesses whose turn runs through a request/response protocol driver
 * (`src/harness-drivers.js`), not through a headless stdout form that
 * `src/adapters.js` builds an argv for.
 *
 * `src/adapters.js` reads this list to say that such a harness can run as a
 * worker, an architect or a task, and what it may be asked: the driver carries
 * the turn, so what applies is the CLI's own capability matrix (`catalog.js`)
 * beside whatever headless form is verified. The list is written out here,
 * not imported from the driver table, because the drivers import the adapter
 * table; `test/protocol-harnesses.test.mjs` holds the two equal.
 */
export const PROTOCOL_HARNESSES = Object.freeze([
  'glm', 'mimo', 'pi', 'omp', 'codex', 'muse',
  'opencode', 'antigravity', 'grok', 'deepseek', 'commandcode', 'cline', 'kilo', 'github-copilot', 'devin', 'hermes', 'kimi',
  'minimax', 'zcode',
]);

export function isProtocolHarness(id) {
  return typeof id === 'string' && PROTOCOL_HARNESSES.includes(id);
}

export default PROTOCOL_HARNESSES;
