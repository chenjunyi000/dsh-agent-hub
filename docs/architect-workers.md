# 架构师与工作智能体：编排契约

> 本文按**当前工作区代码**整理，描述已经落地的行为，不把规划写成事实。无法只靠静态阅读确认的运行时/跨进程行为标为「未验证」。行号以当前 checkout 为准，重构后会漂移，优先看符号名。
>
> 代码入口：`src/architect.js`、`src/workers.js`、`src/tools.js`、`src/team-state.js`、`src/team-pump.js`、`src/orchestrator/*`、`src/coordination.js`、`src/routes.js`、`client/client.js`。`src/team-sessions.js` 只负责把宿主会话/worker 投影成前端行，不参与编排决策。

---

## 1. 概念与角色

### 1.1 五类对象

| 对象 | 是什么 | 关键代码 | 持久化 |
|---|---|---|---|
| **外部 CLI 架构师** | 由 `createArchitect().start()` 启动的一次/多轮 headless CLI 回合；回合内通过 agent-hub MCP 调用派发工具。它是真正的外部进程，不是模拟角色。 | `src/architect.js` | 原生会话 ID 与待审查批次写在 `architect-sessions.json`；团队状态写在 `state.json` 的 `teams` 段。 |
| **会话 lead** | 直接回答用户 DSH 会话的 CLI（`engine.js`），与外部架构师共用同一套团队工具和规则，但**回合收尾不写团队生命周期状态**。 | `src/engine.js`、`src/lead-prompt.js` | 原生绑定在引擎内部；团队快照在派发水位/`finish_team` 时出现。 |
| **直接 worker** | `agent_hub_worker_start` 建立的持久 CLI worker。保留原生会话，可 `followup`，也可用 `agent_hub_subagents` 带一层子 worker。 | `src/workers.js` | `state.json` 的 `workers` 段（最多 60 行）。 |
| **子 worker** | 直接 worker（或架构师）的一层子 roster；不能再带子 worker。 | `src/subagents.js` | `state.json` 的 `subagents` 段（每父最多 8，总计 200）。 |
| **团队快照** | 每个 dispatch scope 一份 `TeamSnapshot`，记录状态、目标、轮次、派发/审查水位与最终成员。 | `src/orchestrator/model.js`、`src/team-state.js` | `state.json` 的 `teams` 段，最多 50 份；超限时先淘汰最早插入的已结算快照，没有则淘汰最早插入的其他快照。 |

### 1.2 两条 lead 路径的差别

| 路径 | 启动 | 回合结束时写什么 | 泵是否唤醒 |
|---|---|---|---|
| 外部 CLI 架构师 | `POST /architect/start` 或 `agent_hub_architect_start` → `createArchitect.start()` | 成功且团队尚未 `completed` 时写 `waiting`；暂停写 `paused`；失败写 `failed`；只有 `finish_team` 能写 `completed`。 | 会。泵只处理 `waiting` 快照。 |
| 会话 lead | 用户在 DSH 会话里发消息，由 `engine.js` 跑 CLI | 回合收尾不写 `waiting/paused/failed`；`markDispatch` 可能在首次派发时创建/推进 `running` 快照，`finish_team` 才写 `completed`。 | 不会。泵唤醒的是 `architect.start()`，不是宿主会话。 |

因此：**`overview.team` 的 `waiting` 主要属于外部架构师路径**。会话 lead 的团队卡在首次派发后通常是 `running`，直到 `finish_team` 或路由控制改变它；这是实现现状，不是文档遗漏（见 §8.9）。

### 1.3 dispatch scope：团队身份字符串

scope 是团队/派发身份的唯一键，不是普通标签。三个来源：

| 调用面 | 构造 | 示例 |
|---|---|---|
| 外部架构师 | `architectTeamScope(teamProfileId, architectScope)`：`team:<id>` + `/architect:<architectScope>`；`architectScope` 自身已带 `architect:` 前缀，所以字符串里会出现**两个** `architect:`。 | `team:default/architect:architect:ab12…` |
| 会话 lead | `dispatchScopeOf()`：`team:<id>` + `/lead:<sessionId>`。 | `team:default/lead:session-42` |
| 无团队绑定 | 只有 `lead:<sessionId>`，否则 `global`。 | `global` |

`architectScope` 的双前缀是现有契约，不是笔误：`src/architect.js:142-148` 先加前缀，`src/tools.js:668-682` 再加一次；`src/team-state.js:205-214` 的 `teamScopeOwner` 只剥一层，得到 `architect:<hash>`，正好与 worker 行里存的 `architectScope` 对齐。改格式会同时破坏 `finish_team`、`team_state`、泵和文件租约的归属判断。scope 键最长 400 字符；`__proto__`/`constructor`/`prototype` 会被 `team-state.js` 拒绝。

`selectTeamWorkers(workers, scope)` 按 owner 选成员：

- 有 `team:<id>` 时，先排除 `teamProfileId` 明确属于别队的行；
- 有 `architect:` 时，只留 `worker.architectScope` 完全相等的行；
- 有 `lead:` 时，只留 `worker.leadSessionId` 完全相等的行；
- 只有 `team:<id>` 时，保留带 lead/architect 归属的行；
- `global` 只看到无归属的旧行。

所以一个会话不能通过 `finish_team` 结束另一个会话或另一个架构师的 worker。

### 1.4 角色可见性（工具面）

| 执行面 | 入口/实现 | 能看到的工具 | 说明 |
|---|---|---|---|
| 外部架构师 / 会话 lead 的可写回合 | `openTurnMcp()` 的完整 catalog（`src/turn-mcp.js:27-57`） | 除 `agent_hub_architect_start` 外的全部已注册工具 | 只读沙箱会再过滤到 `READ_TOOLS`（`src/turn-mcp.js:9-16`）。 |
| 直接 worker / 子 worker | worker MCP 桥（`src/mcp.js:31-43`） | `agent_hub_run`、`agent_hub_run_parallel`、`agent_hub_subagents`、`agent_hub_worker_start`、`agent_hub_worker_list`、`agent_hub_worker_read`、`agent_hub_worker_cancel`、`agent_hub_checkpoint_worker`、`agent_hub_team_notes`、`agent_hub_team_messages`、`agent_hub_tasks` | **没有** `agent_hub_worker_followup`、`agent_hub_finish_team`、`agent_hub_team_state`；`mcp.js` 的 server 端也只列这个子集，不是靠提示词隐藏。 |
| 宿主浏览器 | `/overview`、`/team/control`、`/coordination/*` | 路由，不是模型工具 | 控制按钮只操作快照，不直接推进架构师回合。 |

`finish_team` 和 `team_state` 的 handler 还会再检查 `exec.worker`，所以即使 worker 绕过 MCP 直接摸到宿主注册表，也会被拒绝（`src/tools.js:2361-2367`、`2430-2436`）。

---

## 2. 状态机

### 2.1 团队状态

`TEAM_STATUS` 定义在 `src/orchestrator/model.js:10-18`：

| 状态 | 含义 | 当前谁会写 | 离开该状态 |
|---|---|---|---|
| `ready` | 已定义，但**当前没有生产写入者**。调度器可以“判定 ready”，但不会落库。 | 无 | 无（只存在于模型/测试输入）。 |
| `running` | 团队有回合在跑，或刚创建/刚恢复。 | `createTeam` 默认；架构师启动；`markDispatch` 首次派发；`/team/control` resume。 | 架构师结束 → `waiting`/`paused`/`failed`；控制 → `paused`；重启恢复 → `interrupted`；`finish_team` → `completed`。 |
| `waiting` | 外部架构师回合成功结束、团队尚未 `completed`，但还有 worker 未结算，等泵唤醒审查。 | 仅 `architect.js` 收尾（`ok`、未暂停、未完成）。 | 泵唤醒期间由架构师重新写 `running`，或判定 `paused`。 |
| `paused` | 用户暂停/停止、架构师暂停、泵判定无进展。 | `/team/control`、架构师收尾、泵 `syncPaused`。 | 用户 resume → `running`；`finish_team` → `completed`。 |
| `completed` | `finish_team` 接受。 | 仅 `team-state.finishTeam` 成功。 | 控制面冻结；pause/stop/resume 都拒绝；`architect.start` 仍可重写（见 §8.18）。 |
| `failed` | 架构师抛出异常，或最后一次回合失败。 | 架构师 `catch`/收尾。 | 可 `finish_team`（若 worker 都已结算），也可 resume。 |
| `interrupted` | 上一个进程里是 `running`/`waiting`，重启恢复时改写。 | 仅 `recoverTeams()`。 | 只能显式 resume；不会自动继续。 |

**当前没有 `ready` 的写入路径**：`nextAction` 的 `kind: 'ready'` 只让泵跳过（并在有 sidecar 待审查时改判为 review），不会把快照改成 `ready`（`src/team-pump.js:526-543`）。前端也没有 `ready` 的 chip 映射（见 §7.3）。

