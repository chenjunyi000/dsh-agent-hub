/**
 * The external coding-agent CLIs this plugin knows about.
 *
 * This is intentionally data, not behavior: detection, headless invocation and
 * updates are driven from these rows. `adapter: null` means "detect and display
 * only" until a verified headless form exists for that product. `adapter` names
 * either a verified headless form (`src/adapters.js`) or, for a harness whose
 * turn runs through a request/response protocol driver, the harness itself
 * (`src/protocol-harnesses.js`); `team` says it may run as a worker.
 *
 * The ids follow PandaCode's provider vocabulary (src-tauri/src/providers.rs) so
 * teams, settings and documentation stay familiar.
 *
 * `models` is intentionally just `['default']`: PandaCode never hardcodes a
 * release list — every provider's real catalog comes from
 * `providers.rs::list_models` at runtime (Claude's `initialize` control
 * response, Codex's app-server `model/list`, `opencode models`, or the
 * provider's `/models` endpoint). The live rows are cached in
 * store.modelCatalog by src/model-discovery.js and are what the pickers show.
 */

/* ------------------------------------------------------- capability matrix */

/**
 * Per-provider capability matrix — a direct port of PandaCode's own feature
 * truth (`src-tauri/src/providers.rs` and the per-provider modules it names).
 *
 * Every value is one of three states, and the distinction is the point:
 *
 *   true   the source states support unconditionally: a fixed flag, argument,
 *          environment variable or protocol request is emitted for that
 *          provider, with no probe of the installed CLI in between.
 *   false  the source states a refusal: the provider is excluded from the
 *          branch that would emit it.
 *   null   the source decides at run time from what the installed CLI
 *          advertises (ACP `initialize` capabilities, advertised session
 *          modes, protocol negotiation, per-model capability flags), so no
 *          answer exists before the CLI is launched. Never guess these.
 *
 * `effortLevels` is the level list the source will accept, or null when the
 * levels come from the model catalog at run time.
 *
 * Feature keys:
 *   headless           the harness runs a turn with no TTY (a pipe protocol)
 *   resume             a saved native session can be resumed
 *   planMode           the source always provides Plan semantics
 *   planModeNative     the CLI has its own read-only plan mode
 *   effort             a reasoning-effort selection can be applied
 *   images             screenshot attachments become image blocks
 *   mcp                PandaCode's per-run MCP server can be attached
 *   fullAccess        a Full access / sandbox-bypass mode exists
 *   review             an agent-reviewed (auto) approval mode exists
 *   systemInstructions fixed instructions ride in an appended system prompt
 *   catalogEfforts     the catalog reports per-model effort variants
 */

/** `providers.rs:548-551` — the Claude-family levels, in UI order. */
const CLAUDE_EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
/** `providers.rs:563` — Pi/Oh My Pi thinking levels (`--thinking`). */
const PI_EFFORT_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);

/**
 * The values every provider shares, so each row below lists only what differs.
 * Citations that apply to a whole column live here.
 */
const CAPABILITY_DEFAULTS = Object.freeze({
  // `providers.rs:3342-3364` runs every listed provider in a pipe
  // (`run_inner`); none of them is given a TTY, so headless is a property of
  // the integration, not of an option.
  headless: true,
  // `providers/acp.rs:319-326`: an ACP resume uses the advertised
  // `session/resume` or `session/load` and refuses to silently start fresh.
  resume: null,
  // `providers.rs:1395-1399` + `providers/acp.rs:805-807`: when a harness
  // advertises no plan mode PandaCode keeps the task read-only itself (prompt
  // prefix plus declined permission requests) instead of widening access, so
  // Plan semantics exist for every provider.
  planMode: true,
  // Whether that mode is the CLI's own is decided by advertised session modes.
  planModeNative: null,
  // `providers.rs:545-571` accepts an effort for every provider except `muse`
  // without a catalog (see the row).
  effort: true,
  effortLevels: null,
  // `providers/attachments.rs:53-69` builds an image block per provider.
  images: true,
  // `providers/mcp_host.rs:134` is attached per provider in
  // `providers.rs:3519-3536`.
  mcp: true,
  fullAccess: null,
  // `providers.rs:126-131`: only the Claude family has agent-reviewed
  // approvals; every other provider fails a `review` mode.
  review: false,
  // `providers.rs:134-136`: only Claude, GLM, MiMo, Pi and Oh My Pi take
  // `--append-system-prompt`.
  systemInstructions: false,
  catalogEfforts: true,
});

