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
| 会话 lead | 用户在 DSH 会话里发消息，由 `engine.js` 跑 CLI | 回合收尾不写 `paused`/`failed`；`turn/end` 在仍有未结算成员时把 `running` 投影为 `waiting`，`turn/start` 或新派发再把 `waiting` 投影回 `running`（只改状态，不动 generation/round/水位）；`markDispatch` 负责首次派发/推进，`finish_team` 才写 `completed`。 | 不会直接唤醒宿主会话；泵看到 `waiting` 后仍走外部架构师路径。 |

因此：**`overview.team` 的 `waiting` 主要属于外部架构师路径**；会话 lead 的团队卡在派发后是 `running`，回合结束仍有未结算成员时由 `markTurnEnd` 投影为 `waiting`，下一条用户回合（`turn/start`）或新派发再回到 `running`，直到 `finish_team` 或路由控制改变它（见 §8.8）。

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
| 外部架构师 / 会话 lead 的可写回合 | `openTurnMcp()` 的完整 catalog（`src/turn-mcp.js:27-57`） | 除 `agent_hub_architect_start` 外的全部已注册工具，包括 `agent_hub_team_directory` 与 `agent_hub_worker_dispatch` | 只读沙箱会再过滤到 `READ_TOOLS`（`src/turn-mcp.js:9-16`）；该集合只列 agents/models、worker_list/worker_read 和画板只读工具，**不含** `team_directory` 或 `worker_dispatch`。 |
| 直接 worker | worker MCP 桥（`WORKER_ALLOWED_TOOLS` + 每回合 catalog） | `agent_hub_run`、`agent_hub_run_parallel`、`agent_hub_subagents`、`agent_hub_worker_start`、`agent_hub_worker_list`、`agent_hub_worker_read`、`agent_hub_worker_cancel`、`agent_hub_checkpoint_worker`、`agent_hub_team_notes`、`agent_hub_team_messages`、`agent_hub_team_directory`、`agent_hub_tasks` | **没有** `agent_hub_worker_followup`、`agent_hub_worker_dispatch`、`agent_hub_finish_team`、`agent_hub_team_state`；`mcp.js` 的 server 端也只列这个子集，不是靠提示词隐藏。 |
| 子 worker | 父 worker 的按回合 catalog | 与父 worker 相同，但**去掉** `agent_hub_subagents` 和 `agent_hub_team_directory` | `src/index.js` 只对非子 worker 的 `catalog` 执行 `unshift`；子 worker“保持原有的工具集合”。 |
| 宿主浏览器 | `/overview`、`/team/control`、`/coordination/*` | 路由，不是模型工具 | 控制按钮只操作快照，不直接推进架构师回合。 |

`finish_team` 和 `team_state` 的 handler 还会再检查 `exec.worker`，所以即使 worker 绕过 MCP 直接摸到宿主注册表，也会被拒绝（`src/tools.js:2361-2367`、`2430-2436`）。`team_directory` 是例外：它按调用者 scope 只读，worker 可见但看不到别的团队（见 §3.5）。

Claude 系列的直接 worker 还多一条 `openHostTools()` 的每回合 catalog：它只挂 moodboard、`team_notes`/`team_messages`/`checkpoint_worker`，再加 `subagents`/`team_directory`（子 worker 去掉后两个）；stdio 桥（`WORKER_ALLOWED_TOOLS`，其他 harness 和旧 manager）才提供上面整张 W 表。两条路径都看不到 `worker_dispatch`/`worker_followup`/`finish_team`/`team_state`。

---

## 2. 状态机

### 2.1 团队状态

`TEAM_STATUS` 定义在 `src/orchestrator/model.js:10-18`：

| 状态 | 含义 | 当前谁会写 | 离开该状态 |
|---|---|---|---|
| `ready` | 已定义，但**当前没有生产写入者**。调度器可以“判定 ready”，但不会落库。 | 无 | 无（只存在于模型/测试输入）。 |
| `running` | 团队有回合在跑，或刚创建/刚恢复。 | `createTeam` 默认；架构师启动；`markDispatch` 首次派发（或从 `waiting` 新派发）；`/team/control` resume；`markTurnStart`（会话 lead 的 `turn/start`）。 | 架构师结束 → `waiting`/`paused`/`failed`；会话 lead 的 `turn/end` 且有未结算成员 → `waiting`；控制 → `paused`；重启恢复 → `interrupted`；`finish_team` → `completed`。 |
| `waiting` | 外部架构师回合成功结束、或会话 lead 的 `turn/end` 后团队尚未 `completed`，但还有 worker 未结算，等泵唤醒审查。 | `architect.js` 收尾；`team-state.markTurnEnd`（会话 lead 的 `turn/end`，仅 `running` 且有未结算成员）。 | 泵唤醒期间由架构师重新写 `running`；会话 lead 的 `turn/start` 或新派发（`markTurnStart`/`markDispatch`）→ `running`；泵判定 → `paused`。 |
| `paused` | 用户暂停/停止、架构师暂停、泵判定无进展。 | `/team/control`、架构师收尾、泵 `syncPaused`。 | 用户 resume → `running`；`finish_team` → `completed`。 |
| `completed` | `finish_team` 接受。 | 仅 `team-state.finishTeam` 成功。 | 控制面冻结：pause/stop/resume 拒绝；再次 `finish_team` 返回 `team <scope> is already completed`，不重写 summary 或水位。外部架构师以新目标启动时走 `startObjective`，以新 generation/轮次/派发水位回到 `running`（这是新目标，不是旧目标的继续）。 |
| `failed` | 架构师抛出异常，或最后一次回合失败。 | 架构师 `catch`/收尾。 | 可 `finish_team`（若 worker 都已结算），也可 resume。 |
| `interrupted` | 上一个进程里是 `running`/`waiting`，重启恢复时改写。 | 仅 `recoverTeams()`。 | 不会自动继续；可显式 resume。`run_parallel`/`worker_start`/`worker_dispatch` 只拒绝 `completed`，`interrupted` 仍可继续派发（重启丢的是执行回合，不是团队身份）。 |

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
                 ├─finish_team ok──> completed（一次性；再次 finish 拒绝）
                 │                        │
                 │                        └─architect.start / startObjective──> running（新目标：generation/轮次/水位重置）
                 │
                 └─重启恢复────────> interrupted ──显式 resume──> running