### 2.2 团队迁移与代际

```
createTeam ──> running
                 │ 架构师收尾 ok
                 ├──────────────> waiting ──泵判定──> paused
                 │                   │
                 │                   └─泵/路由 resume──> running
                 │ 架构师暂停/失败
                 ├──────────────> paused / failed
                 │
                 ├─用户 pause/stop──> paused
                 │
                 ├─finish_team ok──> completed（冻结）
                 │
                 └─重启恢复────────> interrupted ──显式 resume──> running
```

| 字段 | 语义 | 谁改 | 约束 |
|---|---|---|---|
| `generation` | 控制代际。用户 pause/stop、`/team/control` resume、重启恢复各 +1；**架构师正常启动不 +1**，架构师收尾写 `paused` 和泵 `syncPaused` 也不 +1。 | `pauseTeam`/`stopTeam`/`resumeTeam`/`recoverTeams` | 泵在一次 turn 前捕获它，await 返回后不一致就丢弃写回（`finishSuccess`/`finishFailure`），防止旧回调覆盖新代际。 |
| `round` | 同一 scope 的工作轮次。首次为 1；向已有快照再次启动架构师时 +1。 | `architect.js` 启动段 | 不是锁；只用于展示和判断“新的一轮”。 |
| `dispatchRevision` | 成功派发的水位。 | `markDispatch`；`finish_team` 成功时再 +1。 | 只统计真正创建/恢复的 worker；失败的调用不推进。 |
| `reviewedRevision` | lead 已审查到的派发水位。 | 泵成功唤醒后取 max(current, 捕获值)。 | 如果审查期间又派发了新工作，保留新水位未审查，泵会再唤醒。 |
| `coordinationRevision` | 协调消息水位。 | **当前没有生产写入者** | 只有模型/测试/手工状态会设置；因此调度器第 7 分支在正常运行时不可达。 |
| `reviewedCoordinationRevision` | 已审查的协调水位。 | 泵在 `lastTurnKind` 为 `update`/`coordination` 时推进。 | 同样受上面的写入缺口影响。 |
| `stalledWakes` | 连续无进展唤醒计数。 | `wakeLead` 每次 +1；`consumePendingTurn` 在 `kind === null` 时归零；泵成功唤醒不清零。 | 到 8 时泵在“还有 worker 在跑”的情况下返回 `hold`（见 §8.8）。 |
| `continuedRevision` | 已经发过“继续”的那次派发水位。 | 泵 reserve `continue` 时写入。 | 阻止同一水位反复发继续提示。 |
| `pendingTurn` | 已保留但尚未消费的 lead 回合。 | 泵 `wakeLead` 写入；`consumePendingTurn` 清空；暂停/停止/恢复/重启恢复清空。 | TTL 60 秒；字段见 §4.3。 |

### 2.3 Worker 状态（宿主持久化视角）

`state.json` 的 `workers[].status` 只接受以下值（`src/store.js:504-508`）：`queued | running | parked | idle | failed | cancelled | interrupted`。**没有 `waiting`、`completed`、`stopped`**；这些是 orchestration 模型/前端投影的词汇。

| 状态 | 含义 | 进入 | 离开 |
|---|---|---|---|
| `idle` | 上一回合成功结算，进程已退出，原生会话可续。 | 新 worker 无需排队时先写 `idle`，随即 `runTurn` 改 `running`；回合成功且无子任务时写 `idle`。 | followup → `running`。 |
| `queued` | 还没拿到文件租约/并发名额；或空回复后的自动续跑交接；或重启后待恢复。 | `start()` 的 `queueGate`；`runWithReviews` 遇到跨队租约；空回复 nudge；重启恢复。 | 获得名额 → `running`；取消 → `cancelled`；无法恢复 → `interrupted`。 |
| `running` | 有 runner 正在跑。 | `runTurn` 持久化；failover 重试。 | 成功 → `idle`/`parked`；失败/看门狗 → `failed`；取消 → `cancelled`；连接变化 → `failed`/`interrupted`。 |
| `parked` | 父 worker 回合成功，但还有子 worker 未结算，等子报告后接回同一原生会话。 | `runTurn` 检测 `children.hasPending()`。 | 子报告到达 → `running`（review turn）→ `idle`/`failed`。 |
| `failed` | 回合失败、两次空回复、静默看门狗、子会话不可用等。 | `runTurn`/`queueTurn` 的异常路径。 | followup 可重试；`finish_team` 会阻塞，直到被取消/遗弃。 |
| `cancelled` | 用户显式取消；保留 `sessionId` 以便之后 followup。 | `cancel()`。 | 可 followup。 |
| `interrupted` | 重启时发现上一进程留下 `running` 行；或启动前连接变化。 | `store.js` 的恢复规范化；`runWithReviews` 的连接检查。 | 需要重新提交/恢复；`finish_team` 阻塞。 |

`abandoned` 不是持久化状态，而是**结算模型的布尔标记**：`mapWorkerForFinish()` 把 `cancelled` 映射成 `stopped + abandoned: true`；`settleChildren()` 也会给未结算子行写 `abandoned: true`。`finish_team` 的通过条件是“每个 worker 都是 `completed` 或 `abandoned`”。

```
新建 ──无排队──> idle ──followup──> running
  └──有排队/跨队租约──> queued ──名额/租约──> running
                                              ├─成功且无子任务──> idle
                                              ├─成功但有子任务──> parked ──子报告──> running
                                              ├─失败/超时/两次空回复──> failed
                                              └─用户取消──> cancelled
重启：running ──> interrupted（有 childReviewPending 时 → parked）
     queued ──> 按 queuedStart/最后一条 prompt 恢复，或 interrupted
     parked ──> 续接子任务审查
```

Worker 没有 `generation` 字段；它用 `turns`（已结算逻辑回合数）、`failovers`（换模型/账号重试次数）、`connectionEpoch`（连接代际）表达“代际”；子 roster 另有 `attempt`/替换链的概念。`nudged`/`timedOut`/`resumePrompt` 是辅助字段，真实 store 会丢弃一部分，`src/workers.js` 用进程内 Set 兜底。

### 2.4 结算模型中的 worker 状态

`src/team-state.js:258-288` 的映射用于 `finish_team` 和泵：

| 宿主行 | 结算模型 | 是否阻塞 finish |
|---|---|---|
| `idle` / `completed` | `completed` | 否 |
| `cancelled` | `stopped` + `abandoned: true` | 否；但进程仍在停止时会先报“still stopping” |
| `failed` | `failed` | 是 |
| `running` | `running` | 是 |
| `queued` | `queued` | 是 |
| `parked` | `parked` | 是 |
| `stopped` | `stopped` | 是（未带 `abandoned` 时） |
| `waiting` | `waiting` | 是 |
| `interrupted` / 未知 | `failed` | 是（未知状态绝不当作“完成”） |

`assertFinishable()` 只认 `completed` 或 `abandoned`；即使全部结算，只要有 worker 的 `sessionId` 仍在 `runningSessionIds` 里，也会返回专用的“仍在停止”错误（`src/orchestrator/model.js:309-325`）。

### 2.5 子 worker 状态

`src/subagents.js` 的 roster 只有 `idle | running | done | failed | blocked`，**没有 `cancelled`**：

- `cancel()` 写 `failed` + `stopped: true`，并在 `reason` 里保留 `cancelled: …`；依赖它的兄弟会变成 `blocked`。
- `assign()` 在依赖未完成时写 `blocked`（任务保留），依赖完成后由 `settle()` 回到 `idle`。
- `checkpoint()` 不结束回合：有 blocker 写 `blocked`，清空 blocker 且依赖满足时回到 `idle`；`running` 行保持 `running`。
- `complete({ ok: false })` 写 `failed`，并让依赖它的兄弟 `blocked`。
- `nextReady()` 只选 `idle`、依赖全 `done`、队列原因为空的最旧行。

一个已存在的子 worker 不能再当父（`createRow` 会拒绝“a sub-worker cannot start sub-workers”）。每父最多 8 个，总计 200；`dependsOn` 最多 30 个同父兄弟 id，且必须是此前已返回的 id，环会被拒绝。

---

## 3. 工具表

### 3.1 总表

可见性：**L** = 外部架构师/会话 lead 的完整工具面；**W** = worker MCP 桥的白名单；**—** = 不可见。参数只列模型可传的公开字段（内部字段不列）。

