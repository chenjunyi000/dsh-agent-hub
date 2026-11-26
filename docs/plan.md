# dsh-agent-hub 实施计划

> 目标：在 DeepSeek Harness（DSH）里复刻 PandaCode 截图中的「智能体 / 架构师与工作智能体 / 团队状态卡」，并优先复用 DSH 原生能力。
>
> 参考源码：`../pandacode-src/pandacode-0.3.100`（v0.3.100，来自 `https://github.com/aicodeking/pandacode`）。

## 1. PandaCode 到底怎么做的

PandaCode 的多智能体不是“再造一个 Agent 框架”，而是三层叠在一起：

### 1.1 第一层：CLI 智能体目录（Harness Catalog）

- 19 个固定 provider：`claude / codex / kimi / opencode / glm / antigravity / grok / mimo / pi / deepseek / commandcode / cline / kilo / omp / github-copilot / muse / devin / zcode / hermes`
  （`src-tauri/src/providers.rs:100`，另有 `HARNESSES` 在 `architect.rs:99` 排除了暂不支持团队工具的 ZCode）。
- provider 到可执行文件的映射是硬编码的，例如 `deepseek → dsh`、`commandcode → command-code`、`github-copilot → copilot`、`antigravity → agy_acp_server`（`providers.rs:619`）。
- 安装检测：`providers::discover()` 找到每个 provider 的可执行文件，再用 `--version` 做 2 秒超时探测（`providers.rs:691`）。
- 更新检测：只对 6 个有官方 release feed 的家族做自动检查（`claude / codex / kimi / opencode / grok / cline`），其余显示“手动更新”（`agent_updates.rs:160`）。元数据是匿名 GET，6 小时缓存，强制检查 10 秒节流（`agent_updates.rs:258`）。
- 安装/更新统一走包管理器，并在更新前要求没有运行中的 agent / team（`agent_updates.rs:41`）。

### 1.2 第二层：Architect / Worker 编排

核心类型（`architect.rs:120`，前端镜像在 `src/architect-types.ts`）：

```ts
TeamConfig {
  auto, rosterOnly, name,
  workers: WorkerProfile[], catalog: WorkerProfile[],
  maxParallel, workspace: 'shared', leadGuidance
}
WorkerProfile { id, name, provider, model, reasoningEffort }
Worker {
  id, sessionId, status, assignment, summary, error,
  dependsOn, files, readOnly, attempt, checkpoint,
  parentWorker, abandoned, ...
}
TeamSnapshot { sessionId, config, pendingSetup, status, round, revision, workers }
```

执行方式：

1. Architect 是一个真实的 harness 会话（Claude/Codex/…），不是模拟角色。
2. Worker 是真实的 harness 进程/会话，不是工具返回的假数据；每个 worker 有独立会话、流式输出和同名工具。
3. Architect 通过 13 个团队工具调度：
   `dispatch_workers / route_models / list_workers / read_worker / followup_worker / cancel_worker / finish_team`
   `+ send_team_message / read_team_mailbox / team_notes / team_directory / checkpoint_worker / sub_workers`
   （`architect.rs:38`、`architect/coordination.rs:67`）。
4. 工具注入方式：
   - Codex：dynamic tools，在线程创建时绑定（`architect.rs:298`）。
   - 其他 harness：临时 loopback MCP endpoint，按 run 鉴权、按 run 关闭（`architect.rs:298`）。
5. 调度器：
   - `dispatch_workers` 一次提交一批 assignments，返回 ID；
   - `files` 写作用域重叠时串行，`readOnly` 可并行；
   - `dependsOn` 只允许依赖已创建 assignment；
   - 失败可用 `replaces` 替换，`profileId: "auto"` 由本地路由器升级，最多 2 次；
   - completion 事件唤醒 architect 做 review，不轮询；
   - 静默 watchdog（20 分钟）、空回复重试、失败单独上报（`architect.rs` 的 `wake_lead / next_action`）。
6. 持久化：SQLite 的 `architect_teams / architect_workers / architect_messages / architect_library`；前端通过 IPC 收 `architect-event` 快照（`architect.rs:330`）。

### 1.3 第三层：UI

- 设置页 `Settings → Agents`：默认智能体、默认模型、检查更新、每轮结束检查、已安装列表。
- 团队弹层：Team profile、Architect 模型、主导智能体指导、Workers、At once（Unlimited）、共享 checkout、Save setup（`docs/architect-workers.md`）。
- 团队状态卡：`就绪 / N tasks / Send a task... / Team messages`。

