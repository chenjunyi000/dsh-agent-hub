import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { teamOf } from './team.js';
import { ENGINE_PROVIDER_PREFIX } from './engine.js';
import { taskProjectPathKey } from './tasks.js';

const REPAIR_PREFIX = 'agent-hub-project-repair-';
const CHECK_TIMEOUT = 120_000;
const OUTPUT_LIMIT = 64 * 1024;
const REPAIR_TAIL_BYTES = 4000;
const REVIEW_MS = 5000;

// PandaCode checks.rs chooses a single command declared by the project.
export async function projectCheckPlan(root) {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    if (typeof manifest?.scripts?.test === 'string' && manifest.scripts.test.trim()) {
      return { name: 'npm test', command: 'npm test --silent' };
    }
  } catch { /* Missing or malformed package.json may still be a Cargo project. */ }
  try {
    if ((await fs.stat(path.join(root, 'Cargo.toml'))).isFile()) {
      return { name: 'cargo check', command: 'cargo check' };
    }
  } catch { /* No declared check. */ }
  return null;
}

export async function runProjectCheck({ root, shell, policy, signal }) {
  const plan = await projectCheckPlan(root);
  if (!plan || signal?.aborted) return null;
  const spec = shell.resolve({
    command: plan.command, workdir: root, timeoutMs: CHECK_TIMEOUT, onExpiry: 'kill',
    stdoutMaxBytes: OUTPUT_LIMIT, sandboxPolicy: policy, signal,
  });
  const execution = await shell.execute(spec);
  const result = await execution.result();
  if (result.timedOut || result.aborted || !Number.isInteger(result.exitCode)
    || [126, 127, 9009].includes(result.exitCode) || result.sandbox?.denied || result.sandbox?.runnerFailed) return null;
  if (result.exitCode === 0) return { name: plan.name, ok: true, output: '' };
  const stderr = result.stderr?.text ?? '';
  if (/(?:is not recognized as (?:the name of|an internal or external)|command not found)/i.test(stderr)
    && new RegExp(`\\b${plan.command.split(' ')[0]}\\b`, 'i').test(stderr)) return null;
  const output = Buffer.from((result.stdout?.text?.trim() || stderr.trim()), 'utf8');
  let start = Math.max(0, output.length - REPAIR_TAIL_BYTES);
  while ((output[start] & 0xc0) === 0x80) start += 1;
  return { name: plan.name, ok: false, output: output.subarray(start).toString('utf8') };
}

const queueEmpty = (agent) => agent.inbox?.nextTurn?.length === 0 && agent.inbox?.nextStep?.length === 0;

