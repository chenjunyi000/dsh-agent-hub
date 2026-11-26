# Verification record

Date: 2026-11-23. Host: Windows 11, Node 24.14.1 (global CLI) / bundled Node (Desktop).
Target: DeepSeek Harness Desktop **0.2.1-rc.5**, profile `desktop`.

> 下面所有小节的括号日期就是那次跑的时间。**测试数字不要用旧的**（331 / 326 是 P5 / P7
> 当时的快照）；当前可用的数字在「2026-11-24 — docs truth pass」一节。同样地，旧段落里
> “Codex 从 `~/.codex/config.toml` 读模型” 已被 `codex app-server` 的 `model/list` 取代，
> “搜索 94 个模型、20 个框架” 是 P7 当时那台机器的计数（现在是实时算出来的）。

## 2026-11-24 — docs truth pass（本文所有新声明都来自这一跑）

核对时间：**2026-11-24 02:15–02:25（本地时间）**；测试数字取 **02:22** 那一跑。
仓库状态：这是一个**没有 `.git` 的工作副本**（`git status` 报 “not a git
repository”），所以无法引用 commit id；下面每条都能用列出的命令重现。
期间其它 worker 正在接线子智能体（`src/subagents.js` → `store.js` / `routes.js` /
`tools.js` / `client.js`），所以同一分钟内的数字可能已经变了。

### npm test / npm run check（本次自己跑的结果）

```powershell
npm test        # -> tests 461, pass 461, fail 0（27 个测试文件）
npm run check   # -> exit 0
```

`node --test test/subagents.test.mjs` → **15 tests, 15 pass**（子智能体 roster /
dependsOn 状态机，现已包含在 `npm test` 的脚本里）。

同一小时内发生过一次中间态，写在这里以免以后误以为是假数字：子智能体接线先落地、
断言还停在接线前的那一瞬，`npm test` 曾报 `438 / 436 pass / 2 fail`（`tools.test.mjs`
仍期望 19 个工具、`subagents.test.mjs` 仍期望 store 拒收该 section）。两个文件随后被
其它 worker 改到位，再跑就是 461/461/0。文档只采信上面这一行 461/461/0。

`node --check` 的 7 个目标是 `src/index.js`、`src/tasks.js`、`src/worktrees.js`、
`src/approvals.js`、`src/model-discovery.js`、`src/coordination.js`、`client/client.js`。

### 本机安装的 CLI（同一个 shell 里 `command -v` + `--version`）

| CLI | 版本 | 路径 |
|---|---|---|
| Claude Code | `2.1.325 (Claude Code)` | `%APPDATA%\npm\claude.cmd` |
| Codex | `codex-cli 0.169.1` | `%APPDATA%\npm\codex.cmd` |
| OpenCode | `1.19.6` | `%APPDATA%\npm\opencode.cmd` |
| Pi | `1.5.2` | `%USERPROFILE%\.pi\agent\bin\pi.cmd` |
| ZCode | `0.17.0` | `%USERPROFILE%\.local\bin\zcode.cmd` |
| DeepSeek (`dsh`) | `0.2.0-rc.2` | `%APPDATA%\npm\dsh.cmd` |

以下 CLI 本机**没有安装**，所以它们的模型探测器只可能返回错误：`kimi`、`omp`、
`muse`、`grok`、`command-code`、`cline`、`kilo`、`copilot`、`devin`、`hermes`、
`antigravity`、`harbor`。

### 实时模型探测（真子进程，不是 mock）

方法：用内存 store 调 `createModelDiscovery({ store }).discoverAgent(id, { force: true })`，
不注入 `runCommand` / `spawnProcess`，所以每个探测器都真的启动了本机 CLI。

