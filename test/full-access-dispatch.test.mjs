/**
 * Full-access dispatch gates.
 *
 * `full` was once the exclusive right of the argv permission-flag adapters
 * (`permissionSupported` = claude/codex only — it stays that way). These tests
 * pin the widened gates: a `full` assignment is admitted wherever the real
 * backend enforces Full access — per catalog.js `fullAccess: true`, which the
 * drivers carry (ACP mode policies and wildcard allows, bypass argv, launch
 * environment switches, the Pi bridge policy, the dedicated Muse/ZCode
 * drivers, and the Claude-family aliases) — and refused where no native
 * mapping exists. No automatic promotion, no CLI-argv fallback, read-only/
 * plan and the full-approval queue untouched.
 *
 * Gate by gate:
 *   approvals.js   shared `fullAccessSupported` (catalog capability matrix)
 *   workers.js     persistent `start` + subagent dispatch (`supportsSubagentApproval`)
 *   tasks.js       task `run`
 *   subagents.js   roster omitted-mode default (unchanged) vs explicit `full`
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalModeSupported, createApprovals, permissionArgs, permissionSupported, fullAccessSupported } from '../src/approvals.js';
import { createWorkers } from '../src/workers.js';
import { createTasks } from '../src/tasks.js';
import { createSubagents } from '../src/subagents.js';
import { getAgent } from '../src/catalog.js';
import { PI_RPC_HARNESSES } from '../src/harness-drivers.js';
import { withDrivers } from '../src/runner-drivers.js';
import { registerTools } from '../src/tools.js';

/** Catalog rows whose launch enforces Full access (besides claude/codex argv). */
const FULL_ROWS = [
  'minimax', 'cline', 'hermes', 'kimi', 'commandcode', 'devin', 'github-copilot',
  'opencode', 'kilo', 'grok', 'deepseek', 'pi', 'omp', 'muse', 'zcode', 'glm', 'mimo',
];
/** Catalog rows with no native Full-access mapping (`fullAccess: null`). */
const DENIED = ['antigravity', 'harbor'];

function memoryStore({ state = { defaults: {} }, workers = [] } = {}) {
  const sections = new Map();
  const rows = new Map(workers.map((row) => [row.id, { ...row }]));
  return {
    file: null,
    get: () => state,
    getSection: (name) => sections.get(name),
    setSection: (name, value) => sections.set(name, value),
    listWorkers: () => [...rows.values()],
    getWorker: (id) => rows.get(id) ?? null,
    upsertWorker: (record) => { rows.set(record.id, { ...record }); return rows.get(record.id); },
    updateWorker: (id, patch) => {
      rows.set(id, { ...(rows.get(id) ?? {}), ...patch });
      return rows.get(id);
    },
  };
}

function runnerStub() {
  const calls = [];
  return {
    calls,
    async run(input) {
      calls.push(input);
      return { ok: true, output: 'done', sessionId: `sess-${calls.length}`, usage: {} };
    },
  };
}

function makeWorkers({ runner = runnerStub(), state } = {}) {
  const store = memoryStore({ state });
  const workers = createWorkers({
    store,
    detector: { get: () => null },
    runner,
    now: () => 1_000,
  });
  return { store, workers };
}

const CWD = process.cwd();

/* -------------------------------------------------------- 1. approvals.js */

test('permissionSupported still answers the argv permission-flag adapters only', () => {
  assert.equal(permissionSupported('claude'), true);
  assert.equal(permissionSupported('codex'), true);
  for (const adapter of [...FULL_ROWS, 'antigravity', 'unknown']) {
    assert.equal(permissionSupported(adapter), false, adapter);
  }
});