```

会话 lead 不跑 `architect.js` 收尾；宿主 `turn/start`/`turn/end` 只做状态投影（`projectTurnStart`/`projectTurnEnd`）：`markTurnEnd` 仅把 `running` 且仍有未结算成员的快照改成 `waiting`，`markTurnStart` 仅把 `waiting` 改回 `running`。两者都不改 generation/round/水位/summary；`markDispatch` 遇到 `waiting` 也只切回 `running`，不额外推进 generation 或 round。投影只匹配 `scope` 中 `lead:<session>`、快照 `sessionId` 与该会话一致且 `architectScope === null` 的快照，外部架构师的同名 session 不会被翻转。

| 字段 | 语义 | 谁改 | 约束 |
|---|---|---|---|
| `generation` | 控制代际。用户 pause/stop、`/team/control` resume、重启恢复各 +1；`startObjective` 在 `completed` 快照上再 +1（新目标）。**架构师在非 completed 快照上正常启动不 +1**，架构师收尾写 `paused` 和泵 `syncPaused` 也不 +1。 | `pauseTeam`/`stopTeam`/`resumeTeam`/`recoverTeams`；`startObjective` | 泵在一次 turn 前捕获它，await 返回后不一致就丢弃写回（`finishSuccess`/`finishFailure`），防止旧回调覆盖新代际。 |
| `round` | 同一 scope 的工作轮次。首次为 1；向已有快照再次启动架构师（含 completed 上的新目标）时 +1。 | `architect.js` 启动段 | 不是锁；只用于展示和判断“新的一轮”。 |
| `dispatchRevision` | 成功派发/结算的水位。 | `markDispatch`；`markWorkerResult`（每个 worker 结算、失败、取消各 +1）；`finish_team` 成功时再 +1；`startObjective` 在 completed 上再 +1 并把 `reviewedRevision` 追平。 | 只统计真正创建/恢复的 worker 与真正结算的 worker；失败的调用、重复 key 的 worker 重放不推进。 |
| `reviewedRevision` | lead 已审查到的派发水位。 | 泵成功唤醒后取 max(current, 捕获值)。 | 如果审查期间又派发了新工作，保留新水位未审查，泵会再唤醒。 |
| `coordinationRevision` | 协调消息/检查点水位。 | `markCoordination`：发团队消息、或检查点的 blocker 变化时 +1；只写已存在且未 `completed` 的快照。 | 不是 worker 结算水位；`markWorkerResult` 不碰它。 |
| `reviewedCoordinationRevision` | 已审查的协调水位。 | 泵在 `lastTurnKind` 为 `update`/`coordination` 时推进。 | §5.3 第 7 分支因此可达，但受 60 秒 `lastWakeAt` 窗口限制。 |
| `stalledWakes` | 连续无进展唤醒计数。 | `wakeLead` 每次 +1；`consumePendingTurn` 在 `kind === null` 时归零；`resumeTeam()` 归零；泵成功唤醒不清零。 | 到 8 时泵在“还有 worker 在跑”的情况下返回 `hold`（见 §8.13）。 |
| `continuedRevision` | 已经发过“继续”的那次派发水位。 | 泵 reserve `continue` 时写入；`resumeTeam()` 置 `null`。 | 阻止同一水位反复发继续提示。 |
| `pendingTurn` | 已保留但尚未消费的 lead 回合。 | 泵 `wakeLead` 写入；`consumePendingTurn` 清空；暂停/停止/恢复/重启恢复清空。 | TTL 60 秒；字段见 §4.3。 |
| `lastResultAt` | 最近一次 worker 结算的时间。 | `markWorkerResult`。 | 只用于快照内部诊断，不出现在 `team_state` 的公开投影中。 |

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

每个 worker 行另有 `resultRevision`（`store.js` 规范化，默认 0）：`settleWorker()` 每结算一次 +1，成功、失败、取消、孤儿对账都算；重复取消不再 +1，followup 把行改回 `running` 也不 +1（它只 +`attempt`）。`markWorkerResult` 同时给团队快照的 `dispatchRevision` +1 并写 `lastResultAt`，调度器用 `worker.resultRevision > reviewedRevision` 判断“失败后有没有新结果”。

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
| `agent_hub_worker_start` | 启动一个持久 worker | `prompt`（必填）、`agent`、`model`、`effort`、`provider_id`、`name`、`files`、`read_only`、`cwd`、`timeout_seconds`、`wait` | `{ok, worker}`；`wait:false` 时返回刚启动/排队的行 | 是 | 是 |
| `agent_hub_worker_dispatch` | 批量创建持久 worker（不等待） | `assignments`（1–24，每项 `key`/`prompt` 必填；可选 `name`/`agent`/`model`/`effort`/`provider_id`/`profileId`/`files`/`read_only`/`dependsOn`/`replaces`/`replaceReason`/`cwd`/`timeout_seconds`） | `{ok, workerIds, queued:true, duplicates, pump?}`；拒绝 `{ok:false, error}` | 是 | **否** |
| `agent_hub_worker_followup` | 续接持久 worker | `id`、`prompt`（必填）、`key`、`files`、`read_only`、`timeout_seconds`、`wait` | `{ok, worker}` | 是 | **否** |
| `agent_hub_worker_read` | 读一个 worker 的文本窗口 | `id`、`offset`、`limit`（默认 24576，上限 65536）、`checkpoint` | `{ok, worker, text, nextOffset, truncated, checkpoint?}` | 是 | 是 |
| `agent_hub_worker_list` | 分页列 worker | `offset`、`limit`（默认 20，上限 50）、`include`（`transcript`/`liveOutput`/`checkpoint`/`mcp`） | `{ok, workers, total, nextOffset, hasMore}` | 是 | 是 |
| `agent_hub_worker_cancel` | 取消 worker | `id`、`reason`（默认 “Cancelled by the lead.”） | `{ok, worker}`；`cancelled + abandoned`，保留 `sessionId` | 是 | 是 |
| `agent_hub_finish_team` | 结束团队 | `summary`（必填）、可选 `sessionId` | `{ok, completed, summary, scope}`；拒绝时 `{ok:false, completed:false, error, errors, unsettled}` | 是 | **否** |
| `agent_hub_team_state` | 读团队快照+成员 | 无 | `{ok, scope, completed, status, dispatchRevision, team, members}` | 是 | **否** |
| `agent_hub_team_directory` | 只读队友目录 | 可选 `parent_id`、`session_id` | `{ok, scope, self, members}`（最多 50）；越权返回空 members | 是 | 是 |
| `agent_hub_subagents` | 一层子 roster | `action`（`roster/spawn/dispatch/assign/checkpoint/complete/cancel/next/digest`）及对应字段 | 按 action 返回 `{ok, subagent(s), digest, worker, …}` | 是 | 是 |
| `agent_hub_team_messages` | 团队邮箱 | `action`（`send/read/list`）、`from`、`to`/`recipient`、`text`、`key`、`urgent`、`reply_to`、`agent`、`cursor`、`afterId`/`afterSeq`、`offset`、`offsetId`、`limit` | send：`{ok, message, messageIds, duplicate, delivery?}`；read：`{ok, messages, cursor, nextCursor, nextOffset, offsetId, hasMore, unread}`；list：`{ok, messages}` | 是 | 是 |
| `agent_hub_team_notes` | 团队便笺 | `action`（`list/get/set/delete`）、`key`、`value`、`cursor`、`offset` | `{ok, scope, notes\|note\|deleted, nextCursor, nextOffset, hasMore}` | 是 | 是 |
| `agent_hub_checkpoint_worker` | 保存 worker 检查点 | `summary`（必填）、`id`、`next`、`blocker`、`key` | `{ok, checkpoint, changed}` | 是 | 是 |

补充：

- `agent_hub_agents`、`agent_hub_route_models`、`agent_hub_architect_start`、`agent_hub_plan`、`agent_hub_profile`、`agent_hub_tasks`、`agent_hub_worktrees`、`agent_hub_approvals`、`agent_hub_models`、`agent_hub_updates` 也在 `registerTools()` 中注册，但不属于本文的团队契约；它们不改变上面的状态机。
- 所有工具都返回紧凑 JSON 字符串；失败通常是 `{ok:false, error}`，不是抛给模型的异常。
- `agent_hub_run_parallel` 的 24 项上限、`max_concurrency` 1–8、`timeout_seconds` 1–1800（默认 600）来自工具 schema/`timeoutOf()`。
- `agent_hub_worker_dispatch` 也是 1–24 项；每项 `dependsOn` 最多 20 个、`key` ≤80 且只允许 `[A-Za-z0-9_-]`、`name` ≤80、`replaceReason` ≤2000；`worker_list` 的 `limit` 超过 50 会被压到 50，`worker_read` 的 `limit` 超过 64 KiB 会被压到 64 KiB。
- `worker_list`/`worker_read`/`worker_cancel`/`worker_followup`/`checkpoint_worker` 都按调用者身份做 scope 过滤：lead/架构师看到自己 scope 的 worker；直接 worker 看到同 team/lead/architect 的行，行里没有这三种归属时退回 `worker:<id>`。绑定到 team/lead/architect 的外队 id 与不存在的 id 一样返回 `unknown worker`，不会泄露存在性；无归属的 legacy 行仍按 `selectTeamWorkers` 的旧规则可见（见 §8.16）。无调用者身份的宿主注入调用保留旧的“全量”行为。`checkpoint_worker` 的 worker 桥只能写自己，architect/lead 只能写本 scope 成员，外队/未知 id 都返回 `unknown worker`（见 §6.4）。
- `agent_hub_run_parallel`、`agent_hub_worker_start`、`agent_hub_worker_dispatch` 在创建任何工作之前先检查调用者 scope 的团队快照：`completed` 直接拒绝，错误以 `team <scope> is already completed` 开头并提示 `start a new objective before dispatching more work.`；`interrupted` 不在拒绝之列（重启丢失的工作继续派发是正常用法）。`finish_team` 对 completed 同样拒绝（见 §3.3、§4.8）。
- `worker_read` 把 `transcript` 与 `liveOutput` 合并成一段文本，按**字符**窗口返回；`worker` 快照里的 `transcript`/`liveOutput` 也只保留与窗口相交的部分，所以历史很长的 worker 仍只返回一页加元数据。`checkpoint:true` 才返回完整 checkpoint（`summary`/`next`/`blocker`/`key`/`at`）。
- `worker_list` 的每行是紧凑投影：状态、agent/model/provider/account、turns/attempt/resultRevision/abandoned、files/readOnly/dependsOn、queueReason、lastOutput/error、bounded checkpoint；行按 store 的新到旧顺序返回，`transcript`/`liveOutput` 默认只留 2 条/500 字的尾巴，`include` 才放大。

### 3.2 `run_parallel` 的键、依赖与替换

- `key`：≤80 个 `[A-Za-z0-9_-]`；同一 `(scope, key)` 的**请求哈希**相同才复用。请求哈希包含 agent、prompt、model、effort、providerId、route、files、cwd、timeout、approval、readOnly、dependsOn、replaces/reason、workerId（`dispatchContentHash`）。
- 不传 `key` 时自动生成 `auto-N`，**不参与幂等**，也不会写进可复用的 dispatch 记录。
- `dependsOn` 只能引用**本批更早的 key**，或上一次调用已经存在的 key；自引用、前向引用、未知 key 都直接拒绝。依赖失败/取消/缺失时，依赖者在本批标记 `failed` 且 `neverStarted: true`，不占并发名额；依赖仍在跑或仍在排队时，最终标记 `pending` 并给原因。
- `replaces` 只能指向“失败回合”或“已完成但被 lead 判定结果不合格”的 key；替换链最多 3 次尝试（首次 + 2 次替换），再失败就必须报告。
- 可写项中**声明了 `files`** 的项必须两两不重叠，否则整批拒绝；`readOnly` 项可以重叠。`[]` 参与重叠比较（等于整个 checkout）；完全不声明 `files` 的项不进入批内写作用域冲突检查（与 `agent_hub_run` 的旧行为一致）。
- 跨队文件租约被占用时，该项标 `queued`，保留原因，不启动，也不占名额；最终出现在 `pending`。

### 3.3 `finish_team`

流程（`src/tools.js` 的 `agent_hub_finish_team` → `src/team-state.js` 的 `finishTeam()`）：

1. 拒绝 `exec.worker`（worker 不能结束自己所在的团队）。
2. `summary` 必须非空；存储时按快照上限截到 4000 字符。
3. 用 `dispatchScopeOf()` 得到 scope；先读当前快照。若已是 `completed`，立即返回 `{ok:false, completed:false, scope, error:"team <scope> is already completed", errors:[…], unsettled:[]}`，**不调用 `ensureTeam`、不刷新 `updatedAt`、不重写 summary/水位**。
4. 否则 `selectTeamWorkers()` 从 store 的 `workers` 中选成员（store 最多保留 60 行），再 `ensureTeam(scope, …)`；即使随后拒绝，也留下/保留一份可恢复的快照（新建时为 `running`）。
5. 对每个成员做“仍在停止”检查：已结算但 session 仍在跑、或 `cancelled` 且 `hasRunningTurn` 为真，都返回 `FINISH_STOPPING_ERROR`。`finishTeam()` 内部还支持 `stoppingTurns`，但当前工具调用没有传这个 option。
6. `assertFinishable()`：只要有一个非 `completed`/非 `abandoned` 行，就返回 `FINISH_UNSETTLED_ERROR` 并列出未结算者。
7. 成功：`status: completed`、`summary`、`error: null`、`dispatchRevision +1`、`pendingTurn: null`，并把映射后的成员写入快照。
8. `finishTeam()` 内部还会再查一次 `completed`（防止绕过工具预检的调用）；命中时返回 `alreadyCompleted: true`，不写快照。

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

### 3.5 `team_directory`：只读队友目录

`agent_hub_team_directory` 由 `src/tools.js` 注册，也出现在 `src/mcp.js` 的 `WORKER_ALLOWED_TOOLS` 里；`src/index.js` 为**直接 worker** 的回合 catalog 加入 `agent_hub_subagents` 和 `agent_hub_team_directory`，子 worker 则保持原集合（看不到这两个）。可见性上它是 **W（worker 桥）与 S（会话 lead/架构师的完整工具面）都可读**的工具，区别只在 scope；它只读：不写快照、不推进任何水位。

| 项 | 行为 |
|---|---|
| 参数 | 都可省略。`parent_id` 读该 worker 行所属的 team/architect/lead scope；`session_id` 读一个 lead 会话；都给时 `session_id` 优先。未知字段 handler 不读取（schema 声明 `additionalProperties:false`）。 |
| 返回 | `{ ok, scope, self, members }`；异常时 `{ ok:false, scope:null, self, members:[], error }`。`members` 最多 **50** 行（`DIRECTORY_MEMBERS`），沿用 store 的成员顺序，不做额外排序。 |
| 成员字段 | `id`、`name`、`status`、`provider`、`model`、`readOnly`、`files`、`dependsOn`、`parentWorker`、`teamProfileId`、`leadSessionId`、`updatedAt`、`queueReason`。不含 transcript/liveOutput；checkpoint 正文也不返回。 |
| 字段上限 | name/parentWorker ≤80，provider ≤64，model ≤200，files ≤50×300，dependsOn ≤20×80，queueReason ≤300，teamProfileId ≤64，lead/architect session ≤300；`readOnly` 也把 `approval: 'plan'` 视为 true。 |
| scope 构造 | 与 `dispatchScopeOf` 同拼法：`team:<id>` + `/architect:<architectScope>` 或 `/lead:<sessionId>`；没有 team 时是 `architect:…` / `lead:…`；什么都没有时 `global`。用 `parent_id` 找行时可退到 `worker:<id>`。 |
| scope 隔离 | 显式 `parent_id`/`session_id` 必须过 `directoryRequestAllowed`：绑定 lead 不能跳到别的 lead，worker 不能离开自己的 architect/team；越权请求返回空 `members`，不是错误，也不泄露目标是否存在。worker 调用还会按 `directoryRowVisibleToCaller` 再过滤，并隐藏 `abandoned`/`cancelled`/被替换的行。 |
| 架构师可用 | 是。外部架构师/会话 lead 走完整工具面，可读自己 scope 的目录；工具自身没有 `exec.worker` 拒绝，因此它不会像 `team_state`/`finish_team` 那样挡住 worker。 |
| 典型用途 | worker 找同队可协作的队友、读 `queueReason` 判断谁占着文件/名额；lead 用 `session_id` 在同一个团队里查看一个带 lead 绑定的目录。它不能替代 `team_state`（没有 objective/summary/error/水位），也不能写入或结束团队。 |

### 3.6 `worker_dispatch`：批量持久队列

`agent_hub_worker_dispatch` 是 `worker_start` 的批量、持久、不等待版本：先把 1–24 条 assignment 校验并写成 `queued`，立刻返回 `workerIds`；真正的启动由常驻泵/队列在依赖、文件租约和团队名额允许时完成。它与 `run_parallel` 的区别是**结果不是一次性输出**：每项是保留原生会话的持久 worker，之后还能 followup。

| 项 | 行为 |
|---|---|
| 请求 | `assignments`（1–24）。每条必须有 `key`（≤80，`[A-Za-z0-9_-]`）和 `prompt`；可选 `name`、`agent`、`model`、`effort`、`provider_id`、`profileId`、`files`、`read_only`、`dependsOn`、`replaces`、`replaceReason`、`cwd`、`timeout_seconds`。调用者带受信任的 `teamProfileId` 时，assignment 显式给的 `profileId` 必须与它一致，否则整批拒绝。 |
| 返回 | `{ ok:true, workerIds, queued:true, duplicates, pump? }`。`workerIds` 与输入逐项对齐；`duplicates` 是 `{index, key, id}`；`pump` 是这一次立即 drain 的 `{started, queued}`（drain 失败时缺省，队列仍持久）。 |
| 幂等 | 请求哈希 = 工作内容（prompt/agent/model/effort/provider/files/cwd/timeout/readOnly/dependsOn/replaces/replaceReason，其余字段按 `null` 计入）+ `profileId`，存 `dispatches` 段，键是 `(dispatch scope, key)`。同批重复 key、跨调用重复 key 且内容相同 → 返回原 worker id；内容不同 → `idempotency key was already used with different arguments.`。 |
| 依赖 | `dependsOn` 只能引用**同批更早的 key**或已存在的 worker id；自引用、前向、未知 key 在创建任何行之前拒绝。依赖未结算时行保持 `queued` 并写 `queueReason: {kind:'dependency', name}`；依赖 `failed/cancelled/abandoned` 时依赖者直接结算为 `failed`（`dependency "<id>" failed/cancelled`）。 |
| 替换 | `replaces` 必须是已存在的 worker；等全部新行创建成功后才取消旧行：`status: cancelled`、`abandoned: true`、`error: replaceReason`（缺省 `replaced by <key>`）、`queuedStart: null`，并把旧行 `resultRevision` 至少 +1。新行 `attempt = 旧 attempt + 1`。 |
| 失败回滚 | 任何一条校验/创建失败都返回 `{ok:false,error}`，且本批已创建的行逐一 `cancel` 后写 `cancelled + abandoned`，错误是 `The dispatch batch was refused; this worker never started.`；不会留下可运行的半批。 |
| 水位 | `markDispatch` 只为真正新建的行 +1；重复 key 返回的旧 worker 不重复计数。 |
| 队列 | 依赖 → `queueGate`（同 checkout 文件冲突/跨队租约 → 团队 `maxParallel` 额度）→ 需要原始 argv 的 `args`。`needsOriginalArgs` 的行留给 `resumePending()`，泵不猜 argv。 |
| 权限 | handler 先拒绝 `exec.worker`：“Only the architect/lead can dispatch persistent workers; a worker cannot dispatch more workers.”；`WORKER_ALLOWED_TOOLS` 也不列它。 |

| 对比 | `worker_start` | `run_parallel` | `worker_dispatch` |
|---|---|---|---|
| 产物 | 1 个持久 worker | 1–24 个一次性结果 | 1–24 个持久 worker |
| 是否等待 | 默认 `wait:true` | 等整批结果 | 立即返回 id |
| 谁启动 | 工具直接跑首轮 | 调用内并发跑完 | 持久队列/泵 |
| 依赖 | 无 | 本批 `dependsOn` | 本批 key 或已有 worker id |
| 重复 key | 无内建 | `dispatches` 复用结果 | `dispatches` 复用 worker id |
| 后续续聊 | `followup` | 无（一次性） | `followup` |

### 3.7 架构师 harness 的 MCP 门槛

外部架构师必须能挂载 `agent-hub` 的回合 MCP server；否则它只能规划、不能派发或审查。代码把这个事实放在一个常量里，不在提示词里猜：

- `MCP_CAPABLE_ARCHITECTS`（`src/architect.js`）= `CATALOG.filter(attachesTurnMcp)`。`attachesTurnMcp()` 接受 `claude`、`aliasOf === 'claude'`（GLM/MiMo），以及 `supportsTurnMcp()` 返回 true 的 Codex、Muse、Pi、Oh My Pi 和 `ACP_LAUNCH` 覆盖的 ACP harness。
- ZCode 在 `EXCLUDED_HARNESSES` 里按名字排除，文案是 `ZCode is excluded as the architect: its headless form cannot attach the agent-hub team tools, so it could not dispatch or review work; …`。
- `architectHarnesses()` 只返回 `refusalFor(entry) === null && MCP_CAPABLE.has(entry.id)` 的 id；`architect.start()` 在启动任何进程之前再检查一次 `MCP_CAPABLE.has(entry.id)`，拒绝文案是 `"<Name> cannot attach the agent-hub team tools; choose Claude Code, Codex, Muse Code, Pi, Oh My Pi, or another MCP-capable harness."`。
- 因此“能跑 headless”不等于“能当架构师”：目录里列出但不在集合中的 CLI 不会被交给 `architect.start()`。会话 lead 不受这一条限制，因为它走宿主自己的工具注册表。

### 3.8 `worker_cancel` 与 `worker_followup` 的结算

`worker_cancel`：

| 项 | 行为 |
|---|---|
| `reason` | 可选字符串；trim 后 ≤2000；空/缺省用 `Cancelled by the lead.`。写在 `worker.error`，不是单独字段。 |
| 行状态 | `status: cancelled`、`abandoned: true`，保留 `sessionId`；清 `runId`、`queuedStart`、`queueReason`、`failoverPending`、`failover`、`childReviewPending`、`liveOutput`、`nudged`/`resumePrompt`/`timedOut`。 |
| 结算 | 第一次取消走 `settleWorker(..., 'cancelled')`，推进一次 `resultRevision` 并触发 `onWorkerResult`（宿主再 `markWorkerResult`）；重复取消只更新行，不再 +1。 |
| 子智能体 | `children.stop(id)`：运行中的子 worker 先 `workers.cancel`，子 roster 行以 `failed + stopped: true` 结算并写 `reason: 'cancelled: parent worker stopped'`；父行不会留下 parked 的子审查。 |
| 竞态 | 迟到的 runner 结算若仍是 `cancelled`，`settleWorker()` 保留 `abandoned` 和 lead 写下的 `error`，不会把原因覆盖成空。 |

`worker_followup`：

| 项 | 行为 |
|---|---|
| 继承 | `files` 省略时沿用 worker 上一次的 `files`；`read_only` 省略时沿用上一次的 `readOnly`。显式 `read_only: true` 进入 plan；显式 `false` 且上次是 plan 时回到 `ask`。 |
| 尝试 | 每次成功 resume 都 `attempt + 1`，同时清空 `error`/`abandoned`/`nudged`/`timedOut`/`failover`/`checkpoint`/`lastOutput`，保留 `sessionId`。 |
| 幂等 | `key`（≤80，`[A-Za-z0-9_-]`）按 `(worker id, key)`：同 key 同内容在进程内返回同一 promise，重启后从 `dispatches`（`kind:'followup'`）返回旧 turn 快照；不同内容报错。`wait` 只决定调用是否等 turn，不影响 key 的去重。 |
| 运行中 | 未带 key 的 followup 在 `queued/running/parked` 或 `active.has(id)` 时直接报 “worker is still running”；带 key 的相同请求先命中缓存，即使原 turn 还在跑也返回它。 |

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
| `worker_dispatch.assignments[].key` | `(dispatch scope, key)` | 返回既有 worker id（`duplicates`），不新建 | 报错“idempotency key was already used with different arguments.” | `dispatches` 段；请求哈希额外包含 `profileId`，记录里带 `id`/`workerId` |
| `worker_followup.key` | `(worker id, key)` | 进程内返回同一 promise；重启后返回 `dispatches` 里保存的 turn 快照 | 报错 | 进程内 `followupKeys`（最多 200）**加** `dispatches` 段（`kind: 'followup'`，最多 200，结果字段有界） |
| `team_messages.key` | `(scope, from, key)` + 收件人/正文/replyTo | 返回既有 message/messageIds，`duplicate: true` | 报错 | `teamMessages` 段；最多 200 条 |
| `checkpoint_worker.key` | `(worker id, key)` | 返回此前 checkpoint，不触碰 worker，`changed:false` | 报错 | 进程内 ledger（每 worker 50 个 key）+ store 的 `checkpoint.key` 兜底；重启后只有带 `key` 的旧记录可识别 |
| `subagents` 的 assignment `key` | `(parentId, key)` | 返回既有子 worker | 报错“同一 key 属于不同请求” | `subagents` 段，行上保存 `key` 与请求哈希 |
| `team_notes` 的 `key` | `(note scope, key)` | **不是幂等**：覆盖写 | 不适用 | `teamNotes` 段；空值删除，全局最多 100 条 |

补充：`run_parallel` 的记录只有在**真正到达 runner**后才写入；被依赖阻塞（`neverStarted`）或跨队排队（`pending/queued`）的 unit 不写，避免把未执行的工作当成可复用结果。`replaces` 成功后会更新被替换记录的 `replacedBy`，防止同一条链被重复替换。`worker_dispatch` 的记录在行写出后、`markDispatch` 之前写入，所以重复调用即使泵还没来得及启动也不会再建一份。

### 4.5 文件租约与文件冲突

| 机制 | 位置 | 规则 |
|---|---|---|
| 跨队建议性租约 | `src/scope-registry.js` | 按 checkout root 归一化；`files` 用 `scopesOverlap()`（大小写不敏感、`a` 与 `a/b` 视为重叠）；`readOnly` 不取租约；`[]` 表示整个 checkout；未声明 `files`（`undefined`）不取租约。默认 TTL 30 分钟，每次运行续租。 |
| 同队 scheduler 冲突 | `src/orchestrator/model.js` | `holds()` 只认 `running/waiting/parked` 且非 `readOnly`；`conflicts()` 对父子关系豁免；`queueReason()` 的顺序是**依赖 → 并发名额 → 共享文件**。 |
| worker 启动闸门 | `src/workers.js` `queueGate()` | 先查同 checkout 的 running/slotReservation/parked 兄弟与 running 子 worker，再查跨队租约；返回 `files`/`scope`，最后才是 team `slot`。`pumpQueued()` 另在更前面先判依赖。 |
| 一次性派发 | `src/tools.js` | `agent_hub_run` 与 `run_parallel` 的每个 unit 在启动前 `blockedBy` + `reserve`，在 `finally` 释放；被租约挡住时 `run` 直接返回 `ok:false`，批处理项转 `queued/pending`。 |

**建议性**的含义：租约只在本进程的 `WeakMap`（按 store 对象）里；它不会阻止另一个 DSH 进程、另一个原生 CLI 或用户自己写文件；进程崩溃后最多靠 30 分钟 TTL 清掉。`workers.holdScope()` 遇到 `reserve()` 返回 `null` 的竞争时选择“照常运行”（注释明确说 advisory），而一次性派发会把 `null` 当阻塞；两者语义略有差异。

### 4.6 依赖

| 层 | 规则 |
|---|---|
| `run_parallel` | `dependsOn` 只能指向本批更早的 key 或既有记录；失败/取消/缺失的依赖让依赖者立即失败且不占名额；运行中/排队中的依赖让依赖者保持 `waiting`，最终 `pending`；依赖完成不自动推进 `dispatchRevision`。 |
| `worker_dispatch` | `dependsOn` 可指向本批更早 key 或已存在 worker id；前向/未知依赖整批拒绝。行先 `queued`，`pumpQueued()` 每 tick 检查：依赖全 `idle/completed` 才启动；依赖 `failed/cancelled/abandoned` 时依赖者直接 `failed`，错误 `dependency "<id>" failed/cancelled`，不占用并发名额。 |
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
3. 当前快照不是 `completed`；finish 是一次性决定，第二次调用不会重写已完成快照。
4. 成员集由 scope 选出；不属于该 scope 的行不参与。
5. 所有成员要么 `completed`（宿主 `idle`），要么显式 `abandoned`（宿主 `cancelled`）。
6. 没有任何“已结算但进程仍在停止”的成员；`FINISH_STOPPING_ERROR` 会点名。
7. 没有 `failed/running/queued/parked/interrupted/未知` 成员；`FINISH_UNSETTLED_ERROR` 会点名，并要求 followup 或带原因取消。

失败不会删除快照；成功才写 `completed`。`completed` 之后 pause/stop/resume 都返回拒绝；再次 `finish_team` 返回 `team <scope> is already completed`，不会重写 summary、`dispatchRevision` 或成员。`finish_team` 是**唯一**能把团队写进 `completed` 的工具；架构师回合成功只写 `waiting`。

**新目标与派发闸门**：已完成的团队不是通过再调一次 `finish_team` 复活，而是由外部架构师启动段调用 `startObjective()` 打开新目标：

- 对 `completed` 快照：`status: running`、`generation +1`、`round +1`、`dispatchRevision +1`、`reviewedRevision = 新 dispatchRevision`，清空 `summary/error/pendingTurn/stalledWakes/continuedRevision/leadFailure`；旧 finish 决定不再满足新目标。
- 对其他状态：走历史的 ensure + running 语义（已有快照则刷新 session/objective、`round +1`、清空 error）。

`agent_hub_run_parallel`、`agent_hub_worker_start`、`agent_hub_worker_dispatch` 在创建任何工作前都会检查 scope 快照：`completed` 直接拒绝，错误里带 `start a new objective before dispatching more work.`；`interrupted` 不拒绝，继续派发是重启后恢复工作的正常路径。

### 4.9 重启恢复、对账与 resume 重排

启动顺序（`src/index.js`）：

1. `createTeamState()` 读取 `teams` 段并规范化。
2. `recoverTeams()` 把 `running`/`waiting` 改成 `interrupted`，`generation +1`，`pendingTurn = null`，错误写 `DSH Agent Hub restarted. Resume explicitly to continue.`；`paused/failed/completed/ready` 不动。
3. 创建架构师、泵、workers、子调度器。
4. `subagentScheduler.restore()`：恢复 `parked`/`failoverPending` 的子任务关系，无法恢复的父任务会被 `stop()`。
5. `teamPump.start()`，然后 `workers.resumePending()`；泵的第一个 tick 先 `reconcileOrphans()`，再清过期 reservation、drain 持久队列、做 `nextAction`。

行为边界：

- **团队不会自动恢复**：`interrupted` 必须显式 resume；`/team/control` resume 或 `/architect/resume` 才会重新启动。
- **架构师原生会话**：`architect-sessions.json` 保存 `sessions`、`stalls`、`reviews` 三张表，各最多 40 条。重启后同一 slot 的原生会话可续；待审查批次只在 `sessionId`、goal、connection epoch、architectScope、cwd 都匹配时从 `book.reviews`/`reviewBatch` 恢复（`architect.js` 的 `reviewBatch` 恢复段）。如果宿主在领队交回原生 session ID 之前退出，就没有可恢复批次。
- **worker 队列**：`queued` 且最后一条 transcript 是 `EMPTY_REPLY_PROMPT` → 继续 nudge；有 `queuedStart.timeoutMs` 和原始 prompt → 重放；缺少 prompt 或需要原始 argv → 标 `interrupted`，要求重新提交；`parked` → 续接子任务审查；`running + failoverPending` → 用最后一条 prompt 重试；普通持久 `running` 在 store 加载时已规范化成 `interrupted`（有 `childReviewPending` 时是 `parked`）。
- **依赖不抢跑**：`queued` 且带 `dependsOn` 的行在 `resumePending()` 里被跳过，留给 `pumpQueued()` 等依赖结算；否则重启会先启动依赖者。
- **丢失回报的 `running` 是孤儿**：泵每 tick 调 `workers.reconcileOrphans()`，默认 `staleMs = ORPHAN_RUN_MS = 60_000`。行不在本进程 `active`、`runId` 不活跃、且 `updatedAt` 早于阈值（或读不出时间）时，释放租约/名额、停止子任务、把行结算为 `failed`，错误是 `The run ended without reporting back.`，并推进 `resultRevision`。这覆盖同进程内 runner 丢失回报、或注入 store 未做重启规范化的情形；正常重启的 `running` 已在加载时变成 `interrupted`。
- **resume 重排**：`createTeamState().resumeTeam(scope)` 除了把快照改成 `running`、`generation +1`、`dispatchRevision +1`、清空 `summary/error/pendingTurn/stalledWakes/continuedRevision/leadFailure`（**保留** `reviewedRevision`），还会把 scope 内 `cancelled`/`failed`/`interrupted` 的 worker 重新置 `queued`：`failed`/`interrupted` 的 `attempt +1`，`cancelled` 不 +1；清除 `error/abandoned/runId/nudge/timedOut/failover`，保留 `files`/`dependsOn`/`resultRevision`，并写 `queuedStart` 让旧启动路径重放。路由随后调用 `workers.resumeQueued(requeuedIds)`，有活跃 turn 未退净时用 `resumeIntents` 延后一次启动。`completed` 团队拒绝 resume，且不 requeue 任何行。
- **幂等边界**：`worker_followup.key` 现在写 `dispatches`，重启后仍能返回旧 turn；checkpoint 的进程内 ledger、`inFlight`/`nudgingTurns` 仍在重启后消失。`run_parallel`/`worker_dispatch` 的 ledger、消息、便笺、子 roster 落盘，通常可跨重启；但依赖 store 是否支持对应 section。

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
| 孤儿 worker 判定 | 60 秒 | `ORPHAN_RUN_MS`，`src/workers.js` |
| 架构师失败重试延迟 | 60 秒 | `RETRY_DELAY_MS`，`src/architect.js:67` |
| 架构师静默看门狗 | 20 分钟 | `ARCHITECT_SILENCE_MS`，`src/constants.js:39` |
| 架构师默认超时 | max(10 分钟, 静默预算 + 1 分钟)，上限 30 分钟 | `architect.js:661-667` |
| worker 静默看门狗 | 20 分钟 | `WORKER_SILENCE_MS`，`src/workers.js:69-70` |
| worker 看门狗检查 | 30 秒 | `WORKER_SILENCE_CHECK_MS`，`src/workers.js:72` |
| 文件租约 TTL | 30 分钟 | `DEFAULT_SCOPE_TTL_MS`，`src/scope-registry.js:21` |
| 邮箱/便笺单页 | 约 24 KiB | `PAGE_CHARS`，`src/coordination.js` |
| worker 列表单页 | 默认 20，上限 50 | `WORKER_LIST_DEFAULT_LIMIT` / `WORKER_LIST_MAX_LIMIT`，`src/tools.js` |
| worker 读单页 | 默认 24576，上限 65536 字符 | `WORKER_READ_DEFAULT_LIMIT` / `WORKER_READ_MAX_LIMIT`，`src/tools.js` |
| 团队快照上限 | 50 | `MAX_TEAMS`，`src/team-state.js:24` |
| 派发替换上限 | 3 次尝试 | `DISPATCH_MAX_ATTEMPTS`，`src/tools.js:624` |

泵的定时器会 `unref()`，不会单独拖住 Node 进程；`start()` 幂等，`dispose()` 后所有 tick 都是空操作。

### 5.2 泵的一轮

```
每 5 秒 tick()
  ├─ reconcileOrphans()（默认 stale 60 秒；失败只写 lastTickError，不挡唤醒）
  └─ 遍历 listTeams()（teamState.listTeams，或 store 的 teams 段）
      ├─ current = clearExpiredPendingTurn(team, now)
      ├─ pumpQueued({ scope })（依赖 → 文件/跨队租约 → 团队名额 → args；启动 queued）
      └─ processScope(current)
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