| 工具 | 作用 | 主要参数 | 返回（JSON 字符串） | L | W |
|---|---|---|---|---|---|
| `agent_hub_run` | 一次性派发 | `prompt`（必填）、`agent`、`model`、`effort`、`provider_id`、`approval`、`readOnly`、`route_mode`、`files`、`cwd`、`timeout_seconds` | `{id, ok, agent, model, output, error, timedOut, cancelled, …}` | 是 | 是 |
| `agent_hub_run_parallel` | 批量一次性派发 | `tasks`（1–24，每项含 `prompt`，可选 `key`/`name`/`agent`/`model`/`effort`/`provider_id`/`route_mode`/`files`/`approval`/`readOnly`/`dependsOn`/`replaces`/`replaceReason`/`cwd`/`timeout_seconds`）、`max_concurrency` | `{ok, maxConcurrency, elapsedMs, results, duplicates, failed, pending}` | 是 | 是 |
| `agent_hub_worker_start` | 启动持久 worker | `prompt`（必填）、`agent`、`model`、`effort`、`provider_id`、`name`、`files`、`read_only`、`cwd`、`timeout_seconds`、`wait` | `{ok, worker}`；`wait:false` 时返回刚启动/排队的行 | 是 | 是 |
| `agent_hub_worker_followup` | 续接持久 worker | `id`、`prompt`（必填）、`key`、`timeout_seconds`、`wait` | `{ok, worker}` | 是 | **否** |
| `agent_hub_worker_read` | 读一个 worker | `id` | `{ok, worker}` | 是 | 是 |
| `agent_hub_worker_list` | 列 worker | 无 | `{ok, workers}`（最多 30） | 是 | 是 |
| `agent_hub_worker_cancel` | 取消 worker | `id` | `{ok, worker}`；保留 `sessionId` | 是 | 是 |
| `agent_hub_finish_team` | 结束团队 | `summary`（必填）、可选 `sessionId` | `{ok, completed, summary, scope}`；拒绝时 `{ok:false, completed:false, error, errors, unsettled}` | 是 | **否** |
| `agent_hub_team_state` | 读团队快照+成员 | 无 | `{ok, scope, completed, status, dispatchRevision, team, members}` | 是 | **否** |
| `agent_hub_team_directory` | **不存在** | — | — | — | — |
| `agent_hub_subagents` | 一层子 roster | `action`（`roster/spawn/dispatch/assign/checkpoint/complete/cancel/next/digest`）及对应字段 | 按 action 返回 `{ok, subagent(s), digest, worker, …}` | 是 | 是 |
| `agent_hub_team_messages` | 团队邮箱 | `action`（`send/read/list`）、`from`、`to`、`text`、`key`、`urgent`、`reply_to`、`agent`、`cursor`、`limit` | send：`{ok, message, messageIds, duplicate, delivery?}`；read：`{ok, messages, cursor, unread}`；list：`{ok, messages}` | 是 | 是 |
| `agent_hub_team_notes` | 团队便笺 | `action`（`list/get/set/delete`）、`key`、`value` | `{ok, scope, notes\|note\|deleted}` | 是 | 是 |
| `agent_hub_checkpoint_worker` | 保存 worker 检查点 | `summary`（必填）、`id`、`next`、`blocker`、`key` | `{ok, checkpoint}` | 是 | 是 |

补充：

- `agent_hub_agents`、`agent_hub_route_models`、`agent_hub_architect_start`、`agent_hub_plan`、`agent_hub_profile`、`agent_hub_tasks`、`agent_hub_worktrees`、`agent_hub_approvals`、`agent_hub_models`、`agent_hub_updates` 也在 `registerTools()` 中注册，但不属于本文的团队契约；它们不改变上面的状态机。
- 所有工具都返回紧凑 JSON 字符串；失败通常是 `{ok:false, error}`，不是抛给模型的异常。
- `agent_hub_run_parallel` 的 24 项上限、`max_concurrency` 1–8、`timeout_seconds` 1–1800（默认 600）来自工具 schema/`timeoutOf()`。

### 3.2 `run_parallel` 的键、依赖与替换

- `key`：≤80 个 `[A-Za-z0-9_-]`；同一 `(scope, key)` 的**请求哈希**相同才复用。请求哈希包含 agent、prompt、model、effort、providerId、route、files、cwd、timeout、approval、readOnly、dependsOn、replaces/reason、workerId（`dispatchContentHash`）。
- 不传 `key` 时自动生成 `auto-N`，**不参与幂等**，也不会写进可复用的 dispatch 记录。
- `dependsOn` 只能引用**本批更早的 key**，或上一次调用已经存在的 key；自引用、前向引用、未知 key 都直接拒绝。依赖失败/取消/缺失时，依赖者在本批标记 `failed` 且 `neverStarted: true`，不占并发名额；依赖仍在跑或仍在排队时，最终标记 `pending` 并给原因。
- `replaces` 只能指向“失败回合”或“已完成但被 lead 判定结果不合格”的 key；替换链最多 3 次尝试（首次 + 2 次替换），再失败就必须报告。
- 可写项中**声明了 `files`** 的项必须两两不重叠，否则整批拒绝；`readOnly` 项可以重叠。`[]` 参与重叠比较（等于整个 checkout）；完全不声明 `files` 的项不进入批内写作用域冲突检查（与 `agent_hub_run` 的旧行为一致）。
- 跨队文件租约被占用时，该项标 `queued`，保留原因，不启动，也不占名额；最终出现在 `pending`。

### 3.3 `finish_team`

流程（`src/tools.js:2348-2423` → `src/team-state.js:476-533`）：

1. 拒绝 `exec.worker`（worker 不能结束自己所在的团队）。
2. `summary` 必须非空；存储时按快照上限截到 4000 字符。
3. 用 `dispatchScopeOf()` 得到 scope；`selectTeamWorkers()` 从 store 的 `workers` 中选成员（store 最多保留 60 行）。
4. 先 `ensureTeam(scope, …)`，即使随后拒绝，也留下/保留一份可恢复的快照（新建时为 `running`）。
5. 对每个成员做“仍在停止”检查：已结算但 session 仍在跑、或 `cancelled` 且 `hasRunningTurn` 为真，都返回 `FINISH_STOPPING_ERROR`。`finishTeam()` 内部还支持 `stoppingTurns`，但当前工具调用没有传这个 option。
6. `assertFinishable()`：只要有一个非 `completed`/非 `abandoned` 行，就返回 `FINISH_UNSETTLED_ERROR` 并列出未结算者。
7. 成功：`status: completed`、`summary`、`error: null`、`dispatchRevision +1`、`pendingTurn: null`，并把映射后的成员写入快照。

`team_state` 返回的快照字段包括 `scope/sessionId/status/objective/summary/error/round/generation/dispatchRevision/reviewedRevision/coordinationRevision/reviewedCoordinationRevision/stalledWakes/continuedRevision/lastTurnKind/lastWakeAt/timedOut/createdAt/updatedAt/workers`；成员由 `teamMemberOf()` 投影，含 `id/name/status/summary/error/checkpoint/files/readOnly/dependsOn/queueReason`。

### 3.4 `subagents` 的 action

`parent_id` 可省略：worker 桥里有 actor 时优先用 actor；没有 actor 时默认 `architect`。worker 只能操作自己的 roster；read-only 会话只能 `roster`/`digest`，其余 action 被拒绝。

| action | 参数 | 返回 |
|---|---|---|
| `roster` | `parent_id?` | `{ok, subagents}`；有 parent 时只列该父的子 worker，否则列全部 |
| `spawn` | `parent_id?`、`name`（必填）、`agent?`、`model?`、`effort?`、`provider_id?`、`files?`、`read_only?`、`depends_on?`、`approval?` | `{ok, subagent, digest}` |
| `dispatch` | `parent_id?`、`assignments[]`（每项 `key`/`name`/`prompt`/`files` 必填；可选 `read_only`/`agent`/`model`/`effort`/`provider_id`/`depends_on`/`approval`/`replaces`/`replace_reason`） | `{ok, workers, duplicates, digest}` |
| `assign` | `id`、`task` | `{ok, subagent}`；依赖未满足时 subagent 为 `blocked` |
| `checkpoint` | `id`、`summary`、`next_steps`、`blocker?` | `{ok, subagent}` |
| `complete` | `id`、`ok?`（默认 `true`） | `{ok, subagent}` |
| `cancel` | `id`、`reason?` | `{ok, subagent}`；子 roster 以 `failed + stopped` 结算 |
| `next` | `parent_id?`、`task?` | `{ok, subagent, worker}`；没有可运行项时 `{ok, subagent:null, digest}` |
| `digest` | `parent_id?` | `{ok, parentId, digest}`，digest 是 `{total, running, ready, blocked, done, failed}` |

`dispatch` 的 `key` 是父内幂等键：同父同 key、请求哈希相同返回既有子 worker；不同则报错。`next` 只在 `idle`、依赖全 `done`、文件/队内租约可用时启动，并走 `roster.runTurn()`；`assign`/`complete` 在自动调度管理的行上会被拒绝。

### 3.5 `team_directory` 的现状

当前代码**没有注册** `agent_hub_team_directory`，`WORKER_ALLOWED_TOOLS` 里也没有它。`docs/plan.md:45` 只是把 PandaCode 的参考工具名列出来，不是本仓库的实现。

