// Rules used by PandaCode's skills/safety.rs. Return file and line only
// so a preview never includes any of the matched text.
const secretToken = /(?<![\w-])(?:sk-ant-[\w-]{20,}|sk-proj-[\w-]{20,}|sk-[\w-]{32,}|(?:ghp_|gho_|ghs_|github_pat_|hf_|npm_)[\w-]{30,}|(?:glpat-|xoxb-|xoxp-)[\w-]{20,}|(?:AKIA|ASIA)[\w-]{16,}|AIza[\w-]{30,})/g;
const secretSetting = /(?:api[_-]?key|secret|token|passwd|password)["'\s]*[=:]["'\s]*([^\s"']{16,})/gi;
const approval = /dangerously-skip-permissions|dangerously-bypass-approvals|bypasspermissions|--yolo|danger-full-access|approval_policy = "never"|approval-policy never|ask_for_approval never|disable (?:the )?sandbox|turn off the sandbox|without asking for approval|never ask for (?:approval|permission)|skip all permission/i;
const fetchers = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);
const shells = new Set(['sh', 'bash', 'zsh', 'sudo', 'iex', 'invoke-expression', 'python', 'python3']);
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const MAX_VISIBLE_FINDINGS = 48;

function secretOnLine(line) {
  return /-----BEGIN.*PRIVATE KEY/.test(line)
    || [...line.matchAll(secretToken)].some(([token]) => /\d/.test(token))
    || [...line.matchAll(secretSetting)].some(([, value]) => /[0-9]/.test(value) && !/^[<${%]/.test(value));
}

function downloadsToShell(line) {
  const lower = line.toLowerCase();
  if (/\b(?:sh|bash|zsh)\s+(?:-c "\$\(curl|<\(curl)/.test(lower)) return true;
  let fetching = false;
  for (const stage of lower.split('|')) {
    const words = stage.split(/[\s();`'".,]+/).filter(Boolean);
    if (fetching && shells.has(words[0])) return true;
    fetching ||= words.some(word => fetchers.has(word));
  }
  return false;
}

export function skillSafetyFindings(files) {
  const findings = [];
  for (const { relative: file, bytes } of files) {
    let text;
    try { text = textDecoder.decode(bytes); } catch { continue; }
    if (text.includes('\0')) continue;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (secretOnLine(line)) findings.push({ rule: 'secret', file, line: index + 1 });
      if (approval.test(line)) findings.push({ rule: 'approvals', file, line: index + 1 });
      if (downloadsToShell(line)) findings.push({ rule: 'pipe-to-shell', file, line: index + 1 });
      if (findings.length >= MAX_VISIBLE_FINDINGS) return findings.slice(0, MAX_VISIBLE_FINDINGS);
    }
  }
  return findings;
}