`tick()` 的报告里，`reconciled` 是本次被孤儿对账结算的 id，`pumped` 是本次 drain 启动的 queued id；`pumpError`/`error` 只用于诊断，不改变该 tick 的唤醒决策。

`pumpQueued()` 的启动条件是（按代码顺序）：依赖必须是 `idle`/`completed`；没有依赖失败（否则依赖者直接 `failed`）；`queueGate()` 通过（先同 checkout 文件/跨队租约，再团队 `slot`）；最后跳过 `queuedStart.needsOriginalArgs` 的行。每启动一行先占 `slotReservations`，`runTurn` 持久化 `running` 后再释放这个占位；`report.started/queued/failed/reasons` 会给出每个未启动行的 `{kind, name?}`。注意别和 `orchestrator/model.js` 的 `queueReason()` 顺序混淆：那里是**依赖 → 并发名额 → 共享文件**，而 `pumpQueued()` 的闸门先查文件/跨队租约、最后才查团队名额。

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
| 7 | 还有 worker 在跑、lead 空闲，`coordinationRevision > reviewedCoordinationRevision`，且 `now - lastWakeAt >= 60s` | `lead`/`update` | 是（`markCoordination` 让该分支可达） |
| 8 | 还有 worker 在跑，或 lead 正在跑 | `null` | 否 |
| 9 | 空闲，且有直接 worker 的依赖已 `failed/stopped` | `failBlocked` | 否 |
| 10 | 空闲，但仍有未结算 worker | `null` | 否 |
| 11 | `dispatchRevision <= reviewedRevision` 且 `lastTurnKind === null` | `ready` | 否（仅跳过；有 sidecar 待审查时改判 review） |
| 12 | `dispatchRevision <= reviewedRevision` 且 `continuedRevision !== dispatchRevision` | `lead`/`continue` | 是（一次继续） |
| 13 | `dispatchRevision <= reviewedRevision`（继续也结束但无新工作） | `paused`（ended-without-finishing） | 是（同代际写 paused） |
| 14 | 其余：有已结算结果待审查 | `lead`/`review` | 是（审查提示） |