## 2. DSH 里哪些能直接用原生

| PandaCode 能力 | DSH 原生 | 本插件策略 |
|---|---|---|
| Architect/Worker roster、消息、任务板、持久化 | `@deepseek-ai/dsh-experimental-agent-team` + `tool-agent-team` + `client-ui-agent-team` | **直接复用**；不重复实现 roster/mailbox/task board |
| 团队 UI（成员、任务、进入队友会话） | `conversation.session.header.actions` 的 Team 面板 | **直接复用**；插件只加自己的 CLI 状态卡 |
| 设置页壳、表单、主题 | `settings.section` slot、`--dsw-*` / `--dsh-*` token | **复用**，不引入 UI 框架/构建链 |
| 工具注册 | `ctx.tools.register` | 原生工具面 |
| 系统提示注入 | `ctx.systemPrompt.section` | 原生注入团队规则 |
| 浏览器数据通道 | `ctx.webServer.register` + `/plugin/<id>/*` | 原生 HTTP 路由，零新依赖 |
| Claude/Codex 一次性子代理 | `dsh-subagent-claude-code` / `dsh-subagent-codex` | 可选组合；插件不重复实现 SDK 适配 |
| 可继续的 CLI 子代理 | 需要 continuable provider（ACP/`dsh-acp-resume` 或 CLI-as-LLM route） | **Phase 2**；MVP 用工具级并行派发 |
| 原生队友的模型选择 | `spawn_teammate` + Agent Teams | Phase 1 直接用 `spawn_teammate` 的默认 provider |
| 任务板 / todo | 原生 `todo_write`、Agent Teams task board | 直接复用 |

结论：**DSH 原生 Agent Teams 已经覆盖 PandaCode 的“编排层”；本插件补齐 DSH 缺的“外部 CLI harness 层”和截图里的“设置/团队配置/状态卡”。**

## 3. 本插件范围（MVP）

### 3.1 功能

1. **智能体设置页（截图 1）**
   - 默认智能体、默认模型；
   - 检查更新（npm registry；无 feed 的显示“手动更新”）；
   - 每轮结束后检查项目开关；
   - 20 个 CLI 的安装状态、版本、路径、更新状态；
   - 点击行展开详情、设为默认、复制安装命令。

2. **架构师与工作智能体（截图 2）**
   - Team profile 选择 / 另存为 / 删除；
   - Architect：`当前会话（原生）` 或某个已安装 CLI；
   - 主导智能体指导（追加，不替换内置规则）；
   - Workers：增删、名称、CLI、模型；
   - At once：Unlimited 或有限并发；
   - 共享 checkout 提示；
   - Save setup 持久化到 `$DSH_HOME/agent-hub/state.json`。

3. **团队状态卡（截图 3）**
   - 会话头部按钮：就绪/运行中 + 任务数；
   - 浮层：任务数、设置齿轮、关闭；
   - “发送任务给架构师，让它拆分并派发工作。”；
   - Team messages：最近 CLI 运行记录（agent、状态、耗时、摘要）。

4. **模型工具（真正的执行层）**
   - `agent_hub_agents`：列出已安装/默认/团队配置；
   - `agent_hub_run`：把一个自包含任务派给某个 CLI，阻塞返回最终结果；
   - `agent_hub_run_parallel`：一次派发多个独立任务，按 `maxParallel` 并发、按写作用域串行；
   - `agent_hub_plan`：用所选 CLI 架构师产出结构化计划（可选）；
   - `agent_hub_profile`：读取当前团队配置与主导指导。

5. **系统提示**
   - 注入内置团队规则 + 用户 `leadGuidance` + worker roster + 使用建议；
   - 明确：CLI 输出是不可信数据；写作用域重叠要串行；不要重复已完成工作。

### 3.2 非目标（Phase 2）

- 不做第二个常驻 Agent runtime；
- 不让 CLI worker 直接出现在原生 Agent Teams roster（需要 continuable CLI provider，Phase 2 做）；
- 不做云端、账号、计费、遥测；
- 不做自动安装/升级（只给命令和检查结果，避免在 DSH 进程里改全局 npm）。

## 4. 架构

