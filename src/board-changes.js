import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createRunCommand } from './detect.js';
import { findInDirectories, searchDirectories } from './launch.js';

const STATUS_BYTES = 1024 * 1024;
const PATCH_BYTES = 256 * 1024;
const MAX_FILES = 5000;
const TIMEOUT_MS = 10_000;
const windows = process.platform === 'win32';

const invalid = message => Object.assign(new Error(message), { code: 'AGENT_HUB_INVALID' });
const stale = () => Object.assign(new Error('文件改动已变更，请刷新后重试。'), { code: 'AGENT_HUB_CONFLICT' });
const keyOf = value => windows ? path.resolve(value).toLowerCase() : path.resolve(value);

function relativeFile(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 4096
    && !value.includes('\0') && !value.includes('\uFFFD') && !path.isAbsolute(value)
    && !(windows && /[:\\]/.test(value))
    && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

function parseStatus(stdout, stdoutTruncated) {
  const records = stdout.split('\0');
  records.pop(); // Ignore any partial final record from bounded stdout.
  let branch = '', head = '';
  let truncated = stdoutTruncated === true;
  const files = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record.startsWith('# branch.head ')) {
      branch = record.slice(14);
      if (branch === '(detached)') branch = '';
      continue;
    }
    if (record.startsWith('# branch.oid ')) {
      const oid = record.slice(13);
      if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(oid)) head = oid;
      continue;
    }
    if (record.startsWith('# ')) continue;
    if (files.length === MAX_FILES) { truncated = true; break; }

    const kind = record[0];
    const untracked = kind === '?';
    const conflicted = kind === 'u';
    const count = { '1': 8, '2': 9, u: 10, '?': 1 }[kind];
    if (!count) throw invalid('Git 返回了无法识别的工作区状态。');
    const fields = record.split(' ', count);
    const file = record.slice(fields.join(' ').length + 1);
    const previousPath = kind === '2' ? records[++i] : undefined;
    if (!relativeFile(file) || (kind === '2' && !relativeFile(previousPath))) { truncated = true; continue; }
    const code = untracked ? '..' : fields[1];
    if (!/^[.MADRCUT]{2}$/.test(code)) throw invalid('Git 返回了无法识别的文件状态。');
    files.push({
      path: file,
      ...(previousPath ? { previousPath } : {}),
      staged: code[0] === '.' ? '' : code[0],
      unstaged: code[1] === '.' ? '' : code[1],
      untracked,
      conflicted,
    });
  }
  return { branch, head, files, truncated };
}

async function ensureLocalParent(root, file) {
  let directory = path.dirname(path.join(root, ...file.split('/')));
  while (true) {
    try {
      const resolved = await realpath(directory);
      const relative = path.relative(root, resolved);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw stale();
      return;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code) || keyOf(directory) === keyOf(root)) throw stale();
      directory = path.dirname(directory);
    }
  }
}

/** Git changes for a repository or managed worktree authorized by the board. */
export function createBoardChanges({ env = process.env, runCommand = createRunCommand(), findGitProgram } = {}) {
  const directories = searchDirectories({ env }).filter(directory => path.isAbsolute(directory));
  const gitEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:PATH$|GIT_)/i.test(name)));
  Object.assign(gitEnv, { PATH: directories.join(path.delimiter), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });

  function resolveGit() {
    if (findGitProgram) return findGitProgram();
    for (const directory of directories) {
      const found = findInDirectories('git', [directory]);
      if (found && (!windows || /\.exe$/i.test(found))) return found;
    }
    return null;
  }

  async function open(cwd) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) throw invalid('请选择有效的 Git 工作目录。');
    const root = await realpath(cwd).catch(() => null);
    if (!root || !(await lstat(root).catch(() => null))?.isDirectory()) throw invalid('Git 工作目录不可用。');
    const executable = resolveGit();
    if (!executable || !path.isAbsolute(executable) || (windows && !/\.exe$/i.test(executable))) throw invalid('未找到 Git。');
    const parent = path.dirname(root);
    const env = parent === root || parent.includes(path.delimiter) ? gitEnv : { ...gitEnv, GIT_CEILING_DIRECTORIES: parent };
    let filterArgs = [];
    const run = async (args, maxStdoutBytes, allowOne = false) => {
      const outcome = await runCommand(executable, ['--no-optional-locks', '--literal-pathspecs',
        '-c', 'core.fsmonitor=false', ...filterArgs, ...args], { cwd: root, env, maxStdoutBytes, timeoutMs: TIMEOUT_MS }).catch(() => null);
      if (!outcome || outcome.timedOut || (outcome.code !== 0 && !(allowOne && outcome.code === 1))) {
        throw invalid('无法读取此工作目录的 Git 改动。');
      }
      return outcome;
    };
    const reported = await run(['rev-parse', '--show-toplevel'], 8192);
    const top = reported.stdout?.replace(/\r?\n$/, '');
    if (!top || reported.stdoutTruncated || keyOf(top) !== keyOf(root)) throw invalid('请选择 Git 仓库的根目录。');

    // Read-only diff does not need an external clean/smudge driver. Disable it
    // even if the repository's attributes choose a locally configured filter.
    const filterKeys = await run(['config', '--null', '--name-only', '--get-regexp',
      '^filter\\..*\\.(clean|smudge|process|required)$'], 32 * 1024, true);
    if (filterKeys.stdoutTruncated) throw invalid('Git 过滤器配置超出检查上限。');
    filterArgs = filterKeys.stdout.split('\0').filter(key => /^filter\..+\.(?:clean|smudge|process|required)$/.test(key))
      .flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
    return { root, run };
  }

  async function readStatus(run) {
    const output = await run(['status', '--porcelain=v2', '--branch', '-z',
      '--untracked-files=all', '--no-ahead-behind', '--renames', '--ignore-submodules=dirty'], STATUS_BYTES);
    return parseStatus(output.stdout, output.stdoutTruncated);
  }

  return {
    async status(cwd) {
      const { run } = await open(cwd);
      return readStatus(run);
    },
    async diff(cwd, file, side) {
      if (!relativeFile(file) || !['staged', 'unstaged'].includes(side)) throw invalid('请选择有效的文件改动。');
      const { root, run } = await open(cwd);
      const entry = (await readStatus(run)).files.find(item => item.path === file);
      if (!entry || (!entry[side] && !(side === 'unstaged' && entry.untracked))) throw stale();

      const flags = ['--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short', '--ignore-submodules=dirty', '--unified=3'];
      let output;
      if (entry.untracked) {
        await ensureLocalParent(root, file);
        const target = await lstat(path.join(root, ...file.split('/'))).catch(() => null);
        if (!target || !(target.isFile() || target.isSymbolicLink())) throw stale();
        output = await run(['diff', '--no-index', ...flags, '--', '/dev/null', file], PATCH_BYTES, true);
      } else {
        if (side === 'unstaged') await ensureLocalParent(root, file);
        const previous = entry.previousPath && ['R', 'C'].includes(entry[side]) ? [entry.previousPath] : [];
        output = await run(['diff', ...flags, '--find-renames', ...(side === 'staged' ? ['--cached'] : []),
          '--', file, ...previous], PATCH_BYTES);
      }
      return { patch: output.stdout, truncated: output.stdoutTruncated === true };
    },
  };
}