当前可替代的读取面：

| 目的 | 现在用什么 |
|---|---|
| 读团队快照和成员 | `agent_hub_team_state` |
| 读一层子 worker 名单 | `agent_hub_subagents({ action: 'roster' \| 'digest' })` |
| 浏览器查看团队 | `GET /overview?teamSessionId=…` 的 `team/teamScope/workers` |
| 浏览器查看子 worker | `GET /subagents?parent_id=…` |

如果后续补 `team_directory`，应把它定义为“只读写好的 roster/成员投影”，不要让 worker 通过它绕过 `finish_team`/`team_state` 的 lead-only 限制。

---

## 4. 关键不变量

### 4.1 一个会话/一个作用域一个回合

| 对象 | 互斥方式 | 越界时 |
|---|---|---|
| DSH 会话 | `engine.js` 的 `active` Map；同一 `sessionId` 已有 turn 且不是本次 retry 时，直接以 `AGENT_HUB_ENGINE_BUSY` 结束。 | 第二条用户消息不会并发跑同一会话。 |
| 持久 worker | `workers.active` Map；`followup` 在 `queued/running/parked` 或 `active.has(id)` 时返回“worker is still running”。 | 不会给同一原生会话并发两个 turn。 |
| 泵 | `inFlight` Set 按 scope；启动前 `architectBusy(scope)`，决策后再次检查。 | 一个 scope 同时只有一个泵唤醒。 |
| `/architect/resume` | 路由的 `resumingArchitectRuns` Set + `resumeArchitectRun` 里的 `isRunning(scope)`。 | 同一 run 不会重复恢复。 |

**例外/边界**：`/architect/start` 本身**不检查** `isRunning(scope)`；`architect.start()` 的 `runningScopes` 是引用计数，不是互斥锁。因此两个并发的 `/architect/start` 可以为同一个 scope 各起一个 CLI 回合，团队快照由最后写入者覆盖。跨进程/跨 DSH 实例也没有共享锁（未验证；见 §8.1、§8.3）。

### 4.2 防重复唤醒

泵的防线是分层的（`src/team-pump.js:478-600`）：

1. `disposed`、`team.status !== waiting`、`inFlight.has(scope)`、`architectBusy(scope)` 直接跳过。
2. 同 scope 距上次尝试不足 `cooldown`（30 秒）跳过。
3. `pendingTurn` 仍新鲜（TTL 60 秒；`reservedAt` 读不出来时按“新鲜”处理，绝不覆盖）跳过。
4. `nextAction()` 返回后再检查一次 `architectBusy`，防止决策与保留之间有人启动了回合。
5. `wakeLead()` 生成 reservation，写入快照；`architect.start()` await 返回后：
   - 比较 `generation`；不同则丢弃（`skipped: 'generation'`）。
   - 比较 `pendingTurn` 的 `reservedAt + kind`；不同则丢弃（`skipped: 'pending-turn-changed'`）。
6. 成功才 `consumePendingTurn()` 并推进 `reviewedRevision`/`reviewedCoordinationRevision`；失败只清掉**本次** reservation，保留其他代际的写入。
7. `dispose()/stop()` 递增 `epoch`，让仍在 await 的旧回调整体失效。

外部架构师等待后台 worker 时，紧急消息还有独立的 60 秒窗口（`MAILBOX_WAKE_WINDOW_MS`，`architect.js:68`）：`subscribeMailbox()` 在窗口内不会重复唤醒同一邮箱。

### 4.3 `pendingTurn` 与冷却

`wakeLead()` 写入的形状：

```json
{
  "prompt": "…",
  "images": null,
  "reserved": true,
  "reservedAt": 1710000000000,
  "kind": "review"
}
```

| 值 | 含义 |
|---|---|
| `kind` | `review`、`failed`、`continue`、`update`、`coordination` 或 `null`。`null` 表示调用方保留了一个普通用户回合，消费时会清零 `stalledWakes`。 |
| `reservedAt` | 冷却/TTL 的主要时间依据；兼容旧字段 `at`。不是 `Date.now()` 的字符串。 |
| `reserved` | 仅为兼容调度器第 3 分支；泵在决策时会把 `pendingTurn` 置空，所以第 3 分支实际不走。 |

- TTL 60 秒是**泵侧**保险：新鲜的 reservation 阻止泵覆盖；过期的 reservation 不再阻止泵，可被新的 reservation 替换。`nextAction` 在泵里拿到的是 `pendingTurn: null`，并不直接判断 TTL。
- 冷却 30 秒是**按 scope** 的：`hold` 和失败启动都会写入 `lastAttemptAt`，因此下一次尝试至少等 30 秒。成功启动也保留 `lastAttemptAt`，下一次唤醒同样受 30 秒间隔约束。
- `pendingTurn` 不是锁：它只在快照里；如果进程在写入 reservation 后崩溃，重启恢复会清空它，60 秒 TTL 只保护同一进程内的并发。

### 4.4 幂等键

| 键 | 作用域 | 相同请求 | 不同请求 | 持久化 |
|---|---|---|---|---|
| `run_parallel.tasks[].key` | `(dispatch scope, key)` | 返回此前记录/worker，不重复跑 | 报错“already used with different arguments” | store 的 `dispatches` 段（当前 store 已支持，最多 200 条）；无该段的注入 store 退化为进程内 |
| `worker_followup.key` | `(worker id, key)` | 返回此前那次 turn 的 promise/结果 | 报错 | **仅进程内** `followupKeys`，最多 200 个；重启丢失 |
| `team_messages.key` | `(scope, from, key)` + 收件人/正文/replyTo | 返回既有 message/messageIds，`duplicate: true` | 报错 | `teamMessages` 段；最多 200 条 |
| `checkpoint_worker.key` | `(worker id, key)` | 返回此前 checkpoint，不触碰 worker | 报错 | 进程内 ledger（每 worker 50 个 key）+ store 的 `checkpoint.key` 兜底；重启后只有带 `key` 的旧记录可识别 |
| `subagents` 的 assignment `key` | `(parentId, key)` | 返回既有子 worker | 报错“同一 key 属于不同请求” | `subagents` 段，行上保存 `key` 与请求哈希 |
| `team_notes` 的 `key` | `(note scope, key)` | **不是幂等**：覆盖写 | 不适用 | `teamNotes` 段；空值删除，全局最多 100 条 |

补充：`run_parallel` 的记录只有在**真正到达 runner**后才写入；被依赖阻塞（`neverStarted`）或跨队排队（`pending/queued`）的 unit 不写，避免把未执行的工作当成可复用结果。`replaces` 成功后会更新被替换记录的 `replacedBy`，防止同一条链被重复替换。

### 4.5 文件租约与文件冲突

| 机制 | 位置 | 规则 |
|---|---|---|
| 跨队建议性租约 | `src/scope-registry.js` | 按 checkout root 归一化；`files` 用 `scopesOverlap()`（大小写不敏感、`a` 与 `a/b` 视为重叠）；`readOnly` 不取租约；`[]` 表示整个 checkout；未声明 `files`（`undefined`）不取租约。默认 TTL 30 分钟，每次运行续租。 |
| 同队 scheduler 冲突 | `src/orchestrator/model.js` | `holds()` 只认 `running/waiting/parked` 且非 `readOnly`；`conflicts()` 对父子关系豁免；`queueReason()` 的顺序是**依赖 → 并发名额 → 共享文件**。 |
| worker 启动闸门 | `src/workers.js:553-669` | 先查同 checkout 的 running/slotReservation/parked 兄弟与 running 子 worker，再查跨队租约；`queueGate()` 返回 `files`/`scope`，然后是 team slot。 |
| 一次性派发 | `src/tools.js:1199-1227` | `agent_hub_run` 与 `run_parallel` 的每个 unit 在启动前 `blockedBy` + `reserve`，在 `finally` 释放；被租约挡住时 `run` 直接返回 `ok:false`，批处理项转 `queued/pending`。 |

**建议性**的含义：租约只在本进程的 `WeakMap`（按 store 对象）里；它不会阻止另一个 DSH 进程、另一个原生 CLI 或用户自己写文件；进程崩溃后最多靠 30 分钟 TTL 清掉。`workers.holdScope()` 遇到 `reserve()` 返回 `null` 的竞争时选择“照常运行”（注释明确说 advisory），而一次性派发会把 `null` 当阻塞；两者语义略有差异。

### 4.6 依赖