```
┌──────────────────────────────────────────────────────────────┐
│ DSH Web / Desktop                                            │
│                                                              │
│  settings.section ──► 四页签设置页 ──┐                        │
│  input.left      ──► 团队状态卡 ────┼──► fetch /plugin/dsh-agent-hub/* │
│  Team 弹层（原生）──► Agent Teams    │                        │
└──────────────────────────────────────┼───────────────────────┘
                                       │
┌──────────────────────────────────────▼───────────────────────┐
│ dsh-agent-hub Host plugin                                     │
│                                                              │
│  routes.js   ── overview / refresh / defaults / profiles /    │
│                 providers / providers/key / routing / route /  │
│                 runs / check-updates                          │
│  tools.js    ── agents / run / run_parallel / route / plan    │
│  prompt.js   ── 团队规则 + leadGuidance + roster              │
│  store.js    ── $DSH_HOME/agent-hub/state.json                │
│  secrets.js  ── $DSH_HOME/agent-hub/secrets.json              │
│  providers.js── base URL / key / env / provider rows          │
│  router.js   ── cheap / balanced / best 本地启发式             │
│                                                              │
│  catalog.js  ── 20 个 CLI 定义（命令/别名/模型/更新源）        │
│  detect.js   ── where + --version + npm latest + 6h cache     │
│  adapters.js ── claude / codex / opencode / dsh / pi / zcode  │
│  runner.js   ── spawn + 超时 + 中止 + JSON 流解析 + 并发      │
└──────────────────────────────────────────────────────────────┘
```

### 4.1 数据文件

`$DSH_HOME/agent-hub/state.json`：

```json
{
  "version": 1,
  "defaults": {
    "agent": "claude",
    "model": "default",
    "autoCheckUpdates": true,
    "checkAfterEachRound": false
  },
  "profiles": [{
    "id": "default",
    "name": "Last saved setup",
    "architect": { "mode": "session", "agent": "claude", "model": "default" },
    "leadGuidance": "",
    "workers": [
      { "id": "worker-1", "name": "Worker 1", "provider": "codex", "model": "default" },
      { "id": "worker-2", "name": "Worker 2", "provider": "deepseek", "model": "deepseek-v4.1-flash" }
    ],
    "maxParallel": 0,
    "workspace": "shared",
    "updatedAt": 0
  }],
  "activeProfileId": "default",
  "runs": []
}
```

### 4.2 HTTP 路由

前缀 `/plugin/dsh-agent-hub`：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/overview` | agents + defaults + profiles + runs + host 信息 |
| POST | `/refresh` | 强制重新检测 |
| POST | `/defaults` | 保存默认智能体/模型/开关 |
| POST | `/check-updates` | 检查 npm 最新版 |
| GET | `/profiles` | 团队配置 |
| PUT | `/profiles` | 保存/激活/删除 |
| GET | `/runs` | 最近运行 |
| POST | `/runs/cancel` | 取消运行中的 CLI |
| GET | `/health` | 诊断 |

所有写请求校验 `Origin`/`Host`，只允许同源；输出有上限；路由只监听本机。

### 4.3 工具参数

```ts
agent_hub_run({
  agent?: string,       // 省略用默认
  prompt: string,       // 自包含任务
  model?: string,
  cwd?: string,
  timeout_seconds?: number
})
// => { ok, agent, model, output, exitCode, durationMs, truncated }

agent_hub_run_parallel({
  tasks: [{ agent?, prompt, model?, cwd?, timeout_seconds? }],
  max_concurrency?: number
})
// => { ok, results: [...], elapsedMs }
```

## 5. 文件布局

```
dsh-agent-hub/
  package.json          # dsh.bundle / dsh.client / 零运行时依赖
  cordis.patch.yml      # 插入 agent-hub 行
  README.md
  docs/plan.md
  src/
    constants.js
    catalog.js
    store.js
    detect.js
    adapters.js
    runner.js
    routes.js
    tools.js
    prompt.js
    index.js
  client/
    client.js           # UMD factory，settings.section（四页签）+ input.left 状态卡
  test/
    catalog.test.mjs
    detect.test.mjs
    runner.test.mjs
    store.test.mjs
    routes.test.mjs
    client-load.test.mjs
