import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { childEnvValue } from './child-env.js';

const run = promisify(execFile);
const MAX_SERVICES = 512;
const PROBE_OPTIONS = { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 5000, windowsHide: true };
const WINDOWS_LISTENERS = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()',
  '$listeners = @(Get-NetTCPConnection -State Listen | Sort-Object LocalPort,LocalAddress,OwningProcess |',
  `  Select-Object -First ${MAX_SERVICES + 1} | ForEach-Object {`,
  '    $owner = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue',
  "    $name = if ($owner) { $owner.ProcessName } else { 'Process ' + $_.OwningProcess }",
  '    @{ address = $_.LocalAddress; port = $_.LocalPort; process = $name }',
  '  })',
  'ConvertTo-Json -InputObject $listeners -Compress',
].join('\n');

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function unavailable() {
  return failure('LOCAL_SERVICES_UNAVAILABLE', '无法读取本机监听端口，请刷新重试。');
}

function unsupported() {
  return failure('LOCAL_SERVICES_UNSUPPORTED', '当前系统没有可用的本地服务发现工具。');
}

function loopback(address, family) {
  if (address === '*') return { host: family === 6 ? '::1' : '127.0.0.1', explicit: false };
  const version = isIP(address);
  if (version === 4) {
    if (address === '0.0.0.0') return { host: '127.0.0.1', explicit: false };
    return address.startsWith('127.') ? { host: address, explicit: true } : null;
  }
  if (version !== 6 || address.includes('%')) return null;
  // Normalize fully expanded and IPv4-mapped IPv6 addresses before checking the range.
  const normalized = new URL(`http://[${address}]`).hostname.slice(1, -1);
  if (normalized === '::') return { host: '::1', explicit: false };
  return normalized === '::1' || /^::ffff:7f[\da-f]{2}:[\da-f]{1,4}$/.test(normalized)
    ? { host: normalized, explicit: true } : null;
}

function compare(left, right) {
  return Number(left.host !== '127.0.0.1') - Number(right.host !== '127.0.0.1')
    || Number(left.host !== '::1') - Number(right.host !== '::1')
    || Number(!left.explicit) - Number(!right.explicit)
    || Number(!left.process) - Number(!right.process)
    || (left.host < right.host ? -1 : left.host > right.host ? 1 : 0)
    || (left.process < right.process ? -1 : left.process > right.process ? 1 : 0);
}

function inventory(listeners, truncated = false) {
  const byPort = new Map();
  for (const { address, port, process, family } of listeners) {
    if (typeof address !== 'string' || address.length > 128 || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    const target = loopback(address, family);
    if (!target) continue;
    const name = typeof process === 'string'
      ? Array.from(process.split(/[/\\]/).at(-1).replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 128).join('')
      : '';
    const candidate = { ...target, process: name };
    const previous = byPort.get(port);
    if (!previous || compare(candidate, previous) < 0) byPort.set(port, candidate);
  }
  const services = [...byPort].sort(([left], [right]) => left - right).slice(0, MAX_SERVICES)
    .map(([port, { host, process }]) => ({
      port,
      process: process || '本地进程',
      url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    }));
  return { services, truncated: truncated || byPort.size > MAX_SERVICES };
}

function endpoint(value) {
  const separator = value.lastIndexOf(':');
  if (separator < 0 || !/^\d+$/.test(value.slice(separator + 1))) return null;
  const address = value.slice(0, separator).replace(/^\[(.*)\]$/, '$1');
  return { address, port: Number(value.slice(separator + 1)) };
}

function windowsInventory(stdout) {
  const rows = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows)) throw unavailable();
  return inventory(rows.slice(0, MAX_SERVICES).filter(row => row && typeof row === 'object'), rows.length > MAX_SERVICES);
}

function lsofListeners(stdout) {
  const listeners = [];
  let process = '';
  let validProcess = false;
  let socket;
  function finishSocket() {
    if (socket?.family && socket.tcp && socket.listening && socket.endpoint) {
      listeners.push({ ...socket.endpoint, family: socket.family, process });
    }
    socket = undefined;
  }
  for (const field of stdout.split('\0')) {
    const record = field.replace(/^[\r\n]+/, '');
    const kind = record[0];
    const value = record.slice(1);
    if (kind === 'p') {
      finishSocket();
      validProcess = /^[1-9]\d*$/.test(value);
      process = '';
    } else if (kind === 'c' && validProcess && !socket) {
      process = value;
    } else if (kind === 'f') {
      finishSocket();
      if (validProcess && /^\d+$/.test(value)) socket = {};
    } else if (socket) {
      if (kind === 't' && (value === 'IPv4' || value === 'IPv6')) socket.family = Number(value.at(-1));
      if (kind === 'P') socket.tcp = value === 'TCP';
      if (kind === 'T' && value.startsWith('ST=')) socket.listening = value === 'ST=LISTEN';
      if (kind === 'n') socket.endpoint = endpoint(value);
    }
  }
  finishSocket();
  return listeners;
}

function ssListeners(stdout, family) {
  const listeners = [];
  for (const line of stdout.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/, 5);
    if (fields[0] !== 'LISTEN' || !fields[3]) continue;
    const address = endpoint(fields[3]);
    if (!address) continue;
    const process = /users:\(\("([^"]+)"/.exec(line)?.[1];
    listeners.push({ ...address, process, family });
  }
  return listeners;
}

async function findTool(name) {
  for (const directory of ['/usr/sbin', '/usr/bin', '/sbin', '/bin']) {
    const executable = `${directory}/${name}`;
    try {
      await access(executable, constants.X_OK);
      return executable;
    } catch { /* Try the next standard system path. */ }
  }
  return null;
}

/** Read the operating system's socket table. Candidate URLs are never contacted here. */
export async function listLocalServices({ platform = process.platform, env = process.env, signal, execute = run, find = findTool } = {}) {
  signal?.throwIfAborted();
  const options = { ...PROBE_OPTIONS, cwd: os.tmpdir(), signal };
  try {
    if (platform === 'win32') {
      const systemRoot = childEnvValue(env, 'SystemRoot', platform) || 'C:\\Windows';
      if (!path.win32.isAbsolute(systemRoot)) throw unsupported();
      const executable = path.win32.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
      const { stdout } = await execute(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_LISTENERS], {
        // PowerShell can spend several seconds loading NetTCPIP on first use.
        ...options, timeout: 12_000, env: { SystemRoot: systemRoot, WINDIR: systemRoot },
      });
      return windowsInventory(stdout);
    }
    if (platform !== 'linux' && platform !== 'darwin') throw unsupported();
    const lsof = await find('lsof');
    signal?.throwIfAborted();
    const unix = { ...options, env: { LC_ALL: 'C' } };
    if (lsof) {
      try {
        const { stdout } = await execute(lsof, ['-nP', '-iTCP', '-sTCP:LISTEN', '-F0pcfPtTn'], unix);
        return inventory(lsofListeners(stdout));
      } catch (error) {
        if (error.code === 1 && !error.stdout?.trim() && !error.stderr?.trim()) return inventory([]);
        throw error;
      }
    }
    const ss = platform === 'linux' && await find('ss');
    if (!ss) throw unsupported();
    const listeners = await Promise.all([4, 6].map(async family => {
      const { stdout } = await execute(ss, [`-${family}`, '-H', '-ltnp'], unix);
      return ssListeners(stdout, family);
    }));
    return inventory(listeners.flat());
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code === 'LOCAL_SERVICES_UNSUPPORTED' || error?.code === 'ENOENT') throw unsupported();
    throw unavailable();
  }
}