`nextAction` 的三个关键前提：

- 它只**决策**，不改状态；启动/保留/暂停都由调用方做。
- 第 1/9 步的 `failBlocked` 和第 2 步的 `launch` 仍没有生产执行者；泵只执行 `pumpQueued()` 的**持久队列 drain**，不会替 `nextAction` 启动任意 worker，也不处理 `failBlocked`。worker 的实际启动仍走 `agent_hub_run(_parallel)`、`agent_hub_worker_start`/`worker_dispatch` 或 `subagentScheduler`。因此不要把它当成“唯一调度器”（见 §8.7）。
- 第 7 分支要求 `coordinationRevision` 真的被推进；该推进只来自团队消息写入或检查点 blocker 变化（`markCoordination`），不是 worker 完成，也不是便笺写入。

### 5.4 水位、无进展与 stalled

- 成功派发推进 `dispatchRevision`；每个 worker 结算由 `markWorkerResult` 再 +1 并写 `lastResultAt`；泵审查成功后把 `reviewedRevision` 推到“审查开始前观察到的值”。如果审查期间又派发了新工作，新水位保留，下次再唤醒。
- 失败唤醒不再只看快照水位：`nextAction` 要求直接 worker `failed` 且该行的 `resultRevision > reviewedRevision`，因此一次结算不会因为重复的 `dispatchRevision` 而反复唤醒。
- 协调唤醒用 `coordinationRevision`/`reviewedCoordinationRevision`：团队消息写入、检查点的 blocker 变化推进前者；泵成功消费 `update`/`coordination` 回合时把后者追平。`lastWakeAt` 保证最多每 60 秒一次。便笺写入本身不推进这个水位。
- 泵每次 `wakeLead` 都让 `stalledWakes +1`；`consumePendingTurn` 只有在 `kind === null`（普通用户回合）时才归零，`resumeTeam()` 也会归零。**仍然没有“worker 完成即清零”的生产写入**，所以连续唤醒 8 次后有 live worker 时，`nextAction` 会返回 `hold`，直到 worker 全部结算或快照被其他路径改写。是否符合预期未验证（见 §8.13）。
- `hold` 只记录 `lastWakeError` 并设置冷却，不改变快照状态；`paused` 只在 generation 相同且状态仍是 `running/waiting` 时写入，避免和用户 resume/restart 竞争。

