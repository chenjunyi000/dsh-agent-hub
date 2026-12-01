# 会话引擎与全部 CLI：设计、事实与移植规则

这份文档是三样东西：**做了什么**（设计）、**核实过的事实**（接口与输出格式，都注明出处）、**还没做的怎么接**（移植规则）。
新接手的人或子智能体先读这一份。`HANDOFF.md` 讲的是前几轮的事。

## 1. 会话引擎是什么

在 DSH 的模型选择器里选「Claude Code · Claude Opus」，这个对话就由 Claude Code 这个 CLI 来回答。

机制是 DSH 自己的 provider 接缝，和 `@jingyi0605/codingns4dsh` 用的是同一套（读它的 `data/build/dist/host/cli-adapters/feature.js` 第 642 行起、`dsh-virtual-providers.js`、`native-session-bridge.js`）：

1. 每个能读输出的 CLI 注册成一条 provider 路由（`agent-hub:claude` 等），走 `ctx.llm.registerAdapter(providers, adapter)`。它的模型于是出现在 DSH 的模型目录里，可以像别的模型一样被选中。
2. `llm/stream` 是宿主包住每次模型调用的 waterfall。请求落在我们的路由上时，监听器**不调 `next()`**，自己跑 CLI 并 yield 回复。DSH 的 agent loop 仍然管着回合、步骤、取消和持久化。
3. CLI 已经自己执行过工具了，所以工具**不**以 `tool-call` 块 yield 出去（那样 DSH 会再执行一遍）。每个工具写进打开的步骤里：一条 `tool/call` 加一条 `tool/result`，DSH 用自己的工具卡片渲染。

落在别的 provider 上的请求原样交给 `next()`，没选过 CLI 的会话永远不会跑到 CLI。

### 1.1 曾经写错的两个结论（已更正）

- “DSH 里会话引擎只有 DSH 自己的 agent，插件换不了外部 CLI”——**错**。当时只查了 287 个官方包里有没有 ACP 引擎，漏了 `@deepseek-ai/dsh-llm` 自己声明的扩展点。
- “PandaCode 里架构师就是当前对话的模型（DSH 会话模型）”——**错**。PandaCode 的 `launch_team_task` → `launch_operation_admitted` 起的是一个 `RunningAgent`（带 `input` 通道、`approvals`、`pending_requests` 的 CLI 进程）。在那边“对话智能体选 Claude Code”就是“这个对话由 Claude Code 进程来跑”。

## 2. DSH 宿主的接口事实（0.2.0-rc.2，都读过源码）

包在 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\`。

| 事实 | 出处 |
|---|---|
| `ctx.llm: LlmRuntime`；`registerAdapter(providers, adapter) → disposer`，disposer 带 `.replace(providers)` | `dsh-llm/lib/types/index.d.ts` |
| `'llm/stream'(options, next): AsyncIterable<StreamChunk>`，waterfall；“call `next()` to reach the resolved adapter's stream, or yield your own chunks to short-circuit” | 同上，`interface Events` |
| provider 名非空；`providerInfo(p)` 必须返回 `{ id: p, name }`；同一名字注册两次抛 `DUPLICATE_ADAPTER` | `dsh-llm/lib/index.js` `prepareRoutes` |
| `listModels(p)` 每项 `{ provider, id, name }`，id 不能重复、不能为空；**空列表的 provider 在目录里不显示** | `dsh-llm` `listModels`、`dsh-api-session-controller` `buildModelCatalog` |
| `resolveModel(p, m)` 必须原样返回 `provider` 和 `id`，`name` 非空 | `dsh-llm` `normalizeModelInfo` |
| 请求带 `reasoningEffort` 而模型没声明 `reasoning` → 整个请求被拒 `UNSUPPORTED_REASONING_EFFORT`；声明了则必须在 `efforts` 里 | `dsh-llm` `resolveCallWithInfo` |
| 宿主默认对失败请求自动重试最多 5 次（`RATE_LIMIT`/`SERVER`/`TIMEOUT`/`TRANSPORT`/空响应）。adapter 的 `providerRetryPolicy()` 可以关掉 | `dsh-llm/lib/types/retry-policy.js`、`dsh-llm-retry` |
| 模型目录 = `llm.listProviders()` × `listModels()`；注册变化时宿主发 `llm/adapters-updated`，客户端 `ModelCatalogDirectory.refresh()` | `dsh-api-session-controller/lib/index.js`、`dsh-client-ui-model-selection/lib/client.js` |
| `ctx.sessions: SessionStore`，`sessions.get(id)` → `Session`；`session.append(type, data, opts)` 返回带 `seq` 的事件 | `dsh-session/lib/types/index.d.ts` |
| `'tool/call': { turn, step, callId, name, arguments }`；`'tool/result': { turn, step, message: ToolResultMessage, error?, meta? }` + `{ surfaceOp: 'append', sourceEventSeqs: [callSeq] }`；`'assistant/message'` 带 `stream: []` 和 `source: { kind: 'model', provider, model }` | `dsh-session/lib/types/types.d.ts` |
| 关系规则只有：这三类事件必须落在**打开的 turn/step** 里；`tool/result` 之前同一 step 里要有它的 `tool/call`；`error` 只能跟在 `isError: true` 的结果上；`step/end` 清空挂起的调用 | `dsh-session/lib/invariant.js` |
| 人写的消息 `role === 'user'` 且 `source.kind === 'user'`；其他来源的 user 角色消息是注入的上下文 | `dsh-llm/lib/types/message.d.ts` `MessageSourceMap` |
| `ctx.sandboxPolicy.resolve({ session })` → `{ mode }`，模式 `read-only` / `workspace-write` / `danger-full-access`，读不到时默认 `read-only` | `dsh-sandbox-policy/lib/types/index.d.ts` |
| `ctx.approval` 的策略 `ask` / `never`；**`never` 是“不问、直接拒绝”**，不是自动放行 | `dsh-user-approval/lib/types/index.d.ts` |
| `ctx.agents.get(sessionId)` → Agent，有 `inject` / `steer` / `followup`；`ctx.approval.request({ agent, toolName, … })`、`ctx.userQuestions.ask({ agent, questions })` 可把 CLI 的权限和提问转给 DSH 的界面 | codingns4dsh `native-session-bridge.js` 的用法；`dsh-agent/lib/types/runtime-types.d.ts` |
| 标题生成失败只是 `logger.warn`，会话用首条消息截断的标题 | `dsh-session-title/lib/index.js` |
| 压缩失败会写 `compaction/end` 带 `error` | `dsh-compaction-basic/lib/index.js` |
| agent loop 的 inbox（`ReactLoopInbox`）有两条持久队列：`nextTurn`（追问，`agent.followup`）和 `nextStep`（插话，`agent.steer` / `inject`）。每个 step 边界上 loop 的 `preStep` 调 `inbox.claim(target, turn)`，把领到的消息追加后调用 `llm/stream`。CLI 工具结束可触发宿主开下一步并续读原进程。聊天输入框的「排队发送」进 `nextTurn`，「插话发送」进 `nextStep`（Ctrl/Cmd+Enter 把排队的全部转成插话）。没有可见内容的 assistant step 被标 `visibility: "hidden"` | `@deepseek-ai/dsh-agent-loop/lib/index.js`；`test/engine.test.mjs`、`test/engine-dsh-session.test.mjs`、独立 DSH 桌面会话日志 |

`Session.create(id, seed?, header?)` 可以脱离宿主建一个真实会话（header 需要 `{ version: 4, id, createdAt, isSeeded: false, cwd }`），`test/engine-dsh-session.test.mjs` 就是这样用真实的 `Session.append` 校验引擎写的事件。

## 3. 模块

| 文件 | 职责 |
|---|---|
| `src/engine.js` | provider adapter、`llm/stream` 监听器、会话绑定、权限映射、工具写入、标题/压缩的辅助调用；宿主的审批卡片（`hostApproval`）、问题卡片（`hostQuestions`）、附件库里的图片（`turnImages`）都在这里接到驱动上。**对话中途插话**也在这里：一轮进行中盯 inbox 的 `nextStep`（`startSteerWatch`，200 毫秒一次），新来的人写的消息交给驱动的 `steer()`，已转交的记在会话绑定里（`steered`，最多 32 条）；驱动回了 `delivered` 的消息，DSH 随后为它开的那个 step 立即以 `finish` 结束，不再问 CLI 一遍。Claude Code 自己的对话回合由这里直接交给 `startClaudeTurn`（持久 worker 也使用此驱动，入口在 `runner-drivers.js`） |
| `src/engine-driver.js` | 驱动接口 + stdout 形式的驱动（提示词进一次、逐行解码）。它启动进程时带 `fromDriver: true`（见 `runner-drivers.js`） |
| `src/claude-driver.js` | Claude Code 的**流式输入**形式（原版 `providers.rs` 的 Claude 运行循环和 `providers/steering.rs` 的 Claude 状态机）：`-p --input-format stream-json --permission-prompt-tool stdio --replay-user-messages`，先握手（`initialize` 控制请求），开场提示词作为一条 user 消息写进 stdin（带图时图片块在文字前面），`--replay-user-messages` 的回声说明一条插话被收下；一轮在它的 `result` 结束，除非还有欠着的（没被回声的实时插话、已结束的后台 agent、子 agent 的后台命令），每种等待都有上限；子 agent 的转录（`parent_tool_use_id`）不是主回复；进程在一轮结束后退出是干净的结束，中途退出算失败；权限请求（`can_use_tool`）按 §3.3 应答。`steer({ id, text })` → `{ ok: true, mode }` 或 `{ ok: false, error }` |
| `src/plan-reads.js` | 原版 `providers/plan_reads.rs`：只读会话（计划模式）下，Claude 的只读工具在哪些路径上不用问就放行。凭据、密钥、浏览器配置、应用数据的路径，和可能走过它们的搜索，都交给用户。测试是原版那四组 |
| `src/launch.js` | 原版 `providers/launch.rs` 的移植：程序去哪里找（`searchDirectories`：PATH 之后依次是用户目录下的 `.local/bin` 等 10 个工具目录、版本管理器装的 Node、Windows 的 `%APPDATA%\npm` / WinGet / `%ProgramFiles%\nodejs` / PowerShell（别的平台是 Homebrew 和系统目录）、npm 与 pnpm 的全局目录）、随桌面应用打包的 CLI（ZCode 的 `resources/glm/zcode.cjs`、Devin 的 app bundle；`bundledCommand`）、ZCode 的那份跑在应用自己的 Electron 上（`electronRuntime`，`ELECTRON_RUN_AS_NODE=1`）、npm 的 `.cmd` shim 不经 cmd.exe 而直接启动它所在包声明的入口（`resolveLaunch`）、给子进程的 PATH 补上这些目录（`widenPath`）。查文件走一个可以替换的小对象（`diskIo`），测试用一张文件表替身 |
| `src/harness-settings.js` | 原版 `provider_settings.rs` 的移植：每家 CLI 的**程序路径覆盖**（`executablePaths`，Claude 的位置也是 GLM / MiMo 的）、**全局环境变量**与**每家自己的环境变量**（`environment`、`globalEnvironmentDisabled`）。值先校验（名字、长度、上限 64 条）再保存；读的时候也校验，手改过的 state 里的垃圾进不了启动。运行、模型发现、检测版本都带上；启动自己加的（登录、端点）在它之后、盖过它。检测器与 runner 通过 `executableOverride` / `environmentFor` 读它 |
| `src/engine-events.js` | 各 CLI 的 stdout → 引擎事件（claude、codex、opencode、pi、grok） |
| `src/jsonrpc-stdio.js` | stdio 上的 JSON-RPC 进程：请求、通知、对方发来的请求、取消、空闲看门狗 |
| `src/hub-mcp.js` | 为 Claude 生成 MCP 启动参数。团队对话与独立架构师使用每回合 HTTP 配置，旧版独立调用保留 stdio 配置 |
| `src/lead-prompt.js` | 主控的简报（工具说明 + 九条规则）；架构师和会话引擎共用 |
| `src/runner-drivers.js` | “驱动版 runner”：对有驱动的 CLI 用驱动跑一轮，汇报成和 `runner.js` 一样的 `RunResult`。worker / 架构师因此一行不用改就能用上任何有驱动的 CLI。驱动自己经 `runner.run` 启动进程时带 `fromDriver: true`，这样的运行直接交给被包住的 runner，不再交回驱动（否则一轮会在自己里面再起一轮） |
| `src/detect.js` | 找程序、探 `--version`、`toSpawnTarget`（命令 → 能 `spawn` 的目标）。查找目录和启动方式来自 `launch.js`；`claudeListsHookEvents` 问一次 `--help`，记下这个 CLI 认不认 `--include-hook-events`（2.1.0 没有、2.1.100 起有，未知参数会让 CLI 一启动就退出），答案挂在检测结果的 `hookEvents` 上 |
| `src/claude-family.js` | GLM / MiMo：照 `glm.rs`、`mimo.rs`，用 `claude` 命令 + 各自的端点和密钥 + `--settings` 隔离 |
| `src/line-process.js` | “每行一个 JSON 对象”的进程底座（不做 JSON-RPC 的假设）。Pi / omp 的 RPC 帧是带类型的、id 是调用方自己起的字符串，所以不能用 `jsonrpc-stdio.js` |
| `src/pi-rpc-driver.js` | Pi / omp 的 RPC 驱动：`get_state` 握手（等扩展报告 ready 才发 `prompt`）、校验会话 id / 模型 / 思考强度、事件帧 → 引擎事件、`agent_settled` 与 omp 的 `prompt_result` 收尾、`abort` |
| `src/turn-mcp.js` | 按回合签发宿主工具连接。ACP / Muse 走带 Bearer 的 loopback HTTP，Codex 的团队工具走原生动态工具。宿主固定工具调用者的默认工作目录和可用目录，回合结束时关闭连接 |
| `bin/agent-hub-pi-bridge.mjs` | Pi / omp 扩展：从宿主注册并执行工具，读取凭据后从环境中移除。内置 CLI 工具仍走 `plan`、`auto`、`full` 和 `ctx.ui.confirm` |
| `src/connections.js` | 保存命名连接和会话分配。密钥值进入单独的 secrets 文件，公开快照只含密钥名。更换连接时重新建立原生会话并带上聊天上下文 |
| `src/pooled-runner.js` | 架构师和 worker 共用的账号池入口。按各自任务绑定连接，复用原生会话迁移，跨重试保留权限、MCP、取消信号与超时预算 |
| `src/acp-driver.js` | ACP 的一轮：握手（协议版本、缓存登录）、`session/new` / `resume` / `load`、设置模式和模型、`session/prompt`、`session/update` → 引擎事件、`session/cancel`；对话中途插话（原版 `acp.rs:1211-1327`：OpenCode 和 Devin 的 `session/prompt` 在下一个工具边界并进正在跑的一轮，算实时；其他家先存着，本轮结束后作为同一会话的下一轮发出；最多 16 条、每条 16 MiB）。**握手用本机真实的 OpenCode 1.19.6 验证过**（`opencode.cmd acp`，`initialize` 返回协议版本 1 和会话能力）；完整的一轮（纯文本、写文件、续接、只读、带图片、插话）在真实的 OpenCode 和 DeepSeek Harness 上跑过（§8.1） |
| `src/acp-client.js` | ACP 客户端侧：唯一应答的 agent 请求是 `session/request_permission`，按各家规则和任务模式决定；其余一律 `-32601` |
| `src/acp-harnesses.js` | 11 个 ACP CLI 的启动表：可执行文件名、参数、环境、模式 id、各自的特例；`acpLaunch(harness, options)` |
| `src/zcode-driver.js` | ZCode 的 app-server：`session/create` → 设置模式和模型 → 订阅 → 提示词，事件帧 → 引擎事件，权限应答按原版的选项顺序。它的帧没有 `jsonrpc` 字段、id 是固定的，所以用 `line-process.js` |
| `src/muse-driver.js` | Muse Code 的 JSON-RPC：`initialize` → 就绪 → `turn/start`，通知帧 → 引擎事件，审批和提问经 `approve` / `handleRequest`。同样用 `line-process.js`（它要自己指定请求 id） |
| `src/codex-appserver-driver.js` | Codex 的 app-server：`initialize` → 线程（新建或续接）→ `turn/start`，通知帧 → 引擎事件，审批 / 提问 / 宿主工具请求经 `handleRequest`。`timeoutMs` 在这里是“多久没有帧”的空闲看门狗，不是整轮的上限 |
| `src/harness-drivers.js` | 驱动表：把上面这些拼起来（GLM/MiMo、Pi/omp、Codex、11 个 ACP、ZCode），并做原版之外宿主要做的事：把各驱动的审批接到 DSH 的卡片上、把 Codex / Muse 的提问接到 DSH 的问题卡片上、进程结束后清理 ACP 的临时目录、失败信息里抹掉密钥 |
| `src/host-questions.js`、`src/private-questions.js` | 把原生问题交给 DSH 卡片，含私密字段的整组问题改为当前会话的密码表单。多选与自由文本由原生协议校验。私密表单和答复在当次请求内处理，取消或回合结束即清理 |
| `src/images.js` | 原版 `providers/attachments.rs` 的 `load` 的移植：DSH 附件库里的图片按 harness 变成它收的图片块（Claude 这一支的 SDK 图片块——放在流式输入的 user 消息里、Codex 的 `localImage`、Cline 的文字引用、Muse 的内联图片、ACP 和 Pi / omp 的 image 块），上限照原版（4 张、每张 5 MB、共 12 MB）；`takesImages(harness)` 也决定路由是否声明图片输入。ZCode、Harbor 不收图 |
| `src/index.js` | 组合根：`createHarnessDrivers` → `withDrivers(runner)` 给 worker / 架构师 / 引擎共用；`ctx.inject(['llm'], …)` 里 `engine.attach(scope)`、`engine.register(llm)`、`llmCtx.on('llm/stream', engine.stream)`；探测完调 `engine.warm()`。**引擎拿到的也是包过驱动的那个 runner**，和 `tools/e2e/engine-turn.mjs` 的接法一样（`test/harness-drivers.test.mjs` 有一条按这个接法写的测试） |

路由：`GET /plugin/dsh-agent-deck/engine` → `engine.status()`；`overview` 里也带 `engine`。每家的设置：`GET /plugin/dsh-agent-deck/harness-settings` → `{ configuration }`，`PUT /harness-settings/executable`、`PUT|DELETE /harness-settings/environment`、`PUT|DELETE /harness-settings/global-environment`、`PUT /harness-settings/use-global`；设置页「提供方」下面的「CLI 程序与环境变量」就是它（`client/client.js` 的 `HarnessSettingsPanel`）。

「关闭智能体遥测」由同一设置面板的 `PUT /harness-settings/telemetry` 保存。依据原版 `providers/privacy.rs`，启用后新启动的 CLI 进程继承各厂商的退出变量。Codex 还会收到放在子命令前的配置覆盖，Muse 在 `serve` 后收到覆盖。适用入口包括 CLI 对话、worker、架构师、版本探测、模型发现和登录。只保存插件偏好，CLI 配置留在各自目录。

### 3.1 引擎事件（驱动 → 引擎）

```
{ type: 'reasoning', text }
{ type: 'text', text }
{ type: 'tool-start', callId, name, input }        input 是 JSON 字符串
{ type: 'tool-end', callId, name, output, isError, error }
{ type: 'usage', usage }                           累计值，inputTokens 只含未缓存部分
{ type: 'session', id }                            CLI 自己的会话 id
{ type: 'steer', id, status, mode }                插话：status = pending | delivered | failed，mode = live | next-turn
{ type: 'error', message }
```

### 3.2 驱动接口（一个驱动 = 一个 CLI 的一轮）

```
startXxxTurn(options) → {
  state:    { decoded, textEvents, toolCalls, usage, sessionId, error, readerErrors },
  events:   既是 AsyncIterable 也是自己的 iterator（next()），
            最后一次 next() 返回 { done: true, value: { result } | { error } | { cancelled: true } }
  stdout:   () => 迄今的原始输出（给最终文本回退用）
  cancel(): 结束进程树
  steer({ id, text })?  → { ok: true, mode } | { ok: false, error }   有输入通道的驱动才有
}
options: { runner, harness, entry, id, prompt, model, effort, cwd, resumeSessionId, approval,
           approve, askQuestions, images, extraArgs, env, envRemove, sandbox, signal, timeoutMs, launch,
           liveInput, hookEvents }