| agent | 结果 | 行数 | 首个 / 示例 id | 耗时 |
|---|---|---|---|---|
| `claude` | ok | 5 | `default` · `opus` · `fable` · `sonnet` · `haiku` | 0.8 s |
| `codex` | ok | 12 | `default` · `gpt-6.2-sol` · `gpt-6.2-astra` · … | 5.5 s |
| `opencode` | ok | 48 | `opencode/beam-free` · `opencode-go/…` | 1.9 s |
| `pi` | ok | 3 | `default` · `cc-switch-open-code-go/glm-5.3-flash` · `…/deepseek-v4.1-flash` | 0.9 s |
| `zcode` | ok | 1 | `default` | 6.6 s |
| `deepseek` | ok | 42 | 见下方已知问题 | 7.1 s |
| `glm` | ok（静态） | 6 | `default` · `glm-5.3` · `glm-5.3-flash` · `glm-5.3[1m]` · `glm-5.3-flash[1m]` · `glm-5-turbo` | 0 ms |
| `mimo` | ok（静态） | 6 | `default` · `mimo-v2.6-pro` · `mimo-v2.6-pro[1m]` · `mimo-v2.6-flash` · `mimo-v2.5-pro` · `mimo-v2.5` | 0 ms |
| `harbor` | fail | 0 | 错误：`no verified model source` | 0 ms |
| 其余 11 个（未安装） | fail | 0 | 例如 `Oh My Pi model discovery could not start` | < 0.4 s |

Claude 行的显示名来自 `resolvedModel`（`opus` → `Claude Opus 5`、`fable` →
`Claude Fable 5.2`、`sonnet` → `Claude Sonnet 5`、`haiku` → `Claude Haiku 5.5`），每个
都报 `low/medium/high/xhigh/max`；Codex 除 `gpt-5.5`（只到 `xhigh`）外都是五档。
Pi 的两个非 default 行各带 `contextWindow`（1048576 / 1000000）。

### DeepSeek 的 ACP 模型 id 是服务端给出的 JSON 元组（已核实，非本插件 bug）

`dsh --profile acp` 的 `session/new` 直接把 model 的 `value` 发成
`"[\"ds\",\"deepseek-v4.1-flash\"]"`（一个 JSON 字符串，不是数组）。抓的原始帧：

```json
{ "value": "[\"ds\",\"deepseek-v4.1-flash\"]", "name": "deepseek-v4.1-flash" }
```

PandaCode 的 `parse_models_for` 用 `field(choice, "value") = value[key].as_str()`，
同样把这个字符串原样当成 id（`providers.rs:365`），所以我们的行为与源码一致：
**id 保持服务端原样**（切换模型时原样回传 `session/set_model`），显示名用 `name`
（`deepseek-v4.1-flash`）。不要按 `/` 拆开或改写它——那会变成 dsh 不认识的 id。
`default` 行仍然是“用 dsh 自己的配置”。

### 本次**没有**验证的东西（别当成已验证）

- 没有打开 DSH 桌面应用：所有 P5/P6/P7 的界面结论仍然是 2026-11-23/24 那几轮桌面验收的
  记录，本次没有重做。
- 没有带真实 Base URL + Key 打任何第三方 OpenAI 兼容 `/models` 端点；provider 探测只有
  注入 fetch 的离线测试。
- 没有跑真实的 worker / architect 轮次（没有消耗 CLI 额度）；resume、effort、权限 argv
  只有离线测试覆盖。
- 没有在 macOS / Linux 上跑。

## Automated tests

```powershell
cd dsh-agent-hub
npm test
```

Result: **331 pass, 0 fail** (25 test files).

```powershell
npm run check
```

Result: exit 0 (7 syntax targets: `src/index.js`, the five P5 modules, `client/client.js`).