const CAPABILITY_ROWS = Object.freeze({
  claude: Object.freeze({
    // `providers.rs:3295-3297` appends `--resume=<id>` to every run.
    resume: true,
    // `providers.rs:3273` maps Plan to `--permission-mode plan`.
    planModeNative: true,
    // `providers.rs:3292-3293` appends `--effort <level>`.
    effortLevels: CLAUDE_EFFORT_LEVELS,
    // `providers.rs:3280-3282` adds `--allow-dangerously-skip-permissions`.
    fullAccess: true,
    review: true,
    systemInstructions: true,
  }),
  codex: Object.freeze({
    // `providers.rs:4304-4327` sends `thread/resume` for a saved thread.
    resume: true,
    // `providers.rs:1616` — Plan is the `read-only` sandbox policy.
    planModeNative: true,
    // `providers.rs:1073-1098`: effort IDs come from the app-server catalog.
    fullAccess: true, // `providers.rs:1618` — `danger-full-access`.
  }),
  kimi: Object.freeze({
    // `providers.rs:2367-2384`: resume follows the advertised
    // `agentCapabilities.sessionCapabilities.resume`; without it the run fails.
    resume: null,
    // `Protocol::kimi` `wanted`: Full access is Kimi's `auto` engine mode
    // (unattended execution including sensitive operations). The driver
    // refuses the run when the session does not advertise it.
    fullAccess: true,
  }),
  minimax: Object.freeze({
    // `mcode acp` advertises ACP Plan beside Default and supports native resume.
    // Image input is negotiated by the driver for the installed CLI version.
    resume: true,
    planModeNative: true,
    // Full access is the `permissionMode` config option at
    // `bypassPermissions`; the driver fails the run when mcode does not
    // advertise that option or value instead of leaving the CLI's own config.
    fullAccess: true,
  }),
  opencode: Object.freeze({
    // `providers/acp.rs:119-146` writes the mode policy and `agent.plan` into
    // OPENCODE_CONFIG_CONTENT, so Plan/Full exist without server modes.
    planModeNative: true,
    fullAccess: true, // `providers/acp.rs:121` — `{"*":"allow"}`.
  }),
  glm: Object.freeze({
    // GLM and MiMo are Claude Code relays: `providers.rs:3262` falls through to
    // the Claude argv branch for any provider it does not match.
    resume: true,
    planModeNative: true,
    effortLevels: CLAUDE_EFFORT_LEVELS,
    fullAccess: true,
    review: true,
    systemInstructions: true,
  }),
  antigravity: Object.freeze({
    // Antigravity exposes generic ACP session modes, but none is verified as
    // a native permission-bypass mode. Keep fullAccess unknown rather than
    // claiming native Full access.
  }),
  grok: Object.freeze({
    // `providers/acp.rs:29-31` names Grok Build among the harnesses with no
    // read-only session mode: plan mode is the prompt prefix plus declines.
    planModeNative: false,
    fullAccess: true, // `providers/acp.rs:57-60` — bypassPermissions + --always-approve.
  }),
  mimo: Object.freeze({
    resume: true,
    planModeNative: true,
    effortLevels: CLAUDE_EFFORT_LEVELS,
    fullAccess: true,
    review: true,
    systemInstructions: true,
  }),
  pi: Object.freeze({
    // `providers/pi.rs:50-55` passes `--session-id`.
    resume: true,
    // `providers/pi-extension.mjs:49` blocks tools in Plan; the CLI has no mode.
    planModeNative: false,
    effortLevels: PI_EFFORT_LEVELS,
    // `providers/pi.rs:60-63`: the bridge extension is the only approval gate.
    fullAccess: true,
    systemInstructions: true,
  }),
  deepseek: Object.freeze({
    // `providers/acp.rs:29-31` — no read-only session mode; the sandbox env
    // (`providers/deepseek.rs:33-38`) carries Standard/Plan/Full instead.
    planModeNative: false,
    fullAccess: true, // `providers/deepseek.rs:36` — `danger-full-access`.
  }),
  commandcode: Object.freeze({
    // `commandcode.rs::mode_id`: Full access is its `bypass` ACP mode. The
    // mode is the approval policy, so a build that does not advertise it
    // fails the run instead of widening access.
    fullAccess: true,
  }),
  cline: Object.freeze({
    // `providers/acp.rs:693-695`: Cline has Plan and Act.
    planModeNative: true,
    // `cline.rs::configure`: Full access launches with `--auto-approve true`;
    // every other mode launches with `false`, so approvals stay on the wire.
    fullAccess: true,
  }),
  kilo: Object.freeze({
    // `providers/kilo.rs:7-9` maps Plan to its `plan` mode.
    planModeNative: true,
    fullAccess: true, // `providers/kilo.rs:18` — `{"*":"allow"}`.
  }),
  omp: Object.freeze({
    // `providers/pi.rs:53-55` resumes with its own `--resume` flag.
    resume: true,
    planModeNative: false,
    effortLevels: PI_EFFORT_LEVELS,
    fullAccess: true, // `providers/pi.rs:60-62` — `--approval-mode yolo`.
    systemInstructions: true,
  }),
  'github-copilot': Object.freeze({
    // Full access is the `#agent` session mode plus its Allow All setting at
    // `on` (`acp_copilot_permissions`); both are required and a missing one
    // fails the run.
    fullAccess: true,
  }),
  muse: Object.freeze({
    // `providers/muse.rs:345-366` always sends `session/resume` for a saved id.
    resume: true,
    planModeNative: true,
    fullAccess: true, // `docs/providers.md:1162-1163` — allowAll, --disable-sandbox.
  }),
  devin: Object.freeze({
    // `devin.rs::mode_id`: Full access is Devin's `bypass` mode. The mode is
    // the approval policy, so a missing one fails the run (`/bypass` stays a
    // hidden command: the transcript must not widen approvals).
    fullAccess: true,
  }),
  zcode: Object.freeze({
    // `providers/zcode.rs:318-319` always sends `session/resume`.
    resume: true,
    planModeNative: true,
    fullAccess: true, // `docs/agent-reference.md:72` — Full is its `yolo` mode.
    // `providers/attachments.rs:66-68`: ZCode has no image block and refuses.
    images: false,
    // `providers.rs:3533-3536`: ZCode bridging drops the MCP server on purpose.
    mcp: false,
  }),
  hermes: Object.freeze({
    // `providers/acp.rs:29-31` — plan mode is the read-only policy.
    planModeNative: false,
    // `hermes.rs::configure`: Full access launches with `HERMES_YOLO_MODE=1`,
    // and the driver asks for its `dont_ask` session mode; the environment
    // variable carries the enforcement even when modes are not re-advertised
    // on a resumed session.
    fullAccess: true,
  }),
  // Harbor Agent is a catalog-only row this plugin detects: PandaCode's
  // `providers.rs:100-119` roster does not contain it, so the source states
  // nothing and every feature stays unknown rather than being invented.
  harbor: Object.freeze({
    headless: null,
    resume: null,
    planMode: null,
    planModeNative: null,
    effort: null,
    effortLevels: null,
    images: null,
    mcp: null,
    fullAccess: null,
    review: null,
    systemInstructions: null,
    catalogEfforts: null,
  }),
});

