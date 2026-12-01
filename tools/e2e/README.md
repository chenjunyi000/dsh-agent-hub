# Real end-to-end diagnostics

These scripts drive the plugin's real modules outside DSH. They are not unit
tests: they start the CLIs installed on this machine and cost whatever those
CLIs' model calls cost.

## `team-dispatch.mjs` — two real workers, one real team snapshot

```powershell
node tools/e2e/team-dispatch.mjs
node tools/e2e/team-dispatch.mjs --harnesses claude,codex
node tools/e2e/team-dispatch.mjs --timeout 180 --keep
```

### What it actually starts

1. A throw-away directory under the OS temp directory, containing:
   - a real git checkout (`git init`, one `README.md`, one commit);
   - a private `state.json` (the only store file this run uses);
   - an empty private `secrets.json` (mode `0600` where the OS supports it).
2. The plugin's real composition path:
   - `createStore({ file: <temp>/state.json })`
   - `createDetector({})`, followed by real `--version` probes
   - `createSecrets({ file: <temp>/secrets.json })`
   - `createHarnessDrivers` + `withDrivers(createRunner(...))`, the same
     driver-wrapped runner composition `src/index.js` uses
   - `createWorkers({ store, detector, runner, secrets, onWorkerResult })`
   - `createTeamState({ store })`

   The desktop-only host services (the worker MCP bridge, accounts/connection
   pool, subagent scheduler) are not wired; the worker-manager and team
   snapshot path under test is the real one.
3. Two real workers, queued through `createWorkers.createQueued` and launched
   through `createWorkers.pumpQueued` (the durable queued-start path):
   - worker A: the pair's first harness (default `claude`), scope `notes/a.txt`,
     content `PONG-A`;
   - worker B: the pair's second harness (default `codex`; the run may fall back
     to `pi`), scope `notes/b.txt`, content `PONG-B`.
   Both use permission mode `full` so the CLI's own sandbox bypass applies to
   the temp checkout. The scopes do not overlap.
4. The team snapshot, written through the real `createTeamState` methods:
   - `startObjective` -> `running`
   - `markDispatch` -> dispatch watermark `1`
   - `markTurnEnd` after dispatch -> `waiting`
   - both workers settle and `onWorkerResult` -> `markWorkerResult` advances the
     dispatch watermark once per worker
   - `finishTeam` -> `completed` with a persisted summary.

### Required assertions

The run fails (exit code `1`) unless all of these pass:

- both workers were observed `queued` (created) and `running` (launched), and
  settled in the hub's terminal success state `idle`;
- `mapWorkerForFinish` maps both rows to the team model's `completed` (the hub
  record itself has no `completed` status; `idle` is the hub's settled state);
- `notes/a.txt` exists and its bytes are exactly `PONG-A`; `notes/b.txt` exists
  and its bytes are exactly `PONG-B` (no trailing newline);
- each worker's `lastOutput` contains its marker;
- `onWorkerResult` fired for both workers, each worker's `resultRevision` is at
  least 1, and the team snapshot's `dispatchRevision` advanced by 2 after the
  dispatch baseline; `lastResultAt` is set;
- the team snapshot really went `running -> waiting -> completed` through the
  store;
- at least two real CLI processes were spawned (recorded with their PIDs).

Extra files outside the two declared scopes are reported as an observed issue
and fail the "only expected files" check, because a worker that ignores its
advisory scope is a real finding.

### Output

The final block between `----- BEGIN E2E SUMMARY -----` and
`----- END E2E SUMMARY -----` is plain text made to be pasted into a report. It
contains:

- the actual harness names and versions, wall-clock duration, and attempt count;
- per-worker status history, `resultRevision`, mapped team status, result tail,
  file size and SHA-256;
- the dispatch-watermark delta and `onWorkerResult` count;
- the team scope and status flow;
- the spawned process list with PIDs and executable basenames;
- `errors`, `unimplemented / failed steps`, and observed issues;
- on failure, the last 20 lines of each worker's `liveOutput` (sanitized).

Secrets of the shapes `sk-…`, `ghp_…`/`github_pat_…`, JWTs, `Bearer …`,
`api_key=…`, and similar are redacted before printing. The user's home
directory is replaced with `~`, so no complete profile path is printed.

`--keep` retains every temp directory on success too. The final failed
attempt is always retained for diagnosis; earlier fallback attempts are removed
unless `--keep` is set. The final summary says whether the last directory was
kept.

### Behaviours the summary surfaces instead of hiding

- A CLI can write exact bytes and still return a differently-cased reply (Pi
  was observed returning `pong-b` for a file containing `PONG-B`). The byte
  check stays case-sensitive; the result-text marker check is
  case-insensitive, and the difference is reported as an observed issue.
- Protocol drivers (Codex app-server, Pi RPC, ACP, ZCode) launch their own
  process rather than going through `createRunner`'s argv path. The script
  instruments each driver's `spawnImpl`, so the report names the real
  executable and PID instead of inferring it from a file change.
- A failed first pair is listed in `attempt details` and in `observed issues`;
  the run does not silently report only the successful fallback.

### Harness choice

By default it detects the CLIs and tries the first installed pair from:

```
claude+codex, claude+pi, codex+pi, pi+opencode,
claude+opencode, codex+opencode, claude+zcode, codex+zcode
```

If the first pair fails (not signed in, provider error, CLI regression), it
retries the next installed pair with a fresh temp state and checkout and shows
both attempts in the summary. Use `--harnesses` to pin one pair.

The process list is collected by instrumenting each harness driver's
`spawnImpl` (the argv runners and the protocol drivers: Codex app-server, Pi
RPC, ACP, ZCode). Cleanup kills such as `taskkill.exe` are excluded. This is how
the summary can name the executable and PID of each worker CLI rather than only
asserting that a file changed.

`--timeout` is the overall budget in seconds (default `240`), covering
detection, both attempts if a fallback runs, and the worker turns.

### What this diagnostic does not do

- It does not start the DSH `Session`/engine, the architect, or the resident
  pump. It tests the worker manager and the team snapshot, not the chat UI.
- It does not wire the desktop-only host services (worker MCP bridge,
  accounts/connection pool, subagent scheduler). Those are optional for this
  dispatch path; the store, detector, runner, harness drivers, worker manager
  and team snapshot are the real ones.
- It does not create worktrees or sub-workers.
- It does not clear or copy any CLI login. Each CLI uses the login already on
  this machine; that is why the default worker model is `default`.
- It does not touch the real hub state. The CLIs may still update their own
  history/config files, as any real CLI run does.

## `engine-turn.mjs`

See the header comment in [engine-turn.mjs](./engine-turn.mjs) for the
single-harness engine diagnostic. It covers the DSH `Session` and engine path;
`team-dispatch.mjs` covers the worker/team dispatch path.