| Area | What is checked |
|---|---|
| `detect.test.mjs` | where/which resolution, Windows `.cmd/.ps1`, version parsing, 6h cache, forced 10s throttle, npm latest, bad payloads, aliases |
| `runner.test.mjs` | stdin vs argv, JSONL parsing, ANSI cleanup, timeout, abort/tree kill, 2 MiB cap, concurrency/order, dispose |
| `adapters-resume.test.mjs` | Claude/Codex/OpenCode/Pi/ZCode resume flags, clean invocations, session-id parsing |
| `adapters-permissions.test.mjs` | exact Claude/Codex argv for `ask/auto/review/plan/full`, unknown mode/adapters, resume + approval ordering, prompt stays on stdin |
| `workers.test.mjs` | start/followup with native session id, persistence, wait:false, cancel, unsupported adapters |
| `workers-approval.test.mjs` | approval/taskId stored and forwarded, followup reuses the stored mode, failed turn keeps it |
| `tasks.test.mjs` | create/update/start/followup/sync/settle/reopen/stop/remove, wait:false + idempotent sync, caps, running guard |
| `worktrees.test.mjs` | detect, branch/path validation, duplicate refusal, status parsing, dirty refusal, non-forced remove, merged-only branch delete, prune |
| `approvals.test.mjs` | permission flag tables, request/dedupe, approve/deny, expiry, single-use consume, caps |
| `model-discovery.test.mjs` | provider `/models`, no key/bad URL, cache/force, `opencode models`, Codex config, provider→CLI fallback, secret redaction |
| `model-discovery-windows.test.mjs` | default runner starts a temp npm `.cmd` shim through `cmd.exe` (Windows-only) |
| `coordination.test.mjs` | notes CRUD/caps, message validation, mailbox cursor/readBy/unread/broadcast, checkpoint |
| `store-p5.test.mjs` | P5 sections persist, `getSection/setSection` allowlist/clone, worker approval/taskId/checkpoint, stats |
| `routes-p5.test.mjs` | every P5 endpoint, both approval gates, worktree cwd wiring, overview reconciliation of wait:false tasks |
| `tools-p5.test.mjs` | seven grouped tools, action routing, JSON errors, task start `exec` forwarding |
| `client-load.test.mjs` | one ModuleLoader closure, `react` only, both slot registrations, four tabs and P5 section classes |
| `mcp.test.mjs` | MCP auth/initialize/tools list/call, architect config/allowed tools, Claude-only validation |
| `router.test.mjs` | difficulty/quality/cost, candidates, cheap/balanced/best, installed fallback, missing-key exclusion |
| `routes.test.mjs` | existing routes, cross-site origin, body errors, `serveHttp` |
| `tools.test.mjs` | 19 tools registered, default agent/model, `model:auto`, provider env, cwd, concurrency, plan/profile |
| `store.test.mjs` / `providers.test.mjs` / `accounts.test.mjs` / `prompt.test.mjs` / `index.test.mjs` | persistence, secrets, accounts, prompt, composition/dispose |

## Real CLI

Installed detection (`where` + `--version`):

| CLI | Version | Path |
|---|---|---|
| Claude Code | 2.1.325 | `%APPDATA%\npm\claude.cmd` |
| Codex | 0.169.1 | `%APPDATA%\npm\codex.cmd` |
| OpenCode | 1.19.6 | `%APPDATA%\npm\opencode.cmd` |
| Pi | 1.5.2 | `%USERPROFILE%\.pi\agent\bin\pi.cmd` |
| DeepSeek | 0.2.0-rc.2 | `%APPDATA%\npm\dsh.cmd` |
| ZCode | 0.17.0 | `%USERPROFILE%\.local\bin\zcode.cmd` |

Claude Code headless smoke:

```text
entry: claude (C:\Users\30397\AppData\Roaming\npm\claude.cmd)
prompt: Reply with exactly the token AGENT_HUB_OK and nothing else.
result: ok=true, exitCode=0, duration=9429ms, output="AGENT_HUB_OK"
```

Persistent worker / native resume (real Claude Code):

```text
first turn:  session=02793345-6bde-4783-916d-85b2c9c6486c  output=FIRST_OK
followup:    same session, output='You asked me to reply with exactly "FIRST_OK" and nothing else.'
```

External CLI architect + MCP:

```text
command: agent_hub_architect_start, goal='Call agent_hub_agents once and count'
transport: Claude --mcp-config mcp-claude.json --strict-mcp-config
result:    ok=true, output="20 agents ...", mcpTools=11
```

## Desktop application — P5 acceptance (2026-11-23)

Application: `D:\Program Files\dah\DeepSeek Harness.exe`, `desktop` profile, CDP against
the renderer at `dsh-app://app/`. All checks below were done in the desktop app, not the web profile.

### Task board + approval gate + real Claude worker

Created a task in the UI:

```text
title:       桌面验收任务
agent:       claude
approval:    full
description: Reply with exactly SMOKE_DESKTOP and nothing else.
```

1. **Gate**: clicking 启动 created `task.full` in the approval queue and returned
   `pendingApproval`; the task stayed `pending` and no worker started.
   The UI showed the inline notice “「桌面验收任务」需要审批” and the 审批 card
   showed 批准 / 拒绝 with a 30-minute expiry.
2. **Approve + start**: clicking 批准 then 启动 consumed the approval (`usedAt` set),
   created `worker-4d195d48-4`, and moved the task to `in_progress`.
3. **Real worker**: Claude ran with the full-access flags and returned exactly
   `SMOKE_DESKTOP` (1 turn, 13.8k tok, $0.07, session `a2d15fab-...`).
