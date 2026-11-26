import fs from 'node:fs/promises';
import path from 'node:path';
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
      if (recipe.name !== name || typeof description !== 'string' || [...description].length > 500
        || !Array.isArray(steps) || !steps.length || steps.length > 50 || !steps.every(validStep)) continue;
      found.push({ name, description, steps, scope });
      if (found.length === 200) break;
    } catch { /* An unreadable or invalid recipe leaves other entries available. */ }
  }
  return found.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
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

export function recipeCommand(stateDir, ctx, engine) {
  return {
    name: 'recipes', description: '查看项目和全局任务流程', input: { hint: '流程名称，或 check 流程名称' }, recordInput: false,
    async handler({ agent, rawInput = '' }) {
      const root = agent?.session?.header?.cwd;
      const [project, global] = await Promise.all([
        root ? readDirectory(path.join(root, '.pandacode', 'recipes'), '项目') : [],
        readDirectory(path.join(stateDir, 'recipes'), '全局'),
      ]);
      const names = new Set(project.map((row) => row.name));
      const recipes = [...project, ...global.filter((row) => !names.has(row.name))];
      const input = rawInput.trim();
      const check = /^check\s+(.+)$/.exec(input);
      const name = check ? check[1].trim() : input;
      if (name) {
        const recipe = recipes.find((row) => row.name === name);
        if (!recipe) return { kind: 'error', text: '未找到该流程。使用 /recipes 查看可用流程。' };
        if (check) {
          const projection = ctx?.get?.('sessionProjections')?.stateOf?.(agent.session, 'modelSelection');
          const selection = projection?.pending ?? agent.session.requestHeader?.()?.config ?? agent.options;
          const harness = engineHarnessOf(selection?.provider);
          if (!harness) return { kind: 'error', text: '请先为当前会话选择 CLI 模型。' };
          const catalog = engine?.recipeSlashCommands?.(agent.id, harness);
          const commands = catalog ? new Set(catalog) : null;
          const reports = recipe.steps.map((step) => preflight(step, harness, commands));
          const heading = reports.some(([status]) => status === '阻断') ? '流程受阻'
            : reports.some(([status]) => status === '待发现') ? '待核对命令' : '可执行';
          const rows = reports.map(([status, reason], i) => `${i + 1}. [${status}] ${reason}`);
          return { kind: 'success', text: [`${recipe.name}（${harness} · ${heading}）`, ...rows].join('\n') };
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