### 5.5 谁执行什么

| 决策 | 生产执行者 | 备注 |
|---|---|---|
| `lead`（review/failed/continue/update） | 泵 → `resumeArchitectRun` → `architect.start` | 处理 `waiting` 快照；泵只走外部架构师路径，不会唤醒宿主会话。 |
| `launch` | 工具调用 / `subagentScheduler` | 泵明确跳过；`nextAction` 的 launch 分支是共享决策模型的一部分。 |
| 持久 `queued` 行 | 泵每 tick / `worker_dispatch` 立即 drain | `pumpQueued()` 只启动已写入的 queued 行，不做 `nextAction` 的 launch 决策。 |
| `failBlocked` | 无生产执行者 | 依赖失败目前由 `run_parallel`/`runDispatchWaves`、`worker_dispatch` 的依赖链和子 roster 自己处理。 |
| `ready` | 无状态写入 | 泵只跳过；有 sidecar 审查时改判 review。 |
| `hold` | 泵 | 记录错误 + 冷却。 |
| `paused` | 泵 | 同代际写 `paused`，不 bump generation。 |

---

## 6. 协作

### 6.1 便笺（team blackboard）

- 存储：`teamNotes` 段，全局最多 **100** 条（不是每 scope 100），按 `updatedAt` 保留最新 100 条。
- 一条便笺：`{scope, key, value, updatedAt, rev, author?}`。`rev` 是每 scope 单调递增的版本号（进程内计数器跨删除保留；重载后从现有行最大值继续），不保证跨进程全局唯一。
- 键：`(scope, key)`；同 key 在不同 scope 是两条独立记录。
- scope：默认 `global`；工具调用用 `notesScopeOf(exec)`，优先 `team:<id>/architect:<scope>` 或 `team:<id>/lead:<session>`；worker 桥没有团队上下文时退到 `worker:<id>`。scope 最长 512 字符。
- `author` 由调用面绑定：worker 是自己的 id，lead/架构师是 `architect`；模型不能传 author。
- key ≤80；value ≤8000；空 value 等于删除。`set` 是覆盖写，不提供幂等。
- `list` **按 key 升序**（不是按时间），这样分页期间被更新的便笺不会从游标后滑走；游标是上一页最后一个 key（`nextCursor`），也接受 `offset` + `nextOffset`。单页约 **24 KiB**（key+value+author+固定开销），默认最多 100 条，返回 `nextCursor/nextOffset/hasMore`。
- `objective` 是保留 key：`list` 永不返回它，但 `get` 仍可按名读取；这是应用/领队目标与普通便笺的分界。
- 遗留行没有 scope 时按 `global` 读；`get/list/delete` 的旧 1/2 参数形式仍操作 `global`。