test('the claude/codex full argv table is unchanged', () => {
  assert.deepEqual(permissionArgs('claude', 'full'),
    ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions']);
  assert.deepEqual(permissionArgs('codex', 'full'),
    ['--dangerously-bypass-approvals-and-sandbox']);
  // Non-argv adapters still get no flags from the table.
  assert.deepEqual(permissionArgs('minimax', 'full'), []);
});

test('fullAccessSupported follows the catalog matrix for every verified row', () => {
  for (const adapter of ['claude', 'codex', ...FULL_ROWS]) {
    assert.equal(fullAccessSupported(adapter), true, adapter);
  }
  for (const adapter of DENIED) {
    assert.equal(fullAccessSupported(adapter), false, adapter);
  }
  // Alias normalization: the harness id and its underlying row agree.
  assert.equal(fullAccessSupported('dsh'), true); // → deepseek
  // Unknown values stay closed: eligibility is never guessed.
  assert.equal(fullAccessSupported('nope'), false);
  assert.equal(fullAccessSupported(undefined), false);
});

test('approval mode preflight stays narrow and applies the trusted Pi Full gate', () => {
  assert.equal(approvalModeSupported('claude', 'review'), true);
  assert.equal(approvalModeSupported('minimax', 'plan'), true);
  assert.equal(approvalModeSupported('opencode', 'plan'), false);
  assert.equal(approvalModeSupported('minimax', 'auto'), false);
  assert.equal(approvalModeSupported('pi', 'full'), false);
  assert.equal(approvalModeSupported('pi', 'full', { trustedRunner: true }), true);
  assert.equal(approvalModeSupported('pi', 'plan', { trustedRunner: true }), false,
    'the ordinary worker path keeps Pi Plan roster-only');
  assert.equal(approvalModeSupported('nope', 'future-mode'), false);
});

/* --------------------------------------------------------- 2. workers.js */

for (const agent of ['minimax', 'opencode', 'kilo', 'grok', 'deepseek', 'glm', 'mimo']) {
  test(`a persistent worker starts with full on ${agent}`, async () => {
    const runner = runnerStub();
    const { workers } = makeWorkers({ runner });
    const worker = await workers.start({ agent, prompt: 'do it', approval: 'full', cwd: CWD });
    assert.equal(worker.approval, 'full');
    assert.equal(worker.status, 'idle');
    assert.equal(runner.calls.length, 1);
    assert.equal(runner.calls[0].approval, 'full');
  });
}

test('full still refuses without a native mapping, and other modes are unchanged', async () => {
  for (const [agent, approval] of [
    ['antigravity', 'full'], // catalog row states no native full-access mechanism
    ['minimax', 'auto'], ['minimax', 'review'], ['glm', 'auto'],
  ]) {
    const { workers } = makeWorkers();
    await assert.rejects(
      () => workers.start({ agent, prompt: 'do it', approval, cwd: CWD }),
      (error) => /does not support approval mode/.test(error?.message),
      `${agent} ${approval} must still refuse`,
    );
  }
});

test('the MiniMax plan exception and read-only plan coercion are preserved', async () => {
  const { workers } = makeWorkers();
  const planned = await workers.start({ agent: 'minimax', prompt: 'plan it', approval: 'plan', cwd: CWD });
  assert.equal(planned.approval, 'plan');
  // readOnly wins over an explicit full request: no silent widening.
  const readonly = await workers.start({
    agent: 'minimax', prompt: 'read it', approval: 'full', readOnly: true, cwd: CWD,
  });
  assert.equal(readonly.approval, 'plan');
  assert.equal(readonly.readOnly, true);
});

test('MiniMax Plan flows through task board and subagent preflights to the ACP driver', async () => {
  const launched = [];
  const runner = withDrivers(runnerStub(), { drivers: {
    minimax(options) {
      launched.push({ harness: options.harness, approval: options.approval, sandbox: options.sandbox });
      const sessionId = `minimax-plan-${launched.length}`;
      return {
        events: (async function* () {
          yield { type: 'text', text: 'Plan complete.' };
          return { result: { ok: true, sessionId } };
        })(),
        cancel() {},
      };
    },
  } });
  const { store, workers } = makeWorkers({ runner });
  const board = createTasks({ store, workers });
  const task = board.create({ title: 'MiniMax Plan', description: 'Plan the work', agent: 'minimax', approval: 'plan', cwd: CWD });
  const started = await board.start(task.id);
  assert.equal(started.error, null);
  assert.equal(started.stage, 'review');
  assert.deepEqual(launched[0], { harness: 'minimax', approval: 'plan', sandbox: 'read-only' });

  const roster = createSubagents({
    store,
    supportsApproval: (agent, mode) => workers.supportsSubagentApproval(agent, mode),
    runTurn: (worker, args) => workers.start({
      agent: worker.provider,
      model: worker.model,
      prompt: args.task,
      approval: worker.approval,
      readOnly: worker.readOnly === true,
      taskId: worker.id,
      requireSubagentApproval: true,
      cwd: CWD,
    }),
  });
  const child = roster.spawn('architect', {
    name: 'MiniMax plan child', agent: 'minimax', model: 'minimax-model',
    approval: 'plan', readOnly: true, task: 'Plan this subtask',
  });
  const input = roster.turnInput(child.id);
  await roster.runTurn(input.worker, input.args);
  assert.deepEqual(launched[1], { harness: 'minimax', approval: 'plan', sandbox: 'read-only' });
});

test('subagent dispatch admits full on the catalog-backed rows and keeps trusted Pi RPC', () => {
  // Plain runner: argv adapters, ACP/driver rows with catalog fullAccess…
  const { workers } = makeWorkers();
  for (const adapter of ['minimax', 'github-copilot', 'glm', 'opencode']) {
    assert.equal(workers.supportsSubagentApproval(adapter, 'full'), true, adapter);
  }
  assert.equal(workers.supportsSubagentApproval('minimax', 'plan'), true);
  assert.equal(workers.supportsApprovalMode('minimax', 'plan'), true);
  assert.equal(workers.supportsSubagentApproval('glm', 'auto'), false);
  // …while Pi RPC stays closed without the trusted runner capability…
  assert.equal(workers.supportsSubagentApproval('pi', 'full'), false);
  assert.equal(workers.supportsSubagentApproval('pi', 'plan'), false);
  assert.equal(workers.supportsApprovalMode('pi', 'full'), false);
  assert.equal(workers.supportsApprovalMode('pi', 'plan'), false);
  // …and opens only through it, for every mode the driver can carry.
  const rpcRunner = { ...runnerStub(), supportsSubagentApproval: (entry, mode) => mode === 'plan' || mode === 'full' };
  const { workers: rpcWorkers } = makeWorkers({ runner: rpcRunner });
  assert.equal(rpcWorkers.supportsSubagentApproval('pi', 'full'), true);
  assert.equal(rpcWorkers.supportsApprovalMode('pi', 'full'), true);
  assert.equal(rpcWorkers.supportsApprovalMode('pi', 'plan'), false, 'ordinary Pi Plan remains roster-only');
  assert.equal(rpcWorkers.supportsSubagentApproval('omp', 'plan'), true);
  assert.equal(rpcWorkers.supportsSubagentApproval('omp', 'auto'), false);
});

/* ----------------------------------------------------------- 3. tasks.js */

function taskWorkersStub() {
  return {
    read: () => null,
    hasRunningTurn: () => false,
    async start() { return { id: 'w1', status: 'idle', lastOutput: 'done' }; },
    async followup() { return { id: 'w1', status: 'idle', lastOutput: 'done' }; },
    cancel: () => {},
  };
}

async function taskBoard(agent, approval, workers = taskWorkersStub()) {
  const board = createTasks({ store: memoryStore(), workers });
  const task = board.create({ title: 't', description: 'd', agent, approval, cwd: CWD });
  return { board, task };
}

for (const agent of ['minimax', 'opencode', 'glm']) {
  test(`a task runs with full on ${agent}`, async () => {
    const { board, task } = await taskBoard(agent, 'full');
    const result = await board.start(task.id);
    assert.equal(result.error, null);
    assert.equal(result.workerId, 'w1');
  });
}

test('task runs still refuse full without a native mapping and other non-ask modes', async () => {
  for (const [agent, approval] of [['antigravity', 'full'], ['minimax', 'auto'], ['glm', 'auto']]) {
    const { board, task } = await taskBoard(agent, approval);
    await assert.rejects(
      () => board.start(task.id),
      (error) => /does not support approval mode/.test(error?.message),
      `${agent} ${approval} must still refuse`,
    );
  }
});

test('the task board refuses untrusted Pi/OMP Full before recording a run', async () => {
  for (const agent of ['pi', 'omp']) {
    const runner = runnerStub();
    const { store, workers } = makeWorkers({ runner });
    const board = createTasks({ store, workers });
    const task = board.create({ title: `${agent} Full`, description: 'Do it', agent, approval: 'full', cwd: CWD });
    await assert.rejects(() => board.start(task.id), /does not support approval mode "full"/);
    const after = board.get(task.id);
    assert.equal(after.stage, 'pending', agent);
    assert.equal(after.runs.length, 0, agent);
    assert.equal(runner.calls.length, 0, agent);
    assert.equal(store.listWorkers().length, 0, agent);
  }

  const runner = runnerStub();
  const { store, workers } = makeWorkers({ runner });
  const board = createTasks({ store, workers });
  const task = board.create({ title: 'Persisted Full', description: 'Continue', agent: 'pi', approval: 'ask', cwd: CWD });
  store.upsertWorker({
    id: 'persisted-pi-full', name: 'Pi', agent: 'pi', model: 'pi-model', providerId: null,
    cwd: CWD, status: 'idle', sessionId: 'native-pi-session', approval: 'full',
  });
  store.setSection('tasks', store.getSection('tasks').map((row) => row.id === task.id
    ? { ...row, stage: 'in_progress', workerId: 'persisted-pi-full' }
    : row));
  await assert.rejects(() => board.followup(task.id, 'Continue'), /does not support approval mode "full"/);
  assert.equal(board.get(task.id).runs.length, 0, 'a refused linked-worker followup adds no attempt');
  assert.equal(store.getWorker('persisted-pi-full').status, 'idle');
  assert.equal(runner.calls.length, 0);
});

test('task-tool Full preflight rejects untrusted Pi before creating an approval request', async () => {
  const store = memoryStore();
  const runner = runnerStub();
  const detector = { get: () => null };
  const workers = createWorkers({ store, detector, runner, now: () => 1_000 });
  const board = createTasks({ store, workers });
  const approvals = createApprovals({ store, now: () => 1_000 });
  const tools = [];
  registerTools({ tools: { register: (definition) => tools.push(definition) } }, {
    store, detector, runner, workers, tasks: board, approvals,
  });
  const task = board.create({ title: 'Pi Full', description: 'Do it', agent: 'pi', approval: 'full', cwd: CWD });
  const taskTool = tools.find((definition) => definition.name === 'agent_hub_tasks');
  const answer = JSON.parse(await taskTool.execute({ action: 'start', id: task.id }, {}));
  assert.equal(answer.ok, false);
  assert.match(answer.error, /does not support approval mode "full"/);
  assert.equal(approvals.pendingCount(), 0);
  assert.equal(board.get(task.id).stage, 'pending');
  assert.equal(board.get(task.id).runs.length, 0);
  assert.equal(runner.calls.length, 0);
});

test('the subagent tool stores MiniMax Plan and refuses untrusted Pi Full before approval', async () => {
  const store = memoryStore();
  const runner = runnerStub();
  const detector = { get: () => null };
  const workers = createWorkers({ store, detector, runner, now: () => 1_000 });
  const approvals = createApprovals({ store, now: () => 1_000 });
  const roster = createSubagents({ store, supportsApproval: (agent, mode) => workers.supportsSubagentApproval(agent, mode) });
  const tools = [];
  registerTools({ tools: { register: (definition) => tools.push(definition) } }, {
    store, detector, runner, workers, subagents: roster, approvals,
  });
  const call = tools.find((definition) => definition.name === 'agent_hub_subagents');

  const child = JSON.parse(await call.execute({
    action: 'spawn', name: 'MiniMax planner', agent: 'minimax', model: 'minimax-model', approval: 'plan',
  }, {}));
  assert.equal(child.ok, true, child.error);
  assert.equal(child.subagent.approval, 'plan');

  const refused = JSON.parse(await call.execute({
    action: 'spawn', name: 'Pi full', agent: 'pi', model: 'pi-model', approval: 'full',
  }, {}));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not support approval mode "full"/);
  assert.equal(approvals.pendingCount(), 0, 'a refused subagent start creates no approval request');
  assert.equal(runner.calls.length, 0);
});