/** Uses the native DSH inbox so the same queue controls can edit or remove a repair. */
export function createTurnChecks({ ctx, store, worktrees, run = runProjectCheck, wait = delay, onError = () => {} }) {
  const turns = new WeakMap();
  const active = new Map();

  const service = (agent, name) => agent.ctx?.get?.(name) ?? ctx.get?.(name);
  async function checkoutFor(agent, root) {
    const registry = service(agent, 'workspaceRegistry');
    const registered = async (directory) => {
      if (typeof registry?.resolveByPath === 'function') {
        try { return await registry.resolveByPath(directory); }
        catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
          throw error;
        }
      }
      const wanted = taskProjectPathKey(directory);
      return wanted && registry?.list?.().find(workspace => taskProjectPathKey(workspace.path) === wanted);
    };
    const project = await registered(root);
    if (project) return { workspaceId: project.id, root: project.path, worktreeId: null };
    const wanted = taskProjectPathKey(root);
    const tree = worktrees?.list?.().find(item => item.status === 'active' && wanted === taskProjectPathKey(item.path));
    if (!tree) return null;
    if (!(await fs.stat(path.join(tree.path, '.git')).catch(() => null))?.isFile()) return null;
    const parent = await registered(tree.repo);
    const current = worktrees.get(tree.id);
    if (!parent || current?.status !== 'active' || taskProjectPathKey(current.path) !== wanted
      || taskProjectPathKey(current.repo) !== taskProjectPathKey(tree.repo)) return null;
    return { workspaceId: parent.id, root: tree.path, worktreeId: tree.id };
  }

  function policyFor(agent) {
    const state = store.get();
    if (!state.defaults?.checkAfterEachRound || agent.session?.header?.origin === 'subagent') return null;
    const provider = agent.session.requestHeader?.()?.config?.provider ?? agent.options?.provider;
    if (provider?.startsWith(ENGINE_PROVIDER_PREFIX) && teamOf(state)) return null;
    const members = service(agent, 'agentTeams')?.listMembers?.(agent);
    if (Array.isArray(members) && members.some(member => member.role === 'teammate')) return null;
    if (provider === `${ENGINE_PROVIDER_PREFIX}codex` && store.getSection?.('codexSettings')?.[agent.id]?.plan === true) return null;
    const policy = service(agent, 'sandboxPolicy')?.resolve?.({ session: agent.session });
    return ['workspace-write', 'danger-full-access'].includes(policy?.mode) ? policy : null;
  }

  function cancel(agent) {
    const current = active.get(agent);
    if (!current) return;
    active.delete(agent);
    current.controller.abort();
    if (current.pendingId) agent.inbox?.remove?.(current.pendingId);
  }

  async function afterTurn(agent) {
    if (active.has(agent) || agent.status !== 'idle' || !queueEmpty(agent)) return;
    const session = agent.session;
    const root = session?.header?.cwd;
    if (typeof root !== 'string' || !path.isAbsolute(root)) return;
    const turn = turns.get(session);
    if (!turn?.ready || turn.checked) return;
    turn.checked = true;
    const policy = policyFor(agent);
    const shell = service(agent, 'shell');
    if (!policy || typeof shell?.resolve !== 'function' || typeof shell?.execute !== 'function') return;
    const current = { controller: new AbortController(), pendingId: null };
    active.set(agent, current);
    const { signal } = current.controller;
    const stillCurrent = () => !signal.aborted
      && agent.status === 'idle' && agent.session === session && session.header.cwd === root
      && turns.get(session) === turn && policyFor(agent)?.mode === policy.mode;
    try {
      const scope = await checkoutFor(agent, root);
      if (!scope || !stillCurrent() || !queueEmpty(agent)) return;
      const authorized = async () => {
        if (!stillCurrent()) return false;
        const live = await checkoutFor(agent, root);
        return live?.workspaceId === scope.workspaceId && live?.worktreeId === scope.worktreeId
          && live?.root === scope.root && stillCurrent();
      };
      const report = await run({ root: scope.root, shell, policy, signal });
      if (!report || report.ok || turn.kind === 'repair' || !await authorized() || !queueEmpty(agent)) return;
      if (typeof agent.send !== 'function' || typeof agent.followup !== 'function' || typeof agent.inbox.remove !== 'function') return;

      // The native loop claims waking input at once. Park the repair briefly to give its edit and cancel controls time to work.
      const text = `Project checks failed after your last turn (${report.name}). Fix the failures before anything else; do not start new work.`
        + (report.output ? `\n\n\`\`\`\n${report.output}\n\`\`\`` : '');
      const id = `${REPAIR_PREFIX}${randomUUID()}`;
      current.pendingId = id;
      agent.send({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, 'next-turn', false);
      await wait(REVIEW_MS, undefined, { signal });
      if (!await authorized()) return;
      const pending = agent.inbox.nextTurn.find((message) => message.id === id);
      if (pending && agent.inbox.nextTurn.length === 1 && agent.inbox.nextStep.length === 0) {
        current.pendingId = null;
        if (agent.inbox.remove(id)) agent.followup(pending);
      }
    } catch (error) {
      if (!signal.aborted) onError(error);
    } finally {
      if (active.get(agent) === current) cancel(agent);
    }
  }

  return {
    event(session, event) {
      if (event?.type === 'turn/start') {
        turns.set(session, { kind: null, ready: false, checked: false });
        return;
      }
      const turn = turns.get(session);
      if (!turn) return;
      if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
        if (!event.data.id?.startsWith(REPAIR_PREFIX)) turn.kind = 'manual';
        else turn.kind ??= 'repair';
      }
      if (event?.type === 'turn/end') {
        turn.ready = turn.kind !== null && event.data?.reason?.kind === 'completed';
      }
    },
    status({ agent, status } = {}) {
      if (!agent) return;
      if (status === 'running') cancel(agent);
      if (status === 'idle') void afterTurn(agent).catch(onError);
    },
    inserted({ agent, message } = {}) {
      const current = active.get(agent);
      if (current && message?.id !== current.pendingId) cancel(agent);
    },
    remove({ agent } = {}) { cancel(agent); },
    dispose() {
      for (const agent of active.keys()) cancel(agent);
    },
  };
}
