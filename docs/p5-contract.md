# P5 contract — task board, worktrees, approvals, model discovery, coordination

This file is the frozen interface for the P5 modules. Every module is plain ESM
(Node 22), has no third-party dependencies, writes nothing outside the injected
store, and is unit-testable with fakes. The integration layer (`store.js`,
`routes.js`, `tools.js`, `index.js`, `client/client.js`) is written after the
modules settle; do not edit those files in a module assignment.

## 0. Shared store interface

`store` is the existing `src/store.js` instance plus two generic section methods
that the integration worker adds:

```js
store.getSection(name)        // deep clone of state[name], or undefined
store.setSection(name, value) // replace, persist, return a deep clone
```

Allowed section names: `tasks`, `worktrees`, `approvals`, `teamNotes`,
`teamMessages`, `modelCatalog`.

Every module must tolerate `getSection` returning `undefined` and must persist
with `setSection`. Never mutate the object returned by `getSection` and expect
it to stick.

`now` is injectable (`() => Date.now()`), `nowMs` values are numbers.

Common validation style: throw `Error` with a short message; callers turn it
into `{ok:false,error}`. Cap all user text. Never log or return secrets.

## 1. `src/tasks.js` — persistent team task board

PandaCode stages: Pending → In progress → Review → Settled (stored as
`completed`). Stops and failures stay `in_progress` with an error and can be
retried. No archive.

```js
export const TASK_STAGES = ['pending', 'in_progress', 'review', 'completed'];
export const TASK_APPROVALS = ['ask', 'auto', 'review', 'plan', 'full'];
export function normalizeTask(input, now = Date.now()): Task
export function createTasks({ store, workers, now = () => Date.now() }): Tasks
```

Task shape (persisted in section `tasks`, newest last, max 200):

```js
{
  id: 'task-xxxxxxxx', title, description,
  stage, approval, agent, model,
  cwd, files: string[], worktreeId: string|null,
  workerId: string|null, sessionId: string|null,
  error: string|null,
  createdAt, updatedAt, startedAt: number|null, completedAt: number|null,
  runs: [{ workerId, startedAt, endedAt, status, outputPreview, error }] // max 20
}
```

Rules:

- `create(input)` requires a non-empty title (≤ 200 chars). `description`
  (≤ 20,000) is the prompt; it may be empty for a queued task but `start`
  refuses an empty description. `agent` resolves through `getAgent` from
  `./catalog.js` and must have `adapter`; default from `store.get().defaults`.
  `model` defaults to `store.get().defaults.model` when the agent is the
  default agent, else the agent's first catalog model, else `default`.
  `approval` must be in `TASK_APPROVALS`, default `ask`. `files` ≤ 32 entries,
  each ≤ 500 chars. `cwd` string ≤ 1,000. `worktreeId` string or null.
- `update(id, patch)` only accepts `title, description, agent, model, approval,
  cwd, files, worktreeId`; never stage/worker fields. Re-resolve agent/model
  defaults the same way.
- `list({ stage, limit = 100 })` newest first. `get(id)` returns a clone or
  `null`. `remove(id)` refuses while the linked worker is running.
- `start(id, { wait = true, timeoutSeconds, signal, exec } = {})`:
  - Refuse when the task already has a running linked worker.
  - If `workerId` exists, its worker is `idle`, and it has a `sessionId`, call
    `workers.followup({ id, prompt, wait, timeoutSeconds, signal })`; otherwise
    call `workers.start({ agent, model, prompt, name: title, cwd, approval,
    wait, timeoutSeconds, signal, exec })`.
  - `prompt` is `description` (prefix `title` only when it adds context, e.g.
    `# ${title}\n\n${description}`).
  - Mark `stage: 'in_progress'`, `startedAt`, `error: null`, append a run with
    `status: 'running'`. Persist before awaiting the worker.
  - `wait: true`: when the worker settles, `status === 'failed'` → stay
    `in_progress`, set `error`, run `failed`; otherwise → `review`, run `done`,
    save `workerId`/`sessionId`, `outputPreview` (first 2,000 chars of
    `lastOutput`). `cancelled` stays `in_progress` with `error: 'cancelled'`.
  - `wait: false`: return immediately; `sync(id)` later reads
    `workers.read(workerId)` and applies the same transition.
  - A `start` that throws from `workers.start` leaves the task `in_progress`
    with the error and rethrows.