4. **Reconciliation**: after restart, the next `/overview` poll moved the task to
   **待审查** automatically; no manual `/tasks/sync` was needed.
5. **Settle**: clicking 结算 moved it to **已结算 1**; state `stage: "completed"`.

### Worktrees

Real temp git repo, created from the UI form:

```text
branch: feat/ui-worktree
path:   C:\Users\30397\AppData\Local\Temp\ah-ui-repo-worktrees\feat-ui-worktree
status: 干净
```

Clicking 移除 removed the checkout without `--force`, kept the branch, and the record
became `已移除`. The directory was gone; `git branch --list feat/ui-worktree` still
listed the branch.

Force path (dirty tree) was exercised separately:

```text
worktree: feat/force-test, modified a.txt
移除     -> error "worktree has uncommitted changes"; 强制移除（需审批） armed
强制移除 -> worktree.force-remove pending; button stayed armed
批准     -> approval approved
强制移除 -> consumed; directory removed; branch feat/force-test kept; record 已移除
```

This proves the force path is a real approval gate, not a cosmetic button.

### Model discovery

Provider → OpenCode → 发现模型:

```text
opencode/beam-free
opencode/deepseek-v4.1-flash-free
...
opencode-go/deepseek-v4.1-flash
opencode-go/kimi-k3
```

This is the real `opencode models` catalog. The initial run exposed a Windows bug:
`execFile('opencode', …)` cannot start the npm `.cmd` shim. The default runner now
resolves the shim and wraps it in `cmd.exe /d /s /c` (the same helper as the CLI
runner); `test/model-discovery-windows.test.mjs` locks it down. Codex discovery also
reads the real `~/.codex/config.toml` (`gpt-6.2-astra`).

### Team coordination

Saved a shared note in the UI:

```text
key:   p5.acceptance
value: Desktop task loop verified: full gate -> approve -> Claude worker -> review -> settle.
```

It persisted in `state.json` `teamNotes` and survived a desktop restart.
The note's delete control removed it, and the task card's two-click 删除 removed the
settled task; both were confirmed through `/overview` (`tasks: 0`, `notes: 0`).

### P5-era other checks (layout superseded by P6)

- Settings navigation contained the plugin section; the four tabs were Chinese at the time.
- The P5 Teams tab rendered the task board, approvals, worktrees, team editor, worker
  sessions, external architect and Team messages inline. The P6 parity round moved those
  to the Project board and Architect & workers popover; see the P6 section above.
- `/plugin/dsh-agent-hub/health` → `200` `{ ok:true, agents:20, runnable:7 }`.
- `/plugin/dsh-agent-hub/overview` carries `tasks/worktrees/approvals/pendingApprovals/models/coordination`.

## Desktop application — P6 parity (final layout)

Date: 2026-11-23, DSH Desktop 0.2.1-rc.5, 1280×820 viewport.

### Settings width and four panels

The host settings plate is 800px by default. A scoped rule widens it only while
`.ah-settings` is mounted:

```text
[class*="_panel"]:has(.ah-settings) -> 1232px
.AnXs9G_content / _options         -> 1044px
.ah-settings                       -> 720px, centered
DSH settings nav                    -> unchanged
```

Verified by CDP `getBoundingClientRect` and screenshots:

- **Agents** — `Default agent`, `Default model`, `Agent updates`, `Project checks after turns`, `Installed agents` with expandable version/location/models rows, `Advanced`.
- **Providers** — `Sign-ins and keys`, collapsible rows with provider avatar, state word, Base URL/key/models/account body.
- **Agent teams** — `Classic team setup`, `Agent teams` + `New team`, `Lead guidance`, profile list (`Claude Code · 2 models`, `Active`, Edit/Delete), inline model editor.
- **Routing** — Model routing toggle, `Cheap / Balanced / Best` segmented control (no overlap), minimum chance, `Local heuristic`, Try routing.

Screenshots: `docs/agents-framework.png`, `docs/agents-providers.png`,
`docs/agents-teams.png`, `docs/agents-routing.png`.

### Architect & workers popover

- Header `Architect & workers`, `Team profile` picker + Save as.. + delete.
- `Architect · Plans & reviews` model row, `Lead guidance` + Reset.
- Numbered `Workers` with agent/model and Add, `At once` Unlimited, shared-checkout note.
- Footer `Use a single agent` / `Save setup`.
- Opened from the status card and from the composer Team button.

