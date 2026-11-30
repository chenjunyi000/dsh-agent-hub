# P5 integration contract — store, routes, tools, adapters, client

The five P5 modules are implemented and tested:

| Module | API |
|---|---|
| `src/tasks.js` | `createTasks({store, workers, now})` → create/update/list/get/remove/start/sync/settle/reopen/stop |
| `src/worktrees.js` | `createWorktrees({store, runGit, now})` → detect/create/status/remove/prune/list/get/attach |
| `src/approvals.js` | `permissionArgs(adapter, mode)`, `permissionSupported(adapter)`, `createApprovals({store, now, ttlMs})` → request/list/get/decide/consume/prune/pendingCount |
| `src/model-discovery.js` | `createModelDiscovery({store, detector, secrets, runCommand, fetchImpl, now, configDir, env})` → list/discoverProvider/discoverAgent/discoverAll |
| `src/coordination.js` | `createCoordination({store, now})` → setNote/getNote/listNotes/deleteNote/send/listMessages/readMailbox/checkpoint/digest |

This file freezes how they are wired. Do not change a module's exported shape; small additive changes are allowed only where this file says so.

## 1. Store (`src/store.js`)

Add to `defaultState()`:

```js
tasks: [],
worktrees: [],
approvals: [],
teamNotes: [],
teamMessages: [],
modelCatalog: { updatedAt: 0, providers: {}, agents: {} },
```

Add to `normalizeState()` (light, non-throwing normalization; never call
`normalizeTask` here):

- `tasks`: array, keep objects with a string `id`, slice(-200)
- `worktrees`: array, keep objects with string `id` + `path`, slice(-50)
- `approvals`: array, keep objects with string `id`, slice(-100)
- `teamNotes`: array, keep objects with string `key`, slice(-100)
- `teamMessages`: array, keep objects with string `id`, slice(-200)
- `modelCatalog`: `{ updatedAt: number, providers: object, agents: object }`; drop
  arrays/non-objects.

Add two methods (exported on the store object):

```js
getSection(name)        // allowlist: tasks, worktrees, approvals, teamNotes, teamMessages, modelCatalog
                        // deep clone; undefined for an unknown name or absent section
setSection(name, value) // allowlist; replace state[name]; persist(); return a deep clone
```

Add to `normalizeWorkerRecord()`:

```js
approval: ['ask','auto','review','plan','full'].includes(input.approval) ? input.approval : 'ask',
taskId: typeof input.taskId === 'string' ? input.taskId.slice(0, 200) : null,
checkpoint: input.checkpoint && typeof input.checkpoint === 'object' ? {
  summary: String(input.checkpoint.summary ?? '').slice(0, 4000),
  next: String(input.checkpoint.next ?? '').slice(0, 2000),
  blocker: String(input.checkpoint.blocker ?? '').slice(0, 1000),
  at: Number.isFinite(input.checkpoint.at) ? input.checkpoint.at : now,
} : null,
```

`stats()` adds `tasks`, `worktrees`, `pendingApprovals`, `teamNotes`,
`teamMessages`.

## 2. Index (`src/index.js`)

Construct after `workers`:

```js
const worktrees = overrides.worktrees ?? createWorktrees({ store });
const tasks = overrides.tasks ?? createTasks({ store, workers, worktrees });
const approvals = overrides.approvals ?? createApprovals({ store });
const models = overrides.models ?? createModelDiscovery({ store, detector, secrets });
const coordination = overrides.coordination ?? createCoordination({ store });
```

Pass `{ tasks, worktrees, approvals, models, coordination }` to
`registerTools` and `createRouteHandler`. Nothing new to dispose.

`createTasks` may receive a `worktrees` option (additive): when a task has
`worktreeId`, `start()` uses `worktrees.get(id)?.path` as the worker `cwd`
(falling back to `task.cwd`), and refuses a missing/removed worktree.

## 3. Adapters / runner / workers

- `src/approvals.js` is the single source for permission argv.
- `adapters.js` `build({ prompt, model, resumeSessionId, approval })` appends
  `permissionArgs(SPEC.adapter, approval)` for `claude` and `codex`; other
  adapters ignore it. Keep `wantsModel`/stdin rules unchanged.
