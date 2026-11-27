import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { memoryUsage } from 'node:process';

const DATABASES = [
  'architect-drafts.sqlite',
  'moodboard-attachments.sqlite',
  'moodboards.sqlite',
  'turn-changes.sqlite',
  'visual-progress.sqlite',
];

async function fileBytes(file) {
  try {
    const info = await lstat(file);
    return info.isFile() ? info.size : null;
  } catch (error) {
    return error.code === 'ENOENT' ? 0 : null;
  }
}

/** Sample the server process and the plugin's own stores without reading their contents. */
export async function readResourceUsage({ stateFile, stateDir, agents, workers, boardTerminal }) {
  const files = new Set([stateFile, ...DATABASES.flatMap(name => [
    path.join(stateDir, name),
    path.join(stateDir, name + '-wal'),
  ])]);
  const sizes = await Promise.all([...files].map(fileBytes));
  const liveAgents = agents?.list?.();
  return {
    sampledAt: Date.now(),
    backendMemoryBytes: memoryUsage.rss(),
    activeSessions: Array.isArray(liveAgents) ? liveAgents.filter(agent => agent.status === 'running').length : null,
    activeWorkers: workers?.activeCount?.() ?? null,
    boardTerminals: boardTerminal?.openCount?.() ?? null,
    pluginStorageBytes: sizes.includes(null) ? null : sizes.reduce((total, size) => total + size, 0),
  };
}
