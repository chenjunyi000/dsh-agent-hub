import path from 'node:path';

// PandaCode slash_commands/codex.rs reserves these spellings even when the
// current platform cannot run the corresponding built-in operation.
const builtins = new Set((
  'model permissions skills new diff status mcp apps plugins help integrations settings theme resume rename copy pwd cwd compact review ' +
  'goal usage hooks import archive delete fork side export worktree plan fast agents subagents mention cd init recap personality experimental ' +
  'memories ps stop clean keymap vim raw title statusline pets pet quit exit clear app ide logout feedback approve setup-default-sandbox ' +
  'sandbox-add-read-dir debug-config rollout test-approval debug-m-drop debug-m-update'
).split(' ').map(name => '/' + name));

export function skillHash(name, file) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(name + '\0' + file)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, '0');
}

function boundedDescription(text) {
  let result = '';
  let bytes = 0;
  for (let character of text) {
    if (/\p{White_Space}/u.test(character)) character = ' ';
    else if (/\p{Cc}/u.test(character)) continue;
    bytes += Buffer.byteLength(character);
    if (bytes > 1024) break;
    result += character;
  }
  return result.trim();
}

function parseSkill(item) {
  if (item?.enabled !== true || typeof item.description !== 'string') return null;
  const { name, path: file } = item;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(name)) return null;
  if (typeof file !== 'string' || Buffer.byteLength(file) > 4096 || /\p{Cc}/u.test(file) || !path.isAbsolute(file)) return null;
  if (process.platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(file)) return null;
  if (file.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')) return null;
  const scope = ['repo', 'user', 'admin', 'system'].includes(item.scope) ? item.scope : '';
  const plugin = typeof item.pluginId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,95}$/.test(item.pluginId) ? item.pluginId : '';
  return { name, path: file, description: boundedDescription(item.description), scope, plugin };
}

function compare(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function countBy(rows, key) {
  const counts = new Map();
  for (const row of rows) counts.set(row[key], (counts.get(row[key]) ?? 0) + 1);
  return counts;
}

// Return fresh, executable skill identities only. Human-readable aliases can
// change when another skill is installed, while the underlying name/path pair
// is the identity the Codex turn must receive.
export function codexSkills(result, { includeDescriptions = false } = {}) {
  if (!Array.isArray(result?.data)) return null;
  const unique = new Map();
  let scanned = 0;
  for (const entry of result.data.slice(0, 16)) {
    if (!Array.isArray(entry?.skills)) continue;
    for (const item of entry.skills) {
      if (scanned++ >= 1200) break;
      const row = parseSkill(item);
      if (!row) continue;
      const key = row.name + '\0' + row.path;
      const old = unique.get(key);
      if (old) {
        const order = compare(row.description, old.description) || compare(row.scope, old.scope) || compare(row.plugin, old.plugin);
        if (order < 0) unique.set(key, row);
      } else if (unique.size < 300) unique.set(key, row);
    }
    if (scanned >= 1200) break;
  }

  const rows = [...unique.values()].sort((a, b) => compare(a.name, b.name) || compare(a.path, b.path));
  const names = countBy(rows, 'name');
  for (const row of rows) {
    row.base = (builtins.has('/' + row.name) ? '/skills:' : '/') + row.name;
    row.command = row.base;
    if (names.get(row.name) > 1) {
      const qualifier = row.plugin.split('@')[0] || row.scope;
      const qualified = row.base + ':' + qualifier;
      row.command = qualifier && qualified.length <= 160 ? qualified : row.base + ':' + skillHash(row.name, row.path);
    }
  }

  const spellings = countBy(rows, 'command');
  const used = new Set(builtins);
  return rows.map(({ command, base, name, path: file, description }) => {
    if (spellings.get(command) > 1 || used.has(command)) command = base + ':' + skillHash(name, file);
    if (used.has(command)) command = '/skills:' + skillHash(name, file);
    used.add(command);
    return { command, name, path: file, ...(includeDescriptions ? { description } : {}) };
  });
}