### 6.2 消息与 seq

- 存储：`teamMessages` 段，最多 **200** 条；`readMessages()` 在读取时补齐遗留 `seq`，并把重复/倒序的 seq 调成严格递增，保证游标不会吞消息。
- 一条消息：`{ id: 'msg-xxxxxxxx', seq, from, to, text, at, readBy, replyTo?, key?, requestedTo?, scope?, urgent? }`。正文单条上限 1 MiB；邮箱分页仍按约 24 KiB 切。
- 地址只接受 `architect`、`user`、`all`、`worker-<id>`、UUID 队友 id；普通名字会被拒绝，避免拼错后静默丢消息。`to` 是旧拼写，`recipient` 是等价别名；两者都给时 **recipient 胜出**。
- `send()` 是简单追加；`sendTracked()` 带 `key`，按 `(key, from, scope)` 去重；`urgent` 必须走 tracked（工具描述也要求 key）。
- `from` 由调用面绑定：lead 为 `architect`（用户操作除外），worker 为自己的 id。`to === from` 被拒绝；`replyTo` 必须是“自己收到过”的消息。
- `to=all` 不再写一条共享 `all` 行，而是**每个收件人一份副本**：收件人 = 同 scope 未 abandoned 的 worker（scope 里还没有自己的行时退回全部已知 worker），加上 `architect`（发送者不是 architect 时）；store 无法枚举 worker 或没有已知 worker 时才退回 legacy 单行 `all`。每份副本有独立 `id` 和 `seq`，共享 `key`、`requestedTo: 'all'`、scope 与正文；`messageIds` 列出全部副本。
- **未读按逻辑消息算**：带 key 的广播副本按 `(key, scope, from)` 归并，legacy `all` 行与现代 keyed 副本对同一个 agent 只计 1 条；keyless 的每条收件人副本各算一条（但一个 agent 通常只有自己那份）。`digest().latest` 也包含广播。`unreadBrief()` 取最多 4 条预览提醒 worker。

### 6.3 邮箱游标与 24 KiB 分页

`readMailbox({ agent, cursor, afterId, afterSeq, offset, offsetId, limit, scope })`：

1. `cursor` 默认 0；`afterSeq`/`afterId` 是显式 seq 游标（也接受 message id 字符串），`cursor` 还接受旧的毫秒时间戳。
2. `cursor > 10^12` 视为旧毫秒时间戳，按 `at > cursor` 读取；否则按 `seq > cursor` 读取。返回的 `cursor`/`nextCursor` 是序号水位。
3. 只取发给 `agent` 或 `all` 的消息；按 seq 升序向前分页，页大小 1–200（默认 50）。新页返回时按新到旧排列；带 `offset` 续读第二段时保持流顺序（续段在前）。
4. 单页约 **24 KiB** 正文（每条加 128 字符 JSON 开销）；一条超长消息会被切成 `text` + `truncated:true`，并返回 `nextOffset` 与 `offsetId`。下次用 `offset` + 同一个 `offsetId` 续读；缺少 `offsetId`、offset 属于另一条消息、或越过正文末尾都会被明确拒绝。
5. 只有整条消息（或它的最后一段）返回后才写 `readBy`；被切开的页不会提前标记已读。
6. 返回 `{messages, cursor, nextCursor, nextOffset, offsetId, hasMore, unread}`。`unread` 只统计该 agent 的逻辑未读，广播副本不重复计数。
7. `scope` 过滤时默认也包含没有 scope 的遗留消息；`strictScope: true` 只留完全匹配的。

`team_messages` 的 `read` 会把 `agent` 默认成 `architect`；worker 桥绑定自己的 id。`list` 默认按新到旧，最多 200，不标记已读。

### 6.4 检查点（checkpoint）

- 存在 worker 行的 `checkpoint` 字段：`{ summary, next, blocker, at, key? }`。
- `summary` 必填 ≤4000；`next` ≤2000；`blocker` ≤1000；`key` ≤80，只允许 `[A-Za-z0-9_-]`。
- **不是完成信号**：保存检查点不会改 `worker.status`，也不会让 `finish_team` 通过。
- 带 key 的保存是幂等的：同 key 同内容返回旧记录且 `changed:false`；同 key 不同内容报错；不带 key 的保存总是覆盖当前 checkpoint，不与任何 keyed ledger 比较。
- `changed` 的语义：只有**新出现或变化了的 blocker** 才是 `true`。检查点工具用它把 `markCoordination(scope)` +1，从而给空闲 lead 一次 `update` 唤醒；清空 blocker 或重复同一个 blocker 都不推进水位，避免噪声唤醒。
- worker 桥只能给自己写；architect/lead 用 `id` 时只能写自己 dispatch scope 内可见的 worker（`workerCallerScopeOf` + `workerVisibleToCaller`）。外队 worker 与不存在的 id 一样返回 `unknown worker: <id>`，不泄露存在性；无调用者身份的 legacy 宿主调用保留旧的全量行为。写入后工具返回的 `checkpoint` 是规范化后的副本。
- 检查点 blocker 与“worker 失败”是两条路径：前者只推进协调水位，后者由 `resultRevision`/`markWorkerResult` 推进派发水位。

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

- 调 `teamState.resumeTeam(scope)`：`status: running`、`generation +1`、`dispatchRevision +1`、`error/summary/pendingTurn` 清空、`stalledWakes: 0`、`continuedRevision: null`、`leadFailure: null`；**保留** `reviewedRevision`，让加一的派发水位把新结果再审查一次。
- `resumeTeam()` 同时把 scope 内 `cancelled`/`failed`/`interrupted` 的 worker 置回 `queued`（`failed`/`interrupted` 的 `attempt +1`，`cancelled` 不 +1），保留 `files`/`dependsOn`/`resultRevision`，清除 error/abandoned/runId/nudge/failover；路由收集这些 id 后调 `workers.resumeQueued()` 立即重排，活跃 turn 尚未退净时用 `resumeIntents` 延后。
- 若 `architect.start` 可用且该 scope 不在跑，找 `previousArchitectRun(team)`（先 sessionId+goal，后 goal），用 `resumeArchitectRun` **后台**启动；HTTP 立即返回，不等待回合结束。启动失败被 `.catch(() => {})` 吞掉，客户端看不到。

### 7.3 状态 chip 与控制按钮

`client/client.js` 的 `TEAM_SNAPSHOT_STATUS`：

| `team.status` | chip 文案 | class |
|---|---|---|
| `running` | 进行中 | `is-running` |
| `waiting` | 等待 | `is-warn` |
| `paused` | 已暂停 | `is-warn` |
| `completed` | 已完成 | `is-ok` |
| `failed` | 失败 | `is-danger` |
| `interrupted` | 已中断 | `is-warn` |
| 其他（含 `ready`） | 未知 | `is-warn` |

控制按钮（`client/client.js` 的 `teamControlButtons`）：

| `team.status` | 按钮 |
|---|---|
| `running` / `waiting` | 暂停、停止 |
| `paused` | 继续、停止 |
| `failed` / `interrupted` | 继续（仅此一个） |
| `completed` / `ready` / 无快照 | 不显示 |

- 卡片上的稳定选择器：`data-team-status`、`data-round`、`data-dispatch-revision`；按钮带 `data-team-action="pause|stop|resume"`。
- 忙碌时所有按钮禁用，当前按钮显示“暂停…/停止…/继续…”；本次动作的拒绝信息显示在控制行内的 `role="alert"`，同时保留卡片内容。`failed` 快照的持久错误句另占控制行的一行（`ah-team-snapshot-control-reason`，title 保留全文，最多两行截断），不再在摘要下重复。
- 控制成功后 `overview.reload()`，状态 chip 重新从 `/overview` 读取；前端不自行推断状态。`failed`/`interrupted` 的“继续”走同一个 `/team/control` resume。
- 没有快照时整个状态卡不渲染，只剩“当前会话/全局团队视图”和编排操作。

**仍无 chip 的状态**：`ready` 没有 chip 映射；当前没有生产写入者，所以正常界面不会出现。`completed` 仍不显示控制按钮。

### 7.4 工作行状态文案

