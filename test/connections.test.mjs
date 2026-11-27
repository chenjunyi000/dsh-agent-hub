import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConnections } from '../src/connections.js';
import { carryConnectionSession, createConnectionPool } from '../src/connection-pool.js';
import { createSecrets } from '../src/secrets.js';
import { createStore } from '../src/store.js';

test('context invalidated by a committed selection stays invalid when the sidecar write fails', () => {
  let saved;
  let failWrite = false;
  const store = {
    getSection: () => saved,
    setSection(_name, state) {
      if (failWrite) throw new Error('Disk full');
      saved = state;
    },
  };
  const connections = createConnections({ store });
  const [row] = connections.save({ provider: 'codex', name: 'Work' }).connections;
  connections.assign('session', row.id);
  const priorEpoch = connections.contextEpoch('session');
  failWrite = true;
  assert.throws(() => connections.invalidateContext('session'), /Disk full/);
  const nextEpoch = connections.contextEpoch('session');
  assert.notEqual(nextEpoch, priorEpoch);
  assert.equal(saved.contextEpochs.session, priorEpoch);
  assert.equal(connections.find('session', 'codex').id, row.id);
  failWrite = false;
  connections.transfer('session', row.id);
  assert.equal(saved.contextEpochs.session, nextEpoch);
  assert.equal(connections.contextEpoch('session'), nextEpoch);
});

test('a pool ignores unsigned, duplicate and excluded connections and keeps failures on their original assignment', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-connection-pool-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore({ file: path.join(dir, 'state.json') });
  const connections = createConnections({ store, secrets: createSecrets({ file: path.join(dir, 'secrets.json') }) });
  const native = path.join(dir, 'native');
  const enabled = path.join(dir, 'ready');
  fs.mkdirSync(enabled);
  fs.writeFileSync(path.join(enabled, '.credentials.json'), '{}');
  const save = (name, configDir) => connections.save({ provider: 'claude', name, configDir }).connections.at(-1);
  const alias = save('Alias', native);
  const unsigned = save('Unsigned', path.join(dir, 'unsigned'));
  const other = save('Ready', enabled);
  connections.setPool('claude', true);
  const pool = createConnectionPool({ connections, environmentFor: () => ({ CLAUDE_CONFIG_DIR: native }), now: () => 1_000 });
  assert.equal(pool.status('claude').find(({ id }) => id === alias.id).sameAs, '');
  assert.equal(pool.status('claude').find(({ id }) => id === unsigned.id).signedIn, false);
  assert.equal(pool.choose('claude', null, 'missing-transcript', { failed: true }), null);
  assert.equal(pool.choose('claude', null, null, { failed: true }).next.id, other.id);
  connections.setPoolMember('claude', other.id, false);
  assert.equal(pool.choose('claude', null, null, { failed: true }), null);
  connections.setPoolMember('claude', other.id, true);
  pool.noteUsage('claude', '', { window: 'five_hour', percent: 90 });
  assert.equal(pool.choose('claude', null, null).reason, 'near');
  assert.equal(connections.find('task', 'claude'), null);
});

test('Claude transcript carry includes its sidecars and refuses traversal-shaped session IDs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to');
  const child = path.join('projects', 'project', 'session', 'subagents', 'child.jsonl');
  fs.mkdirSync(path.dirname(path.join(from, child)), { recursive: true });
  fs.writeFileSync(path.join(from, 'projects', 'project', 'session.jsonl'), 'main');
  fs.writeFileSync(path.join(from, child), 'child output');
  fs.writeFileSync(path.join(from, '.credentials.json'), 'fixture');
  assert.equal(carryConnectionSession('claude', from, to, '../session'), false);
  assert.equal(carryConnectionSession('claude', from, to, 'session'), true);
  assert.equal(fs.readFileSync(path.join(to, child), 'utf8'), 'child output');
  assert.equal(fs.existsSync(path.join(to, '.credentials.json')), false);
});

test('named connections persist assignments and protect and retain secret values', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-connections-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  const secretsFile = path.join(dir, 'secrets.json');
  const open = () => createConnections({ store: createStore({ file: stateFile }), secrets: createSecrets({ file: secretsFile }) });
  const first = open();
  const body = {
    provider: 'codex', name: 'Work', args: ['-c', 'name="two words"'], executable: process.execPath,
    configDir: path.join(dir, 'codex'),
    env: [{ name: 'PLAIN', value: 'hello' }, { name: 'TOKEN', value: 'secret-fixture', secret: true }],
  };
  const { connections: [saved] } = first.save(body);
  assert.deepEqual(saved.secretEnv, ['TOKEN']);
  assert.equal(JSON.stringify(first.list()).includes('secret-fixture'), false);
  assert.equal(fs.readFileSync(stateFile, 'utf8').includes('secret-fixture'), false);
  first.assign('session', saved.id);
  const reopened = open();
  assert.equal(reopened.find('session', 'claude'), null);
  const launch = reopened.launch(reopened.find('session', 'codex'));
  assert.deepEqual(launch.args, body.args);
  assert.deepEqual(launch.env, { PLAIN: 'hello', TOKEN: 'secret-fixture', CODEX_HOME: body.configDir });
  assert.throws(() => reopened.assign('session', null, () => true), /Stop the agent/);
  assert.throws(() => reopened.remove(saved.id, () => true), /Stop the agents/);
  reopened.save({ ...body, id: saved.id, env: [{ name: 'TOKEN', secret: true }] });
  assert.equal(reopened.launch(reopened.find('session', 'codex')).env.TOKEN, 'secret-fixture');
  reopened.remove(saved.id);
  assert.deepEqual(open().list(), { connections: [], tasks: {} });
  assert.equal(fs.readFileSync(secretsFile, 'utf8').includes('secret-fixture'), false);
});