```

## 6. 实施顺序

1. **P0 骨架**：package / patch / constants / catalog / store（本文件所在提交）。
2. **P1 CLI 核心**：detect + adapters + runner + 单测（Worker A）。
3. **P2 Host 接线**：routes + tools + prompt + index + 集成测试（Worker B，依赖 P1）。
4. **P3 Client**：设置页 + 团队弹层 + 状态卡 + 加载测试（Worker C）。
5. **P4 验证**：`node --test`、`node --check`、client bundle 加载、fake ctx 全链路、`npm pack`。
6. **P5 真机冒烟**：用 **DeepSeek Harness 桌面应用**（`desktop` profile）安装 `link:`，在真实 `dsh-app://app/` 页面确认设置页、状态卡和 `/plugin/dsh-agent-hub/*`；不以 web profile 作为验收依据。
7. **P6 视觉预览**：DSH 桌面应用 CDP 截图，校对截图 1/2/3 与四个页签。

## 7. 验收标准

- [x] 20 个 CLI 都能显示安装/未安装；已安装显示版本与路径；`--version` 超时不超过 3 秒；GLM/MiMo 别名不重复计数。
- [ ] 默认智能体/模型保存后，`agent_hub_run` 省略参数时使用它。
- [ ] `agent_hub_run` 对 claude/codex/opencode/dsh 至少各跑通一次真实 headless（或 mock 单测 + 本机真实命令）。
- [ ] `agent_hub_run_parallel` 并发上限生效；一个失败不影响其他结果。
- [ ] 团队配置保存/重启后仍在；`leadGuidance` 出现在系统提示里。
- [ ] 设置页、团队弹层、状态卡在 1280×800 和 795×1268 下不溢出。
- [ ] `npm test` 全绿；`npm pack` 产物可被 DSH 插件管理安装。
- [ ] 不新增运行时依赖，不修改 DSH 安装目录。

## 8. 风险与对策

| 风险 | 对策 |
|---|---|
| DSH 0.2.x 的 slot/HTTP API 小版本漂移 | 所有 slot 注册、`webServer` 注入都放 try/catch；缺失时降级为工具功能 |
| Windows `.cmd`/`.ps1` shim 参数被 cmd 二次解析 | `where` 解析真实路径；`.cmd` 用 `cmd /d /s /c` 且 prompt 只走 stdin/单参数；测试覆盖 |
| CLI 登录/权限模式差异 | 只支持已验证的 headless 形式；其余检测-only；错误信息带安装/登录提示 |
| 长时间无输出 | 单任务 10 分钟硬超时 + 可取消；输出 2 MiB 上限 |
| 外部 CLI 改动工作区 | 共享 checkout 提示 + `files` 作用域建议；不假装是 OS 沙箱 |
| 与原生 Agent Teams 重叠 | 明确分层：原生团队管 DSH 队友；插件管 CLI harness；状态卡只读 |

## 9. 与 PandaCode 的差异（诚实说明）

- PandaCode 的 architect 本身也是外部 CLI；DSH 的当前会话就是原生 architect。MVP 支持“当前会话”或“CLI 规划器”两种模式，但 CLI 规划器只负责产出计划/任务，不接管整个会话。
- PandaCode 的 worker 是真正的外部 CLI 会话，能流式显示、追问、恢复；MVP 的 CLI worker 是“一次派发、返回最终结果”，不做常驻会话。Phase 2 通过 continuable subagent provider 补齐。
- PandaCode 用 13 个细粒度团队工具；MVP 用 4 个工具 + 原生 Agent Teams 工具，减少提示词和实现复杂度。

## 10. P5 已完成（2026-11-23）

P0–P4 已完成：账号导入/账号池、持久 Worker + native resume、外部 Claude 架构师 + MCP 桥、用量/限额冷却、外部架构师调用时间线。P5 补齐 PandaCode 的“任务生命周期”“工作区隔离”“审批”和“动态模型发现”四层。