/**
 * Features whose truth depends on the installed CLI's version.
 *
 * The source has exactly one such gate in the run path, and the value is the
 * first version on the supported side of it.
 */
export const FEATURE_VERSION_GATES = Object.freeze({
  // `providers.rs:879-897`: only OpenCode 2 and newer answer
  // `--standalone api model.list`, whose variants carry each model's efforts;
  // 1.x has no `api` subcommand and lists bare IDs instead.
  opencode: Object.freeze({ catalogEfforts: '2.0.0' }),
});

/** Every feature key `capabilitiesOf()` reports, in a stable order. */
export const CAPABILITY_FEATURES = Object.freeze([
  'headless',
  'resume',
  'planMode',
  'planModeNative',
  'effort',
  'effortLevels',
  'images',
  'mcp',
  'fullAccess',
  'review',
  'systemInstructions',
  'catalogEfforts',
]);

/** Numeric semver `>=`; an unparsable side never blocks (the gate stays open). */
function versionAtLeast(version, minimum) {
  const left = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  const right = /^(\d+)\.(\d+)\.(\d+)/.exec(String(minimum ?? '').trim());
  if (!left || !right) return true;
  for (let index = 1; index <= 3; index += 1) {
    const a = Number(left[index]);
    const b = Number(right[index]);
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * Executable/adapter names that differ from the PandaCode provider id.
 * `capabilitiesOf()` answers them too, before the alias table below exists.
 */
const MATRIX_ALIASES = Object.freeze({ dsh: 'deepseek' });

/**
 * capabilitiesOf(idOrEntry, { version }) → the matrix row for a provider.
 *
 * `version` is the installed CLI version from detection. A gated feature is
 * closed below its gate and open at or above it; with no version the row is
 * answered exactly as the source states it (the gate cannot be evaluated
 * before the CLI is found, and detect.js always passes the probed version).
 */
export function capabilitiesOf(value, { version = null } = {}) {
  const raw = typeof value === 'string' ? value : value?.id;
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  const name = raw.trim().toLowerCase();
  const key = MATRIX_ALIASES[name] ?? name;
  if (!Object.prototype.hasOwnProperty.call(CAPABILITY_ROWS, key)) return null;
  const row = CAPABILITY_ROWS[key];
  const gates = FEATURE_VERSION_GATES[key] ?? {};
  const result = { id: key };
  for (const feature of CAPABILITY_FEATURES) {
    const base = Object.prototype.hasOwnProperty.call(row, feature) ? row[feature] : CAPABILITY_DEFAULTS[feature];
    const minimum = gates[feature];
    const answered = minimum === undefined || version === null || version === undefined
      ? base
      : versionAtLeast(version, minimum)
        ? base
        : false;
    result[feature] = Array.isArray(answered) ? Object.freeze([...answered]) : answered;
  }
  return Object.freeze(result);
}

/** True when `capabilities[feature]` is not an explicit refusal (`false`). */
export function capabilityAllows(capabilities, feature) {
  return Boolean(capabilities) && capabilities[feature] !== false;
}

const agent = (row) => Object.freeze({
  command: row.id,
  aliases: [],
  versionArgs: ['--version'],
  models: ['default'],
  adapter: null,
  update: { kind: 'manual' },
  install: null,
  docs: null,
  team: false,
  color: '#8B93A7',
  letter: (row.name || row.id).slice(0, 1).toUpperCase(),
  ...row,
  // The version-less row; detection and publicAgent re-answer it with the
  // installed CLI's version so a gated feature reflects that machine.
  capabilities: capabilitiesOf(row.id),
});

export const CATALOG = Object.freeze([
  agent({
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    aliases: ['anthropic', 'claude-code'],
    adapter: 'claude',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@anthropic-ai/claude-code' },
    install: 'npm i -g @anthropic-ai/claude-code',
    docs: 'https://docs.anthropic.com/en/docs/claude-code',
    color: '#D97757',
    letter: 'C',
  }),
  agent({
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    aliases: ['openai-codex'],
    adapter: 'codex',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@openai/codex' },
    install: 'npm i -g @openai/codex',
    docs: 'https://developers.openai.com/codex/cli/',
    color: '#10A37F',
    letter: 'X',
  }),
  agent({
    id: 'kimi',
    name: 'Kimi Code',
    command: 'kimi',
    aliases: ['kimi-cli'],
    adapter: 'kimi',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@moonshot-ai/kimi-code' },
    install: 'npm install -g @moonshot-ai/kimi-code',
    docs: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
    color: '#7C5CFF',
    letter: 'K',
  }),
  agent({
    id: 'minimax',
    name: 'MiniMax Code',
    command: 'mcode',
    aliases: ['minimax-code', 'mcode'],
    adapter: 'minimax',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@minimax-ai/code' },
    install: 'npm i -g @minimax-ai/code',
    docs: 'https://www.minimaxi.com/',
    color: '#E5484D',
    letter: 'M',
  }),
  agent({
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    aliases: ['open-code'],
    adapter: 'opencode',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: 'opencode-ai' },
    install: 'npm i -g opencode-ai',
    docs: 'https://opencode.ai/docs/',
    color: '#111827',
    letter: 'O',
  }),
  agent({
    id: 'glm',
    name: 'GLM Coding Plan',
    command: 'claude',
    aliases: ['zhipu', 'glm-coding'],
    aliasOf: 'claude',
    adapter: 'glm',
    team: true,
    models: ['default'],
    install: 'Configure the Claude Code GLM endpoint',
    docs: 'https://docs.z.ai/devpack/tool/claude',
    color: '#2563EB',
    letter: 'G',
  }),
  agent({
    id: 'antigravity',
    name: 'Antigravity',
    // `providers.rs` `executable_name`: the standalone ACP server, not the editor.
    command: process.platform === 'win32' ? 'agy_acp_server' : 'agy_acp_server.par',
    aliases: ['agy', 'agy_acp_server'],
    adapter: 'antigravity',
    team: true,
    models: ['default'],
    install: 'Install Antigravity from Google',
    docs: 'https://antigravity.google/',
    color: '#4285F4',
    letter: 'A',
  }),
  agent({
    id: 'grok',
    name: 'Grok Build',
    command: 'grok',
    aliases: ['xai', 'grok-cli'],
    adapter: 'grok',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@xai-official/grok' },
    install: 'npm i -g @xai-official/grok',
    docs: 'https://docs.x.ai/',
    color: '#1F2937',
    letter: 'G',
  }),
  agent({
    id: 'mimo',
    name: 'MiMo Token Plan',
    command: 'claude',
    aliases: ['xiaomi-mimo'],
    aliasOf: 'claude',
    adapter: 'mimo',
    team: true,
    models: ['default'],
    install: 'Configure the Claude Code MiMo endpoint',
    color: '#F97316',
    letter: 'M',
  }),
  agent({
    id: 'pi',
    name: 'Pi',
    command: 'pi',
    aliases: ['pi-coding-agent'],
    adapter: 'pi',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@mariozechner/pi' },
    install: 'npm i -g @mariozechner/pi',
    docs: 'https://pi.dev/',
    color: '#6B7280',
    letter: 'P',
  }),
  agent({
    id: 'deepseek',
    name: 'DeepSeek',
    command: 'dsh',
    aliases: ['dsh', 'deepseek-harness'],
    adapter: 'dsh',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@deepseek-ai/dsh' },
    install: 'npm i -g @deepseek-ai/dsh',
    docs: 'https://github.com/deepseek-ai/deepseek-harness',
    color: '#4D6BFE',
    letter: 'D',
  }),
  agent({
    id: 'commandcode',
    name: 'Command Code',
    command: 'command-code',
    aliases: ['commandcode'],
    adapter: 'commandcode',
    team: true,
    models: ['default'],
    install: 'Install Command Code from its vendor',
    color: '#0EA5E9',
    letter: 'C',
  }),
  agent({
    id: 'cline',
    name: 'Cline',
    command: 'cline',
    aliases: ['cline-cli'],
    adapter: 'cline',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: 'cline' },
    install: 'npm i -g cline',
    docs: 'https://cline.bot/',
    color: '#00A3FF',
    letter: 'C',
  }),
  agent({
    id: 'kilo',
    name: 'Kilo Code',
    command: 'kilo',
    aliases: ['kilocode', 'kilo-code'],
    adapter: 'kilo',
    team: true,
    models: ['default'],
    install: 'Install Kilo Code from its vendor',
    color: '#8B5CF6',
    letter: 'K',
  }),
  agent({
    id: 'omp',
    name: 'Oh My Pi',
    command: 'omp',
    aliases: ['oh-my-pi'],
    adapter: 'omp',
    team: true,
    models: ['default'],
    install: 'Install Oh My Pi from its vendor',
    color: '#F59E0B',
    letter: 'O',
  }),
  agent({
    id: 'github-copilot',
    name: 'GitHub Copilot CLI',
    command: 'copilot',
    aliases: ['gh-copilot', 'copilot-cli'],
    adapter: 'github-copilot',
    team: true,
    models: ['default'],
    update: { kind: 'npm', package: '@github/copilot' },
    install: 'npm i -g @github/copilot',
    docs: 'https://docs.github.com/en/copilot',
    color: '#24292F',
    letter: 'G',
  }),
  agent({
    id: 'muse',
    name: 'Muse Code',
    command: 'muse',
    aliases: ['muse-code'],
    adapter: 'muse',
    team: true,
    models: ['default'],
    install: 'Install Muse Code from its vendor',
    color: '#EC4899',
    letter: 'M',
  }),
  agent({
    id: 'devin',
    name: 'Devin CLI',
    command: 'devin',
    aliases: ['devin-cli'],
    adapter: 'devin',
    team: true,
    models: ['default'],
    install: 'Install Devin CLI from its vendor',
    color: '#22C55E',
    letter: 'D',
  }),
  agent({
    id: 'zcode',
    name: 'ZCode',
    command: 'zcode',
    aliases: ['z-code'],
    adapter: 'zcode',
    team: true,
    models: ['default'],
    install: 'Install ZCode from its vendor',
    color: '#F97316',
    letter: 'Z',
  }),
  agent({
    id: 'hermes',
    name: 'Hermes Agent',
    command: 'hermes',
    // `providers.rs` `executable`: an install without `hermes` on PATH is looked for as `hermes-acp`.
    aliases: ['hermes-acp', 'hermes-agent'],
    adapter: 'hermes',
    team: true,
    models: ['default'],
    install: 'Install Hermes Agent from its vendor',
    color: '#EAB308',
    letter: 'H',
  }),
  agent({
    id: 'harbor',
    name: 'Harbor Agent',
    command: 'harbor',
    aliases: ['harbor-agent'],
    adapter: null,
    models: ['default'],
    install: 'Install Harbor Agent from its vendor',
    color: '#0891B2',
    letter: 'H',
  }),
]);