```

`approve` 是宿主的审批（`( { toolName, title, message, reason } ) → boolean`），`askQuestions` 是宿主的问题卡片（`(questions) → { answers }`，表单见 `src/host-questions.js`），`images` 是已经按这个 harness 做好的图片块（`src/images.js`）。`liveInput: true` 让 Claude 系列用流式输入，DSH 对话借此接收插话和图片，持久 worker 借此接收紧急消息。`hookEvents` 来自检测器对 `--help` 的探测，只向支持的程序传 `--include-hook-events`。

`result` 的字段和 `src/runner.js` 的 `RunResult` 一样：`{ ok, error, cancelled, timedOut, sessionId }`。路由 = 能读输出的 5 个 ∪ 调用方追加的 ∪ 有驱动的。

**插话怎么做到不重复发送**（原版 `steering.rs` 的事件和各家的 `steer`，DSH 这一半是插件自己的）：引擎只**读** `agents.get(sessionId).inbox.nextStep`，把其中新出现的人写的消息（`role === 'user'`、`source.kind === 'user'`）原样交给 `driver.steer({ id, text })`，并在会话绑定里记下 id。CLI 回 `delivered`（回声了这条消息、或实时那一路收下了）的，DSH 在这一轮结束后为这条消息开 step 时，引擎发现请求里只有这些消息，就不再启动 CLI，立即 `finish`；`failed` 的和被取消的回合什么都不算送达，那些消息按普通的回合各发一遍。`nextTurn` 里的追问永远不插话。绑定里最多记 32 条（`keepSteered`），一个还列着旧消息的 inbox 不会让它发第二遍。

驱动表在 `src/harness-drivers.js`，`createEngine({ harnesses, drivers })` 和 `withDrivers(runner, { drivers })` 共用此表。原生 `claude` 的对话由 `engine.js` 直接启动流式驱动，worker 由 `runner-drivers.js` 在调用显式请求流式输入并且底层能提供 stdin 时启动同一驱动。驱动启动实际进程时用 `fromDriver` 标记，保留 worker 的审批模式和 MCP 参数。独立架构师继续使用一次性形式。

“协议驱动”和“命令行驱动”的区别：协议驱动（ACP、app-server）自己拿 `sandbox` 去设会话模式；命令行驱动（GLM / MiMo 走的是 Claude 的 argv）由引擎照 `turnPermissions` 给权限参数。

引擎的约定：

- `state.decoded === 0` 时才用 `parseOutput` 读原始输出当回复（流完全没认出来）。认出来了就不读原始行。
- 流里必须有且只有最后一个 `finish`；`usage` 在它之前。
- 回合结束时引擎把没结束的工具补一条失败结果，不让卡片停在“运行中”。
- 中止：引擎让“等下一个事件”和“中止信号”赛跑，不等驱动自己结束。
- 失败的回合不推进“已送达消息”，重试会把消息再发一遍；但记住已经拿到的 CLI 会话 id。

### 3.3 权限映射（宁严不松）

| DSH 会话的沙箱 | claude | codex | opencode | pi | grok |
|---|---|---|---|---|---|
| `read-only`（含读不到） | `--permission-mode plan` | `--sandbox read-only` | `--agent plan` | `--tools read,grep,find,ls` | **拒绝**（没有只读形式） |
| `workspace-write` | `acceptEdits` | `--sandbox workspace-write` | 默认（权限请求被自动拒绝） | 默认 | 默认 |
| `danger-full-access` | `bypassPermissions` | 完全放开 | `--auto` | 默认 | 默认 |

权限请求转给 DSH 的审批界面，现在所有协议驱动都接了：Pi / omp（扩展的 `confirm`）、ACP（`acp-client.js`）、Codex（`item/*/requestApproval`）、ZCode（`session/request_permission`）都经驱动拿到的 `approve` 选项到 `engine.js` 的 `hostApproval`，也就是 DSH 自己的审批卡片（`approval.request`，只有 `allowed-once` 算同意）；拿不到宿主服务时一律拒绝。**把 agent 的提问接到 DSH 的问题界面（`userQuestions.ask`）**：原版只对 Codex（`item/tool/requestUserInput`、`mcpServer/elicitation/request`）和 Muse（`userInput/request`）提问（`providers/host_inputs.rs`），ZCode 的一律谢绝，ACP 不声明任何客户端能力所以不会被问。插件里 Codex 和 Muse 的提问已经接到 DSH 的问题卡片上（`engine.js` 的 `hostQuestions`，经 `scope.get('userQuestions')`），拿不到宿主服务、用户关掉卡片、回合已经结束时都是“取消”这一种回答（§9）。

Pi 的沙箱映射走扩展的模式：`read-only`（含读不到）→ `plan`，`workspace-write` → `auto`，`danger-full-access` → `full`。omp 一律以 `--approval-mode yolo` 启动，因为这个扩展是它唯一的闸门（原版如此）。

权限能力矩阵区分 `true`（已有明确的原生权限机制）、`false`（明确不支持）和 `null`（需由安装版本或协议能力确认）。界面和预检只有在 `fullAccess === true` 时才开放完全访问；未知值不会按真处理。Antigravity 当前没有原生全访问机制，Harbor Agent 仅用于检测。MiniMax Code 的 Plan 必须由 ACP 会话公布原生 Plan 模式；没有公布时驱动在发送 `session/prompt` 前失败。Pi / OMP 的计划或完全访问 worker 需要可信 RPC runner，裸 runner 不会绕过此限制。

验收记录也区分证据类型：检测器的 `--version` 结果证明检测到的程序及版本；注入命令结果的单测是离线模拟，不证明机器已安装 CLI；ACP 替身帧只证明协议协商和“拒绝时不发提示词”的路径，不证明某个发行版本的真实行为。未安装、未验证和运行时尚未公布的能力分别保留为检测结果或 `null`，不据此推断支持。

Claude 这一支的权限分两层。argv 那一层照上表（`--permission-mode plan` / `acceptEdits` / `bypassPermissions`）。对话回合还带 `--permission-prompt-tool stdio`，于是 Claude Code 在流上问“这个工具能不能跑”（`can_use_tool`，原版 `providers.rs` 2788–2818）：`AskUserQuestion` 一律谢绝并让它把问题写在回复里（一个布尔值不能代替结构化的回答）；只读会话（计划模式）里，只读工具在安全的路径上直接放行（原版 `plan_reads.rs`，移植在 `src/plan-reads.js`：解析 `~`、相对路径、`..`、符号链接，按组件不分大小写比较；可能碰到凭据、密钥、浏览器配置、应用数据的，以及从家目录或更上层开始的搜索，都交给用户）；其余的都交给 DSH 的审批卡片（`hostApproval`，卡片上显示的是命令本身，没有命令时是工具名），同意了原样放行并把它自己的输入带回去，拒绝了回 `Declined by the user`。没有宿主服务时一律拒绝——和沙箱已经允许的范围一致，不会更松。Claude 收回问题（`control_cancel_request`）或回合已结束时，迟到的回答不再写回去。别的控制请求一律回 `Control request unsupported`，不让它干等。**在真实的 Claude Code 2.1.325 上验过**：需要批准的 `node -e …` 命令，同意 → 跑了并答出输出；拒绝 → Claude 答说命令被拒绝了（§8.1）。持久 worker 有宿主审批时也通过此参数回传审批，独立运行保留 CLI 自身权限。

## 4. 各家 CLI 的协议归属（照 PandaCode）

`providers.rs` 的 `configure_command`（约 3229–3305 行）。原版名单（`providers.rs:100-119`）是 **19 个 CLI**；我们目录里的第 20 行 Harbor Agent 在原版里不存在，只是“仅检测”，没有可移植的东西。

| 协议 | CLI | PandaCode 源码 | 我们的状态 |
|---|---|---|---|
| Claude stream-json（双向 stdin：`--input-format stream-json --permission-prompt-tool stdio --replay-user-messages`） | claude、glm、mimo | `providers.rs` `_ =>` 分支、`glm.rs`、`mimo.rs`、`steering.rs`、`claude_stream_tests.rs`、`plan_reads.rs` | ✅ 双向的流式输入已接（`src/claude-driver.js`，原版 `steering.rs` 的 Claude 状态机逐个函数移植，夹具是原版从 2.1.308 / 2.1.317 录下的帧；24 项驱动测试 + 引擎一层的测试）：对话回合走流式输入，带图片、接受插话、权限请求转给 DSH 的审批卡片（§3.3）；持久 worker 也走流式输入并接收紧急消息。glm / mimo 走同一份驱动加各自的端点、密钥和 `--settings` 隔离（`src/claude-family.js`）。**Claude Code 2.1.325 上真实跑过**：纯文本、写文件、续接、带图、插话、批准与拒绝一条命令（§8.1） |
| Codex app-server（`codex app-server --enable goals`） | codex | `providers.rs` `Protocol`、`codex_stream_tests.rs`、`goals.rs` | ✅ 已接（`src/codex-appserver-driver.js`，27 项测试；集成测试 `test/harness-drivers-codex.test.mjs`）。**握手用本机真实的 Codex 0.169.1 验证过**（启动参数、`initialize`、`model/list`），驱动用到的全部方法名在它的程序文件里都在；创建线程之后的部分没有在真实 Codex 上跑过。`engine-events.js` 仍能读 `codex exec --json`：把 `codex` 从驱动表里去掉就回到那个形式 |
| Pi RPC（`pi --mode rpc` + `bin/agent-hub-pi-bridge.mjs`） | pi、omp | `pi.rs`、`pi-extension.mjs` | ✅ 已接（`src/pi-rpc-driver.js`）。**用本机真实的 Pi 1.5.2 验证过握手**：扩展加载并报告 ready，`get_state` 返回合法会话 id，模型校验通过。完整的一轮已在桌面端之外跑过：纯文本、写文件、续接第二轮（§8.1）。omp 未安装，只有按原版测试夹具写的测试 |
| 各自的协议 | zcode、muse | `zcode.rs`、`muse.rs` | 都已接驱动和插话。ZCode 先保存插话，在原生当前轮结束后用同一会话发出；Muse 的 `turn/steer` 有独立 `commandId`。真实 ZCode 0.18.0 已验收回复、续接、插话和只读拒绝。Muse 未安装 |
| **ACP**（stdio 上的 JSON-RPC） | opencode、antigravity、grok、deepseek、commandcode、cline、kilo、github-copilot、devin、hermes、kimi（`kimi acp`） | `acp.rs`、`acp_catalog.rs`、各提供方模块及 `providers.rs` 中的 `Protocol::kimi` | 已接入回合、插话、权限应答、启动参数和宿主 MCP。驱动、客户端与启动表在 `src/harness-drivers.js` 组合，集成测试在 `test/harness-drivers-acp.test.mjs`。真实 CLI 和独立桌面覆盖见 §8.1。Devin 的模型发现照 `devin.rs::models` 实现，按模型切换读取思考档位，用完关闭探测会话。 |

PandaCode 的可执行文件名（`providers.rs` `executable_name`）：glm 和 mimo 用 `claude`；antigravity 在 Windows 上是 `agy_acp_server`、否则 `agy_acp_server.par`，都找不到再退到 `agy`（它用 `agy acp` 提供 ACP），**从不找 `antigravity`**（那是编辑器）；deepseek → `dsh`；commandcode → `command-code`；github-copilot → `copilot`；hermes 找不到时用 `hermes-acp`；其余同名。

程序去哪里找、怎么启动（`providers.rs` `executable`、`providers/launch.rs`，移植在 `src/launch.js`）：

- 找的目录（`search_directories`）：先 PATH；然后用户目录下的 `.local/bin`、`.kimi-code/bin`、`.kimi-code/Scripts`、`.opencode/bin`、`.kilo/bin`、`.cargo/bin`、`.bun/bin`、`.grok/bin`、`.volta/bin`、`.npm-global/bin`；然后版本管理器装的 Node（fnm、nvm、mise、asdf、nvm-windows：默认版本优先，否则最新的）；Windows 上再是 `%APPDATA%\npm`、`LOCALAPPDATA%\Microsoft\WinGet\Links`、`LOCALAPPDATA%\pi-node\current`、`%ProgramFiles%\nodejs`、PowerShell 的目录，别的平台是 `/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin`、`/bin`；最后是 npm 的全局目录（`NPM_CONFIG_PREFIX`、`~/.npmrc` 的 `prefix`，否则真实 `node` 所在的前缀）和 pnpm 的全局目录。重复的只留第一个。
- 检测和启动都选第一个找到匹配文件的目录。同一个 Windows 目录内按 `.exe`、`.com`、`.cmd`、`.bat`、`.ps1`、`PATHEXT` 的其他扩展名、无后缀的顺序查找。Unix 上要求文件有可执行位。
- PATH 上都没有时，找桌面应用自带的那份（`bundled`）：ZCode 在 `%LOCALAPPDATA%\Programs\{ZCode,zcode}`、`%ProgramFiles%\{ZCode,zcode}`（Windows）、`/opt/{ZCode,zcode}`（Linux）、`/Applications` 和 `~/Applications` 下的 `ZCode.app`（macOS）里的 `resources/glm/zcode.cjs`；Devin 只有 macOS 的 app bundle 里有。**这台机器的 ZCode 装在 `D:\Program Files\Zcode`，不在这些默认位置**，所以这里也找不到自带的那份（原版同样找不到）。
- 启动（`resolve`）：随应用的 `glm/zcode.cjs` 走其 Electron 运行时和 `ELECTRON_RUN_AS_NODE=1`。其他 Node 脚本在 Windows 上用 `node.exe`。npm 的 `.cmd` / `.bat` shim 直接启动 `package.json` 声明的入口；pnpm 的 shim 目标必须匹配包的声明，pi.dev 的安装器可启动同目录的 `pi-launcher.js`。无法验证入口、目标为 shell、越出包目录或缺少 Node 时，照 `providers/launch.rs` 报错，设置页可改用明确的可执行文件或 Node 入口。
- 子进程的 PATH 是继承来的那一份加上面这些目录（`widen_process_path`）：原来列的保持顺序，不会因此换掉哪个程序。

### 4.1 ACP 客户端侧的事实（都对照过 Rust）

- PandaCode 在每一处 `initialize` 里声明的都是 `clientCapabilities: {}`（`providers.rs:1980`、`acp.rs:973`、`acp.rs:1111`）。它**从不**替 agent 读文件、写文件或执行命令，也没有 `fs/*`、`terminal/*`、`session/request_input` 的处理：唯一应答的 agent 请求是 `session/request_permission`，其余一律回 `-32601 "Client capability not supported"`（`providers.rs:2503`）。`src/acp-client.js` 照此移植。
- 伪装成权限请求的提问（`allow_once` 选项多于一个，或选项 id 形如 `q<数字>_opt_…`）被取消，并记一条状态 “The agent requested structured input. Answer in chat when the turn finishes.”。
- 批准时选的顺序是 `allow_once` 再 `allow_always`。各家有自己的分支：Kilo、DeepSeek、Grok（只读工具放行）、Copilot、Hermes、Cline、没有计划模式的回退、full / auto 的通用规则、Devin。
- ACP 启动超时是 60 秒（`acp.rs::DISCOVERY_STARTUP`）。插件原来的 45 秒已改正。
- 沙箱到模式的映射：`read-only`（含读不到）→ `plan`，`workspace-write` → `auto`，`danger-full-access` → `full`（`acpMode(sandbox, mode)`）。

接入驱动时要由集成方维护的客户端状态：`client.sessionId`（`session/new` / `load` 之后）、`client.planFallback`（只在 plan 下、来自 `mode_fallback`）、`toolName(toolCallId)`（由 `tool_call` 更新喂入）、`onStatus(text)`。`acpLaunch(harness, { path, sandbox, model, effort, env, savedEnv, connection, keys, dataDir, mcpServer, fsImpl })` 返回 `{ command, args, env, envRemove, mode, redact, tempDirs }`：进程结束后要用 `removeAgentTemp` 清掉 `tempDirs`，失败信息里要把 `redact` 的值抹掉。Cline 要传 `hostToolPrefix: 'agent-hub__'`。

命名连接已应用到附有连接的 DSH 对话。模型发现和 PandaCode 的 `lib.rs::list_provider_models`、`main.ts` 一样按 harness 读取目录，连接选择在当前对话的模型弹层。Cline 的宿主工具通过临时 `CLINE_MCP_SETTINGS_PATH` 文件提供，文件在回合结束后清理。提供方级环境继续用于运行、探测和模型发现。

`src/model-discovery.js` 里仍和原版有出入的地方：`clientInfo.name` 是 `dsh-agent-deck` 而不是 `pandacode`；Cline 的思考档位是给每个模型都加上 `cline --thinking` 的那一组（原版 `cline.rs` 的发现也是这样）。Cline 发现前的 `configure_environment`、DeepSeek / Command Code 发现时带的保存密钥、Devin 逐个模型读自己的思考档位，都已经照原版做了。

GLM 的端点在原版里是写死的 `https://api.z.ai/api/anthropic`（`glm.rs::ENDPOINT`；`open.bigmodel.cn` 在原版整个代码库里不存在，提供方行的默认值已照原版改正）。MiMo 必须先选集群：原版是设置里一项，我们用提供方行的接口地址，填四个集群 URL 之一（`https://token-plan-cn|sgp|ams.xiaomimimo.com/anthropic` 或 `https://api.xiaomimimo.com/anthropic`），没填就按原版的话报错。

**GLM / MiMo 没有自己的程序**：`detect.js` 把它们当 Claude Code 的配置别名，永远报 `installed: false`。所以引擎找可执行文件时查的是它们所属的 `claude`（`engine.js` `harnessEntry`），用“全部已安装”的假检测器测不出这一点，`test/harness-drivers.test.mjs` 专门有一条按真实检测器的行为写的测试。

## 5. 移植一个 CLI 的规则

每个驱动一个文件、一个测试文件，不要改别人的文件：

- 驱动 `src/<name>-driver.js`，导出 `start<Name>Turn(options)`，形状照 §3.2。进程用 `src/jsonrpc-stdio.js` 开（协议是 JSON-RPC 的）或自己 `spawn`（不是的）。
- 测试 `test/<name>-driver.test.mjs`：**用假的 `spawnImpl`**，绝不启动真实 CLI。夹具（事件行）从 PandaCode 对应的 `*_stream_tests.rs` 里抄真实的行，每条夹具注明出处（文件 + 测试函数名）。
- 先读 Rust 源码再写。源码里有的行为都要有；源码里没有的不要发明。
- 不新增依赖；不动 `src/adapters.js`、`src/catalog.js` 以外的共享表（要加行就在报告里写明要加什么，由集成的人加）。
- 文件用 LF；注释里不要用反引号包 CSS。
- 完成标准：`node --test test/<name>-driver.test.mjs` 全过，`npm test` 和 `npm run check` 全过。

## 6. 已核实的输出格式（读的是本机已安装的程序文件）

| CLI | 版本 | 无头形式 | 事实 |
|---|---|---|---|
| Claude Code | 2.1.325 | 一次性：`-p --output-format stream-json --verbose --include-partial-messages`，提示词走 stdin。对话回合：`-p --output-format stream-json --verbose --include-partial-messages --input-format stream-json --permission-prompt-tool stdio --replay-user-messages --include-hook-events` | 事件 `system/init`、`stream_event`（`content_block_delta` 的 `text_delta` / `thinking_delta` / `input_json_delta`）、完整的 `assistant`、`user`（`tool_result`）、`result`（`usage` 是整轮累计）。流式输入上另有：握手 `{"type":"control_request","request_id":…,"request":{"subtype":"initialize","hooks":null}}` → `control_response`；`--replay-user-messages` 把它收下的 user 消息回显成 `{"type":"user","isReplay":true,…}`；需要批准时发 `can_use_tool`，答 `control_response`（`behavior: allow` + `updatedInput`，或 `deny` + `message`）。`--help` 里有 `--include-hook-events`（检测器的 `hookEvents`）。`--effort` 取值 `low / medium / high / max`（**没有 `xhigh`**）。`--tools ""` 关掉全部内建工具。`--permission-mode`：`acceptEdits` `auto` `bypassPermissions` `manual` … |
| Codex | 0.169.1 | `exec --json` | 新：`thread.started`（`thread_id`）、`turn.started`、`item.started/updated/completed`（`{ type, item }`，类型 `agent_message` `reasoning` `command_execution` `file_change` `mcp_tool_call` `web_search` `todo_list`）、`turn.completed`（`usage.input_tokens` 含 `cached_input_tokens`）。旧：`msg.type` = `task_started` `agent_message` `agent_reasoning` `exec_command_begin/end` `patch_apply_begin/end` `mcp_tool_call_begin/end` `token_count` `task_complete` `error` `turn_aborted` |
| OpenCode | 1.19.6 | `run --format json [--thinking] [--agent plan] [--auto] [-s <id>]` | 每个**完成的**部件一行 `{ type, timestamp, sessionID, part }`：`text`、`reasoning`（要 `--thinking`）、`tool_use`（完成或出错时）、`step_start`、`step_finish`（`part.tokens = { input, output, reasoning, cache: { read, write } }`）、`error`。不带 `--auto` 时权限请求被**自动拒绝**。内建 `plan` 智能体禁止所有编辑工具 |
| Pi | 1.5.2 | `-p --mode json` | 先输出会话头，再是 agent 事件：`message_update`（`assistantMessageEvent.type` = `text_delta` `thinking_delta` `toolcall_start/delta/end` `error`）、`tool_execution_start/end`、`message_end`（`message.usage = { input, output, cacheRead, cacheWrite, totalTokens }`、`stopReason`、`errorMessage`）、`agent_end`。`--thinking <level>`：`off minimal low medium high xhigh max`。`--session <id>` 续接；`--no-tools`；`--tools <allowlist>`。源码在 `~/.pi/agent/install/releases/1.5.2/node_modules/@earendil-works/pi-coding-agent/dist/modes/print-mode.js`、`json-event.js` 和 `pi-agent-core/dist/types.d.ts` |
| ZCode | 0.18.0 | `zcode app-server`（照 `zcode.rs`） | JSON-RPC，帧没有 `jsonrpc` 字段、id 固定（1–5，停止用 2^40）。驱动 `src/zcode-driver.js`。在真实程序上抓过的帧：`session/create` 之后服务器反请求 `session/requestRuntimePreferences`（两个 scope）和 `interaction/requestOfficialMcpAuthHeaders`，都照原版回 `-32601`；会话就绪前订阅会得到 `-32004 runtimeNotReady`；一轮失败不发 `turn.completed`（§7 第 10 条） |
| DeepSeek Harness | 0.2.0-rc.2（`dsh --profile acp`） | ACP | `session/new` 的 `configOptions` 里 `model` 选项的值是 JSON 串（如 `"[\"ds\",\"deepseek-v4.1-flash\"]"`），原版和我们都用它当模型 id。真实跑过一轮和续接（§8.1） |
| Kilo、Cline、Kimi、GitHub Copilot、Hermes、Grok、Antigravity | 版本见 §8.1 | ACP | 使用临时安装的官方 CLI 和本地模型服务完成验证。 |
| Oh My Pi | 19.2.0 | `omp --mode rpc` | 使用临时安装的官方 CLI 和本地模型服务完成验证。 |
| grok、antigravity、commandcode、muse、devin、hermes、harbor | 真实覆盖见 §8.1 | — | 源码、替身进程和实际程序的各自覆盖范围见验收清单。 |
| 这台机器的 npm shim | `claude.cmd`、`opencode.cmd`、`codex.cmd`、`dsh.cmd` 和 `~/.pi/agent/bin/pi.cmd` 已验证直接启动其入口。`~/.local/bin/zcode.cmd` 会被拒绝，可在设置指定 `~/.zcode/cli-bin/zcode.cjs` | 本机检测器验证直接入口返回 ZCode 0.18.0；此前已验证 DSH CLI 经直接入口接到多行提示词（§8.1） |
| glm、mimo | 作为 Claude Code 的配置别名 | Claude Code 的程序 + 各自的端点 | 没有保存这两家的密钥，没有跑过真实的一轮；它们走的是 Claude Code 那一份驱动，在那之上验证过 |

## 7. 没做的（按价值排序）

19 个 CLI 都有驱动并接进了驱动表；原版的 18 个 harness 在插件里都能当 worker、架构师和任务来跑（ZCode 另算，见第 10 条）。还没做的：

1. **真实 DSH 桌面端验证**。正式安装入口、独立桌面和真实 CLI 的覆盖范围分别见 §8.1、§8.2 和 §9。Codex、Pi 与 Oh My Pi 已在正式桌面复验插话顺序。Claude Code、ZCode、Muse 和 OpenCode 已在隔离配置的正式安装版通过同项验收。各驱动的范围见 §9。
2. **提问和图片已经做了，与原版有几处出入**（做法见 §3，验证见 §8.1、§9）：
   - 提问：普通问题走 DSH 卡片。含 `isSecret` 或原生卡片无法限制选择数的一组问题走独立表单。私密字段隐藏选项，多选显示最少和最多选择数，混合请求须答完整组或取消。该表单的答复直接交给正在等待的 CLI，插件不把提交内容记为会话消息。Claude 的 `AskUserQuestion` 依原版谢绝并让它把问题写进回复。
   - 图片：图片来源是 DSH 的附件库，不是原版窗口截的截图，所以图片保留自己的种类（PNG / JPEG / WebP / GIF），原版只收 PNG；上限照原版（4 张、每张 5 MB、共 12 MB）。
   - Claude 这一支（含 GLM / MiMo）的对话回合走流式输入，开场那条 user 消息带图片块，所以这些路由现在声明图片输入。原版持久 worker 的 `Launch.images` 为空，普通派发仍由目标文字和项目图板提供上下文。独立架构师入口可在首轮附参考图。ZCode、Harbor 不收图。
   - Codex 和 Cline 要的是文件路径：Codex 可以直接使用无扩展名的宿主对象。Cline 的 read_files 按后缀选择解码器，已有正确后缀时复用原路径，其余情况写带对应后缀的私有副本。取消、启动失败和正常结束都会清理副本。
   - 真实 DSH 已通过 Codex 问题卡片、Muse 多选表单和 Claude Code 的桌面图片测试。其余 CLI 附件见 §8.1。
3. **对话中途插话**。发送规则按原版协议实现：ACP（`acp.rs:1211-1327`）、Codex（`turn/steer`）、Pi（`steer` 命令）、Muse（`turn/steer`）、ZCode（同一原生会话的下一条提示）、Claude 系列（`steering.rs` 的流式输入状态机）。宿主的插话先进入 inbox。驱动能确认消费位置时，在同一宿主回合分步写入插话，再从原生流继续读回复。其余情况下，宿主在原生流结束后为已交付的输入开一步，绑定用最近 32 个 id 防止重复发送。OpenCode 和 Devin 的即时 ACP 插话按原版的提交时间分步。具体边界和验证范围见第 7 条与 §9。
4. **宿主工具**。团队会话、架构师和使用内置桥的 worker 已接入 ACP、Muse、Codex、Pi / omp。OpenCode、Pi、Codex 已通过实机测试，Kilo、omp、Cline、Kimi、GitHub Copilot CLI、Hermes、Grok、Antigravity 和 Muse 已用真实程序与本地模型服务通过测试。ACP 按 HTTP MCP 能力决定是否注册。Hermes v0.23.4 的原生回包省略整个 MCP 能力字段，但支持 HTTP MCP，已验证其会话启动和恢复使用的注册路径。明确声明 HTTP 不可用时仍拒绝注册。Muse 1.4.25 需要显式申请接入会话 MCP。新建和恢复会话都核对原生确认，然后发送提示。旧版沿用原版的 MSP 配置。Cline 读临时设置文件。用 `agy acp` 启动 Antigravity 时，附带宿主工具的回合加 `--process-per-session`，真实 CLI 才声明并接收 HTTP MCP。ZCode 的 `session/create` 不接此桥，和参考实现一致。Codex 的动态工具随原生线程创建，启用团队之前建立的 Codex 线程需新建才能获得这份目录。
5. **命名连接及 Codex 控制**。
   - 命名连接覆盖程序、参数、配置目录、普通变量和密钥。手动更换或删除连接后，对话、架构师和 worker 在新配置中开启原生会话并交接已有文字历史。旧版架构师 sidecar 只保存了原生 ID，首次更换时仍可以用当前团队资料重新开场。Claude Code 与 Codex 的账号池可在「设置 → 智能体 → 提供方 → 命名连接」启用。接近限额时优先在回合开头换到可用成员。收到结构化限额且回合失败时，迁移原生会话记录并在同一回合续跑。成员排除、限额暂停和解除暂停可单独管理。「添加账号」用独立目录启动原生登录，支持 Claude 验证码和取消。
   - Codex 的 `/compact`、`/review` 和 `/goal` 走原生 app-server 请求。模型弹层有计划协作、快速模式、目标控制与子线程详情。空闲时保存的协作和速度设置在下次回合应用，运行中通过 Codex 确认后保存。子线程详情按 `subagents.ts` 和 `lib.rs::get_subagent` 展示父子关系、任务、回复与工具轨迹，任务与回复可复制。工具与文本按子线程和所属回合归档，较早的调用会按缓存上限裁剪。PandaCode 的完整独立会话入口另外用于 `/btw` 等已经独立创建的会话。
   - 按 `task_controls.rs::fork_codex_task`，Codex 控件可在已完成回合派生原生线程。可见历史使用宿主会话分支。新会话沿用原工作目录、权限、命名连接及 Codex 设置，继承的目标在派生时不启动。分支记录保存新原生 ID 与继承的消息锚点。源码和安装版验收见 §9。
   - 按 `task_controls.rs::{rename_task, archive_codex_task}` 和 `command_operations.rs::mutate_thread`，已绑定的 Codex 会话通过宿主菜单同步改名、归档和恢复。以宿主提交后的用户标题和归档集合为准，每条会话排队处理。待同步状态随插件保存，重试核对线程 ID、连接版本和配置目录，恢复后的首条消息等待原生恢复确认。
6. **启动方式**（§4）：Windows 批处理入口按原版验证运行。插件对明确选择的 `.ps1` 使用 PowerShell 执行。
   - 对照 PandaCode `provider_settings.rs::provider_set_executable`，保存或清除程序覆盖时立即清除受影响的模型目录，重读程序检测结果，并通知 DSH 刷新模型选择器。Claude Code 的程序设置也覆盖 GLM 和 MiMo。真实 Kilo 已通过隔离 HTTP 后端和正式桌面的模型选择器复验。
7. **分步**：外部工具完成后，支持宿主 `agent.inject` 和驱动插话的会话可以结束当前 DSH step，并在同一回合的下一步续读原进程。Codex、Claude 系列、Pi / omp 和 Muse 确认已收到的插话时也可以分步。Codex、ACP、Pi / omp、ZCode 和 Muse 把延后的插话作为下一条原生提示时标记边界，直接用待处理的用户消息启动下一步。并行工具全部结束才分步。会话取消时清理挂起的流。
8. **`src/model-discovery.js` 和原版剩余的出入**（§4.1 末尾）。Devin 的模型发现照原版移植，已用真实 CLI 验证无登录时握手、创建会话和默认模型项。完整目录和各模型的思考档位仍待登录后验收。
9. **Kimi 的模式映射**：Kimi Code 2.7.3 的真实 ACP 日志确认 DSH 的只读、工作区内修改、完全权限分别发送 `plan`、`yolo`、`auto`，与 PandaCode 源码一致。三种模式用同一个普通文件写入请求验证。只读没有写入，另外两种在隔离目录内按预期写入。敏感操作规则仍以 Kimi 自身的权限配置为准。
10. **ZCode 在这台机器上的事实**（2026-11-25 实测，都是环境造成的，不是驱动的问题）：
   - 当前指定 `~/.zcode/cli-bin/zcode.cjs` 后，独立入口返回 `deepseek-flash` 和 `deepseek-v4-pro` 两个模型。`deepseek-flash` 已完成真实 CLI 回合和真实 DSH 桌面会话。桌面内置入口的 Windows 安装将 provider 配置放在 `resources/config/provider`。插件发现内置入口旁没有配置时，向该 CLI 提供安装内的配置文件。使用内置入口和应用自带的 Electron 已通过模型发现、真实回复和同一原生会话续接。
   - 这台机器的 ZCode 把 `plan` **静默当成 `build`**（创建和 `session/setMode` 都是，不报错；`edit / build / yolo / guarded` 才生效）。原版和我们都要求设置的模式被如实应用，所以 DSH 的只读会话在 ZCode 上会立刻以“ZCode did not apply the selected access mode”结束——方向是宁严不松。
   - 0.18 有一轮在模型回答前就失败时，**不发**原版等待的 `turn.completed`，而是 `session/event`（没有类型、带 `error`）加 `state.updated`（`reason: "prompt_failed"`）。照原版写会挂到超时；驱动现在见到这两帧就带着 ZCode 的原话结束（实测 3.7 秒）。
   - 0.18 偶发在创建会话之后立刻回 `-32004 Session runtime is not ready`（它的会话重启了一次）。驱动现在把这种请求存起来，等它报告 ready 或隔半秒再发，最多 30 秒。
10. **路由和原版的出入**（其余都照 `panda_router`、`model_routing.rs`、`architect/routing.rs` 移植，248 条路由和 31 份画像的期望值逐个对上）：
    - `agent_hub_run` 和 `agent_hub_run_parallel` 遵循 `routing.rs::by_default`。路由开启且存在可用的已评级模型时，省略 agent、model 和 provider_id 的 worker 任务会进入路由；`model: "auto"` 也可显式触发。
    - ONNX profiler 不随插件发布，永远走关键词启发式。原版在 x86_64 Windows 上同样如此。
    - 中文关键词是插件加的扩展，原版只有英文。原版按空白分词，中文没有空格，所以中文短句会被判成“需求模糊”，难度混向先验：24 个中文样例里有 4 个比对应的英文样例难度差一档（`test/keyword-router.test.mjs` 里有一条固定这个已知界限的测试）。
    - GLM 和 MiMo 使用各自的原版模型目录参与路由，执行时共用 Claude Code 程序。自动选模要求 Claude Code 可用、计划已启用且已配置密钥，MiMo 还须配置有效集群。
    - 繁体中文关键词没有收录。
11. **每轮结束后检查项目**。开关连接宿主 shell 和会话权限。登记项目及其活动受管工作树可触发检查。插件团队及有队友的 DSH 原生团队跳过检查。DSH 会在队列里保留修复消息五秒，随后发送，期间可用原生控件编辑或删除。桌面验收见 §9。

## 8. 人来验证的清单

当前插件支持、桌面探测、团队名单、权限、原生目标和验证方式见[逐 CLI 覆盖矩阵](./CLI-COVERAGE.md)。

重启 `desktop` profile 后：

1. DSH 的 `/model` 和插件的模型位里出现各 CLI 的分组（「Claude Code」「Codex」「OpenCode」「Pi」…），模型是该 CLI 报告的。
2. 选 Claude Code 的一个模型 → 发一条消息 → 回复由 Claude Code 给出，思考过程和工具卡片显示在对话里；`GET /plugin/dsh-agent-deck/engine` 里 `sessions` 变成 1。
3. 再发一条 → 不重发上一条（CLI 续接它自己的会话）；`engine-sessions.json` 里 `lastMessageId` 跟着走。
4. 点停止 → 回合立刻停，CLI 进程结束，没跑完的工具卡片标成失败。
5. 会话权限切到只读 → CLI 以只读 / 计划模式运行；切到完全访问 → 放开。
6. 中途从 DeepSeek 切到 Claude Code → 第一轮带着之前的对话作为背景。
7. 没选 CLI 的会话一切照旧。
8. 团队弹层：带着已保存的 CLI 架构师切到「使用外部 CLI」→ 对话立刻切到它，composer 的模型位跟着变。
9. 换几种协议各试一轮：**Pi**（RPC）、**Codex**（app-server）、**OpenCode**（ACP）。让它改一个文件：需要批准时，DSH 自己的审批卡片出现。**Claude Code** 的模型也一样：让它跑一条 shell 命令（比如 `node -e "…"`)→ 审批卡片出现，卡片上写着这条命令；点同意 → 它跑出结果，点拒绝 → 它答说命令被拒绝了。
10. 用一个以前“仅检测”的 CLI（比如 Kimi、Cline、Hermes）当 worker 派一个任务，确认它跑起来了。
11. 设置 → 模型路由：切模式、拖最低成功率、「试一试」看选中的模型；让一个模型失败一次，看它出现在「不可用的模型」里，「立即允许」后消失。
12. 团队：「使用单智能体」后名单还在、再打开弹层是保存的配置；设置里的「主导指导」对每个团队生效，团队自己的指导盖过它。
13. 选 **Codex** 的一个模型（或 Muse），验证普通选择题的原生卡片、提交和取消。含私密字段时验证独立密码表单和 Esc 取消，并检查提交内容未写入会话日志。

14. 选 **OpenCode**、**Codex** 或 **Claude Code** 的一个模型，贴一张图问「图里是什么颜色」→ 模型看得见图；贴五张 → 这一轮以「Attach up to 4 images per message」结束，不会悄悄只发文字。ZCode 的模型附图会被 DSH 拒绝（那条路由只声明文字）。
15. **对话中途插话**：选 **Claude Code**、**OpenCode** 或 **Pi** 的模型，发一句「数到十再回答」这样的长问题，在它回答时用「插话发送」（Ctrl/Cmd+Enter）再发一句「先只回答一个词：收到」→ 第二句在**同一轮**里被回答（比如回复里出现“收到”，后面才是原来的答案）；这一轮结束后对话里**不会再多出一轮**问同样的话。用「排队发送」的那条则照常作为下一轮发出。
16. **从桌面端启动 DSH 时找得到 CLI**：如果你的 DSH 不是从终端启动的（开始菜单 / 资源管理器），设置里的 CLI 列表应当仍然列出装在 `%APPDATA%\npm`、`~\.local\bin` 这些地方的 CLI（§4 的查找目录）。
17. **每家 CLI 的设置**（设置 → 提供方 → 最下面的「CLI 程序与环境变量」）：展开 ZCode，填上 `D:\Program Files\Zcode\resources\glm\zcode.cjs` → 保存后这一行写「已指定程序」，检测行显示的就是它；清空 → 回到「自动查找」。给某一家加一个 `HTTPS_PROXY`、关掉「使用全局环境变量」→ 只有这一家的运行、模型发现、版本检测带它（模型发现能连上就说明生效）。填一个非法变量名（如 `1BAD`）→ 页面上出现原版那句话。

### 8.1 验证状态

桌面端之外的真实验证用 `node tools/e2e/engine-turn.mjs <harness> [--model] [--prompt] [--tools] [--image <file>] [--resume] [--sandbox] [--steer [<text>] [--steer-after <ms>]] [--approve]`：真实的 DSH `Session` + 插件的引擎、检测器、包过驱动的 runner、驱动表（和 `src/index.js` 的接法一样），只让一个真实的 CLI 回答一句很短的话。状态文件是脱敏的副本，放在临时目录里；CLI 的历史留在它自己的目录里（任何一次 CLI 运行都会留），每一轮花该 CLI 一次模型调用的钱。`--image` 用附件库的替身把一张图放进消息，所以它验的是引擎和驱动这一段，不是 DSH 自己的附件库。`--steer` 用 inbox 的替身，在回合进行到一半时（默认 4 秒后）排一条插话，再照 DSH 的 loop 那样在这一轮结束后把它领走、再问引擎一次：好的结果是回复里两句话都答了，而那第二次只得到一个 `finish`。`--approve` 让审批的替身一律答“同意一次”，不带它则一律拒绝。

| 验证过 | 怎么验的 |
|---|---|
| 引擎写进 DSH 会话日志的工具事件 | 用本机 DSH 0.2.0-rc.2 的真实 `Session` 实现（`test/engine-dsh-session.test.mjs`） |
| 各家 CLI 的输出格式 | Claude Code、Codex、OpenCode、Pi：读本机已安装程序的文件；Pi 的 RPC 帧读的是它的源码 |
| Pi 1.5.2 的 RPC 握手 + 我们移植的扩展 | 真实握手（不调用模型） |
| OpenCode 1.19.6 的 ACP 握手 | 真实握手，走我们自己的传输层 |
| Codex 0.169.1 的 app-server 握手 | 真实的 `initialize` 和 `model/list`；驱动用到的全部方法名在它的程序文件里都在 |
| **Claude Code：完整的一轮** | 真实一轮：纯文本回 “OK”；让它写一个文件（工具卡片 `write`，文件真的写出来了）；同一会话第二轮答出只在第一轮出现过的数字（续接成功）。这几项在换成流式输入、换成直接启动 `claude.exe` 之后各又跑了一遍 |
| **Claude Code：流式输入上的几样** | 带图：一张纯红的 64×64 PNG，模型答 `Red`（10.1 秒）；插话：ONE 之后在同一轮里答出 TWO，DSH 为那条插话开的 step 只用 2 毫秒就以 `finish` 结束；权限：让它跑 `node -e "…"`，审批替身答同意 → 跑了并答出输出，答拒绝 → 它答“命令被拒绝了，没有输出可报” |
| **GLM 和 MiMo 经 Claude Code 2.1.325** | 启动夹具先核对生产参数的 Z.AI Coding Plan 与 MiMo 新加坡集群端点、默认模型、Haiku 槽位、各自的测试认证和隔离设置，再把测试请求改送本机模拟服务。真实 Claude Code 在两条路由均完成了流式对话、同一个原生会话两轮续接及 PNG 逐字节转发。 |
| **OpenCode（ACP）：完整的一轮** | 真实一轮（要指定一个可用的模型，如 `opencode-go/deepseek-v4.1-flash`）；写文件；续接第二轮；**只读会话**下它进入计划模式、拒绝写文件、没有任何工具卡片 |
| **Pi（RPC）：完整的一轮** | 真实一轮（有用量上报）；写文件（卡片带完整参数）；续接第二轮。换成直接启动 `node.exe … pi-launcher.js` 之后又跑了一遍 |
| **Oh My Pi 19.2.0（RPC）** | 从临时目录启动官方 Windows 二进制。通过模型发现、原生会话续接和宿主工具；隔离 DSH 桌面从「当前对话」选中模型后收到正确回复。模型请求走本地模拟服务。首次模型发现曾达到 PandaCode 同样使用的 15 秒上限，随后握手和目录返回正常。 |
| **DeepSeek Harness（`dsh --profile acp`，ACP）：完整的一轮** | 真实一轮（用该配置档里的 `glm-5.3-flash`）；续接第二轮，会话 id 按 `id#沙箱` 的形式保存 |
| **DeepSeek 切到 Claude Code** | 同一个真实 DSH `Session` 先用 DeepSeek ACP 的 `["glm","glm-5.3-flash"]`，再改选 Claude Code。两轮都是真实 CLI 和上游回复。Claude 获得新的原生会话 ID，并从 DSH 交接的历史答出第一轮的数字。这里验的是引擎换路由，桌面操作另见本节其他记录。 |
| **Kilo Code 7.8.32（ACP）** | 从临时目录启动官方 Windows 二进制。通过模型发现、原生会话续接及宿主工具审批。拒绝时工具未执行，放行时宿主返回的标记出现在回复里。在真实 DSH Session 中用替身审批服务验证等待审批期间取消：回合返回 `aborted`，宿主工具未执行，临时 CLI 无残留进程。Kilo 此时还未发送工具开始事件。隔离 DSH 桌面从「当前对话」选择模型并收到了回复。模型请求走本地模拟服务。另验证了真实 CLI 向模型端点发送 PNG，字节与合成附件一致。 |
| **Kilo Code 7.8.32 任务 worker** | 在临时项目中通过插件正式注册的任务与续接接口启动官方 CLI。任务进入待审查，worker 保持同一个原生会话，第二轮从原生历史答出第一轮的测试数字。模型请求走本地模拟服务。1440 × 1000 的独立浏览器预览使用同一个真实插件后端，通过看板添加任务、选择 Kilo 默认模型并启动，任务自动进入待审查。工作智能体抽屉里追问并收到测试数字，两轮原生会话 ID 一致，随后在任务详情中结算。正式 DSH Electron 又从模型选择器选中真实 Kilo 目录中的本地测试模型，完成相同流程。测试服务确认第二轮请求带有第一轮原生历史。 |
| **Kilo Code 7.8.32 单次和并行派单** | 在隔离项目内，通过插件正式注册的 `agent_hub_run` 和 `agent_hub_run_parallel` 启动真实 CLI。单次任务和两条并行任务都返回各自的标记。并行请求以相反顺序抵达本地模拟模型服务，结果仍按提交顺序返回。 |
| **Cline 3.0.75（ACP）** | 官方 Windows CLI 通过模型发现、原生会话续接和宿主 MCP。独立 DSH 桌面切换命名连接，本地服务验证两套配置各自的测试凭据，也验证命令审批「拒绝」与「允许一次」。模型请求走本地模拟服务。 |
| **Kimi Code 2.7.3（ACP）** | 官方 npm CLI 通过模型发现、原生续接、PNG、宿主 MCP 和插话。插话后宿主下一步只回 `finish`。独立 DSH 桌面通过 `kimi.cmd` 选模并对话，同一会话切到「仅可查看」后拦截写入。模型请求走本地模拟服务。 |
| **GitHub Copilot CLI 1.0.116（ACP）** | 官方 Windows CLI 以 `COPILOT_OFFLINE=true` 和本地模型服务验证模型发现、原生续接、PNG、宿主 MCP 审批及插话去重。相同的写文件请求在只读模式未创建文件，在工作区模式写入成功。独立 DSH 桌面选模后，在同一会话切到「仅可查看」，本地服务和文件检查确认写入已被拦截。 |
| **Hermes Agent v0.23.4（ACP）** | 以官方发布源码构建 Windows CLI。分别用 `hermes acp` 和 `hermes-acp.exe` 验证模型发现和同一个原生会话两轮续接，宿主 MCP 经 Hermes 的工具搜索、参数查询和调用返回测试标记。独立 DSH 桌面从模型弹层选中自定义端点并收到回复。模型请求走本地模拟服务。 |
| **外部架构师（Hermes、Kilo）** | 通过插件正式注册的 `agent_hub_architect_start` 启动临时目录里的真实 CLI。Hermes 从宿主目录搜索、查询并实际调用 `agent_hub_worker_list`，返回空工作智能体列表，插件记录成功调用。Kilo 向模型公开了同一宿主工具，工具申请在无人审批时被拒绝。模型请求走本地模拟服务。 |
| **Grok Build 1.0.92（ACP）** | 用签名有效的官方 Windows CLI 验证了四项模型目录、原生续接、宿主 MCP 搜索与授权调用。相同的写文件请求在只读模式导致回合取消且未生成文件，在工作区模式写入成功。独立 DSH 桌面选中隔离配置的自定义模型并显示回复。模型请求走本地模拟服务。 |
| **Muse Code 1.4.25（MSP）** | 用通过 Meta 清单校验和签名验证的 Windows CLI 验证启动、模型发现、登录提示、原生续接和宿主 MCP 审批。原生恢复后按该回合的端点重新接入工具。官方 SDK 示例格式的测试目录包含两个可见模型和一个隐藏模型，桌面只显示默认项与两个可见模型，选择 Muse Spark 1.3 后收到回复。插话进入当轮，宿主后续 step 只回 `finish`。本地模型服务收到与附件逐字节一致的 PNG。独立 DSH 桌面选择 Muse 后，真实 MSP 多选请求在零项或一项时禁止提交、选两项后禁选第三项并回传两个答案，另一个会话验证 Esc 取消。模型请求走本地模拟服务。 |
| **Antigravity CLI 1.5.17（ACP）** | 用签名有效的官方 Windows `agy.exe` 验证九项模型目录、原生续接、PNG 逐字节转发和宿主 MCP 经审批执行。独立 DSH 桌面显示九项模型，选择默认项后收到回复。测试用官方 Gemini 自定义端点配置接入本地模拟服务。未配置凭据时，原生 `session/new` 和插件均提示登录。 |
| **OpenCode（ACP）：带图片的一轮** | 真实一轮（`--image`）：一张上红下蓝的 64×64 PNG，模型答 `red, blue`（9.0 秒）。这一跑还抓到一个只在真实附件库上出现的问题（它给的是普通 `Uint8Array`，没有 Buffer 的 `.equals`），已修并补了测试 |
| **对话中途插话：不重复发送** | OpenCode、Pi、Claude Code 各真实跑了一遍 `--steer`（见上）；在工具运行中插话（OpenCode，工具被批准后）→ 回答里带着插话的内容，那个 step 2 毫秒结束 |
| **Codex 上的插话** | 真实 CLI 在当轮返回插话指定的文本。随后 DSH 为该消息开启的 step 在 2 毫秒内结束，未再次请求 CLI |
| **npm shim 的直接启动** | 本机 Claude Code、Codex、OpenCode、Pi、DSH 的已验证入口可运行。ZCode 批处理启动器被拒绝；指定实际 Node 入口后，版本检测返回 0.18.0。DSH 的多行提示词保留换行 |
| 提问和图片的映射 | `test/host-questions.test.mjs`、`test/images.test.mjs`：原版 `host_inputs.rs` 和 `attachments.rs` 的测试逐条改写，期望值取自 Rust 源码和 `@deepseek-ai/dsh-user-questions`、`dsh-attachment` 的类型与服务实现；接进引擎和 Codex / Muse 的那一层在 `test/engine.test.mjs`、`test/harness-drivers-codex.test.mjs`、`test/muse-driver.test.mjs` |
| DeepSeek 会话 id 的 `#沙箱` 续接规则 | 读 `acp.rs:282`、`:360` 时发现我们没接上，已补（`test/acp-driver.test.mjs`） |
| Claude 的流式输入、插话和权限 | `test/claude-driver.test.mjs`：原版 `steering.rs`、`claude_stream_tests.rs` 的测试和录下的帧，加上 `can_use_tool` 的几种应答；`test/plan-reads.test.mjs` 是原版 `plan_reads.rs` 的四组测试 |
| 程序的查找与启动 | `test/launch.test.mjs`：原版 `launch.rs` 的测试在一页文件表上逐条改写（查找目录、版本管理器、npm 全局目录、随应用打包的 CLI、Electron 运行时、各种 shim），外加一项读真实磁盘的；`test/runner.test.mjs`、`test/jsonrpc-stdio.test.mjs`、`test/line-process.test.mjs` 里是启动这一侧的几条 |
| **Devin CLI 3000.14.30821（ACP）** | 官方签名的 Windows CLI 已通过 `initialize`、`session/new` 和默认模型目录。无登录的原生 `session/prompt` 返回 `-32000`，DSH 显示登录指引。多模型及各思考档位继续由协议替身覆盖。 |
| ZCode 0.18.0 的真实帧 | 创建会话、模式切换、失败路径都抓了真实的帧（见 §7 第 10 条） |
| **ZCode 0.18.0 桌面内置 CLI** | 插件通过应用自己的 Electron 启动 `resources/glm/zcode.cjs`，返回 `deepseek-flash` 与 `deepseek-v4-pro`。用 `deepseek-flash` 完成两轮真实推理，原生会话 ID 一致，第二轮答出第一轮的数字。隔离数据目录也能正常打开和关闭探测会话，只返回默认项。 |
| 各协议驱动的回合逻辑 | 协议回归基于 PandaCode Rust 源码和上游原生帧（夹具逐条注明出处） |
| 关键词路由、模型分级、模型健康度 | 原版的测试逐条抄成 JS（`test/keyword-router.test.mjs`、`test/model-tiers.test.mjs`、`test/model-health.test.mjs`），期望值取自原版的 `parity.json` 和 Rust 测试 |

| 没验证 | 原因 |
|---|---|
| **GLM / MiMo 上游账号推理** | 真实 Claude Code 的本地链路已验证。厂商推理需要各自有效的专用凭据，MiMo 还需有效集群。 |
| **Devin 登录后的模型目录、推理及桌面** | 无登录的真实 CLI 只返回默认项，并在发送提示时要求登录。 |
| **Command Code 1.93.3 的商业账号** | 官方 npm CLI 已在临时目录启动。正式桌面曾用隔离的合成凭据读取原生 ACP 目录并完成本地模型回合。无密钥的官方本地模式在创建 ACP 会话时要求登录，商业账号和上游推理仍待验。隔离桌面中的真实 CLI 两轮使用同一原生会话，第二轮保留首轮用户文字、图片及助手回复；单次批准只读宿主工具后，模型收到的图板 ID 和名称与项目记录一致（`dsh-command-code-host-resume-desktop-0207YD`）。 |
| Kilo Code / Oh My Pi / Cline / Kimi Code / GitHub Copilot CLI / Hermes / Grok / Muse / Antigravity 的真实模型供应商 | 已用官方 Windows CLI 和本地模拟模型验证协议、续接与桌面交互。各 CLI 的宿主工具覆盖见上表。上游供应商的推理仍需各自账号。 |
| `ds` 这个提供方的 DeepSeek 模型 | 该配置档里 `ds` 的卡密过期了（`403 卡密已过期`）；同一配置档里的 glm 模型能跑 |
| **Claude Code / Codex 商业账号的实际限额触发与恢复** | Codex 的只读额度卡有真实订阅账号证据。限额事件、切换连接及续接采用替身协议、临时账号或回环 429，真实触发需要可达限额的商业账号池。见 §9。 |
| **Harbor Agent 程序及回合** | 目前仅接入探测，本机未发现可运行程序。 |
| **图像的上游验收边界** | OpenCode、Claude Code、Codex、Pi 已验收图片输入。Kilo、Kimi、GitHub Copilot、Muse、Antigravity、Oh My Pi、Cline、Grok、Hermes 和 Command Code 的真实 CLI 已将 PNG 送至本地模型服务。Devin 登录后的具体模型是否能接收图片仍待验证。 |
| 其他未安装 CLI 上的宿主工具和桌面测试 | 已接入可测的协议路径。各 CLI 的实际能力与本机可用性仍需按 §8 验证 |

### 8.2 桌面验收记录

§8.1 和 §9 中的独立桌面指真实 DSH Electron 进程。下表单独标明本地模拟模型服务、替身协议、浏览器预览与正式安装入口的验证范围。

| §8 项 | 已验证 | 待复验 |
|---|---|---|
| 1 模型目录 | 正式桌面的插件模型弹层报告 308 个模型、16 个框架。正式宿主 `/model` 已从 DeepSeek、OpenCode、Pi 和 Codex 分组选中模型并完成真实回合，也按模型名选中 ZCode 的 `deepseek-flash` 与 Oh My Pi 的本地测试模型。隔离安装版从宿主选模界面完成 Claude Code、Muse、Kilo、Kimi、GitHub Copilot、Grok、Cline、Antigravity、Command Code、GLM、MiMo 和 Hermes 的本地模型回合，核对了持久化模型与原生会话绑定。Devin 通过 Default 选择及选择事件持久化。 | Harbor 仅检测，本机无程序。Hermes 早期偶发超时原因待确认。上游账号前置条件见 §9。 |
| 2 Claude 回复 | 正式桌面新会话选择 Claude Haiku 5.5 后收到真实回复，持久引擎记录 Claude 绑定。运行中显示思考与 Bash 卡片，停止后可展开查看失败状态。独立桌面另验证了真实 Claude 的命令审批。 | 已验证正式入口的回复、思考与工具卡片。 |
| 3 续接 | 正式桌面第二轮答出仅第一轮输入的数字。`engine-sessions.json` 保持一个绑定及同一 `cliSessionId`，`lastMessageId` 更新。从应用菜单完全退出后，使用正式入口重开，桌面恢复原 DSH 会话，第三轮又正确答出测试数字的后三位。Claude 原生会话 ID 一致，日志里三条提示各出现一次。 | 已验证这条 Claude 续接路径。 |
| 4 停止 | 正式桌面在真实 Claude 的 Bash 命令运行中点击停止。Claude、Bash、Node 共五个进程在定时命令到期前都已退出。界面显示「已停止」与失败工具卡片。DSH 日志核对原工具调用 ID 对应失败结果，回合为 `aborted`。 | 已验证正式入口的 Claude 停止与进程退出。 |
| 5 权限 | 正式桌面在同一 Claude Opus 原生会话先选「仅可查看」，CLI 进入计划模式并拒绝写入，确认临时文件不存在。切回「完全权限」后重发同一请求，真实 Claude 写入，核对了文件内容。独立桌面另验证 Kimi、Copilot、ZCode 的只读限制和真实 OpenCode 的计划模式。 | 已验证正式入口的 Claude 权限切换。 |
| 6 DeepSeek → Claude | 正式桌面在同一 DSH 会话从 DeepSeek ACP 切到 Claude Haiku 5.5。Claude 答出仅出现在前一轮的测试数字，两条原生会话 ID 不同，Claude 原生日志只收到一次带前两轮历史的首条请求。 | 已验证。 |
| 7 宿主默认路由 | 正式桌面在新会话选择 DSH 宿主的 `glm/glm-5.3-flash` 完成一轮。会话日志确认回复来自 `glm`，该会话未建立外部 CLI 绑定。 | 已验证。 |
| 8 切换外部领队 | 正式桌面将当前会话切到已保存的外部领队，Claude Opus 实际回复。DSH 消息来源和原生会话绑定均确认选中了 `agent-hub:claude` 的 `opus`。 | 已验证。 |
| 9 审批 | 正式桌面的真实 Claude、OpenCode ACP、Pi RPC 和 Codex app-server 均显示命令审批卡片，已实测「拒绝」与「允许一次」。OpenCode、Pi 和 Codex 的文件验收确认拒绝后无文件，允许后内容正确。Claude 和 Pi 的原生日志也核对了调用与结果的数量。 | 已验证这四个正式桌面入口。 |
| 10 新增 worker | 正式 DSH Electron 的插件看板用真实 Kilo 7.8.32 与本地模拟模型服务完成选模、新建、启动、待审查、原生追问和结算；同一看板流程也已用真实 Claude 验收。 | 已验证。 |
| 11 路由和健康 | 正式桌面验证切换最便宜模式、保存阈值与本地预览。由真实 Kilo worker 触发单模型冷却，再从该模型行解除。插件通过真实 Codex 和本地模拟模型，验证预览及自动派单跳过冷却模型、解除后恢复首选。 | 正式入口已通过。 |
| 12 团队名单和指导 | 正式桌面切到单智能体后，重新打开团队配置仍显示原领队和名单。在同一个真实 Claude Opus 原生会话里，验证了全局指导、团队覆盖、清空覆盖后回退到全局指导，以及清空全局指导。验收后恢复原配置。 | 已验证。 |
| 13 提问 | 正式桌面的真实 Codex 普通问题可提交非默认选项或关闭。正式桌面另用真实 Codex 0.169.1、本地模拟模型和独立命名连接验证私密字段遮罩、提交、Esc 取消。DSH 的压缩会话日志无两组合成值，Codex 自己的 rollout 保留已提交的值。独立桌面用真实 Muse 验证多选，并用替身 Codex 覆盖混合表单。 | 已通过（私密测试使用合成值）。 |
| 14 附件 | 独立桌面验证 Claude、Codex、OpenCode 的真实 PNG 输入及 Codex 五张上限。宿主 0.2.0-rc.2 的真实会话控制器配合当前插件，验证 ZCode、Harbor 的普通发送和插话均拒绝 PNG，拒绝发生在附件入库及消息排队前。 | 正式桌面已验证 ZCode 拒绝发送 PNG，并保留草稿、提示切换模型。 |
| 15 插话与排队 | 正式桌面验证 Codex、Pi 和 Oh My Pi 的插话与排队。正式安装版的隔离桌面用真实 Claude Code、ZCode、Muse、OpenCode 和本地端点验证 Ctrl+Enter 插话、Enter 排队及回复顺序。Windows Recovery 补验使用复制快捷方式的目标和隔离参数，由 CreateProcess 启动正式桌面。真实 Claude Code 2.1.325 经回环 Anthropic SSE，用 CDP 键盘验证三条主输入各一次。过程和日志证据见 §9。 | 此场景的 Explorer 双击路径及商业端点未覆盖。 |
| 16 非终端启动检测 | 从 Windows 注册的正式安装入口启动 DSH 后，设置刷新显示 Claude Code 2.1.325、Codex 0.169.1、OpenCode 1.19.6、Pi 1.5.2、DeepSeek 0.2.0-rc.2。限制 PATH 的插件路由测试及用户目录回退回归见 §9。 | 已验证非终端启动。 |
| 17 CLI 程序与环境变量 | 正式桌面验证 ZCode 程序覆盖与清除、变量校验、专属变量保存与移除、切换全局继承。实际回合使用指定的 0.18.0 程序。隔离 HTTP 路由、真实 DSH 会话循环和真实 Codex 验证版本探测、模型发现与新一轮运行都应用保存的专属变量，另一 harness 的版本探测保持隔离。 | 正式桌面用真实 Kilo 复验路径变化刷新选择器、变量校验失败后保留专属表单草稿。全局表单在独立预览复验。 |

本次使用 Windows 注册的 DeepSeek Harness 可执行程序启动正式桌面。启动后窗口延迟出现，随后通过系统进程归属和应用画面确认窗口身份。桌面配置链接本地插件。上述正式桌面检查在新会话中完成。

正式 DSH Electron 已验收内嵌领队的后台审查恢复。新建测试会话中的真实 Claude Haiku 5.5 领队经宿主工具以 `wait:false` 向隔离目录派出两名真实 Claude worker。领队原回合已完成，快 worker 已完成，慢 worker 仍在运行。正式桌面完全退出后，宿主日志中的审查入队和消费计数均为零，批次仍在磁盘。重开应用后，无需手动发消息，原会话用同一个原生 CLI 会话接收一条审查，包含快 worker 的实际结果及慢 worker 的停止状态。再次退出、重开后，待恢复批次已清除。解压后的 DSH 持久会话日志显示同一消息 ID 仅入队一次、消费一次，审查回合仅有一条回复。追问复用同一个 Claude 会话并答出已完成 worker 的结果标记。另一个在退出前已审查的单 worker 批次也通过同样的入队与消费去重检查。独立架构师、直接 worker 的恢复证据见 §9。

独立架构师的紧急消息恢复也已在隔离的正式安装版 DSH Desktop 0.2.1-rc.5 验证。真实 Claude Code 连接本地模拟模型，通过面板使用的 `POST /plugin/dsh-agent-deck/architect/start` 发起和恢复。这是早期的路由验收。后续正式桌面已点击「继续上次运行」，并验证按运行 ID 调用 `/architect/resume`，见 §9 的可视按钮记录。完整退出后重开，在原生会话中先确认一封紧急消息、再审查一次结算。重复发送与再次提交均未产生重复回执或审查。配置隔离和日志核对见 §9。

## 9. 2026-11-26 本轮验证

- **团队改动的桌面操作**。在正式安装版 Electron 的隔离配置中，用已保存的宿主及 worker 快照验收「团队改动」面板。面板能显示 worker 名称、两个文件、增删行，点击第二个文件能读到它自己的补丁。[桌面截图](turn-changes.png)
- **真实 Codex 写入**。同一安装版另开项目和会话，使用本机 Codex CLI 及确定性本地 Responses 端点。CLI 先调用 `pandacode_track_files` 的 `begin`，用原生 `apply_patch` 修改 `tracked.txt`，再用同一捕获 ID 调用 `complete`。宿主记录 `turn/end=completed` 后，HTTP 文件清单返回当前会话、`modified`、+1/−1；按文件查询得到完整的 `-before-real-cli` 和 `+after-real-cli`。此次在隔离配置的「完全权限」模式通过。Windows 默认「工作区内修改」模式已在原生 RPC 层看到宿主返回一次性批准（`decision: accept`），随后 Codex 文件助手等待超时。绕开 Electron 和插件，单独运行同版 `codex sandbox -P :workspace` 写入隔离项目也未完成；把 `CODEX_HOME` 移出临时目录仍可复现。默认模式尚待同机 Windows 沙箱恢复后完整复验。

- 深色桌面模型选择器中，Pi 实时目录显示本机配置的 GLM-5.3 Flash 和 DeepSeek V4.1 Flash，另有「默认」选项。核对当前模型的勾选标记及七档推理强度时未发起推理请求。Pi 查询会复核 Anthropic 中转配置与模型端点不匹配的条目。[桌面截图](picker-pi-dark.png)
- Codex 项目技能在隔离的正式 Electron 和真实 CLI 中完成验收。`/recipes check native-skill` 按项目路径调用 `skills/list`，未发送模型请求。`/recipes run native-skill` 的 `turn/start` 同时包含项目 `SKILL.md` 的原生 skill 输入和用户参数。本地 Responses 端点收到一次请求，包含技能正文与参数，回合正常结束（`dsh-codex-skill-desktop-QciiXk/proof.json`）。

- **会话浮层的玻璃材质**。模型选择器、会话弹层和团队对话框共用半透明背景、柔化和边缘高光。安装版 Electron 在浅色桌面打开模型选择器，核对面板完整位于视口内；模拟减少透明度时，同一面板切成不透明底色并关闭模糊，Escape 可关闭。截图与计算样式保存在 `dsh-glass-picker-desktop-UirfYO/{picker.png,proof.json}`。 隔离安装版 Electron 模拟系统深色偏好后，宿主切换至深色主题。模型选择器与团队对话框均显示深色半透明底和浅色正文，减少透明度时采用不透明 #222，Escape 可关闭。团队设置的工作智能体模型按钮已修正缩进后右边缘溢出，并在桌面逐行核对边界。深色两组截图及计算样式见 `dsh-glass-dark-desktop-Se45Ea/{picker.png,team.png,proof.json}`。

- 独立 DSH Electron 实例加载本地插件，修复了团队按钮与右侧栏争用单占位的问题。团队按钮移到官方 `conversation.session.header.utilities` 列表插槽。真实会话验证了 CLI 模型分组、Claude Code 回答与续接、命令审批、PNG 附件、停止生成、插话在当轮被接收，以及设置页保存和对话选择命名连接。Codex 计划协作设置生效后，问题卡片显示两项并正确回传选择。
- `tools/e2e/engine-turn.mjs <harness> --host-tool` 给独立 DSH Session 提供单个验证工具。真实 Pi、OpenCode、Codex 都返回了工具标记，且会话日志中有 `tool/call` / `tool/result`。OpenCode 覆盖拒绝和放行两条审批路径。
- 本机 Codex 0.171.0-alpha.13 已通过真实推理、动态工具、自定义原生 `/review` 和带预算的 `/goal`。桌面模型弹层触发原生 `/compact`，会话显示本轮完成。假 app-server 另覆盖服务档位、实时协作切换及子线程。桌面尺寸预览验证了命名连接保存和密钥遮盖。
- 按 `providers.rs::codex_prompt`，审查入口留空时发送 `uncommittedChanges`，填写说明时发送 `custom`，保留说明内的换行。临时 Git 工作区中，真实 Codex 0.171.0-alpha.13 完成两类 `review/start`，均为 `inline`，未发送普通 `turn/start`。1440 × 1000 的预览用替身路由验证了两种入口及多行说明。回归测试还验证了带截图的原生命令与带参数的 `/compact` 会在读取附件或启动 CLI 前返回错误。
- Windows 安装版搭配真实 Codex 0.169.1、本地 Responses 端点和隔离 Git 项目，从模型控件分别提交空白说明和两行自定义说明。同一原生线程各收到一次 `review/start`，分别为 `uncommittedChanges` 和 `custom`，均为 `inline`。本地端点收到完整换行，桌面显示两次结果。审查阶段普通 `turn/start` 为零。见 `dsh-codex-native-review-desktop-LAEX36/report.json`。
- 输入框 `/compact` 按 `providers.rs::codex_prompt` 接入 Codex 会话范围，和模型控件共用原生压缩。Windows 安装版搭配真实 Codex 0.169.1 和本地模型端点验证，两条入口在同一原生线程各发出一次 `thread/compact/start`，普通 `turn/start` 为零。切回内置 DeepSeek 后由 DSH 写入压缩检查点，摘要随宿主最近已完成回合的模型选择。见 `dsh-codex-compact-desktop-xQWjRb/report.json`。
- `/compact` 入队后切换框架时，引擎在派发前按宿主当前步骤确认命令归属。回归覆盖切到内置 DeepSeek、切到 Pi、同一步骤混入普通消息，以及随后用内置模型和 Codex 继续对话。Windows 安装版用新版引擎复验两个原生入口及切回 DSH 后的宿主检查点，见 `dsh-codex-compact-desktop-0ekraR/report.json`。
- 模型面板排队的 `/review` 和空闲 `/goal` 操作沿用同一宿主步骤保护。回归覆盖排队后切到宿主模型、混入普通消息、拦截期间零推理，以及继续发送正常消息。运行中的目标控制仍使用已有原生实时请求。新版安装包在 Windows 使用真实 Codex 复验，空白说明与双行自定义说明分别在同一原生线程发出一次 `review/start`，审查阶段零普通 `turn/start`。见 `dsh-codex-native-review-desktop-d4dnql/report.json`。
- 按 `task_controls.rs::preference_gate`，同一会话的 Codex 计划协作和速度设置依请求顺序等待 CLI 确认并保存。不同会话可以各自保存。回归测试延迟第一条确认，验证了第二条设置等待，以及连接或模型更换后旧确认返回冲突且不会覆盖当前设置。模型比较使用 DSH 的当前选择，包含提供方、模型及推理档位。真实 DSH Session 配合替身确认还验证了等待期间只切换推理档位也会返回冲突。
- 按 `command_operations.rs::fast_service_tier`，空闲会话启用快速模式前，插件使用当前会话的 Codex 连接和工作目录查询原生模型目录，按 `isDefault` 解析默认模型并支持分页。只有目录声明快速档位才会保存。用真实 Codex 0.171.0-alpha.13 验证默认项与 `gpt-6.2-sol` 支持快速档位，设置路由能保存、关闭，并拒绝目录中不存在的模型。已列出但不支持快速档位的模型由替身目录覆盖。1440 × 1000 的浏览器预览用替身路由确认，拒绝时设置页显示原因且开关保持关闭，保存成功后开关选中并清除旧错误。
- 按 `task_controls.rs::set_task_preference` 和 `command_operations.rs::resolved_model`，空闲时开启或关闭计划协作均先核对当前连接的模型目录。真实 DSH Session 与 Codex 0.171.0-alpha.13 验证默认项解析为 `gpt-6.2-sol`，目录缺少当前选择时不改已有设置，恢复有效选择后可关闭。真实 app-server 在 `turn/start` 前确认了 `thread/settings/update`，两条请求都使用实际模型和同一协作设置。
- 按 `task_controls.rs::task_goal` 与 `providers/goals.rs::goal_control`，运行中的 Codex 线程接受原生读取、保存、暂停、继续和清除。真实 Codex 0.171.0-alpha.13 验证了普通回合内读取空目标、设置带预算的目标、刷新和清除。只有清除发送了 `turn/interrupt`。协议回归覆盖暂停、继续以及只读取已存活跃目标时立即返回。1440 × 1000 的预览用替身路由验证了字段预填、预算受限时继续、刷新保留草稿、保存预算及清除后重置表单。
- 按 `command_operations.rs::read_goal`，空闲会话的「刷新状态」通过独立 app-server 直接读取当前连接的原生目标。真实 Codex 0.171.0-alpha.13 只收到 `initialize`、`initialized` 和 `thread/goal/get`，将缓存中的活跃状态更新为暂停，真实 DSH Session 没有新增事件。回归覆盖线程校验、读取期间切换提供方和转从已启动的实时线程读取。1440 × 1000 预览用替身路由验证空闲点击刷新后显示暂停并启用继续按钮。
- 用真实 Codex 0.171.0-alpha.13 和 `gpt-6.2-sol` 在只读会话中启动一个原生子线程。父线程等待并引用子线程的测试答案。重新读取会话文件后，插件的子线程列表和详情路由仍返回对应父线程、完成状态和原始答案。该版以 `subAgentActivity` 报告委派，帧里没有任务描述，原版也只在协议提供描述时显示。另按 `subagent_state.rs::finish` 补齐结算：父回合完成或取消时，未结束的子线程标记为停止；父回合失败时标为失败。未返回结果的子线程工具均标为失败。状态写入会话文件，回归测试验证了重载后的结果。
- 按 `subagents.ts::agentName`，Codex 子线程缺少名称、名称是路径或仅为 `agent`/`subagent` 时显示 `#序号`，并在列表、详情及嵌套线程的父级标注中复用。同一会话的序号写入会话文件，刷新导致列表重新排序时仍保持一致。1440 × 1000 的浏览器预览用替身路由验证了打开详情、返回、刷新和父级标注。
- 对照 `subagents.ts`，子线程列表显示父线程，详情在等待首次回复和结束后没有回复时分别提示。正式安装版 Electron 的独立配置使用替身子线程查询响应，验证两个子线程分别打开并返回后，键盘焦点回到刚查看的行（`dsh-subthread-list-desktop-SibkwK/proof.json`）。
- **原生创建 Codex 子线程**（`dsh-native-child-desktop-DserlK/proof.json`）。隔离安装版 Electron 与真实 Codex 0.169.1 启用 multi_agent_v2，本地 Responses 端点返回一次 collaboration.spawn_agent 调用，并给子线程返回固定文本。桌面打开实际产生的子线程，显示「#1」「已完成」及完整回复；回合结束后 `engine-sessions.json` 中的子线程 ID、父线程 ID、状态与回复均已核对。另一次协议观测确认该版本的 subAgentActivity 只给 agentPath，未提供分配文本或昵称，按原版 `providers/subagents.rs` 使用编号。该场景验证真实 CLI 调用与宿主归档，模型输出由本地端点给定。
- **原生子线程的工具审批与归档**（`dsh-child-tool-desktop-FlxZtl/proof.json`）。在隔离安装版 Electron 中，用本地 Responses 端点和 gpt-5.4 工具格式驱动真实 Codex 创建子线程。子线程请求执行只输出标记的 PowerShell 命令，宿主显示命令并等待审批；点击「允许一次」后，子线程收到输出 `CHILD_TRACE_82`。桌面展开「Bash · 已完成」可见命令、工作目录、退出码 0 和输出。持久化记录中的工具输入、输出及最终回复均属于该子线程，父线程 ID 与当前会话一致。
- **拒绝后再次调用**。在安装版 Electron 拒绝真实 Codex 子线程的命令后，CLI 返回 `rejected by user`，桌面显示「Bash · 失败」，该工具的持久化输出为空（`dsh-child-denial-desktop-uQNool/proof.json`）。另一次独立验收在同一子线程重试完全相同的命令，再次出现审批，点击「允许一次」才产生输出 `CHILD_TRACE_82`。两次调用以不同工具 ID 归档，失败记录和成功输出均在桌面可见（`dsh-child-retry-desktop-IOvlWT/proof.json`）。模型输出由本地 Responses 端点提供。
- 子线程用协议帧检验命令输出增量、跨回合工具 ID 隔离和日志重载。独立的真实 DSH 桌面实例从测试数据打开子线程详情，验收输入、结果、父子关系和复制，并确认重启恢复对话后模型弹层可用。模型弹层通过宿主 `remote.session` 解析会话的模型目录。
- 命名连接账号池参照 PandaCode 的 `account_pool.rs`、`providers/pool.rs` 和 `providers/limits.rs`。隔离协议与文件测试覆盖结构化限额、成员去重与排除、迁移失败保留原账号、Claude 附带文件、Codex 双向换号及重载限额。独立 DSH 桌面用两套临时账号和替身 Codex 验证了仅由 `turn/completed` 报出限额时的同回合换号。原生会话文件已迁移，备用登录文件内容未变，宿主日志记录一个回合和一条手动提示，重新启动后仍由备用账号续接。真实账号额度触发仍待验收。
- 独立 DSH 桌面用替身 Codex 验证了手动切换命名连接后触发限额的续接。新的原生线程先收到文字历史，备用账号接着恢复该线程并收到续接提示。第一条插话已由 Codex 回显确认，迁移后没有重发；第二条尚未确认，同一个备用进程在后续原生回合收到它，DSH 未再次启动 CLI。测试逐字节比对了两份原生记录。
- 更换 harness 或命名连接时，按 PandaCode `context_recovery.rs` 交接至多 200 条、64 KiB 的历史 JSON。引擎使用 DSH 的消息投影，沿宿主压缩检查点找回原文，并保留显式替换后的版本。无法定位当前请求在会话日志中的位置时，使用宿主提供的模型输入。新原生会话失败或取消时保留恢复状态，下一条请求再交接。真实 DSH `Session` 测试覆盖嵌套压缩与显式替换。独立 DSH 桌面先执行宿主 `/compact`，再切换命名连接。持久会话日志与替身 Codex 的请求逐字节相符，确认还原了已被压缩的 115 行代码。
- 架构师和 worker 的账号池与对话引擎遵循同一条原生续接规则。换连接交接历史时遇到用量上限，已产生的新原生线程迁移给备用账号后只发送续接提示。worker 回归用例逐次检查了提示、原生 ID、配置目录和迁移文件。
- Cline 模型发现和对话启动使用生效的配置路径。凭据读取支持 `CLINE_DATA_DIR`、`CLINE_DIR` 和 `CLINE_PROVIDER_SETTINGS_PATH`，保留 PandaCode 的文件回退顺序与显式 `CLINE_API_KEY` 优先级。桌面测试在同一会话切换默认和命名配置，独立模型端点核验两份测试认证，Cline 通过临时 MCP 设置调用宿主工具。
- Kimi Code 的安装提示和 npm 源指向官方 `@moonshot-ai/kimi-code`。Windows 解析 npm 的 `kimi.cmd` 时验证包声明的入口，再直接交给 Node。npm 更新在执行安装命令前核对全局前缀是否拥有选中的 Kimi 入口，避免修改另一套安装。更新命令与拒绝路径用隔离包布局测试。
- 隔离测试通过正常 worker 和架构师入口触发限额。Claude worker 用原权限和参数在同一原生会话续跑，旧 worker 可迁入默认账号目录。Codex 架构师重建后继续复用已切换账号和原生会话。迁移不复制登录文件。
- 命名连接直接登录参照 `account_sign_in.rs`、`connections.ts`。隔离路由测试覆盖 Claude 单行验证码、Codex 取消、默认配置隔离和登录状态刷新。真实 DSH 桌面通过模拟 Claude CLI 点验添加账号、提交验证码、账号池状态刷新及取消。
- 删除连接参照 `connections.rs::fresh_context` 和 `context_recovery.rs`。隔离测试覆盖架构师、worker、失败后继续恢复以及回到默认配置时拒绝旧原生线程。真实 DSH 桌面删除了测试连接，Codex 清掉旧计划设置，使用不同的原生线程从交接历史正确答出测试标记。
- 真实 Codex 0.171.0-alpha.13 和 Pi 1.5.2 都识别了测试 PNG 的颜色。真实 DSH 桌面的 Codex 会话把工具调用和结果写在第 1 步，最终回复写在同一回合第 2 步。隔离测试用真实 DSH Session 验证分步、迟到的插话、最终用量与取消。另用替身 CLI 在 `tool/call` 写入后中断，真实 Session 记录了对应的失败结果及取消原因。
- 两个派单工具的替身测试验证默认路由、显式选择、开关和一次性账号池绑定回收。
- 私密提问依据 `providers/host_inputs.rs` 与 `agent-input.ts`。真实 DSH 桌面用模拟 Codex app-server 验证混合问题、密码字段、提交和 Esc 取消，确认测试答案未进入压缩会话日志。
- 真实 DSH 桌面指定 ZCode 的 Node 入口后显示版本 0.18.0，验证清除覆盖、CLI 专属变量、关闭全局变量继承和拒绝非法变量名。模型发现已使用保存的可执行入口，且换路径后改用新入口刷新目录。真实桌面的模型选择器显示两个 ZCode 模型，并用 `deepseek-flash` 答复。真实 CLI 在同一个原生会话续接并读到前文，插话对应的后续 DSH step 直接结束。在只读模式下，ZCode 未应用计划模式，引擎在推理前拒绝。
- 按 PandaCode `providers/launch.rs::search_directories` 修复设置页检测器只扫描进程 PATH 的问题。将检测环境的 PATH 限为 Windows `System32` 后，正式提供方路由仍报告 Claude Code、Codex、DeepSeek、OpenCode 均已安装并返回各自的真实版本。回归测试还验证了用户目录下 `.local/bin` 的回退。此项复验直接调用插件路由，开始菜单启动待验。
- 按 `providers/launch.rs::find_in_directories` 对齐多个安装的查找优先级。调换本机 Codex 的 npm shim 与临时目录中的官方二进制在 PATH 上的位置后，两次检测都与实际启动选中同一入口，并读取到版本 0.169.1。
- 独立 DSH 桌面验证了启用外部 CLI 时切到已保存的主导模型、切回单智能体后保留名单。用模拟 Codex 验证团队指导覆盖全局指导、全局指导回退和一次 worker 失败进入冷却，并从路由页面解除冷却、试用最便宜模式和最低成功率设置。
- 真实 DSH 附件库通过文件选择器将 PNG 交给 Codex 和 OpenCode，两者都答出了颜色。Codex 路由在桌面收到五张图时显示四张上限错误。
- 独立 DSH 桌面验证了开启「关闭智能体遥测」、重启后恢复开启状态、展开各 CLI 的覆盖范围，以及关闭后恢复默认。Codex 0.169.1 接受原版两个覆盖并成功报告版本。模拟进程核实了 Codex 对话、worker 启动参数、登录、版本和模型探测，以及 Muse 模型探测和对话的参数位置。
- GLM 和 MiMo 的路由候选按原版 `team-catalog.ts` 与两家计划的 Rust 模型目录补齐。替身测试验证从自动派单到 Claude Code 启动，核对两家的端点与隔离配置。独立 DSH 桌面用测试密钥验证模型分级和路由预览，MiMo 配置集群后显示于分级列表。
- 回合后检查依据原版 `checks.rs` 和 `turn-checks.ts`。独立 DSH 桌面使用替身 Codex 和临时项目，真实执行了 npm 脚本。失败时可以编辑、删除原生队列里的修复消息；修复再次失败时停止；通过和只读回合没有新增修复消息，只读回合也没有执行脚本。Cargo 的选择、超时、权限变化和新消息打断由替身测试覆盖。
- `/btw` 依据原版 `btw.ts`、`btw-panel.ts` 接入 DSH 原生命令和独立会话。独立桌面用替身 Codex 验证了用斜杠打开面板、继承主会话文本、重启后续接、增量追问、打开完整会话、新建旁路以及主回合生成中并行作答。
- 编辑已发提示依据原版 `conversation_fork.rs::before_message`。安装版 Windows 桌面搭配真实 Codex CLI 和本地 Responses 端点，验证草稿预填时零模型请求、仅继承此前一个完成回合，以及首轮问答和改稿各送达新原生线程一次。原第二轮问答未送入新线程。首轮问答通过历史恢复发送，宿主生成的技能列表等记录不占历史配额。单测覆盖首次启动失败后重试，以及成功后仅发送新的续接提示。见 `dsh-rewind-desktop-OMwpot/report.json` 和 [1280 × 820 桌面截图](rewind-edited-reply.png)。
- 按原版 `muse.rs::muse_user_input` 对齐多选约束。独立 DSH 桌面连接替身 Muse，验证选择不足时不能提交、达到上限时不能继续勾选、正确回传两个标签，以及 Esc 发送取消帧。
- Hermes 的原生 ACP 初始化回包省略 MCP 能力字段。仅对报出 `hermes-agent` 身份的 Hermes 允许按原生会话支持注册 HTTP MCP，回归用例覆盖新会话、恢复会话和显式拒绝。
- Muse Code 1.4.25 按 MSP SS1.4.1 验证客户端标识，拒绝连字符。探测和对话现在共用 `dsh_agent_hub`，显示名仍为 DSH Agent Deck。
- Antigravity 的官方 Windows CLI 在按会话启动工作进程时才声明 HTTP MCP。回归用例核对普通对话、需要宿主工具的对话、现有参数和独立 ACP 入口。
- Muse 1.4.25 在 `initialize` 授予 `sessionMcp` 后仍默认暂缓接入。插件在需要宿主工具时启用原生接入选项，核对 `admittedSessionMcpServers`；回归测试覆盖新建、恢复和必需工具未接入的失败路径。
- 按 PandaCode `providers.rs::executable`，worker 的每次启动优先使用已保存的 CLI 绝对路径。修复了检测缓存未完成或刚清空时回落到 PATH 的问题。
- 单次和并行派单共用的启动路径也优先使用已保存的 CLI 路径。回归用例覆盖检测缓存缺失和缓存路径已过时的情况。
- 按 PandaCode `architect.rs` 的结算审查逻辑，持久 worker 工具以 `wait:false` 从 DSH 团队会话或带宿主会话身份的 MCP 发起时，同批次全部结算后，只向发起会话续发一次审查。用户的待发送输入先处理，取消原回合或退出团队会丢弃待审查通知。两名真实 Kilo Code 7.8.32 worker 通过正式注册的 HTTP MCP 工具和本地模型服务完成回合，真实 DSH Session 接收一条含两份报告的续发，宿主 Agent 用替身。初次并发初始化同一隔离 Kilo 数据库时，一名 worker 的迁移报错也进入了同一条审查。用同步调用预热隔离数据库后，两名 worker 均成功。
- 按 `providers/mcp_host.rs::claude_config`，Claude Code 系列的 DSH 团队会话使用绑定当前会话的 HTTP 桥。临时配置存放在独立目录，回合结束后关闭端点并清理配置。回归覆盖只读会话只能查询 worker。真实 Claude Code 2.1.325 经此桥以 `wait:false` 调用真实 Kilo worker，Kilo 使用本地模型服务，真实 DSH Session 收到一条属于当前会话的审查消息。宿主 Agent 仍使用替身。关闭回归验证正在结束的 worker 不再向已关闭的存储写入。
- 独立架构师的每回合 MCP 桥收集 `wait:false` 的结果，同批结算后用同一原生会话发起审查。领队返回原生会话 ID 时，待审查的 worker、对应回合和归属会一并保存。重开插件后重新提交同目录、同目标和同连接的请求，先恢复待审查批次，已完成的 worker 返回结果，中断的回合标记为停止。审查成功后清除批次，审查失败或返回不同会话 ID 时保留批次。真实 Claude Code 2.1.325 委派真实 Kilo Code 7.8.32（本地模型服务），关闭并重新加载插件后复用了原生会话，仅运行一轮审查。若宿主在领队交回原生 ID 之前退出，独立架构师没有可恢复的批次。
- DSH 内嵌领队按团队、会话、提供方和模型恢复尚未交给宿主的批次，等会话空闲且输入队列为空后发送审查。重开时核对 DSH 的 inbox 入队或用户消息记录，已交给原生队列的消息不会再提交。真实 Claude、Kilo 和 DSH Session 日志验证了首次重开恢复、再次重开不重复，宿主 Agent 在该集成中使用替身。正式 Electron 的真实 Agent 路径已验收，见 §8.2。
- Claude 团队对话统一用 `providers/mcp_host.rs::claude_config` 的逐回合 HTTP 配置。缺少宿主 Agent 也会按当前会话的权限挂载工具，权限未知时使用只读目录。真实 Claude 在无宿主 Agent 的只读 DSH Session 上经批准查询成功，回归覆盖派单被拒绝、无权限信息以及端点随回合关闭。
- 依 `architect.rs::host` 和 `sub_worker_catalog`，内置 worker 每轮的工具调用核对宿主保存的 worker ID 和运行 ID。直接 worker 能运行自己的子任务名册，子 worker 可使用团队邮件、便笺和自己的检查点。回归用真实 loopback 端点验证跨名册隔离、子 worker 无派单工具、消息发件人及检查点归属，以及取消后拒绝调用。
- 依 `architect.rs::{validate_files, within, conflicts, eligible}`，持久 worker 和子任务保存项目相对文件范围，子任务继承父 worker 的目录和只读边界。写任务须位于父 worker 的文件范围内。目录匹配按组件区分大小写，写入冲突按不区分大小写的重叠范围判断，只读任务可以并行。与原版一样，逐文件范围用于派单校验、预留及 worker 指令，CLI 只读模式另行生效。`agent_hub_subagents` 的 `dispatch` 整批保存任务，按父 worker 和稳定键去重。
- 子任务的权限默认值按 `subagents.js::subagentApproval` 与 `createRow` 计算：新行默认 `full`，再受父 worker 当前审批上限压制；`readOnly` / `read_only`、只读父会话或父的 `plan` 都落到 `plan`。显式 `approval` 在 `spawn` 顶层和每条 `assignments[]` 上生效，`POST /subagents` 用同一个默认值并拒绝未知模式，`replaces` 沿用被替换行记录的模式，旧行没有存模式时回落父默认。被夹逼后的模式只有 Claude Code、Codex 认识，其他 harness 存成 `ask`；`plan` 原样保留，由启动路径拒绝。Pi / Oh My Pi 的 `plan` / `full` 只有随包的 RPC 权限桥能约束该模式时才允许启动。只读父会话只能读 roster 和 digest，`dispatch`、`spawn` 和跑排队行都会被拒绝。
- 依 `architect.rs::{resumable, child_results}`，直接 worker 派出的批次自动按并发上限、依赖和文件预留调度。父 worker 结束当前 CLI 回合后释放运行槽位，子任务结算后用原生会话 ID 续接。停驻状态和报告确认写入磁盘，重开时恢复尚未确认的报告。真实 Claude Code 在并发上限为 1 时后台调度两个 Kilo Code 子任务，随后用同一原生会话审核结果。测试覆盖部分报告已确认后的恢复、再次重开去重、取消父 worker 时停止活动子任务。
- 依 `architect.rs::dispatch` 和 `architect/routing.rs::{replaceable, failed_chain}`，派单可用 `replaces` 和 `replace_reason` 替换同一名册里失败或验收未通过的任务。旧结果保留并显示后续任务，依赖仍引用原来的任务 ID。真实 Claude Code 在首个 Kilo Code 报告后派出替代任务，第三个原生回合收到了第二份报告。回归覆盖原子提交、重开去重、停止与跨名册拒绝，以及 HTTP 禁止手动结算后台任务。
- 依 `architect.rs::fail_over` 和 `architect/routing.rs::failed_chain`，名册子任务遇到 CLI 故障时暂停该入口，并可在其他可用 CLI 的同一模型上新开原生会话。故障切换和替代派单共享三次预算，重开会保留耗用次数。自动路由只用验收未通过的已完成结果作为模型升级历史。用模拟启动失败和真实 Kilo 验证了同一任务、同一模型、新原生会话。回归验证了自动升级、取消后的行为及预算持久化。
- 直接启动的持久 worker 也使用三次预算。切换保留 Hub worker ID、现有子任务和文件范围，在新 CLI 上清空旧原生会话和旧账号绑定，并保留当前任务请求。切换尚未启动时可随应用重开恢复，显式 followup 使用成功接手的 CLI 会话并重新计数。模拟首个 CLI 启动失败后，真实 Kilo 已接手并通过原生续接验证。修正了 Claude worker 与宿主审批和邮箱提示的接线，真实 Claude 通过替身宿主审批服务完成了本地命令。
- 按 `architect/coordination.rs::{send, steer}`，团队紧急消息先写邮箱，稳定键在重开后也去重，同一发件人向同一收件人的即时通知限每分钟一次。支持插话的持久 worker 通过原生驱动收件，收到完整回执后标记已读。空闲的 DSH 团队领队通过原生输入队列唤醒，消息进入会话日志时确认。忙碌、不可投递或预览被截断时，完整消息仍在邮箱。真实 Codex 和 Claude Code worker 已在运行中收件、确认并返回测试标记，空闲 DSH 领队路径用替身 Agent 验证。
- 依 `architect.rs` 的协调唤醒分支，独立架构师等待后台结算时可续接原生会话处理紧急消息，随后继续等待并审核结算。邮箱绑定项目、目标、领队模型及连接，worker 从宿主接收归属。协调成功才确认消息，每个架构师邮箱的唤醒间隔为一分钟。真实 Claude 在真实 Kilo 仍运行时完成协调，随后在同一原生会话接收结算报告。独立请求结束后，邮件保留到下一次启动。隔离安装版的完整桌面恢复已通过面板 POST 路由验收，证据见下文。
- Claude 持久 worker 使用原生流式输入和上一次保存的会话 ID。独立运行保留 CLI 自身权限，有 DSH 宿主审批服务时沿用同一张审批卡片。回归覆盖保持原生 Plan 及按宿主拒绝决定回传 CLI。真实 Claude Code 切换为流式 worker 后仍能派发两个 Kilo 子任务，并在同一原生会话审核它们的结果。GLM/MiMo 已接入同一驱动和每回合 MCP，当前缺少真实凭据验证这两个入口。
- 外部架构师直接使用已保存的 CLI 路径，回归用例覆盖检测缓存为空时仍可启动并接入宿主工具。
- 任务看板预览复用正式客户端的 `useOverview`，因此模型刷新、任务状态轮询和工作智能体对话随真实插件状态更新。
- Windows 的 ZCode 内置入口以安装目录里的 provider 配置为回退，优先级低于显式环境变量和脚本同目录配置。回归用例覆盖三个路径。
- 端到端诊断按底层 CLI 解析程序覆盖值，对 GLM 与 MiMo 的 `--executable` 均交给实际运行的 Claude Code。
- 真实切换可用 `node tools/e2e/engine-turn.mjs deepseek --model '["glm","glm-5.3-flash"]' --switch-to claude --switch-model default` 复验。诊断要求两个 CLI 会话 ID 不同，并核对第二轮回忆结果。
- 对需要提交宿主工具审批的 CLI，可用 `node tools/e2e/engine-turn.mjs <harness> --host-tool --cancel-on-approval` 复验审批等待期间取消。诊断核对回合中止、宿主工具未执行，以及该回合已写入的工具调用均收到失败结果。
- 按 PandaCode `agent_tools.rs::{task_page,task_get}`，重启时保留未结束 worker 的中断状态及原生会话身份。正式 DSH 桌面用真实 Kilo 和本地模拟模型服务验证：等待模型回复时完全退出，重开后团队菜单与看板均显示「需要关注」，未结束的回合未计入已完成回合数。主动追问沿用同一原生会话并恢复之前的测试数字，成功后状态更新为完成。回归测试验证读取和等待结算都保留中断状态，并核对主动追问仍传递先前的原生会话 ID。
- 正式桌面的 Claude 停止测试发现 Windows 在 `taskkill /T /F` 读取进程树前先杀根进程，导致 Bash 与 Node 继续运行。按 PandaCode `providers.rs::kill_group` 的进程树优先规则，`detect.js` 等待 Windows 进程树终止工具的结果，失败时再终止根进程。回归覆盖成功、失败和任务终止工具启动异常。真实 Windows 进程树与正式桌面 Claude 的 Bash 子树均已验证。
- 正式桌面发现 Claude 续接沿用首次追加的系统提示，设置中的新指导未生效。按 PandaCode `architect.rs::prompt`、`architect.rs::rules` 和 `architect/briefing.rs::needs_full` 的当前规则语义，DSH 每轮把当前团队规则放在用户请求之前，系统提示只声明规则的作用范围。旧 Claude 原生绑定在下次新消息时移交一次有界 DSH 历史，之后修改指导沿用同一原生会话。回归测试覆盖移交失败后重试、重开、团队覆盖、停用和插话去重。
- 正式 Claude Bash 审批的原生记录证实只执行一次。此前 DSH 解析器在收到工具结果后又把迟到的 `assistant.tool_use` 快照显示为新调用，后续 step 会再写一张空结果卡片。按原版 `providers.rs::tool_update`，同一原生 ID 结束后保持关闭。测试覆盖成功和失败结果后的重放，以及下一个工具复用流索引。完全重开正式桌面并放行真实命令后，宿主和原生日志各有一条配对调用和结果。
- 真实 OpenCode ACP 拒绝 Bash 后直接结束，宿主工具结果记录拒绝且磁盘未写入。重开正式桌面后复验，模型无文本时，兜底文案报告已发起的调用及失败或被拒绝的数量。两轮拒绝和一轮允许各有一条审批决定和配对的工具结果，仅允许的一轮写入了预期文件。验收文件已清理，团队默认模型已恢复。
- 正式桌面通过宿主 `/model` 选择 Pi 的 DeepSeek V4.1 Flash、Codex 的 GPT-6.2-Sol。在两个独立会话中分别用「拒绝」和「允许一次」处理同类 Bash 写入。每个 CLI 的两轮沿用同一个原生会话，每轮有一条配对的宿主审批决定和工具结果。Pi 原生日志也各有一条配对调用和结果。拒绝时磁盘无文件，允许时核对了写入内容，Codex 还返回退出码 0。两组临时文件已清理。
- 在正式 Codex 测试会话开启计划协作后，普通问题的提交和关闭都通过，持久日志确认同一原生线程分别回复 `Indigo` 和 `CANCELLED`。上游模型未发出私密请求。对本机 Codex 0.169.1 生成的 app-server schema 及真实二进制连本地模拟模型的请求做了核对。模型可见的 `request_user_input` 参数没有 `isSecret`，模拟模型在合法的非空选项和 `isSecret: true` 一起传入时，真实 app-server 转发了私密标志，并将合成测试答案返回模型端点。
- 同一本地模拟模型也走通了真实 Codex 0.169.1、插件驱动、私密表单路由和真实 DSH Session 的两轮验证。私密字段无预设选项，其他会话读取不到。提交后本地模型收到合成值，取消时收到空答案。表单在两条路径上均已清理，旧请求再次提交返回 409，两轮沿用同一原生线程。合成值未进入宿主会话事件。此前普通问题测试会话的计划协作已恢复关闭。
- 正式 DSH Windows 桌面使用新会话、独立命名连接、Codex 0.169.1 和本地模拟模型复验原生私密提问。密码字段初始聚焦，输入以圆点显示，CLI 提供的占位选项未显示。点击提交后，模拟模型核对收到正确值并返回 `PRIVATE_NATIVE_OK`。再次填写后按 Esc，模拟模型收到空答案并返回 `PRIVATE_NATIVE_CANCELLED`。解压的 DSH 会话日志包含两轮成功结束和模型回复，均无合成输入值；同一原生 Codex 线程的 rollout 保存了已提交值，未保存取消值。临时服务已停止，独立会话和命名连接保留作验收记录。
- 按 PandaCode `providers/attachments.rs::load` 对齐不支持图片的提供方。ZCode、Harbor 在引擎入口拒绝带图请求，不读附件、不启动 CLI，也不把图片替换成文字。回归覆盖带文字的图片、单独图片以及带图的 ZCode 插话。使用真实 DSH `SessionController` 和插件模型适配器，替换会话、附件存储和队列服务，验证普通发送和插话返回 `MODEL_DOES_NOT_SUPPORT_IMAGES`，ZCode 纯文本仍能入队。
- 正式桌面自动探测选中本机没有受支持入口的 `zcode.cmd`，旧版误报模型探测超时。按 PandaCode `providers/launch.rs::resolve`，未识别的批处理仍由启动层拒绝。模型发现现在立即返回该拒绝原因。正式窗口临时指定本机 `zcode.cjs` 后显示 0.18.0，首次刷新发现默认项、`deepseek-flash`、`deepseek-v4-pro`。两次重启均由宿主报 `Web authentication failed`，附件的正式 UI 复验待恢复后继续。正式进程退出后已把临时路径恢复为自动查找。
- 刷新 harness 模型后更新宿主模型目录。使用真实 ZCode 0.18.0、本地安装的 DSH LLM 服务和会话模型目录，在同一进程从空目录调用插件发现路由。宿主只收到一次 `llm/adapters-updated`，在该事件中读取到默认项和两个 ZCode 模型。仅刷新非 harness 的 API 提供方不会发此事件。
- 按 PandaCode `providers.rs` 的 Codex `item/started` 插话回执，对真实 DSH AgentLoop、JSONL 持久会话及 Codex 0.169.1 做组合验收。本地模拟模型收到开场消息、插话、排队消息各一次。原生帧依次是同一线程的 `turn/start`、`turn/steer`、`turn/start`，宿主记录两个完成回合，三条用户消息各只有一条持久记录。第一回合消费插话后的 DSH step 直接结束，没有再发送模型请求。
- 按 PandaCode `providers.rs::emit_text` 和 `main.ts` 的 `message_start`，不同 Codex 消息各开一个 DSH 文本块。真实 Codex 0.169.1 连本地模拟模型，复跑插话和排队。DSH 实时帧与 JSONL 都将插话前后的回复写为两个文本块。回归另覆盖单条消息的分片、完成快照只追加遗漏内容、不同原生消息交错，以及辅助调用保留文本块边界。
- 在恢复后的正式桌面使用真实 Codex、本机模型端点和先前的独立测试连接。打开第一轮回复流后用 Ctrl+Enter 插话，气泡立即出现。随后点击发送加入第三条，编辑器显示队列条目和「Cmd/Ctrl+Enter 插话发送全部排队消息」。第一轮完成后队列自动消失。日志确认三条用户消息各记录一次、两轮成功结束、模拟端点依次收到开场、插话、排队各一次，三条输入保存在同一 Codex rollout。
- 对齐 PandaCode `main.ts` 的插话消息位置。Codex 回显用户消息且没有未结工具时，结束当前 DSH step，让 DSH 自己记录插话，再从同一个原生流读取后续文本。正式桌面复验按「开场消息 → 第一段回复 → 插话 → 插话回复 → 排队消息 → 下一轮回复」显示。持久日志确认前两段分别在第一轮的第 1、2 步，排队回复在第二轮，模型端点各收三条输入一次，Codex 只使用一个原生线程。
- 参照 PandaCode `providers/steering.rs::claude_replay` 和 `providers/pi.rs` 的 `message_start`，Claude 系列与 Pi / omp 从真实用户回显标记插话位置。Pi / omp 转入下一条原生提示时也标记边界。用真实 Claude Code、Pi 1.5.2、Oh My Pi 19.2.0、真实 DSH AgentLoop 和各自的本地模型端点验证三条输入各发送一次、两个宿主回合成功，事件顺序均为开场、首段回复、插话、插话回复、排队消息、下一轮回复。Claude Code 后续的正式桌面结果见本节下方的四驱动验收。
- 在恢复后的正式桌面用真实 Pi 1.5.2 和隔离的本机模型连接复验。Ctrl+Enter 立即显示插话，随后 Enter 显示下一轮队列。放行前端点仅收到开场。最终桌面依次显示开场、首段回复、插话、插话回复、排队消息、下一轮回复，共 2 轮 3 步。宿主持久日志验证每条输入出现一次，三个回复分别位于第 1 轮第 1、2 步及第 2 轮第 1 步。模型端点按同一顺序只收三次对话请求，Pi 保存一个原生会话。验收后移除临时命名连接并将新会话的模型选择恢复为 Codex Default。
- 正式桌面发现 Oh My Pi 19.2.0 模型目录在 Windows 临时目录根部启动时，首个 RPC 消息超过原版 `providers/pi.rs::models` 的 15 秒上限。只将 omp 探测移到独立的空临时子目录，退出后清理，保持协议协商、读取超时和配置环境。改动后真实 CLI 约 2 秒返回目录。重启正式桌面，从「当前对话」选择本地测试模型后，Ctrl+Enter 的插话在首段回复后立即显示，Enter 的排队消息在第二轮执行。界面和宿主日志确认完成 2 轮 3 步，三个用户输入各记录一次，主对话在同一个 omp 原生会话。日志把宿主后台生成任务识别为独立的原生请求，随后用按用途计数的端点核对三条对话输入各收到一次。验收后清除程序与环境变量的临时覆盖，恢复 Codex Default。
- 对照 PandaCode `providers/steering.rs::next_steered_turn`、`providers/acp.rs` 和 `providers/muse.rs::muse_steer_seen`，在 Codex、ACP、ZCode 和 Muse 提交延后插话时补上消息边界，Muse 确认收到插话时也发出边界。真实 Kilo 7.8.32、DSH AgentLoop 和本地模型端点验证三条对话请求在同一 ACP 会话各提交一次，首段和插话回复按顺序写在同一宿主回合，排队消息进入下一回合。Kilo 自己的标题请求单独计数。Codex、ZCode、Muse 和 ACP 忙时改作下一条的路径通过协议回归。OpenCode 和 Devin 的 ACP 即时发送没有给出对应的消费确认。
- 对照 PandaCode `main.ts::steer` 在提交时显示用户插话，以及 `providers/acp.rs::acp_steer` 写出请求即报告交付，OpenCode 和 Devin 使用即时 ACP 请求的提交点分隔宿主记录，保留忙时转入下一条原生提示的行为。输出归属以协议到达顺序为准。真实 OpenCode 1.19.6、DSH AgentLoop、本地模型端点复验在首段文本到达后插话，三条主对话请求各发送一次，在同一 ACP 会话完成两个宿主回合。原生标题请求单独计数。OpenCode 后续的正式桌面结果见本节下方的四驱动验收。Devin 的登录回合待验。
- 使用正式安装自带的 ZCode 0.18.0、Meta 签名的 Muse 1.4.25、真实 DSH AgentLoop 和独立的本地模型服务复验顺序。ZCode 的线协议为同一会话的三次 `session/send`，Muse 为同一会话的 `turn/start`、`turn/steer`、`turn/start`。两个端点均确认开场、插话、排队的对话请求各一次。会话事件均按开场、首段回复、插话、插话回复、排队消息、下一轮回复排列，两个宿主回合成功。Muse 自带的提醒观察请求单独计数。这两项使用隔离程序配置，后续正式桌面结果见本节下方的四驱动验收。
- 按 PandaCode `provider_settings.rs::valid_vars` 和 `insert_var`，环境变量值最多 4096 个 UTF-8 字节，读取旧状态和保存使用同一校验。通过实际插件 HTTP 路由在临时状态写入合成的全局和 Codex 专属变量。命令入口仅记录这些测试变量，再启动真实 Codex 0.169.1。版本、模型目录和对话三个入口均验证专属值优先，关闭全局继承后只保留专属值。Pi 的版本探测替身只收到全局变量。两轮 Codex 模型请求均由本地服务应答。
- 参照 PandaCode `account_pool.rs::config_dir`，原生账号探测先用保存的 CLI 环境，再读宿主进程环境及默认目录。回归验证指定 Codex 目录未登录时不误选宿主登录，登录后账号探测和任务启动共用该目录。隔离实测中，真实 Codex 的版本与普通任务启动均使用指定目录。
- 参照 PandaCode `model_health.rs` 的失败冷却和 `model_routing.rs` 的筛选，使用真实插件派单工具、HTTP 路由、真实 Codex 及本地模拟模型。三个候选的目录使用测试数据。服务拒绝首选后，失败原因及十分钟冷却写入磁盘，新建 store 可读到记录。预览和实际自动派单均选择备用模型，清除首选模型的记录后预览恢复原选择。两个模型请求均由本地服务处理。
- 在恢复后的正式桌面，真实 Kilo 7.8.32 通过插件任务看板启动专用测试模型，本机端点返回一次预期失败。健康记录持久化十分钟冷却，标记 `providerDown=false`。「模型路由 → 不可用的模型」显示该模型和剩余时间。点击该行「立即允许」后，记录即时消失，磁盘冷却记录恢复为空，历史成功时间和原路由配置保留。验收后清除了临时程序覆盖并停止本机模型端点。
- 用 Windows 开始菜单注册的快捷方式重启 DSH Desktop 0.2.1-rc.5。宿主日志在启动阶段再次记录 `desktop welcome: Web authentication failed`。本地安装源码表明此处是 Electron 的欢迎页读取本地 Web Host 后的状态判断。未进入会话界面，正式桌面余项仍待复验。
- 按 PandaCode `provider_settings.rs::persist`，插件限制整个 CLI 设置区的 UTF-8 序列化大小为 56 KiB。拒绝的更新不改动已存配置。旧版 DSH 中已有超过上限的配置可逐项缩减。回归覆盖跨全局和专属变量的预算、超额保存后的原值，以及原版允许的变量名按字面读写。
- 按 PandaCode `providers/attachments.rs::load` 的 Kilo ACP 图片分支，用签名有效的 Kilo Code 7.8.32 和真实 DSH Session 发送合成 PNG。通过本地 OpenAI 兼容端点捕获一次流式请求，收到一个 `image_url`，解码后与输入 PNG 逐字节一致。端点返回验证标记，回合成功。附件读取服务由验证脚本提供。
- 针对正式 DSH Desktop 0.2.1-rc.5 的本地欢迎页认证失败，用同一安装做两个启动对照。全新 DSH 数据目录加全新 Electron 配置可进入应用。使用原 DSH 数据目录并仅切换 Electron `--user-data-dir` 同样进入，工作区与既有会话在界面可见。建立另一个 Windows 开始菜单恢复入口，使用本机持久目录作为 Electron 配置。原快捷方式和配置保留。正式验收可以在恢复窗口继续，原配置具体故障未定位。
- 在恢复后的正式桌面切换到「最便宜」，保存 60% 的成功率阈值，本地预览显示候选和预估成本。恢复「均衡」与 50% 后核对磁盘配置。预览未调用模型。
- 在恢复后的正式桌面用宿主 `/model` 选择 ZCode 的 `deepseek-flash`，附加本地 PNG 后点击发送。编辑器提示「当前模型不支持图片，请切换支持图片的模型」并保留草稿。会话日志只有初始化与模型选择事件，没有用户消息、回合或引擎绑定。随后移除测试附件并恢复 Codex Default。
- 在恢复后的正式桌面，通过「设置 → 智能体 → 提供方」为 ZCode 保存安装包内置入口，版本探测显示 0.18.0。桌面拒绝 `1BAD`，保存了一个合成的专属变量和关闭全局继承的设置。实际回合期间观察到 ZCode 随应用附带的 Electron 通过指定脚本启动 `app-server`，桌面收到精确的测试回复。验收后移除合成变量、恢复全局继承、清除路径覆盖并恢复 Codex Default。CLI 配置段的哈希与测试前一致。
- PandaCode `src/provider-settings.ts` 在环境变量提交失败时保留草稿。插件的全局和专属变量表单现在等保存成功后再清空输入，错误在对应表单附近显示。在独立预览分别用真实插件 HTTP 路由验证了错误提示、输入保留、修正后保存和移除。
- 正式桌面验收曾发现清除 Kilo 程序覆盖后，模型选择器还能看到旧程序发现的测试模型。修正后的设置路由会立即移除受影响 CLI 及依赖它的提供方目录，再重新公布宿主模型列表。正在运行的老探测不能写回模型或版本缓存。回归覆盖同一 CLI 的单独及批量发现、CLI 提供方回退、独立远程提供方和版本检测并发。用真实 Kilo 7.8.32 在隔离的插件后端先发现 `local-fixture/local-test`，换路径后发现 `local-fixture/health-507164`，清除路径后两者均未出现在 Kilo 目录。
- 完全退出空闲的正式桌面，通过 Windows 开始菜单的 **DeepSeek Harness Recovery** 快捷方式直接打开 0.2.1-rc.5，确认原有工作区和会话可见。重载后的选择器起初还能搜索到上次验收的 Kilo 缓存模型。保存另一个 Kilo 启动路径后，旧条目消失，点击 Kilo 分组时发现新目录。清除路径覆盖后，新模型也从选择器和磁盘目录中移除，ZCode 目录保留。正式桌面同时复验 Kilo 专属环境变量校验，错误显示在字段下方，名称和值均保留。关闭表单后检查 CLI 配置段的哈希，与操作前一致。
- 按 PandaCode `provider_settings.rs::refresh_provider` 和 `refresh_all`，保存、移除 CLI 环境变量或切换全局继承后，清除对应模型目录并通知 DSH 刷新；全局变量更新使各 CLI 的目录失效，直接从 API 端点读取的目录保持独立。失效前发出的探测结果不能重新写入缓存。用隔离配置和真实 OpenCode 验证，设置路由连续保存两套模型目录配置，下一次普通发现只返回当前配置中的测试模型。
- 安装版 DSH Session 回归覆盖工具运行中收到已交付的插话。两个工具的结果留在原步，最后一个结束后在同一宿主回合开启下一步，先记录用户输入，再输出此前到达的回复与推理。原生流成功结束时会补齐未结算工具，再开启下一步。三组测试均核对插话只记录、投递一次，且只启动一次原生流。对照 PandaCode `providers/steering.rs` 的交付状态和 `src/main.ts::steer` 的用户消息顺序。
- 独立浏览器预览用全新临时配置重新验证全局变量表单，非法变量名提示后保留输入，修正后能保存与移除。
- 正式安装的 DSH Desktop 0.2.1-rc.5 使用独立 DSH 数据目录和 Electron 配置，从欢迎页的「添加 API Key → 稍后」进入工作区。用本机调试端口在真实渲染器输入开场，首段回复到达后按 Ctrl+Enter 插话、按 Enter 排队。Claude Code、ZCode、Muse 和 OpenCode 均显示「开场、首段回复、插话、插话回复、排队消息、下一轮回复」。四份 DSH 持久日志都记录两个完成的回合，三个回复分别位于第 1 轮第 1、2 步和第 2 轮第 1 步，三条用户输入各出现一次，并保存原生会话绑定。各 CLI 连接隔离的本地模型端点，三条主对话输入各收到一次。OpenCode 另外在独立原生会话请求标题，原生 SQLite 记录确认三条输入均属于绑定的同一个主会话。本次插话验收使用预设模型。Windows Recovery 快捷方式的启动复核及后续宿主选模覆盖见下文。
- 工具执行中插话修复后的基线为 1463 项测试，1460 通过、0 失败、3 跳过。语法与 Hook 检查覆盖 135 个文件。Windows 启动器回归按目录列表核对 PATH 的原顺序，适用于所需目录已齐全的宿主环境。
- 对照 PandaCode `src/model-picker.ts::loadCatalogs` 的逐提供方更新，启动探测在每个新的非空目录准备好时立即通知宿主。回归核对首个目录在下一项探测开始前已公布。隔离正式桌面由宿主 `/model` 从 DeepSeek 默认项切换到实际探测出的 Claude Haiku 4.5 或 Muse Code Default。Muse 无模型缓存启动，首次探测写入目录后重新打开命令弹层即可选中，应用未重启。已打开的宿主弹层保留打开时的目录。两次选择均以真实 CLI、本地模型端点和持久会话绑定验证。
- Windows 开始菜单 **DeepSeek Harness Recovery** 快捷方式使用隔离 DSH 数据目录启动，确认注册目标进程、窗口句柄及指定的独立 Electron 配置目录。该轮仅复核启动，既有会话的载入证据见上文。
- **2026-11-28 Recovery 插话与排队补验**（`%TEMP%/dsh-recovery-shortcut-verification-d0d82bf2-1f37-4ecf-a7a3-215678dcb873/evidence.json`）。复制快捷方式使用正式 DSH 0.2.1-rc.5 的同一目标与工作目录，保留 `--user-data-dir` 启动选项并指向隔离目录，另加回环调试参数。读取副本的目标和参数后用 CreateProcess 启动，Explorer 双击未覆盖。DSH 数据、Electron、Claude 配置及工作目录均隔离。真实 Claude Code 2.1.325 使用合成回环 Anthropic Messages SSE，真实渲染器通过 CDP 键盘发送开场、Ctrl+Enter 插话及 Enter 排队。三条主对话输入在本地端点和宿主、原生日志各出现一次，宿主完成两轮，回复顺序为第 1 轮第 1、2 步及第 2 轮第 1 步。本地另有一次辅助开场请求。采集脚本因原生输入精确匹配过严退出 1，同一次运行的原始消息提取标记后复核通过。真实 Anthropic 服务未纳入。

- **独立架构师紧急消息重启**（`dsh-urgent-restart-0ab2ca4c6d5e4f1fb6e429e14efed7ec/evidence.json`）。隔离安装版 DSH Desktop 0.2.1-rc.5 通过真实渲染器调用面板的 `POST /plugin/dsh-agent-deck/architect/start`。首次请求退出等待后，磁盘保留待审查批次和一封未读紧急消息。真实 Claude worker 用同一稳定键重发后，邮箱仍只有原消息。完全退出 Electron 后以同一隔离配置重开，恢复请求的 `sessionId` 和 `resumeId` 均与重启前保存的原生会话 ID 相同。原生 JSONL 在该会话内先记录一次回执（once-ack），再记录一次审查（once-review）。原邮件被标为已读，审查包含已完成 worker 的结果，待审查批次清空。再次提交只发出普通请求。DSH 数据、Electron 用户数据、Claude 配置和工作目录均位于临时目录，未改动用户设置。推理走本地模拟端点，面板可视按钮及 CSS 样式未纳入本项验收。
- **宿主选模与本地回合**（`dsh-remaining-picker-{cvek2r,q42Nsr,5Te29q,53mg4A,dX4wqa,3U3LzC}/report.json`）。隔离安装版 Electron 从真实宿主界面选择模型后，用真实 CLI 向本机模拟端点发送请求并收到回复。九个通过项均核对了所选模型、持久化绑定的模型和 CLI 原生会话 ID。Command Code、GLM 和 MiMo 还核对了同一 DSH 会话的 `model/selection` 记录。GLM 和 MiMo 都选 Default，由真实 Claude Code 分别向本机 `/v1/messages` 发送 `glm-5.3` 和 `mimo-v2.6-pro`。这是桌面选模交互及本地协议验收，CSS 外观和上游推理另计。

  | 报告目录后缀 | 通过的本地模型回合 | 其他结果 |
  |---|---|---|
  | `cvek2r` | Kilo、Kimi、GitHub Copilot | |
  | `q42Nsr` | Grok、Cline、Antigravity | Hermes 未找到可选模型条目。 |
  | `5Te29q` | Command Code | Devin 仅选中 Default 并持久化选择。本轮也记录了 GLM 和 MiMo 的 Default 选择。 |
  | `53mg4A`、`dX4wqa` | GLM、MiMo | MiMo 在 `53mg4A` 等待回复超时，`dX4wqa` 独立复验完成。 |
  | `3U3LzC` | | 早期 Hermes 探测在 ACP `session/new` 阶段超时，未发出本地模型请求。 |

- **Hermes 正式桌面复验**（`hermes-desktop-cold-foseSC/report.json`、`native-proof.json` 及桌面截图）。隔离安装版 DSH Desktop 0.2.1-rc.5 使用 Hermes 0.23.4 冷启动，网关自动启动。约 42.54 秒后宿主公布目录，`/model` 选择并持久化 `agent-hub:hermes / custom:agent-hub-fixture`。普通提示通过本机模拟端点约 24.07 秒完成，宿主绑定与 Hermes SQLite 中的 ACP 会话 ID 一致，原生会话记录了原提示以及正常结束的回复。早期偶发超时本轮未复现，原因待确认。
- **Hermes 冷目录等待**。基线安装包在 75 秒桌面等待窗口内未发布目录。宿主日志中其他 CLI 先完成串行探测，Hermes 网关在验收结束前约 23 秒才启动。同机独立冷探测完成 `initialize` 约需 6.8 秒，再用约 35 秒完成 `session/new`，目录探测没有模型 POST。验证记录为 `dsh-hermes-steer-reopen-desktop-A2zhlZ/report.json` 和 `hermes-cold-ro-aXO0RO/main-trace/dsh-probe.json`。宿主现在优先加载显式配置了程序路径的 CLI，并在 ACP 探测超时或退出时显示协议阶段。目录总期限维持原版 60 秒。旧报告中的偶发超时仍无直接证据可归因。
- 新版从 npm 包启动 Windows 隔离实例，Hermes 目录在夹具开始后约 43.5 秒公布。桌面显示配置的 Hermes 模型，真实 CLI 向本地端点依次投递开场、插话与排队消息，宿主坐标为 (1,1)、(1,2)、(2,1)。重启后沿用同一原生会话，第四条消息收到成功回复，并核对前三组问答仍在上下文中。见 `dsh-hermes-steer-reopen-desktop-vWEoDD/report.json`。

  Harbor 保持仅检测，本机未发现可运行的程序。上游验收需要 GLM 和 MiMo 各自有效的专用凭据（MiMo 还需有效集群）、已登录的 Devin 环境以验证完整目录、思考档位及推理，以及已商业登录的 Command Code 以验证账号和上游推理。Claude Code 和 Codex 的商业账号实际限额触发、换号及续接需要能产生真实限额事件的账号池。账号池已有替身协议、临时账号及 Codex 本地 429 证据。

- **重启后从可视按钮恢复独立架构师**（`dsh-architect-panel-confirm-6ba5e01d433b459ca00aa2e2614ed41d/panel-result.json` 及同目录 `evidence.json`）。空白会话输入区的「团队 → 任务看板 → 架构师 → 继续上次运行」已通过隔离正式安装版 Electron 复验。点击可见按钮后，面板向 `POST /architect/resume` 提交运行 ID。宿主当前目录与原项目不同时，真实 Claude 仍在原项目和同一原生会话先确认紧急消息，再审查后台结果。两项各一次，待审查批次已清空，再次提交普通请求也未重复处理。模型服务运行在本机。
- 面板按运行 ID 取回目标、项目、团队和模型设置。双击恢复或尝试恢复已被替换的记录会返回 409。旧记录按唯一原生会话匹配已有设置。有多个匹配、团队不可用或原生会话已替换时，恢复会给出错误。对应路由和存储回归覆盖了 20,000 字目标重载及同名运行。
- **带图插话**。按 PandaCode `main.ts::steerFromComposer` 的附件排队行为，运行中的文本插话通道遇到附件就把整条消息留给普通请求。排在该消息之后的文字也保留顺序。修复前，真实 Claude 收到了图注，模型请求的图块数为零。修复后，同一安装版 DSH AgentLoop、真实 Claude 和本机模型端点再次运行，开场、图文消息和后续排队消息各投递一次。图文请求包含一张与输入逐字节相同的 PNG，另两次均没有附图。此项验证覆盖宿主循环和真实 CLI。
- **OpenCode、Kilo 的会话启动配置**。两家 CLI 在启动时使用最终生效的内联配置。命名连接优先于 CLI 专属设置，Windows 环境变量按大小写等价处理，运行权限取自宿主会话。真实 OpenCode 1.19.6 和 Kilo 7.8.32 分别通过原生配置检查，验证专属模型和命名连接模型都可选，命名连接里的权限不会覆盖宿主策略。
- **OpenCode 桌面模型切换**（`dsh-opencode-env-picker-dxdCXM/report.json`）。通过正式设置路由修改专属环境变量后，在隔离安装版 Electron 的宿主 `/model` 中确认旧模型消失，选择新模型并重新打开核对选中状态。真实 OpenCode 向本地端点发出请求，宿主显示预期回复，落盘绑定为 `catalog-audit/after`。修复前该场景能选中新模型，但运行时 CLI 丢失模型配置。设置表单本身的覆盖见 §8.2 第 17 项。
- 本轮全量测试 1468 项，1465 通过、0 失败、3 跳过。语法与 Hook 检查覆盖 135 个文件。
- **会话用量上限恢复**。对照原版 `src/usage-limit.ts` 和 `main.ts::continueAfterLimit`，结构化限额导致回合失败且账号池未成功接手时，在当前会话输入区显示上限提示。支持立即继续、切换同一 CLI 的其他命名连接后继续、关闭提示，以及在已知重置时间时勾选自动继续。调度意图保存在插件状态中，恢复提示使用稳定消息 ID，优先于已有的下一轮队列。普通 DSH 会话采用宿主调度。已启用团队或存在后台 worker 本身不会触发原版独立团队调度器的 held 行为。
- 隔离正式安装版 Electron 使用真实 Codex 0.169.1 和回环模型端点，分别验证未知重置时间时的三种手动操作。关闭提示没有发出请求，切换连接后持久化了新归属。带明确重置时间的独立场景中，勾选自动继续后切到空白会话，完全退出并重开 Electron。宿主日志依次为原请求失败、恢复请求完成、旧队列消息完成。见 `dsh-limit-desktop-F9E4q7/proof.json` 和 `dsh-reset-desktop-DUvb9T/proof.json`。两项均使用本地 429，未消耗真实账号额度。另有定向回归覆盖归档期间到期的任务。归档时限额提示隐藏，调度器跳过该会话并保留用户的自动恢复选择。取消归档后原选择再次可用。插件卸载期间的回归另验证了迟到的事件和维护回调不会覆盖持久记录，也不会再发送恢复提示。
- **桌面带图插话**。隔离正式安装版 Electron 通过真实编辑器文件输入附加 PNG，Ctrl+Enter 提交图文插话，Enter 将后续文字排队。宿主记录两个回合、三步和一份持久附件，真实 Claude 的本地端点只在图文请求中收到逐字节相同的图片。见 `dsh-image-steer-desktop-sUORqj/proof.json`。
- **Codex 账号额度与重置卡**。提供方账号行使用该账号的原生 app-server 读取额度窗口、重置时间和卡库存。已用本机订阅账号做只读验证。隔离正式 Electron 验证普通账号和独立命名连接，仅目标账号收到一次模拟消费，重复点击、同目录别名和刷新后额度均已核对（`dsh-account-cards-desktop-3pkzTL/proof.json`、`dsh-named-cards-desktop-PG0gfl/proof.json`）。
- **Pi 会话目录和桌面视觉**。正式桌面正常退出并由 Recovery 入口重开后，会话目录返回 200，Pi 选择器仅列出默认项和两个已配置模型。旧宿主缺少该接口时，默认连接可重新发现模型，命名连接提示重载。已在隔离 Electron 核对深浅两套玻璃面板、降低透明度和 SVG 额度图。
- **2026-11-27 桌面附件**。Cline 3.0.75 经 read_files 转交的 69 字节 PNG 与上传字节相同。Grok Build 1.0.92 原样转交 48×32 及 8×64 PNG；宽高小于 8 或面积小于 512 像素时，插件在模型请求前提示尺寸要求。Oh My Pi 19.2.0 原样转交 26,042 字节的 480×320 PNG；极小图会由 CLI 自身上采样。均使用本地模型服务。验收记录为 `dsh-cline-image-desktop-pEe1jI`、`dsh-grok-png-desktop-UviPAo`、`dsh-grok-png-desktop-b5z9Vs`、`dsh-omp-png-desktop-DwMiqw`。
- **Hermes 与 Command Code 的图像路径**。真实 Hermes 0.23.4 的自定义模型在 auto 模式下用辅助视觉请求接收原图，主请求同时收到图像描述和用户文字（`hermes-desktop-cold-E2heVh`）。配置 `agent.image_input_mode: native` 且模型声明 `model.supports_vision: true` 时，同一主请求直接收到用户文字和 282 字节原图（`hermes-desktop-cold-ZodP6U`）。Command Code 1.93.3 在独立桌面配置中以合成凭据向本地端点完整转交 26,042 字节 PNG（`dsh-command-code-png-desktop-Yhw6id`）。
- **2026-11-27 ACP 插话和排队**。对照 Rust `Protocol::prompt_content` 与 `acp_turn_end`，开场附件只随第一次原生提示投递。Cline 修复前的三次请求分别有、有、无图片引用，修复后只有第一次有；并发第二个会话使用独立 ID，两边的文字和附件均未混入对方请求（`dsh-cline-cross-steer-wunR39/proof.json`）。真实 Command Code 和 Kimi 的三个回复均落在第 1 轮第 1 步、第 1 轮第 2 步和第 2 轮第 1 步。Command Code 的原生日志中三组问答顺序一致；Kimi 正常退出并重开后保留同一原生会话，第四条消息没有重放前三条。正式安装版使用隔离配置与本地端点（`dsh-command-code-steer-desktop-TvyJaE/report.json`、`dsh-kimi-inbox-desktop-5ttNZN/proof.json`）。
- **Copilot、Grok 和 Kilo 的桌面续接**。GitHub Copilot 1.0.116、Grok Build 1.0.92 和 Kilo 7.8.32 在隔离 Electron 中均按开场、插话、排队的顺序处理三条消息，宿主回复坐标为 (1,1)、(1,2)、(2,1)。重开后发送第四条，三个 CLI 分别沿用各自的原生会话。核对 Grok 和 Copilot 的模型请求时，单独识别了原生标题或摘要调用。Kilo 这次使用已初始化的私有数据库。记录为 `dsh-copilot-steer-reopen-desktop-WvTFIm/report.json`、`dsh-grok-inbox-desktop-OV9p4G/proof.json`、`dsh-kilo-steer-resume-RICBXg/proof.json`。
- **Antigravity 桌面续接**。隔离安装版 Electron 使用签名有效的 Antigravity 1.5.17 和本地模型。开场、插话和排队各送达一次，宿主回复坐标为 (1,1)、(1,2)、(2,1)。重开后没有重发历史，第四条继续使用原生会话。原生标题调用使用独立 ACP 会话（`dsh-antigravity-inbox-desktop-93b3ZN/proof.json`、`native.jsonl`）。
- **Kilo 冷启动**。同一数据目录的首个会话在模型探测、命令探测和回合间串行初始化，原生会话返回后释放等待者。队列阶段保留回合的取消和超时，启动错误仍返回原始诊断。真实 Kilo 7.8.32 在未经预热的隔离 Electron 执行开场、插话、排队各一次，重开后用同一原生 ID 继续（`dsh-kilo-cold-steer-resume-GiBQQS/proof.json`）。
- **Hermes 桌面续接**。隔离 Electron 中 Hermes v0.23.4 向本地模型按顺序投递开场、插话和排队，宿主回复坐标为 (1,1)、(1,2)、(2,1)。重开后同一原生会话送达第四条，模型请求包含前三组问答，三轮均完成（`dsh-hermes-steer-reopen-desktop-kbhePB/report.json`）。
- **DeepSeek、GLM 与 MiMo 插话**。DeepSeek 0.2.0-rc.2 的隔离桌面重开后沿用同一原生会话，开场、插话和排队各一次，重开后只发送新增消息（`dsh-deepseek-inbox-desktop-au91aY/proof.json`）。GLM 和 MiMo 均使用真实 Claude Code 2.1.325 和合成凭据，仅在各自的隔离插件副本将出站地址指向本地。按顺序各收到三条消息，只有插话请求带原始 PNG，两轮完成（`dsh-glm-steer-desktop-xxE54l/proof.json`、`dsh-mimo-steer-desktop-xugVU0/proof.json`）。商业推理待验。
- **独立架构师参考图**。对照原版 `architect.rs` 领队图片输入，任务看板可选图或粘贴，图片只随首轮显式目标进入原生会话。在正式隔离 Electron 中选取 PNG 后，真实 Codex 请求包含目标与一张逐字节相同的图片，桌面显示预期回复与成功状态（`dsh-architect-reference-desktop-6rNEw2/proof.json`）。取消、失败和结束时清理临时图片。运行失败会保留表单供手动重试。参考图先写入本地草稿，领取时原子清除草稿图片。领取前异常退出，重开可点「继续发送」；领取后中断则显示「发送状态未知」。正式 Electron 分别在后端收到启动请求前与本地模型收到 PNG 后中断，两案目标请求各一次，原图字节一致（`dsh-architect-attachment-recovery-L0XzPt/proof.json`、`dsh-architect-attachment-recovery-APaAW4/proof.json`）。
- **参考图恢复时核对领队**。保存时记录团队、领队模型、有效提供方、程序与环境设置，以及命名连接 ID 和修订。继续发送时先校验，调用原生 CLI 前再校验一次。配置不一致时保留草稿。正式 Electron 使用隔离的 Codex 模型端点，修改领队模型后收到零次请求，恢复原设置后只收到一次目标和原 PNG（`dsh-architect-attachment-destination-bxps1T/proof.json`）。
- **团队改动按文件浏览**。沿用原版 `turn-activity.ts::combineChanges` 的重命名追踪及原始补丁选择。DSH 的入口位于会话面板，范围为当前会话的已保存快照。跨回合行数按各次改动累计，新增后又删除的文件仍可按回合查看。隔离正式 Electron 深浅主题实测同一文件可切换改名前、重命名和改名后的三份补丁（`dsh-turn-file-history-desktop-KTAaUj/proof.json`、`dsh-turn-file-history-desktop-spXKC7/proof.json`）。
- **Token Saver 提示包**。按原版 `src/token-saver.ts` 接入 Caveman、Lean code、Quiet tools 与会话默认设置。首次、变更、换路由和每八条消息附上简短提示，关闭时附一次恢复普通风格的提示。原生命令不受影响。正式 Electron 的真实 Codex 使用本地端点，验收启用、后续无重复提示、重开保留和关闭只发送一次（`dsh-token-saver-desktop-5wQCwr/proof.json`）。
- **Token Saver 的 RTK**。按原版 `token_saver.rs` 检测可执行文件，面板可刷新版本并在 Homebrew 可用时手动安装。原版通过会话提示让已选 CLI 使用 RTK。Windows 隔离 Electron 通过真实 Codex 核对首条生效、重开保留、关闭只发送一次；隔离 Git 仓库内 RTK 1.0.1 将同一状态输出从 470 字节压到 325 字节，11 个文件名保留（`dsh-rtk-token-saver-desktop-6nvp9L/proof.json`）。正式桌面还用真实 Codex 的原生工具在「工作区内修改」权限下，经单次审批运行 rtk git status，退出码 0，模型收到含全部文件名的压缩结果（`dsh-rtk-native-tool-desktop-r1Ydv9/proof.json`）。Homebrew 安装路径仅通过替身测试。
- **Token Saver 的长会话精简建议**。按原版阈值在实际上下文占用达 75% 时显示。CLI 采用原生上下文用量和窗口，当前模型或命名连接不符时隐藏；宿主原生模型使用同一路由的 contextPressure。点击时重新读取，只写当前会话。真实 Electron 与 Codex 使用本地端点在 70,300/95,000（74%）和 72,200/95,000（76%）两侧验证，点击后下一条请求包含预期提示，默认设置及其他会话保持原样（`dsh-token-tighten-desktop-XRvrg2/proof.json`）。
- **命名 Pi 团队与选择器复验**。参考 `main.ts::onTeamSelect`，命名团队的 Pi 主导使用当前会话的专属模型目录，模型不可用时保留原团队。安装版真实 CLI 在同一会话完成 Codex → 命名团队 Pi → Codex，三个用户提示各入队一次，两个切换都交接前文，重开显示正确勾选（`dsh-picker-cross-cli-3swqfn/report.json`）。深浅主题下用真实 Pi 目录与隔离 CLI 替身验证框架列表溢出时三个范围入口保持固定，方向键、Home 和 End 移动焦点（`dsh-picker-pinned-fcsXQT/report.json`）。
- **按命名连接选择模型**。模型选择器可从左栏浏览连接，选中模型时一并应用连接。Pi 按候选连接读取可用模型，其他 CLI 当前使用宿主模型目录。安装版 Windows 桌面通过隔离配置与本地测试端点验证默认 Pi → 两个命名 Pi 连接 → 默认 Pi，覆盖目录隔离、浏览时保留原选择、选中后正确勾选和连续回合的上下文（`dsh-named-picker-direct-pwE93R/report.json`）。
- **搜索命名连接的模型**。对照原版 `src/model-picker.ts` 的分组匹配及 `data-connection`，模型名称和 ID 在连接分组中分别匹配，选中后同时应用连接和模型。Pi 查询复用弹层内的连接目录缓存，最多两项并行。安装版 Windows 桌面复验同一会话的真实 Codex → 北连接专属 Pi 模型 → 南连接的同 ID Pi 模型。各实际回合只发送一次并保留前文，浏览时保留选择，重开后显示南连接对应结果的勾选（`dsh-named-picker-search-94WIpQ/report.json`）。
- **Codex Windows 原生沙箱复验**。直接运行 `codex sandbox -P :workspace`，用系统的 `whoami.exe` 或 `cmd.exe` 以及绝对路径的 `node.exe` 进行最小复验。`whoami.exe` 在 `:read-only` 返回成功，在 `:workspace` 等待超时。`cmd.exe` 和 Node 的项目文件写入也超时，文件未生成。隔离的 C、D 盘项目都复现。将 `CODEX_HOME` 放在系统临时目录外时，npm CLI 0.169.1 与桌面自带 CLI 0.171.0-alpha.13.2 仍复现。插件发给 Codex 的 `sandboxPolicy`、审批策略和审批人取值与 PandaCode `providers.rs::codex_permissions` 一致。默认工作区内修改仍需完成真机验收。
- **Codex Windows App Server 就绪度**。以全新隔离 `CODEX_HOME` 分别运行 npm 0.169.1 和桌面自带 0.171.0-alpha.13.2。两者的 `windowsSandbox/readiness` 都返回 `notConfigured`。通过原生 `command/exec` 传入两种权限，均能运行无写入的标准输出探针。未执行沙箱配置，本次证据只覆盖标准输出，默认模式下的实际文件写入仍待验收（`dsh-codex-readiness-1H35iB/proof.json`）。
- **Codex Windows 写入对照**。使用相同的两套 CLI，将隔离的 D 盘工作区与临时目录分开。两套 App Server 都返回 `notConfigured`。通过 `command/exec` 传入显式 `readOnly` 和 `workspaceWrite` 时，两组均能创建各自工作区的测试文件。这次原生探针未能区分两种权限，仍需在已配置的沙箱中验收桌面回合的实际写入边界（`dsh-codex-writing-separate-xb2njG/proof.json`）。
- **Codex 输入框斜杠补全**。对照 `src/slash-commands.ts` 的当前会话发现与草稿插入，使用宿主 `inputTriggers` 为 `/` 补充 Codex 已接通的原生命令及技能。保留宿主已有同名命令和技能；同名次序见本节末“原生命令的优先级与透传”（宿主命令 > CLI 公布目录 > 插件补充，宿主技能只占补全名）。技能目录按会话、目录和连接版本缓存，显式发送时仍重新解析技能身份。安装版 Windows 桌面分别验证普通项目技能去重、两个隔离项目的技能目录，以及 `CODEX_HOME` 专属技能。三组 Tab 补全均未发出模型请求，显式发送后真实 Codex 各以原生技能文件与参数发送一次。宿主 `/export` 与插件 `/export-md` 均可见（`dsh-codex-slash-desktop-{m2sQlS,1jxa2u,kPH8aG}/proof.json`）。
- **Pi 与 Oh My Pi 输入框斜杠补全**。按 `slash_commands/pi.rs` 查询原生目录，候选保留可经 RPC prompt 执行的模板、技能、扩展及 Oh My Pi 的自定义和 MCP 提示。任务流程预检继续读取完整目录。发送已公布命令时，保留开头及参数供 CLI 原生解析，团队指引通过系统提示文件传入。按 `lib.rs` 的历史恢复规则，带前文切换连接时先要求普通消息恢复。Oh My Pi 本地处理结果可消费输出并正常结束。安装版 Windows 验证 Pi 空白会话、Pi 命名切换后的恢复和 Oh My Pi 已运行会话。三组 Tab 补全均为零模型请求，显式发送后真实 CLI 展开模板及参数（`dsh-pi-slash-desktop-{9GHseh,LjqMbY}/proof.json`、`dsh-omp-slash-desktop-ACzQWo/proof.json`）。
- **Claude 系列输入框斜杠补全**。按 `slash_commands/claude.rs` 读取 Claude Code、GLM 和 MiMo 的流式初始化目录，保留可在对话执行的名称和别名。终端与控制类条目留给各自入口。发送时用本次流式初始化结果复核命令，团队指引通过系统提示文件发送，图片排在命令文本之前。维护命令需要单独发送。隔离 Windows 安装版验证 Claude 私有技能、Tab 零推理、显式发送一次，真实 CLI 在本地模型端点的同一个请求中保留技能、参数、原始 PNG 字节及团队指引（`dsh-claude-slash-desktop-XG698m/proof.json`）。
- **Claude Code 命名连接的 MCP 提示**。显式 `--mcp-config` 的目录发现会接收异步 `commands_changed`，并查看 MCP 连接状态。候选转换为 Claude 原生命令，服务器名中的点转为下划线，提示名中的点按原样传递。发送时在真实进程复核选中的提示再写入用户消息。安装版普通与团队会话分别验证 Tab 零 `prompts/get`、零模型请求，显式发送后各有一次 `prompts/get` 及一次主模型请求，准确参数和提示正文到达本地端点。团队会话保留两份显式 MCP 配置，并核对宿主严格模式和团队指引（`dsh-claude-mcp-prompt-desktop-{lvjCxo,UKkSz2}/proof.json`）。
- **GLM 与 MiMo 菜单复验**。隔离 Windows 安装版分别验证各自分组的 `/review`、宿主 `/export` 和 Tab 草稿补全。两个真实 Claude 探测进程都只收到初始化，没有用户输入帧或模型请求，探测环境移除了 Anthropic、ZAI 和 MiMo 凭据（`dsh-glm-slash-completion-atzAYr/proof.json`、`dsh-mimo-slash-completion-oHPVKh/proof.json`）。两家真实账号的命令推理仍待验收。
- **OpenCode、Kilo 与 Kimi 输入框斜杠补全**。按 `slash_commands/acp.rs` 和 `slash_commands/kimi.rs` 匹配确切原生会话的 `available_commands_update`。命令以单个文本块派发，规范化命令与参数之间的分隔符。原生会话更新命令目录时再次核对；后到的命令帧按会话合并，空帧不抹、重复帧幂等（见本节末“原生命令的优先级与透传”）。依赖文本提示限定权限的只读回退会阻止斜杠派发。三个真实 CLI 的斜杠处理不会送达附件，插件发送前提示移除。Windows 安装版的 OpenCode、Kilo 与 Kimi 三组 Tab 补全为零请求，显式发送后各产生一个主模型请求，包含模板或技能正文及参数。Kimi `/status` 直接返回会话状态，零新增模型请求。OpenCode 图片命令阻止了 ACP 主请求，宿主仍单独生成会话标题（`dsh-opencode-slash-desktop-{jevvYe,wSl83W}/proof.json`、`dsh-kilo-slash-desktop-CA6PbW/proof.json`、`dsh-kimi-slash-desktop-wtc6aU/proof.json`）。
- **DeepSeek 输入框技能补全**。按 `slash_commands/deepseek.rs` 查找项目和连接技能目录，根据安装版 `dsh-tool-skill` 的标记规则仅展示可派发名称。高优先级不可调用的同名文件遮挡低优先级技能。DeepSeek 原生扫描文本内的技能标记，因此团队指引与只读前缀可以一起发送。恢复历史、团队指引和标题请求中的旧技能引用会转义。Windows 安装版用真实 ACP 与本地模型端点验证普通、团队和只读三组。Tab 只插入草稿，显式发送时技能和参数在一个主请求中展开。只读组同时核对 CLI 的环境与 Plan 提示。独立 CLI 另验证转义引用不展开技能，以及启用视觉模型时图片与技能同请求送达（`dsh-deepseek-slash-desktop-{84aNKK,iV2qDM,7O1slV}/proof.json`、`dsh-deepseek-slash-desktop-AksTC8/native-proof.json`、`dsh-deepseek-inline-image-20cxtewr/proof.json`）。
- **DeepSeek 命名连接沙箱**。按 `providers/deepseek.rs` 的 `DSH_PERMISSION_MODE` 及原生会话恢复规则，在连接环境合并完成后写入宿主沙箱值，并移除 Windows 大小写别名。旧命名绑定首次收到新消息，或有效沙箱发生变化时，创建新的原生会话并交接已保存的前文。新会话成功前保留原绑定。旧版隔离安装实证中，桌面选工作区模式，原生会话日志记录完全权限。修复版以冲突配置运行真实 CLI，核对工作区和只读模式的进程环境、原生日志、同模式续接、换模式新建与完整前文。模拟旧绑定的隔离实例重开后通过五轮功能断言（`dsh-deepseek-policy-desktop-wiewB5/baseline-proof.json`、`dsh-deepseek-policy-desktop-{mGqqKi,G2r6dw}/proof.json`）。
- **Muse Code 输入框技能补全**。按 `slash_commands/muse.rs` 在项目的临时 MSP 会话中读取 `skill/list`。显式发送时，在真实会话复核技能并以 `turn/start.input` 中的技能块派发选择器和原始参数。真实 Muse 1.4.25 的技能块只可与图片或视频同行，团队指引等额外文本通过普通消息发送；需要恢复历史时也先发送普通消息。隔离 Windows 安装版验证普通会话及团队带图，Tab 期间没有 `turn/start` 或模型请求，显式发送后两组各有一个主请求，包含原生展开的技能正文与参数，团队组验证宿主 MCP 注册及 PNG 字节一致（`dsh-muse-slash-desktop-{h16QaW,BLu29Q}/proof.json`）。
- **GitHub Copilot CLI 与 Antigravity 的 ACP 斜杠补全**。按 `slash_commands/acp.rs` 读取当前项目和连接的目录。Copilot 菜单保留原生声明为技能的条目与验证过的上下文、用量、压缩命令，权限切换由桌面控件处理。真实 Copilot 1.0.116 携图发送斜杠会退化为普通文本，插件在主命令派发前提示移除附件。Windows 安装版验证技能与参数原生展开、Tab 零请求、`/usage` 零新增推理，以及手动权限命令在 ACP 派发前拦截（`dsh-github-copilot-slash-desktop-V4pOHS/proof.json`）。Antigravity 1.5.17 普通技能支持随 PNG 派发。安装版验证 Tab 零请求、单次 ACP 输入、原生技能路径、真实 `read_file` 读取技能正文及后续请求中 PNG 字节一致。配置 `agy.mjs` 时，冷探测和正常回合均以 `acp` 子命令启动（`dsh-antigravity-slash-desktop-kAmf3W/proof.json`）。
- **Grok Build 与 Hermes Agent 的 ACP 斜杠补全**。依照 `slash_commands/acp.rs` 接收确切原生会话的目录。Grok 以实际技能元数据识别项目技能，并保留压缩与会话诊断。Hermes 列出本地诊断和压缩。同会话、连接和目录短期复用菜单结果，原生运行目录有更新时再次核对。诊断在只读模式下需由当前原生会话声明，并以不含额外参数的单条命令发送。真实 Grok Windows 安装版验证 Tab 零请求、私有技能和参数原生展开、只读 `/session-info` 零主推理，以及手动权限切换命令被拦截。独立 CLI 实证技能会丢弃 PNG，插件提示移除附件（`dsh-grok-slash-desktop-DXt6Nm/proof.json`、`dsh-grok-native-slash-FbZJhu/proof.json`）。真实 Hermes CLI 验证 `/context`、`/usage`、`/status` 原生返回且零模型请求（`dsh-hermes-native-slash-cgu3q9/proof.json`）。
- **Hermes 桌面复验**。隔离 Windows 安装版用真实 Hermes 获取冷目录，Tab 只填草稿，零 ACP prompt 和零模型 POST。显式发送只派发一条原生 `/context`，桌面显示诊断结果，宿主另有标题生成请求（`dsh-hermes-slash-desktop-BNWAZJ/proof.json`）。
- **Command Code 项目命令补全**。按 `slash_commands/acp.rs` 读取真实会话公布的目录。Command Code 1.93.3 的派发要求单文本块、单行参数，插件在识别原生命令后提示单独发送附件。Windows 安装版用合成凭据和本地模型端点验证 `.commandcode/commands` 中的私有模板。浏览和 Tab 阶段零模型请求，显式发送带参数的原生 ACP 命令一次，主模型请求包含模板展开正文及参数（`dsh-commandcode-slash-desktop-6Sr6Ym/proof.json`）。商业登录与上游命令推理仍待验收。
- **Cline 3.0.75 的 ACP 命令边界**。本机包的 `available_commands_update` 只出现在 ACP schema。真实 CLI 的目录为空，三种项目技能路径及 `/context` 的测试输入都原样进入本地模型请求。隔离 Windows 安装版输入 `/` 时展示宿主命令与技能，没有合成 Cline 候选或模型请求（`dsh-cline-native-slash-8CC7W1/proof.json`、`dsh-cline-slash-absence-desktop-ofgmnF/proof.json`）。
- **原生命令的优先级与透传（本轮代码/替身复核，实机未跑）**。同名时按“宿主已注册命令 > CLI 公布目录 > 插件填充/桥接”：宿主命令先于插件执行，补全再把同名 CLI/插件项遮住（`src/engine.js:3886-3896`）；CLI 本次公布目录是候选主表，Kimi 终端兜底只补目录没有的名字（`src/slash-catalog.js:188-191`），Codex 的 `/compact`、`/review`、`/goal` 是已接通的固定 RPC、不依赖目录（`src/engine.js:201-205`、`src/engine.js:3888-3891`）。宿主技能只占补全名，不参与命令派发。补全菜单不是派发器：目录缺失、读取失败或命令不在目录时，引擎仍把开头 `/name args` 交给 CLI 原样解析（只把命令名与参数间的连续空白规范成一个空格），不包进 `<user_message>` 或 briefing（`src/engine.js:3027-3058`；`test/engine.test.mjs:1399-1450`）。例外：Claude 的本地/终端命令和 ACP 权限动作仍先被拦；本会话已公布目录且明确不含该名字时，ACP 驱动仍按过期命令拒绝（`src/acp-driver.js:1525-1528`）；只读模式依赖提示前缀时也拒绝斜杠（`src/acp-driver.js:1532`）。
- **同一 step 的多条 fresh 消息**。其中一条是当前目录公布的 `/name` 时，引擎明确报错“请把 /name 单独发送……”，不把它和别的消息合并；Codex 另有按宿主消息 ID 的同类拒绝。未公布或目录读取失败时，`/x` 不触发该错误，仍按普通文本走（`src/engine.js:2899-2903`、`src/engine.js:3007-3015`；`test/engine.test.mjs:1496-1531`、`test/engine.test.mjs:1452-1494`）。ZCode 没有目录可查，但批量夹带也直接拒绝，因为服务端 resolver 需要整行独立（`src/engine.js:3008-3015`）。
- **补全缓存**。键包含 harness、工作目录、连接 id/revision、context epoch、已保存可执行文件和已保存环境变量，任一变化都重新探测（`src/engine.js:3844-3850`、`src/engine.js:3865-3884`）；驱动报告 `slashCommands` 变化时删除该会话的补全缓存（`src/engine.js:3465-3470`）；读取失败缓存 2 秒后重试，成功缓存 30 秒，避免一次失败被长期钉成空菜单（`src/engine.js:3870-3882`；`test/engine.test.mjs:1566-1593`、`test/engine.test.mjs:1595-1627`）。补全与配方目录共用同一 key（`src/engine.js:3905-3909`），换可执行文件后配方目录失效由 `test/engine.test.mjs:917-939` 覆盖。本轮只读到代码和替身，没有【实机】条目；上述缓存行为未在真实 CLI 的登录态下计时，实机仍需逐个 CLI 登录后重跑。
- **Antigravity 连接检查**。对照原版 `src/provider-readiness.ts` 和 `providers/acp.rs::provider_check_connection`，用已保存的程序与环境在临时目录检查 ACP 握手和会话建立。安装版 Electron 中真实 agy 1.5.17 在隔离配置下显示就绪，协议替身覆盖五种状态及服务端操作请求被拒。检查未发出认证请求或模型提示，商业账号及实际额度仍待验（`dsh-antigravity-check-desktop-ZZ5cOS/proof.json`）。
- **Windows Codex 工作区写入复验（2026-11-27）**。在临时 `CODEX_HOME` 的 `config.toml` 中设置 `[windows]` 下的 `sandbox = "unelevated"`，Codex CLI 0.169.1 的 App Server 返回就绪。Windows 安装版与本地 Responses 端点走通四组回合。工作区内的 `tracked.txt` 写入成功，并显示新增、删除各一行的同文件补丁。工作区外的隔离文件分别经一次性批准后写入、经拒绝后保留原内容，两次决定均有原生 RPC 记录。「仅可查看」组的工作区文件未修改。此前未配置沙箱时观察到超时或原生执行探针不能区分权限。见 `dsh-workspace-unelevated-desktop-pnql4L/combined-proof.json` 和[桌面截图](codex-workspace-write.png)。
- **Token Saver 会话用量**。对照原版 `task_usage.rs`、`storage.rs::usage_links` 和 `src/token-saver-panel.ts`，引擎持久化本会话使用的原生 Codex 或 Claude Code ID，按绑定和归属读取本机日志。旧版只有当前绑定时提示历史可能不完整。隔离安装版用真实 Codex 和本地端点核对换命名连接后合计 4,250 Token、设置生效后 2,590 Token、分支 320 Token。标题、其他会话、分支继承内容均未计入，刷新未增加模型请求（`dsh-session-usage-desktop-3zbOxj/proof.json`）。
- **Token Saver 消息正文与复制**。原版 `main.ts` 和 `message-attachments.ts` 会在渲染和编辑时分离提示。DSH 从新消息起把提示保存为独立上下文，外部 CLI 按原消息 ID 读取当条提示。正式 Electron 与 Codex 的本地端点验证了启用后的真实投递、原生复制、重开及重发。重发的新正文只有用户文本，旧提示只保留在原生历史中（`dsh-token-fold-proof-J5il91/proof.json`）。以前已经保存的消息内容不作迁移。
- **团队改动差异布局**。参考原版 `diff-viewer.ts` 的统一与并排选项，DSH 在同一补丁内支持两种布局。并排显示左右行号和新增、删除空位。补丁不完整时保留原文视图。隔离正式 Electron 的深浅主题核对新增行、上下文行号偏移、跨回合及布局切换（`dsh-turn-split-desktop-MDFBwC/proof.json`、`dsh-turn-split-desktop-NAKAet/proof.json`）。
- **团队改动的审查草稿**。参考原版 `change-review.ts` 与 `jev-assist.ts` 的证据预览和附入输入框，DSH 按会话和原始补丁 ID 准备单文件证据，预览上限 12,000 字符并标明截断。用户可以编辑草稿后交给当前会话的模型。真实隔离 Electron 中，预览、插入时端点请求数保持原值，发送后 Codex 恰好收到所选回合的补丁与已有草稿（`dsh-saved-review-desktop-y0D9Aa/proof.json`）。
- 同回合审查支持勾选最多 8 个文件，审查草稿上限为 12,000 字符。安装版 Electron 与真实 Codex 通过本地 Responses 服务验收，提交时仅发送勾选的两份补丁，保留已有草稿，预览和插入均未提交请求（`dsh-multi-review-desktop-Whz8zX/proof.json`）。
- 差异查看对照原版 `src/diff-viewer.ts` 加入自动换行。隔离安装版 Electron 的深浅两种主题均通过长行实测，关闭换行时补丁区独立横向滚动，开启后两种布局均适应可视宽度。减少透明度时以实色显示面板。对照 `src-tauri/src/jev_decisions.rs`，审查预览和草稿提示回合记录不完整及并发归属不明，SQLite 回归覆盖历史快照。
- **当前对话模型选择器**。深浅主题使用独立的半透明磨砂面板。加宽 CLI 与连接栏，使用 SVG 箭头提示下方还有条目，保留当前对话摘要与命名连接的来源，只在命名连接结果显示选中勾。Windows 安装版隔离验收覆盖异步加载后的当前模型定位、方向键光标与选中状态、左栏和推理控件固定、选项文字完整显示（`dsh-picker-glass-rerkcw/report.json`）。命名搜索通过三轮本地路由验证，当前连接显示唯一的选中勾（`dsh-named-picker-single-check-SBtFKY/report.json`）。回归测试覆盖用户先移动光标时保持位置。
- **任务看板项目筛选**。对照原版 `src/task-board.ts`、`src/main.ts` 和 `storage.rs::create_board_task`，看板先按项目过滤再计算各列数量，新任务采用当前项目。DSH 从宿主工作区读取名称和路径，工作树任务按仓库路径归组。Windows 安装版覆盖同名项目、空项目、真实 Git 工作树、创建任务归属以及关闭重开时保留筛选。深浅主题同时核对标题、搜索焦点、Escape 归还焦点与减少透明度回退（`dsh-board-project-pfiFCd/report.json`）。筛选范围限于插件看板。
- **看板编辑任务详情**。对照原版 `src/main.ts::editBoardTask`、`src-tauri/src/lib.rs::update_task_details` 及 `tests/board.spec.ts`，标题和描述可在详情里编辑，当前运行结束前禁止保存。安装版验证取消后的原值与焦点、中文多行保存、重载和运行中的接口拒绝（`dsh-board-edit-A64Bch/report.json`）。回归测试覆盖旧任务无运行列表和后续启动使用已保存描述。
- **看板文件提及**。对照原版 `src/file-mentions.ts` 和 `workspace/file_search.rs`，描述中输入 `@` 按项目或工作树搜索文件名，选择后写入相对路径。带空格的路径自动加引号。Windows 安装版验证新建和编辑、忽略规则、键盘选取、插入后光标和保存重载。服务端复验跨项目工作树及未知目录请求被拒绝（`dsh-board-mention-5cTH0Z/report.json`）。
- **看板任务回复**。对照原版 `src/main.ts::send` 与 `storage.rs` 的任务运行状态，待处理任务可用自定义消息启动，已有任务复用绑定的工作智能体。回复单独追加运行记录，成功后回到待审查，已结算任务需先重新打开。接收请求期间轮询不会用旧输出结算新一轮，完全访问继续使用任务审批。Windows 安装版用真实 Codex 与本地端点验证两轮同会话、重载保留对话，以及另一任务直接发送首条消息（`dsh-board-followup-Zhw8aq/report.json`）。
- **看板回复队列**。对照原版 `src/main.ts::dispatchQueue`，任务按入队顺序续发，可移除待发消息。停止、失败和后端重启会暂停队列，发送状态不确定时保留该条供核对，完全访问逐条审批。Windows 安装版用真实 Codex 和本地端点验证三条入队、移除一条、活动中重载、关闭看板并屏蔽 overview 后的两条后台续发与最终结算（`dsh-board-queue-bdXpm5/report.json`）。
- **看板队列编辑和插话**。对照 `src/main.ts::saveQueueEdit`、`steerQueued` 和 `steerOrQueue`，编辑保留条目 ID 与顺序，编辑中的回复暂缓发送。插话在收到驱动回执后从队列移除并记入对话。驱动拒收时保留排队回复，无法确定是否送达时暂停队列。Windows 安装版以真实 Codex 和本地端点核对重载后的编辑结果、同一运行中的插话仅记录一次，以及剩余队列后台续发（`dsh-board-steer-XFLP5r/report.json`）。
- **看板排序和立即发送**。对照 `src/main.ts::sendQueuedNow` 与 `message_queue.rs::queue_reorder`，拖动或上下移动可调整队列。立即发送先尝试原生插话，明确拒收后等待旧进程退出再优先发送所选条目。退出确认超时保留回复并暂停，完全访问的新回合需审批。Windows 安装版与真实 Codex 核对重载保留排列、非队首进入同一回合及余项后台续发（`dsh-board-priority-6TFzxb/report.json`）。另一隔离副本注入拒收，核对旧回合取消后沿用同一工作智能体和原生会话、仅发送一次、余项顺序不变（`dsh-board-priority-fallback-9jNCeq/report.json`）。
- **GitHub Issue 导入**。对照原版 `src/github.ts::showImport`、`submitImport` 与 `src-tauri/src/lib.rs::github_issues`，读取登记工作区对应的 GitHub 仓库和开放 Issue，支持指派人、标签、关键词筛选。导入会重新核对仓库与开放状态，再批量保存待处理任务及来源链接。重复请求保留已有任务，未启动的导入任务可用新 Issue 信息更新。Windows 安装版用只读 `gh` 替身验证真实弹窗、多选、重载、重复导入与同步，工作智能体数量保持为零（`dsh-board-github-jUxlDS/report.json`）。真实 GitHub 登录仍待验。
- **关联已有 Pull Request**。对照 `src/github.ts::showLinkPull` 与 `src-tauri/src/lib.rs::github_link_pull_request`，按任务的工作区或绑定工作树列出开放 PR，支持粘贴编号或同仓库链接。读取完成后重新核对任务目录，保留原 Issue、任务阶段与描述。Windows 安装版搭配只读替身验证共享目录和真实 Git 工作树、跨仓库拒绝、已合并状态、重载后保留关联及来源标签避开启动按钮（`dsh-board-pr-eCcIT7/report.json`、`dsh-board-pr-worktree-jL8R1u/report.json`）。
- **GitHub 关联状态刷新**。对照原版 `src/github.ts::refreshLinks` 和 `src-tauri/src/lib.rs::github_refresh_links`，打开看板、窗口聚焦及看板内定时刷新时按当前登记项目批读 Issue 和 PR。每项目五分钟内跳过重复读取，合并并发请求。GitHub 部分失败时只应用有效回包，全部失败时保留已保存状态。后台刷新只修改关联标题与状态，保留任务内容、阶段、排序时间与显式导入的版本。Windows 安装版搭配只读替身验证 Issue 关闭、PR 合并、节流、失败及重载（`dsh-board-github-refresh-JojTpz/report.json`）。
- **创建 Pull Request**。对照原版 `src/github.ts::showPullRequest` 和 `src-tauri/src/lib.rs::github_create_pull_request`，预览当前任务工作目录、源分支和目标分支，经明确提交后核对仓库、HEAD 和工作区。推送固定 SHA 到同仓库远程，创建成功后保留 Issue 并关联 PR；若同源分支和目标分支已有开放 PR，则沿用已有 PR。远端返回后若任务关联发生变化，界面仍显示已创建的链接。Windows 安装版使用 Git 包装器将固定提交推到隔离本地裸仓库，GitHub CLI 替身验证预检、脏目录和失效预览拦截、一次创建以及重载关联（`dsh-board-pr-create-0s7M1p/report.json`、`dsh-board-pr-create-tree-894CRz/report.json`）。真实 GitHub 写入仍待验。
- **查看 Pull Request 详情**。对照原版 `src/github-pull.ts` 和 `src-tauri/src/github_pull.rs`，关联或创建完成后打开概览，展示分支、CI 检查、审查和活动。可切换提交和文件页，首次展开文件才读取补丁，文件之间复用同一份补丁。查询按任务已关联的 PR 和绑定工作树执行。未知、未关联或关联已变更的任务会被拒绝。补丁读取上限为 2 MiB，超限时提示。
- Windows 安装版使用真实 Git worktree 和本地 GitHub CLI 替身，已验证三页展示、文件差异切换、补丁只读一次及任务范围校验（`dsh-board-pr-detail-tree-5MKpuH/report.json`）。真实 GitHub 账号验收待补。
- **合并与取消关联 Pull Request**。对照 `src/github-pull.ts` 的策略确认和 `src-tauri/src/github_pull.rs` 的写入，支持 squash、merge 和 rebase。确认后核对仓库、任务绑定、合并冲突和源提交，按 GitHub 回读区分已合并、等待和状态待确认。取消关联仅清除任务的 PR 链接。Windows 安装版搭配真实本地工作树与 `gh` 替身，已验收确认前及取消时无写入、失败后换策略重试、合并状态保存、冲突拦截和解绑（`dsh-board-pr-write-tree-vVIWvg/report.json`）。真实 GitHub 写入尚未验证。
- **PR Markdown**。对照 `src/github-pull.ts` 正文、评论和审查的渲染路径，支持 GitHub 风格的标题、表格、任务列表、代码、引用和链接。服务端将 Markdown 解析成有限类型的显示节点，客户端渲染 React 元素。图片显示为链接，原始 HTML 保持惰性文本。Windows 安装版使用真实本地 Git 工作树和 `gh` 替身，已验证 Markdown 样式、危险链接过滤以及远程图片零请求（`dsh-board-pr-markdown-tree-rrDNNz/report.json`）。从安装包在干净临时目录安装后，已验证可加载解析器。
- **自动关联任务回合中的 PR**。对照 `github_pull.rs::detect`，回合成功后从本次后台智能体的输出取最近的同仓库候选，最多查验三个。源分支匹配或创建时间处于本回合窗口内即可关联。已有的开放 PR 或草稿优先，手动变更和任务目录变化时丢弃旧查询。Windows 安装版用真实 Codex CLI、本地推理替身、真实 Git 工作树和只读 `gh` 替身验证自动关联、原 Issue 保留、提示词和跨仓库排除及磁盘持久化（`dsh-board-pr-detect-tree-CLpoaS/report.json`）。
- **看板 GitHub Actions**。对照原版 `src/github-actions.ts` 和 `src-tauri/src/github_hub.rs`，展示登记项目最近 50 次运行，支持搜索、按事件和 PR 筛选，以及按工作流保留分支或 PR 的最新运行。展开后按需读取当前尝试的作业、步骤和产物元数据，重复展开复用结果。Windows 安装版搭配本地 `gh` 替身验证两个项目的仓库隔离、筛选、详情缓存、越界请求和 Escape 关闭（`dsh-board-actions-2j8wwo/report.json`）。
- **Actions 历史尝试和作业摘要**。对照 `github_hub.rs::run_details`，读取最多五次历史尝试，按作业对应的检查记录组合 Markdown 摘要。旧回包缺少作业尝试编号时，按尝试单独读取。历史、摘要或产物部分失败时保留已读取的作业详情。Windows 安装版以本地 `gh` 替身验证摘要与历史归属、部分失败、零图片请求与项目隔离（`dsh-board-actions-history-R7mQCY/report.json`）。[GitHub 作业 API](https://docs.github.com/en/rest/actions/workflow-jobs)
- **从 Actions 发起项目任务**。对照原版 `src/github-hub-prompts.ts` 与 `src/github-hub.ts`，失败运行使用运行编号、分支和尝试信息生成修复任务，启动前失败指向工作流配置。项目工作流检查预填只检查与报告的指令。DSH 使用可编辑的看板草稿，提交后走现有启动与审批入口，取消保留原筛选。Windows 安装版搭配真实 Codex CLI、本地模型端点与 `gh` 替身，验证取消零任务、双击只提交一次、编辑后内容送达及项目目录保持（`dsh-board-actions-dispatch-cgZByu/report.json`）。真实 GitHub 中的失败修复仍待验收。
- **从 Issue 打开或启动看板任务**。对照 `src/github-hub.ts::issueAction` 的 Open in thread 和 Solve，提供可编辑的讨论草稿和解决草稿。提交时重新读取登记项目仓库的 Issue，保存关联，与批量导入共享去重。讨论任务保留待处理，解决任务使用原有审批和启动流程。Windows 安装版通过真实 Codex 和本地替身验证编辑后的消息只发送一次、取消恢复筛选、讨论未启动和重开定位原任务（`dsh-board-issue-dispatch-vgA6I8/report.json`）。复验共用表单的 Actions 派发（`dsh-board-actions-dispatch-yhobq2/report.json`）。
- **从 PR 详情发起任务**。对照 `src/github-hub-prompts.ts::pullPrompt`，提供讨论、审查、失败检查修复和审查意见处理。可编辑草稿默认沿用来源任务的活动工作树。提交前重新确认 PR、仓库和来源及目标工作树，同项目同 PR 同操作复用任务。修复默认在本地进行，远端操作另行确认。Windows 安装版以真实 Git 工作树、真实 Codex CLI 和本地模型端点验证双击仅一轮、取消恢复焦点、讨论待处理及重复审查复用（`dsh-board-pr-task-RIIuls/report.json`）。GitHub 查验使用只读替身。
- **项目级开放 PR 列表**。对照原版 `src/github-hub.ts::pullsBody` 与 `github_hub.rs`，可从登记项目读取最多 50 个开放 PR，按编号、标题、作者、分支和标签搜索。详情复用概览、提交和文件，运行入口按 PR 筛选 Actions。无需已有任务即可发起关联草稿，项目入口与任务入口共用去重。Windows 安装版使用两个本地项目、只读 `gh` 替身、受管工作树和真实 Codex CLI，验证项目隔离、按需差异、返回焦点、筛选传递与审查任务只启动一次（`dsh-board-project-pr-ORGggL/report.json`）。真实账号待验收。
- **fork PR 的 Actions 关联**。原版 `github-actions.ts::runPull` 在未提供编号时回退到开放 PR 的源分支。DSH 优先保留显式关联，再结合来源仓库和 SHA 区分同名分支。查询失败或匹配不唯一时，保留未关联的运行。Windows 安装版用只读 `gh` 替身验证 PR 筛选、显式关联优先及歧义排除（`dsh-board-fork-runs-Nw2aQF/report.json`）。[工作流运行 API](https://docs.github.com/en/rest/actions/workflow-runs) · [Pull Requests API](https://docs.github.com/en/rest/pulls/pulls)
- **从 fork 向上游创建 PR**。在原版的推送与创建入口上支持直接上游作为单独目标。确认前展示 fork 推送仓库和上游分支。提交时重新核对仓库关系、工作树状态和源提交，固定推送 URL 与 SHA。已有同源同目标开放 PR 会复用。已关联上游 PR 的详情与状态刷新走经核验的直接上游，fork 的 Issue 仍按本仓库读取。Windows 安装版使用两个隔离的 Git 裸仓库和 GitHub CLI 替身，已验证推送只发生在 fork、上游创建只请求一次、脏工作树与失效范围拒绝、重开与状态刷新（`dsh-board-fork-create-tree-m3Kzxk/report.json`）。真实账号写入待验收。[GitHub 创建 Pull Request API](https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request)
- **查看任务工作区更改**。对照原版 `src/changes-view.ts` 与 Git 状态和补丁接口，展示已暂存、未暂存、未跟踪、重命名、删除和冲突，文件补丁按选中层按需读取。请求限于任务绑定且仍登记的工作区，切换工作树后拒绝旧请求。子模块仅显示父仓库引用的提交变更。Windows 安装版使用真实 Git 和独立项目，已验证同一文件的两层补丁、刷新、返回焦点、工作树隔离及验收前后 Git 状态一致（`dsh-board-changes-RCft21/report.json`）。
- **暂存、取消暂存和本地提交**。对照 `workspace.rs::git_stage` 与 `git_commit`，操作限于仍绑定的任务工作树。分支与 HEAD 过期时要求刷新。支持文件和批量操作，取消暂存重命名时处理两侧。提交按 Git 暂存区执行。Windows 安装版用真实 Git 验证索引状态、局部提交和旧请求拒绝，另两个检出和隔离裸远程均保持原状（`dsh-board-git-write-9UgQrH/report.json`）。
- **任务终端**。对照 `src/terminal.ts` 与 `src/terminal-panel.ts` 的键入、尺寸调整和标签页，接入宿主 `spawnTerminal` 与 xterm。终端绑定登记项目或任务工作树，收起后保留进程，回放历史时屏蔽 xterm 对历史查询生成的应答。Windows 安装版使用真实 ConPTY 和 Git 工作树验证键入、双标签隔离、调尺寸、跨任务读取拒绝、重开与进程退出（`dsh-board-terminal-EkArMJ/report.json`）。
- **项目终端**。对照 `src/main.ts` 与 `src/terminal-panel.ts::select`、`toggle`。项目看板可从根目录打开终端，首次进入时创建一个标签。收起时保留终端与选中标签。项目根目录、受管工作树和任务分属独立终端组。Windows 安装版实测根目录、无任务项目、隔离读取、切换项目后恢复输出和焦点（`dsh-board-project-terminal-BJvbKn/report.json`）。
- **关闭活动终端**。对照 `src/terminal-panel.ts::requestClose` 与 `terminal.rs::activity`。关闭时验证本地终端进程身份，只查询进程名与父子关系。Windows ConPTY 在连接后才公布 shell PID，检查读取同一终端的实时 PID 并在查询后复核。Windows 安装版以空闲 CMD 和真实 PowerShell 子进程验证直接关闭、Escape、收起保留和确认后回收。项目终端的未知状态提示使用替身响应验证（`dsh-board-terminal-close-JaZ9ax/report.json`）。
- **运行脚本和预览**。对照 `src/run-project.ts`、`src-tauri/src/run_script.rs` 和 `file_preview.rs`。项目工具栏和任务详情可运行当前检出的 `pandacode-run.sh`。有效脚本才显示入口，重复启动复用运行中的标签，退出后可重跑。静态文件预览和其相对资源使用独立本机来源，关闭运行标签后链接失效。Windows 安装版以真实 Git Bash 验证工作树执行、退出后重跑和项目标签复用。验收截获预览按钮的打开动作，再以独立 Chromium 加载生成的 HTML（`dsh-board-run-THvZXX/report.json`）。
- **原生团队跳过回合后检查**。按 PandaCode `src/turn-checks.ts::afterRun` 的团队判定，插件借用已安装 DSH 的 `agentTeams.listMembers(agent)`。普通会话照常检查。宿主名单出现队友时，检查在启动前跳过，已完成的结果也不会追加或派发自动修复。Windows 隔离验收加载安装包的 AgentLoop 和 Agent Teams，使用内存模型创建实际队友。普通会话在修复前后均运行一次检查，原生领队仅在修复前额外运行一次（`dsh-real-team-check-proof-{ggexpC,5x7nje}/proof.json`）。
- **回合后检查的工作区范围**。对照 PandaCode `src-tauri/src/lib.rs::run_turn_checks`，通过宿主工作区登记核对会话目录，活动受管工作树使用其登记项目。派发自动修复前复核工作区身份，变更后清除待发修复。隔离 Windows 验收使用安装版 SessionController 和真实 Git 工作树，三类会话均完成原生回合。修复前登记项目、未登记目录及受管工作树各执行一次检查。修复后登记项目及受管工作树各执行一次，未登记目录跳过（`dsh-native-turn-check-managed-proof-{n57mq3,3UH6tm}/proof.json`）。检查使用无写入标记进程。
- **OpenCode 目录元数据**。按 `providers.rs::opencode_catalog` 及 `providers/extra_models.rs` 探测 v2 独立 API 或 v1 详细目录，提取名称、上下文长度和原生推理档位。详细目录不兼容时回退到模型 ID 列表，超时不再启动一次探测。缓存随格式升级刷新。Windows 安装版通过真实 OpenCode 1.19.6 读取自定义模型，在宿主选择器显示名称并完成本地回合。目录保留 32,768 上下文及 low、high。v2 独立 API 使用协议替身验证（`dsh-opencode-metadata-picker-EGaHM0/report.json`）。
- **Devin 的 Windows 运行环境**。按 `providers/devin.rs::configure` 清除 `ACP_BACKEND`。Windows 在合并进程环境、提供方设置和命名连接后移除该变量的大小写变体。真实 Windows 子进程以 ACP 替身验证三个来源均被清除，无网络请求。已登录 Devin 的原生回合仍待验（`dsh-devin-backend-alias-9bbd17cc/{baseline,fixed}.json`）。
- **OpenCode 模型范围**。按 `provider_settings.rs::save_opencode_models` 与 `providers.rs::selected_opencode_models`，在已有提供方设置中从原生目录选择最多 100 个模型。两个选模入口按保存顺序列出模型，始终保留默认项。目录探测失败时保留已存 ID。清空后恢复完整列表，已选模型的实际运行仍使用原目录。Windows 安装版用 OpenCode 1.19.6 验证从设置页保存、宿主选模范围刷新、已选但隐藏的模型完成本地回合、清空后完整目录恢复（`dsh-opencode-range-picker-qIEA8e/report.json`）。
- **原生推理档位传递**。对照 `providers.rs::validate_reasoning_effort` 与 `providers/acp.rs::acp_effort`，协议 CLI 的已公布档位保留原始 ID 和大小写。宿主普通、辅助和续接请求使用协议校验，团队设置、看板任务、架构师和工作智能体的配置保存及派发使用同一档位规则。Windows 安装版用真实 OpenCode 1.19.6 和本地端点验证同一原生会话的两轮。在各轮的 `session/prompt` 之前分别发出 `Vendor_Turbo` 与 `boost_2`（`dsh-opencode-native-effort-EYFDfF/report.json`、`acp-selected-options.jsonl`）。
- **ACP 大目录**。按原版模型目录和帧上限，支持每份目录最多 10,000 个模型，ACP 探测交换上限为 64 MiB。跨分块读取 stdout 时保留 UTF-8 字符。模型的原生推理 ID 和默认档位可往返缓存。测试使用离线 ACP 替身验证分组与旧式 10,000 项目录和分块中文模型名。
- **Windows 命名连接环境**。按 PandaCode `providers.rs::run_inner` 与 `connections.rs::Connection::apply` 的覆盖顺序，在 Windows 按大小写不敏感的变量名叠加环境。提供方覆盖全局，命名连接覆盖提供方，显式配置目录优先。CLI 探测和实际运行使用同一合并规则。隔离的 Windows 安装版 DSH 0.2.1-rc.5 用真实 Pi 1.5.2 验证「默认 → North → South → 默认」，并用 Codex 0.169.1 验证从目录模型直接切入 Pi North。六轮走本地模拟模型端点，核对实际请求、勾选和落盘绑定（`dsh-named-picker-direct-2aloMR/report.json`）。
- **命名连接保存回滚**。状态段先写盘，再更新内存。注入 `ENOSPC` 后，原有连接、宿主模型和上下文版本均保留。Codex 原生目标仍可读取，`/compact` 仍可排队（`dsh-rollback-epoch-proof.mjs`）。
- **跨 CLI 选模后立即切换上下文**。按 `storage.rs` 的会话配置更新，在宿主记录已确认的模型选择后更新会话上下文版本。普通跨 CLI 选模使旧原生续接、Codex 目标和每任务设置立即失效。同 CLI 换模型沿用会话。命名连接应用失败并回滚时继续沿用旧状态。Windows 安装版验证 Codex Sol → Astra 保留线程、暂停的目标和快速档。再切到 Pi、未发送就切回 Codex，首条消息使用新线程和默认档，前文各出现一次，第二条消息续接新线程（`dsh-codex-cross-cli-context-7kCRJu/report.json`）。模型请求使用本地模拟端点。
- **Codex 默认模型冷启动**。对照 `model-catalog.ts::modelChoices` 与 `storage.rs`，已检测到 Codex 程序时，宿主目录始终接纳 `default`。加载中或探测失败时只提供默认项，具体模型仍以成功探测的目录为准。切换对话模型时清除先前模型的推理档位，选模弹层的推理控制作用于当前对话。隔离 Windows 桌面把 Codex 的 `model/list` 暂停后，从高推理 Pi 选入 Codex「默认」，确认宿主请求未附带旧档位。目录仍未恢复时，真实 Codex 0.169.1 已使用测试配置中的 Sol 完成首轮，前文只传入一次。恢复目录后，具体模型也可以选择（`dsh-codex-default-cold-{BHWTpO,IvUMfy}/report.json`）。
- **普通 CLI 选模解除命名连接**。对照 `main.ts` 的普通模型选择及 `connections.rs::fresh_context`。会话模型和连接通过同一次后端维护事务应用，普通模型使用默认配置，仅调整推理等级和使用当前 Pi 专属目录时沿用当前连接。选择器丢弃提交前发起的过期连接列表请求。独立写入路径不会被更早的 Pi 专用接口处理，兼容回退须先确认旧接口支持组合写入或确认当前会话无分配。Windows 安装版暂缓连接清单响应，通过普通模型和「最近使用」从 Pi North 选入 Codex，均在旧响应返回前确认已清除分配。调整 Pi 推理等级时 North 绑定保留，随后分别用 North 和默认配置完成真实 Pi 回合（`dsh-delayed-connection-assignment-{5uwY5A,XpJx78}/report.json`、`dsh-delayed-connection-recent-effort-wN7Fmd/report.json`）。
- **选模失败保留自动继续预约**。按 `storage.rs` 的用户消息清理规则及 `connections.rs::fresh_context`，限额管理只在选模确认后处理模型变化。保存连接失败及模型回滚期间，限额面板保持原记录，定时恢复等待事务结束。确认使用同一模型的新连接后，预约保留原 ID 和重置时间，并更新连接和上下文版本。隔离 Windows 安装版用真实 Codex、本机 429 和单次写入失败验证了命名与默认连接的回滚、原模型恢复和预约勾选。同模型成功换连接后也保留了预约（`dsh-limit-selection-rollback-{8ulklD,UbRldI}/report.json`）。测试时钟另验证回滚后的预约达到重置时间时只排队一次。
- **本机原生会话导入与续接**。隔离安装版 Electron 使用真实 Codex、Claude Code 和本地模型端点。两者从当前默认 CLI 配置读取历史，在原工作目录对应的 DSH 工作区显示已有用户和助手消息。首次导入和重复导入均未请求模型，重复导入返回同一 DSH 会话。关闭并重开桌面后，两个 CLI 都使用原生会话 ID，只将新提示提交给 CLI。历史文字和工具摘要由 DSH 持久化，续接锚点由引擎单独保存。Codex 的自动标题使用临时线程，未出现在复验目录中。（`dsh-native-import-desktop-ZFWHsC/report.json`、`dsh-claude-import-desktop-64nM5F/report.json`）
- **Codex 原生会话派生**。按 `command_operations.rs::fork_thread` 发送 `thread/fork`，设置 `excludeTurns` 和 `deferGoalContinuation`。隔离安装版 Electron 搭配真实 Codex 0.169.1 和本地模型端点，从模型弹层派生会话，显示继承的历史和暂停目标，预算保持 1,080 Token。派生和打开期间零模型请求。原会话沿用原线程，关闭并重开桌面后派生会话沿用自己的原生线程。两边各自只提交新提示，本地上游也未收到对方的新消息。隔离原生协议探测另核对活动目标继承和零模型请求。（`dsh-codex-fork-desktop-fXms2f/report.json`、`dsh-fork-goal-probe-zqEe8l/proof.json`）
- **Codex 改名、归档与恢复**。隔离安装版 Electron 搭配真实 Codex 0.169.1，通过 DSH 会话菜单改名与归档，正常关闭并重开后，在已归档列表恢复。逐项核对 SQLite、原生会话列表和记录文件，三项操作各发出一次原生 RPC，模型请求为零。恢复后的下一轮沿用同一个原生线程，仅提交新提示。独立协议验收重复归档、重复恢复及缺失线程。宿主的已归档列表在重启后偶尔显示旧标题，恢复并打开后显示保存的名称。（`dsh-codex-lifecycle-desktop-DrdfPD/report.json`、`dsh-codex-lifecycle-replay-XRenNF/proof.json`）
- 本轮全量测试 1814 项，1811 通过、0 失败、3 跳过。语法与 Hook 检查覆盖 201 个文件。
- **账号池自动换号**（`dsh-pool-desktop-GactC1/proof.json`）。隔离正式安装版 Electron 使用真实 Codex 0.169.1，两套独立的 CODEX_HOME 分别连接本地测试端点。第一轮使用默认连接成功。第二轮默认连接收到结构化 429，插件在同一宿主回合自动换到备用连接。备用请求携带第一轮历史，沿用同一个 Codex 原生线程 ID。两轮都以 completed 结束，宿主只有两条人工输入，本地两份凭据文件分别与各自的初始内容一致。该场景验证本地端点报限额后的实际迁移路径，商业账号的真实配额仍待验。
- **Codex 每任务快速模式**（`dsh-fast-tier-desktop-1QrN8U/proof.json`）。在隔离正式安装版 Electron 中为同一会话发送三条普通消息。第一条用默认设置，第二条从模型弹层勾选「快速模式」，第三条取消勾选。真实 Codex 0.169.1 向本地 Responses 端点发出的三次请求中，只有第二次携带 `service_tier: "priority"`。三个宿主回合均成功。验收覆盖档位传递，供应商的响应速度和计费未测量。
- **输出期间切换快速模式**（`dsh-live-tier-desktop-niI2Wv/proof.json`）。在正式安装版 Electron 的同一个 Codex 会话中，先等本地端点收到请求并保持响应流打开，再在模型弹层勾选或取消快速模式。两次均在当前回合结束前确认开关及持久设置已更新。端点依次收到默认档、priority、默认档，三个回合均正常完成。
- **Codex 目标控制**（`dsh-goal-controls-desktop-KYa8hM/proof.json`）。正式安装版 Electron 的模型弹层中，在输出期间创建预算为 1400 token 的目标，依次暂停、继续和清除。逐次查询真实 Codex 同一线程的 `thread_goals` 表，状态依次为 active、paused、active，清除后记录消失，前三步预算均为 1400。暂停会结束当前原生回合，面板等宿主确认该回合结束后才允许点击继续。 暂停中的状态由引擎按驱动实例保存。回归测试保持回合未结束，验证提前恢复不会发送给驱动。桌面复验在暂停后关闭并重新打开模型弹层，再恢复和清除目标，同一线程的预算保持 1400（`dsh-goal-controls-desktop-eMuYhC/proof.json`）。
- **空闲会话的目标正文**。桌面实测在预算留空时，旧版本把目标正文开头的 `--tokens=17` 转为预算并截掉该前缀。修复后，同一原生线程保存完整两行正文、预算为 null，清除成功（`dsh-goal-controls-desktop-bk7y0b/proof.json`）。回归测试另覆盖显式设置预算 500 的情况。
- **目标操作期间的刷新**。在安装版 Electron 中延迟一次真实的无目标查询响应，创建目标并等到面板显示执行中，再放行旧响应。修复前面板回到「当前没有目标」，修复后仍显示执行中，同一线程随后的暂停、继续与清除均成功（`dsh-goal-controls-desktop-M4Xsjz/proof.json`）。
- **Codex 目标状态与用量**。对照 `command-center.ts::goalUsage` 显示原生状态、Token 用量与已用时间。正式桌面暂停目标后显示「已暂停 · 0 / 1,400 tokens · 2 秒」，恢复后显示执行中并保留耗时（`dsh-goal-controls-desktop-DOWIo7/proof.json`）。六种状态、无限预算和跨分钟、跨小时的边界由客户端回归覆盖。
- **目标编辑与预算**（`dsh-goal-controls-desktop-4papVb/proof.json`）。按原版 `src/command-center.ts::showGoalDialog` 支持多行目标和可留空的正整数预算。正式桌面在输出期间编辑两行目标后，同一原生线程中换行与原预算 1400 均保留；输入 0、1.5 和 9007199254740992 均触发字段校验。清空预算并保存后原生预算为 null，暂停、继续仍保持 null。
- **上游验收条件**。本机 Devin CLI 状态为未登录，两家专用密钥和 MiMo 有效集群未配置，Claude/Codex 账号池均未启用且无就绪的备用账号。Command Code 的本地桌面选模和一次回复已观察到；该次隔离配置使用合成凭据，未验证供应商账号。官方本地模式及无密钥 BYOK 的独立复核中，ACP 握手成功，`session/new` 要求先登录，真实账号的续接和宿主工具待验。

### 9.1 2026-11-26 凌晨交接基线

驱动和引擎这一侧没有“做到一半”的东西了。这一轮补完的是：

- **对话中途插话**（每种协议一份，做法见 §3.2）：ACP（`src/acp-driver.js`）、Codex（`turn/steer`，`src/codex-appserver-driver.js`）、Pi / omp（`steer` 命令，`src/pi-rpc-driver.js`）、Muse（`turn/steer`）、ZCode（先存着）、Claude 这一支（流式输入）。引擎里是 `startSteerWatch`：200 毫秒看一次 inbox 的 `nextStep`，新消息交给驱动，`delivered` 的记进绑定（最多 32 条），DSH 随后为它开的 step 立即 `finish`。
- **Claude Code 的流式输入**（`src/claude-driver.js`）：原版 `providers.rs` 的 Claude 运行循环和 `providers/steering.rs` 的 Claude 状态机逐个函数移植（握手、开场提示词、回声、后台 agent 和子 agent 的后台命令的几种等待、`claude_end_idle` 等）。对话回合改走它（引擎的 `startTurn` 在 `liveInput` 下直接交给它），worker 的一次性 argv 不变。GLM / MiMo 走同一份驱动。
- **Claude 这一支的权限**：对话回合带 `--permission-prompt-tool stdio`，`can_use_tool` 转给 DSH 的审批卡片；计划模式下安全的只读放行（`src/plan-reads.js`）；`AskUserQuestion` 谢绝（§3.3）。
- **图片**：Claude 这一支的对话回合能带图了（`src/images.js` 里加了它的块，放在流式输入那条 user 消息里），这些路由声明图片输入。
- **`--include-hook-events`** 由检测器问一次 `--help` 决定（`src/detect.js` `claudeListsHookEvents`，检测结果上的 `hookEvents`），驱动只读答案——没有测试会因此启动一个 CLI。
- **一个只在插件自己的接线下才出现的问题**：`src/index.js` 给引擎的是包过驱动的 runner，GLM / MiMo 的驱动经它再启动进程时会被改派回自己，于是一轮在自己里面又起了一轮（内层是丢掉了 `extraArgs` 的一次性形式，外层读到的是纯文字）。以前外层靠“最终文本回退”碰巧还能显示回复，但没有流式、工具卡片、用量，也没有权限参数和主导简报；换成流式输入后直接失败。现在驱动启动进程时带 `fromDriver: true`，这样的运行直接交给被包住的 runner（`src/runner-drivers.js`）。`test/harness-drivers.test.mjs` 有一条按插件自己的接线写的测试，`tools/e2e/engine-turn.mjs` 也改成这个接法。
- **程序的查找与启动**（`src/launch.js`，原版 `providers/launch.rs` 和 `providers.rs` `executable`）：查找目录从只有 PATH 扩到原版的那一串（用户目录下的工具目录、版本管理器的 Node、`%APPDATA%\npm`、WinGet、npm / pnpm 的全局目录……）；随桌面应用打包的 ZCode / Devin；ZCode 的那份跑在 Electron 上；npm 的 `.cmd` shim 直接启动它所在包声明的入口，不再经 cmd.exe（以前带换行的提示词会被截断、`%名字%` 会被展开）；子进程的 PATH 补上这些目录。此前的 cmd.exe 兜底后来已移除（§7 第 6 条）。
- **Devin 的模型发现**（`src/model-discovery.js` `devinModels`）：照 `devin.rs` `models`，两个进程各开四个空会话、逐个切换模型读它自己的思考档位、用完删掉会话。
- **每家 CLI 的设置**（`src/harness-settings.js`、`src/routes.js` 的 `/harness-settings*`、`client/client.js` 的 `HarnessSettingsPanel`）：程序路径的覆盖（可以是桌面应用自带的那份）、全局和每家自己的环境变量；运行、模型发现、检测版本都带上。设置页「提供方」下面能改，预览里点过、存过、拒过（非法变量名得到原版那句话）。
- **实测脚本**：`tools/e2e/engine-turn.mjs` 多了 `--steer [<text>]`、`--steer-after <ms>`、`--approve`。

全量测试 1358 项，1355 通过、0 失败、3 跳过（57 个测试文件）；`npm run check` 116 个文件通过。

还没做的都在 §7 里；和原版的出入集中在 §7 第 2、3、5、6 条。只有你能在桌面端确认的在 §8（第 1–16 条）。

## 10. 后续功能候选

**Codex 全局偏好**。按 PandaCode 的 `command_operations.rs::{preferences,feature_inventory}`，展开默认 Codex 提供方或 Codex 命名连接可进入同一偏好面板。只读取回复风格和原生公布的 beta、stable 布尔项。保存通过对应配置的 app-server 写入，布尔项在同一进程内重新校验原生目录。确认绑定所选程序、命名连接及环境版本，过期确认返回冲突。保存后重新读取生效值，并沿用原生配置覆盖状态。

Windows 安装版从 npm 包加载插件，用两个隔离的 Codex 配置目录核对默认页面和命名连接页面。面板显示 69 个可编辑原生开关，可按名称或原生键筛选，列表在桌面视口内独立滚动。默认项从面板保存回复风格，命名连接经原生接口保存回复风格和一个功能开关。两个 TOML 文件及原生回读值分别验证，跨配置使用旧确认返回 409。全过程零模型请求。见 `dsh-codex-global-preferences-desktop-ZkkXb9/proof.json`。

**Codex 原生终端续接**。根据 PandaCode 的 `task_controls.rs::start_harness_terminal` 和 `terminal.rs`，模型菜单可用当前目录、模型、推理强度、权限和绑定的 Codex 原生会话直接启动交互终端。它复用宿主 PTY 和看板终端组件，仅在本机开放。启动前读取原生目标并校验连接及会话配置。活动目标须先暂停。宿主维护期间保留待发消息，确认终端进程退出后才恢复投递。终端中的消息留在 Codex 原生历史中。未建立绑定的会话和带额外启动参数的命名连接仍待支持。

**原生终端斜杠入口**。对照 PandaCode `slash_commands.rs`、`main.ts::openHarnessConsole` 和 `terminal.ts`，`/console [命令]` 从当前可见会话打开原生终端，可重新打开仍运行的同一终端。可选命令是单行斜杠文本，最多 4,096 个 UTF-16 代码单元，且需放进一次宿主 PTY 写入。终端显示可见文字并完成历史回放后才启用「插入命令」。插入通过一次括号粘贴写入，焦点回到终端，由用户按 Enter 执行。可选参数随宿主命令结果保存在当前会话。

隔离 Windows 安装版从 npm 包加载插件，搭配 Codex 0.169.1 验证 `/console /status` 自动打开独立终端、双击仅写入一次括号粘贴、没有回车、插入后焦点回到终端。收起后发送不带参数的 `/console` 复用同一终端，整个过程只有一次启动、零模型请求。减少透明度时面板关闭模糊。见 `%TEMP%/dsh-codex-native-console-desktop-Ik97nl/report.json`。

**CLI 专属终端命令**。对照 PandaCode `slash_commands.rs::apply_terminal_names`、`slash_commands/claude.rs` 和 `slash_commands/kimi.rs::terminal_commands`，Kimi 优先展示 ACP 公布的命令和别名，其余原生终端命令按终端分组。Claude Code、GLM 和 MiMo 按 CLI 公布的终端标记分类，Claude Code 还识别原版的兼容命令。宿主命令及技能保有同名优先级。精确的命令名排在描述命中之前。Tab 将选择写入 `/console /命令` 草稿。直接提交已识别的命令时通过宿主命令通道打开终端，保留参数中的空格。附件留在原草稿，换到另一 CLI 后旧提交需重新选择。流程预检排除专属终端命令。

Windows 安装版使用隔离配置、Codex 0.169.1 和本地推理端点复验。终端读到主对话历史并完成一轮问答。收起再打开后终端标识相同，主对话等待期间新增模型请求为零。确认结束终端后，主对话沿用同一原生线程，待发消息只发出一次，请求包含终端问答。在终端执行 `/exit` 自然退出后，主对话也续接同一线程。Windows 原生终端避免 xterm 重复发送颜色与焦点回报，保留正常键盘和粘贴。复验中 152 个终端请求无服务错误，宿主保持连通。见 `dsh-codex-native-console-desktop-M1GsyQ/report.json` 和同目录的桌面截图。

**其他 CLI 的原生终端续接**。Claude Code、GLM、MiMo、Kimi、OpenCode、Pi 和 Oh My Pi 共用同一终端面板、PTY 和宿主会话占用机制。成功回合保存工作目录和启动配置指纹。连接版本、环境或工作目录变化后，先在新配置中完成一轮再开放续接。旧存档也在下一次成功回合补齐该字段。模型菜单按当前 CLI 显示入口，GLM 和 MiMo 保留各自的连接与凭据。Pi 和 Oh My Pi 只在完全访问模式开放。Oh My Pi 19.2 的交互 CLI 使用 `--resume`，与 PandaCode 的 `providers/pi.rs` 和实机命令一致。在完全访问模式下显式选择 Oh My Pi 的 `yolo` 审批模式，与现有 RPC 路径一致。

Windows 安装版通过隔离配置和本地推理端点验证 Claude Code 2.1.325 与 OpenCode 1.19.6。两个终端都读到主对话历史，在终端另发一轮后收起并重新打开，保持同一个终端。主对话在终端持有会话时无新增推理请求，确认关闭后只发送一次待发消息，并携带终端中产生的历史。各自新开的终端执行 `/exit` 后也能回到原生会话，宿主保持连通。见 `dsh-claude-native-console-desktop-2yOmqR/report.json` 和 `dsh-opencode-native-console-desktop-hWbH9D/report.json`。

Windows 直接用真实 Pi 与 Oh My Pi 核对 RPC 会话在 ConPTY 中读取历史，并向本地端点发送带有此前问答的新请求。Kimi 2.7.3 也用同一 ACP 会话在 Windows ConPTY 中读到旧回复，终端新请求带上旧问答。测试只对新建的空临时工作区确认了 Kimi 的首次信任提示。见 `dsh-kimi-native-pty-MQscdg/proof.json`。GLM 和 MiMo 已验证默认模型与凭据隔离的启动参数，真实上游还待账号验收。

**Pi 与 Oh My Pi 正式桌面往返**。隔离 Windows DSH 0.2.1-rc.5 使用真实 Pi 1.5.2 和 Oh My Pi 19.2.0，在完全访问模式下从主对话进入原生终端并返回。两份报告均记录终端持有期间待发提示 0 次，终端正常退出后待发提示投递 1 次。继续使用相同原生会话 ID，回环端点收到带主对话与终端问答的历史。见 `%TEMP%/dsh-pi-native-console-desktop-85AmhR/report.json` 和 `%TEMP%/dsh-omp-native-console-desktop-91HHax/report.json`。

**Kimi 正式桌面往返**。隔离 Windows DSH 0.2.1-rc.5 与真实 Kimi 2.7.3 在「仅可查看」下完成主对话、终端、正常 `/exit` 后的待发提示，三项主请求在回环端点各一次。终端持有期间请求总数为 3 → 3，待发请求为零。退出后续接同一 ACP 原生会话 ID，带上主对话和终端问答，宿主两轮均完成且权限仍为「仅可查看」。协议记录显示已恢复的 Plan 收到再次设置 Plan 的 `Already in plan mode`，随后同一 ID 的 `session/prompt` 成功。最终报告为 `%TEMP%/dsh-kimi-console-desktop-hYHDCN/report.json`。早期 `dsh-kimi-console-desktop-ukOs1E/report.json` 在退出后等待待发提示超时，`dsh-kimi-console-desktop-oqAQ8g/report.json` 的续接回合返回 `PROVIDER_ERROR`。`dsh-kimi-acp-resume-diagnostic-0hnc2L/report.json` 为独立协议诊断。

**Muse Code、Grok 和 Cline 原生终端**。Muse 使用 MSP 会话 ID 和对应的审批、沙箱、推理与遥测设置。Grok 使用 ACP 会话 ID，交互只读模式选用原生 Plan。Cline 从同一目录读取 ACP 任务 ID，除完全访问以外明确关闭自动审批。Windows ConPTY 分别复验 Muse 1.4.25、Grok 1.0.92 和 Cline 3.0.75 在协议对话与交互终端间往返，三个 CLI 都续接原生历史。见 `dsh-muse-native-pty-6xXDBL/proof.json`、`dsh-grok-native-pty-1Kmnea/proof.json` 和 `dsh-cline-native-pty-n5CTdX/proof.json`。Muse 的只读与工作区写入在未初始化的 Windows 环境中会出示原生沙箱设置提示。真实双向验收使用隔离会话的完全访问模式。

Muse 和 Grok 同时通过 Windows 安装版验收。模型菜单打开的终端读到主对话历史，完成终端问答后收起再打开仍是同一进程。主对话在终端持有会话时保留待发消息，确认结束后发送一次，原生会话 ID 保持一致。再次打开终端后用 `/exit` 自然退出，主对话继续同一线程，终端请求无服务错误。见 `dsh-muse-native-console-desktop-DCWNR9/report.json` 和 `dsh-grok-native-console-desktop-0ZxYxj/report.json`。

**Hermes 原生终端**。支持原策略为完全访问的本机网关 ACP 会话。启动前从当前 Hermes 配置的 SQLite 只读查询原生会话策略，核对会话归属、工作区、模型和显式推理配置。启动使用 `--resume <id> --no-restore-cwd` 并沿用原策略。配置指纹包含实际的 Hermes 配置目录，用户更换连接或原生配置后，需要先在主对话确认。独立 `hermes-acp` 程序没有交互终端。外部网关续接还缺少可核对的本机会话策略。Windows Hermes 0.23.4 的协议与 ConPTY 双向验证见 `dsh-hermes-native-pty-zUMRVw/proof.json`。

Hermes 网关会保留 ACP 回合注册的工作区 MCP。桌面回合结束时关闭该连接，直接打开终端会导致网关拒绝新消息。插件核对保存的工具连接指纹后，在终端占用会话期间另开只读本机桥接，用原生 ACP `session/load` 为同一会话重新登记，并确认网关持久化记录后才启动终端。预检没有发送聊天提示。终端退出即关闭桥接，下一轮主对话重新登记该回合自己的工具连接。

Windows 安装版使用 Hermes 0.23.4 和本地推理端点复验。终端读到主对话历史，终端问答后收起重开仍保留会话。主对话等待期间没有提交待发提示，确认结束终端后只发送一次，并带上终端问答。再次打开后执行 `/exit`，宿主继续同一原生会话。444 次终端请求无服务错误。见 `dsh-hermes-native-console-desktop-AQbgeH/report.json`。实际保存的策略也通过了变更模型、目录、权限、外部网关和工具指纹的拒绝检查，见同目录 `receipt-proof.json`。

**空白 Codex 会话的原生终端**。按照 PandaCode 的 `task_controls.rs::start_harness_terminal` 和 `context_recovery.rs::pending`，只有没有原生绑定、可见历史或待恢复上下文的空白会话可以直接打开独立终端。启动沿用会话的工作目录、连接、模型、权限与推理强度。终端开启期间主对话保留待发消息。终端问答写入独立的 Codex 会话，主对话的第一轮自行建立原生绑定。Codex 0.169.1 的无回合预分配没有可供后续续接的日志。见 `dsh-fresh-codex-trials-LEuFDG/proof.json`。

Windows 安装版使用真实 Codex 0.169.1 和本地推理端点复验。打开空白终端时模型请求为零。终端问答与主对话首轮生成不同的原生会话 ID。终端关闭前首轮消息保持排队，关闭后发送一次。之后从同一模型菜单续接已绑定的主对话，终端和主对话在 `/exit` 前后保持该绑定。86 次终端请求无服务错误。见 `dsh-codex-native-console-desktop-k6JZCZ/report.json`。

**其他空白 CLI 会话的原生终端**。沿用 PandaCode 在没有原生 ID 时省略续接参数的启动方式，扩展到 Claude Code、GLM、MiMo、Kimi、OpenCode、Pi、Oh My Pi、Muse Code、Grok 和 Cline。入口共用历史保护、会话占用、模型菜单和独立历史说明。Pi 与 Oh My Pi 保留完全访问要求。十条新路径的启动参数已用本机真实 CLI 解析，见 `dsh-blank-cli-parser-zx5BmC/proof.json`。

Windows 安装版使用真实 Claude Code 2.1.325 和本地推理端点复验。空白终端启动时没有模型请求。终端问答与主对话首轮分别生成原生会话 ID，第一条主对话消息在终端结束后只发送一次。已绑定的主对话之后仍可续接原生终端，`/exit` 后主对话沿用该绑定及其中的问答。161 次终端请求无服务错误。见 `dsh-claude-fresh-console-desktop-OmYSxJ/report.json`。

OpenCode 也使用项目启动器在真实 Windows ConPTY 打开空白终端。只读模式传入原生 Plan，打开时零模型请求，输入后只收到一次请求及回复。见 `dsh-opencode-fresh-direct-Ip1lFF/proof.json`。

**空白 Hermes 会话的原生终端**。在完全访问模式下按 PandaCode 的启动方式直接进入交互 CLI，由 Hermes 创建独立会话。启动器核对本机配置目录、外部端点和工作区路径，显式传入选定的工作区与模型。Hermes 配置仍决定工具执行后端。已有会话的续接继续核对原策略与编辑器工具指纹。

Windows 安装版使用真实 Hermes 0.23.4 与本地端点复验。打开空白终端时没有模型请求。终端问答和主对话首轮分别写入不同的原生会话。关闭终端后，首条等待消息只发送一次。已有绑定的终端仍可续接，使用 `/exit` 后主对话沿用同一绑定及对应历史。根据原生日志和 SQLite 记录复核，首次终端输入产生一轮问答及一条独立标题请求。见 `dsh-hermes-fresh-console-desktop-lFmfBC/audit-proof.json`、同目录原始报告和截图。

Devin 的终端参数已核对，隔离配置缺登录时 ACP 初始化超时，尚无同一会话的往返证据。

**GitHub Copilot 原生终端**。沿用 PandaCode 0.3.100 `terminal.rs` 中空白 Standard 的启动参数，并用 Copilot CLI 1.0.116 已验证的原生参数加入空白 Plan 和 ACP 会话的 Plan 续接。续接要求完整原生 UUID，启动前读取 Copilot 保存的工作区并与当前工作区核对。启动器通过选定的 CLI 程序检查版本，保留同一连接的配置目录及提供方设置。完整访问、额外启动参数和显式非默认推理强度会阻止启动。空白终端拒绝检测到的自动审批默认设置，工具审批仍受 Copilot 的策略和已记住的许可影响。见 `dsh-copilot-fresh-plan-standard-vUiBeI/proof.json`、`dsh-copilot-fresh-plan-standard-FgGv95/proof.json` 与 `dsh-copilot-native-audit-wIxNgD/proof.json`。

Windows 安装版搭配真实 Copilot CLI 1.0.116 与本地推理端点验收。空白 Standard 和 Plan 启动期间均为零模型请求，输入后各收到一轮问答。Standard 显示原生手动审批。Plan 从主对话续接同一个 ACP UUID，收起面板后保留原终端。执行 `/exit` 后，主对话的待发消息只提交一次，并包含原有主对话和终端问答。空白终端历史留在独立会话。验收见 `dsh-copilot-console-desktop-standard-VBRQ2T/report.json` 和 `dsh-copilot-console-desktop-plan-IyMI3s/report.json`。

**旁路回复追加到主草稿**。对照 `src/btw-panel.ts::paintThread`，用 DSH 回合结束记录确认回复已完成。通过宿主输入动作追加到当前草稿，保留已有文字和附件引用。长回复按旁路 ID 和消息序号读取全文，面板列表仍只显示有界预览。Windows 安装版搭配真实 Codex 0.169.1 和本地推理端点验收短回复和长回复，插入期间零模型请求。主动发送后，原草稿和两段回复各到达一次，沿用同一原生主线程。重启后保留旁路关联，打开面板零模型请求，追问续接原生旁路线程。报告见 `dsh-btw-submit-desktop-gWmqkr/report.json` 和 `dsh-btw-restart-desktop-a2R1rC/report.json`。[桌面截图](btw-insert-main-draft.png)

**旁路首次发送设置**。对照 `src/main.ts::applyBtwDraft`，面板复用已有模型选择器和宿主权限预设。面板与 `/btw 问题` 共用当前会话的设置草稿，首条问题被宿主接收后清除。Windows 安装版搭配真实 Codex 0.169.1 和本地端点，验证关闭再打开面板、分别通过两个入口发送。旁路用所选命名连接、GPT-6.1-Sol、高推理和只读模式。原生 `thread/start` 与 `turn/start` 记录验证了连接目录、模型、推理参数和沙箱。主会话以默认连接、GPT-6.2-Sol 续接同一原生线程。设置期间零模型请求。报告见 `dsh-btw-options-desktop-qFsCzz/report.json` 与 `dsh-btw-options-slash-desktop-RV29e8/report.json`。[桌面截图](btw-first-send-settings.png)

旁路按宿主事件序号同步用户原文和助手回复。Windows 安装版核对首条旁路原生调用的上下文，主会话的运行说明、技能目录和时间信息均已过滤。此次复验还覆盖面板重开、斜杠派发、长回复插入与主会话续接。见 `dsh-btw-options-slash-desktop-yLzRbc/report.json`。

Windows 安装版用真实 Codex 0.169.1 验证旁路的归档和恢复。通过宿主归档后，主会话的旁路入口隐藏已归档会话。恢复后重新显示关联，追问沿用原生线程。协议记录显示对同一线程各执行一次 `thread/archive`、`thread/unarchive` 和 `thread/resume`。见 `dsh-btw-archive-desktop-lF4ke6/report.json`。

`/btw` 实时监听当前会话的 `command/run`，兼容旧宿主轮询。Windows 安装版延迟首个状态请求后，命令仍可打开旁路。关闭或重进会话不会再次打开旧命令。使用同一候选包复验归档、恢复和原生线程续接，归档和恢复阶段为零模型请求。见 `dsh-btw-archive-desktop-x6rn9S/report.json` 和 `dsh-btw-archive-desktop-2a4hik/report.json`。

**Codex 后台任务**。对照 `src-tauri/src/task_controls.rs::codex_jobs`，模型选择器复用原生线程，在 Windows Codex 0.169.1 上调用 `thread/backgroundTerminals/list` 和 `thread/backgroundTerminals/terminate`，两者均带当前原生线程 ID。宿主注册 `/jobs` 打开同一个面板，保留原生 `/stop`。本机回环接口验证会话可见性与任务归属，停止前重新读取该线程的任务列表。Windows 安装版从 npm 包加载后，两个隔离会话排除跨线程停止，点击后只有所选任务收到一次停止请求，两个回合结束后列表均为空。打开面板、查看和停止均未增加模型请求。报告见 `dsh-cli-handoff-desktop-SNDnu0/report.json` 和 `dsh-codex-jobs-desktop-hA14zE/report.json`。[桌面截图](codex-jobs.png)

**子智能体排队原因**。对照 `src/worker-scheduling.ts::workerQueueReason`，调度器按依赖、并发名额、共享文件占用解释自动任务当前的等待状态。后端按实际调度状态计算原因，和工作智能体的失败、取消及检查点记录分开。Windows 安装版搭配真实 Codex 和本地端点，把并发上限从 2 调到 3 后，桌面从等待并发名额更新为等待指定智能体释放共享文件。前置任务完成后依赖解除，子任务启动时清除相应原因。打开面板及刷新无新增模型请求。报告见 `dsh-child-queue-desktop-GWRgZM/report.json`。[桌面截图](worker-queue-reasons.png)

对照 `src-tauri/src/architect.rs::eligible` 和 `resumable`，同团队、同工作树的停驻父级保留写入范围，自己的直属子任务可以继续。旧记录中多个停驻父级互相重叠时，已满足依赖的写入任务按稳定顺序推进。Windows 安装版使用真实 Codex 0.169.1、本地端点和测试专用的停驻记录，验证重叠子任务显示文件持有者名称，取消后自动启动。浏览面板与停驻记录均未产生模型请求。见 `dsh-parked-worker-scope-desktop-YVVu7G/report.json`。

按 `architect.rs` 的跨团队调度规则，新派直属写任务等待同一工作树的停驻持有者。恢复中的父级仍可推进。Windows 安装版验证等待期间零模型请求、取消等待任务后零启动、释放文件后另一任务只启动一次，并在看板更新状态。回归测试核对重启恢复及临时启动参数需要重新提交。双方都省略 `files` 的旧调用保留原有并行行为。报告见 `dsh-direct-worker-reservation-desktop-3WA9hH/report.json`。[桌面截图](direct-worker-queued.png)

Windows 安装版从 182 文件的暂存包加载插件，使用真实 Codex 0.169.1、本地模型端点和可延迟结束的测试执行器。看板取消后，执行器仍持有文件和并发名额，重叠写入与只读排队任务都没有提前发送请求。执行器结算后，两项任务各启动一次并完成，等待审查的父任务收到子任务结果。按原版 `storage.rs::workspace_root` 的规范路径比较规则，子任务派发、父级恢复和原生续接识别大小写、末尾 `\.` 及指向同一目录的联接。回归测试另核对不同工作目录可以并行。见 `dsh-worker-teardown-desktop-LmkJkj/report.json` 和 `dsh-worker-teardown-desktop-QDGgax/report.json`。

**看板任务工作树绑定**。对照 `src-tauri/src/lib.rs::prepare_task_run_in_project` 对执行目录的核对，任务开始后保留工作树绑定。加载旧状态发现任务与原生 worker 的目录不一致时，保留队列及历史，暂停投递。恢复原目录后可以手动恢复队列。Windows 安装版用真实 Codex 和两个 Git 工作树核对启动前选择、运行中及结算后改绑、原状态刷新和重启。旧记录错绑时，插话、立即发送、手动发送及恢复队列均未发出额外模型请求。修复绑定后，原线程收到一条排队回复。见 `dsh-board-checkout-nX2mIo/report.json` 和 `dsh-board-queue-rebind-1RoSQx/report.json`。

**看板文件补全**。目录扫描保留最少 64 次目录读取，再按 500 毫秒预算停止，避免高负载下的小项目返回不完整结果。定向测试模拟超过时间预算。Windows 安装版使用两个 Git 工作树，核对普通隐藏文件、根目录与嵌套 `.gitignore`、`.git/info/exclude`、工作区隔离、Tab 与 Enter 插入和重载后的草稿引用。全过程零模型请求、零 worker 启动。见 `dsh-board-mention-ignore-Q21fRH/report.json`。

**提供方默认额度**。对照原版 `agent_usage.rs` 的提供方额度入口。展开 Claude Code、GLM、OpenCode 或 DeepSeek 的提供方行可读取缓存，单独刷新会使用该 CLI 保存的默认配置。Claude 自定义端点和 API 凭据跳过订阅查询。OpenCode Go 从内联认证、`auth.json` 或只读 SQLite 读取专用凭据。Windows 安装版搭配模拟供应商响应，核对剩余额度 76.6%、40%、15%、66% 与 DeepSeek 余额 37.42 CNY。模拟刷新失败后保留上次成功的窗口及时间。减少透明度时改用实色材质，全程零模型调用。见 `dsh-provider-quota-desktop-WtT3z9/proof.json`。[桌面截图](provider-quota.png)

**Claude 命名连接额度**。对照原版 `agent_usage.rs::connection_usage`，从「提供方 → 命名连接」打开额度卡，按连接 ID 和配置版本读取缓存。显式刷新复用 CLI 启动环境。用模拟供应商在 Windows 安装版验证默认配置 76.6%、北区连接 85%、南区连接 29%，自定义端点无额度请求。回归测试覆盖编辑、删除及 CLI 配置变化时丢弃晚到响应。验收全程零模型调用。见 `dsh-named-quota-desktop-cOJpyq/proof.json`。[桌面截图](named-claude-quota.png)

**其他原生额度**。按 `agent_usage_providers.rs` 接入 Kimi Coding Plan 和 Antigravity 独立 CLI。Kimi 从默认模型定位账号，固定官方额度端点。Antigravity 验证独立 `agy` 版本并读取原生 `/usage` JSON，拒收报告中包含推理用量的结果。Windows 安装版搭配模拟响应验证 Kimi 剩余 66% 和 38%、Antigravity 剩余 75%、GLM 5 小时和月度 MCP 窗口，以及 DeepSeek 四个币种的完整余额拆分。安装版验收零模型请求。真实 `agy` 1.5.17 在隔离 API 密钥配置里返回原生不可用状态及零推理用量。真实订阅额度仍待账号验收。见 `dsh-expanded-quota-desktop-5tLMFo/proof.json` 和 `dsh-agy-usage-tqAyAi/proof.json`。

Windows 安装版从 npm 包加载插件，在「提供方 → CLI 程序与环境变量」验证两张额度卡。模拟 Kimi 接口只收到默认模型对应账号的一次查询，显示 5 小时、7 天、月度总量和月度编程额度。Windows 替身 `agy.exe` 通过版本检查后收到一次原生 `/usage`，显示 Gemini 的 5 小时和 7 天额度。两个入口均核对了重置时间、SVG 进度表和玻璃材质。展开行只读缓存，显式刷新发出各自的查询，期间模型请求为零。见 `dsh-provider-quota-desktop-Jl5zg8/proof.json`。

按 Rust 的数字及窗口类型规则补充 Windows 安装版回归。GLM 收到负数用量时采用有效剩余额度，隐藏无效的月度 MCP 窗口。Antigravity 在窗口字段为数字时从桶 ID 识别 5 小时额度，保留合法小数并隐藏无效的十六进制比例。两组数据通过对应设置行刷新，页面显示 GLM 剩余 15%、Antigravity 剩余 62.5% 和 14.2%，模型请求为零。见 `dsh-provider-quota-desktop-CEKUhb/proof.json`。

**CLI 集成配置总览**。按 PandaCode `src-tauri/src/capabilities.rs::scan_harness_configs`，右侧文件栏原有技能总览可以切换到「集成配置」，查看 MCP 服务器、Claude Hook 事件和已启用插件。列表标注项目、默认用户配置及当前会话的命名连接来源。配置读取仅返回名称与脱敏位置。隔离 Windows 安装版用两个工作区和真实 Codex 验证，默认服务器均可见，两个项目的 `.mcp.json` 独立显示，独立 Codex 配置只出现在绑定的会话。两个会话均未因查询和浏览追加模型请求。证据见 `dsh-cli-config-inventory-desktop-4B5sxL/report.json`。[桌面截图](cli-configuration-inventory.png)

**CLI 斜杠命令对照**。对照 `src-tauri/src/slash_commands.rs::catalog` 和 `src-tauri/src/recipes.rs`，技能总览使用现有流程预检的目录发现，进入「斜杠命令」后才加载。服务端按当前会话的项目和连接版本读取，最多并发三项，返回命令名称与可用状态。Windows 安装版在两个隔离工作区核对项目私有命令、命名连接私有技能、原生 `/review` 和目录状态。两个项目浏览期间均为零模型请求。桌面分别滚动两个方向，核对了固定命令列、固定表头及 SVG 状态标记。见 `dsh-cli-command-matrix-desktop-lXI8WU/report.json`。[桌面截图](cli-command-matrix.png)

**跨 CLI 同名技能比对**。按 PandaCode `src-tauri/src/skills.rs::content_hash`，点击「CLI 技能总览」中的「比对内容」后，比较 `SKILL.md` 和资源文件的相对路径与原始字节。结果显示一致、不同或部分来源无法比对，保留项目、用户与命名连接的来源标签。同一文件路径被多家 CLI 发现时共用摘要，平铺技能按 `SKILL.md` 参与比对。Windows 安装版搭配真实 Codex 0.169.1 和本地模型端点，从 npm 包加载插件，核对一致、资源文件变化、无法完成比对、Enter 与空格激活、切换工作区和解除命名连接。两个会话在浏览和比对期间均为零新增模型请求。工作区副本另验证 SVG、减少透明度和源文件摘要保持一致。见 `dsh-skill-compare-desktop-B3Xsfr/report.json`、`dsh-skill-compare-desktop-yuDVlW/report.json`。

**跨 CLI 技能部署和状态**。按 `src-tauri/src/skills.rs::{activate,status,matrix}` 和 `skills/adapter.rs::surface`，在技能总览选择现有技能来源，预览并确认后把 `SKILL.md` 和资源部署到 Codex 或 Claude Code 的文件目录。目标支持项目、用户和当前会话的命名连接。部署基线以文件摘要和目标目录持久化，界面区分未部署、已部署、来源有更新、本地有改动、文件缺失以及未托管副本。已修改的内容和未托管目录会保留。确认时重新核对来源字节和目标状态。按原版扫描本地技能内容，界面只列规则、文件名和行号。替换文件通过暂存目录和 SQLite 部署日志进行，测试验证进程退出后可重新确认并继续。

按 `skills.rs::deactivate` 和 `skills/adapter.rs::remove_folder`，停用时逐项核对已部署文件，只移除仍匹配基线的文件。项目部署按照 Git 的 `info/exclude` 位置添加本地规则。多个关联工作树共用 Git 排除文件，各自持有独立标记。停用后目录还有保留内容时继续保留规则，目录为空时才移除该工作树的标记及规则。手工排除规则保留。

Windows 安装版从 npm 包加载插件，凭隔离项目的合成技能验证确认前零写入、部署后重启识别、更新、保留手工调整、恢复缺失副本及第二项目隔离。磨砂面板使用 SVG 状态图标，在减少透明度设置下使用实色背景。部署流程及第二项目均为零新增模型请求。验收报告见 `dsh-skill-deploy-desktop-Ab0Yqj/report.json`。

Windows 安装版从新版 npm 包加载插件，验证项目部署写入 Git 排除规则，完整停用移除两项托管文件及插件规则，并保留既有手工规则。修改一个资源并新增一份文件后，键盘确认只移除仍匹配的 `SKILL.md`，保留两份文件和排除规则，将焦点移到结果提示。两个工作区的部署与停用均为零新增模型请求。测试另覆盖旧版缺少逐文件摘要时的停用，以及中断后重新确认。验收报告见 `dsh-skill-deactivate-desktop-bbl5r9/report.json`。

**本机技能库**。对照 `skills.rs::import_as`，现有目录中的技能可显式保存到本机。SQLite 同一事务写入文件和版本元数据，确认同时绑定来源、文件摘要和旧版本。库中副本可在原路径离线时用于部署。替换库中版本后，当前项目及连接中的已部署副本仍按原基线判断是否需要更新。部署前继续检查选定版本的内容。当前入口覆盖本机已发现的技能，保留库中最近确认的一个版本。

Windows 安装版从 npm 包加载插件，验证键盘预览和保存、预览期间零部署写入、重启读取同一保存记录，以及更新库中版本后命名连接文件仍保留旧内容。移走原目录后，用技能库将新内容部署到该命名连接。技能操作期间为零新增模型请求。见 `dsh-skill-library-desktop-hJLLpK/report.json`。

对照 `skills.rs::remove`，从库中移除前查询所有工作区和命名连接的部署记录。已有记录按同名技能保护，包含正在写入或恢复的部署。移出确认只对应当前库版本，同一事务删除该记录及所保存文件。原始目录和未托管副本继续保留。

Windows 安装版验证了第二工作区能看到另一命名连接造成的移出限制。停用最后一个托管副本后，键盘预览可用，确认移出后焦点回到结果提示。原始文件、手工编辑及未托管副本保留，重放旧确认返回冲突。操作期间零新增模型请求。见 `dsh-skill-library-remove-desktop-435P8i/report.json`。

**跨 CLI 规则部署**。对照 `src-tauri/src/skills/adapter.rs::{surface,write_block,remove_block}`，在现有「CLI 技能总览」输入名称和 Markdown，使用相同的规则标记写入 Codex 的 `AGENTS.md` 或 Claude Code 的 `CLAUDE.md`。项目使用 Git 工作区根目录，用户与命名连接沿用各 CLI 的配置目录。预览从会话解析目标，确认令牌同时绑定目标、现有文件版本、动作和草稿。部署与停用保留相邻文字、文件换行和 BOM。匹配已记录摘要的区块才可更新或停用。项目中由规则部署新建的文件使用本地 Git 排除，插件移除该文件后清理其排除条目。详见 [规则部署验收](#11-规则部署验收2026-11-28)。

**跨 CLI 续聊记录**。对照 `src-tauri/src/storage.rs` 的切换记录及 `src/provider-handoff.ts` 的历史归属，使用宿主会话事件和回合尾部扩展位，从已完成的助手回复读取实际 CLI 和模型。回合末尾使用 SVG 磨砂条显示切换，展开只展示两侧模型。宿主加载更早回复时会补齐跨页边界。Windows 安装版从 npm 包载入插件，用真实 Codex、Pi 与本地模型端点验证第一条 Pi 回复旁出现一条 Codex → Pi 记录。单独选模、同 CLI 换模型与连接均无新增记录。Enter 展开为零模型请求，减少透明度时关闭模糊。见 `dsh-cli-handoff-desktop-BaaQMk/report.json`。[桌面截图](cli-handoff.png)

**资源用量快照**。对照 `src/resource-usage-settings.ts` 与 `src-tauri/src/lib.rs::get_metrics`，「设置 → 智能体 → 资源用量」按需采集 DSH 后端常驻内存、运行中的 DSH 会话、活动的插件工作智能体、看板终端和插件数据文件的占用总量。路由只返回合计和采集时间。Windows 安装版验证了刷新时间、真实看板终端打开和关闭时计数变化，以及隔离 Codex 回合运行和完成时的会话计数。查看资源面板及刷新均无模型请求。减少透明度设置会关闭模糊。见 `dsh-resource-usage-desktop-1Xj1Hi/report.json`。[桌面截图](resource-usage.png)

**CLI 提示缓存对照**。对照 `src-tauri/src/capabilities.rs::{cache_alignment,instruction_delivery}` 和 `src/capabilities-panel.ts`，「提供方 → 用量活动 → 提示缓存」按 7、30、365 天汇总本机日志已报告的读取和写入量，并通过框架能力表显示固定指引方式。复用用量日历中已去重的逐请求记录。Windows 安装版以真实 Codex、本地 Responses 端点及隔离 Claude 日志样本核对，30 天分别读取 30,017 和 12,500 Token。两者明确报告写入 0，Pi 显示未报告。切换到近 7 天排除旧记录，按 Claude 筛选只显示该框架，两个操作均未增加模型请求。见 `dsh-usage-cache-desktop-I1nU7m/proof.json`。[桌面截图](usage-cache-alignment.png)

**任务流程预览**。对照 `src/recipes.ts::mountRecipes`，选中流程即从现有面板查看说明、原始步骤及当前 CLI 的逐步预检，阻断时隐藏运行入口。界面同时显示原始命令、替代提示和缺少的依赖。Windows 安装版搭配真实 Codex 和本地 Responses 端点，验证检查期间零模型请求、可编辑和取消、阻断流程无法运行，以及通过后依次执行三步。见 `dsh-recipe-preview-desktop-LXhHQD/proof.json`。[桌面截图](recipe-preview.png)

**项目设计批注**。对照原版 `src-tauri/src/design.rs` 和 `src/design-canvas.ts`，插件读取项目中的 `.pandacode/design` 并兼容原版矩形坐标批注。用户在磨砂右栏选择画板、填写 CSS 选择器及可选源码行号，可保存、解决、删除或追加到当前会话草稿。Windows 安装版验证了宿主 HTML 预览、草稿保留、增删、正常重启恢复、减少透明度及纯文本模式下高亮第 256 行，上述操作均无额外模型请求。宿主沙箱隔离渲染 DOM，画板内的元素点选仍需要宿主接口。真实 Codex 0.169.1 通过本地 Responses 端点在同一原生线程读取批注、经原生审批解决，再切到「仅可查看」读取结果，写工具已从只读目录移除。另一个项目的记录保持独立。证据见 `dsh-design-preview-boundary-7WvTp1/report.json`、`dsh-design-review-native-text-MlH9Rc/report.json` 与 `dsh-design-codex-desktop-oJE1cj/report.json`。[桌面截图](design-review.png)

**本地服务入口**。对照原版 `src-tauri/src/local_servers.rs` 和 `src/browser.ts`，右侧「文件」工具栏列出本机 TCP 监听项。Windows 使用 `Get-NetTCPConnection`，macOS 和 Linux 使用 `lsof`，Linux 可回退到 `ss`。窗口打开和刷新只读取系统监听表，点击后才由 DSH 原生浏览器访问。隔离 Windows 安装版验证两个真实服务的 IPv4 和 IPv6 页面、停止后的刷新、Esc 焦点恢复及减少透明度，交互全程零额外模型请求。macOS 和 Linux 由协议输出样本覆盖。证据见 `dsh-local-services-desktop-8fbwDI/report.json`。[原生浏览器截图](local-services-browser.png)

| 优先级 | 原版行为 | 在 DSH 中的落点 |
| --- | --- | --- |
| 已接入并完成桌面验收 | **项目内搜索**。PandaCode 0.3.100 的 `src/search-panel.ts` 并行请求 `search_files` 和 `search_text`，分别见 `src-tauri/src/workspace/file_search.rs` 和 `src-tauri/src/workspace/text_search.rs`。正文支持区分大小写、全字、正则、文件分组和行内高亮。 | 右侧「文件」工具栏按当前授权会话的目录查找文件名和正文。`src/routes.js` 的 `POST /project-content-search` 由 `includeNames` 开启文件名搜索，复用 `src/task-file-search.js` 的有界文件索引。正文由 `src/project-content-search.js` 优先使用宿主 ripgrep。文件名按字面查询，正文正则错误时仍可使用文件名结果。两类结果共用宿主原生预览，正文附带行号。 |
| 已接入并完成桌面验收 | **跨 CLI 技能来源总览**。见原版 `src-tauri/src/capabilities.rs::{skill_roots,scan_skill_dirs}` 和 `src-tauri/src/skills.rs`。 | 在右侧「文件」工具栏打开磨砂表格，按名称或 CLI 筛选 Codex、Claude Code、Pi、DeepSeek、OpenCode、Kimi Code 和 Cline 的项目与用户技能。接口使用宿主会话授权，仅返回技能名和脱敏来源。Windows 安装版已验证同名归组、命名连接切回默认、两个工作区隔离、Esc 焦点恢复以及减少透明度（`dsh-skill-inventory-desktop-7GmKZw/report.json`）。另用相同面板验证 OpenCode、Kimi Code 和 Cline 的项目与用户来源、同名归组、筛选和零模型请求（`dsh-skill-inventory-extra-cli-x271HV/report.json`）。OpenCode 专用连接目录与默认来源并列的行为由单元测试覆盖。[桌面截图](skill-inventory-extra-cli.png) |
| 已接入并完成主要桌面验收 | **会话对照**。见原版 `src/thread-tiles.ts` 和 `src/tile-layout.ts`。最多六条会话并排，焦点会话保留原生交互。 | 左侧会话菜单可加入对照，右侧磨砂标签显示最多五条后台会话。每张卡片读取宿主可见文字的最近 32 条用户和智能体消息，包含流式回复。点击标题时使用原生会话导航，减少透明度时使用实色材质。Windows 安装版用两个真实 Codex 会话和本地 Responses 测试端点验证主视图的原生审批、后台流式文字、切换、移除、关闭标签释放引用，以及退出重开后恢复对照列表。浏览、切换、移除及重开未增加模型请求（`dsh-session-comparison-product-QMZbkJ/report.json`、`dsh-session-comparison-lifecycle-mOl7Qk/report.json`）。六会话上限由客户端测试覆盖。[桌面截图](session-comparison.png) |
| 已接入并完成桌面验收 | **运行中的智能体**。见原版 `src-tauri/src/agents_dock.rs` 和 `src/agents-dock.ts`。在全局入口汇总运行及等待处理的任务。 | 左下角「智能体活动」订阅 DSH 会话状态，显示运行中、待审批、待审阅计划、待回答及可用的项目和模型信息。宿主状态未提供统一的开始时间，因此面板省略运行时长。隔离安装版用真实 Codex 和本地 Responses 端点验证后台运行、原生审批和普通问题（`dsh-agent-activity-desktop-UmwZCK/report.json`、`dsh-agent-activity-question-KqEN1P/report.json`）。原生 DeepSeek 路由通过本地 Messages 端点调用 `exit_plan_mode`，桌面显示「待审阅计划」，可用 End 和 Enter 返回宿主计划卡。点击「同意执行」后，宿主把批准结果送回同一会话并实时移除条目。面板打开与键盘跳转均为零模型请求（`dsh-agent-activity-plan-X0NxLY/report.json`）。[桌面截图](agent-activity.png) |
| 已实现并完成 Codex 桌面验收 | **会话进度快照**。见原版 `src-tauri/src/progress.rs`、`src/progress-pip.ts` 和 `src/progress-marks.ts`。智能体发布的截图或 SVG 草图按会话编号，用标注说明每次视觉迭代。 | DSH 标题栏的磨砂面板提供时间线、播放、标注、滑块对比和放大查看。截图和 SVG 的栅格化结果保存在 SQLite。读取和清空限定本机同源请求及可访问的会话。Codex 在新建和续接时同时获得动态工具及按回合关闭的认证 MCP 服务。隔离安装版搭配 Codex 0.169.1 和本地 Responses 端点，使用 GPT-5.4 回合经 DSH 原生审批发布项目 PNG 及 SVG 草图，复验复制后的媒体、两版对比、重启持久化、跨会话 404、取消与确认清空。回看、重启后读取与清空均为零模型请求。隔离测试中的 GPT-6.2-Sol 回合未公布工具。证据为 `dsh-visual-progress-desktop-Wyiq7Z/report.json`。[桌面截图](progress-comparison.png) |
| 已实现并完成桌面验收 | **从本机导入原生会话并续接**。原版 `conversation_import.rs` 读取 Codex 和 Claude Code 历史，按原工作目录归入项目，按框架及原生 ID 去重。 | 标题栏「导入」从当前默认 CLI 配置读取历史文字和工具摘要，复用 DSH 会话及工作区。重复导入可打开原 DSH 会话，发送新消息时沿用 CLI 原生会话 ID。桌面重启、去重和导入期间零模型请求均已验证，见 §9。 |
| 已实现 | **回合结束后运行项目检查**。原版从项目清单选 `npm test` 或 `cargo check`，只在空闲的普通项目回合后运行。失败时生成一条可编辑、可取消的修复消息，同一次手动发送最多触发一次自动修复。见原版 `src-tauri/src/checks.rs` 和 `src/turn-checks.ts`。 | `src/turn-checks.js` 使用 DSH 的项目权限和原生会话输入队列。桌面实测见 §9。 |
| 已接入并完成桌面验收 | **用量日历**。原版 `src/usage-heatmap.ts` 按日显示 Token，`src/usage-ledger.ts` 对没有用量日志的框架回退到已发送提示数。 | DSH 从当前 CLI 配置和账号目录读取 Codex、Claude Code 本机日志，只返回按日计数，按请求去除累计通知、归档副本及流式重复，再用宿主已发送提示作为回退。隔离安装版以真实 Codex 和本地端点逐笔核对 4,016 Token，包括两次手动请求和一次自动标题，桌面验证筛选、方向键及深浅主题（`dsh-usage-calendar-desktop-nmcAZb/proof.json`）。Claude 的去重和模型归属覆盖日志样本。原版 `src/usage-ledger.ts` 的模型与日期明细已接入最近 7、30、365 天视图。隔离安装版以真实 Codex 的两个模型验证当天合计 4,080 Token，并用一条旧归档样本验证日期范围（`dsh-usage-breakdown-desktop-Xw3oxp/proof.json`）。统计口径限于可读日志和 DSH 记录。对照原版 `src-tauri/src/usage_ledger/pricing.rs`，逐请求按普通输入、缓存读写、输出和长上下文费率估算，公开 LiteLLM 价目表缓存 24 小时，离线用已保存或随包费率。桌面用隔离账本核对三次已定价请求合计 US$1.55759，并保留两条未定价记录（`dsh-usage-pricing-desktop-0x2pCN/proof.json`）。参考 `src/usage-cost-chart.ts`，费用趋势在 7、30 天按日汇总，365 天按周汇总，并标出含未定价请求的时段。安装版桌面用真实 Codex 本地端点及隔离 Claude 日志样本验证分框架堆叠、鼠标与键盘操作（`dsh-usage-trend-desktop-RuMBsC/proof.json`）。供应商账单对账仍待验。 |
| 已接入标题栏并完成桌面保存验收 | **会话 Markdown 导出**。原版 `src-tauri/src/task_controls.rs::export_task` 按消息保存顺序导出标题和角色，限制 8 MiB。 | 插件使用宿主会话记录生成 UTF-8 Markdown，按会话授权，预览后复制或保存。隔离安装版两段真实 Codex 会话均写出文件，逐字节与预览一致。实际发给模型的 Quiet tools 隐藏指引、工具数据与其他会话未导出，保存未发起模型请求（`dsh-session-export-desktop-WKpe2c/proof.json`）。Markdown 命令采用 `/export-md [文件名]`，保留宿主 `/export` 的 ZIP 行为。通过宿主 `command/executed` 打开命令所属会话的预览。安装版实测中文文件名、取消、路径拒绝和逐字节保存，未产生 ZIP 或模型请求（`dsh-export-command-desktop-wD7uJD/proof.json`）。 |
| 已接入并完成桌面验收 | **会话内查找**。原版 `src/thread-find.ts` 从消息正文查找并在对话中切换命中项。 | DSH 使用 `sessionController.inspect` 查询本会话已保存的用户与智能体文字。大小写无关，分页显示高亮片段及宿主回合号。正式安装版实测覆盖两段会话隔离、精确命中、空结果及零模型请求。用宿主目录跳转到结果所在回合，宿主尚无公开的逐条消息跳转接口。 |
| 已实现 | **`/btw` 旁路提问**。独立对话只带主会话最近 24 KB 的文字，之后只同步新增内容。见原版 `src/btw.ts` 和 `src/btw-panel.ts`。 | DSH 复用原生会话、斜杠命令和工作区。旁路面板显示文字并支持追问、停止及新建；工具和审批通过「打开完整会话」使用宿主界面。完整会话会显示附加的上下文。 |
| 已实现 | **编辑已发送的提示并回到发送前**。从该消息前创建一条新会话，预填文字草稿，再用复制的前文启动新的原生 CLI 会话。见原版 `src-tauri/src/conversation_fork.rs::before_message`。 | DSH 从会话头部列出已发送的提示。原生分支保留该边界之前的事件，分支创建时清理继承的待发送队列。早先的入队事件可能仍在诊断日志中，所选消息不进入分支正文或模型请求。 |
| 已接入列表、预览、预检与执行 | **可复用任务流程**。原版从项目及全局 JSON 读取流程，同名时采用项目版本。运行前按提供方公布的斜杠命令和插话能力给出逐步结果。缺少命令时使用替代提示，存在阻断步骤就停止整组入队。`mcp` 是合法声明，当前 Rust 分支直接放行。见 `src-tauri/src/recipes.rs` 与 `src/recipes.ts`。 | 已在正式安装版桌面会话通过 `/recipes` 列表和具名预览，两条命令均未发起模型请求（`dsh-recipes-desktop-5oecny/proof.json`）。正式桌面使用 `/recipes check 名称` 验证 Codex 原生命令、替代提示及依赖阻断，无额外模型请求（`dsh-recipe-check-desktop-qHMx0B/proof.json`）。Claude 系列驱动会记录当前会话公布的命令及别名。正式桌面搭配真实 Claude Code 验证 44 个命令，预检支持 /deep-research、缺失时使用替代提示和依赖阻断，未新增模型调用（`dsh-claude-recipes-pxbdET/proof.json`）。ACP 驱动接收属于当前原生会话的 available_commands_update；正式桌面使用真实 OpenCode 返回的 9 个命令，验证 /review、替代提示与依赖阻断，预检未新增模型请求（`dsh-acp-recipes-lnegvI/proof.json`）。`/recipes run 名称` 已接入下一回合队列。安装版桌面用本地 Responses 验证受阻流程零请求、可执行流程的三条消息依次送达并各自结束（`dsh-recipe-run-desktop-EMSkL9/proof.json`）。单测覆盖部分入队失败及同一宿主命令 ID 重放时跳过已提交步骤。Pi 与 Oh My Pi 的预检分别通过真实 CLI 的 get_commands 和 get_available_commands 验证；Pi 在所选连接参数中指定项目模板后识别 /local-brief，Oh My Pi 识别 /model，两者对缺失命令使用替代提示（`dsh-pi-recipe-real-xfD94X/{pi,omp}-preflight.json`）。正式安装版 Electron 另在两个隔离配置中验证 `/recipes check native`：Pi 识别其配置目录中的自定义提示模板 /desktop-brief，Oh My Pi 识别 /model；桌面均显示缺失命令的替代提示与依赖阻断。从发送预检命令至报告显示，本地模型端点均收到 0 个请求（`dsh-pi-recipes-desktop-YWWPv2/proof.json`、`dsh-omp-recipes-desktop-0M82wr/proof.json`）。桌面「任务流程」入口支持 JSON 编辑与按范围保存、删除。正式安装版 Electron 验证创建全局流程、保存同名项目版本、修改内容、删除项目版本后重新显示全局版本、最后删除全局版本（`dsh-recipe-editor-desktop-VHfteY/proof.json`）。面板内预检与斜杠命令共用规划逻辑；点击运行时重新验证已审阅的计划。安装版 Electron 在玻璃面板中验证阻断时隐藏运行按钮、就绪后顺序提交三个回合（`dsh-recipe-panel-run-71tTcx/proof.json`，[桌面截图](recipe-panel.png)）。Muse Code 使用当前项目目录、所选程序与环境启动无会话日志的 MSP 进程，通过 session/start 和 skill/list 查询选择器；正式桌面验证 24 个命令中的已知项、替代提示及缺失依赖阻断（`dsh-muse-recipe-electron-9QTmza/proof.json`）。DeepSeek 按原版 deepseek.rs 扫描项目及用户技能目录，忽略不可调用或无效的元数据。安装版桌面通过 DeepSeek 会话提交预检，从命令完成日志核对自定义 /local-brief、替代提示与缺失依赖阻断；分别验证 DSH_HOME 与驱动设置中的 DSH_AGENTS_HOME（`dsh-deepseek-recipes-desktop-CvRMfv/proof.json`、`dsh-deepseek-recipes-desktop-ojXVec/proof.json`）。Kimi 在缺少已绑定目录时按 kimi.rs 启动 ACP 并关联 session/new 和 available_commands_update，兼容命令先到与后到；正式桌面从新会话提交预检，验证 /status、替代提示与阻断，本地模型端点收到 0 个请求（`dsh-kimi-recipes-desktop-Spv1IR/proof.json`）。OpenCode、Kilo 亦已在安装版桌面空白会话中通过真实 ACP 目录识别 /review，缺失依赖阻断，预检期间本地模型端点均收到 0 个请求（`dsh-opencode-recipes-desktop-BC6AlD/proof.json`、`dsh-kilo-recipes-desktop-wyW7iA/proof.json`）。Claude Code 在缺少已绑定目录时通过不持久化的初始化请求读取命令，关闭 hooks。安装版桌面空白会话识别隔离配置里的 /local-brief，同时验证缺失命令的替代提示、依赖阻断及零模型请求（`dsh-claude-cold-recipes-W5tI28/proof.json`）。GLM、MiMo 空白桌面会话通过各自设置查询 Claude Code 命令目录，识别 /review、替代提示与依赖阻断。Windows 实际子进程用合成标记验证普通 Claude 及两家提供方的密钥环境变量均已移除，覆盖大小写变体。真实供应商推理仍待凭据（`dsh-glm-cold-recipes-dcmTFO/proof.json`、`dsh-mimo-cold-recipes-9s5aT6/proof.json`）。GitHub Copilot、Cline 使用各自的 ACP 启动参数；Copilot 在空白桌面会话确认 /compact，Cline 此次未取得目录，对相关步骤显示「待发现」。两次预检本地模型端点均为零请求（`dsh-github-copilot-recipes-desktop-aOPSJD/proof.json`、`dsh-cline-recipes-desktop-8cOG6B/proof.json`）。Hermes 和 Antigravity 根据实际可执行文件选择启动参数，覆盖 hermes、hermes-acp、agy 和独立 ACP 服务端。安装版桌面预检中，Hermes 在隔离配置下显示「待发现」，Antigravity 在本地模拟配置下识别 /compact、替代提示与依赖阻断（`dsh-hermes-recipes-desktop-bL33MT/proof.json`、`dsh-antigravity-recipes-desktop-Ys2XYQ/proof.json`）。Grok 支持 ACP 握手后使用已公布的缓存认证方式；Command Code 的发现进程沿用已保存的专用密钥。安装版桌面空白会话验证 Grok 识别 /compact、替代与依赖阻断，未登录 Command Code 显示「待发现」；两次预检本地模型端点均收到零请求（`dsh-grok-recipes-desktop-B49sTK/proof.json`、`dsh-commandcode-recipes-desktop-Fo8cjO/proof.json`）。Devin 按原版 devin.rs 查询项目命令：替身协议验证目录先到或后到、空等超时后都只删除本次确认的会话，创建被拒时不发送删除；目录不展示原版隐藏命令。安装版桌面搭配未登录的真实 Devin 显示「待发现」，本地模型端点收到零请求（`dsh-devin-recipes-desktop-CSUDP7/proof.json`）。已登录账号返回目录及服务端删除仍待验。原版 recipes.rs 接受 ZCode，但 slash_commands.rs 的 validate_provider 不包含它。DSH 对依赖其斜杠命令的步骤显示明确阻断，普通提示和检查步骤可通过预检；已在空白桌面会话核对两种报告，零模型请求（`dsh-zcode-recipes-desktop-Byhjos/proof.json`）。命令探测在相同会话、CLI、工作目录及连接版本间合并并发调用，结束即释放。原版将确认步骤转为一条要求模型询问用户的提示。 |
| 已实现 | **按回合查看团队改动**。原版按写工具保存快照，按需读取补丁，并通过持久化的父子关系汇总已结算 worker。见 `src-tauri/src/turn_changes.rs`、`src-tauri/src/turn_changes/team.rs` 和 `src/turn-changes.ts`。 | `src/turn-file-tools.js` 接收显式写入边界及具名编辑工具事件。`src/turn-changes.js` 保存限量快照和补丁，遇到同一路径的并发编辑会标记归属不确定。父会话只汇总有持久化关系、已结算的 worker 记录，晚于父回合结束的 worker 可在下一次父回合结算时汇入。桌面验证见 §9。 |
| 已实现并完成桌面验收 | **项目参考图板**。原版按项目管理图像与图注，模型分页检索后按 ID 取图。见 `src-tauri/src/moodboards.rs` 和 `src/moodboards.ts`。 | SQLite 按项目保存图板和图注。桌面完成建板、粘贴、预览、附到下一条消息、取消和删除。真实 Codex 的主会话和两轮持久 worker 均通过工具读取了与数据库渲染结果逐字节一致的 JPEG。删除已附加的图板时保留原消息，提供方收到零请求。 |

Windows DSH 0.2.1-rc.5 的项目内搜索最终报告为 `%TEMP%/dsh-project-filename-desktop-ITYNtp/report.json`，阶段为 `desktop-project-filename-search-complete`，临时验收包的 134 个运行文件与源码匹配。两个 Git 工作区分别返回各自独占的文件和同名文件的不同正文，排除 Git 忽略文件。文件名打开宿主预览并从页首显示，正文命中定位到第 207 行。无效正则 `[` 保留 `review[.md`，且可打开原生 Markdown 预览。方向键可跨文件名和正文结果移动，Esc 归还焦点，减少透明度会关闭模糊。全程零回环模型请求、零原生回合。早期正文报告 `dsh-project-search-desktop-RXvMNI/report.json` 保留中文及 `#` 路径、emoji、CRLF 与高亮的覆盖。[早期正文桌面截图](project-content-search.png)

Token Saver 的三组纯提示包已支持。RTK 命令输出压缩提示也已接入。需本机 RTK 可执行文件，安装入口仅在 Homebrew 可用时显示。

进度快照另在隔离安装版验证两版自动播放、放大宽度及 Esc 焦点恢复。桌面媒体模拟设置 `prefers-reduced-transparency: reduce` 时，面板改用实色背景并关闭模糊（`dsh-visual-progress-desktop-dsMXAD/report.json`）。

会话对照另使用七条隔离 Codex 会话验收容量与恢复。主会话加五张只读卡片达到上限，第七条的菜单显示「会话对照已满」。正常重启桌面后恢复原选择顺序，再打开标签时显示同一组会话。通过宿主归档一条后台会话后，该卡片消失，第七条可以补入。浏览、重启和归档验收均为零模型请求（`dsh-session-comparison-cap-vBmcV1/report.json`、`archive-report.json`）。

## 11. 规则部署验收（2026-11-28）

- **存储与路由回归。** 规则存储 26/26、HTTP 53/53 通过。预览零写入；确认绑定 Markdown 原稿、目标、动作和读取到的文件版本。测试覆盖过期确认、并发确认后重新预览、手改／重复标记／未托管区块保护，并核对 CRLF、BOM、尾部字节、块间手工文字及不同停用顺序。注入暂存写入错误和进程退出，实测发布前后的日志恢复、原文件回滚、启动时重试 Git 排除的添加与移除，以及保留替换文件和手工 Git 规则。无法核实归属的旧暂存文件会保留。
- **桌面与运行快照。** Windows 安装版 DeepSeek Harness Desktop 0.2.1-rc.5 使用 Electron 44.7.0 和 Chromium 152.0.7977.130。隔离环境使用独立的桌面配置、用户目录和两个 Git 工作区，并通过本地模型端点、Codex app-server 夹具和隔离代理观察网络。报告记录本机 Codex 版本为 0.169.1。载入的运行快照归档含 192 个文件，逐字节比对了其中 133 个运行文件，并记录了 13 个关键文件的 SHA-256。
- **桌面界面。** 在「CLI 技能总览 → 规则」通过界面预览、取消并确认 Codex 项目规则。核对 Enter 和空格打开预览，Enter 取消及 Esc 都能恢复焦点，减少透明度时滤镜为 `none`。桌面视口为 1279 × 820，截图像素为 2558 × 1640。
- **同一桌面渲染进程的真实插件接口。** 覆盖 Codex 项目 `AGENTS.md`、用户 `CODEX_HOME/AGENTS.md`、Claude Code 项目 `CLAUDE.md` 和用户 `CLAUDE_CONFIG_DIR/CLAUDE.md`。核对预览前后原文件、Git 排除和存储状态，验证过期更新返回 409、重新预览后更新保留相邻文字、正式退出重启后仍可读取、手改后停用返回 409，以及未修改的托管目标可停用。新建的项目 `CLAUDE.md` 由 `git check-ignore` 确认命中本地排除，停用后排除文件恢复原始 CRLF 字节，已有 `AGENTS.md` 与另一工作区均保持独立。
- **证据与范围。** `%TEMP%/dsh-skill-rule-desktop-811y8X/report.json` 为 `verified`，记录 0 个本地模型请求和 0 次原生回合启动。命名连接的路径解析由自动化测试覆盖。真实 CLI 在模型回合中读取部署后的规则、外部登录及商业额度触发未纳入本轮桌面验证。最终 Windows 日志位于 `%TEMP%/dsh-agent-deck-integration-fd3929d7aac545098b845220003d855e/`。`npm test` 共 2,032 项、2,029 通过、0 失败、3 项 ONNX 跳过。`npm run check` 的 242 个文件语法检查及客户端 Hook 检查均通过，`git diff --check` 退出码为 0。
