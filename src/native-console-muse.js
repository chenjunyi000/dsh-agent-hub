import { sandboxArgs, validEffort } from './muse-driver.js';

const APPROVAL = new Map([
  ['plan', 'untrusted'],
  ['ask', 'untrusted'],
  ['review', 'untrusted'],
  ['auto', 'on-request'],
  ['full', 'never'],
]);

/** PandaCode terminal.rs::harness_arguments for the Muse console. */
export function museNativeConsoleArgs({ threadId, fresh = false, model, effort, mode = 'plan', telemetryOff = false } = {}) {
  if (typeof fresh !== 'boolean' || (fresh && threadId != null)) throw new Error('Invalid fresh console session.');
  if (!fresh && (typeof threadId !== 'string' || threadId.length > 160
    || !/^[A-Za-z0-9]/.test(threadId) || /[^A-Za-z0-9_-]/.test(threadId))) {
    throw new Error('This Muse Code session cannot be resumed in a console.');
  }
  if (model != null && (typeof model !== 'string' || Buffer.byteLength(model) > 200 || /\p{Cc}/u.test(model) || model.startsWith('-'))) {
    throw new Error('Invalid Muse Code console model.');
  }
  if (effort != null && !validEffort(effort)) throw new Error('Unsupported reasoning effort for Muse Code.');
  const approval = APPROVAL.get(mode);
  if (!approval) throw new Error('Choose a supported Muse Code permission mode.');

  const args = fresh ? [] : ['resume', threadId];
  args.push('--approval-mode', approval);
  if (mode === 'full') args.push('--disable-approval');
  args.push(...sandboxArgs(mode));
  if (telemetryOff) args.push('-c', 'telemetry.enabled=false');
  if (model && model !== 'default') args.push('--model', model);
  if (effort) args.push('--reasoning-effort', effort);
  return args;
}
