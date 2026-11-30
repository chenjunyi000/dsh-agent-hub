# CLI 覆盖矩阵

状态快照：2026-11-30。此页把插件源码声明、桌面探测、已保存团队名单、原生能力和验证方式分开记录；“代码映射”不等同于真实 CLI 行为已实测。

## 目录与当前机器

当前源码目录有 21 个 catalog 项：20 个带 adapter、可作为团队 Worker 的 CLI，以及 1 个仅检测的 Harbor。`PROTOCOL_HARNESSES` 列出 19 个协议 Worker；Claude Code 是另一个可运行项。模型会话用的 stdout adapter 清单与团队协议 Worker 清单用途不同，不能互相当作安装证明。

只读桌面 GET `/plugin/dsh-agent-hub/overview` 于 2026-11-29 返回插件版本 `0.1.0`。返回的全部 catalog `version` 字段都是 `null`。桌面报告 `installed:true` 只证明本次探测匹配到该项；`false` 表示本次目录未匹配，不能据此断言机器其他路径或用户配置中绝对未安装。另有六个实际 CLI `--version` 查询，单独列出。两种结果不可互相替代。

桌面返回的当前活动已保存 roster 只有 `codex` 一个启用成员，且 `teamEnabled=false`。下表的“已保存成员”表示 roster 记录，不表示此刻团队派工已开启。模型名和凭据未写入此表。