| 行类型 | 映射 |
|---|---|
| 持久 worker（`workerStatusText`） | `queued` → 队列原因或“等待启动”；`running` → “工作中…”；`parked` → “等待子任务…”；`failed` → “失败”；`interrupted`/`cancelled` → “需要关注”；有 blocker → “需要关注”；其余 → “完成”。 |
| 会话投影（`SESSION_WORKER_STATUS`） | `queued` 等待启动；`running` 工作中…；`waiting` 等待中；`completed` 已完成；`failed` 失败；`cancelled` 已取消。 |
| `class` | running/parked → `is-running`；queued/failed/interrupted/cancelled 或有 blocker → `is-warn`；其余 `is-done`。 |

这些文案是**展示层**，不对应宿主持久化状态；不要用它们反推 §2.3 的状态机。

### 7.5 团队面板的四个页签

团队编排弹层（`TeamAction`）把同一个 `/overview` 轮询数据分成 **工作 / 成员 / 任务 / 消息** 四个页签；页签计数是算出来的，不额外请求：

| 页签 | 内容 | 计数/排序 |
|---|---|---|
| **工作** | 上段“进行中的工作”（`queued`/`running`/`parked`/`waiting`），下段“结算回传”（其余已结算/会话回传）。 | `activeStatusRows + settledStatusRows`。 |
| **成员** | 成员目录：持久 worker 与会话投影按 id 合并（持久行拥有该行，投影只补 summary），再追加仅存在于投影的回传行。每行显示头像、名称、`#id · provider/model`、状态词、摘要（会话投影 > worker summary > checkpoint summary）、最多 3 个文件 + `+N`、队列原因、checkpoint blocker；有 worker 归属的 pending 审批内联显示“待审批 N”与允许/拒绝。 | 按 `memberStatusRank` 排序：`running`(0) → `waiting/parked`(1) → `queued`(2) → `failed/interrupted/cancelled`(3) → 其余(4)；`memberRows.length`。 |
| **任务** | `TeamWorkSummary`（团队工作中/进行中任务/运行中 worker 的计数）+ 任务标题、`#id`、摘要、stage 或 `taskWorkStatus`。 | `tasks.length`。 |
| **消息** | `/overview.coordination.messages` 带回的最近 20 条团队消息：`from → to`、相对时间、正文前 240 字；有未读时列表行加 `is-unread`。这个页签不展开，完整列表的入口在任务看板的消息面板（§7.6）。 | 未读 >0 时显示 `未读/总数`（总数是这一页，最多 20），否则显示这一页数量。 |

- 成员状态词是 `MEMBER_STATUS`：运行中/等待子任务/等待中/排队中/失败/已中断/已取消/已完成/空闲；未知状态显示“状态未知”。
- 队列原因按 `{kind,name}` 翻译：dependency → “等待依赖 X”，slot/capacity → “等待可用的并发名额”，files → “等待 X 释放共享文件”，scope → “等待 X 释放跨团队文件范围”。
- **成员内联审批**：成员页只取 `pending` 审批，按 worker 归并：`approval.meta.workerId`（trim 后非空）优先；没有时用 `approval.meta.taskId` 经任务的 `workerId` 找到 worker。两者都没有的审批不显示在成员行；没有待审批且没有错误的成员不渲染审批区。
- 每行显示“待审批 N”chip 与“允许/拒绝”按钮；点击后按顺序对每个审批 `POST /approvals/decide`，body 是 `{id, decision: "approved"|"denied", by: "user"}`，全部成功后 `overview.reload()`。busy 和 error 都以 worker id 为键：一个成员的慢请求/失败只禁用和标记该行，不影响其他成员；中途失败时已提交的记录仍会由下一次 `/overview` 轮询反映。
- 审批区的稳定选择器：`data-team-member-approvals`（数量）、`data-team-member-approval-count`、`data-team-member-approval-action="allow|deny"`、`data-team-member-approval-error`；处理中该组 `aria-busy="true"`。
- 面板只使用共享的 `/overview` 4 秒轮询，没有单独的定时器，也没有服务端 push；这也是 §8.4 的边界。
- 状态卡的暂停/停止/继续按钮：`running`/`waiting` → 暂停、停止；`paused` → 继续、停止；`failed`/`interrupted` → 只有继续；`completed`/`ready`/无快照 → 不显示（见 §7.3）。

### 7.6 团队消息卡的加载更多

任务看板右侧抽屉的「消息」面板是 `TeamMessagesSection`（`client/client.js`），与团队面板共用 `/overview` 的 4 秒轮询数据，但允许展开：

| 项 | 行为 |
|---|---|
| 初始列表 | 便笺和消息都先取 `/overview.coordination` 的当前页，最多渲染 **20** 条（`slice(0, 20)`）。有 `teamScope` 时，便笺还会在挂载时用 `GET /coordination/notes?scope=…` 读一次 scoped 列表；读完仍先只显示 20 条，直到点“加载更多”。 |
| 按钮 | 当前列表达到 20 条且尚未展开时显示“加载更多便笺/加载更多消息”；该 kind 正在请求时按钮禁用。展开成功后显示“已全部加载”，列表不足 20 条时不显示按钮。 |
| 请求 | 便笺：`GET /coordination/notes?scope=<teamScope>`（无 `teamScope` 时不带 scope，走 legacy global）；消息：`GET /coordination/messages?limit=200&scope=<teamScope>`（无 `teamScope` 时也不带 scope）。scoped 消息请求的 `limit` 在路由里被压到最多 200。 |
| scope 竞态 | 请求发出时记录 `teamScope`；响应回来若面板已切到别的团队则丢弃，不写入。切换团队时清空已展开的便笺/消息和“全部加载”标记。 |
| 失败 | 请求失败只在卡片错误行显示，不覆盖当前列表；`loadedNotes`/`loadedMessages` 只在响应通过数组校验后写入，所以旧列表保留。 |
| 轮询 | 后台 `/overview` 轮询会更新 scoped 便笺的本地副本，但已全部加载后不会被 20 条的轮询页缩回；消息列表在展开后也只由显式加载更新（轮询不重置 `loadedMessages`）。 |

---

## 8. 已知边界

以下都是当前实现的真实边界；不是“后续计划”的委婉说法。标记「未验证」的是静态阅读无法证明的运行时行为。