| 层 | 规则 |
|---|---|
| `run_parallel` | `dependsOn` 只能指向本批更早的 key 或既有记录；失败/取消/缺失的依赖让依赖者立即失败且不占名额；运行中/排队中的依赖让依赖者保持 `waiting`，最终 `pending`；依赖完成不自动推进 `dispatchRevision`。 |
| 子 worker | `dependsOn` 只认同父兄弟 id，且必须是此前返回过的；`assign()` 遇未满足依赖写 `blocked`，`complete()` 成功才把依赖者放回 `idle`；失败/取消会传播成 `blocked` 原因；环会被 `cycleFrom()` 拒绝。 |
| 调度模型 | `nextAction` 的 blocked 子任务优先于新启动；依赖只把 `completed` 视为满足；`failed/stopped` 是终止性的，`interrupted` 映射成 `failed`；`dependsOn` 本身不推进 `dispatchRevision`。 |

### 4.7 `maxParallel`

| 位置 | 语义 | 默认/上限 |
|---|---|---|
| 团队配置 | `profile.maxParallel`；0/缺省表示不限。 | 领队提示里显示 `unlimited` 或数字。 |
| `run_parallel` | `max_concurrency` 优先；否则用团队 `maxParallel`，再否则 8。 | 1–8（`MAX_PARALLEL`）。 |
| 调度模型 | `ctx.maxParallel` 或 `team.config.maxParallel`；0 当不限；`Infinity` 显式保留。 | 只有 >0 的数字才生效。 |
| 持久 worker | `teamLimitFor()` 用该 worker 所属团队配置的 `maxParallel`；0/异常当 `Infinity`。 | 只约束同一 `teamProfileId` 的持久 worker。 |
| 子 worker 自动调度 | `teamOf(store.get())?.maxParallel` 为真值时取它，否则 `Infinity`；计数包含调度中的 job、正在接回父会话的 resuming，以及所有正在跑的 worker。 | 是全 store 范围的近似，不是“每个父各一份”。 |

**注意**：`run_parallel` 的 `maxConcurrency` 是**单次批次**的并发上限；多个并发的 `run_parallel` 调用没有共享信号量，合计可能超过团队上限。`maxParallel` 也不是对原生 DSH 子代理的约束。

### 4.8 `finish_team` 的前置条件

1. 调用者不是 worker。
2. `summary` 非空。
3. 成员集由 scope 选出；不属于该 scope 的行不参与。
4. 所有成员要么 `completed`（宿主 `idle`），要么显式 `abandoned`（宿主 `cancelled`）。
5. 没有任何“已结算但进程仍在停止”的成员；`FINISH_STOPPING_ERROR` 会点名。
6. 没有 `failed/running/queued/parked/interrupted/未知` 成员；`FINISH_UNSETTLED_ERROR` 会点名，并要求 followup 或带原因取消。

失败不会删除快照；成功才写 `completed`。`completed` 之后 pause/stop/resume 都返回拒绝。`finish_team` 是**唯一**能把团队写进 `completed` 的工具；架构师回合成功只写 `waiting`。注意 `finishTeam()` 没有再检查当前状态：对已完成团队再次调用且成员仍全部结算时，它会再次写 `completed` 并 `dispatchRevision +1`（当前实现，见 §8.17）。

### 4.9 重启恢复

启动顺序（`src/index.js:117-129`、`1184-1187`）：

1. `createTeamState()` 读取 `teams` 段并规范化。
2. `recoverTeams()` 把 `running`/`waiting` 改成 `interrupted`，`generation +1`，`pendingTurn = null`，错误写 `DSH Agent Hub restarted. Resume explicitly to continue.`；`paused/failed/completed/ready` 不动。
3. 创建架构师、泵、workers；最后启动泵并调用 `workers.resumePending()`。
4. `subagentScheduler.restore()` 先于 `resumePending()`：恢复 `parked`/`failoverPending` 的子任务关系，无法恢复的父任务会被 `stop()`。

行为边界：

- **团队不会自动恢复**：`interrupted` 必须显式 resume；`/team/control` resume 或 `/architect/resume` 才会重新启动。
- **架构师原生会话**：`architect-sessions.json` 保存 `sessions`、`stalls`、`reviews` 三张表，各最多 40 条。重启后同一 slot 的原生会话可续；待审查批次只在 `sessionId`、goal、connection epoch、architectScope、cwd 都匹配时恢复（`architect.js:626-660`、`915-951`）。如果宿主在领队交回原生 session ID 之前退出，就没有可恢复批次。
- **worker 队列**：`queued` 且最后一条 transcript 是 `EMPTY_REPLY_PROMPT` → 继续 nudge；有 `queuedStart.timeoutMs` 和原始 prompt → 重放；缺少 prompt 或需要原始 argv → 标 `interrupted`，要求重新提交；`parked` → 续接子任务审查；`running + failoverPending` → 用最后一条 prompt 重试；普通 `running` 在加载时已变成 `interrupted`。
- **内存幂等丢失**：`worker_followup.key`、checkpoint 的进程内 ledger、`inFlight`/`nudgingTurns` 等在重启后消失。`run_parallel` 的 dispatch ledger 与消息/便笺/子 roster 落盘，通常可跨重启；但依赖 store 是否支持对应 section。

### 4.10 空回复与静默看门狗

| 机制 | 触发 | 行为 |
|---|---|---|
| worker 静默看门狗 | 连续 `WORKER_SILENCE_MS`（20 分钟）没有 runner 事件；每 30 秒检查一次（至少 10ms，预算/4 封顶）。 | `runner.cancel(runId)`；settle 时强制 `ok:false, output:'', timedOut:true`，错误为 `silentWorkerError()`。审批卡打开期间暂停计时。**不**按用户取消处理，也**不**计作正常成功。 |
| worker 空回复 | 回合 `ok`、非超时、非子审查、连接未变、状态 `idle`、输出为空、无错误。 | 第一次：状态写 `queued`、`nudged:true`，在**同一原生会话**上自动跑一次 `EMPTY_REPLY_PROMPT`；期间文件/并发名额由 `nudgingTurns` 持有。第二次：`failed`；跑过工具写 `NO_REPORT_ERROR`，否则写 `EMPTY_REPLY_ERROR`。 |
| 架构师静默看门狗 | 连续 `ARCHITECT_SILENCE_MS`（20 分钟）无输出；每 max(20ms, min(5s, 预算/4)) 检查。 | `runner.cancel(id)`；结果标记 `silent`。静默回合**不重试**：有进展就清空链，否则保存 `silentChain` 并 `stalledWakes +1`，下一次启动用“看门狗停了上一回合”的 continuation 提示。 |
| 架构师失败重试 | 非静默的失败回合。 | 默认最多 1 次，至少等 60 秒（`RETRY_DELAY_MS`），同一轮；如果本轮带图片，不重试（无法证明模型没看到图）。 |
| 无进展断路 | 连续 `stalledWakes` 达到 8，且启动时无 `force`、store 指纹也未变化。 | 直接 `paused`，错误说明被连续唤醒 8 次无进展；`force` 或看板变化会清零重试。 |

`src/orchestrator/model.js:256-292` 还有一份 `classifySettlement()` 纯函数（把静默、等待子任务、空回复等映射成状态）；当前生产 worker 的结算逻辑内联在 `src/workers.js:1056-1169`，两者语义相近但不是同一调用路径。

---

## 5. 调度

### 5.1 时钟与上限

| 常量 | 值 | 位置 |
|---|---|---|
| 泵扫描间隔 | **5 秒** | `TEAM_PUMP_INTERVAL_MS`，`src/team-pump.js:39` |
| 同 scope 唤醒冷却 | **30 秒** | `TEAM_PUMP_COOLDOWN_MS`，`src/team-pump.js:41` |
| reservation TTL | **60 秒** | `PENDING_TURN_TTL_MS`，`src/team-pump.js:43` |
| 无进展断路 | 8 次 | `STALLED_WAKE_LIMIT`，`src/orchestrator/scheduler.js:18` |
| 协调唤醒窗口 | 60 秒 | `WAKE_WINDOW_MS`，`src/orchestrator/scheduler.js:19` |
| 架构师失败重试延迟 | 60 秒 | `RETRY_DELAY_MS`，`src/architect.js:67` |
| 架构师静默看门狗 | 20 分钟 | `ARCHITECT_SILENCE_MS`，`src/constants.js:39` |
| 架构师默认超时 | max(10 分钟, 静默预算 + 1 分钟)，上限 30 分钟 | `architect.js:661-667` |
| worker 静默看门狗 | 20 分钟 | `WORKER_SILENCE_MS`，`src/workers.js:69-70` |
| worker 看门狗检查 | 30 秒 | `WORKER_SILENCE_CHECK_MS`，`src/workers.js:72` |
| 文件租约 TTL | 30 分钟 | `DEFAULT_SCOPE_TTL_MS`，`src/scope-registry.js:21` |
| 团队快照上限 | 50 | `MAX_TEAMS`，`src/team-state.js:24` |
| 派发替换上限 | 3 次尝试 | `DISPATCH_MAX_ATTEMPTS`，`src/tools.js:624` |

泵的定时器会 `unref()`，不会单独拖住 Node 进程；`start()` 幂等，`dispose()` 后所有 tick 都是空操作。

