import assert from 'node:assert/strict';
import { test } from 'node:test';
import { museNativeConsoleArgs } from '../src/native-console-muse.js';

const threadId = '01a16681-4036-7383-ab96-9dd8865524d8';

test('Muse resumes the saved thread using the TUI flags and selected reasoning', () => {
  assert.deepEqual(museNativeConsoleArgs({ threadId, model: 'muse-spark-1.3', effort: 'low', mode: 'plan', telemetryOff: true }), [
    'resume', threadId, '--approval-mode', 'untrusted', '--disable-write', '--disable-shell',
    '-c', 'telemetry.enabled=false', '--model', 'muse-spark-1.3', '--reasoning-effort', 'low',
  ]);
  assert.deepEqual(museNativeConsoleArgs({ threadId, model: 'default', mode: 'auto' }), [
    'resume', threadId, '--approval-mode', 'on-request',
  ]);
  assert.deepEqual(museNativeConsoleArgs({ threadId, mode: 'full' }), [
    'resume', threadId, '--approval-mode', 'never', '--disable-approval', '--disable-sandbox',
  ]);
});

test('Muse rejects arguments that cannot identify a safe native console launch', () => {
  assert.throws(() => museNativeConsoleArgs({ threadId: '--last' }), /cannot be resumed/i);
  assert.throws(() => museNativeConsoleArgs({ threadId: threadId + '\n' }), /cannot be resumed/i);
  assert.throws(() => museNativeConsoleArgs({ threadId, model: '--yolo' }), /invalid muse code console model/i);
  assert.throws(() => museNativeConsoleArgs({ threadId, effort: 'extra' }), /unsupported reasoning effort/i);
  assert.throws(() => museNativeConsoleArgs({ threadId, mode: 'unknown' }), /supported muse code permission mode/i);
});