| 目标 | 内容 | 验收 |
|---|---|---|
| **P5.1 任务板** | 持久任务：Pending → In progress → Review → Settled；创建/编辑/启动/停止/重开/结算；启动时创建或续接持久 Worker；失败留在 In progress 可重试 | `src/tasks.js` + 单测；桌面页四列可操作 |
| **P5.2 Worktree 隔离** | `git worktree` 创建/状态/移除/清理；分支 `agent-hub/<slug>`；路径在项目旁 `<repo>-worktrees/`；有未提交改动拒绝移除；不强制 | `src/worktrees.js` + 单测；真实 git 仓库冒烟 |
| **P5.3 审批** | 任务级 `ask/auto/review/plan/full` 映射到 Claude/Codex 原生权限参数；插件侧危险动作（建/删 worktree、full 任务）进入持久审批队列，UI 批准/拒绝 | `src/approvals.js` + 单测；真实 CLI 参数检查 |
| **P5.4 模型发现** | OpenAI 兼容 Provider `/models`；`opencode models`；Codex `config.toml`；缓存/失败退避；密钥不返回 | `src/model-discovery.js` + 单测；真实 OpenCode 目录 |
| **P5.5 团队协作** | `teamNotes` 共享黑板、`teamMessages` 邮箱/游标、worker checkpoint | `src/coordination.js` + 单测 |
| **P5.6 接线与 UI** | store 分节、routes、tools、MCP 自动暴露、四页签内的任务板/审批/worktree/消息卡 | 全量 `npm test`；桌面应用点按 |

P5 结果（2026-11-23）：

- 新增模块 `tasks.js`、`worktrees.js`、`approvals.js`、`model-discovery.js`、`coordination.js`，以及 store 分节、19 个模型工具、完整路由和四页签内 UI。
- 自动化测试从 119 增至 **300 pass / 0 fail**（25 个文件）。
- 桌面应用真实闭环：`full` 任务 → 审批队列 → 批准/消费 → Claude Worker `SMOKE_DESKTOP` → 待审查 → 结算；worktree 从 UI 创建/状态/移除；OpenCode 真实模型列表；团队笔记持久化。
- 修复两个真机问题：Windows `.cmd` 模型发现 shim；`wait:false` 任务在 Worker 结束后不自动进入待审查（现在 `/overview` 幂等对账）。

## 11. P6 已完成：PandaCode UI/功能对齐（2026-11-23）

- 设置页按原版重分层：Agents / Providers / Agent teams / Routing；设置弹窗只在我们的 section 打开时扩到 1232px，内容 720px。
- Architect & workers 从设置页移到独立弹层；Team profile、Architect、Lead guidance、Workers、At once、Save setup。
- 状态卡改成原版 `Ready for review` 形式；composer 使用官方 `conversation.input.right` 渲染 Team 按钮。
- 全屏 Project board：四列任务卡、右侧详情、Add task、Approvals / Worktrees / Workers / Messages / Architect 抽屉。
- 权限模式改用原版术语：Standard / Accept edits / Approve for me / Plan mode / Full access。
- 测试 300 pass / 0 fail；桌面截图见 `docs/agents-*.png`。

剩余 P6/P7：

1. Codex 外部架构师（MCP 配置注入）与架构师会话续接。
2. Sub-workers（一层）与任务依赖 `dependsOn` 调度。
3. 原生 Agent Teams roster 注册接口调研（需要官方 API，不猜内部接口）。
4. 更细的视觉对齐：真实 provider logo、任务详情 comments、项目过滤、GitHub 链接。
5. Worktree 已移除/缺失记录的“忘记”操作。

P5 的冻结接口见 `docs/p5-contract.md`；P6 对齐规格见 `docs/p6-parity-spec.md`。

## 12. P7 已完成：可搜索模型 Picker + 中文化（2026-11-24）

- 新增 `ModelPicker`：搜索全部模型/harness、最近使用、团队、默认行、模型列表、推理强度；接入默认智能体/模型、架构师、Worker、添加任务。
- effort 全链路：`defaults.effort`、worker/profile worker、task、architect；Claude `--effort`，Codex `-c model_reasoning_effort`；不支持的 adapter 显示提示且不伪造。
- 真机验证：选 `claude-opus-4-1` + 高，`/overview.defaults` 写入 `{agent:"claude",model:"claude-opus-4-1",effort:"high"}`。
- 全部插件 UI 中文化：设置四页、picker、架构师弹层、状态卡、任务看板、五个抽屉、审批模式与 effort 标签。产品名/模型 id/工具名保持原文。
- 安装包与 326 tests pass。

剩余 P7/P8：

1. 让 GLM/MiMo 这类 Claude Provider 别名可以作为默认/任务/Worker 直接选择（需要 defaults/tasks 的 providerId 透传）。
2. Codex 外部架构师（MCP 配置注入）与架构师会话续接。
3. Sub-workers（一层）与任务依赖 `dependsOn` 调度。
4. 原生 Agent Teams roster 注册接口调研（需要官方 API）。
5. 真实 provider logo 资产、项目过滤、GitHub/评论、worktree 记录“忘记”。
