// Per-process vendor switches from PandaCode's providers/privacy.rs.
export const TELEMETRY_OPT_OUT_ENV = Object.freeze({
  DO_NOT_TRACK: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
  KIMI_DISABLE_TELEMETRY: 'true',
  GROK_TELEMETRY_ENABLED: 'false',
  GROK_TELEMETRY_TRACE_UPLOAD: 'false',
  DSH_TELEMETRY_DISABLED: '1',
  OPENCODE_DISABLE_SHARE: '1',
  PI_TELEMETRY: '0',
});

export function telemetryArguments(harness, args, off) {
  if (!off) return args;
  if (harness === 'codex') return ['-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', ...args];
  if (harness === 'muse' && args[0] === 'serve') {
    return ['serve', '-c', 'telemetry.enabled=false', ...args.slice(1)];
  }
  return args;
}
