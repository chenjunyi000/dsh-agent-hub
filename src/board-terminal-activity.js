import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SNAPSHOT_LIMIT = 2 * 1024 * 1024;
const ACTIVITY_TIMEOUT_MS = 3000;
const WINDOWS_PROCESS_SNAPSHOT = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new(); ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name)";
const CONSOLE_HOSTS = new Set(['conhost.exe', 'openconsole.exe']);

export function terminalActivityResult(state = 'unknown', processNames = []) {
  return { running: state === 'busy', uncertain: state === 'unknown', processNames };
}

function processName(value) {
  if (typeof value !== 'string') return '';
  const name = value.split(/[/\\]/).at(-1).replace(/^-+|[\p{Cc}\p{Cf}]/gu, '').trim();
  return Array.from(name).slice(0, 80).join('');
}

function validProcessId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

async function readProcessSnapshot(platform) {
  const options = { encoding: 'utf8', maxBuffer: SNAPSHOT_LIMIT, timeout: ACTIVITY_TIMEOUT_MS, windowsHide: true };
  if (platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const executable = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (!path.win32.isAbsolute(executable)) throw new Error('Cannot locate the Windows process inspector');
    const { stdout } = await exec(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_SNAPSHOT], {
      ...options, env: { SystemRoot: systemRoot, WINDIR: systemRoot },
    });
    const rows = JSON.parse(stdout.replace(/^\uFEFF/, ''));
    return rows.map(({ ProcessId, ParentProcessId, Name }) => ({
      pid: ProcessId, parent: ParentProcessId, name: Name, exited: false,
    }));
  }
  const { stdout } = await exec('/bin/ps', ['-A', '-o', 'pid=,ppid=,stat=,comm='], { ...options, env: { LC_ALL: 'C' } });
  return stdout.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const [, pid, parent, state, name] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line) ?? [];
    return { pid: Number(pid), parent: Number(parent), name, exited: /^[ZXx]/.test(state) };
  });
}

let pendingSnapshot;
function sharedLocalSnapshot(platform) {
  // Close checks share an in-flight snapshot but never reuse an older result.
  pendingSnapshot ??= readProcessSnapshot(platform).finally(() => { pendingSnapshot = undefined; });
  return pendingSnapshot;
}

function snapshotActivity(pid, shellNames, rows, platform) {
  const processes = new Map();
  const children = new Map();
  for (const entry of rows) {
    // Windows includes a synthetic idle process with PID zero.
    if (entry.pid === 0 && platform === 'win32') continue;
    if (!validProcessId(entry.pid) || !Number.isSafeInteger(entry.parent) || entry.parent < 0
      || processes.has(entry.pid) || typeof entry.exited !== 'boolean') return terminalActivityResult();
    const name = processName(entry.name);
    if (!name) return terminalActivityResult();
    const item = { ...entry, name };
    processes.set(entry.pid, item);
    const siblings = children.get(entry.parent);
    if (siblings) siblings.push(item);
    else children.set(entry.parent, [item]);
  }
  const root = processes.get(pid);
  if (!root || root.exited) return terminalActivityResult();
  const knownShells = shellNames.map(name => processName(name).toLowerCase()).filter(Boolean);
  if (!knownShells.length) return terminalActivityResult();
  const names = new Set();
  if (!knownShells.includes(root.name.toLowerCase())) names.add(root.name);
  const visited = new Set([root.pid]);
  const parents = [root.pid];
  while (parents.length) {
    for (const child of children.get(parents.pop()) ?? []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      parents.push(child.pid);
      if (!child.exited && (platform !== 'win32' || !CONSOLE_HOSTS.has(child.name.toLowerCase()))) names.add(child.name);
    }
  }
  return terminalActivityResult(names.size ? 'busy' : 'idle', [...names].sort().slice(0, 8));
}

async function providerActivity(handle) {
  if (typeof handle?.inspectActivity !== 'function') return terminalActivityResult();
  let timer;
  try {
    const { state } = await Promise.race([
      handle.inspectActivity(),
      new Promise(resolve => { timer = setTimeout(resolve, ACTIVITY_TIMEOUT_MS, { state: 'unknown' }); }),
    ]);
    return terminalActivityResult(state === 'idle' || state === 'busy' ? state : 'unknown');
  } catch {
    return terminalActivityResult();
  } finally {
    clearTimeout(timer);
  }
}

export async function inspectBoardTerminalActivity(handle, shellNames, {
  platform = process.platform, readSnapshot = sharedLocalSnapshot,
} = {}) {
  // The runtime's local handle uses this identity to prevent PID reuse during
  // cleanup. Handles without equivalent local identity use their public API.
  const { inspector } = handle ?? {};
  if (handle?.running === true && handle.platform === platform && typeof inspector?.isAlive === 'function'
    && ['win32', 'linux', 'darwin'].includes(platform)) {
    try {
      // node-pty publishes the ConPTY shell PID after connecting. The DSH
      // wrapper may capture zero at construction, so consult the owned PTY.
      const lateWindowsPid = platform === 'win32' && handle.pid === 0 && handle.rootIdentity === undefined;
      const currentPid = () => lateWindowsPid ? handle.terminal?.pid : handle.pid;
      const pid = currentPid();
      if (validProcessId(pid)) {
        const identity = lateWindowsPid ? inspector.snapshot?.().tree(pid).find(member => member.pid === pid) : handle.rootIdentity;
        if (identity?.pid === pid && typeof identity.started === 'string' && identity.started) {
          const rows = await readSnapshot(platform);
          if (handle.running === true && currentPid() === pid && inspector.isAlive(identity) === true) {
            const activity = snapshotActivity(pid, shellNames, rows, platform);
            if (!activity.uncertain) return activity;
          }
        }
      }
    } catch {
      // Missing or incomplete native evidence must never imply idle.
    }
  }
  return providerActivity(handle);
}