test('trusted Pi/OMP Full task starts select the RPC bridge and keep the sandbox', async () => {
  for (const agent of ['pi', 'omp']) {
    const starts = [];
    const drivers = {
      [agent](options) {
        starts.push({ harness: options.harness, approval: options.approval, sandbox: options.sandbox });
        const sessionId = `${agent}-session-${starts.length}`;
        return {
          events: (async function* () {
            yield { type: 'text', text: 'Completed.' };
            return { result: { ok: true, sessionId } };
          })(),
          cancel() {},
        };
      },
    };
    const runner = withDrivers(runnerStub(), { drivers, trustedPiRpc: [agent] });
    const wrapperInputs = [];
    const originalRun = runner.run.bind(runner);
    runner.run = async (input) => {
      wrapperInputs.push(input);
      return originalRun(input);
    };
    const { store, workers } = makeWorkers({ runner });
    const board = createTasks({ store, workers });
    const task = board.create({ title: `${agent} Full`, description: 'Do it', agent, approval: 'full', cwd: CWD });
    const result = await board.start(task.id);
    assert.equal(result.error, null, agent);
    assert.equal(result.stage, 'review', agent);
    assert.equal(wrapperInputs[0].requireSubagentApproval, true, agent);
    assert.deepEqual(starts[0], { harness: agent, approval: 'full', sandbox: 'danger-full-access' });
  }
});