### 5.2 泵的一轮

```
每 5 秒 tick()
  └─ 遍历 listTeams()（teamState.listTeams，或 store 的 teams 段）
      └─ processScope(team)
          1. disposed / status !== waiting / inFlight / architectBusy → skip
          2. cooldown 未到 → skip
          3. pendingTurn 新鲜 → skip
          4. 合并 store rows + 快照 workers，映射成 scheduler 词汇
          5. 用 running 的 store 行求 runningSessionIds，求 activeCount/maxParallel
          6. nextAction({...team, pendingTurn:null}, ctx)
          7. null → skip（workers-live / no-action）
          8. hold → 记录 lastWakeError + 冷却，等 worker 进展
          9. paused → 仅同 generation 的 running/waiting 写 paused
         10. 非 lead（launch/failBlocked/ready/...）→ skip
         11. 再查一次 architectBusy
         12. 目标为空 → skip no-objective
         13. wakeLead 保留 pendingTurn；architect.start（同一 resumeArchitectRun）
         14. 成功 → finishSuccess；失败 → finishFailure 清 reservation
```

`nextAction` 需要的 live 数据：

- `runningSessionIds` 只从 **store 的 running/waiting 行**取；已结算行即使保留 `sessionId` 也不算 live。
- `activeCount` 统计 running/waiting 行以及 live session；`maxParallel` 取 `team.config.maxParallel`（0/缺省 = 不限）。
- `memberWorkers()` 把 `selectTeamWorkers(storeRows, scope)` 和快照里 `finish_team` 留下的成员合并去重；store 是主，快照是兜底。

泵和 HTTP 恢复共用 `resumeArchitectRun()`：同一个 `previousRun`、`force: true`、保存的 goal；路由与泵不会各写一套启动逻辑。

### 5.3 `nextAction` 顺序

| # | 条件 | 返回 | 泵是否执行 |
|---|---|---|---|
| 1 | 有子 worker 的依赖已 `failed/stopped` | `failBlocked` | 否 |
| 2 | 未到并发上限，且有可 `resume` 的 parked 或可 `new` 的 queued（文件/跨队检查通过） | `launch` | 否 |
| 3 | lead 不在跑，`pendingTurn` 存在且未 `reserved` | `reserveLead` | 否（泵把 `pendingTurn` 置空） |
| 4 | 还有 worker 在跑，且 `stalledWakes >= 8` | `hold` | 是（记录错误 + 冷却） |
| 5 | `leadFailure` 的重试窗口未过（`heldUntil/until/resetAt` 或 `lastWakeAt` 在 60 秒内） | `null` | 否 |
| 6 | 还有 worker 在跑、lead 空闲，且有直接 worker 失败且 `resultRevision > reviewedRevision` | `lead`/`failed` | 是（failed 提示） |
| 7 | 还有 worker 在跑、lead 空闲，`coordinationRevision > reviewedCoordinationRevision`，且 `now - lastWakeAt >= 60s` | `lead`/`update` | 是（但当前没有 `coordinationRevision` 写入者） |
| 8 | 还有 worker 在跑，或 lead 正在跑 | `null` | 否 |
| 9 | 空闲，且有直接 worker 的依赖已 `failed/stopped` | `failBlocked` | 否 |
| 10 | 空闲，但仍有未结算 worker | `null` | 否 |
| 11 | `dispatchRevision <= reviewedRevision` 且 `lastTurnKind === null` | `ready` | 否（仅跳过；有 sidecar 待审查时改判 review） |
| 12 | `dispatchRevision <= reviewedRevision` 且 `continuedRevision !== dispatchRevision` | `lead`/`continue` | 是（一次继续） |
| 13 | `dispatchRevision <= reviewedRevision`（继续也结束但无新工作） | `paused`（ended-without-finishing） | 是（同代际写 paused） |
| 14 | 其余：有已结算结果待审查 | `lead`/`review` | 是（审查提示） |

`nextAction` 的两个关键前提：

- 它只**决策**，不改状态；启动/保留/暂停都由调用方做。
- 第 1/9 步的 `failBlocked` 和第 2 步的 `launch` 当前没有生产执行者；worker 的实际启动仍走 `agent_hub_run(_parallel)`、`agent_hub_worker_start` 或 `subagentScheduler`。因此不要把它当成“唯一调度器”（见 §8.4）。

### 5.4 水位、无进展与 stalled

- 成功派发推进 `dispatchRevision`；泵审查成功后把 `reviewedRevision` 推到“审查开始前观察到的值”。如果审查期间又派发了新工作，新水位保留，下次再唤醒。
- 泵每次 `wakeLead` 都让 `stalledWakes +1`；`consumePendingTurn` 只有在 `kind === null`（普通用户回合）时才归零。**当前没有“worker 完成即清零”的生产写入**，所以连续唤醒 8 次后有 live worker 时，`nextAction` 会返回 `hold`，直到 worker 全部结算或快照被其他路径改写。是否符合预期未验证（见 §8.8）。
- `hold` 只记录 `lastWakeError` 并设置冷却，不改变快照状态；`paused` 只在 generation 相同且状态仍是 `running/waiting` 时写入，避免和用户 resume/restart 竞争。

### 5.5 谁执行什么

| 决策 | 生产执行者 | 备注 |
|---|---|---|
| `lead`（review/failed/continue/update） | 泵 → `resumeArchitectRun` → `architect.start` | 只针对 `waiting` 的外部架构师快照。 |
| `launch` | 工具调用 / `subagentScheduler` | 泵明确跳过；`nextAction` 的 launch 分支是共享决策模型的一部分。 |
| `failBlocked` | 无生产执行者 | 依赖失败目前由 `run_parallel`/`runDispatchWaves` 和子 roster 自己处理。 |
| `ready` | 无状态写入 | 泵只跳过；有 sidecar 审查时改判 review。 |
| `hold` | 泵 | 记录错误 + 冷却。 |
| `paused` | 泵 | 同代际写 `paused`，不 bump generation。 |

---

## 6. 协作

### 6.1 便笺（team blackboard）

- 存储：`teamNotes` 段，全局最多 **100** 条（不是每 scope 100）。
- 键：`(scope, key)`；同 key 在不同 scope 是两条独立记录。
- scope：默认 `global`；工具调用用 `notesScopeOf(exec)`，优先 `team:<id>/architect:<scope>` 或 `team:<id>/lead:<session>`；worker 桥没有团队上下文时退到 `worker:<id>`。scope 最长 512 字符。
- key ≤80；value ≤8000；空 value 等于删除。`set` 是覆盖写，不提供幂等；`list` 按 `updatedAt` 新到旧、同时间按 key 升序。
- 遗留行没有 scope 时按 `global` 读；`get/list/delete` 的旧 1/2 参数形式仍操作 `global`。

### 6.2 消息与 seq

- 存储：`teamMessages` 段，最多 **200** 条；`readMessages()` 在读取时补齐遗留 `seq`，并把重复/倒序的 seq 调成严格递增，保证游标不会吞消息。
- 一条消息：`{ id: 'msg-xxxxxxxx', seq, from, to, text, at, readBy, replyTo?, key?, requestedTo?, scope?, urgent? }`。
- 地址只接受 `architect`、`user`、`all`、`worker-<id>`、UUID 队友 id；普通名字会被拒绝，避免拼错后静默丢消息。
- `send()` 是简单追加；`sendTracked()` 带 `key`，按 `(key, from, scope)` 去重；`urgent` 必须走 tracked（工具描述也要求 key）。
- `from` 由调用面绑定：lead 为 `architect`（用户操作除外），worker 为自己的 id。`to === from` 被拒绝；`replyTo` 必须是“自己收到过”的消息。
- `to=all` 在团队上下文会 fan-out 到 running/parked 的团队成员；worker 发给 `all` 时还可把 `architect` 加入收件人。每条副本有独立 `id`，但共享 `key` 和 `requestedTo`。

### 6.3 邮箱游标

`readMailbox({ agent, cursor, limit, scope })`：

1. `cursor` 默认 0；`afterSeq` 是内部别名，工具 schema 只暴露 `cursor`。
2. `cursor > 10^12` 视为旧的毫秒时间戳，按 `at > cursor` 读取；否则按 `seq > cursor` 读取。返回的 `cursor` 总是序号水位。
3. 只取发给 `agent` 或 `all` 的消息；按 seq 升序分页，页大小 1–200（默认 50），返回时整页按新到旧排序。
4. 页内消息会标记 `readBy`；不截断正文。
5. `unread` 只统计**直接发给 agent** 的未读，不把广播算进去；`digest()` 的 `latest` 则包含广播。
6. `scope` 过滤时默认也包含没有 scope 的遗留消息；`strictScope: true` 只留完全匹配的。

`team_messages` 的 `read` 会把 `agent` 默认成 `architect`；worker 桥绑定自己的 id。`list` 默认按新到旧，最多 200，不标记已读。

