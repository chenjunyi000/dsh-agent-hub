import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { skillHash } from './codex-skills.js';
import { engineHarnessOf } from './engine.js';
import { codexSlashCommand } from './codex-appserver-driver.js';

const validName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const stepKinds = new Set(['prompt', 'slash', 'check', 'approval']);
const maxBytes = 64 * 1024;

// The on-disk format and per-directory limits come from PandaCode recipes.rs.
function validStep(step) {
  if (!stepKinds.has(step?.kind)) return false;
  const { kind, text = '', command = '', requires = [] } = step;
  if ((text != null && typeof text !== 'string') || (command != null && typeof command !== 'string')) return false;
  const body = (text ?? '').trim();
  const slash = (command ?? '').trim();
  if ([...body].length > 4000 || [...slash].length > 4000) return false;
  if (kind === 'slash' && (!slash.startsWith('/') || slash.length < 2)) return false;
  if (['prompt', 'check'].includes(kind) && !body) return false;
  return Array.isArray(requires) && requires.every((need) => typeof need === 'string' && Buffer.byteLength(need) <= 160
    && (need === 'steer' || need === 'mcp' || (need.startsWith('slash:') && need.slice(6).trim().length > 0)));
}

function validRecipe(recipe) {
  return typeof recipe?.name === 'string' && validName.test(recipe.name)
    && typeof (recipe.description === undefined ? '' : recipe.description) === 'string'
    && [...(recipe.description ?? '')].length <= 500 && Array.isArray(recipe.steps)
    && recipe.steps.length > 0 && recipe.steps.length <= 50 && recipe.steps.every(validStep);
}

async function readDirectory(directory, scope) {
  const found = [];
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch { return found; }
  for (const entry of entries) {
    const name = entry.name.slice(0, -5);
    if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith('.json') || !validName.test(name)) continue;
    const file = path.join(directory, entry.name);
    try {
      const info = await fs.stat(file);
      if (!info.isFile() || info.size > maxBytes) continue;
      const data = await fs.readFile(file);
      if (data.length > maxBytes) continue;
      const recipe = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
      const { description = '', steps } = recipe;
      if (recipe.name !== name || !validRecipe(recipe)) continue;
      found.push({ name, description, steps, scope });
      if (found.length === 200) break;
    } catch { /* An unreadable or invalid recipe leaves other entries available. */ }
  }
  return found.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

async function listRecipes(root, stateDir) {
  const [project, global] = await Promise.all([
    root ? readDirectory(path.join(root, '.pandacode', 'recipes'), '项目') : [],
    readDirectory(path.join(stateDir, 'recipes'), '全局'),
  ]);
  const names = new Set(project.map((row) => row.name));
  return [...project, ...global.filter((row) => !names.has(row.name))];
}

function invalidRecipe(message) {
  return Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID_RECIPE' });
}

export function recipeEditor(stateDir, ctx, engine) {
  async function sessionAgent(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) throw invalidRecipe('请选择项目会话。');
    const agent = ctx.get('agents')?.get(sessionId) ?? (await ctx.get('sessionController')?.resolveAgent(sessionId))?.agent;
    if (!agent) throw invalidRecipe('会话不存在。');
    return agent;
  }
  let writing = Promise.resolve();
  return {
    async list(sessionId) { return listRecipes((await sessionAgent(sessionId)).session?.header?.cwd, stateDir); },
    async act({ sessionId, name, action, revision, requestId }) {
      if (!['check', 'run'].includes(action) || typeof name !== 'string' || !validName.test(name)) throw invalidRecipe('无效的流程操作。');
      if (action === 'run' && (!/^[a-f0-9]{64}$/.test(revision ?? '') || !/^[a-f0-9-]{36}$/.test(requestId ?? ''))) throw invalidRecipe('请先预检流程。');
      const agent = await sessionAgent(sessionId);
      const recipe = (await listRecipes(agent.session?.header?.cwd, stateDir)).find((item) => item.name === name);
      if (!recipe) throw invalidRecipe('该流程已不存在。');
      return recipeAction(recipe, agent, ctx, engine, action, requestId, undefined, revision);
    },
    async change(sessionId, scope, name, recipe, remove) {
      const root = (await sessionAgent(sessionId)).session?.header?.cwd;
      if (!['项目', '全局'].includes(scope) || (scope === '项目' && !root)) throw invalidRecipe('请选择可用的保存位置。');
      if (typeof name !== 'string' || !validName.test(name)) throw invalidRecipe('名称限 64 个小写字母、数字、短横线或下划线，首字符须为字母或数字。');
      if (!remove && (!validRecipe(recipe) || recipe.name !== name)) throw invalidRecipe('流程格式无效，请检查名称、描述及 1–50 个步骤的内容和依赖。');
      const directory = scope === '项目' ? path.join(root, '.pandacode', 'recipes') : path.join(stateDir, 'recipes');
      const file = path.join(directory, name + '.json');
      const operation = writing.then(async () => {
        if (remove) return fs.rm(file, { force: true });
        const data = JSON.stringify({ name, description: recipe.description ?? '', steps: recipe.steps }, null, 2) + '\n';
        if (Buffer.byteLength(data) > maxBytes) throw invalidRecipe('流程文件不能超过 64 KiB。');
        await fs.mkdir(directory, { recursive: true });
        const exists = await fs.lstat(file).then(() => true, (error) => { if (error.code === 'ENOENT') return false; throw error; });
        if (!exists && (await readDirectory(directory, scope)).length >= 200) throw invalidRecipe('此位置最多保存 200 个流程。');
        const temp = path.join(directory, '.' + randomUUID() + '.tmp');
        try {
          await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 });
          await fs.rename(temp, file);
        } finally { await fs.rm(temp, { force: true }); }
      });
      writing = operation.catch(() => {});
      await operation;
      return listRecipes(root, stateDir);
    },
  };
}