/* -------------------------------------------------------- 4. subagents.js */

/**
 * Spawn one sub-worker under `architect` in its own roster: a parent may hold
 * at most 8 sub-workers, and these rows are independent scenarios.
 */
function spawnOmitted(adapter) {
  return createSubagents({ store: memoryStore() })
    .spawn('architect', { name: `w-${adapter}`, agent: adapter });
}

test('omitted mode keeps its pre-widening default: full on argv adapters, ask elsewhere', () => {
  // The permission-flag adapters always granted full by default — including
  // the GLM/MiMo rows, whose harnessOf resolves to the Claude harness…
  for (const adapter of ['claude', 'codex', 'glm', 'mimo']) {
    const row = spawnOmitted(adapter);
    assert.equal(row.approval, 'full', adapter);
  }
  // …while newly exposed Full capability never promotes an unset roster row:
  // an omitted mode spawns as `ask`, exactly as before the widening.
  for (const adapter of ['minimax', 'cline', 'hermes', 'kimi', 'commandcode', 'devin',
    'github-copilot', 'opencode', 'kilo', 'grok', 'deepseek', 'pi', 'omp', 'muse', 'zcode', 'dsh']) {
    const row = spawnOmitted(adapter);
    assert.equal(row.approval, 'ask', adapter);
  }
  // Harbor is denied outright, but has no runnable adapter at all, so spawn
  // refuses it before an approval mode exists (covered in the unit test).
  const antigravity = spawnOmitted('antigravity');
  assert.equal(antigravity.approval, 'ask');
});