- `sync(id)` returns the updated task or `null`; it is idempotent and only
  changes `in_progress` tasks whose worker is `idle`/`failed`/`cancelled`.
- `settle(id)` → `stage: 'completed'`, `completedAt: now`. `reopen(id)` →
  `stage: 'review'`, clears `completedAt`. `stop(id)` cancels the linked worker
  (`workers.cancel`) and records `error: 'stopped'`, run `cancelled`.
- Never start a second worker for the same task concurrently.

Tests (`test/tasks.test.mjs`, `node --test test/tasks.test.mjs`): fake store
(Map-backed getSection/setSection), fake workers; cover create defaults,
validation, start/followup choice, wait true/false, failed/cancelled
transitions, settle/reopen, sync idempotence, remove guard, list order.

## 2. `src/worktrees.js` — Git worktree isolation

PandaCode creates `<project>-worktrees/<branch-with-dashes>` beside the repo and
never forces removal. We do the same, with injectable git.

```js
export function createWorktrees({ store, runGit = defaultRunGit, now = () => Date.now(), env = process.env })
```

`runGit(args, { cwd, timeoutMs = 15_000 })` returns
`{ code, stdout, stderr }` and never throws for a non-zero exit. The default uses
`node:child_process.execFile('git', args, …)` with `windowsHide: true`,
`maxBuffer: 1 MiB`, `timeout`, and a null stdin. No shell.

Section `worktrees` (max 50), record:

```js
{ id: 'wt-xxxxxxxx', repo, path, branch, base, taskId: string|null,
  createdAt, status: 'active'|'removed'|'missing' }
```

API:

- `async detect(repo)` → `{ ok, root, branch }`; `git rev-parse
  --show-toplevel` then `--abbrev-ref HEAD`; throw `not a git repository` when
  the first fails.
- `async create({ repo, name, startPoint, taskId })`:
  - `name` is a branch suggestion. Validate `^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$`,
    no `..`, no `//`, no trailing `/`, no leading `-`.
  - Branch: use `name` when it contains `/`, else `agent-hub/<slug>` where
    slug is lowercased `[a-z0-9-]` from the name (fallback `task`).
  - Path: `<parent(root)>/<basename(root)>-worktrees/<branch with / → ->`.
  - Refuse when the path exists, when `git worktree list --porcelain` already
    contains the path, or when a *different* worktree already has the branch.
  - If `refs/heads/<branch>` exists (`git show-ref --verify --quiet`), run
    `git worktree add <path> <branch>`; otherwise `git worktree add -b <branch>
    <path> <startPoint || 'HEAD'>`.
  - On success record and return the record. On failure throw with stderr
    (trimmed, ≤ 1,000 chars).
- `async status(idOrRecord)` → `{ ok, id, path, branch, exists, dirty,
  changes, ahead, merged, missing }`. `dirty` = `git status --porcelain` has
  lines; `changes` = line count; `ahead` = `git rev-list --count @{u}..HEAD`
  or `null`; `merged` = `git branch --merged <base || HEAD>` contains the
  branch, or `null`. Missing path → `missing: true`, `exists: false`.
- `async remove({ id, force = false, deleteBranch = false })`:
  - Refresh status. If `dirty` and not `force`, throw `worktree has uncommitted
    changes`.
  - `git worktree remove <path>` (add `--force` only when `force === true`),
    then `git worktree prune`.
  - Delete the branch only when `deleteBranch === true` and `merged === true`:
    `git branch -d <branch>`; otherwise keep it and say so in `reason`.
  - Mark record `removed`, return `{ ok, removed, branchDeleted, reason }`.
- `async prune(repo)`, `list({ repo })` (state records, newest first),
  `get(id)`. `attach({ id, taskId })` sets the task link.
- `defaultRunGit` must be exported for tests? Keep it internal; tests inject.

Tests (`test/worktrees.test.mjs`): fake runGit scripted by argv; cover detect
failure, branch/path validation, create new vs existing branch, duplicate
refusal, dirty removal refusal, clean removal, branch delete only when merged,
status parsing (ahead/merged/missing), prune.

## 3. `src/approvals.js` — permission modes and pending approvals

Two distinct things, both real:

1. Native CLI permission flags, so a task's `approval` actually changes what
   the CLI may do.
