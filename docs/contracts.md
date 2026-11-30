# dsh-agent-deck module contracts

This file is the interface contract for the host modules. Keep it in sync with
`src/*.js`; it exists so the host core, routes, tools and tests can be written
independently.

## Shared state

`createStore({ file?, now? })` from `src/store.js`:

- `get()` → deep clone of the whole state (`version / defaults / profiles /
  activeProfileId / providers / routing / accounts / activeAccounts /
  accountPools / workers / architectRuns / runs / tasks / worktrees /
  approvals / teamNotes / teamMessages / subagents / modelCatalog`)
- `getSection(name)` / `setSection(name, value)` → only the names in
  `SECTION_NAMES` (`tasks`, `worktrees`, `approvals`, `teamNotes`,
  `teamMessages`, `subagents`, `modelCatalog`); an unknown name returns
  `undefined` from `getSection` and throws from `setSection`. Caps live in
  `SECTION_CAPS` (tasks 200, worktrees 50, approvals 100, teamNotes 100,
  teamMessages 200, subagents 200).
- `activeProfile()` → current profile object
- `setDefaults(patch)` → normalized defaults
- `saveProfiles(profiles, activeProfileId)` → full state
- `upsertProfile(profile)`, `activateProfile(id)`, `deleteProfile(id)`
- `recordRun(run)`, `updateRun(id, patch)`, `listRuns(limit)`, `clearRuns()`
- `stats()`, `dispose()`

Profiles:

```ts
interface Profile {
  id: string
  name: string
  architect: {
    mode: 'session' | 'cli'
    agent: string | null
    providerId: string | null   // Settings → Providers row (glm/mimo …) or null
    model: string | null
    effort: string | null
  }
  leadGuidance: string
  workers: Array<{
    id: string; name: string
    provider: string           // catalog/harness id
    providerId: string | null  // must belong to that harness; else null
    model: string
    effort: string | null
    enabled: boolean
  }>
  maxParallel: number        // 0 = unlimited
  workspace: 'shared'
  updatedAt: number
}
```

`defaults` follows the same `providerId`/`effort` rules:

```ts
interface Defaults {
  agent: string
  providerId: string | null
  model: string
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null
  autoCheckUpdates: boolean
  checkAfterEachRound: boolean
  classicTeamSetup: boolean
}
```

A saved `providerId` survives a reload even when its row is disabled, but
`src/providers.js::resolveProviderId(state, agentId, value)` returns null for an
unknown id **or one that belongs to another harness** — a GLM key is never sent
to DeepSeek. Tasks drop a stale `providerId` when their `agent` changes.

## Detection — `src/detect.js`

```js
createDetector({
  env?, platform?, now?, ttlMs?, updateThrottleMs?, fetchImpl?, runCommand?
}) -> {
  snapshot({ force }?): Promise<Record<string, Detection>>,
  get(id): Detection | undefined,
  checkUpdates({ force, ids }?): Promise<Record<string, Detection>>,
  dispose(): void
}
```

`runCommand(command, args, { timeoutMs, signal, env, cwd })` →
`Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>`.

`Detection`:

```ts
{
  installed: boolean
  version: string | null
  path: string | null
  error: string | null
  latestVersion: string | null
  updateAvailable: boolean
  checkedAt: number | null
  capabilities: Capabilities | null   // src/catalog.js matrix, re-answered with `version`
}
```

Rules:

- Resolve the executable with `where`/`which` or a PATH scan; support `.cmd`/`.ps1` shims on Windows.
- `snapshot()` probes installed rows in parallel, bounded to 6 at a time.
- Version probe timeout is 3 s; never reject the whole snapshot because one CLI fails.
- Update checks only for `entry.update.kind === 'npm'`; use the npm registry, 8 s timeout, 6 h cache, 10 s forced-check throttle.
- Parse the first semver-shaped token out of `--version`; never throw on odd output.

## Adapters — `src/adapters.js`

