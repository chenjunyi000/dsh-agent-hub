import fs from 'node:fs/promises';
import path from 'node:path';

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

export function recipeCommand(stateDir) {
  return {
    name: 'recipes', description: '查看项目和全局任务流程', input: { hint: '可选：流程名称' }, recordInput: false,
    async handler({ agent, rawInput = '' }) {
      const root = agent?.session?.header?.cwd;
      const [project, global] = await Promise.all([
        root ? readDirectory(path.join(root, '.pandacode', 'recipes'), '项目') : [],
        readDirectory(path.join(stateDir, 'recipes'), '全局'),
      ]);
      const names = new Set(project.map((row) => row.name));
      const recipes = [...project, ...global.filter((row) => !names.has(row.name))];
      const name = rawInput.trim();
      if (name) {
        const recipe = recipes.find((row) => row.name === name);
        if (!recipe) return { kind: 'error', text: '未找到该流程。使用 /recipes 查看可用流程。' };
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