test('the production injection keeps capability-based full for trusted Pi/OMP omitted modes', () => {
  // Mirrors the index.js injection: argv adapters always, Pi/OMP while the
  // live runner's trusted RPC capability answers, everything else `ask`.
  const trusted = { supportsSubagentApproval: (entry, mode) => mode === 'plan' || mode === 'full' };
  const supportsApproval = (agent, mode) => {
    const entry = getAgent(agent);
    if (!entry) return false;
    if (PI_RPC_HARNESSES.includes(entry.id)) return trusted.supportsSubagentApproval(entry, mode) === true;
    return approvalModeSupported(entry.adapter, mode);
  };
  const fullByDefault = (agent) => {
    const entry = getAgent(agent);
    if (!entry) return false;
    if (permissionSupported(entry.adapter)) return true;
    return PI_RPC_HARNESSES.includes(entry.id) && supportsApproval(entry.id, 'full');
  };
  const roster = createSubagents({ store: memoryStore(), supportsApproval, fullByDefault });
  for (const adapter of ['pi', 'omp']) {
    const row = roster.spawn('architect', { name: `w-${adapter}`, agent: adapter });
    assert.equal(row.approval, 'full', adapter);
  }
  for (const adapter of ['minimax', 'opencode']) {
    const row = roster.spawn('architect', { name: `w-${adapter}`, agent: adapter });
    assert.equal(row.approval, 'ask', adapter);
  }
  // An untrusted runner loses the Pi/OMP omitted default too: the default
  // parameter answers from the argv adapters alone.
  for (const adapter of ['pi', 'omp']) {
    const row = spawnOmitted(adapter);
    assert.equal(row.approval, 'ask', adapter);
  }
});