```js
buildInvocation(entry, {
  prompt, model, cwd, effort, resumeSessionId, approval, images, version,
}) -> {
  command: string,
  args: string[],
  stdin: string | null,
  parse: 'jsonl' | 'text',
  adapter: string,
  cwd: string | null,
  refusals: Array<{ feature, requested, reason }>,
  capabilities: object | null
}
parseOutput(adapter, stdout) -> string
parseSessionId(adapter, stdout) -> string | null
parseUsage(adapter, stdout) -> Usage | null
adapterSupports(entry) -> boolean
supports(entry, feature, { version }) -> boolean
capabilitiesFor(entry, { version }) -> object | null
```

`feature` is one of `headless`, `resume`, `effort`, `approval`, `plan`,
`fullAccess`, `images`, `mcp`. `supports()` is true only when **both** layers
agree: the adapter has a verified headless form that can express it
(`ADAPTER_FEATURES`) **and** the CLI's capability matrix does not state a
refusal (`false` blocks, `null` leaves a verified form allowed).

| adapter | effort | approval / plan / fullAccess | resume | images |
|---|---|---|---|---|
| `claude` | `--effort <level>` | yes (`--permission-mode …`) | `--resume <id>` | no |
| `codex` | `-c model_reasoning_effort="<level>"` | yes (`--sandbox` / `--approve-for-me` / `--dangerously-bypass-approvals-and-sandbox`) | `exec resume <id>` | no |
| `opencode` | no | no | `--session <id>` | no |
| `pi` | no | no | `--session-id <id>` | no |
| `zcode` | no | no | `--resume <id>` | no |
| `grok` | no | no | no | no |
| `dsh` | no | no | no | no |

A requested-but-unsupported option emits **no** argv and adds one entry to
`refusals`; it is never silently dropped and never faked.

Supported adapters and exact forms (verified against the installed CLIs):

| adapter | command | argument shape |
|---|---|---|
| `claude` | `claude` | `-p --output-format stream-json --verbose [--model M]`; prompt on stdin |
| `codex` | `codex` | `exec --json --skip-git-repo-check -` `[-m M]`; prompt on stdin |
| `opencode` | `opencode` | `run --format json [--model provider/model] <prompt>` |
| `pi` | `pi` | `-p --mode json [--model M] <prompt>` |
| `zcode` | `zcode` | `-p <prompt> --surface terminal` |
| `grok` | `grok` | `-p - --output-format streaming-messages-json [--model M]`; prompt on stdin |
| `dsh` | `dsh` | `--profile headless <prompt>` |

`model === 'default'` or empty means “let the CLI choose”; omit `--model`.
Never shell-concatenate the prompt. Prefer stdin; otherwise pass it as one argv
element.

Parsing:

- `claude` / `grok`: JSONL; use the last `result` string with `subtype:"success"` or `is_error:false`; fall back to concatenated assistant text, then raw stdout.
- `codex`: JSONL; collect `item.completed` with `item.type === "agent_message"` (or `msg.type === "agent_message"`); fall back to raw stdout.
- `opencode`: JSONL; collect text parts / `message.part.updated` text; fall back to raw stdout.
- `pi`: JSONL or plain text; fall back to raw stdout.
- `dsh` / `zcode`: plain stdout.
- Always trim and redact ANSI escapes.

## Runner — `src/runner.js`

```js
createRunner({ spawnImpl?, platform?, now?, maxOutputBytes?, maxConcurrency? }) -> {
  run({ entry, prompt, model, cwd, timeoutMs, signal, onEvent? }): Promise<RunResult>,
  runMany({ tasks, maxConcurrency?, signal? }): Promise<{ results, elapsedMs }>,
  cancel(id): boolean
}
```

`RunResult`:

```ts
{
  ok: boolean
  output: string
  adapter: string
  exitCode: number | null
  stderr: string
  durationMs: number
  truncated: boolean
  timedOut: boolean
  cancelled: boolean
  error: string | null
}
```

Rules:

- Spawn with `cwd`, `env: process.env`, `windowsHide: true`.
- `timeoutMs` default 10 min, cap 30 min.
- Abort signal kills the process tree (Windows `taskkill /T /F`, POSIX process group).
- Cap stdout + stderr at 2 MiB total; mark `truncated`.
- A non-zero exit is a failed result, not a thrown error.
- `runMany` preserves task order, limits concurrency (default 4, cap 8), and one failure never rejects the batch.
- `cancel(id)` is best-effort and idempotent.

## Capability matrix — `src/catalog.js`