Screenshot: `docs/agents-team-popover.png`.

### Status card and composer

- Header pill `Team N`; popover heading `Ready for review` / `Team is working…` /
  `Team`, N tasks, worker rows (`agent · model`, Done/Working…/Needs attention/Failed),
  Team messages fold, Architect & workers / 任务看板 / Refresh.
- Composer `conversation.input.right` renders the Team button; click opens the popover.

Screenshot: `docs/agents-status.png`.

### Project board and drawers

- Full-screen overlay: `Project board`, `All projects`, four columns
  Pending / In progress / Review / Settled, stage dots, counts, empty placeholders.
- Task cards: title, two-line description, agent avatar + name + workspace, Start/Retry,
  running dot, error line.
- 400px detail: stage, agent/model/approval/worktree, description, Start/Settle/Reopen/Stop,
  two-click Delete, runs, persistent-worker transcript/live output, pending approval notice.
- `Add task`: title/description/agent/approval (Standard / Accept edits / Approve for me /
  Plan mode / Full access)/active worktree; POST `/tasks`.
- Header drawers: `Approvals N`, `Worktrees N`, `Workers N`, `Messages N`, `Architect`;
  one drawer at a time, closing the detail panel.
- Worktrees drawer verified with real `feat/force-test` / `feat/ui-worktree` records:
  create, refresh status, clean remove, dirty force-remove approval.

Screenshots: `docs/agents-board.png`, `docs/agents-board-detail.png`,
`docs/agents-approvals.png`, `docs/agents-worktrees.png`.

### Superseded P5 layout

Earlier in the P5 round the task board, approvals, worktrees and Architect/Workers
editor were inline in the settings Teams tab. That layout is gone; the settings tab
now mirrors PandaCode's Agent teams page, and those surfaces live in the Project
board / Team popover as described above.

## Desktop application — P7 picker + Chinese (final)

Date: 2026-11-24, DSH Desktop 0.2.1-rc.5, 1280×820.

### Searchable model picker

> 更正（2026-11-24 复核）：这一段记的是 P7 当时那台机器、静态目录还没拆掉时的画面。
> 那批 id（`claude-opus-4-1`、`claude-sonnet-4-5`、`glm-5`、`glm-4.7`、`mimo-v2-flash`）
> 已不在 `src/catalog.js` 里；现在 Claude 行的真实 id 是 `opus` / `fable` / `sonnet` / `haiku`，
> 计数也是实时算出来的（模型 = 所有 harness 模型行 + 提供方模型行；框架 = harness 数 + provider 行数），
> 而 `defaults` 现在带四个字段（多了 `providerId`）。

Opened from **智能体框架 → 默认模型**:

```text
搜索 94 个模型、20 个框架…
最近使用 1 · 团队 1
智能体框架: Claude Code / Codex / Kimi Code / OpenCode / GLM Coding Plan /
            Antigravity / Grok Build / MiMo Token Plan / Pi / DeepSeek / …
Claude Code (已安装): 默认 · claude-sonnet-4-5, claude-sonnet-4-5,
            claude-opus-4-1, claude-haiku-4-5, glm-5, glm-4.7, mimo-v2-flash
推理强度: 默认 / 低 / 中 / 高 / 极高 / 最高
```

- Selected `claude-opus-4-1` and 高; the picker closed and `/overview.defaults`
  contained `{ agent:"claude", model:"claude-opus-4-1", effort:"high" }`.
- The same picker opens from **架构师与工作智能体 → 架构师**, each worker row, and
  **任务看板 → 添加任务**. Screenshots: `docs/agents-picker.png`,
  `docs/agents-architect-picker.png`, `docs/agents-add-task.png`.
- GLM/MiMo (Claude plan aliases) and detect-only CLIs appear with `需配置` and are
  disabled in default/task pickers; installed harnesses are selectable.

### Reasoning effort

- Claude: `--effort low|medium|high|xhigh|max` verified against `claude --help`;
  exact argv covered by tests.
- Codex: `-c model_reasoning_effort="<level>"` before the trailing `-`.
- Other adapters ignore the value; the picker disables the row and says why.
- Effort persists in `defaults.effort`, worker records/profile workers, tasks, and
  the external architect; `agent_hub_run` falls back to `defaults.effort`.
- 326 tests pass; `npm run check` passes.

### Chinese UI

