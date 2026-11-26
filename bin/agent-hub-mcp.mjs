#!/usr/bin/env node
/**
 * MCP stdio bridge for external CLI architects.
 *
 * Claude Code / Codex speak one JSON-RPC message per line on stdio. The host
 * plugin runs the actual MCP server on localhost, so this bridge only forwards
 * each message and writes back the response. It never prints logs on stdout.
 */
import fs from 'node:fs';
import readline from 'node:readline';

const file = process.env.DSH_AGENT_HUB_MCP_FILE;
if (!file) {
  process.stderr.write('DSH_AGENT_HUB_MCP_FILE is not set\n');
  process.exit(2);
}
let info;
try {
  info = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (error) {
  process.stderr.write(`cannot read agent-hub MCP discovery file: ${error?.message ?? error}\n`);
  process.exit(2);
}
if (typeof info?.url !== 'string' || typeof info?.token !== 'string') {
  process.stderr.write('agent-hub MCP discovery file is invalid\n');
  process.exit(2);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();

async function forward(line) {
  const text = line.trim();
  if (text.length === 0) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })}\n`);
    return;
  }
  try {
    const response = await fetch(info.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-hub-token': info.token,
      },
      body: JSON.stringify(message),
    });
    if (response.status === 204 || response.status === 202) return;
    const body = await response.text();
    if (body.trim().length === 0) return;
    process.stdout.write(`${body.trim()}\n`);
  } catch (error) {
    const id = message && typeof message === 'object' && !Array.isArray(message) ? message.id ?? null : null;
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: `agent-hub MCP unavailable: ${error?.message ?? error}` } })}\n`);
  }
}

rl.on('line', (line) => {
  queue = queue.then(() => forward(line)).catch((error) => {
    process.stderr.write(`agent-hub MCP bridge error: ${error?.message ?? error}\n`);
  });
});

rl.on('close', () => {
  queue.finally(() => process.exit(0));
});