| # | 边界 | 现状/影响 | 依据 |
|---|---|---|---|
| 8.1 | **启动仲裁仍在旧路径** | `/architect/start`、`/architect/resume`、泵都会直接调 `architect.start()`；没有独立的 admission 队列或持久 token。`/architect/start` 不检查同 scope 是否已在跑，`runningScopes` 只是引用计数；`startingArchitectDrafts` 只去重草稿，不覆盖普通 start。并发两个 start 可以为同一 scope 起两个 CLI 回合，快照最后写入者胜。跨进程/跨实例重叠未验证。 | `routes.js` `/architect/start`；`architect.start()` 的 `runningScopes`；`resumeArchitectRun()` |
| 8.2 | **真实 worker 派发需要凭据** | 派发会解析真实 catalog、探测可执行文件，并用 provider/account 环境启动；持久 worker 启动还要求原生 resume 能力。CLI 未安装、未登录、密钥缺失或模型不可用都会以普通错误返回；没有“假 worker”兜底。具体哪些 harness 在当前机器可用取决于安装与凭据。 | `tools.js` 的 `agent_hub_run`/`worker_*`；`workers.js` 的 `prepareWorkerRecord()` |
| 8.3 | **跨进程锁是建议性的** | 文件租约在每进程、每 store 的 `WeakMap` 中，TTL 30 分钟；不写 OS 锁，不跨 DSH 进程，不跨用户。崩溃只靠 TTL 清理；并发写入同一 checkout 的另一进程不会被阻止。 | `scope-registry.js`；`workers.holdScope()` |
| 8.4 | **线程内进度与 push 事件未实现** | worker 的实时进度不会流进 lead 的原生回合，也没有 SSE/事件推送：团队面板和 worker 行依赖共享的 `/overview` **4 秒轮询**；worker 进展要靠 `worker_read`/`worker_list` 主动拉，或等审查/失败唤醒。`liveOutput` 只是 worker 行上最后 12k 字符的持久缓冲，不是推送通道。 | `client.js` `POLL_MS = 4000`、`useOverview()`；`workers.js` 的 `liveOutput` 写入 |
| 8.5 | **审批记录仍是任务/工作树级** | 审批队列本身没有“每 worker 一条”的记录：任务级 `task.full` 和 `worktree.force-remove` 仍按原方式创建。成员视图只把带 `meta.workerId` 或 `meta.taskId→task.workerId` 的 pending 审批按 worker 归并并提供内联批准/拒绝；没有 worker 归属的审批（如强制移除工作树）不显示在成员行。需要宿主审批的 Claude worker 仍走 `approveWorker` 注入的 lead 会话审批通道。 | `approvals.js`；`client.js` 的 `pendingApprovalsByWorker()`；`workers.js` 的 `approveWorker` |
| 8.6 | **泵只 drain 持久队列，不执行 `nextAction` 的 launch/failBlocked** | 泵每 tick 先 `pumpQueued()`，再处理 `lead`/`hold`/`paused`；`nextAction` 的 `launch`/`failBlocked` 仍由工具、`worker_dispatch` 依赖链或 `subagentScheduler` 处理。调度器不是唯一执行者。 | `team-pump.js` 的 `processScope()`/`tick()`；`orchestrator/scheduler.js` |
| 8.7 | **`ready` 仍无生产写入者** | `TEAM_STATUS.ready` 只出现在模型/测试/前端 chip 兜底；没有生产代码把快照写成 `ready`。`coordinationRevision` 已有写入者（§2.2），所以协调唤醒分支可达，但 `ready` 分支仍只被跳过。 | `orchestrator/model.js`；`orchestrator/scheduler.js` `ready` 分支 |
| 8.8 | **会话 lead 的 waiting 投影不会自动唤回宿主** | 宿主 `turn/end` 在团队 `running` 且仍有未结算成员时把快照写成 `waiting`，`turn/start` 或新派发再写回 `running`；状态卡因此不再长期停在 `running`。投影只改 `status`/`updatedAt`，不推进 generation、round、水位或 summary，也不会把消息推回宿主会话；对 `waiting` 的 lead 回合仍只走 `resumeArchitectRun`/`architect.start` 路径。 | `src/index.js` 的 `projectTeamTurn`；`team-state.js` 的 `markTurnStart`/`markTurnEnd`；`team-pump.js` `processScope()` |
| 8.9 | **`/team/control` resume 是 fire-and-forget** | resume 先把快照写成 `running` 并立即返回；后台 `resumeArchitectRun` 的失败被吞掉。若启动失败，快照可能停在 `running`，而泵只处理 `waiting`，不会自动重试。 | `routes.js` `/team/control` resume 分支 |
| 8.10 | **幂等键并非全部跨重启** | `run_parallel`/`worker_dispatch`/`followup` 写 `dispatches`，消息、便笺、子 roster 落盘；checkpoint 的进程内 ledger 与 `inFlight`/`nudgingTurns` 仍在重启后消失。重启后同一 checkpoint key 可能重新写入（store 保留 `checkpoint.key` 时是唯一兜底）。 | `workers.js` 的 `followupKeys`/followup ledger；`coordination.js` 的 `checkpointLedgers` |
| 8.11 | **`run`/`subagents` 不推进 team 派发水位** | `markDispatched` 只在 `worker_start`/`worker_followup`、`worker_dispatch`（仅新建行）和 `run_parallel`（实际到达 runner 的项）中调用；`agent_hub_run` 和 `agent_hub_subagents.dispatch` 不推进 `dispatchRevision`。依赖水位的“ready/continue/paused”判断可能低估已派发工作。 | `tools.js` 的 `runWorkerTool()`、`worker_dispatch`、`run_parallel`；`subagents.js` |
| 8.12 | **`finish_team` 的成员集来自 store 的 60 行窗口** | `selectTeamWorkers(state.workers, scope)` 只看 store 保留的 worker 行（最多 60）；更早被淘汰的行不会参与 finish。团队快照里的 `workers` 只在 finish 成功后才有映射。 | `store.js` worker 上限；`tools.js` 的 `finish_team`；`team-state.js` `teamMemberOf` 一侧 |
| 8.13 | **`stalledWakes` 不随 worker 进展自动清零** | 泵每次唤醒 +1；`resumeTeam()` 会归零，普通用户回合也会归零，但**没有**“worker 完成 → 快照 stalledWakes=0”的生产写入。连续 8 次唤醒后，只要还有 live worker，`nextAction` 返回 `hold`，可能延迟审查。是否符合预期未验证。 | `orchestrator/scheduler.js` `wakeLead()`/`consumePendingTurn()`；`team-state.js` `resumeTeam()` |
| 8.14 | **`worker_dispatch` 半批拒绝会留下 cancelled 行** | 后续 assignment 校验失败时，本次已创建的行会被 cancel 并写 `cancelled + abandoned`（错误固定为 `The dispatch batch was refused; this worker never started.`）；行不会从 store 删除，会占 60 行窗口，但不会被泵再次启动。 | `tools.js` 的 `agent_hub_worker_dispatch` 回滚段 |
| 8.15 | **`waiting`/`completed`/`stopped` 不是宿主 worker 状态** | 宿主只持久化 `queued/running/parked/idle/failed/cancelled/interrupted`。`waiting/completed/stopped` 是 orchestration 模型和前端投影词汇；跨层比较时必须先 `mapWorkerForFinish()`。 | `store.js` 的 worker 状态白名单；`team-state.js` `mapWorkerForFinish()` |
| 8.16 | **无归属 worker 的列表隔离是松的** | 一个没有 team/lead/architect 归属的 worker 会把 scope 退成 `worker:<id>`；`selectTeamWorkers()` 对没有可解析 owner 的 scope 只按“行也没有归属”匹配，所以该 worker 的 `worker_list` 仍可能看到其他无归属 legacy 行。绑定到 team/lead/architect 的 worker 不受影响。`team_directory` 对同一种行单独处理成“只看到自己”，两者不一致。 | `tools.js` `workerCallerScopeOf()`；`team-state.js` `selectTeamWorkers()`；`team_directory` 的 `workerOnly` 分支 |

---

## 附录 A：文件索引

| 文件 | 职责 | 本文重点 |
|---|---|---|
| `src/architect.js` | 外部 CLI 架构师的一次/多轮回合、`startObjective` 新目标、MCP 桥、harness 门槛、看门狗、重试、待审查批次、scope abort。 | §1.2、§2.2、§3.7、§4.8、§4.9、§4.10 |
| `src/workers.js` | 持久 worker 生命周期、持久队列（`createQueued`/`pumpQueued`）、租约、空回复、看门狗、孤儿对账、失败恢复。 | §2.3、§4.5、§4.9、§4.10、§5.2 |
| `src/tools.js` | 工具注册、`run_parallel` 计划/波次、`worker_dispatch`、`team_directory`、dispatch scope、团队工具。 | §1.3、§3、§4.4、§4.8 |
| `src/team-state.js` | 团队快照存储、`startObjective` 新目标、成员选择、`markTurnStart`/`markTurnEnd` 状态投影、finish、pause/stop/resume、resume 重排队、水位推进、重启恢复。 | §2.1、§2.2、§4.8、§4.9 |
| `src/team-pump.js` | 5 秒泵、孤儿对账、持久队列 drain、冷却、reservation、nextAction 执行、失败回滚。 | §5 |
| `src/orchestrator/model.js` | 纯状态/结算/队列原因/finish 断言。 | §2.4、§4.5、§4.8 |
| `src/orchestrator/scheduler.js` | `nextAction` 决策顺序、`resultRevision`/`coordinationRevision` 水位、wakeLead、纯 resume helpers。 | §5.3、§5.4 |
| `src/coordination.js` | 便笺 rev/author/cursor、邮箱 24 KiB 分页、seq/未读、检查点。 | §6 |
| `src/subagents.js` | 一层子 worker roster、依赖、状态、队列原因。 | §2.5、§4.6 |
| `src/subagent-scheduler.js` | 子 worker 的自动调度与父会话接回；取消父 worker 时结算子行。 | §4.7、§5.5 |
| `src/worker-reviews.js` | 待审查批次与 worker 行 `dispatch` 快照（`beginWorkerReview`）。 | §4.2、§4.9 |
| `src/scope-registry.js` | 跨队建议性文件租约。 | §4.5、§8.3 |
| `src/routes.js` | `/overview`、`/team/control`、`/coordination/*` 等浏览器契约。 | §7 |
| `client/client.js` | 团队状态卡、chip、控制按钮、worker 行、四页签成员面板、成员内联审批与消息加载更多。 | §7.3、§7.4、§7.5、§7.6 |
| `src/mcp.js` / `src/turn-mcp.js` | 工具面裁剪、worker 白名单（含 `team_directory`）、只读过滤。 | §1.4、§3.5 |

## 附录 B：核对清单

- [ ] 团队 scope 是否仍是 `team:<id>/lead:<session>` 或 `team:<id>/architect:architect:<hash>`？
- [ ] `finish_team` 前是否每个 worker 都是 `completed` 或显式 `abandoned`？
- [ ] 团队已是 `completed` 时，`finish_team` 是否返回 `team <scope> is already completed` 而不是重写快照；新目标是否走 `startObjective`（新 generation/轮次/派发水位）？
- [ ] `run_parallel`/`worker_start`/`worker_dispatch` 是否在 `completed` 上拒绝、在 `interrupted` 上允许继续？
- [ ] 是否还在 `running/queued/parked` 的行会被 `finish_team` 点名？
- [ ] 跨队文件租约是否在启动前检查、在 `finally` 释放？
- [ ] 重启后团队是否为 `interrupted`，没有自动继续？
- [ ] `pendingTurn` 是否在 60 秒 TTL 内，且泵冷却为 30 秒？
- [ ] `worker_read`/`worker_list` 是否用 `nextOffset`/`hasMore` 分页，没有一次拉全 transcript？
- [ ] `checkpoint_worker` 是否只允许 worker 写自己、architect/lead 写本 scope 成员，外队/未知 id 统一返回 `unknown worker`？
- [ ] `worker_dispatch` 的重复 key 是否返回原 `workerIds`，且没有重复推进 `dispatchRevision`？
- [ ] `team_directory` 是否只返回调用者 scope 内的成员，并隐藏 abandoned/被替换行？
- [ ] 架构师是否是 `MCP_CAPABLE_ARCHITECTS` 之一；ZCode 是否在启动前被明确拒绝？
- [ ] 孤儿 `running` 行是否在 60 秒后由泵对账为 `failed`（`The run ended without reporting back.`）？
- [ ] `coordinationRevision` 是否只在团队消息/新 blocker 时推进，`reviewedCoordinationRevision` 是否在 update 回合后追平？
- [ ] 团队面板四页签是否都读同一份 `/overview` 轮询，成员排序是否为 running → waiting/parked → queued → failed → 其余？
- [ ] `failed`/`interrupted` 是否只显示“继续”，`failed` 的原因是否在控制行内且不重复在摘要下？
- [ ] 会话 lead 的 `turn/end` 是否只在 `running` 且有未结算成员时投影为 `waiting`，`turn/start`/新派发是否恢复 `running` 且不推进水位？
- [ ] 成员行内联审批是否先看 `meta.workerId`、再经 `meta.taskId→task.workerId` 归并 pending 审批，并按 worker 隔离 busy/error？
- [ ] 团队消息卡是否默认只显示 20 条、按当前 scope 请求加载更多，且失败时保留旧列表？
- [ ] 前端 chip/control 是否按 `/overview` 的 `team.status` 渲染，而不是本地推断？