export const BY_ID = new Map(CATALOG.map((entry) => [entry.id, entry]));

const ALIASES = new Map();
for (const entry of CATALOG) {
  // Ids are authoritative. Several launchers alias the same executable (glm
  // and mimo both run `claude`), so a later row must not overwrite the id of
  // the product that owns that command.
  if (!ALIASES.has(entry.id)) ALIASES.set(entry.id, entry.id);
  if (!ALIASES.has(entry.command)) ALIASES.set(entry.command, entry.id);
  for (const alias of entry.aliases) {
    if (!ALIASES.has(alias)) ALIASES.set(alias, entry.id);
  }
}

/** Resolve an id, command or friendly alias to a catalog id. */
export function normalizeAgentId(value) {
  if (typeof value !== 'string') return undefined;
  return ALIASES.get(value.trim().toLowerCase());
}

export function getAgent(value) {
  const id = normalizeAgentId(value);
  return id === undefined ? undefined : BY_ID.get(id);
}

export function listAgents() {
  return CATALOG;
}

export function supportsRun(entry) {
  return Boolean(entry?.adapter);
}

export function publicAgent(entry, detection) {
  return {
    id: entry.id,
    name: entry.name,
    command: entry.command,
    adapter: entry.adapter,
    // The feature matrix for this machine: version gates applied with the
    // version detection probed. `null` means the CLI answers at run time.
    capabilities: capabilitiesOf(entry.id, { version: detection?.version ?? null }),
    supportsHeadless: Boolean(entry.adapter),
    aliasOf: entry.aliasOf ?? null,
    aliasOfName: entry.aliasOf ? (BY_ID.get(entry.aliasOf)?.name ?? entry.aliasOf) : null,
    team: Boolean(entry.team && entry.adapter),
    models: entry.models,
    install: entry.install,
    docs: entry.docs,
    updateKind: entry.update.kind,
    updatePackage: entry.update.package ?? null,
    color: entry.color,
    letter: entry.letter,
    installed: Boolean(detection?.installed),
    version: detection?.version ?? null,
    path: detection?.path ?? null,
    error: detection?.error ?? null,
    latestVersion: detection?.latestVersion ?? null,
    updateAvailable: Boolean(detection?.updateAvailable),
    checkedAt: detection?.checkedAt ?? null,
  };
}