```js
CAPABILITY_FEATURES = ['headless','resume','planMode','planModeNative','effort',
  'effortLevels','images','mcp','fullAccess','review','systemInstructions','catalogEfforts']

capabilitiesOf(idOrEntry, { version }) -> Frozen<Object> | null   // null = no matrix row
capabilityAllows(capabilities, feature) -> boolean                // feature !== false
FEATURE_VERSION_GATES = { opencode: { catalogEfforts: '2.0.0' } }
```

Three states per key, and the distinction is the contract:

| value | meaning |
|---|---|
| `true` | the source states support unconditionally (fixed flag/arg/env/protocol request) |
| `false` | the source states a refusal (the provider is excluded from that branch) |
| `null` | only the installed CLI can answer at run time (ACP capabilities, advertised session modes, per-model flags) |

`effortLevels` is the accepted level list or `null` (levels come from the model
catalog). JSON shape:

```json
{
  "id": "claude",
  "headless": true,
  "resume": true,
  "planMode": true,
  "planModeNative": true,
  "effort": true,
  "effortLevels": ["low", "medium", "high", "xhigh", "max"],
  "images": true,
  "mcp": true,
  "fullAccess": true,
  "review": true,
  "systemInstructions": true,
  "catalogEfforts": true
}
```

```json
{
  "id": "zcode",
  "headless": true,
  "resume": true,
  "planMode": true,
  "planModeNative": true,
  "effort": true,
  "effortLevels": null,
  "images": false,
  "mcp": false,
  "fullAccess": true,
  "review": false,
  "systemInstructions": false,
  "catalogEfforts": true
}
```

Rules:

- `harbor` states nothing: every key is `null` rather than invented.
- A version gate below its minimum answers `false` (a closed gate is a
  refusal, not an unknown). No version (the gate cannot be evaluated) answers
  the source value.
- The matrix is the CLI's truth. Whether **this plugin's argv** can express a
  feature is a second, separate question answered by
  `src/adapters.js::supports()` — see the adapters table above. The client
  capability strip shows six of the twelve keys: `resume`, `planMode`,
  `effort`, `images`, `mcp`, `fullAccess`.
- Carried by `publicAgent().capabilities`, `detection[id].capabilities`,
  `/overview.agents[].capabilities`, `buildInvocation().capabilities`.

## Routes — `src/routes.js`

```js
ROUTE_PREFIX = '/plugin/dsh-agent-deck'
createRouteHandler({ store, detector, runner, secrets, accounts, workers, now? }) ->
  async (request: { method, pathname, query, body, headers }) => { status, body }
serveHttp(req, res, handler) -> Promise<void>
```

