import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { capable } from '../src/adapters.js';
import { CATALOG, capabilitiesOf } from '../src/catalog.js';
import { startAcpTurn } from '../src/acp-driver.js';

/*
 * Full access (`fullAccess`) is advertised only where the integration maps a
 * task mode onto a concrete, verified native mechanism: a launch flag, an
 * environment variable or a required session mode or config option that the
 * driver sets — and, where the mode is the approval policy, fails the run
 * when the harness does not advertise it. Detection-only rows (Harbor) and
 * harnesses with no concrete mechanism (Antigravity's generic Default mode)
 * stay `null`.
 */

/** Every id whose Full access is carried by a verified native mechanism. */
const NATIVE_FULL = Object.freeze([
  'claude', 'codex', 'glm', 'mimo', 'pi', 'omp', 'opencode', 'kilo', 'grok', 'deepseek',
  'kimi', 'minimax', 'commandcode', 'cline', 'github-copilot', 'devin', 'hermes', 'muse', 'zcode',
]);

test('rows with a concrete full-access mechanism advertise it', () => {
  for (const id of NATIVE_FULL) {
    assert.equal(capabilitiesOf(id).fullAccess, true, `${id} should advertise fullAccess`);
  }
});

test('rows without one stay undecided, refused or detection-only', () => {
  assert.equal(capabilitiesOf('antigravity').fullAccess, null);
  assert.equal(capabilitiesOf('harbor').fullAccess, null);
});

test('unknown full-access rows stay closed in capability preflight', () => {
  const undecided = CATALOG.filter((entry) => entry.capabilities.fullAccess === null);
  assert.deepEqual(undecided.map((entry) => entry.id).sort(), ['antigravity', 'harbor']);
  for (const entry of undecided) {
    assert.equal(capable(entry, 'fullAccess'), false, `${entry.id} must not turn null into true`);
  }

  const antigravity = CATALOG.find((entry) => entry.id === 'antigravity');
  assert.equal(capable({ ...antigravity, version: '1.5.17' }, 'fullAccess'), false,
    'a detected version does not prove a native full-access mode');
  assert.equal(capabilitiesOf('antigravity', { version: '1.5.17' }).fullAccess, null);

  const harbor = CATALOG.find((entry) => entry.id === 'harbor');
  assert.equal(harbor.adapter, null, 'Harbor remains detection-only');
  assert.equal(capable(harbor, 'fullAccess'), false);
  assert.equal(capable('claude', 'fullAccess'), true, 'a verified permission flag remains eligible');
});

test('MiniMax Plan is refused before prompt when ACP does not advertise native Plan', async () => {
  const session = {
    sessionId: 'minimax-plan-missing',
    modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
    configOptions: [{
      id: 'permissionMode', category: '_permission', type: 'select', currentValue: 'default',
      options: [{ value: 'default' }, { value: 'auto' }, { value: 'bypassPermissions' }],
    }],
  };
  const agent = { written: [] };
  agent.spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      writable: true,
      write(line) {
        const frame = JSON.parse(line);
        agent.written.push(frame);
        queueMicrotask(() => {
          let result = {};
          if (frame.method === 'initialize') {
            result = { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } };
          } else if (frame.method === 'session/new') {
            result = session;
          }
          child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result })}\n`);
        });
        return true;
      },
      end() {
        this.writable = false;
        setImmediate(() => child.emit('close', 0));
      },
    };
    return child;
  };

  const driver = startAcpTurn({
    harness: 'minimax',
    id: 'minimax-plan-check',
    prompt: 'This simulated prompt must not be sent.',
    cwd: 'D:/w',
    launch: { command: 'mcode', args: ['acp'] },
    sandbox: 'read-only',
    spawnImpl: agent.spawnImpl,
    platform: 'linux',
  });
  let end;
  for (;;) {
    const next = await driver.events.next();
    if (next.done) {
      end = next.value;
      break;
    }
  }
  assert.match(end.result.error, /does not advertise the Plan mode/);
  assert.equal(agent.written.some((frame) => frame.method === 'session/prompt'), false);
});

test('existing true rows are preserved and every row answers all features', () => {
  for (const id of ['claude', 'codex', 'glm', 'mimo', 'pi', 'omp', 'opencode', 'kilo', 'grok', 'deepseek', 'muse', 'zcode']) {
    assert.equal(capabilitiesOf(id).fullAccess, true);
  }
  assert.deepEqual(capabilitiesOf('claude').effortLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(capabilitiesOf('zcode').images, false);
  assert.equal(capabilitiesOf('harbor').headless, null);
});