| CLI（catalog ID） | 插件支持 | 桌面 `installed` | 本轮版本证据 | 当前已保存 roster | 派工测试证据 |
| --- | --- | --- | --- | --- | --- |
| Claude Code (`claude`) | Worker；headless adapter | 是 | `2.1.325`（`--version`） | 未列入 | 模拟：单次 + 持久 Worker |
| Codex (`codex`) | Worker；协议 adapter | 是 | `0.169.1`（`--version`） | 唯一启用成员；团队开关关闭 | 模拟：单次 + 持久 Worker |
| Kimi Code (`kimi`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| MiniMax Code (`minimax`) | Worker；协议 adapter | 是 | `0.8.0`（`--version`；ACP initialize） | 未列入 | 模拟：单次 + 持久 Worker |
| OpenCode (`opencode`) | Worker；协议 adapter | 是 | `1.19.6`（`--version`；隔离 ACP 权限探测） | 未列入 | 模拟：单次 + 持久 Worker |
| GLM Coding Plan (`glm`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Antigravity (`antigravity`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Grok Build (`grok`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| MiMo Token Plan (`mimo`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Pi (`pi`) | Worker；协议 adapter | 是 | `1.5.2`（`--version`） | 未列入 | 模拟：单次 + 持久 Worker |
| DeepSeek (`deepseek`) | Worker；协议 adapter（实现别名 `dsh`） | 是 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Command Code (`commandcode`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Cline (`cline`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Kilo Code (`kilo`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Oh My Pi (`omp`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| GitHub Copilot CLI (`github-copilot`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Muse Code (`muse`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Devin CLI (`devin`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| ZCode (`zcode`) | Worker；协议 adapter | 是 | `0.18.0`（`--version`） | 未列入 | 模拟：单次 + 持久 Worker |
| Hermes Agent (`hermes`) | Worker；协议 adapter | 未匹配 | 本轮未查询 | 未列入 | 模拟：单次 + 持久 Worker |
| Harbor Agent (`harbor`) | 仅检测；无 adapter，不可派工 | 未匹配 | 本轮未查询 | 未列入 | 不适用；派工必须拒绝 |

## 团队派工与权限

`test/roster-guard.test.mjs` 对全部 20 个可运行 catalog 项注入假 runner，检查绑定团队的 CLI、model、provider 名单限制、禁用成员、空名单及拒绝时零次 runner 调用。`test/roster-worker-launch.test.mjs` 也按全部 20 个可运行项参数化，覆盖持久 Worker 追问、排队启动和故障转移时重新检查最新名单。它们是模拟派工，不是启动了真实 CLI。

`test/router.test.mjs` 区分命名团队路由中的无候选、CLI 未安装、provider 缺失/禁用、未知 CLI 拼写和已知但不可运行项（如 Harbor）；MCP 工具与 HTTP route preview 保留原 `error` 文本，并附带不含路径或凭据的 diagnostic code 和计数证据。MiniMax 缺失安装用例确认直接派工、并行派工和 preview 都不会调用 runner。

并行入口现由 `test/roster-guard.test.mjs` 按全部 20 个可运行 CLI 参数化：每项验证名单内并行任务实际只启动一次，名单外 CLI、未配置模型、错误 provider 和禁用成员均返回 `failed[]` 结构化错误且 runner 调用数不增加；替换任务即使从另一团队绑定的上下文发起，仍沿用原任务名单并拒绝名单外 CLI。`test/index.test.mjs` 也按全部 20 个可续接 catalog adapter 参数化，用真实 index、roster 和 Worker manager 配合模拟 runner，验证命名团队子智能体在活动团队切换后仍按原绑定启动/续接；排队或续接时遇到成员禁用、model/provider 修改或绑定团队缺失，会在 runner 调用增加前拒绝。另有一个 Claude 看板任务用例检查 roster 的 null/default provider 被保留，且创建后 provider 变更会在启动前拒绝。这些 fixture 覆盖所列子智能体与看板路径，不覆盖所有 scheduler、自动路由、故障转移、重启组合，也不是实机派工。

下表并列显示 catalog 的原生 Plan 判断和普通 task/worker 的 `approvalModeSupported` 预检。源码的高层 `planMode` 对 20 个可派工项都为 `true`，但这不是所有入口都允许 Plan 的意思：普通 task/worker 只放行 Claude、Codex 与 MiniMax 的 Plan；MiniMax 还必须在 ACP 握手中公布 Plan。Pi 的 Plan 保持 roster 专用规则，普通预检不放行。Full“已映射”表示源码有具体机制；ACP/session mode 等机制在运行时未被对端广告时仍会拒绝。Pi 和 OMP 的 Full 只在调用方证明使用受信 RPC runner 时放行。

| CLI | catalog 原生 Plan | 普通 task/worker 预检 | Full 映射 / 入口门槛 |
| --- | --- | --- | --- |
| Claude Code | 是 | `ask/auto/review/plan/full` | 已映射；原生 argv |
| Codex | 是 | `ask/auto/review/plan/full` | 已映射；原生 argv |
| Kimi Code | 未知 | `ask/full` | 已映射；驱动要求对应 session mode |
| MiniMax Code | 是 | `ask/plan/full`；Plan 需 ACP 广告 | 已映射；驱动要求对应 session mode |
| OpenCode | 是 | `ask/full`；普通入口拒绝 Plan | 已映射；ACP 策略 |
| GLM Coding Plan | 是 | `ask/full` | 已映射；Claude-family argv |
| Antigravity | 未知 | `ask` | 未确认；Full fail-closed |
| Grok Build | 否；插件策略 | `ask/full` | 已映射；ACP mode/argv |
| MiMo Token Plan | 是 | `ask/full` | 已映射；Claude-family argv |
| Pi | 否；插件 bridge policy | `ask`；普通入口拒绝 Plan | 已映射；仅受信 RPC runner 可 Full |
| DeepSeek | 否；sandbox 策略 | `ask/full` | 已映射；sandbox mode |
| Command Code | 未知 | `ask/full` | 已映射；驱动要求对应 session mode |
| Cline | 是 | `ask/full` | 已映射；ACP mode/auto-approve |
| Kilo Code | 是 | `ask/full` | 已映射；mode/config |
| Oh My Pi | 否；插件策略 | `ask` | 已映射；仅受信 RPC runner 可 Full |
| GitHub Copilot CLI | 未知 | `ask/full` | 已映射；要求对应 session mode 与 Allow All |
| Muse Code | 是 | `ask/full` | 已映射；专用 driver |
| Devin CLI | 未知 | `ask/full` | 已映射；`bypass` mode |
| ZCode | 是 | `ask/full` | 已映射；Full mode；图片/MCP 明确不支持 |
| Hermes Agent | 否；插件策略 | `ask/full` | 已映射；CLI mode/环境开关 |
| Harbor Agent | 未知；无 adapter | 不可派工 | 未确认；不可派工 |

普通 argv 会话路径比团队协议 driver 更窄：[`adapters.js`](../src/adapters.js) 只有 Claude/Codex 的权限 argv adapter 能直接表达 permission flags；其它普通 adapter 不会伪造 Plan/Full 参数，能力不足时返回拒绝。Full/Plan 的 task、Worker 与 subagent 入口由 [`approvals.js`](../src/approvals.js)、[`workers.js`](../src/workers.js) 等单独预检；未选权限不会自动升为 Full。

测试依据分布在 [adapters-permissions](../test/adapters-permissions.test.mjs)、[full-access-capabilities](../test/full-access-capabilities.test.mjs) 与 [full-access-dispatch](../test/full-access-dispatch.test.mjs)：Claude/Codex 的 argv adapter 对五种模式做精确参数测试；其余 17 个具备 Full 映射的协议项进入 capability/派工测试；Antigravity 和 Harbor 的未知 Full 能力保持关闭。测试还覆盖 MiniMax 缺少 ACP Plan 时在 prompt 前拒绝、Pi/OMP 非受信 runner 的 Full 拒绝和读权限不扩大。除下述 OpenCode 配置与 ACP capability 探测外，这些表示代码/fixture 行为，不是这些 CLI 的实机结果。

本机隔离探测了 MiniMax Code `@minimax-ai/code` 0.8.0：`mcode.ps1 acp` 的 ACP `initialize` 成功并返回 protocol version 1 和 agent version 0.8.0；后续 `session/new` 返回 JSON-RPC `-32000`，提示需要 `mcode login`。探测使用独立 TEMP 数据目录、无凭据环境和禁用外网的网络 guard；未进行认证或发送模型 prompt，因此不能确认该会话是否广告 Plan。MiniMax 官方文档说明 ACP host 可处理 Plan 控件，并记录 `mcode acp`：[ACP 集成](https://code.minimax.io/docs/cli/integrations)、[CLI 功能](https://code.minimax.io/docs/cli/features)。探测报告：`%TEMP%\mcode-plan-acp-probe-CcbD0c\report.json`。

OpenCode 隔离权限探测（2026-11-30）：PATH 上的 `opencode --version` 为 `1.19.6`；直接运行的可执行文件是 `%USERPROFILE%\AppData\Roaming\npm\node_modules\opencode-ai\bin\opencode.exe`。在 `%TEMP%\dsh-opencode-permission-runtime-20261130\home` 临时 HOME 和同目录的临时工作区中，`opencode debug config --pure` 读取 `OPENCODE_CONFIG_CONTENT` 后，顶层 `permission` 以及 `agent.build.permission`、`agent.plan.permission` 均逐项等于 DSH [`opencodeConfiguration`](../src/acp-harnesses.js) 生成的策略：

| DSH mode | OpenCode resolved `permission` |
| --- | --- |
| `ask` | `{"*":"ask","read":"allow","glob":"allow","grep":"allow"}` |
| `auto` | `{"*":"ask","read":"allow","glob":"allow","grep":"allow","edit":"allow"}` |
| `plan` | `{"*":"deny","read":"allow","glob":"allow","grep":"allow","list":"allow","lsp":"allow","webfetch":"allow","websearch":"allow","external_directory":"ask"}` |
| `full` | `{"*":"allow"}` |

同一隔离配置下，直接运行的 `opencode acp --pure --cwd <TEMP>` 的 ACP v1 `initialize` 返回 agent version `1.19.6`；`session/new` 广告 `build` 与 `plan` 两个 session mode；`session/set_mode` 请求 `modeId: "plan"` 返回成功（空对象）。源码在 [`ACP_LAUNCH`](../src/acp-harnesses.js) 为 Plan 选择 `plan` mode、对其它普通模式选择 `build`，并在进程环境中注入上述权限策略；[`acp-driver.js`](../src/acp-driver.js) 据 ACP 广告请求相应 mode。此为已安装 CLI 的配置解析与原生 Plan capability 证据，表示 CLI 接受 Plan session mode；普通 task/Worker 的 [`approvalModeSupported`](../src/approvals.js) 仍不放行 OpenCode Plan（[`full-access-dispatch.test.mjs`](../test/full-access-dispatch.test.mjs) 也检查此拒绝），见上表，ACP capability 不改变该派工策略。本轮直接启动 CLI，没有经 DSH 的 Worker 派工路径。

探测环境没有传入 credential 环境变量，未发送 `session/prompt`，也未触发工具调用；因此没有观察模型回合中的工具权限执行。ACP 返回了 `available_commands_update`；这次没有检查这些命令的来源，不能据此断言隔离环境屏蔽了所有 ambient skill discovery。`opencode debug paths --pure` 显示 HOME、data、bin、log、repos、cache、config、state 在上述临时 HOME 下；`tmp` 则解析为正常 `%TEMP%\opencode`（本机为 `%USERPROFILE%\AppData\Local\Temp\opencode`），没有重定向到隔离 HOME。配置报告：`%TEMP%\dsh-opencode-permission-runtime-20261130\permission-config-report.json`；ACP 报告：`%TEMP%\dsh-opencode-permission-runtime-20261130\acp-capability-report.json`。测试 fixture 对应 [`acp-harnesses.test.mjs`](../test/acp-harnesses.test.mjs) 的 OpenCode 配置用例。

本轮没有按 20 个 CLI × 各权限模式逐项启动真实 CLI；这不覆盖或否定历史验收：[ENGINE §3](./ENGINE.md#3-模块) 记录了 Kimi、MiniMax、Pi/OMP 的协议/权限条件，[ENGINE §9](./ENGINE.md#9-2026-11-26-本轮验证) 记录了真实 Codex 完全权限写入及 Windows workspace-write 批准路径、真实 Pi/OpenCode/Codex 工具回合、OpenCode 拒绝与放行审批，以及 Codex `/goal`。这些证据仍适用于各自注明的版本、入口和隔离配置，不代表本轮验证了全部 CLI/模式组合。

## 原生目标与界面状态

### 团队看板 UI

看板在 20 个可运行 CLI 间共用任务状态和卡片：待审批、待派工、运行中、失败、待复核；Parked Worker 显示等待，空闲/中断/取消等需要处理的 Worker 显示 attention。卡片优先显示已链接的实际 Worker CLI/model（包括 failover 后身份），没有链接 Worker 时显示任务已选 CLI/model。`test/client-load.test.mjs` 用组件模拟覆盖这些状态、名单拒绝原因和运行时身份；它不是逐 CLI 桌面截图或 e2e。历史桌面证据仍见 [ENGINE §9](./ENGINE.md#9-2026-11-26-本轮验证)。Harbor 没有 adapter，不能进入 Worker 看板派工。

| CLI | DSH 原生目标接入 | 原生能力证据 | 统一目标界面 |
| --- | --- | --- | --- |
| Codex | 已接入 `thread/goal/get,set,clear`，含预算、状态事件、暂停/恢复；app-server 以 `--enable goals` 开启自动续跑 | 本地 `0.169.1` 对应的官方 tag 协议已核对；自动化用 scripted RPC fixture。本轮未对当前 CLI 做目标变更或续跑 | 绑定 Codex 原生线程后显示可用操作、状态和用量；操作不提交模型 prompt |
| Claude Code | 仓库没有 Claude 原生目标 RPC adapter；统一目标面板不可用，通用对话斜杠通路是否可控制目标取决于当前会话公布的命令 | 本机 Claude Code 2.1.325 的 `sdk-tools.d.ts` 定义 `ProposeGoalInput { condition, ask_user? }` / `ProposeGoalOutput`；这是模型调用工具类型，不是 `get/pause/resume/clear` 生命周期 RPC。官方[命令文档](https://code.claude.com/docs/zh-CN/commands)列有 `/goal`，可选参数为 `condition` 或 `clear`。DSH 的 [`sendOpeningPrompt`](../src/claude-driver.js) 将命令作为 `type: 'user'` stream input 发送，并按 stream-invocable 命令目录门控；该 2.1.325 构建实际是否广告 `/goal` 未核验。实验性 `@agentclientprotocol/claude-agent-acp` v0.113.0 的 `_session/goal` 属于 AIR 扩展，DSH 不协商 AIR：[AIR 扩展协议](https://github.com/agentclientprotocol/claude-agent-acp/blob/v0.113.0/docs/air-extensions.md) | 原生目标面板 capability 不可用；历史 DSH 目标保留为只读 |
| Kimi Code | 仓库没有 DSH 原生目标适配 | 官方 CLI 有跨轮次 `/goal` 生命周期命令（状态、暂停、恢复、取消、替换）；官方 ACP 方法表没有专用 goal RPC，但 ACP 可广告 slash commands，因此此处不判定 ACP slash 路径不支持，且未找到本机 CLI 版本：[slash 命令](https://moonshotai.github.io/kimi-code/en/reference/slash-commands.html)、[ACP 方法表](https://moonshotai.github.io/kimi-code/en/reference/kimi-acp.html) | capability 不可用；历史 DSH 目标保留为只读 |
| MiniMax Code | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| OpenCode | 当前无 DSH 原生目标适配；DSH 通过 ACP (`opencode acp`) 管理会话、按当前原生 session ID 接收命令目录并提交 `session/prompt`，但没有 OpenCode goal RPC bridge | 本机 PATH shim `%USERPROFILE%\AppData\Roaming\npm\opencode.ps1` / `.cmd` 的 `opencode --version` 为 `1.19.6`；`npm ls -g opencode-ai --depth=0` 为 `opencode-ai@1.19.6`。官方 [v1.19.6 release](https://github.com/anomalyco/opencode/releases/tag/v1.19.6) 属 OpenCode 1；官方 [v2.2.1 release](https://github.com/anomalyco/opencode/releases/tag/v2.2.1) 首次加入原生 `/goal`。v2.2.5 的 [`opencode.goal` 插件源码](https://raw.githubusercontent.com/anomalyco/opencode/v2.2.5/packages/core/src/plugin/goal.ts) 与 [schema](https://raw.githubusercontent.com/anomalyco/opencode/v2.2.5/packages/schema/src/goal.ts) 定义的 RPC 只有 `get(sessionID)` 和 `changed(sessionID, goal)`；创建及 pause/resume/clear 由原生 `/goal` command 执行，并用 `input.sessionID` 定位会话。这些 v2 插件 RPC/command 能力不是本机 1.19.6 或 DSH 当前 ACP goal bridge 的证据 | 当前 capability 不可用；历史 DSH 目标保留为只读 |
| GLM Coding Plan | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| Antigravity | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| Grok Build | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| MiMo Token Plan | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| Pi | 仓库没有 DSH 原生目标适配 | Pi 包目录列有可选第三方扩展 `pi-goal`，带 `/goal`、暂停/恢复和 token 预算；本轮检查的本机 Pi 配置未发现该扩展：[pi-goal 包说明](https://pi.dev/packages/pi-goal) | capability 不可用；历史 DSH 目标保留为只读 |
| DeepSeek | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| Command Code | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| Cline | 仓库没有 DSH 原生目标适配 | 官方 ACP 文档确认 Plan/Act session modes，但未记载持久 goal 生命周期；Cline 官方 curated plugin 清单另有可选 `goal` 插件（slash command + completion tool），属于扩展，不能证明核心 ACP 原生目标：[ACP](https://github.com/cline/cline/blob/main/docs/usage/acp.mdx)、[插件清单](https://github.com/cline/plugins/blob/main/README.md)。本机未找到 `cline` 可执行文件/版本；核心 goal 能力仍未知 | capability 不可用；历史 DSH 目标保留为只读 |
| Kilo Code | 仓库没有 DSH 原生目标适配 | 官方文档确认 CLI/VS Code 有跨轮次 session goal、暂停/恢复/清除，并保存于 `kilo.goal` session metadata；虽然另有 `kilo acp`，文档没有确认该 goal 生命周期经 ACP 暴露，故 ACP 能力仍未知：[goals](https://kilo.ai/docs/code-with-ai/agents/goals)、[CLI/ACP](https://kilo.ai/docs/code-with-ai/platforms/cli)。本机未找到 `kilo`/`kilocode` 可执行文件或 npm 包版本 | capability 不可用；历史 DSH 目标保留为只读 |
| Oh My Pi | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| GitHub Copilot CLI | 仓库没有 DSH 原生目标适配 | 官方 CLI 有 `/goal`/`/autopilot`，支持目标续行与 AI credit 上限暂停/恢复；ACP 只执行运行时 `available_commands_update` 广告的 slash commands，文档未确认 `/goal` 会被广告，也未记录专用 goal RPC，因此 ACP goal 接入仍未知：[CLI 命令](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)、[ACP server](https://docs.github.com/en/enterprise-cloud@latest/copilot/reference/copilot-cli-reference/acp-server)。本机未找到 `copilot` 可执行文件/版本 | capability 不可用；历史 DSH 目标保留为只读 |
| Muse Code | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| Devin CLI | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| ZCode | 仓库没有 DSH 原生目标适配 | 未核实上游原生目标能力，不判定不支持 | capability 不可用；历史 DSH 目标保留为只读 |
| Hermes Agent | 仓库没有 DSH 原生目标适配 | Hermes CLI 有持久 `/goal` 及 pause/resume/clear；当前上游 main 的 goal 文档明确说 ACP 不广告也不实现 `/goal`。这是 current-main 文档证据，未找到本机 `hermes` 可执行文件，不能据此断言某个已安装版本：[goals](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/goals.md) | capability 不可用；历史 DSH 目标保留为只读 |
| Harbor Agent | 无 adapter，不可运行 | 未核实 | 不能派工；不显示为可用目标 runner |

Codex 0.169.1 能力依据：[tagged app-server goal RPC](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/app-server-protocol/src/protocol/common.rs)、[tagged goal 状态通知 schema](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/app-server-protocol/schema/json/v2/ThreadGoalUpdatedNotification.json)、[tagged Goal RPC handler](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/app-server/src/request_processors/thread_goal_processor.rs)、[tagged goal state transitions](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/state/src/runtime/goals.rs)、[tagged Goals feature registry](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/features/src/lib.rs)。此前真实 Codex `/goal` 操作的版本与配置记录见 [ENGINE §9](./ENGINE.md#9-2026-11-26-本轮验证)；本轮协议 fixture 不取代该历史实测。

目标界面由同一个 [SessionGoalPanel](../client/client.js) 根据当前会话绑定的 harness、原生 session ID 和 capability 显示状态；不支持原生目标时显示不可用，旧目标仍可读。旧目标只有在原生目标为空且用户确认后才允许迁移。`/session-goal` 对不支持的 adapter 返回 `501`，不能改派给 Codex 或触发 DSH 续跑。

UI/路由的自动化依据是 [native-goals](../test/native-goals.test.mjs) 与 [client-load](../test/client-load.test.mjs)：覆盖 Codex RPC 的读取、创建、预算、暂停、恢复、清除、线程隔离；非支持 CLI 的 `501`；旧目标只读及确认迁移。它们使用协议 fixture 和组件模拟。此快照没有逐 CLI 的实机目标操作，也没有覆盖 20 个 CLI 的桌面交互截图/e2e；通用 panel 的单元测试不等于逐 CLI 桌面验收。

安装版 DSH 持久化补充验证（2026-11-29）：用安装的 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-goal` `0.2.0-rc.2` 的 `Session`、`JsonlSessionPersistence` 写入并重开合成 session；`goal/change` 创建/暂停事件及 goal-attributed 历史消息通过 `foldGoal`，折叠结果为 paused revision 2、1 个已开始 round。临时外部适配器把重开的 `Session` 和折叠 goal 接入当前 `createEngine` 与 `/session-goal` route：Claude 未绑定 GET 为 200/read-only，绑定 Codex GET 识别 native-existing；清除后可预览迁移，变更绑定 thread ID 与耐久 DSH revision 均令迁移 token 失效，旧 token POST 为 409，新 token 确认迁移及 pause/resume 均成功。原生 `thread/goal/get/clear/set` 由本地 mock 承接；没有启动 Codex CLI、`thread/start` 或模型请求。因此这是耐久 DSH 事件接入当前 engine/route 的适配器验证，不是已安装 Codex 的原生 RPC 实测。报告：`%USERPROFILE%\AppData\Local\Temp\dsh-goal-unified-panel-vYHTTq\durable-host-goal-route-audit.json`。

安装版 Electron 的独立渲染器夹具仍停在工作区 hydration（“暂无会话 / 正在加载工作区… / 添加工作区…”），未到达 composer；因此本次没有声称完成桌面迁移交互或 UI consent-reset 验收。后端已验证 thread/revision 变化会使旧确认返回 409，界面复选状态是否在真实渲染器中随之清除仍未验证。

安装版 DSH 调度器交接探针（2026-11-30）：`%TEMP%\dsh-goal-handoff-probe-20261130\probe.mjs` 使用已安装的 `@deepseek-ai/dsh-goal` GoalService 与 `@deepseek-ai/dsh-goal-round-driver` `0.2.0-rc.2`、真实 DSH `Session`/projection 和 fake runner；没有完整启动应用。外部模型选择提交后，已排队的 host-goal round 在 `agent/pre-step` 被拒绝；普通用户工作恢复到 `next-step`，goal phase 保持 `active`、activation 变为 `disarmed`、revision 未变且没有新增 `goal/change`，外部请求数为 0。这验证调度器交接边界，不代表完整桌面启动或真实外部模型运行。

任务看板 task-bound recovery 与布局检查（2026-11-30）：`%TEMP%\dsh-team-local-preview-RTYkY1\board-recovery-browser-evidence\runtime-report.json` 是隔离本地 Edge fixture，不是已安装宿主验收。路由失败任务仍显示其 `task-bound-team`，即使当前会话团队为 `current-team`；任务详情可重新打开绑定团队设置，鼠标和键盘操作后按 Escape 均回到详情并恢复焦点。两种桌面视口 `1280×820`、`1024×768` 中错误文字与 Retry 均为静态布局，Retry 与错误底部相隔约 4 px，无重叠；一般 worker 启动错误保留 Retry、没有任务团队恢复入口。fixture 无文件写入、无外部请求，也无 console/page error。

最终代码验证快照（2026-11-30，文档更新前）：测试 `2353` passed、`3` skipped、`0` failed；`check` 覆盖 `255` 个文件；`git diff --check` clean。

## 验证口径与未覆盖项

- **真实本机证据：** 桌面 overview GET 的 catalog 检测、保存 roster 和插件版本；六个 CLI 的 `--version` 查询；OpenCode 1.19.6 的隔离配置解析与 ACP Plan capability 探测。overview/version 仅证明发现/版本；OpenCode 探测证明该 CLI 读取所传策略并接受 Plan session mode，不证明 DSH 普通 Worker 派工或模型回合中的工具权限执行，也不证明 goal 自动续跑。
- **模拟/协议证据：** roster guard、持久 Worker、权限映射、Codex native-goal RPC tests，以及上述安装版 DSH 调度器交接探针；探针用真实 `Session`/projection 与已安装 GoalService/round-driver，但 runner 为 fake、且未完整启动应用。Board recovery 是隔离 Edge preview fixture，不代表已安装宿主验收。
- **未验证：** Claude Code 2.1.325 运行时是否向 DSH 当前会话广告 `/goal` 为 stream-invocable 命令，以及当前 Claude 扩展配置是否另行提供目标能力；OpenCode 1.19.6 的当前项目/会话扩展配置，以及 OpenCode v2.2.1+ 是否通过 DSH ACP 会话暴露原生目标命令或插件 RPC。OpenCode 首次方 `/goal` 的 v2.2.1 版本边界见上表；此处未据此推断本机 1.x 或当前扩展配置支持。另未验证 20 个 CLI 的真实模型回合/权限行为、逐 CLI 实际桌面状态和切换，以及当前机器未匹配项在其它安装路径或账号下是否可用。
- **明确不支持/不可用：** Harbor 没有 adapter；Antigravity Full access 的能力为 `null`，不会因检测到版本而开放。其它 `null` 原生能力保持“未知”，不改写成“不支持”。

## 证据文件

- 目录和能力：[`src/catalog.js`](../src/catalog.js)、[`src/protocol-harnesses.js`](../src/protocol-harnesses.js)、[`src/adapters.js`](../src/adapters.js)
- 派工和权限入口：[`src/tools.js`](../src/tools.js)、[`src/workers.js`](../src/workers.js)、[`src/approvals.js`](../src/approvals.js)、[`src/harness-drivers.js`](../src/harness-drivers.js)
- 目标桥接和路由：[`src/engine.js`](../src/engine.js)、[`src/codex-appserver-driver.js`](../src/codex-appserver-driver.js)、[`src/model-discovery.js`](../src/model-discovery.js)、[`src/routes.js`](../src/routes.js)
- 测试：[`roster-guard`](../test/roster-guard.test.mjs)、[`roster-worker-launch`](../test/roster-worker-launch.test.mjs)、[`adapters-permissions`](../test/adapters-permissions.test.mjs)、[`full-access-capabilities`](../test/full-access-capabilities.test.mjs)、[`full-access-dispatch`](../test/full-access-dispatch.test.mjs)、[`native-goals`](../test/native-goals.test.mjs)、[`client-load`](../test/client-load.test.mjs)