test('explicit full is stored only when the spec names it', () => {
  const roster = createSubagents({ store: memoryStore() });
  for (const adapter of ['minimax', 'opencode', 'kilo', 'grok', 'deepseek', 'glm', 'mimo']) {
    const row = roster.spawn('architect', { name: `w-${adapter}`, agent: adapter, approval: 'full' });
    assert.equal(row.approval, 'full', adapter);
  }
  // A harness with no native mapping never stores full: the documented
  // constrained clamp keeps the mode it can actually run.
  const denied = roster.spawn('architect', { name: 'ag', agent: 'antigravity', approval: 'full' });
  assert.equal(denied.approval, 'ask');
});

test('the roster keeps the parent ceiling, read-only plan and the auto clamp', () => {
  // An `auto` parent caps a minimax child at auto; a harness that cannot take
  // an auto flag stores `ask` instead of widening.
  const autoStore = memoryStore({ workers: [{ id: 'lead', approval: 'auto' }] });
  const autoRow = createSubagents({ store: autoStore })
    .spawn('lead', { name: 'mm', agent: 'minimax' });
  assert.equal(autoRow.approval, 'ask');

  // A full parent passes an explicit `full` through…
  const fullStore = memoryStore({ workers: [{ id: 'lead', approval: 'full' }] });
  const fullRow = createSubagents({ store: fullStore })
    .spawn('lead', { name: 'mm', agent: 'minimax', approval: 'full' });
  assert.equal(fullRow.approval, 'full');
  // …but never widens an omitted mode on a newly exposed harness: the
  // pre-widening ceiling semantics keep it at `ask`.
  const fullOmitted = createSubagents({ store: memoryStore({ workers: [{ id: 'lead', approval: 'full' }] }) })
    .spawn('lead', { name: 'mm2', agent: 'minimax' });
  assert.equal(fullOmitted.approval, 'ask');

  // Read-only parents stay plan — never full, whatever the harness can do.
  const roStore = memoryStore({ workers: [{ id: 'lead', readOnly: true }] });
  const roRow = createSubagents({ store: roStore })
    .spawn('lead', { name: 'mm', agent: 'minimax', approval: 'full' });
  assert.equal(roRow.approval, 'plan');
  assert.equal(roRow.readOnly, true);
});