2. A plugin-side approval queue for actions the plugin itself performs
   (creating/removing a worktree, starting a `full`-access task when the policy
   asks). The queue is persisted, has an expiry, and is decided from the UI.

```js
export const APPROVAL_MODES = ['ask', 'auto', 'review', 'plan', 'full'];
export function permissionArgs(adapter, mode): string[]
export function permissionSupported(adapter): boolean
export function createApprovals({ store, now = () => Date.now(), ttlMs = 30 * 60_000 })
```

`permissionArgs` (unknown mode → `ask`; unknown adapter → `[]`):

| mode | claude | codex |
|---|---|---|
| ask | `--permission-mode manual` | `--sandbox workspace-write` |
| auto | `--permission-mode acceptEdits` | `--approve-for-me` |
| review | `--permission-mode auto` | `--approve-for-me` |
| plan | `--permission-mode plan` | `--sandbox read-only` |
| full | `--permission-mode bypassPermissions --allow-dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` |

`permissionSupported` is true for `claude` and `codex` only. Other adapters run
with their own defaults; the caller must surface that rather than pretend.

Section `approvals` (max 100), record:

```js
{ id: 'ap-xxxxxxxx', kind, summary, detail, status: 'pending'|'approved'|'denied'|'expired',
  dedupeKey: string|null, meta: object,
  createdAt, decidedAt: number|null, expiresAt, decidedBy: string|null, usedAt: number|null }
```

API: `request({kind, summary, detail, meta, dedupeKey, ttlMs})` (a pending
record with the same `dedupeKey` is returned instead of a duplicate),
`list({status})`, `get(id)`, `decide(id, 'approved'|'denied', by='user')`
(only pending; expired → throw), `consume(id)` (marks `usedAt`, only approved),
`prune()` (pending past `expiresAt` → expired), `pendingCount()`.
`kind` is a short slug (`worktree.create`, `worktree.remove`, `task.full`).

Tests (`test/approvals.test.mjs`): exact flag tables for both adapters, unknown
values, request/dedupe, approve/deny, expiry, consume rules, prune.

## 4. `src/model-discovery.js` — real model lists

PandaCode reads model metadata from the installed CLI instead of a hard-coded
list. We implement only verified, bounded sources. No prompt, no inference.

```js
export function createModelDiscovery({
  store, detector, secrets, runCommand = defaultRunCommand,
  fetchImpl = globalThis.fetch, now = () => Date.now(),
  configDir = null,
})
```

Section `modelCatalog`:

```js
{
  updatedAt: number,
  providers: { [providerId]: { ok, models: [{id,name,source}], fetchedAt, error } },
  agents:    { [agentId]:    { ok, models: [{id,name,source}], fetchedAt, error } }
}
```

API: `list()`, `discoverProvider(id, {force})`, `discoverAgent(id, {force})`,
`discoverAll({force})`. Cache is 10 minutes unless `force`; failures are cached
for 1 minute so the UI does not hammer a broken endpoint.

Provider source (OpenAI-compatible):

- Provider row from `store.get().providers`; require `enabled !== false` and a
  `baseUrl` that parses as `http:`/`https:`.
- Key: `secrets.get(provider.keyEnv)` then `process.env[provider.keyEnv]`;
  absent key → `{ok:false,error:'no API key'}` without a network call.
- `GET <baseUrl without trailing />/models` with `Authorization: Bearer <key>`,
  `accept: application/json`; 8 s `AbortController`; 1 MiB response cap; parse
  `data[]` or `models[]`; take `id`/`name`; cap 200; dedupe; sort by id.
- Never include the key or authorization header in the result or errors.

Agent source (verified only):

- `opencode`: `runCommand('opencode', ['models'], { timeoutMs: 15_000 })`; one
  `provider/model` per line; keep lines matching `^[\w.-]+/[\w.:-]+$`; cap 200.
- `codex`: read `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`);
  parse `model = "..."` at top level and inside `[profiles.<name>]` with a
  line scanner (no TOML dependency); ids only; cap 50. Include the static
  catalog models as a fallback, marked `source: 'catalog'`.
- Everything else → `{ok:false,error:'no verified model source'}`.
- Read at most 256 KiB of any config file. Never return paths or config values.