All plugin surfaces are Chinese: four settings tabs, Agents/Providers/Agent
teams/Routing panels, model picker, Architect & workers popover, status card,
Project board + drawers, approvals/worktrees/workers/messages/architect panels,
permission modes (标准 / 自动接受编辑 / 代理审批 / 计划模式 / 完全访问) and
effort labels. Product names, model ids, `agent_hub_*`, API values and raw logs
stay as-is.

Screenshots: `docs/agents-framework.png`, `docs/agents-providers.png`,
`docs/agents-teams.png`, `docs/agents-routing.png`, `docs/agents-picker.png`,
`docs/agents-team-popover.png`, `docs/agents-board.png`,
`docs/agents-add-task.png`, `docs/agents-status.png`.

## Packaging

```powershell
npm pack
```

Produces `dsh-agent-hub-0.1.0.tgz`. Install into the desktop profile with:

```text
dsh.cmd plugin --profile desktop add link:D:\aaa作业文件\yu\dsh-agent-hub
```

## Not verified / known gaps

- Architect breadth: every catalog harness with a verified headless adapter can lead (the source ZCode exclusion and detect-only rows are refused by name); verified for Claude Code and, in tests, Codex/ACP harnesses.
- Persistent workers are verified live for Claude only; Codex/OpenCode/Pi/ZCode resume is unit-tested.
- `openai`-compatible provider `/models` is unit-tested with injected fetch; no live third-party endpoint was called (no extra key was used).
- The approval queue is plugin-level. CLI-internal permission prompts still follow each CLI's own mode. A non-`ask` mode on a harness with no verified mapping (OpenCode/Pi/ZCode/Grok/DSH) is refused before a worker starts.
- CLI workers are still not members of the native DSH Agent Teams roster; that needs a public registration API.
- No OS-level file locks; write scopes are advisory. Worktree isolation is available but not a sandbox.
- macOS/Linux shims and real Gnome/KDE desktops are not tested.

## Live model discovery (source parity)

`src/model-discovery.js` now mirrors `pandacode-src/.../src-tauri/src/providers.rs`:
Claude's `initialize` control response, Codex's app-server `model/list`, `opencode models`
and the provider `/models` endpoint. Static release ids were removed from `src/catalog.js`.

Real run on this host (not mocked):

```
claude  -> default, opus(Claude Opus 5), fable(Claude Fable 5.2), sonnet(Claude Sonnet 5), haiku(Claude Haiku 5.5)
codex   -> default, gpt-6.2-sol, gpt-6.2-astra, gpt-6.1-terra, gpt-6.1-sol, gpt-6-astra, …
opencode-> 48 provider/model rows
```

Each row also carries `description`, `reasoningEfforts` (filtered to low|medium|high|xhigh|max),
`defaultReasoningEffort` and `contextWindow`; the picker renders those and states
"实时模型 · N 个可选 · 更新于 HH:MM" with a refresh (`force:true`) / retry control.

## P13/P14 — worker scope, architect breadth, brand marks

- `npm test` → 523 pass / 0 fail (27 files); `npm run check` → exit 0.
- Live probes (real subprocesses): claude 5 rows (opus/fable/sonnet/haiku), codex 12,
  opencode 48, pi 3, zcode 1, dsh 42, glm/mimo 6 each (static), harbor has no source.
- Architect: every catalog row with a verified headless adapter may lead except ZCode;
  resume sidecar `architect-sessions.json`; stall breaker 8 wakes / one continuation /
  20-minute silence watchdog / one retry (verified in test/index.test.mjs).
- Worker dispatch surface: `WORKER_ALLOWED_TOOLS` (11) served by a second scoped bridge
  `<stateDir>/mcp-worker.json`; out-of-list calls answer JSON-RPC `-32602` and the server
  keeps serving (verified end-to-end by spawning bin/agent-hub-mcp.mjs in a test).
- Brand marks: 19 upstream assets embedded in the single-module client (254,848 bytes),
  monochrome inline with currentColor, PNG/SVG colour marks as data URIs, harbor keeps
  the lettered tile. Regenerate with `node scripts/build-provider-logos.mjs`.
- NOT re-verified this round: the DSH desktop UI (no CDP session was started). The
  previous desktop acceptance (2026-11-23/24) still stands for the surfaces it covered;
  the new picker/logos/子智能体/更新/审批 sections are covered by the 52 client render
  tests, not by a desktop screenshot.