### 6.4 检查点（checkpoint）

- 存在 worker 行的 `checkpoint` 字段：`{ summary, next, blocker, at, key? }`。
- `summary` 必填 ≤4000；`next` ≤2000；`blocker` ≤1000；`key` ≤80，只允许 `[A-Za-z0-9_-]`。
- **不是完成信号**：保存检查点不会改 `worker.status`，也不会让 `finish_team` 通过。
- 带 key 的保存是幂等的：同 key 同内容返回旧记录；同 key 不同内容报错；不带 key 的保存总是覆盖当前 checkpoint，不与任何 keyed ledger 比较。
- worker 桥只能给自己写；lead 可以用 `id` 给 store 中任意存在的 worker 写（当前没有团队归属校验，见 §8.16）。写入后工具返回的 `checkpoint` 是规范化后的副本。

### 6.5 紧急消息投递

`sendTracked` 的 `urgent` 路径：

- 对每个收件人调用注入的 `deliver()`；成功则 `delivery[to] = 'sent'`，失败/不支持则保留 `'mailbox'`。
- 正文大于 4096 字节时只推送预览，并提示去邮箱读全文；完整消息始终在 `teamMessages`。
- 同一 `(scope, from, to)` 在 60 秒内只快速投递一次（`urgentSlots`），但邮箱记录不去重。
- `architect` 的紧急消息可通过 `architect.notifyMailbox(scope)` 唤醒正在等待的架构师；会话 lead 用 `engine.wakeTeamLead()`；worker 用 `workers.steer()`。投递失败不会回滚邮箱记录。

---

## 7. 前端契约

### 7.1 `GET /overview` 的 `team` / `teamScope`

路由前缀是 `/plugin/dsh-agent-deck`。只有带 `?teamSessionId=<id>` 时，`overview()` 才会查该会话的团队快照：

```json
{
  "team": {
    "scope": "team:default/lead:session-42",
    "status": "waiting",
    "round": 2,
    "generation": 1,
    "dispatchRevision": 3,
    "reviewedRevision": 2,
    "updatedAt": 1710000000000,
    "summary": "…",
    "error": null
  },
  "teamScope": "team:default/lead:session-42",
  "sessionTeamProfileId": "default"
}
```

| 字段 | 说明 |
|---|---|
| `team` | `publicTeamSnapshot()` 投影；**不含** objective/config/worker transcript。没有快照时为 `null`。 |
| `teamScope` | `team.scope`；没有快照时为 `null`。前端用它拉 scoped 便笺、传给任务看板。 |
| `sessionTeamProfileId` | 该会话绑定的团队配置 id；由引擎查询，可能为 `null`。 |

无 `teamSessionId` 的全局视图不返回 `team/teamScope`；全局便笺/消息用无 scope 的旧接口。会话有 scope 但没有快照时，`coordination.notes` 是空数组（不会退回全局），避免把别的团队的便笺显示给这个会话。

`overview.workers` 在该会话下是 `listForSession()` 的投影；`teamWorkers` 进一步过滤 `leadSessionId === teamSessionId && !architectScope`。架构师归属的 worker 不在该会话的 `overview.workers` 中，走全局视图/团队快照；`team_state` 才能列出快照成员。

### 7.2 `POST /team/control`

请求：

```json
{ "action": "pause|stop|resume", "teamSessionId": "session-42" }
```

或：

```json
{ "action": "pause|stop|resume", "scope": "team:default/lead:session-42" }
```

| 情况 | 响应 |
|---|---|
| 成功 pause/stop/resume | `200 {ok:true, team: publicTeamSnapshot(updated)}` |
| 缺 `teamSessionId` 和 `scope`、action 非法、标识超长/含 NUL | `400 INVALID_BODY` |
| `teamSessionId` 不属于可访问会话 | `404 NOT_FOUND`（中文“找不到此会话。”） |
| 找不到快照 | `404 NOT_FOUND` |
| 团队已 `completed` | `409 CONFLICT` |
| pause/stop/resume 的操作返回 `null`（例如已冻结） | `409 CONFLICT` |

pause/stop 的副作用：

- 调 `teamState.pauseTeam/stopTeam(scope, reason)`；`reason` 是常量中文（“团队已暂停/团队已停止”），`generation +1`、`pendingTurn = null`。
- 遍历 `teamControlWorkers(team)`：只取消 `running/queued/parked` 的 worker（`workers.cancel`），已结算行不动；一个 worker 失败不阻断其他。
- 调 `architect.abortScope(scope, reason)`，让外部架构师回合以同一原因暂停；失败只记录，不影响已写入的快照。

resume 的副作用：

- 调 `teamState.resumeTeam(scope)`：`status: running`、`generation +1`、`error: null`；不清 `stalledWakes`。
- 若 `architect.start` 可用且该 scope 不在跑，找 `previousArchitectRun(team)`（先 sessionId+goal，后 goal），用 `resumeArchitectRun` **后台**启动；HTTP 立即返回，不等待回合结束。启动失败被 `.catch(() => {})` 吞掉，客户端看不到。

### 7.3 状态 chip 与控制按钮

`client/client.js:13722-13730` 的 `TEAM_SNAPSHOT_STATUS`：

| `team.status` | chip 文案 | class |
|---|---|---|
| `running` | 进行中 | `is-running` |
| `waiting` | 等待 | `is-warn` |
| `paused` | 已暂停 | `is-warn` |
| `completed` | 已完成 | `is-ok` |
| `failed` | 失败 | `is-danger` |
| `interrupted` | 已中断 | `is-warn` |
| 其他（含 `ready`） | 未知 | `is-warn` |

控制按钮（`client/client.js:17742-17748`）：

| `team.status` | 按钮 |
|---|---|
| `running` / `waiting` | 暂停、停止 |
| `paused` | 继续、停止 |
| `completed` / `failed` / `interrupted` / `ready` / 无快照 | 不显示 |

- 卡片上的稳定选择器：`data-team-status`、`data-round`、`data-dispatch-revision`；按钮带 `data-team-action="pause|stop|resume"`。
- 忙碌时所有按钮禁用，当前按钮显示“暂停…/停止…/继续…”；失败信息显示在卡片内 `role="alert"`，同时保留卡片内容。
- 控制成功后 `overview.reload()`，状态 chip 重新从 `/overview` 读取；前端不自行推断状态。
- 没有快照时整个状态卡不渲染，只剩“当前会话/全局团队视图”和编排操作。

**前端缺口**：`failed`/`interrupted` 没有“继续”按钮，虽然 `/team/control` 的 resume 接受它们（只拒绝 `completed`）。`ready` 也没有 chip 映射；当前没有写入者，所以正常界面不会出现。

### 7.4 工作行状态文案

| 行类型 | 映射 |
|---|---|
| 持久 worker（`workerStatusText`） | `queued` → 队列原因或“等待启动”；`running` → “工作中…”；`parked` → “等待子任务…”；`failed` → “失败”；`interrupted`/`cancelled` → “需要关注”；有 blocker → “需要关注”；其余 → “完成”。 |
| 会话投影（`SESSION_WORKER_STATUS`） | `queued` 等待启动；`running` 工作中…；`waiting` 等待中；`completed` 已完成；`failed` 失败；`cancelled` 已取消。 |
| `class` | running/parked → `is-running`；queued/failed/interrupted/cancelled 或有 blocker → `is-warn`；其余 `is-done`。 |

这些文案是**展示层**，不对应宿主持久化状态；不要用它们反推 §2.3 的状态机。

---

## 8. 已知边界

以下都是当前实现的真实边界；不是“后续计划”的委婉说法。标记「未验证」的是静态阅读无法证明的运行时行为。