Endpoints:

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/` or `/overview` | `?parent_id=` | `{ ok, plugin, host, agents, defaults, profiles, activeProfileId, activeProfile, providers, routing, accounts, accountPool, usage, workers, architectRuns, runs, stats, tasks, worktrees, approvals, pendingApprovals, models, coordination, subagents }` |
| POST | `/refresh` | — | `{ ok, agents }` |
| POST | `/defaults` | `{ agent?, providerId?, model?, effort?, autoCheckUpdates?, checkAfterEachRound?, classicTeamSetup? }` | `{ ok, defaults }` |
| POST | `/check-updates` | `{ ids? }` | `{ ok, agents }` |
| GET | `/profiles` | — | `{ ok, profiles, activeProfileId }` |
| POST/PUT | `/profiles` | `{ profiles, activeProfileId }` | `{ ok, profiles, activeProfileId }` |
| GET | `/providers` | — | `{ ok, providers }` (redacted) |
| POST/PUT | `/providers` | `{ providers }` | `{ ok, providers }` |
| POST/DELETE | `/providers/key` | `{ id, key? }` | `{ ok, providers }` |
| GET | `/routing` | — | `{ ok, routing }` |
| POST/PUT | `/routing` | `{ routing }` | `{ ok, routing }` |
| GET | `/accounts` | — | `{ ok, accounts, active, pools, runs, pool }` |
| POST | `/accounts/import` | `{ provider, home? }` | `{ ok, ...accountState }` |
| POST | `/accounts/login` | `{ provider }` | `{ ok, run, ...accountState }` |
| POST | `/accounts/login/code` | `{ id, code }` | `{ ok, run, ...accountState }` |
| POST | `/accounts/login/cancel` | `{ id }` | `{ ok, ...accountState }` |
| POST | `/accounts/active` | `{ provider, id }` | `{ ok, ...accountState }` |
| POST | `/accounts/pool` | `{ provider, enabled }` | `{ ok, ...accountState }` |
| POST | `/accounts/enabled` | `{ provider?, id, enabled? }` | `{ ok, ...accountState }` |
| POST | `/accounts/rotate` | `{ provider, current?, hold?, resets_at?, window?, reason? }` | `{ ok, rotated, ...accountState }` |
| DELETE | `/accounts` | `{ id }` | `{ ok, ...accountState }` |
| GET | `/usage` | — | `{ ok, usage }` (cached; no I/O) |
| POST | `/usage/refresh` | `{ providers?, force? }` | `{ ok, usage }` |
| GET | `/workers` | — | `{ ok, workers }` |
| GET | `/workers/read` | `?id=` | `{ ok, worker }` |
| POST | `/workers/followup` | `{ id, prompt, wait?, timeout_seconds? }` | `{ ok, worker }` |
| POST | `/workers/cancel` | `{ id }` | `{ ok, worker }` |
| GET | `/architect/runs` | — | `{ ok, architectRuns }` |
| POST | `/architect/start` | `{ goal, model?, providerId?/provider_id?, cwd?, timeout_seconds? }` | `{ ok, architect }` |
| GET | `/tasks` | `?stage=&limit=` | `{ ok, tasks }` |
| GET | `/tasks/read` | `?id=` | `{ ok, task }` |
| POST | `/tasks` | `{ title, description?, agent?, model?, providerId?, effort?, approval?, cwd?, files?, worktreeId? }` | `{ ok, task }` |
| PUT | `/tasks` | `{ id, ...fields }` | `{ ok, task }` |
| DELETE | `/tasks` | `{ id }` | `{ ok, removed }` |
| POST | `/tasks/start` | `{ id }` | `{ ok, task, worker }` or `{ ok, task, pendingApproval }` |
| POST | `/tasks/sync` `/tasks/settle` `/tasks/reopen` `/tasks/stop` | `{ id }` | `{ ok, task }` |
| GET | `/worktrees` | `?repo=` | `{ ok, worktrees }` |
| GET | `/worktrees/status` | `?id=` | `{ ok, status }` |
| POST | `/worktrees` | `{ repo, name, start_point?, task_id? }` | `{ ok, worktree }` |
| POST | `/worktrees/remove` | `{ id, force?, delete_branch? }` | `{ ok, result }` or `{ ok, result: null, pendingApproval }` (force) |
| POST | `/worktrees/prune` | `{ repo? }` | `{ ok, result }` |
| GET | `/approvals` | `?status=` | `{ ok, approvals, pending }` |
| POST | `/approvals` | `{ kind, summary, detail?, meta?, dedupe_key?, ttl_ms? }` | `{ ok, approval }` |
| POST | `/approvals/decide` | `{ id, decision, by? }` | `{ ok, approval }` |
| GET | `/models` | — | `{ ok, catalog: { updatedAt, providers, agents } }` |
| POST | `/models/discover` | `{ provider_id? \| agent_id? \| (none = all), force? }` | `{ ok, result, catalog }` |
| GET | `/coordination/notes` | — | `{ ok, notes }` |
| POST/DELETE | `/coordination/notes` | `{ key, value? }` | `{ ok, notes }` |
| GET | `/coordination/messages` | `?to=&limit=` | `{ ok, messages }` |
| POST | `/coordination/messages` | `{ from?, to?, text, reply_to? }` | `{ ok, message }` |
| POST | `/coordination/messages/read` | `{ agent, cursor?, limit? }` | `{ ok, messages, cursor, unread, … }` |
| POST | `/coordination/checkpoint` | `{ id, summary, next/nextSteps?, blocker? }` | `{ ok, checkpoint }` |
| GET | `/subagents` | `?parent_id=` | `{ ok, parentId, subagents, digest }` |
| POST | `/subagents` | `{ parent_id?, name, agent, model?, effort?, provider_id?, depends_on? }` | `{ ok, subagent, digest }` |
| POST | `/subagents/next` | `{ parent_id?, task?, wait? }` | `{ ok, subagent, worker, digest?, error?, pending? }` |
| POST | `/subagents/:id/assign` | `{ task }` | `{ ok, subagent }` |
| POST | `/subagents/:id/checkpoint` | `{ summary, next_steps, blocker? }` | `{ ok, subagent }` |
| POST | `/subagents/:id/complete` | `{ ok? }` | `{ ok, subagent }` |
| POST | `/subagents/:id/cancel` | `{ reason? }` | `{ ok, subagent }` |
| POST | `/route` | `{ text, files?, mode? }` | `{ ok, pick, alternatives, ladder }` |
| GET | `/runs` | `?limit=20` | `{ ok, runs }` |
| POST | `/runs/cancel` | `{ id }` | `{ ok, cancelled }` |
| GET | `/health` | — | `{ ok, version, stateFile, agents, runnable }` |

Errors: `{ ok: false, error: { code, message } }` with status 400/404/500.
Reject cross-site writes: if `origin` is present and its host differs from
`headers.host`, return 403. Body limit 64 KiB.

## Tools — `src/tools.js`

`registerTools(ctx, { store, detector, runner, secrets, accounts, workers, architect, mcp, tasks, worktrees, approvals, models, coordination, subagents, now })` registers **20** tools:

- `agent_hub_agents({ refresh? })`
- `agent_hub_run({ agent?, prompt, model?, provider_id?, effort?, route_mode?, files?, cwd?, timeout_seconds? })`
- `agent_hub_run_parallel({ tasks, max_concurrency? })`
- `agent_hub_route_models({ tasks, mode? })`
- `agent_hub_worker_start({ agent?, prompt, model?, provider_id?, effort?, name?, cwd?, wait?, timeout_seconds? })`
- `agent_hub_worker_followup({ id, prompt, wait?, timeout_seconds? })`
- `agent_hub_worker_read({ id })` / `agent_hub_worker_list()` / `agent_hub_worker_cancel({ id })`
- `agent_hub_architect_start({ goal, model?, provider_id?, effort?, cwd?, timeout_seconds? })`
- `agent_hub_plan({ goal, context? })`
- `agent_hub_profile()`
- `agent_hub_tasks({ action: 'list'|'get'|'create'|'update'|'start'|'sync'|'settle'|'reopen'|'stop', id?, title?, description?, agent?, model?, provider_id?, effort?, approval?, cwd?, files?, worktreeId? })`
- `agent_hub_worktrees({ action, … })`
- `agent_hub_approvals({ action, … })`
- `agent_hub_models({ action: 'list'|'discover', provider_id?, agent_id?, force? })`
- `agent_hub_team_notes({ action, key?, value? })`
- `agent_hub_team_messages({ action, … })`
- `agent_hub_checkpoint_worker({ id, summary, next?/nextSteps?, blocker? })`
- `agent_hub_subagents({ action, … })` — see the sub-agent contract below

Every tool returns a compact JSON string. Validate prompt length (20k), task
count (1..24), timeout (1..1800 s), and agent ids. Use the active profile's
`maxParallel` when `max_concurrency` is omitted; 0 means unlimited (cap 8).
A missing manager only fails the tools that need it (`need()`).

## Sub-agents — `src/subagents.js`

```js
createSubagents({ store?, now?, runTurn? }) -> {
  spawn(parentId, spec), roster(parentId?),
  assign(id, task), checkpoint(id, { summary, nextSteps, blocker? }),
  complete(id, { ok }), cancel(id, { reason? }),
  nextReady(parentId), digest(parentId),
  turnInput(id), runTurn
}
```

The persisted row (`store` section `subagents`, one array, oldest first, cap 200):

```json
{
  "id": "sub-xxxxxxxxxx",
  "parentId": "architect",
  "name": "reviewer",
  "provider": "claude",
  "providerId": "glm",
  "model": "default",
  "effort": "high",
  "status": "idle",
  "task": "",
  "reason": null,
  "dependsOn": ["sub-aaaa"],
  "checkpoint": { "summary": "…", "nextSteps": "…", "blocker": null },
  "createdAt": 0,
  "updatedAt": 0
}
```

Rules that the module enforces (all covered by `test/subagents.test.mjs`):

- `status` ∈ `idle | running | done | failed | blocked`; there is **no**
  `cancelled` status — `cancel()` and `complete({ ok: false })` settle as
  `failed` with `reason` (`cancelled: …` / `failed`).
- At most 8 sub-workers per parent, 200 rows in total, one level deep (a row
  that already exists cannot be a parent), `dependsOn` ≤ 30 sibling ids that
  must share the same `parentId`; a dependency whose subtree loops (including
  legacy persisted graphs) is refused as a cycle.
- `assign()` on unmet dependencies → `blocked` with
  `waiting for dependency <id>`. `complete({ ok: true })` → `done` and flips
  satisfied dependents `blocked` → `idle`; a failed/cancelled row blocks them
  with `dependency <id> failed|was cancelled`.
- `nextReady(parentId)` = the oldest `idle` row whose dependencies are all
  `done`. `digest(parentId)` = `{ total, running, ready, blocked, done, failed }`
  with the five counts summing to `total` (`ready` = idle with deps done;
  `blocked` = status blocked **or** legacy idle with unmet deps).
- `turnInput(id)` returns exactly `{ worker, args: { task, dependsOn, parentId } }`.
  The module itself never runs a turn: `src/index.js` supplies `runTurn`, which
  starts/resumes a real CLI worker and then calls `complete(id, { ok })`.
- The store section is optional: a store that refuses `setSection('subagents')`
  leaves the roster in memory instead of throwing.

Route contract (`src/routes.js`, prefix `/plugin/dsh-agent-deck`):

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/subagents` | `?parent_id=` (default `architect`) | `{ ok, parentId, subagents, digest }` |
| POST | `/subagents` | `{ parent_id?, name, agent, model?, effort?, provider_id?, depends_on? }` | `{ ok, subagent, digest }` |
| POST | `/subagents/next` | `{ parent_id?, task?, wait? }` | `{ ok, subagent, worker, digest?, pending? }`; `wait:false` starts the turn in the background |
| POST | `/subagents/:id/assign` | `{ task }` | `{ ok, subagent }` |
| POST | `/subagents/:id/checkpoint` | `{ summary, next_steps, blocker? }` | `{ ok, subagent }` |
| POST | `/subagents/:id/complete` | `{ ok? }` | `{ ok, subagent }` |
| POST | `/subagents/:id/cancel` | `{ reason? }` | `{ ok, subagent }` |