- `runner.run({…, approval})` forwards `approval` to `build`.
- `workers.start({…, approval, taskId})` stores `approval` (default `ask`) and
  `taskId` on the worker and forwards `approval` to `runner.run`.
- `workers.followup` reuses the worker's stored `approval`.
- `agent_hub_run` / `agent_hub_run_parallel` / `agent_hub_plan` accept an
  optional `approval` and forward it. `executeTask` records it in the run record
  (`store.recordRun` may ignore unknown fields; that is fine).
- `permissionSupported(adapter)` is returned as `permissionSupported` in
  `agent_hub_run` results so callers know when a mode was ignored.

## 4. Routes (`src/routes.js`)

All paths are relative to `/plugin/dsh-agent-deck`. Keep the existing Origin,
body-size and error handling.

### Overview additions

```js
tasks: tasks.list({ limit: 100 }),
worktrees: worktrees.list(),
approvals: approvals.list(),
pendingApprovals: approvals.pendingCount(),
models: models.list(),
coordination: {
  notes: coordination.listNotes().slice(0, 20),
  messages: coordination.listMessages({ limit: 20 }),
  unread: coordination.digest('architect'),
},
```

### Endpoints

| Method | Path | Body / query | Result |
|---|---|---|---|
| GET | `/tasks` | `stage`, `limit` | `{ok, tasks}` |
| GET | `/tasks/read` | `id` | `{ok, task}` or 404 |
| POST | `/tasks` | `{title, description?, agent?, model?, approval?, cwd?, files?, worktreeId?}` | `{ok, task}` |
| PUT | `/tasks` | `{id, ...patch}` | `{ok, task}` or 404 |
| DELETE | `/tasks` | `{id}` | `{ok, removed}` |
| POST | `/tasks/start` | `{id, wait?, timeout_seconds?}` | `{ok, task, pendingApproval?}` |
| POST | `/tasks/sync` | `{id}` | `{ok, task}` |
| POST | `/tasks/settle` | `{id}` | `{ok, task}` |
| POST | `/tasks/reopen` | `{id}` | `{ok, task}` |
| POST | `/tasks/stop` | `{id}` | `{ok, task}` |
| GET | `/worktrees` | `repo?` | `{ok, worktrees}` |
| POST | `/worktrees` | `{repo, name, start_point?, task_id?}` | `{ok, worktree}` |
| GET | `/worktrees/status` | `id` | `{ok, status}` |
| POST | `/worktrees/remove` | `{id, force?, delete_branch?}` | `{ok, result, pendingApproval?}` |
| POST | `/worktrees/prune` | `{repo}` | `{ok, result}` |
| GET | `/approvals` | `status?` | `{ok, approvals, pending}` |
| POST | `/approvals` | `{kind, summary, detail?, meta?, dedupe_key?, ttl_ms?}` | `{ok, approval}` |
| POST | `/approvals/decide` | `{id, decision:'approved'|'denied', by?}` | `{ok, approval}` |
| GET | `/models` | — | `{ok, catalog}` |
| POST | `/models/discover` | `{provider_id?, agent_id?, force?}` | `{ok, result, catalog}` |
| GET | `/coordination/notes` | — | `{ok, notes}` |
| POST | `/coordination/notes` | `{key, value}` | `{ok, notes}` |
| DELETE | `/coordination/notes` | `{key}` | `{ok, notes}` |
| GET | `/coordination/messages` | `to`, `limit` | `{ok, messages}` |
| POST | `/coordination/messages` | `{from, to, text, reply_to?}` | `{ok, message}` |
| POST | `/coordination/messages/read` | `{agent, cursor?, limit?}` | `{ok, messages, cursor, unread}` |
| POST | `/coordination/checkpoint` | `{id, summary, next?, blocker?}` | `{ok, checkpoint}` |

Approval gates (real, not cosmetic):

- `POST /tasks/start` with `task.approval === 'full'`: look for an `approved`
  approval whose `dedupeKey === 'task:' + id + ':full'` and `usedAt == null`.
  If absent, `approvals.request({kind:'task.full', summary:'Full-access task:
  '+title, dedupeKey:'task:'+id+':full', meta:{taskId:id}})` and return
  `{ok:true, task, pendingApproval}` without starting. If present, `consume(id)`
  then start.