| # | 边界 | 现状/影响 | 依据 |
|---|---|---|---|
| 8.1 | **启动仲裁仍在旧路径** | `/architect/start`、`/architect/resume`、泵都会直接调 `architect.start()`；没有独立的 admission 队列或持久 token。`/architect/start` 甚至不检查同 scope 是否已在跑，`runningScopes` 只是引用计数。并发两个 start 可以为同一 scope 起两个 CLI 回合，快照最后写入者胜。跨进程/跨实例重叠未验证。 | `src/routes.js:2784-2829`；`src/architect.js:1191-1238`；`src/team-pump.js:91-125` |
| 8.2 | **真实 worker 派发需要凭据** | 派发会解析真实 catalog、探测可执行文件，并用 provider/account 环境启动；持久 worker 启动还要求原生 resume 能力。CLI 未安装、未登录、密钥缺失或模型不可用都会以普通错误返回；没有“假 worker”兜底。具体哪些 harness 在当前机器可用取决于安装与凭据。 | `src/tools.js:358-599`；`src/workers.js:1335-1348`、`1288-1414` |
| 8.3 | **跨进程锁是建议性的** | 文件租约在每进程、每 store 的 `WeakMap` 中，TTL 30 分钟；不写 OS 锁，不跨 DSH 进程，不跨用户。崩溃只靠 TTL 清理；并发写入同一 checkout 的另一进程不会被阻止。 | `src/scope-registry.js:1-16`、`100-125` |
| 8.4 | **泵不执行 `launch` / `failBlocked`** | `nextAction` 能返回 `launch`/`failBlocked`，但泵只处理 `lead`、`hold`、`paused`；worker 启动仍走工具或 `subagentScheduler`。`reserveLead` 分支也被泵的 `pendingTurn:null` 绕过。调度器不是唯一执行者。 | `src/team-pump.js:537-543`；`src/orchestrator/scheduler.js:152-171` |
| 8.5 | **`ready` 无写入者，`coordinationRevision` 无写入者** | `TEAM_STATUS.ready` 只出现在模型/测试；没有生产代码写它。`coordinationRevision` 只在初始化/规范化/读取中出现，没有递增路径，因此 `nextAction` 的 coordination 唤醒分支正常不可达。 | `src/orchestrator/model.js:10-18`；`src/orchestrator/scheduler.js:186-193`；`src/team-state.js:173`；`src/team-pump.js:501`；`src/tools.js:785` |
| 8.6 | **`team_directory` 不存在** | 没有注册 `agent_hub_team_directory`；它只出现在 `docs/plan.md:45` 的 PandaCode 参考清单。读取面用 `team_state`、`subagents roster/digest`、`/overview`。 | `src/tools.js` 注册表；`src/mcp.js:31-43` |
| 8.7 | **`waiting`/`completed`/`stopped` 不是宿主 worker 状态** | 宿主只持久化 `queued/running/parked/idle/failed/cancelled/interrupted`。`waiting/completed/stopped` 是 orchestration 模型和前端投影词汇；跨层比较时必须先 `mapWorkerForFinish()`。 | `src/store.js:504-508`；`src/team-state.js:258-288` |
| 8.8 | **`stalledWakes` 不随进展自动清零** | 泵每次唤醒 +1；生产路径没有“worker 完成 → 快照 stalledWakes=0”的写入，`resumeTeam` 也保留该字段。连续 8 次唤醒后，只要还有 live worker，`nextAction` 返回 `hold`，可能延迟审查。是否符合预期未验证。 | `src/orchestrator/scheduler.js:230-245`；`src/team-state.js:126-134`、`476-533` |
| 8.9 | **会话 lead 没有 waiting 生命周期** | 会话 lead 的团队快照在首次由 `worker_start`/`worker_followup` 或 `run_parallel` 派发时由 `markDispatch` 建为 `running`；回合结束不写 `waiting`。泵只处理 `waiting`，也不会唤醒宿主会话。因此团队卡可能长期停在 `running`，直到 `finish_team` 或用户控制。 | `src/index.js` 的 engine 注入；`src/tools.js:1263-1271`；`src/team-pump.js:481` |
| 8.10 | **`/team/control` resume 是 fire-and-forget** | resume 先把快照写成 `running` 并立即返回；后台 `resumeArchitectRun` 的失败被吞掉。若启动失败，快照可能停在 `running`，而泵只处理 `waiting`，不会自动重试。 | `src/routes.js:2736-2755` |
| 8.11 | **UI 不提供 failed/interrupted 的继续** | 路由支持 resume，但状态卡只为 `running/waiting/paused` 渲染按钮；`failed`/`interrupted` 没有可见的“继续”。 | `client/client.js:17742-17748` |
| 8.12 | **幂等键不全跨重启** | dispatch ledger、消息、便笺、子 roster 落盘；`worker_followup.key` 与 checkpoint 的进程内 ledger 只在内存。重启后同一 key 可能重新执行/重新写入。 | `src/workers.js:478-499`；`src/coordination.js:29-33`；`src/store.js:116-147` |
| 8.13 | **`run`/`subagents` 不推进 team 派发水位** | `markDispatched` 只在 `worker_start`/`worker_followup`（经 `runWorkerTool`）和 `run_parallel` 中调用；`agent_hub_run` 和 `agent_hub_subagents.dispatch` 没有推进 `dispatchRevision`。依赖水位的“ready/continue/paused”判断可能低估已派发工作。 | `src/tools.js:1229-1246`、`1633-1637`；`src/tools.js:1411-1469`、`2539-2565` |
| 8.14 | **`finish_team` 的成员集来自 store 的 60 行窗口** | `selectTeamWorkers(state.workers, scope)` 只看 store 保留的 worker 行（最多 60）；更早被淘汰的行不会参与 finish。团队快照里的 `workers` 只在 finish 成功后才有映射。 | `src/store.js:572-575`；`src/tools.js:2388-2402` |
| 8.15 | **`/architect/start` 的 409 只覆盖草稿，不覆盖同 scope** | 草稿有 `startingArchitectDrafts` 去重；普通 start 没有 per-scope 去重。 | `src/routes.js:2789-2805`；`src/architect.js:1197-1211` |
| 8.16 | **checkpoint 没有团队归属校验** | 非 worker 的 lead 可以用 `id` 写 store 里任意存在的 worker；没有 `selectTeamWorkers()` 检查。worker 桥仍只能写自己。跨团队写检查点目前不阻止。 | `src/tools.js:2323-2341`；`src/coordination.js:481-524` |
| 8.17 | **`finish_team` 对 completed 没有二次保护** | `finishTeam()` 不检查当前 `team.status`；再次调用且成员仍全部结算时会重写 summary、`dispatchRevision +1`，并覆盖快照成员。控制路由会拒绝 completed，工具不会。是否符合预期未验证。 | `src/team-state.js:476-533`；`src/tools.js:2401-2418` |
| 8.18 | **`architect.start` 可以把 completed 重新写成 running** | 架构师启动段只 `ensureTeam` 后无条件 `updateTeam({ status: running, round+1 })`，不检查当前是否为 completed。同一 scope（setup/agent/model/cwd/goal 相同）再次启动会复活已完成团队；只有 `/team/control` 会拒绝 completed。 | `src/architect.js:680-697`；`src/team-state.js:440-463` |

---

## 附录 A：文件索引

| 文件 | 职责 | 本文重点 |
|---|---|---|
| `src/architect.js` | 外部 CLI 架构师的一次/多轮回合、MCP 桥、看门狗、重试、待审查批次、scope abort。 | §1.2、§2.2、§4.9、§4.10 |
| `src/workers.js` | 持久 worker 生命周期、队列、租约、空回复、看门狗、失败恢复。 | §2.3、§4.5、§4.10 |
| `src/tools.js` | 工具注册、`run_parallel` 计划/波次、dispatch scope、团队工具。 | §1.3、§3、§4.4、§4.8 |
| `src/team-state.js` | 团队快照存储、成员选择、finish、pause/stop/resume、重启恢复。 | §2.1、§2.2、§4.8、§4.9 |
| `src/team-pump.js` | 5 秒泵、冷却、reservation、nextAction 执行、失败回滚。 | §5 |
| `src/orchestrator/model.js` | 纯状态/结算/队列原因/finish 断言。 | §2.4、§4.5、§4.8 |
| `src/orchestrator/scheduler.js` | `nextAction` 决策顺序、wakeLead、watermark、纯 resume helpers。 | §5.3、§5.4 |
| `src/coordination.js` | 便笺、邮箱、seq/游标、检查点。 | §6 |
| `src/subagents.js` | 一层子 worker roster、依赖、状态、队列原因。 | §2.5、§4.6 |
| `src/subagent-scheduler.js` | 子 worker 的自动调度与父会话接回。 | §4.7、§5.5 |
| `src/scope-registry.js` | 跨队建议性文件租约。 | §4.5、§8.3 |
| `src/routes.js` | `/overview`、`/team/control`、`/coordination/*` 等浏览器契约。 | §7 |
| `client/client.js` | 团队状态卡、chip、控制按钮、worker 行。 | §7.3、§7.4 |
| `src/mcp.js` / `src/turn-mcp.js` | 工具面裁剪、worker 白名单、只读过滤。 | §1.4 |

## 附录 B：核对清单

- [ ] 团队 scope 是否仍是 `team:<id>/lead:<session>` 或 `team:<id>/architect:architect:<hash>`？
- [ ] `finish_team` 前是否每个 worker 都是 `completed` 或显式 `abandoned`？
- [ ] 是否还在 `running/queued/parked` 的行会被 `finish_team` 点名？
- [ ] 跨队文件租约是否在启动前检查、在 `finally` 释放？
- [ ] 重启后团队是否为 `interrupted`，没有自动继续？
- [ ] `pendingTurn` 是否在 60 秒 TTL 内，且泵冷却为 30 秒？
- [ ] `run_parallel` 的重复 key 是否返回旧 worker 而不是重跑？
- [ ] 前端 chip/control 是否按 `/overview` 的 `team.status` 渲染，而不是本地推断？