// recipes.rs::dry_run resolves declared requirements before any step is queued.
const steeringHarnesses = new Set(['claude', 'glm', 'mimo', 'codex', 'pi', 'omp', 'muse', 'opencode', 'devin']);

function preflight(step, harness, commands) {
  const offers = (name) => {
    const command = '/' + name.replace(/^\/+/, '');
    return commands?.has(command) || (harness === 'codex' && codexSlashCommand(command)?.command === command);
  };
  const required = step.requires ?? [];
  if (harness !== 'codex' && !commands && (step.kind === 'slash' || required.some((need) => need.startsWith('slash:')))) {
    if (harness === 'zcode') return ['阻断', 'ZCode 未提供可用于流程预检的命令目录。'];
    return ['待发现', `尚未读取 ${harness} 在此项目的命令目录。`];
  }
  const missing = required.find((need) => need.startsWith('slash:') && !offers(need.slice(6)));
  if (missing) return ['阻断', `当前会话缺少所需命令 /${missing.slice(6).replace(/^\/+/, '')}。`];
  if (step.kind === 'slash') {
    const command = step.command.trim().split(/\s+/)[0];
    if (!offers(command)) return step.text?.trim()
      ? ['替代', `未发现 ${command}，使用提示：${step.text.trim()}`]
      : ['阻断', `未发现 ${command}，且未提供替代提示。`];
  }
  if (step.kind === 'approval') return ['人工确认', step.text?.trim() || '要求模型询问用户，等待确认。'];
  if (required.includes('steer') && !steeringHarnesses.has(harness)) return ['排队', '当前回合结束后发送。'];
  return ['支持', (step.kind === 'slash' ? step.command : step.text).trim()];
}

