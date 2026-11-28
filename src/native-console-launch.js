import path from 'node:path';
import { ACP_LAUNCH, acpMode, grokPermissionMode, opencodeConfiguration } from './acp-harnesses.js';
import { getAgent } from './catalog.js';
import { childEnvValue, mergeChildEnv, removeChildEnv } from './child-env.js';
import { CLAUDE_FAMILIES, MIMO_KEY_ENV } from './claude-family.js';
import { codexPermissions } from './codex-appserver-driver.js';
import { launchEnv, resolveCommandPath } from './detect.js';
import { telemetryArguments } from './harness-privacy.js';
import { diskIo, resolveLaunch } from './launch.js';
import { copilotNativeConsoleArgs, verifyCopilotConsole } from './native-console-copilot.js';
import { museNativeConsoleArgs } from './native-console-muse.js';
import { verifyFreshHermesConsole, verifyHermesConsolePolicy } from './native-console-hermes.js';

export const FRESH_NATIVE_CONSOLE_HARNESSES = Object.freeze([
  'codex', 'claude', ...CLAUDE_FAMILIES, 'kimi', 'opencode', 'pi', 'omp', 'muse', 'grok', 'cline', 'hermes', 'github-copilot',
]);
export const NATIVE_CONSOLE_HARNESSES = FRESH_NATIVE_CONSOLE_HARNESSES;
const RESUME_FLAG = new Map([
  ['codex', 'resume'], ['claude', '--resume'], ['omp', '--resume'], ['grok', '--resume'], ['cline', '--id'],
  ['hermes', '--resume'],
]);
const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const PI_EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const HARNESS_CREDENTIALS = new Map([
  ['codex', ['OPENAI_API_KEY', 'CODEX_API_KEY']],
  ['claude', ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']],
  ['kimi', ['KIMI_API_KEY']],
  ['opencode', ['OPENCODE_API_KEY']],
  ['muse', ['META_API_KEY']],
  ['grok', ['XAI_API_KEY', 'GROK_CODE_XAI_API_KEY']],
  ['cline', ['CLINE_API_KEY']],
  ['github-copilot', ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_PROVIDER_API_KEY',
    'COPILOT_PROVIDER_API_KEY_COMMAND', 'COPILOT_PROVIDER_BEARER_TOKEN', 'COPILOT_PROVIDER_HEADERS']],
]);
const MODEL_CREDENTIALS = new Map([
  ['anthropic', ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']],
  ['deepseek', ['DEEPSEEK_API_KEY']],
  ['google', ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']],
  ['groq', ['GROQ_API_KEY']],
  ['mistral', ['MISTRAL_API_KEY']],
  ['openai', ['OPENAI_API_KEY']],
  ['openrouter', ['OPENROUTER_API_KEY']],
  ['xai', ['XAI_API_KEY']],
]);

/** `terminal.rs::harness_arguments`, using the active DSH sandbox and optional native thread. */
export async function resolveNativeConsoleLaunch({
  harness = 'codex',
  threadId,
  fresh = false,
  model,
  effort,
  sandbox,
  cwd,
  command = null,
  env = null,
  envRemove = [],
  familyLaunch = null,
  editorMcpFingerprint,
  telemetryOff = false,
  baseEnv = process.env,
  platform = process.platform,
  io = diskIo,
  runCopilotCommand,
} = {}) {
  if (!NATIVE_CONSOLE_HARNESSES.includes(harness)) throw new Error('Choose a supported coding harness.');
  const agent = getAgent(harness);
  const family = CLAUDE_FAMILIES.includes(harness);
  const claude = harness === 'claude' || family;
  const pi = harness === 'pi' || harness === 'omp';
  const muse = harness === 'muse';
  const hermes = harness === 'hermes';
  const copilot = harness === 'github-copilot';
  if (typeof fresh !== 'boolean' || (fresh && (!FRESH_NATIVE_CONSOLE_HARNESSES.includes(harness) || threadId != null))) {
    throw new Error('Invalid fresh console session.');
  }
  if (!fresh && (typeof threadId !== 'string' || threadId.length > 160 || !/^[A-Za-z0-9]/.test(threadId)
    || /[^A-Za-z0-9_-]/.test(threadId))) {
    throw new Error(`This ${agent.name} session cannot be resumed in a console.`);
  }
  if (model != null && (typeof model !== 'string' || Buffer.byteLength(model) > 200 || /\p{Cc}/u.test(model)
    || (harness !== 'codex' && model.startsWith('-')))) {
    throw new Error('Invalid harness console model.');
  }
  if (effort != null && !(claude ? CLAUDE_EFFORTS.has(effort) : pi ? PI_EFFORTS.has(effort)
    : harness === 'cline' ? ACP_LAUNCH.cline.efforts.includes(effort)
    : typeof effort === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(effort))) {
    throw new Error('Unsupported reasoning effort for this provider.');
  }
  if (family && !familyLaunch) throw new Error(`Configure ${agent.name} credentials before opening its console.`);
  const mode = acpMode(sandbox);
  // Oh My Pi lacks `--session` in its CLI. Use its resume flag as in
  // PandaCode's Pi driver and the plugin's RPC launch.
  const args = muse ? museNativeConsoleArgs({ threadId, fresh, model, effort, mode, telemetryOff })
    : copilot ? copilotNativeConsoleArgs({ threadId, fresh, model, effort, sandbox })
    : fresh ? [] : [RESUME_FLAG.get(claude ? 'claude' : harness) ?? '--session', threadId];
  if (harness === 'codex') {
    const permission = codexPermissions(mode === 'auto' ? 'ask' : mode, { turn: false });
    args.push('--sandbox', permission.sandbox, '--ask-for-approval', permission.approvalPolicy);
  } else if (claude) {
    args.push('--permission-mode', mode === 'plan' ? 'plan' : mode === 'full' ? 'bypassPermissions' : 'acceptEdits');
    if (mode === 'full') args.push('--allow-dangerously-skip-permissions');
  } else if (harness === 'opencode') {
    args.push('--agent', mode === 'plan' ? 'plan' : 'build');
  } else if (harness === 'kimi') {
    args.push(mode === 'plan' ? '--plan' : mode === 'full' ? '--auto' : '--yolo');
  } else if (harness === 'grok') {
    args.push('--no-auto-update', '--permission-mode', mode === 'plan' ? 'plan' : grokPermissionMode(mode));
  } else if (harness === 'cline') {
    args.push('-i');
    if (mode === 'plan') args.push('--plan');
    args.push('--auto-approve', mode === 'full' ? 'true' : 'false');
  } else if (hermes) {
    args.push('--no-restore-cwd');
    if (fresh) args.push('--yolo', '--in', cwd);
  } else if (pi && mode !== 'full') {
    throw new Error('Pi and Oh My Pi consoles require Full access. Use task chat for approval modes.');
  }
  const selectedModel = model && model !== 'default' ? model : family ? familyLaunch.defaultModel : null;
  if (selectedModel && !muse && !copilot && (!hermes || fresh)) {
    if (harness === 'codex') args.push(`--model=${selectedModel}`);
    else args.push('--model', selectedModel);
  }
  if (effort && harness === 'codex') args.push('--config', `model_reasoning_effort="${effort}"`);
  else if (effort && claude) args.push('--effort', effort);
  else if (effort && (pi || harness === 'cline')) args.push('--thinking', effort);
  else if (effort && harness === 'grok') args.push('--reasoning-effort', effort);
  // Oh My Pi can persist a stricter approval policy. The host already required
  // Full access above, so apply it just as the RPC driver does for that mode.
  if (harness === 'omp') args.push('--approval-mode', 'yolo');
  if (family) args.push(...familyLaunch.args);

  // The host PTY scrubs credentials. Restore only keys for the selected
  // harness/model plus the explicitly configured connection variables.
  const modelProvider = selectedModel?.includes('/') ? selectedModel.split('/', 1)[0] : '';
  const modelKeys = harness === 'opencode' || pi ? MODEL_CREDENTIALS.get(modelProvider) : null;
  const names = [...(HARNESS_CREDENTIALS.get(harness) ?? []), ...(modelKeys ?? [])];
  const credentials = Object.fromEntries(names.flatMap((name) => {
    const value = childEnvValue(baseEnv, name, platform);
    return typeof value === 'string' && value.length > 0 ? [[name, value]] : [];
  }));
  const remove = [...envRemove, ...(claude ? ['CLAUDECODE'] : []),
    ...(family ? [...familyLaunch.envRemove, MIMO_KEY_ENV] : []),
    ...(copilot ? ['COPILOT_ALLOW_ALL', 'COPILOT_ASSISTED_APPROVAL'] : []),
    ...(harness === 'opencode' ? ['OPENCODE_PERMISSION'] : [])];
  const removed = Object.fromEntries(remove.map((name) => [name, undefined]));
  let explicitEnv = mergeChildEnv(platform, credentials, env, family ? familyLaunch.env : null, removed);
  if (harness === 'opencode') {
    const inherited = childEnvValue(mergeChildEnv(platform, baseEnv, explicitEnv), 'OPENCODE_CONFIG_CONTENT', platform);
    explicitEnv = mergeChildEnv(platform, explicitEnv, { OPENCODE_CONFIG_CONTENT: opencodeConfiguration(mode, inherited) });
  }
  const lookupEnv = mergeChildEnv(platform, baseEnv, explicitEnv);
  for (const [name, value] of Object.entries(explicitEnv)) {
    if (value === undefined) removeChildEnv(lookupEnv, name, platform);
  }

  const paths = platform === 'win32' ? path.win32 : path.posix;
  const resolved = await resolveCommandPath(command ?? agent.command, {
    env: lookupEnv, platform,
    isFile: (file, { executable } = {}) => io.isFile(file) && (!executable || ((io.mode(file) ?? 0) & 0o111) !== 0),
  });
  if (!resolved || !paths.isAbsolute(resolved)) throw new Error(`Install ${agent.name} before opening its console.`);
  const target = resolveLaunch(resolved, { platform, env: lookupEnv, io });
  if (target?.error) throw new Error(target.error);
  if (!target || (platform === 'win32' && !/\.(exe|com)$/i.test(target.command))) {
    throw new Error(`Choose a native ${agent.name} executable or a supported npm launcher.`);
  }
  let hermesEditor;
  if (hermes) {
    if ([resolved, target.command, ...target.args].some(file => paths.parse(file).name.toLowerCase() === 'hermes-acp')) {
      throw new Error('当前 Hermes ACP 程序没有交互终端。请使用同一配置的 Hermes CLI。');
    }
    const policy = { cwd, sandbox, env: lookupEnv, platform };
    const { home, hasEditorMcp } = fresh ? verifyFreshHermesConsole(policy) : await verifyHermesConsolePolicy({
      ...policy,
      threadId, model, effort, editorMcpFingerprint,
    });
    explicitEnv = mergeChildEnv(platform, explicitEnv, { HERMES_HOME: home });
    if (hasEditorMcp) hermesEditor = { command: resolved };
  }
  if (copilot) {
    const { home } = await verifyCopilotConsole({ target, cwd, fresh, threadId, sandbox,
      env: launchEnv(target, lookupEnv, platform), platform, io, runCommand: runCopilotCommand,
    });
    explicitEnv = mergeChildEnv(platform, explicitEnv, { COPILOT_HOME: home });
  }

  return {
    argv: [target.command, ...target.args, ...telemetryArguments(harness, args, telemetryOff)],
    env: launchEnv(target, explicitEnv, platform),
    ...(hermesEditor ? { hermesEditor } : {}),
  };
}

export function resolveNativeCodexLaunch(options) {
  return resolveNativeConsoleLaunch({ ...options, harness: 'codex' });
}