`defaultRunCommand(command, args, {timeoutMs})` uses `execFile` with
`windowsHide`, `maxBuffer: 1 MiB`, null stdin, returns
`{ok, code, stdout, stderr}`.

Tests (`test/model-discovery.test.mjs`): injected fetch/runCommand/configDir;
cover provider success/HTTP error/no key/bad URL/cap, opencode parsing, codex
config parsing (top-level + profile), cache and force, failure cache, no secret
in output.

## 5. `src/coordination.js` — notes, messages, checkpoints

PandaCode's team blackboard and mailbox, scoped to this plugin's CLI workers.

```js
export function createCoordination({ store, now = () => Date.now() })
```

- Section `teamNotes` (max 100): `{ key, value, updatedAt }`.
  `setNote(key, value)` (empty/whitespace value deletes; key 1..80, value
  ≤ 8,000), `getNote(key)`, `listNotes()`, `deleteNote(key)`.
- Section `teamMessages` (max 200): `{ id, from, to, text, at, readBy: string[],
  replyTo: string|null }`. `send({from, to, text, replyTo})`: from/to 1..80,
  text 1..4,000; `to` may be `architect`, `user`, a worker id, or `all`.
  `listMessages({to, limit=50})` newest first. `readMailbox({agent, cursor=0,
  limit=50})` returns `{ messages, cursor, unread }` for messages addressed to
  `agent` or `all` with `at > cursor`; it adds `agent` to `readBy`. `unread` is
  the count addressed to `agent` without it in `readBy`.
- `checkpoint(workerId, { summary, next, blocker })`: uses
  `store.updateWorker(workerId, { checkpoint: { summary, next, blocker, at } })`;
  summary ≤ 4,000, next ≤ 2,000, blocker ≤ 1,000. Throws on unknown worker.
  (Integration adds `checkpoint` to `normalizeWorkerRecord`.)
- `digest(agent)` → `{ unread, latest }` for tool result headers.

Tests (`test/coordination.test.mjs`): note CRUD/limits, message send/validation,
mailbox cursor/readBy/unread/all, checkpoint validation and unknown worker.

## 6. Integration contract (later workers; do not implement now)

- `store.js`: add sections with defaults + light normalization; add
  `getSection`/`setSection`; add `checkpoint` to worker records.
- `index.js`: construct `tasks`, `worktrees`, `approvals`, `models`,
  `coordination`; pass to routes/tools; dispose nothing extra (modules own no
  timers/processes except short-lived git/HTTP calls).
- `adapters.js`: `build({…, approval})` appends `permissionArgs(adapter, mode)`
  for claude/codex; `runner.run` passes `approval`; `workers.start/followup`
  accept `approval` and store it on the worker.
- `routes.js`: `/tasks` CRUD + `/tasks/start|sync|settle|reopen|stop`,
  `/worktrees` CRUD + `/worktrees/status|remove`, `/approvals` +
  `/approvals/decide`, `/models` + `/models/discover`, `/coordination/notes`,
  `/coordination/messages`, `/coordination/messages/read`,
  `/coordination/checkpoint`. All writes stay under the existing Origin/body
  guard.
- `tools.js`: `agent_hub_task_*`, `agent_hub_worktree_*`, `agent_hub_approval_*`,
  `agent_hub_models`, `agent_hub_team_notes`, `agent_hub_send_team_message`,
  `agent_hub_read_team_mailbox`, `agent_hub_checkpoint_worker`. Expose them to
  the external architect through the existing MCP registry automatically.
- `client/client.js`: keep the four tabs. Teams tab gains task board (four
  stages), approvals, worktrees and team messages; Providers/Framework show
  discovered models and a "发现模型" action. Follow the existing PandaCode-like
  card/tab CSS; no new dependencies.
- `package.json`: add the new test files to `npm test`.
- `docs/plan.md` / `README.md` / `docs/verification.md`: record P5 as done only
  after tests and a real desktop check.

## 7. Acceptance for every module worker

- Only the listed files are created/edited. No other file, no `package.json`.
- `node --test test/<your-test>.test.mjs` passes with 0 failures.
- `node --check src/<your-module>.js` passes.
- No third-party imports; only `node:` builtins and local modules.
- No `console.log` in the module; no network in tests; no real git in tests.
- Windows-safe paths (`node:path`, no hard-coded `/` assumptions).
- Return a short report: files, exported API, test count, any deviation from
  this contract.