function queueRecipe(agent, recipe, reports, commandId, signal, commands) {
  const runId = `agent-hub-recipe-${commandId || randomUUID()}-`;
  // The durable insertion also survives claiming or cancellation. Replaying the
  // same command must never resurrect an already accepted step.
  const accepted = new Set();
  for (const event of agent.session.snapshotEvents()) {
    if (event.type !== 'agent/inbox/spliced') continue;
    for (const message of event.data.inserted ?? []) {
      if (message.id.startsWith(runId)) accepted.add(message.id.slice(runId.length).split('~')[0]);
    }
  }
  for (const [index, step] of recipe.steps.entries()) {
    if (accepted.has(String(index))) continue;
    const command = step.kind === 'slash' ? step.command.trim().split(/\s+/)[0] : '';
    const skill = commands?.get(command);
    const id = runId + index + (skill ? '~skill-' + skillHash(skill.name, skill.path) : '');
    let text = step.text?.trim() ?? '';
    if (step.kind === 'slash' && reports[index][0] !== '替代') text = step.command.trim();
    if (step.kind === 'check') text = `Run this check and report the result, including any failures:\n${text}`;
    if (step.kind === 'approval') text = 'Stop here and ask me to confirm before doing anything else. Do not continue until I reply.' + (text ? '\n' + text : '');
    try {
      signal?.throwIfAborted();
      agent.followup({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
    } catch (error) {
      return { kind: 'error', text: `第 ${index + 1} 步提交中断。此前 ${index} 步已提交。\n${error.message}` };
    }
  }
  return { kind: 'success', text: `${recipe.name} 已提交 ${recipe.steps.length} 步。` };
}

async function recipeAction(recipe, agent, ctx, engine, action, commandId, signal, expectedRevision) {
  const root = agent.session?.header?.cwd;
  const selectedHarness = () => {
    const projection = ctx?.get?.('sessionProjections')?.stateOf?.(agent.session, 'modelSelection');
    const selection = projection?.pending ?? agent.session.requestHeader?.()?.config ?? agent.options;
    return engineHarnessOf(selection?.provider);
  };
  const harness = selectedHarness();
  if (!harness) return { kind: 'error', text: '请先为当前会话选择 CLI 模型。' };
  const needsCommands = recipe.steps.some((step) => step.kind === 'slash' || step.requires?.some((need) => need.startsWith('slash:')));
  const catalog = needsCommands ? await engine?.recipeSlashCommands?.(agent.id, harness) : null;
  if (selectedHarness() !== harness || agent.session.header?.cwd !== root) {
    return { kind: 'error', text: '会话的 CLI 或工作目录已更改，请重新检查流程。' };
  }
  const commands = catalog ? new Map(catalog.map(row => typeof row === 'string' ? [row, null] : [row.command, row])) : null;
  const reports = recipe.steps.map((step) => preflight(step, harness, commands));
  const heading = reports.some(([status]) => status === '阻断') ? '流程受阻'
    : reports.some(([status]) => status === '待发现') ? '待核对命令' : '可执行';
  const rows = reports.map(([status, reason], i) => `${i + 1}. [${status}] ${reason}`);
  const report = [`${recipe.name}（${harness} · ${heading}）`, ...rows].join('\n');
  const runnable = heading === '可执行';
  const reviewedSkills = recipe.steps.flatMap(step => {
    const used = (step.requires ?? []).filter(need => need.startsWith('slash:')).map(need => '/' + need.slice(6).replace(/^\/+/, ''));
    if (step.kind === 'slash') used.push(step.command.trim().split(/\s+/)[0]);
    return used.map(command => commands?.get(command)).filter(Boolean).map(({ command, name, path }) => [command, name, path]);
  });
  const revision = createHash('sha256').update(JSON.stringify([root, harness, recipe, reports, reviewedSkills])).digest('hex');
  if (action === 'check') return { kind: 'success', text: report, runnable, revision, harness, heading, steps: reports.map(([status, reason]) => ({ status, reason })) };
  if (expectedRevision && expectedRevision !== revision) return { kind: 'error', text: '流程或执行条件已更改，请重新预检。' };
  if (heading !== '可执行') return { kind: 'error', text: report };
  return queueRecipe(agent, recipe, reports, commandId, signal, commands);
}

export function recipeCommand(stateDir, ctx, engine) {
  return {
    name: 'recipes', description: '查看、预检和运行任务流程', input: { hint: '流程名称、check 名称或 run 名称' }, recordInput: false,
    async handler({ agent, rawInput = '', commandId, signal }) {
      const root = agent?.session?.header?.cwd;
      const recipes = await listRecipes(root, stateDir);
      const input = rawInput.trim();
      const action = /^(check|run)\s+(.+)$/.exec(input);
      const name = action ? action[2].trim() : input;
      if (name) {
        const recipe = recipes.find((row) => row.name === name);
        if (!recipe) return { kind: 'error', text: '未找到该流程。使用 /recipes 查看可用流程。' };
        if (action) {
          const { kind, text } = await recipeAction(recipe, agent, ctx, engine, action[1], commandId, signal);
          return { kind, text };
        }
        const steps = recipe.steps.map((step, index) => {
          const value = step.kind === 'slash' ? step.command : step.text;
          return `${index + 1}. [${step.kind}] ${value?.trim() || '等待确认'}`;
        });
        return { kind: 'success', text: [recipe.name, recipe.description, ...steps].filter(Boolean).join('\n') };
      }
      const rows = recipes.map((row) => `${row.name}（${row.scope}，${row.steps.length} 步）${row.description ? ' ' + row.description : ''}`);
      return { kind: 'success', text: rows.join('\n') || '当前没有可用任务流程。' };
    },
  };
}