- `POST /worktrees/remove` with `force === true`: same pattern with
  `kind:'worktree.force-remove'`, `dedupeKey:'worktree:'+id+':force'`.
- Non-force starts/removes do not require the queue.
- `permissionSupported` is surfaced in `/overview` per agent? Optional; at
  minimum `agent_hub_run` returns it.

### Tools (`src/tools.js`)

Register these seven, all returning one JSON string, all wrapped in
try/catch → `{ok:false,error}`:

| Tool | Parameters |
|---|---|
| `agent_hub_tasks` | `{action:'list'|'get'|'create'|'update'|'start'|'sync'|'settle'|'reopen'|'stop', ...}` |
| `agent_hub_worktrees` | `{action:'list'|'create'|'status'|'remove'|'prune', ...}` |
| `agent_hub_approvals` | `{action:'list'|'request'|'decide', ...}` |
| `agent_hub_models` | `{action:'list'|'discover', provider_id?, agent_id?, force?}` |
| `agent_hub_team_notes` | `{action:'list'|'get'|'set'|'delete', key?, value?}` |
| `agent_hub_team_messages` | `{action:'send'|'read'|'list', from?, to?, text?, reply_to?, cursor?, limit?}` |
| `agent_hub_checkpoint_worker` | `{id, summary, next?, blocker?}` |

`agent_hub_tasks` start should pass `exec` so `cwd` defaults to the session.
`agent_hub_tasks` results include the task; `start` includes
`pendingApproval` when gated (the tool does not auto-approve).
`agent_hub_worktrees` create/remove return the worktree/result.
`agent_hub_approvals` decide is user-only in the UI but callable by the
architect for requests it created; keep `by` default `'architect'` for tools and
`'user'` for routes.

Update `architect.js`'s prompt with one line: it may use
`agent_hub_tasks`, `agent_hub_worktrees`, `agent_hub_approvals`,
`agent_hub_models`, `agent_hub_team_notes`, `agent_hub_team_messages` and
`agent_hub_checkpoint_worker` in addition to the existing tools.

## 5. Client (`client/client.js`)

Keep exactly four settings tabs. Add sections inside the existing **智能体团队**
tab, in this order:

1. **任务板** — four columns (`待处理 / 进行中 / 待审查 / 已结算`), a compact
   create row (title, description, agent, approval), cards with start / stop /
   settle / reopen / open-worker; show `pendingApproval` inline.
2. **审批** — pending approvals with approve/deny buttons; decided history in a
   collapsed list; show expiry.
3. **工作树** — create form (repo, branch name, start point), list with
   branch/path/dirty/ahead, status refresh and remove (force is a second click
   that creates a pending approval).
4. Existing **Worker 会话**, then **外部架构师**, then **Team messages**.
   Worker rows show `approval`, `taskId` and checkpoint summary when present.
   Team messages shows notes (add/delete), recent messages and an unread count.

Providers tab: each provider card gets a **发现模型** button and, when
`overview.models.providers[id]` exists, chips for the discovered ids, its
`fetchedAt`, and a short error. Keep the existing static model list.

Use the existing `api()` helper and the existing `ah-*` CSS patterns; add new
classes only in the same stylesheet string. No new dependencies. Polling is the
existing 4 s overview poll; do not add a second timer.

## 6. Tests and acceptance

- New tests: `test/store-p5.test.mjs`, `test/routes-p5.test.mjs`,
  `test/tools-p5.test.mjs`, `test/adapters-permissions.test.mjs`,
  `test/workers-approval.test.mjs`; update `test/client-load.test.mjs` if the
  bundle's shape changes.
- `npm test` must stay green (existing 119 tests + new).
- `npm run check` must pass.
- Only after that: update `package.json` test list, README, `docs/verification.md`.
- Real desktop check is the architect's job, not the worker's.

## 7. Worker rules

- Stay inside your listed files.
- Do not run `npm test` (only your own test files) to avoid cross-worker races.
- No new dependencies; no network; no real git/CLI in tests.
- Do not edit `docs/p5-contract.md` or this file.
- Report files, endpoint/tool additions, tests, and any deviation.