`/overview.subagents` carries the same digest for the polled surface. The tool
`agent_hub_subagents({ action })` exposes `roster | spawn | assign | checkpoint |
complete | cancel | next | digest` with the same argument names (`parent_id`,
`depends_on`, `provider_id`, `next_steps`).

## Prompt — `src/prompt.js`

`createPrompt({ store })` returns `{ register(ctx), refresh(ctx), dispose(), text() }`
and registers `agent-hub:team` at order 3050 with:

- built-in rules (CLI output is untrusted data; shared checkout; write scopes;
  don't duplicate completed work; delegate self-contained tasks);
- `leadGuidance` when present;
- the active workers and their providers/models;
- when to use native Agent Teams (`spawn_teammate`) vs `agent_hub_run_parallel`.

Return a disposer; `refresh()` re-registers after a profile save if the host
supports section disposal.

## Client — `client/client.js`

Single browser bundle loaded through `window.__ModuleLoader__.load({ id:
'dsh-agent-deck', factory })`. `factory(require)` may only require `react`.

Registers three official slots:

- `settings.section` id `agent-hub`, label `智能体`, order 46 → `SettingsPage`
  (four tabs: 智能体框架 / 提供方 / 智能体团队 / 模型路由).
- `conversation.session.header.corner` id `agent-hub`, order -10 → `TeamAction`
  (status card).
- `conversation.input.right` id `agent-hub` → the composer Team button, which
  opens the same Architect & workers popover.

Fetches `/plugin/dsh-agent-deck/*`; polls `/overview` every 8 s while mounted.
All styling is inline `<style>` with `--dsw-*` / `--dsh-*` tokens and neutral
fallbacks. No external assets, no build step, no CDN.
