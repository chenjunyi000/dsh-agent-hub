# dsh-command-deck

面向 DeepSeek Harness（DSH）的 **CLI 智能体指挥台**（Agent Deck），把智能体框架、提供方、团队编排、任务看板和模型路由集中到一处：

1. **智能体框架**：默认智能体 / 默认模型 / 智能体更新 / 每轮结束后检查项目，以及可展开的已安装智能体列表。
2. **提供方**：按 CLI 折叠的登录与密钥，管理 Base URL、API Key、账号和模型发现。
3. **智能体团队**：经典团队设置、命名团队编辑器、主导指导；架构师与工作智能体在独立弹层。
4. **模型路由**：最便宜 / 均衡 / 最佳、最低成功率、不可用的模型、模型分级、试一试；`model: "auto"` 使用内置的本地路由器。

另有 **架构师与工作智能体** 弹层、**待审查** 状态卡、composer 里的 **模型位**（显示并切换当前对话的模型与推理强度，与 `/model` 共用同一份状态）和官方 `团队` 按钮，以及全屏 **任务看板**（四列、任务详情、审批 / 工作树 / 工作智能体 / 消息 / 架构师 抽屉）。可搜索的模型 picker 支持任意已配置 CLI、模型和推理强度。**会话引擎**让选中的 CLI（Claude Code、Codex、OpenCode、Pi、MiniMax Code 等 20 个）直接回答对话，见下文「会话引擎」。

> 设计原则：**DSH 原生能做的优先用原生**。原生 Agent Teams 继续负责 DSH 队友的 roster、消息、任务板和 UI；本插件补齐 DSH 缺的外部 CLI harness、Provider/账号、团队编排、任务看板和本地路由层。
>
> **零第三方插件依赖**：使用 DSH 官方扩展点（`settings.section`、`conversation.session.header.utilities`、`conversation.input.right`、`conversation.input.model`、`ctx.modelDirectories`、`ctx.llm.registerAdapter`、`llm/stream`、`ctx.tools`、`ctx.systemPrompt`、`ctx.webServer`）。

![DSH 桌面应用中的智能体设置](docs/preview.png)

---

## 功能

### 智能体框架

![智能体框架](docs/agents-framework.png)

- 21 个 CLI 条目：Claude Code、Codex、Kimi Code、MiniMax Code、OpenCode、GLM、Antigravity、Grok Build、MiMo、Pi、DeepSeek、Command Code、Cline、Kilo Code、Oh My Pi、GitHub Copilot CLI、Muse Code、Devin CLI、ZCode、Hermes Agent、Harbor Agent。其中 19 个是原版 `providers.rs` 的名单；MiniMax Code 通过 ACP 运行，Harbor Agent 原版没有、这里只做安装检测。
- 安装检测：按 PATH 和常用安装目录查找，再执行 `--version`（3 秒超时）。结果缓存 6 小时，点「刷新」强制重探。
- GLM / MiMo 与 Claude Code 共用同一个 `claude` 可执行文件，属于**配置别名**，不计入安装数，显示「需配置」。
- 更新检查：有 npm 发布源的条目（Claude/Codex/OpenCode/Grok/Pi/DeepSeek/Cline/Copilot/MiniMax）查询 registry；其余显示「手动更新」。
- 默认智能体 / 默认模型：`agent_hub_run` 省略参数时使用。
- 「每轮结束后检查项目」默认关闭。开启后，普通会话完成时按当前权限执行项目声明的 `npm test`，或在 Cargo 项目中执行 `cargo check`。失败时修复消息会进入原生队列，五秒内可以编辑或删除。一次手动发送最多触发一次自动修复。
- 在会话顶部点击「任务流程」可编辑项目和全局流程，点击「预检」查看每一步，全部就绪后可直接运行。输入 `/recipes` 查看可用任务流程，输入 `/recipes 名称` 预览步骤，输入 `/recipes check 名称` 查看逐步能力检查。输入 `/recipes run 名称` 会重新预检，所有步骤就绪后按顺序加入当前会话的追问队列。确认步骤按原版生成一条要求模型等待用户确认的提示。Codex 支持原生命令，也可运行当前项目中由 Codex 公布的技能。在流程的 slash 步骤中填写 `/技能名 参数`，预检会查询技能，运行时把技能及参数交给 Codex。Claude 系列和 ACP 会话完成回合后使用该 CLI 公布的命令目录；Pi 和 Oh My Pi 按需在当前项目查询 RPC 命令目录，沿用所选连接的程序、参数和环境。Muse Code 则通过当前项目的临时 MSP 会话读取技能命令。DeepSeek Harness 从最近项目及用户的技能目录读取可调用技能名，支持 DSH_HOME 和 DSH_AGENTS_HOME。Claude Code、GLM 和 MiMo 在新会话中通过流式初始化查询命令。GLM 和 MiMo 的预检使用各自的提供方设置，MiMo 需要先选择集群；Kimi、MiniMax、OpenCode、Kilo、Cline、GitHub Copilot、Hermes、Antigravity、Grok、Command Code 和 Devin 则通过 ACP 查询。Devin 在取得临时会话 ID 后会于查询结束时请求删除该会话。两种方式都可在首条消息前使用。未取得已接入的命令目录时显示待发现。ZCode 缺少可预检的斜杠命令目录，普通提示和检查步骤仍可使用。项目配置位于 `.pandacode/recipes/*.json`，全局配置位于插件状态目录的 `recipes/`；同名时优先使用项目版本。
- 在「设置 → 智能体 → 提供方 → 用量活动」按日查看 Codex 和 Claude Code 本机日志记录的输入与输出 Token。可按框架筛选，用方向键移动日期。展开「用量明细」，可按模型或日期查看最近 7、30、365 天的 Token、请求数和标准 API 费用估算。费用趋势按日或周显示估算金额，支持鼠标和方向键选取时段。图中空心标记与金额旁的计数提示报价覆盖范围。没有可读 Token 记录的框架会显示 DSH 已发送提示次数。
- Codex、Pi、Oh My Pi、Claude Code、GLM、MiMo、OpenCode、Kilo 和 Kimi 会话在输入框键入 `/` 可搜索当前连接公布的可用命令或项目技能。按 Tab 补全草稿，编辑参数后再发送。带前文切换连接时，先发送一条普通消息恢复上下文。OpenCode、Kilo 和 Kimi 的原生斜杠命令需要单独发送，图片和文件可另发。
- DeepSeek 会话也支持 `/` 技能补全，按项目目录与当前连接的 `DSH_HOME`、`DSH_AGENTS_HOME` 查找。发送后由 DeepSeek 原生展开技能，团队说明和只读前缀可同行送达。
- Muse Code 会话的 `/` 菜单读取当前项目和连接的原生技能，支持 Tab 补全以及带图发送。带前文切换连接时，先发一条普通消息恢复上下文，再执行技能。
- GitHub Copilot CLI 的 `/` 菜单支持项目技能与原生用量查询，权限由桌面控件管理。Antigravity 的项目技能可随 PNG 一起发送。两家都可用 Tab 补全草稿。
- Grok Build 的 `/` 菜单支持项目技能和会话诊断。Hermes Agent 支持原生帮助、工具列表、上下文、用量、状态与压缩命令。两家的斜杠命令需要和附件分开发送。
- Claude Code 命名连接通过附加参数 `--mcp-config` 显式配置 MCP 服务后，`/` 菜单也会列出这些服务的提示。Tab 填入 Claude 识别的原生命令，发送后才取回提示正文。
- Command Code 会话的 `/` 菜单读取 CLI 公布的项目命令。按 Tab 补全，命令参数用单行输入，附件可另发。
- 模型选择器固定「当前对话」「最近使用」「团队」，CLI 框架列表单独滚动。命名团队选用 Pi 时，主导模型按当前会话所分配的 Pi 连接验证。
- 在「设置 → 智能体 → 提供方 → CLI 程序与环境变量 → Antigravity」点「检查连接」，可区分程序缺失、启动失败、需要登录、会话建立失败和就绪。
- 从会话标题栏点「导出会话」，或输入 `/export-md [文件名]`，预览后复制或保存 Markdown。文件名是可选的保存建议。文件保留标题和已保存的用户、智能体正文，附件只保留占位提示，单份上限 8 MiB。
- 在主会话按 Ctrl+F（macOS 为 ⌘F），或点会话标题栏的「在当前会话中查找」，可查找已保存的用户消息及智能体回复。结果显示原文片段和回合号，可按回合号使用宿主目录定位。
- 在项目会话中输入 `/btw 问题` 或点「旁路提问」，可在同一工作目录的独立会话中提问。面板在首次发送前可单独选择模型、命名连接、推理强度和权限。第一次带入最近的主会话文字，追问只带入新增的文字。主会话正在生成时，旁路也能读取实时文字。回复完成后，点「插入主会话草稿」可把全文追加到现有草稿，编辑后自行发送。[桌面截图](docs/btw-first-send-settings.png)
- 在 Codex 会话中输入 `/jobs`，或在模型选择器展开「后台任务」，可刷新本回合的后台命令并停止选中的一条。查看和停止均直接调用 Codex，本地回合结束后列表清空。
- 在「任务看板 → 工作智能体」展开父智能体，可查看子任务在等待哪项依赖、并发名额或哪个智能体释放共享文件。同团队的父智能体等待子任务时仍保留在当前工作树中的写入范围。
- 会话头部「编辑提示」可以从某条已发送提示之前创建分支，并把原输入预填为文字草稿。修改后发送会启动新的 CLI 会话，由分支保留的前文提供上下文。

### 可搜索模型 Picker

![模型 Picker](docs/agents-picker.png)

- 原版形式的浮动选择器（`src/model-picker.ts` 的结构）：搜索 `N 个模型、M 个框架…`（只计列出来的框架与提供方），左侧最近使用 / 团队 / **已安装**的智能体框架（带圆点的是当前保存的选择在用的那个），右侧当前框架的「默认」与全部模型。每一行是单行：名称在左，上下文窗口（如 `200K`）和模型 id 在右。
- 搜索会跨所有列出来的 harness 过滤模型 id/显示名和框架名；选中后写入 recent（localStorage，最多 6 条）。搜索完全没有命中时给出一条「使用“<你输入的 id>”」的自定义模型行（GitHub Copilot CLI 与 Devin 只接受它们公布的 id，除外）。
- 同一个 picker 用在：
  - **composer 模型位**：顶部「当前对话」分组切换本会话的模型与推理强度（见下面「Composer 模型位」）；从侧栏选择 CLI 后，可以从它的目录直接切换本会话的模型
  - 智能体框架 → 默认智能体 / 默认模型（POST `/defaults`）
  - 架构师与工作智能体 → 架构师 / 每个 Worker（保存到 profile）
  - 任务看板 → 添加任务（POST `/tasks`，带 model/effort）
- 推理强度：默认 / 低 / 中 / 高 / 极高 / 最高。Claude 真实传 `--effort`，Codex 传 `-c model_reasoning_effort="..."`；具体档位来自该模型自己上报的 `reasoningEfforts`，模型不支持时只留“默认”并提示，不会假装生效。
- 模型行还带一个 **Provider 维度**（`providerId`）：同一个 `claude` 可执行文件既能跑 Claude Code，也能跑 GLM / MiMo 的 Anthropic 兼容端点，所以 picker 右侧有一组“提供方”行，选中后提交的是 `{agent, providerId, model, effort}`（详见下面「Provider 维度」）。
- 每个智能体 / 模型行下面有一条能力带：**续聊 / 计划 / 推理强度 / 图片 / MCP / 完全访问**，三态（支持 / 不支持 / 未知）。值来自 `src/catalog.js` 的能力矩阵，界面不自己猜（见「能力矩阵」）。
- **未安装的 CLI 不出现在 picker 里**（原版 `model-picker.ts` `groups()` 的规则：没有可选项的框架不列），除非它正是当前保存的选择在用的框架——那种行会变暗并写明状态。设置页仍然列出全部 21 个条目并标出“未安装 / 需配置”。GLM / MiMo 通过 Claude Code 的 Provider 配置使用，不属于独立 harness。

#### Composer 模型位（当前对话）

PandaCode 的 composer 只有一个模型选择器，选中即 `configure_session`，改变的是**当前对话**用的模型；推理强度点一下立即 `set_reasoning_effort`。DSH 里驱动对话的是宿主自己的 agent 循环，回答它的模型可以是 DSH 接入的提供方，也可以是下面「会话引擎」里的一种 CLI。插件在 `conversation.input.model` 这个官方 `single` 插槽上以 `priority: -10` 登记自己的 `ComposerModelSeat`：

- **显示的就是会话实际在用的模型和推理强度**，读的是宿主 `ctx.modelDirectories.directoryFor(sessionId).store`——与 `/model` 命令同一份状态，所以在 `/model` 里切换后这里同步变化。
- 点开是锚定在按钮上方的面板，顶部「当前对话」分组按提供方列出可用模型；选中即调用宿主 `session.selectModel`，**下一条消息起生效**，运行中的一步保留它启动时的模型。推理强度按该模型公布的档位显示，点一下立即保存。
- 侧栏「当前对话 · CLI 智能体」按 CLI 展示模型。选择模型后，当前会话下一条消息由对应的 CLI 和模型回答。新建任务的默认模型可在「智能体框架」设置。
- 模型面板使用深浅两套磨砂玻璃样式。左栏用 SVG 箭头提示还有更多框架，模型勾选和键盘光标分别显示。当前模型稍晚载入时，只在用户尚未移动光标的情况下自动定位。
- Pi 从本机配置读取可用模型。示例中的两个模型均来自本机 Pi 目录，另有一个「默认」选项。[深色桌面截图](docs/picker-pi-dark.png)
- 宿主的规则原样保留：模型已不在目录中时按钮显示保存的 `provider/model` id；被别的 DSH 实例占用时显示宿主自己的那句提示；子智能体会话没有模型位。
- 插件停用即把模型位还给宿主（宿主对遮蔽类插槽有“崩溃即退位”：插件的组件若渲染出错，宿主自动换回原生选择器）。宿主没有 `modelDirectories` 服务时不会接管，composer 保持原样（原生选择器 + 插件的 CLI 按钮）。

#### 会话引擎（让 CLI 直接回答对话）

和原版一样，“对话智能体”可以是 Claude Code 这样的程序：在模型位的「当前对话」里（或在 `/model` 里）选 **Claude Code / Codex / OpenCode / Pi …** 分组下的一个模型，**下一条消息起这个对话就由该 CLI 回答**。

- 机制是 DSH 自己的 provider 接缝：插件把每个能跑的 CLI 注册成一条 provider 路由（`agent-hub:<cli>`），所以它们和别的模型并列出现在目录里；请求落在这些路由上时，插件在宿主的 `llm/stream` 钩子里运行 CLI 并把回复流式交回去。回合、步骤、取消、持久化仍由 DSH 的 agent 循环掌管，没选 CLI 的会话完全不走这条路。
- CLI 在自己进程里执行的工具，以 DSH 自己的工具卡片显示在对话里；思考过程照常流式显示。
- 同一会话的后续消息用 CLI 自己的会话续接（不重发历史）；中途从别的模型切到 CLI 时，第一轮会带上之前的对话作为背景。
- **导入本机会话**。在对话标题栏点「导入」，从当前默认 CLI 配置中选择 Codex 或 Claude Code 会话。历史文字和工具摘要会显示在原工作目录对应的 DSH 工作区。重复导入可直接打开同一个 DSH 会话，继续发送时沿用原生线程。
- **权限跟随 DSH 会话的沙箱**，宁严不松：只读会话下 CLI 以只读 / 计划模式运行；workspace-write 下允许改文件；完全访问才放开。Pi / omp 和 ACP 类 CLI 的权限确认会弹 DSH 自己的审批卡片。一个没法被限制成只读的 CLI（例如 ZCode 的纯文本形式）在只读会话里会被拒绝，而不是放开运行。
- 可运行的 20 个 CLI 都能这样跑：Claude Code、GLM / MiMo（经 Claude Code）、Codex（app-server）、OpenCode、Grok Build、Pi、Oh My Pi（RPC）、ZCode、Muse Code，以及十二个走 ACP 的（OpenCode、Antigravity、Grok Build、DeepSeek、Command Code、Cline、Kilo Code、GitHub Copilot CLI、Devin、Hermes、Kimi、MiniMax Code）。每个 CLI 用和原版一样的协议（`docs/ENGINE.md` §4）。
- **图片和提问**：收图的 CLI（走 ACP 的那些、Codex、Muse、Pi / Oh My Pi，以及 Claude Code / GLM / MiMo 的对话回合）会收到对话里贴的图片——DSH 附件库里的图片经插件变成该 CLI 协议里的图片块，随提示词一起发；Claude 这一支的图片放在流式输入的开场 user 消息里。Codex 和 Muse 的提问显示在 DSH 自己的问题卡片上，关掉卡片等于“取消”，CLI 不会干等。
- **对话中途插话**：一轮进行中，用输入框的「插话发送」（Ctrl/Cmd+Enter）发的消息会交给正在跑的 CLI（Claude Code、OpenCode、Codex、Pi、Muse 都支持；其余先存着，本轮结束后作为同一会话的下一轮发出）。CLI 收下的消息，DSH 随后为它开的那个 step 立即结束，不会把同一句话再问一遍。做法见 `docs/ENGINE.md` §3.2。
- **每家的设置**：设置 → 提供方 → 最下面的「CLI 程序与环境变量」可以给每家 CLI 指定要启动的程序（比如桌面应用自带的那份），以及启动它时的全局 / 每家环境变量；运行、模型发现、检测版本都带上。
- **关闭智能体遥测**。同一设置面板可以为下次启动的 CLI 应用厂商自己的遥测退出选项，并查看各 CLI 的覆盖范围。
- 推理强度：CLI 报告了强度的，路由在选择器里就提供。
- **命名连接**：在设置 → 提供方创建 CLI 连接，再从当前对话的模型选择器浏览或搜索。搜索结果按连接分组，Pi 会使用各连接实际可用的模型目录。选中模型时才同时应用连接和模型，最近使用也记住连接。更换连接时重新建立 CLI 会话，并带上已有对话作为上下文。
- **命名连接账号池**：Claude Code 和 Codex 可在命名连接中添加账号并在独立目录登录。对话、架构师和 worker 达到用量上限且有可用账号时，插件迁移原生会话记录并在同一回合续跑。
- **Codex**：用模型弹层运行原生上下文压缩和审查，管理计划协作、快速模式和目标，打开子线程查看回复与工具轨迹。完成一个回合后，可从同一面板派生独立 Codex 会话，继承原历史、连接和目标。派生时不会启动模型回合。
- **Codex 会话管理**。在 DSH 会话菜单改名、归档或恢复时，已绑定的 Codex 线程会在原配置目录同步更新。重开桌面后，待同步的归档状态可继续处理，恢复后的消息沿用原线程。
- **进度快照**。在对话标题栏打开「进度快照」，可回看带标注的设计草图与应用截图，播放时间线、拖动滑块对比相邻版本或放大查看。支持宿主工具的可写项目回合可用 `pandacode_progress_snapshot` 发布。截图发布成功后已保存到当前会话，可以删除项目里的临时截图。
- **项目内搜索**。从右侧「文件」工具栏同时查找当前会话目录中的文件名和正文。正文支持区分大小写、全字和正则，并按文件显示命中行与高亮。文件名结果直接打开宿主原生预览，正文结果定位到命中行。
- **CLI 集成配置**。技能总览可切换查看 MCP 服务器、Claude Hook 事件和已启用插件，并显示项目、用户及当前命名连接的来源。[桌面截图](docs/cli-configuration-inventory.png)
- **CLI 斜杠命令对照**。在技能总览切到「斜杠命令」，按名称或 CLI 比较当前项目公布的命令。表格标明原生命令、已发现项和待发现的目录，滚动时保留命令名和 CLI 表头。[桌面截图](docs/cli-command-matrix.png)
- **跨 CLI 续聊记录**。切换到另一家 CLI 并成功收到回复后，回合末尾的「续聊」可展开查看前后使用的 CLI 和模型。[桌面截图](docs/cli-handoff.png)
- **CLI 技能总览**。从右侧「文件」工具栏查看 Codex、Claude Code、Pi、DeepSeek、OpenCode、Kimi Code 和 Cline 的项目与用户技能。按名称或 CLI 筛选，查看同名技能的多个来源。点击「比对内容」可核对同名技能的 `SKILL.md` 和资源文件，并标出内容不同或无法读取的来源。支持当前会话中已配置技能目录的命名连接，技能调用和管理走各 CLI 与宿主的入口。
- **CLI 技能部署**。在同一面板切换到「部署」，选择现有技能及来源，预览后可部署到 Codex 或 Claude Code 的项目、用户或当前命名连接目录。部署状态在重启后保留，可更新、恢复或停用。停用前显示将移除和保留的文件数量，手工修改、额外文件及未托管副本会保留。项目部署更新 Git 的本地排除规则。
- **CLI 规则部署**。在「CLI 技能总览 → 规则」填写规则名称和 Markdown，检查目标后逐项预览确认。可向 Codex 的 `AGENTS.md` 或 Claude Code 的 `CLAUDE.md` 部署、更新、恢复或停用托管区块，支持项目、用户和当前命名连接。文件其他内容、手工修改的区块及未托管区块都会保留。Windows 隔离安装版实测了 Codex 项目规则的键盘预览、取消和确认，四个目标（两家 CLI 各含项目和用户范围）的本地接口覆盖见 [ENGINE.md](docs/ENGINE.md#11-规则部署验收2026-11-28)。
- **本机技能库**。从同一部署面板预览并保存现有技能的 `SKILL.md` 和资源。保存后可将技能库选为来源，原目录移走后仍可部署。更新库中版本后，已有部署可单独确认更新。停用所有同名托管部署后，可预览并移出库中副本。
- **资源用量**。在「设置 → 智能体 → 资源用量」刷新查看 DSH 后端内存、运行中会话、活动工作智能体、看板终端和插件本地存储。
- **提示缓存**。在「提供方 → 用量活动」比较各 CLI 的固定指引方式，按最近 7、30 或 365 天查看本机日志已报告的缓存读取和写入量。
- **任务流程预览**。在会话标题栏的「任务流程」点选流程，查看说明、原始步骤、依赖及当前 CLI 的预检结果。通过预检后可运行，编辑入口在流程名称右侧。
- **设计批注**。从右侧「文件」工具栏打开项目画板，用现有 HTML 预览查看设计。批注可指定 CSS 选择器和源码行号，支持解决、删除及追加到会话草稿。将画板的宿主打开方式切到「纯文本」后，可以从批注跳到对应行。
- **本地服务**。从右侧「文件」工具栏查看本机 TCP 监听地址和进程名。点击一项即可用宿主浏览器打开该地址。列表和刷新仅读取系统监听表。
- **智能体活动**。从窗口左下角查看运行中、待审批、待审阅计划和待回答的会话。选中条目会直接打开对应的宿主会话。
- **会话对照**。从左侧会话的「…」菜单加入对照。右栏可并行阅读最多五条其他会话的近期文字与流式回复。点击卡片标题即可切换主会话，在主会话中使用原生输入和审批。
- Claude Code 已在真实 DSH 桌面端通过回答、续接、命令审批、附件与停止生成验证。OpenCode 和 Pi 的宿主工具也经过真实 CLI 验证。覆盖范围和已知差异见 [`docs/ENGINE.md`](docs/ENGINE.md) §7–§9。

#### 模型来自实时发现，不是写死的常量

照搬 PandaCode `src-tauri/src/providers.rs::list_models` 的做法，`src/model-discovery.js` 直接从已安装的 CLI 读取真实目录，一个 harness 一个探测器（`discoverAgent(id)`）：

| 来源 | 探测方式 | 读到的字段 |
|---|---|---|
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio --no-session-persistence --strict-mcp-config --mcp-config '{"mcpServers":{}}' --settings '{"disableAllHooks":true}'`，写一条 `control_request: initialize` 再读 `control_response` | `models[].value`（id）、`resolvedModel`（显示名）、`supportedEffortLevels`、`contextWindow`、`description` |
| Codex | `codex app-server` → `initialize` → `initialized` → `model/list`（`limit:100`） | `data[]` 的 `model`/`displayName`/`hidden`/`supportedReasoningEfforts` |
| OpenCode | v2 独立模型 API，v1 `opencode models --verbose` | 模型名称、上下文容量、已配置推理档位。详细目录不可用时读取模型 ID 列表。 |
| Kimi | `kimi provider list --json` | 只读白名单字段（id / 名称 / 默认说明），凭据类字段永不进结果 |
| Pi / Oh My Pi | `--mode rpc` 握手上问 `get_available_models`；omp 先等 `ready`，大目录走 base64 `rpc_chunk` 重组 | 模型 id、名称、efforts、上下文窗口 |
| Muse | `muse serve --no-session-log`（`MUSE_LOGIN=0`）→ `initialize` → `model/list` | 目录行 |
| ZCode | `zcode app-server` → `session/create`（plan 模式、只读元数据）→ 读完发 `session/close` | 目录行 |
| Grok Build | `grok --no-auto-update agent stdio` → ACP `initialize` 的 `_meta.modelState`；拿不到就再开一个带 `authenticate` 的 metadata session | 目录行 |
| 8 个 ACP harness：DeepSeek `dsh --profile acp`、Command Code `command-code acp`、Cline `cline --acp`、Kilo `kilo acp`、GitHub Copilot `copilot --no-auto-update --acp --stdio`、Devin `devin acp`、Hermes `hermes acp`、Antigravity（`antigravity` / `agy acp`） | ACP `initialize` → `session/new`，catalog 在 `configOptions` 里 | 模型 + thought level |
| GLM / MiMo | 不跑 CLI：文档化的固定阵容 | 静态行（见下） |
| 提供方页每一行 | OpenAI 兼容 `GET <base>/models`；Base URL 或 Key 缺失时回退到该行 harness 的 CLI 探测 | `data[]` / `models[]` 的 id + name |
| Harbor Agent | 没有已验证来源 | 明确返回 `no verified model source` |

- 在「设置 → 智能体 → 提供方 → CLI 程序与环境变量 → OpenCode」展开「模型范围」，可从原生目录勾选常用模型。范围适用于选模列表，默认项始终可用。清空并保存可恢复完整目录，已有会话仍可继续使用当前模型。
- GLM 静态行：`glm-5.3`、`glm-5.3-flash`、`glm-5.3[1m]`、`glm-5.3-flash[1m]`、`glm-5-turbo`；MiMo 静态行：`mimo-v2.6-pro`、`mimo-v2.6-pro[1m]`、`mimo-v2.6-flash`、`mimo-v2.5-pro`、`mimo-v2.5`。每条都带 “Availability depends on your plan.”，不替账号判断能不能用。

- 结果缓存在 `store.modelCatalog`（成功 10 分钟 / 失败 1 分钟），picker 打开时按需 `POST /models/discover`，底部显示“实时模型 · N 个可选 · 更新于 HH:MM”并提供刷新（`force:true`）。
- 读取失败会给出短错误 + 重试，绝不回退到写死的旧版本 id；`src/catalog.js` 里的 `models` 只剩 `['default']`（default 表示“用 CLI 当前配置的模型”）。
- **一次失败的读取不会抹掉上一次成功的列表**（`src/model-discovery.js` `retainLastGood`）：条目仍是 `ok:false` 并带 `error` 和新的 `fetchedAt`（所以 1 分钟后会重新询问），同时保留上次的 `models` 和 `lastOkAt`。界面写明「读取失败：<原因> · 以下为 HH:MM 的结果」，这些行留在屏幕上但置灰、不可选，直到「重试」成功；从未成功过的条目才是空列表。本机 `codex app-server` 冷启动实测 6–9 秒，贴着原版同样的 8 秒超时线，超时是会发生的。
- Windows 上这些 CLI 都是 npm `.cmd` shim，统一经 `resolveCommandPath` + `toSpawnTarget` 启动。

本机实测（2026-11-24，用 `createModelDiscovery().discoverAgent(id, { force: true })` 直接打本机 CLI）：

```
claude   (2.1.325)     5 行   default · opus(Claude Opus 5) · fable(Claude Fable 5.2) · sonnet(Claude Sonnet 5) · haiku(Claude Haiku 5.5)
codex    (0.169.1)    12 行   default · gpt-6.2-sol · gpt-6.2-astra · gpt-6.1-terra · gpt-6.1-sol · gpt-6-astra · …
opencode (1.19.6)     48 行   opencode/… · opencode-go/…
pi       (1.5.2)       3 行   default · cc-switch-open-code-go/glm-5.3-flash · cc-switch-open-code-go/deepseek-v4.1-flash
zcode    (0.17.0)      1 行   default
dsh      (0.2.0-rc.2) 42 行   ACP configOptions（id 以 ["ds","deepseek-v4.1-flash"] 形式回来，见 docs/verification.md）
glm / mimo            各 6 行（含 default）
kimi / omp / muse / grok / command-code / cline / kilo / copilot / devin / hermes / antigravity / harbor
                       0 行 + 一句明确错误（本机没装这些 CLI）
```

#### 能力矩阵

`src/catalog.js` 的 `CAPABILITY_ROWS` + `CAPABILITY_DEFAULTS` 是 PandaCode 源码里的事实，三态：**✅** 源码无条件支持、**❌** 源码明确拒绝、**?** 只能由运行时 CLI 自己回答（ACP capabilities / 会话模式协商 / 模型级 flag）。这张表说“这个 CLI 能做什么”，不等于“本插件现在的 argv 已经这么发”（后者见本表下面的说明）。

| harness | headless | resume | planMode | effort | images | mcp | fullAccess |
|---|---|---|---|---|---|---|---|
| `claude` | ✅ | ✅ | ✅ 原生 `--permission-mode plan` | ✅ low/medium/high/xhigh/max | ✅ | ✅ | ✅ |
| `codex` | ✅ | ✅ | ✅ 原生 `read-only` 沙箱 | ✅ 由模型目录给值 | ✅ | ✅ | ✅ `danger-full-access` |
| `opencode` | ✅ | ? | ✅ 原生（写进 `OPENCODE_CONFIG_CONTENT`） | ✅ | ✅ | ✅ | ✅ |
| `glm` | ✅ | ✅ | ✅ | ✅ 同 Claude 档位 | ✅ | ✅ | ✅ |
| `mimo` | ✅ | ✅ | ✅ | ✅ 同 Claude 档位 | ✅ | ✅ | ✅ |
| `pi` | ✅ | ✅ `--session-id` | ✅ 由插件禁工具（CLI 无 plan 模式） | ✅ off…xhigh | ✅ | ✅ | ✅ |
| `omp` | ✅ | ✅ | ✅ 同上（非原生） | ✅ off…xhigh | ✅ | ✅ | ✅ `--approval-mode yolo` |
| `grok` | ✅ | ? | ✅ 只读策略（非原生） | ✅ | ✅ | ✅ | ✅ |
| `deepseek`（`dsh`） | ✅ | ? | ✅ 只读策略（非原生） | ✅ | ✅ | ✅ | ✅ |
| `kimi` | ✅ | ? 由 ACP 自报决定 | ✅ | ✅ | ✅ | ✅ | ? |
| `muse` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `zcode` | ✅ | ✅ | ✅ | ✅ | ❌ 明确拒绝图片 | ❌ 桥接时故意不挂 MCP | ✅ `yolo` |
| `cline` | ✅ | ? | ✅ Plan/Act | ✅（含 `none`） | ✅ | ✅ | ? |
| `kilo` | ✅ | ? | ✅ | ✅ | ✅ | ✅ | ✅ |
| `antigravity` / `commandcode` / `github-copilot` / `devin` | ✅ | ? | ✅ | ✅ | ✅ | ✅ | ? |
| `hermes` | ✅ | ? | ✅ 只读策略（非原生） | ✅ | ✅ | ✅ | ? |
| `harbor` | ? | ? | ? | ? | ? | ? | ? |

矩阵是“CLI 的事实”，分两条路落到插件里。**走协议驱动的 harness**（ACP 那 11 个、Codex、Muse、Pi / omp、ZCode）不经 argv：续接、强度、权限、图片由各自的驱动和 CLI 协商，`capable()` 回答“能不能被要求这个能力”。**走 argv 的**只有 Claude 这一支，本插件**当前已验证的 argv** 只能表达矩阵的一部分（`src/adapters.js` 的 `ADAPTER_FEATURES`）：

- 推理强度：只有 `claude`（`--effort`）和 `codex`（`-c model_reasoning_effort="…"`）真的落到参数上；
- 权限模式：只有 `claude` / `codex` 有原生 argv；其它 harness 选非“标准”模式会在启动前被明确拒绝，不静默降级；
- resume：`claude` / `codex` / `opencode` / `pi` / `zcode` 有已验证参数；`dsh` / `grok` 的 argv 仍是 one-shot（经协议驱动时各自续接）；
- images：argv 形式不带图片，请求会写进 `refusals` 并如实报“没有发送附件”；会话引擎里，收图的 harness 收到 DSH 附件库里的图片（`src/images.js`，照原版 `providers/attachments.rs`：最多 4 张、每张 5 MB、共 12 MB）——协议驱动在自己的协议帧里发送，Claude 这一支的对话回合在流式输入的开场 user 消息里发送；
- 宿主工具：Claude、ACP 和 Muse 用 loopback HTTP，Pi / omp 经扩展调用 HTTP，Codex 用原生动态工具。详见 [`docs/ENGINE.md`](docs/ENGINE.md#7-当前和原版的出入)。

### 提供方

![提供方](docs/agents-providers.png)

- 每个 CLI 一张 Provider 卡：Base URL、API Key、Key 环境变量名、模型列表、安装状态。
- API Key 只写入 `$DSH_HOME/agent-hub/secrets.json`（尽力 0600），只向浏览器返回 `已保存 / 来自环境变量 / 未配置`，永不回传明文。
- 运行 CLI 时按 Provider 注入 `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` / `DEEPSEEK_BASE_URL` / `XAI_BASE_URL` / `ZAI_BASE_URL` 与对应 Key；Base URL 为空则沿用 CLI 自己的登录与端点。
- GLM / MiMo 走 Claude Code + 自己的 Key；未配置 Key 时路由器不会把它们当作可用 Worker。
- MiniMax Code 使用自己的 Token Plan 登录。提供方卡片会读取 CLI 本机的登录，显示 5 小时与每周额度的剩余百分比及重置时间；登录过期时提示先打开 `mcode` 刷新，再点「刷新额度」。
- 同一套环境透传也支持 `HTTP_PROXY` 等外部变量（由 CLI 自身继承）。
- **每家 CLI 自己的设置**（页面最下面的「CLI 程序与环境变量」，对应原版 `provider_settings.rs`）：可以给一家指定要启动的程序（绝对路径；比如装在非默认位置的桌面应用自带的那份），以及**全局**和**每家自己的环境变量**（每家最多 64 条）。它们加在这一家的所有进程上：运行、worker、架构师、对话回合、模型发现、`--version` 探测；启动自己加的登录 / 端点 / Pi bridge 在它之后并盖过同名变量。程序路径可以是相对路径也会被拒绝；Claude 的位置同时也是 GLM / MiMo 的。

#### Provider 维度（`providerId`）

- 一个 provider 行 = `{ id, agent, name, protocol, baseUrl, keyEnv, models, enabled }`，默认 10 行（`claude`、`codex`、`opencode`、`pi`、`deepseek`、`grok`、`zcode`、`glm`、`mimo`、`commandcode`）。GLM / MiMo 的 `agent` 是 `claude`，所以它们是“Claude Code + 自己的端点”的配置行，不是另一个 harness。
- 选择会存到 5 个地方：`defaults.providerId`、profile 的 `architect.providerId` 与每个 `workers[].providerId`、任务（`tasks[].providerId`）及它们启动的 worker 记录（`workers[].providerId`）。
- 读回时用 `resolveProviderId(state, agentId, value)` 校验“这一行必须存在、启用且属于这个 agent”；不匹配就当没选（回退到该 agent 自己的 provider 行），不会报错，也不会把 GLM 的 Key 送到 DeepSeek。
- 注入规则：`protocol` 决定 base URL 变量（anthropic → `ANTHROPIC_BASE_URL`、openai → `OPENAI_BASE_URL`、deepseek → `DEEPSEEK_BASE_URL`、xai → `XAI_BASE_URL`、zai → `ZAI_BASE_URL`）；`keyEnv` 决定 Key 变量；当 protocol 是 anthropic 而 `keyEnv` 不是 `ANTHROPIC_API_KEY` 时额外注入 `ANTHROPIC_AUTH_TOKEN`（GLM/MiMo 走这条）。
- `agent_hub_run`、`agent_hub_run_parallel`（每个 task）、`agent_hub_worker_start`、`agent_hub_worker_dispatch`（每条 assignment）、`agent_hub_tasks`、`agent_hub_architect_start` 都接受 `provider_id`；worker 的后续轮次沿用已存的行（`agent_hub_worker_followup` 不再接受它）。任务切换 `agent` 时，旧的 `providerId` 会被丢弃重算，不会跟着走到新 harness 上。

#### 账号与连接（Codex / Claude）

![账号与连接（个人账号已打码）](docs/agents-accounts.png)

- **Codex**：读取 `CODEX_HOME`（默认 `~/.codex`）下的 `auth.json`，从 id_token 只提取 email / plan / account id，**不复制 token**；当前登录显示为 `trails...@... · plus plan`。
- **Codex 额度与重置卡**：在「提供方 → Codex」查看每个登录账号的重置卡数、各额度窗口剩余百分比和重置时间。点「使用重置卡」并确认目标账号后，桌面通过该账号的 Codex CLI 提交一次请求并重新读取余额。独立登录目录的命名连接也能单独查看。 [查看桌面截图](docs/account-quota-light.png)
- **Codex 全局偏好**：展开 Codex 提供方或命名连接，点击「Codex 全局偏好」可查看回复风格及本机 Codex 公布的可编辑开关。逐项保存后回读实际生效值。
- **CLI 原生终端**。Codex、Claude Code、GLM、MiMo、Kimi、OpenCode、Pi、Oh My Pi、Muse Code、Grok、Cline 和 Hermes 可从模型菜单续接原生会话，也可从空白会话打开独立终端。终端可收起再打开。Pi、Oh My Pi 和 Hermes 需要完全访问模式，Hermes 续接时还会核对原本机网关会话的策略。GitHub Copilot CLI 可在空白会话打开 Standard 或 Plan，已有 ACP 会话通过 Plan 续接，工具审批遵循 Copilot 原生设置。
- **`/console [命令]`**。在支持原生终端的会话中发送 `/console` 即可打开终端。发送 `/console /status` 时，终端有输出后可点「插入命令」。光标回到终端，审阅后按 Enter 执行。可选参数会随 DSH 的命令结果保存在当前会话中。
- Kimi、Claude Code、GLM 和 MiMo 可在斜杠菜单的终端分组查找专属命令。Tab 补全为 `/console /命令` 草稿。也可直接提交命令，再在打开的终端里插入和执行。
- **Claude**：读取 `CLAUDE_CONFIG_DIR`（默认 `~/.claude`），文件不可见时调用 `claude auth status` 判断登录态。
- **导入当前账号**：把 CLI 现有登录注册为 Agent Hub 账号，`agent_hub_run` 通过 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 使用它。
- **添加账号**：创建私有目录（`~/.codex-agent-hub-*` / `~/.claude-agent-hub-*`），运行 `codex login` / `claude auth login --claudeai`；面板显示等待浏览器、登录链接和代码输入框（Claude 需要时），完成后自动变为已登录。
- **从目录导入**：填写已有 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 路径。
- **账号池**：为 Codex/Claude 打开后，按 lastUsed/uses 在已登录账号间轮换；关闭则固定使用当前账号。
- 运行结果里会返回实际使用的 account（label/email/home），但不返回任何凭据。
- 账号数据存在 `state.json` 的 `accounts` / `activeAccounts` / `accountPools`；登录进程由插件自己管理，10 分钟超时，dispose 时清理。

### 用量与限额

- 每次 Claude/Codex 运行都解析 `usage` 与 `cost`：输入/输出 token、cache token、美元成本。
- 账号记录累计 `usage {inputTokens, outputTokens, costUsd, runs}`；Provider 页直接显示 `xx k tok · $x.xx`。
- 命中 `usage limit / rate limit / quota / 429 / credit` 等错误时，账号进入 **60 分钟限额冷却**，Provider 页显示「限额中 / 冷却至」。
- 账号池开启时，`agent_hub_run` 遇到限额会标记当前账号并从池里换下一个账号重试一次；池关闭时不自动换号。
- Worker 每轮同样累计 usage；stored account 限额时，下一轮优先换池内可用账号。
- 这是**本地账本 + 错误信号**，不是 Anthropic/OpenAI 官方 quota API；没有伪造远端额度。

#### 订阅额度（`src/usage.js`）

- `GET /usage` 读缓存，`POST /usage/refresh`（可带 `providers`、`force`）主动读；默认缓存 60 秒，强制刷新仍会 10 秒合并，单次超时 8 秒、上限 256 KiB。
- 额度来源包括 Claude Code OAuth、Codex app-server、GLM Coding Plan、DeepSeek API 余额、OpenCode Go、Kimi Code 和 Antigravity 独立 CLI。无公开来源的 CLI 显示原因。
- 状态是 `known`（有没有可读来源）/ `status`（`ready` / `signedOut` / `unavailable` / `error`）/ `windows[]`（vendor 真的发了才有）/ `stale`：刷新失败时保留上一次真实数字并标 `stale`，不拿 0 覆盖。
- 凭据只在本模块内使用，不写进快照、不写日志、不进 `state.json`。
- 在「设置 → 智能体 → 提供方」展开默认的 Claude Code、GLM、DeepSeek 或 OpenCode，查看缓存和上次成功查询时间。点「刷新额度」读取该提供方。订阅计划显示剩余百分比和重置时间，GLM 区分额度周期和月度 MCP 用量。DeepSeek 保留各币种原始余额精度，并显示赠金和充值拆分。在「CLI 程序与环境变量」展开 Kimi Code 或 Antigravity，可刷新其原生额度。在「命名连接」点击对应 Claude Code 连接的「额度」可分别查询其订阅。[提供方截图](docs/provider-quota.png) · [命名连接截图](docs/named-claude-quota.png)

### 智能体团队

![智能体团队](docs/agents-teams.png)

- **经典团队设置**：开关；打开后团队入口直接进入“架构师与工作智能体”面板。
- **智能体团队**：命名团队列表；每个团队是一份可复用的模型配置（主控 + 包含的模型），可在模型选择器/团队入口里切换。
- **主导指导**：追加到架构师的内置规则，不替换规则。
- **团队编辑器**：团队名称、筛选模型、按 harness 分组的模型复选框、主控单选、N 个模型计数、保存团队 / 取消。
- 保存写入 `$DSH_HOME/agent-hub/state.json` 的 `profiles`，并设为 active；旧 profile 的 worker 历史不受影响。
- 这一步只管理“选哪些模型、谁主控”，不在这里配置任务板或工作树。

#### 架构师与工作智能体弹层

![架构师与工作智能体](docs/agents-team-popover.png)

- 从状态卡 **架构师与工作智能体**、composer 的 **团队** 按钮或弹层里的任务看板按钮打开。
- **团队配置**：选择、保存为…、删除。
- **架构师 · 计划与审查**：两种模式，由下面一行切换。
  - **在当前会话中运行**（原生会话模式）：和原版 `architect.rs` 里“架构师的默认值取自会话自己的选择”一致。这一行显示当前对话回答用的模型和推理强度，点开列出 DSH 目录里的模型——**包括会话引擎注册的各 CLI 分组**（Claude Code、Codex、OpenCode…），选中即通过宿主接口应用到当前会话，下一条消息起生效，composer 的模型位同步变化。
  - **外部 CLI**：这一行选一个 CLI 和模型做架构师。它是会话引擎能跑的 CLI 时，对话也切到它（下一条消息起由它回答，同时它负责为派发出去的工作做规划和审查）——选它、或带着已保存的它切到这个模式，都会立刻切换；若该 CLI 没有可用的驱动或不能挂载团队 MCP 工具（如 ZCode），外部架构师启动时会被明确拒绝，不会退化成只能规划、不能派发的回合。
- 原版里对话可以直接跑在 Claude Code 这个程序上；DSH 这边通过会话引擎做到同一件事（见上面「会话引擎」）。
- **工作智能体**：编号行、名称、agent、model、增删；同时运行 `无限` 或数字；共享 checkout 提示。
- 底部 `使用单智能体` / `保存设置`。设置会持久化到当前 profile。

#### 团队面板：成员、内联审批与加载更多

- **四页签**：团队编排弹层把同一份 `/overview` 分成 **工作 / 成员 / 任务 / 消息**；计数都由当前数据算出，不额外请求。
- **成员行**：持久 worker 与会话回传按 id 合并，显示状态、`#id · provider/model`、摘要（会话投影 > worker summary > checkpoint summary）、最多 3 个文件 + `+N`、队列原因和 checkpoint blocker；按运行中 → 等待/等待子任务 → 排队 → 失败/中断 → 其余排序。
- **内联审批**：待审批只取 `pending`，先看 `meta.workerId`，没有再经 `meta.taskId` 找任务的 `workerId`；行上显示“待审批 N”和允许/拒绝，分别提交 `approved` / `denied`（`by: "user"`）。busy/error 以 worker 为键，一个成员的慢请求或失败不会禁用别的成员；没有 worker 归属的审批（如强制移除工作树）不显示在成员行。
- **加载更多**：任务看板右侧“消息”面板默认只显示 20 条便笺/消息；列表达到 20 条时出现“加载更多便笺 / 加载更多消息”，请求带当前 `scope`（消息 `limit=200`），成功后显示“已全部加载”。失败保留当前列表并显示错误；切换团队会清空已展开的列表。

#### 持久 Worker 会话

![持久 Worker](docs/agents-workers.png)

- `agent_hub_worker_start` 创建持久 Worker；第一轮后保留 CLI 原生 session id。
- `agent_hub_worker_dispatch` 一次把 1–24 个持久 Worker 写入队列并立即返回 `workerIds`；带 `key` 幂等、`dependsOn` 依赖、`replaces` 替换，依赖/额度/文件租约满足后由泵启动，不阻塞调用。与 `run_parallel` 的一次性输出不同，这些 worker 之后还能 follow-up。
- `agent_hub_worker_followup` 用原生 resume 继续同一个会话：
  - Claude `claude -p --resume <id>`
  - Codex `codex exec resume <id> --json`
  - OpenCode `--session`、Pi `--session-id`、ZCode `--resume`
  - DSH / Grok 没有已验证的 resume，仍走 one-shot
  - 每次 resume 让 `attempt +1`；省略 `files` / `read_only` 时继承该 worker 上一次的写作用域与只读模式。
- `agent_hub_worker_read` / `list` 查看状态、turns、transcript、live output：`read` 按字符窗口分页（默认 24 KiB，上限 64 KiB，返回 `nextOffset`/`truncated`），`list` 按 `offset`/`limit` 分页（默认 20，上限 50，返回 `total`/`nextOffset`/`hasMore`）；两者都按调用者 scope 隔离。`read` 的 `checkpoint:true` 才返回完整检查点。
- `agent_hub_checkpoint_worker` 也按 scope 校验：直接 worker 只能写自己；架构师/lead 只能写自己 dispatch scope 内的 worker。外队或未知 id 统一返回 `unknown worker: <id>`，不泄露存在性；带 key 的记录重启后仍可从行上的 key 识别。
- `agent_hub_worker_cancel` 终止当前轮并保留 session id；`reason` 写入 `worker.error`，行标 `abandoned: true` 并推进一次 `resultRevision`，其子智能体经调度器一并停止。
- **完成态与继续**：`finish_team` 是一次性决定；`completed` 快照再次 finish 返回 `team <scope> is already completed`，不重写 summary 或水位。`run_parallel` / `worker_start` / `worker_dispatch` 在 `completed` 团队上拒绝新工作；新目标由外部架构师重新启动时打开（`startObjective`：新 generation/轮次/派发水位，清空 summary/error）。`interrupted` 不是终点，仍可显式 resume 或继续派发。
- **Worker 会话**面板：展开看完整 transcript 和实时输出，输入框直接 follow-up，运行中可取消；4 秒轮询。
- Worker 记录持久化到 `state.json` 的 `workers`；重启后 `running` 变为 `interrupted`，保留 session 以便继续；残留的 `running` 行在 60 秒后被泵按孤儿结算为失败。
- 首轮默认 `wait:true`；长任务用 `wait:false`，再用 read 获取输出。

#### 子智能体（roster / dependsOn）

- `src/subagents.js` 是 PandaCode “sub-workers” 的本地点子：一个 direct worker（或架构师）下面**一层**子智能体，带依赖图、状态机和“下一个该跑的”。
- 行形状：`{ id: 'sub-…', parentId, name, provider, providerId, model, effort, status: idle|running|done|failed|blocked, task, reason, dependsOn[], readOnly?, approval: ask|auto|review|plan|full, checkpoint, createdAt, updatedAt }`；保存在 `state.json` 的 `subagents`（一个数组，最旧在前，上限 200）。
- 规则（全部由离线测试锁定）：每个 parent 最多 8 个；只一层（已存在的子智能体不能再当 parent）；依赖只能是同一个 parent 的兄弟，成环会被拒绝；`assign()` 碰上未满足的依赖 → `blocked` + `waiting for dependency <id>`；`complete({ok:true})` → `done`，并把因此满足的依赖行从 `blocked` 改成 `idle`；`cancel()` / `complete({ok:false})` 统一落到 `failed` 并写 `reason`（`cancelled: …` / `failed`），依赖它的行变 `blocked`。
- 权限：新行默认 `full`（harness 认识该模式时），再受父 worker 当前审批上限压制；`read_only` / `readOnly`、只读父会话或父的 `plan` 都落到 `plan`。显式 `approval` 在 `spawn` 顶层和每条 `assignments[]` 上都生效，`POST /subagents` 同样校验它（未知模式 → 400 `INVALID_BODY`）；`replaces` 重试沿用被替换行记录的模式，旧行没有存模式时回落到父默认。除 Claude Code、Codex 外的 harness 认不出被夹逼后的模式，就存成 `ask`；`plan` 原样保留，跑不了时由启动路径明确拒绝。Pi / Oh My Pi 的 `plan` / `full` 只有随包的 RPC 权限桥能约束时才允许启动。只读父会话能读 roster 和 digest，不能 dispatch、spawn 或跑排队行。
- `digest(parent)` = `{total, running, ready, blocked, done, failed}`：`ready` 是“idle 且依赖都已 done”，`blocked` 包含 legacy idle 但依赖未满足的行，所以五个计数相加等于 total。
- 真正跑一轮走 `runTurn(worker, { task, dependsOn, parentId })`：`index.js` 把它接到 `workers.start` / `workers.followup`（复用 providerId/model/effort 与 native session id），跑完再 `complete(id, { ok })`；失败时先写 checkpoint 再落 `failed`。
- 接口：`GET /subagents?parent_id=`（roster + digest）、`POST /subagents`（spawn）、`POST /subagents/next`（跑 `nextReady()` 挑出的那一行，`wait:false` 时后台跑、浏览器轮询）、`POST /subagents/:id/{assign,checkpoint,complete,cancel}`；`/overview.subagents` 带同一个 digest；模型工具是 `agent_hub_subagents`（roster/spawn/assign/checkpoint/complete/cancel/next/digest）。
- 界面：“架构师与工作智能体”弹层的 **子智能体** 区：归属下拉（架构师 / 每个 worker）、digest 六个计数、每行状态与依赖 chip、checkpoint 摘要、启动 / 取消、添加子智能体（名称 + harness/模型 + 依赖）。

### 模型路由

![模型路由](docs/agents-routing.png)

- 三种模式（原版 `model-routing.ts` 的 `MODES`）：
  - **最便宜**（`cheapest`）：在成功率 ≥ 最低成功率的候选里，从阶梯的第一级起选最便宜的；
  - **均衡**（`balanced`）：成功率与成本加权；
  - **最佳**（`quality`）：成功率优先。
- 这是 PandaCode 的 **Panda Router 的移植**（`src/keyword-router.js`、`model-tiers.js`、`model-health.js`，照 `panda_router/*.rs`、`model_routing.rs`、`model_health.rs`）：原版在 x86_64 Windows 上不带 ONNX profiler，走的关键词启发式，插件也是。原版自带的 248 条路由期望和 31 份画像逐个数值对上（`test/keyword-router.test.mjs`）；另补了中文关键词（原版只有英文）。
- 候选是“已安装 CLI 的已发现模型”（命名团队用自己的名单），去掉「用于团队的模型」里关掉的、去掉失败后被暂停的。设置页的「不可用的模型」列出暂停的模型和倒计时，可以「立即允许」。
- 路由预览显示 pick、成功率、难度 1–10、成本、候选与升级阶梯；成本是路由器估算的**美元数**。
- **开关是生效的**：关闭后 `model: "auto"` 退回 CLI 自己的默认模型，`agent_hub_route_models` 与试路由都回答“模型路由已关闭”，试路由的输入框和按钮禁用。
- `agent_hub_run` / `agent_hub_run_parallel` 可用 `model: "auto"` 显式路由。路由开启且有可用的已评级模型时，省略 agent、model 和 provider_id 也会自动选模型。`agent_hub_route_models` 可一次预览多个任务。
- 一个 worker 在它的 CLI 上失败、而同一模型在另一个健康的 CLI 上也有时，自动换过去重试（`fail_over`）。
- 与原版的出入见 `docs/ENGINE.md` §7 第 10 条。

### 外部 CLI 架构师（MCP）

![外部架构师调用时间线](docs/agents-architect.png)

- `agent_hub_architect_start` 启动外部架构师并附上其协议支持的宿主工具，使用团队设置里的 CLI、模型、推理强度和提供方。
- Project board 的 Architect 抽屉有外部架构师表单和调用时间线：目标、状态、耗时、每次 MCP tool 的 args/耗时/结果摘要。
- 时间线来自真实 JSON-RPC 记录，不是从最终文本里猜的。
- MCP server 绑定 `127.0.0.1` 随机端口，使用随机 token；发现文件 `$DSH_HOME/agent-hub/mcp.json`（0600），`bin/agent-hub-mcp.mjs` 作为 stdio ↔ HTTP bridge。
- 架构师可自己调用：
  - `agent_hub_agents`、`agent_hub_route_models`
  - `agent_hub_worker_start/followup/dispatch/read/list/cancel`
  - `agent_hub_team_directory`（只读队友目录，按 scope 隔离）
  - `agent_hub_run`、`agent_hub_run_parallel`
  - `agent_hub_profile`
- 系统提示要求它只规划/派发/审查，不直接改文件；worker 的写作用域仍由架构师自己协调。提示词带原版 `architect.rs` 的全部规则（批量派发后审查、每个任务的 key 与验收标准、`readOnly: true`、不用原生 subagent、显式处理失败的 worker）、`Maximum parallel workers: N|unlimited.`，以及团队名单。
- 外部架构师面板的标题写明会用哪个 CLI；每次运行记录显示 CLI、模型和推理强度；停下来的那一轮（暂停、静默、失败）有 **继续上次运行**。
- 停摆处理按原版文档：静默的轮次是看门狗自己的结果，不重试，下一次启动用“继续计划”开场；失败的轮次至少一分钟后才重试；用户发起的那一轮只回答不派发算完成，而“继续轮”仍不派发就暂停。
- 实测：外部 Claude 架构师通过 MCP 调用了 `agent_hub_agents`，回答 “20 agents”；同一轮没有直接改文件。
- 架构师各轮独立起进程，支持原生续接的 CLI 会恢复同一会话。工具时间线保留结果摘要，长度上限 1200 字符。

### 任务看板（全屏）

![任务看板](docs/agents-board.png)

- 从状态卡 **任务看板** 或 Team 弹层进入，独立全屏 overlay，不再塞在设置页里。
- 点击看板标题筛选项目，支持按名称或完整路径搜索。各列数量跟随项目筛选，工作树任务归入所属项目。筛选在下次打开看板时保留，新增任务采用所选项目目录。
- 在任务详情中可编辑标题和描述。保存后会更新卡片，下一次启动使用新描述。运行期间需先停止任务才能编辑。
- 新建或编辑任务时，在描述中输入 `@` 可搜索所属项目或工作树的文件。用方向键选中候选，按 Tab 或 Enter 插入相对路径。
- 任务详情可直接发送回复。待处理任务可用自定义首条消息启动，已有任务继续使用绑定的工作智能体。已结算任务需要先重新打开。
- 任务运行时可将回复加入队列，也可编辑或移除待发回复。点击「插话」可尝试把回复送入当前回合。后台按顺序续发，任务停止、失败或应用重启后可从看板继续。完全访问任务的排队回复逐条审批。
- 待发回复可拖动或用上移、下移按钮排序。「立即发送」优先尝试插话，明确拒收后可停止当前回合，再沿用同一会话优先发送。
- 已登记的工作区可通过「从 GitHub 导入」读取开放 Issue。使用本机 `gh` 登录，按指派人、标签和关键词筛选后批量加入待处理列。任务保留来源链接，未启动时可同步 Issue 更新。
- 任务详情可关联当前仓库已有的 Pull Request。可从开放列表选取，或输入 PR 编号及同仓库链接。看板卡片与详情同时显示 Issue 来源和 PR 状态。
- 关联或创建 PR 后自动打开详情，也可从任务工具栏重新打开。可查看 CI 检查、审查、提交和文件，并按需展开每个文件的补丁。
- PR 正文、评论和审查支持 Markdown，包括表格、任务列表和代码。远程图片显示为链接。
- 开放 PR 可在详情中选择压缩合并、合并提交或变基合并，确认后交由 GitHub 执行。取消关联只清除任务中的 PR 链接。
- 看板回合成功后，从智能体输出识别同仓库 PR，并核对当前分支或回合内的创建时间。已关联的开放 PR 和草稿会保留。
- 看板可打开当前项目的 GitHub Actions，搜索和筛选运行，并按需查看作业、步骤与产物信息。
- 工作流详情可回看最多五次历史尝试，并查看当前及历史作业的 Markdown 摘要。
- fork PR 的运行缺少 GitHub 显式关联时，Actions 会尝试按来源仓库、分支与提交匹配，可纳入对应的 PR 筛选。
- 创建 PR 时可选择经核对的 fork 上游仓库。确认后只把选定提交推到 fork，再向上游目标分支创建 PR。
- 失败的工作流可生成修复任务，项目也可发起工作流文件检查。任务描述可编辑，提交后使用所选智能体、审批设置和工作树启动。
- Issue 列表支持打开讨论任务或编辑后启动解决任务。再次打开已关联的 Issue 会定位到原任务。
- PR 详情可创建讨论、审查、修复失败检查或处理审查意见的任务，保留 PR 关联并默认沿用来源工作树。
- 项目级 Pull Requests 列表可搜索开放 PR，查看详情与文件补丁，打开按 PR 筛选的 Actions，或直接发起关联任务。
- 任务详情的「查看工作区更改」显示绑定工作树的 Git 状态，按需读取暂存、未暂存和未跟踪文件的补丁。
- 工作区更改面板支持单文件和批量暂存、取消暂存，并可用提交说明创建本地提交。
- 任务详情的「打开任务终端」可在绑定工作树运行宿主终端，支持多个标签页、键盘输入和随面板调整尺寸。收起面板后可继续原终端。
- 看板的「打开项目终端」可直接进入登记项目的根目录。即使项目没有任务，也能打开终端。切换项目后，各自保留终端标签和输出。关闭仍有活动进程的终端时，可选择收起面板并保留进程，或确认关闭。
- 当前项目或任务工作树存在 `pandacode-run.sh` 时，可以从看板或任务详情直接启动。运行中的标签可重复打开，脚本退出后可重跑。脚本可用 `# pandacode-preview:` 声明浏览器地址或工作区内的 HTML、SVG 文件。
- 打开看板或重新聚焦窗口时，会检查当前项目的 GitHub 关联状态。看板打开期间每五分钟检查一次，读取失败时继续显示上次成功的状态。
- 任务详情可预览仓库、源分支和目标分支。点击「推送并创建 PR」会重新核对干净工作区与已确认提交，推送同仓库分支并将新 PR 关联到任务。
- 四列 **待处理 / 进行中 / 待审查 / 已结算**，列头有 stage dot、计数和待处理的 `+`；空列有原版占位文案。
- 任务卡：标题、两行描述、agent 头像 + 名称 + workspace、worktree chip、运行中点、错误行、`▶ 启动` / `重试`。
- 点击卡片打开 400px 详情：stage、agent/model/approval/worktree、描述、Start/Retry/Settle/Reopen/Stop、两击 Delete、runs、关联 persistent worker 的 transcript + live output。
- `+ 添加任务`：标题、描述、agent、审批（标准 / 自动接受编辑 / 代理审批 / 计划模式 / 完全访问）、active worktree；创建后自动选中。
- 详情/抽屉会挤窄四列，和原版 board 的任务详情行为一致。

### 工作树与审批

![Worktrees](docs/agents-worktrees.png)

- Board 顶部的 **审批 N / 工作树 N / 工作智能体 N / 消息 N / 架构师** 打开同一个 420px 抽屉。
- **工作树**：创建、刷新状态（dirty / ahead / missing）、移除；默认只删工作树、保留分支，有未提交改动时拒绝，**不会自动 `--force`**；强制移除先创建审批。
- **审批**：待审批列表、批准/拒绝、过期时间、历史；完全访问任务与强制移除工作树是真实的单次消费门。成员视图会把带 worker 归属的待审批内联到成员行（见「团队面板」）。
- **工作智能体**：持久 Worker 列表、transcript、live output、follow-up、cancel、checkpoint。
- **消息**：共享笔记与团队消息（游标/未读/广播）；默认 20 条，带当前 scope 的“加载更多”可展开完整列表。
- **架构师**：外部 Claude Code 架构师 + MCP 调用时间线。
- 审批文案使用原版术语：标准 / 自动接受编辑 / 代理审批 / 计划模式 / 完全访问；未映射的 CLI 只能选标准，不会静默降级。
- 强制移除是真实的第二道门：第二次点击会先在审批队列创建 `worktree.force-remove` 请求，批准并消费后才执行。
- 任务可以指定 `worktreeId`，启动 Worker 时使用工作树路径作为 `cwd`；路径缺失/已移除会拒绝启动。
- 权限模式映射到 CLI 原生参数：
  - Claude：`--permission-mode manual|acceptEdits|auto|plan|bypassPermissions`（Full access 追加 `--allow-dangerously-skip-permissions`）
  - Codex：`--sandbox workspace-write`、`--approve-for-me`、`--sandbox read-only`、`--dangerously-bypass-approvals-and-sandbox`
  - 其他 CLI 没有已验证的映射：只允许 Standard，选其他模式会在启动前明确拒绝。
- Full access 任务启动前必须先在审批队列通过；审批记录持久化、30 分钟过期、单次消费。
- 模型工具：`agent_hub_worktrees`、`agent_hub_approvals`。

### 动态模型发现与团队协作

会话标题栏的「参考图板」可按项目整理 PNG、JPEG 和 WebP 图片，支持粘贴、拖入和编辑图注。将图板附到下一条消息后，当前会话或同项目的工作智能体可以按需查看图片。

任务看板的「外部架构师」支持选取或粘贴最多四张参考图。附件随首轮目标发送，后续审查沿用原生会话。参考图在启动前保存到本地。重开时，尚待领取的请求可以继续，状态未知的请求可查看或清除。运行失败时保留表单，便于确认后重试。

会话标题栏的 Token Saver 支持 Caveman、Lean code、Quiet tools 和 RTK，可按会话调整或保存为新会话默认。启用、变更和每八条普通消息时附加一次提示，关闭时发送一次恢复普通风格的指令。检测到本机 RTK 时，可开启命令输出压缩提示。当前会话有可信的上下文占用数据且达到 75% 时，面板提供一键精简建议。新消息的提示作为独立上下文发送，复制气泡仅得到用户正文。面板可刷新本会话已关联的 Codex 或 Claude Code 原生日志用量，提示包发出后会另显示本次设置生效以来的 Token。

在会话标题栏打开「团队改动」，可以按回合查看宿主及已结算 worker 的文件清单、作者和补丁。切换「按文件」可沿重命名查看该文件在本会话中各回合的原始补丁。差异支持「统一」「并排」和「自动换行」。并排时分别显示新旧行号。关闭换行后，长代码可在补丁区单独横向滚动。在同一回合勾选最多 8 个文件后点「准备审查」，预览后可将审查草稿插入当前输入框，再由用户发送。工具在写入前后上报的文件会进入记录；遇到并发编辑时，面板会提示归属不确定。[桌面截图](docs/turn-changes.png)

- **Discover models**（Provider 页每张卡、`agent_hub_models`）：有 Base URL + Key 时读 OpenAI 兼容的 `GET <baseUrl>/models`；Base URL 或 Key 缺失时回退到该行 harness 的 CLI 探测器（Claude/Codex/OpenCode/Kimi/Pi/omp/Muse/ZCode/Grok/8 个 ACP harness；GLM/MiMo 是静态阵容）。Harbor Agent 明确回答“没有已验证的模型源”。
- 成功缓存 10 分钟、失败缓存 1 分钟；密钥只用于一次请求，不出现在结果、错误或状态文件里。
- **Team messages** 区的共享笔记（`teamNotes`，带 rev/author/cursor，列表按 key 分页并隐藏保留的 `objective`）、团队消息（`teamMessages`，`recipient` 别名、广播副本、游标/未读/约 24 KiB 分页）和 Worker checkpoint 都可持久化；新出现或变化的 blocker 会推进协调水位，唤醒空闲 lead。CLI 架构师通过 `agent_hub_team_notes` / `agent_hub_team_messages` / `agent_hub_checkpoint_worker` 使用，直接 worker 还能用 `agent_hub_team_directory` 读同队目录；checkpoint 目标也按同一 scope 校验（外队/未知 id 为 `unknown worker`）。
- 模型工具：`agent_hub_models`、`agent_hub_team_notes`、`agent_hub_team_messages`、`agent_hub_checkpoint_worker`、`agent_hub_team_directory`。

### 团队状态卡

![团队状态卡](docs/agents-status.png)

- 会话头部 **Team** 胶囊（people icon + count）与 composer 官方 `conversation.input.right` 的 **Team** 按钮。
- 浮层标题随状态变化：**Ready for review** / **Team is working…** / **Team**；右侧 N tasks + 关闭。
- 最多 6 个 Worker 行：头像、名称、`agent · model`、`Working… / Done / Needs attention / Failed`；没有 Worker 时显示 `No active workers` + `Architect & workers`。
- **Team messages** 折叠区显示最近消息与未读数。
- **继续**：`failed`/`interrupted` 快照显示“继续”（不再显示暂停/停止），走 `/team/control` 的 resume；`failed` 的错误句显示在控制行内，不重复在摘要下。
- **等待投影**：会话 lead 的回合结束时若仍有未结算成员，团队显示为“等待”；下一条用户消息或新派发回到“进行中”。这只改状态，不改轮次、generation 或派发水位。
- 底部 **Architect & workers** 打开团队弹层，**任务看板** 打开全屏 Project board，Refresh 复用同一个 overview 轮询（不新增定时器）。
- 设置页的浮层/状态卡都只使用官方 slot，不依赖第三方扩展的 composer slot。

### 模型工具

| 工具 | 作用 |
|---|---|
| `agent_hub_agents` | 列出安装状态、版本、适配器、默认值、Provider、当前团队配置 |
| `agent_hub_run` | 把一个自包含任务派给一个 CLI；`model:"auto"` 使用本地路由 |
| `agent_hub_run_parallel` | 一次派发 1–24 个独立任务，按并发上限执行，结果保序 |
| `agent_hub_route_models` | 预览一个或多个任务的 pick / alternatives / ladder / difficulty |
| `agent_hub_worker_start` | 创建持久 CLI Worker，保留 native session id |
| `agent_hub_worker_dispatch` | 1–24 个持久 Worker 入队，立即返回 `workerIds`；`key` 幂等、`dependsOn` 依赖、`replaces` 替换，由泵按依赖/额度/租约启动 |
| `agent_hub_worker_followup` | 用 resume 继续同一个 Worker；每次 `attempt+1`，`files`/`read_only` 可继承 |
| `agent_hub_worker_read` / `agent_hub_worker_list` | 读取状态、turns、transcript、live output；`read` 按字符窗口（24/64 KiB），`list` 按 offset/limit（20/50）分页并按 scope 隔离 |
| `agent_hub_worker_cancel` | 取消当前轮并保留 session；`reason` 写入被放弃的行，推进一次 `resultRevision` |
| `agent_hub_architect_start` | 外部 Claude 架构师 + MCP 工具桥，自己派发/审查 worker |
| `agent_hub_team_state` | 读取当前派发 scope 的团队快照、成员状态与排队原因 |
| `agent_hub_team_directory` | 只读队友目录：scope 隔离、最多 50 行；架构师/lead 与直接 worker 可用 |
| `agent_hub_finish_team` | 显式完成团队：全部 worker 已结算或放弃后才允许，并写入 summary；`completed` 后再次调用被拒绝，不重写 summary/水位 |
| `agent_hub_plan` | 用当前 Architect（CLI 或默认 CLI）产出计划与 JSON 任务清单 |
| `agent_hub_profile` | 读取当前团队配置、主导指导、Provider、已保存 profiles |
| `agent_hub_tasks` | 任务板：list/get/create/update/start/sync/settle/reopen/stop |
| `agent_hub_worktrees` | 工作树：list/create/status/remove/prune |
| `agent_hub_approvals` | 审批队列：list/request/decide |
| `agent_hub_models` | 模型发现：list/discover（Provider 或 CLI） |
| `agent_hub_updates` | CLI 更新检查：state/check/install（缓存 6 小时；install 只在用户要求时用） |
| `agent_hub_team_notes` | 团队共享黑板：list/get/set/delete（按派发 scope 隔离；rev/author/cursor/offset，`objective` 保留） |
| `agent_hub_team_messages` | 团队邮箱：send/read/list（`recipient` 别名、广播副本、单调 seq 游标、未读、约 24 KiB 分页） |
| `agent_hub_checkpoint_worker` | 保存 Worker 的 summary / next / blocker（可选 key 幂等；新 blocker 推进协调水位；worker 只能写自己，架构师/lead 只能写本 scope 成员） |
| `agent_hub_subagents` | 子智能体：roster/spawn/assign/checkpoint/complete/cancel/next/digest（一层、带 dependsOn） |

---

## 安装

本仓库的 `package.json` 声明了 `dsh.bundle`（指向仓库根的 `cordis.patch.yml`），因此可以直接从源码安装。需要 Node.js ≥ 22.19.0 和 pnpm。

> 0.3 系列改过两次名：`dsh-agent-hub` → `dsh-agent-deck` → **`dsh-command-deck`**（npm 认为 `dsh-agent-deck` 与已有的 `dsh-agentdeck` 过于相似，无法发布）。显示名仍是 **Agent Deck / 智能体指挥台**；插件行 id 仍是 `agent-hub`，状态目录仍是 `$DSH_HOME/agent-hub`。装过旧包的话，先移除旧包再安装新包。

### 从 npm 安装

```powershell
dsh plugin --profile web add dsh-command-deck
```

不指定版本时，npm 安装使用所选 registry 的 `latest` 标签。要固定到 `0.4.0`，先用 `npm view dsh-command-deck@0.4.0 version` 在同一 registry 查询。查到该版本后，再执行 `dsh plugin --profile web add dsh-command-deck@0.4.0`。也可按下文使用 GitHub、插件市场或本地包。

### 从 GitHub 安装（Web / CLI profile）

```powershell
dsh plugin --profile web add github:chenjunyi000/dsh-agent-hub
```

也可以使用完整仓库地址：

```powershell
dsh plugin --profile web add https://github.com/chenjunyi000/dsh-agent-hub.git
```

首次安装会拉取依赖（`@xterm/xterm`、`sharp` 等）。安装完成后重启该 profile 的 `dsh web`，浏览器刷新。

这两条命令安装默认分支 HEAD 的快照。要固定到 `0.4.0`，请按下文从 `v0.4.0` 打包，再把生成的 `.tgz` 路径传给 `dsh plugin --profile web add`。

### 在 DSH 界面里「添加插件」

设置 → 插件 → 添加插件，输入框接受下面几种形式：

| 输入 | 可用性 |
| --- | --- |
| `dsh-command-deck` | 所选 registry 的 `latest` |
| `github:chenjunyi000/dsh-agent-hub` | 默认分支 HEAD 的快照，安装为 `dsh-command-deck` |
| `https://github.com/chenjunyi000/dsh-agent-hub` | ✅ |
| 本机仓库目录的绝对路径，或 `.tgz` 的绝对路径 | ✅ 本地安装 |

界面里的「安装源」只影响 npm 包名这一种形式；GitHub 与本地路径不经过 npm。

### 桌面端（DSH Desktop）

远端提供 `v0.4.0` tag 后，可以拉取该版本并在本地打包。

```powershell
git clone --branch v0.4.0 https://github.com/chenjunyi000/dsh-agent-hub.git
cd dsh-agent-hub
npm pack
```

得到 `dsh-command-deck-0.4.0.tgz`，在 DSH 的 **插件管理 → 本地安装** 选择它，启用后重启 DSH。

> `desktop` profile 由 Electron 专用管理，不要用 `dsh plugin --profile desktop add` 修改；桌面端的更新方式见下面「更新插件」。

### 本地开发

```powershell
# 直接链接工作副本
dsh plugin --profile web add link:<仓库路径>
# 或安装打包产物
dsh plugin --profile web add <仓库路径>\dsh-command-deck-0.4.0.tgz
```

重启该 profile 的 `dsh web`，浏览器刷新。

### 从插件市场安装（Discover）

DSH 默认不带索引源。先打开 **插件 → 实验性插件 → Custom plugin indexes**，再到 **Discover → Add index source** 填入本仓库的索引地址：

```text
https://raw.githubusercontent.com/chenjunyi000/dsh-agent-hub/main/market/index.json
```

添加后搜索「Agent Deck」或「智能体指挥台」。索引显示 `0.4.0` 后即可安装该版本，安装源为索引指定的 Git 提交。

### 更新插件

`github:` 依赖是**快照**：pnpm 在安装时把当时默认分支 HEAD 的 commit 写进 profile 的 `pnpm-lock.yaml`，之后 `install`、重启 DSH、升级 DSH 都不会重新解析它，所以会一直停在旧提交上。要换到新代码，必须重新添加这条依赖。

更新统一用 **remove + add**，不要就地 `update`：0.3.1 把包名从 `dsh-agent-deck` 改成了 `dsh-command-deck`，从更早版本就地更新会把旧名字留在 profile 的 `package.json` 里，与仓库当前的 `package.json` 对不上。非桌面 profile 的完整流程：

```powershell
# 1. 看当前装的是哪个包名
dsh plugin --profile web list

# 2. 卸掉旧条目（按上一步看到的包名；下面以 0.3.1 起的名字为例）
dsh plugin --profile web remove dsh-command-deck

# 3. 重新安装，取默认分支 HEAD 的当前快照
dsh plugin --profile web add github:chenjunyi000/dsh-agent-hub

# 4. 重启该 profile 的 dsh web，再刷新浏览器
```

如果第 1 步列出的是 `dsh-agent-deck` 或 `dsh-agent-hub`，第 2 步按实际包名移除。用 `link:` 安装的可在移除后重新执行 `dsh plugin --profile web add link:<仓库路径>`。用 npm 固定版本时，先按上文确认 registry 可用，再用带版本号的包名替换第 3 步的 GitHub 地址。

桌面 profile 由 Electron 管理，不要用 `dsh plugin --profile desktop …` 更新：App 运行时它会被 App 持有的 profile 锁拒绝（等待 120 秒后失败），profile 没初始化时也会报错要求先打开一次 App。桌面端请在 App 的插件管理里操作，或按上面「桌面端（DSH Desktop）」的 `npm pack` 步骤装本地 tarball。

### 验证安装

- 设置 → 左侧出现「智能体」。
- 会话头部出现「CLI 团队」按钮。
- HTTP：`GET http://127.0.0.1:<port>/plugin/dsh-agent-deck/health` 返回 `{ ok: true }`。

---

## 使用

### 1. 设置默认智能体

设置 → 智能体 → 默认智能体选已安装的 CLI → 默认模型可输入自定义 ID。省略 `agent` 的 `agent_hub_run` 会使用它。

### 2. 配团队

点「团队设置」：

- Architect 选「当前会话（原生）」或「外部 CLI 规划器」。
- 主导指导写清楚边界，例如「架构师只做规划、派发和审查，不直接改文件」。
- Workers 按任务拆：实现、审查、测试可以各用一个 CLI/模型。
- `Unlimited` 适合独立任务；有共享文件时建议有限并发并写清作用域。

保存后，新派发生效。当前会话再收到任务时，系统提示会带上团队规则与 roster。

### 3. 派发

对模型说：

> 用 agent_hub_run_parallel 把这三个独立任务分别派给 Worker 1/2/3，要求各自给出改了哪些文件和验证结果。

或直接让架构师规划：

> 先用 agent_hub_plan 让 Codex 规划，再按计划并行派发。

### 4. 原生团队与 CLI 团队怎么选

- 需要 DSH 原生 roster、任务板、消息、队友会话：用 **Agent Teams**（`spawn_teammate` 等）。
- 需要复用本机 Claude Code / Codex / OpenCode 等订阅与配置：用 **Agent Hub**（`agent_hub_run*`）。
- 两者可以同时用；不要让它们改同一批文件。

---

## 原生复用与架构

| 能力 | 使用 |
|---|---|
| DSH 队友 roster / mailbox / task board / Web UI | 原生 `@deepseek-ai/dsh-experimental-agent-team-profile` |
| 设置页壳、slot、主题 token | 原生 `settings.section` + `--dsw-*` / `--dsh-*` |
| 工具注册 | 原生 `ctx.tools.register` |
| 系统提示 | 原生 `ctx.systemPrompt.section` |
| 浏览器数据通道 | 原生 `ctx.webServer.register`（`/plugin/dsh-agent-deck/*`） |
| 外部 CLI 执行 | 本插件（零运行时依赖，`node:child_process`） |

```
Browser
  settings.section（四个页签 + 团队弹层）─┐
  session.header.utilities（团队状态）    ─┼─ fetch /plugin/dsh-agent-deck/*
                                          │
Host plugin                               ▼
  routes.js    overview / refresh / defaults / profiles / providers / providers/key /
               routing / route / accounts* / usage / usage/refresh / workers* / runs /
               health / tasks* / worktrees* / approvals* / models / models/discover /
               coordination/* / subagents* / architect/start / architect/runs
  tools.js     agents / run / run_parallel / route_models / worker_*（start/dispatch/followup/
               read/list/cancel）/ plan / profile / tasks / worktrees / approvals / models / updates /
               team_notes / team_messages / checkpoint_worker / team_state / team_directory /
               finish_team / subagents（共 25 个工具）
  prompt.js    built-in rules + lead guidance + roster
  store.js     $DSH_HOME/agent-hub/state.json + getSection/setSection
  secrets.js   $DSH_HOME/agent-hub/secrets.json（0600，Redacted API）
  accounts.js  Codex/Claude 账号、CODEX_HOME/CLAUDE_CONFIG_DIR、登录、账号池
  workers.js   持久 CLI worker、native session id、resume、transcript、cancel
  tasks.js     任务板：pending / in_progress / review / completed，runs、sync
  worktrees.js git worktree 创建/状态/移除/prune，不强制
  approvals.js 权限模式 → CLI 原生参数；持久审批队列
  model-discovery.js 每个 harness 一个探测器（20 行）+ Provider /models
  usage.js     CLI 订阅额度、API 余额和缓存
  subagents.js 一层子智能体 roster + dependsOn 状态机（200 行上限）
  coordination.js teamNotes / teamMessages / checkpoint
  mcp.js       127.0.0.1 MCP server + 0600 discovery file
  architect.js Claude 架构师 + MCP config + allowed tools
  providers.js 10 provider rows + providerId 解析 + env/key 注入
  router.js    deterministic local router（cheap / balanced / best）
  catalog.js   20 CLI descriptors + 能力矩阵（CAPABILITY_ROWS）
  detect.js    搜索安装目录、读取 CLI 版本、检查 npm 更新
  adapters.js  claude / codex / opencode / pi / zcode / grok / dsh + effort/permission flags
  runner.js    spawn + timeout + abort + JSONL parse + 2 MiB cap
```

### CLI 适配器（已验证 headless 形式）

| CLI | 形式 |
|---|---|
| Claude Code | 对话与持久 worker 使用 `--input-format stream-json --replay-user-messages`；有宿主审批服务时通过 `--permission-prompt-tool stdio` 逐工具审批。独立架构师使用一次性输入 |
| Codex | `codex exec --json --skip-git-repo-check -`，prompt 走 stdin |
| OpenCode | `opencode run --format json <prompt>` |
| Pi | `pi -p --mode json <prompt>` |
| ZCode | `zcode -p <prompt> --surface terminal` |
| Grok Build | `grok -p - --output-format streaming-messages-json` |
| DeepSeek | `dsh --profile headless <prompt>` |

其余 CLI 只做检测与展示，避免猜一个会破坏真实 CLI 的参数。

---

## 数据与安全

- 状态文件：`$DSH_HOME/agent-hub/state.json`；可用 `DSH_AGENT_HUB_STATE` 覆盖。不会写入项目目录。分节：`defaults / profiles / providers / routing / accounts / activeAccounts / accountPools / workers / architectRuns / runs / tasks / worktrees / approvals / teamNotes / teamMessages / teams / dispatches / subagents / modelCatalog`。
- Provider 密钥：`$DSH_HOME/agent-hub/secrets.json`（尽力 0600），只保存用户主动粘贴的值；API 只返回 `saved / env / none`，不返回明文。删除 Key 会立即从文件移除。模型发现只把 Key 用于一次请求，不写入结果或错误。
- HTTP 路由只接受 `/plugin/dsh-agent-deck` 前缀；写请求校验 `Origin`/`Host`，跨站 403；body 上限 64 KiB；响应 `no-store`。
- 账号导入只读取 `auth.json` 中的 email/plan/account id 元数据，**不读取、不复制 access/refresh token**；运行仍由 CLI 使用自己的登录文件。Provider 页只在用户配置 Base URL/Key 时向子进程注入对应环境变量。
- 审批不是假的：`ask/auto/review/plan/full` 通过 Claude/Codex 原生参数生效；插件自己的危险动作（full 任务启动、强制移除 worktree）进入持久审批队列，必须批准且单次消费。没有已验证权限映射的 CLI 会明确标注，不会假装生效。
- 工作树使用真实 `git worktree`，默认不强制；有未提交改动拒绝移除，分支默认保留。它不是文件系统沙箱，其他终端仍可修改文件。
- 单任务硬超时 10 分钟（可配 1–1800 秒），输出合计上限 2 MiB，可取消；非零退出是失败结果，不会让插件崩溃。
- Worker 输出、团队消息和 CLI 架构师的 peer 消息都按**不可信数据**处理；系统提示要求验证后再报告成功。
- 不自动安装/升级 CLI；只显示安装命令和更新状态，避免在 DSH 进程里改全局环境。

---

## 兼容性与限制

- 已在 **DeepSeek Harness 桌面应用 0.2.1-rc.5**（`D:\Program Files\dah\DeepSeek Harness.exe`，`desktop` profile）中实际加载并点按：四个页签、Provider 密钥保存/移除、路由预览、Codex 账号导入均正常；会话头部「CLI 团队」按钮、输入框上方状态卡与 `/plugin/dsh-agent-deck/*` 路由正常。
- 全局 CLI `0.2.0-rc.2` 也用于离线/集成测试；目标范围 `0.2.x`。
- Node `>=22.19.0`；Windows / macOS / Linux。Windows 的 npm 批处理 shim 直接启动包声明的入口。无法验证的批处理启动器会被拒绝；可在设置中指定实际可执行文件或 Node 入口。
- 原版的 18 个 harness 都能当 worker、架构师和任务来派（Harbor 只有探测器）；续接、强度、图片这些能力各按自己的驱动或 argv 协商（见「能力矩阵」）。
- CLI worker 的持久会话与持久队列已可用（`agent_hub_worker_*`、`agent_hub_worker_dispatch` + Worker 会话面板），但还不是 PandaCode 那种由原生 Team roster 管理的 worker；没有原生 heartbeat、独立的每 worker 审批队列（成员行只有内联批准/拒绝）、服务端 push 事件或跨机器迁移。面板仍走共享的 4 秒 `/overview` 轮询。
- CLI worker 目前不出现在原生 Agent Teams roster；原生队友用 `spawn_teammate`，CLI 队友用 `agent_hub_worker_*` / `agent_hub_run*`。
- 模型路由使用 Panda Router 的关键词启发式。候选来自已安装 CLI 的目录，包括已配置的 GLM Coding Plan 和 MiMo Token Plan。两家共用 Claude Code 程序，自动派单时采用各自的端点与密钥。差异见 `docs/ENGINE.md` §7 第 10 条。
- 架构师的「当前会话」沿用 DSH 会话当前的模型；这个模型可以在 composer 的模型位里切换（见「Composer 模型位」）。
- Provider 密钥是本地文件（尽力 0600），不是 OS Keychain；共享 Windows 账号的用户需自行保护 home 目录。
- 任务板、工作树、审批、模型发现和团队协作已接入桌面端；真实 Claude Worker 已完成一次 `full` 审批 → 启动 → `SMOKE_DESKTOP` → 待审查 → 结算的闭环。
- 外部 CLI 架构师：Claude 这一支带宿主的 MCP 工具（`--mcp-config` + `--strict-mcp-config`，MCP 服务器/桥和调用时间线已验证）；Codex、Muse、Pi、Oh My Pi 和 ACP 类 harness 走各自的回合 MCP 桥，也在 `MCP_CAPABLE_ARCHITECTS` 里。不能挂团队工具的 CLI（如 ZCode）在启动前就会被明确拒绝，不会只规划不派发。
- 没有 OS 级文件锁；写作用域是协调建议。worktree 隔离可用，但不是沙箱。
- 审批队列是插件级的（full 任务、强制移除 worktree）；成员视图的内联审批只是同一队列按 worker 的归并展示，不产生新的审批记录；CLI 自己的权限提示仍由各 CLI 的原生模式决定。
- 原生 Agent Teams roster 仍未接入 CLI Worker；需要 DSH 暴露注册 API，当前不猜内部接口。
- 模型发现覆盖 21 个 CLI（每家一个探测器；GLM+MiMo 为静态阵容）+ Provider `/models`；只有 Harbor Agent 明确回答“没有已验证的模型源”。探测器全部依赖本机真的装了那个 CLI，没装就只得到一句错误，不会回退到写死的旧 id。
- 订阅额度与余额有 7 种可读来源。
- 如果组合里没有 `webServer` 或 `settings.section`，设置页/状态卡会降级；模型工具仍可用。

---

## 开发与验证

```powershell
cd dsh-agent-hub
npm test          # 本机实测 2125 项，2122 通过，0 失败，3 项 ONNX 跳过（test/keyword-router.test.mjs）
npm run check     # ① 243 个 JS 逐个 node --check（按目录发现）② 客户端不得在提前 return 之后调用 Hook
npm pack          # 重新打安装包
node tools/preview/serve.mjs   # 本地预览，见下
```

`npm run check` 的第二项针对的是假 React 测不出来的一类崩溃：组件在数据到达前 `return`，数据到达后才调用剩下的 Hook，真 React 会报 #310 并把整个插槽卸载（2026-11-24 修过一处 `TeamModal` 的实例）。检查工具自身也有测试（`test/check-tools.test.mjs`），确认它们在该报错的时候真的会报错。

首次在干净签出中运行测试前，可以用安装包在临时目录准备运行时依赖。在同一个 PowerShell 会话里执行。

```powershell
$pluginPackage = (npm pack --silent | Select-Object -Last 1)
$testDependencies = Join-Path ([IO.Path]::GetTempPath()) ('dsh-agent-deck-deps-' + [guid]::NewGuid())
npm install --prefix $testDependencies --no-package-lock (Join-Path (Get-Location) $pluginPackage)
$env:NODE_PATH = Join-Path $testDependencies 'node_modules'
```

#### 本地预览：不开 DSH 也能看真实界面

单元测试跑在假 React 上，看不出布局、对比度和 Hook 规则问题。`tools/preview/` 用浏览器版 React 渲染**真实的** `client/client.js`，套上**宿主真实的主题样式表**（从本机安装的 `@deepseek-ai/dsh-client-ui-theme` 里抽出来），后端路由由插件自己的 `src/index.js` 回答：

```powershell
cd tools/preview/vendor-deps; npm install     # 仅预览用的 React，有自己的 package.json；别在仓库根目录执行 npm install
cd ../../..; node tools/preview/serve.mjs      # 默认 http://127.0.0.1:4173/
```

- `/?scene=settings&tab=framework|providers|teams|routing`：设置四页；`?scene=team|architect|board|card`：团队弹层 / 架构师 / 看板 / 状态卡；不带参数是 composer 与模型位。
- `&theme=light`：宿主的浅色调色板（深色是默认）。`&compact` 模拟 composer 行放不下时的紧凑模式；`&fallback` 模拟宿主没有 `modelDirectories` 时的回退；`&refuse=session/writer-held` 模拟宿主拒绝一次选择。
- 安全边界：后端跑在 **状态的副本** 上（私有临时目录，清空了 worker / run / subagent 记录，`secrets.json` 从不复制），只监听 127.0.0.1。不要在预览里点任何会启动 worker 或架构师的按钮——那会真的跑一轮 CLI。

（同一小时内子智能体接线刚落地时曾有一瞬 438/436 pass/2 fail，两个断言随后被改到位；
详见 `docs/verification.md`。）

覆盖：

- 21 个条目的安装/版本/更新解析、缓存、节流、坏输出；
- argv 适配器的 argv/stdin、JSONL 解析、失败回退；
- runner 的超时、取消、进程树、2 MiB 上限、并发与保序；
- store 的 profiles/providers/routing/accounts/runs/损坏恢复；
- 密钥存储、Provider 行、Key 注入与 `enabled=false`；
- Codex/Claude 账号导入、id_token 元数据、私有目录登录、账号池、`CODEX_HOME` / `CLAUDE_CONFIG_DIR`；
- Panda Router：原版 `panda_router` 的 248 条路由期望与 31 份画像逐个数值对上（`test/keyword-router.test.mjs`，348 条通过）、模型分级、模型健康度（失败后的冷却与换 CLI 重试）、候选过滤（`test/router.test.mjs`、`test/model-tiers.test.mjs`、`test/model-health.test.mjs`）；
- routes 的状态码、Origin、body 上限、provider/key/routing/route、serveHttp；
- tools 的默认 agent/model、`model:auto`、Provider env、cwd、并发、失败记录、plan/profile；
- prompt 的 roster/guidance/refresh；
- 任务板 create/start/followup/sync/settle/reopen/stop/remove、wait:false 对账、失败重试；
- git worktree 创建/状态/移除/prune、分支占用、dirty 拒绝、merged 才删分支；
- 审批五种模式的 Claude/Codex 精确 argv、队列去重/过期/单次消费、两道真实门；
- 模型发现 Provider `/models`、每个 harness 探测器、缓存/强刷、密钥不泄漏、Windows `.cmd` shim；
- 能力矩阵三态与它门控的 argv（不支持的 effort/approval/images 写进 `refusals`，而不是静默丢弃）；
- 订阅额度：`known:false` 不造数字、401/403/429 映射、失败保留上次 `stale` 数字；
- 子智能体：一层限制、8 个/父、依赖必须同父、环拒绝、blocked→idle 回流、cancel→failed、digest 五数相加等于 total、默认 `full` 受父上限与只读父会话夹逼、`replaces` 沿用原模式、旧行回落父默认、无权限参数的 harness 存 `ask`（`test/subagents.test.mjs`，31 条）；
- 每个 harness 的模型探测器各自的 argv/handshake/登错路径（`test/model-discovery.test.mjs`，46 条）；
- 团队笔记/消息游标/未读/广播、Worker checkpoint；
- index 的工具/路由/section/dispose 装配；
- client bundle 的 ModuleLoader 闭包、四个 slot（含 composer 模型位的 priority 遮蔽与回退）与四个页签；
- composer 模型位与选择器：会话目录的归一化、锚定定位、当前对话分组的选择 / 拒绝 / 推理强度、当前会话的 CLI 分组、独立的团队默认设置、失败后保留上次的模型列表、未安装框架不列出、自定义模型 id 行、关闭原因、浅色 / 深色两套 token；键盘（方向键 / Home / End / Enter、Tab 在搜索框 / 侧栏 / 推理强度间循环、在面板任何地方打字都进搜索框）、分段强度控件与保存后的焦点归还、团队行、侧栏底部的渐隐；设置里的「模型路由」页（开关、模式、最低成功率、试一试、不可用的模型、用于团队的模型、模型分级）与团队页；
- 会话引擎：路由与 `llm/stream` 接管、会话绑定与续接、权限映射、工具卡片写进真实的 DSH `Session`（`test/engine.test.mjs`、`test/engine-dsh-session.test.mjs`）；各协议驱动（ACP、Codex app-server、Muse、Pi / omp 的 RPC、ZCode）的握手、回合、审批与收尾，一律用假进程，绝不启动真实的 CLI（`test/acp-driver.test.mjs`、`test/codex-appserver-driver.test.mjs`、`test/muse-driver.test.mjs`、`test/pi-rpc-driver.test.mjs`、`test/zcode-driver.test.mjs`）；
- agent 的提问 ↔ DSH 的问题卡片、附件库里的图片 → 各 harness 的图片块（`test/host-questions.test.mjs`、`test/images.test.mjs`：原版 `host_inputs.rs`、`attachments.rs` 的测试逐条改写）；
- 仓库自己的检查工具（`test/check-tools.test.mjs`）：语法检查与 Hook 顺序检查在该报错时真的报错。

真机冒烟（2026-11-22）：

- 本机 Claude Code `2.1.325` 通过 `claude -p` 返回 `AGENT_HUB_OK`，耗时 9.4 秒。
- 在 **DeepSeek Harness 桌面应用 0.2.1-rc.5** 中安装 `link:` 版本后，`dsh-app://app/` 页面加载插件：设置导航出现「智能体」，页面渲染 20 个 agent 行；头部「团队 0」按钮与状态浮层正常；`fetch('/plugin/dsh-agent-deck/overview')` 返回 200。
- 安装检测与 CLI 启动使用同一查找顺序。GLM/MiMo 配置别名通过 Claude Code 使用。

P5 桌面验收（2026-11-23，同一个桌面应用）：

- `full` 权限任务：点启动只创建 `task.full` 审批，任务保持待处理；批准后启动真实 Claude Worker，返回 `SMOKE_DESKTOP`；重启后 `/overview` 自动把任务推进到待审查；结算后进入已结算。
- 工作树：从 UI 创建真实 git worktree（`feat/ui-worktree`），状态显示“干净”；移除后目录消失、分支保留、记录变为已移除。
- 模型发现：Provider → OpenCode → Discover models，列出真实 `opencode models` 目录；Codex 当时从 `~/.codex/config.toml` 读到 `gpt-6.2-astra`（P5 之后已改成探测 `codex app-server` 的 `model/list`）。
- 团队笔记：UI 保存的 `p5.acceptance` 在重启后仍在 Team messages 区。
- 修复真机暴露的两个问题：Windows `.cmd` 模型发现；`wait:false` 任务不自动对账。

会话引擎的真实验证（2026-11-25，桌面端之外；`node tools/e2e/engine-turn.mjs`）：

- **Claude Code**：纯文本一轮、写一个文件、同一会话第二轮答出只在第一轮出现过的数字（续接成功）。
- **OpenCode（ACP）**：纯文本、写文件、续接、只读会话下拒绝写文件；**带图片的一轮**——一张上红下蓝的图，模型答 `red, blue`。
- **Pi（RPC）**：纯文本（有用量）、写文件、续接。
- **DeepSeek Harness（`dsh --profile acp`）**：纯文本、续接。
- 没验证的：Codex（要 VPN）、ZCode（桌面端之外没有模型）、GLM / MiMo（没有密钥）、未安装的那些 CLI；在真实的桌面端里的一轮。明细见 `docs/ENGINE.md` §8.1。

P6/P7 最终验收（2026-11-24，桌面应用 1280×820）：

- 设置页只在 **智能体** 打开时扩到 `min(1240px, 100vw - 48px)`，左侧保留 DSH 设置导航，右侧 720px 内容；切回其他设置页恢复原宽度。
- 四个页签为原版结构并已中文化：智能体框架（默认智能体 / 默认模型 / 智能体更新 / 每轮结束后检查项目 / 已安装智能体）、提供方（登录与密钥折叠卡）、智能体团队（经典团队设置 / 智能体团队 / 主导指导 / 团队编辑器）、模型路由（最便宜-均衡-最佳 / 最低成功率 / 关键词启发式 / 试一试 / 不可用的模型 / 用于团队的模型 / 模型分级）。
- 模型 picker：模型/框架计数是**算出来的**（列出来的 harness 的模型行 + 提供方模型行；列出来的 harness + 每行 provider），不写死；最近使用 / 团队 / 框架列表 / 默认与模型列表 / 推理强度 / 能力带；默认、架构师、Worker、添加任务四处共用。选中的值会以 `{agent, providerId, model, effort}` 提交（`providerId` 只在它真的属于该 harness 时才带上）。
- 能力带：每个智能体 / 提供方行下面显示 续聊 / 计划 / 推理强度 / 图片 / MCP / 完全访问 六项三态文字，值直接来自 `/overview.agents[].capabilities`。
- 架构师与工作智能体弹层：团队配置、架构师 · 计划与审查、主导指导、工作智能体、同时运行、使用单智能体 / 保存设置；架构师与 Worker 的模型行都打开同一个 picker。
- 状态卡：团队胶囊、待审查 / 团队工作中… / 团队、工作智能体行、团队消息、架构师与工作智能体 / 任务看板。
- composer 官方 `conversation.input.right` 出现团队按钮；点击打开同一个弹层。composer 的模型位（`conversation.input.model`）自 2026-11-24 起由插件接管，见「Composer 模型位」。
- 全屏任务看板：待处理 / 进行中 / 待审查 / 已结算 四列、任务卡、右侧详情、添加任务、审批 / 工作树 / 工作智能体 / 消息 / 架构师五个抽屉。
- 未安装的 CLI 不进 picker（它正是当前保存的选择在用的框架时除外，那一行变暗）；不会保存无法运行的默认值。
- 最终截图：`docs/agents-framework.png`、`docs/agents-picker.png`、`docs/agents-providers.png`、`docs/agents-teams.png`、`docs/agents-routing.png`、`docs/agents-team-popover.png`、`docs/agents-architect-picker.png`、`docs/agents-board.png`、`docs/agents-add-task.png`、`docs/agents-board-detail.png`、`docs/agents-approvals.png`、`docs/agents-worktrees.png`、`docs/agents-status.png`。

---

## 参考

- PandaCode 源码：`../pandacode-src/pandacode-0.3.100`（tag `v0.3.100`，来自 <https://github.com/aicodeking/pandacode>）。
  - `src-tauri/src/providers.rs`：19 个 harness 与可执行文件映射。
  - `src-tauri/src/agent_updates.rs`：版本/更新源/缓存。
  - `src-tauri/src/architect.rs`、`src-tauri/src/architect/coordination.rs`：TeamConfig、dispatch、mailbox、watchdog。
- 本插件的编排契约：[`docs/architect-workers.md`](docs/architect-workers.md)（Architect & workers，按当前实现）。
- UI 视觉基准来自 PandaCode 0.3.100 的 design-system 令牌层；规格与逐项映射见 [`docs/pandacode-ui-map.md`](docs/pandacode-ui-map.md)。
- 本插件是独立实现，只借鉴架构与交互；代码为 MIT。

---

## 故障排查

| 现象 | 处理 |
|---|---|
| 设置页没有「智能体」 | 确认插件已启用并重启；确认组合里有 `settings.section` |
| 状态卡一直「就绪 0」 | 打开 `/plugin/dsh-agent-deck/health`；确认 `webServer` 与同源 fetch 可用 |
| CLI 显示未安装但终端能用 | PATH 不一致；在终端 `where claude`，把绝对路径加入 PATH 或重开 DSH |
| 已安装但版本未知 | `--version` 输出不是 semver；不影响派发，仍会显示已安装 |
| 派发报 `no verified headless adapter` | 该 CLI 目前只做检测；换 Claude/Codex/OpenCode/Pi/ZCode/Grok/DeepSeek |
| 派发报退出码/登录错误 | 先在终端手动跑同样的 headless 命令，完成登录/配置 |
| Windows 下 `spawn` 失败 | 安装原生 `.exe` 或确认 `cmd.exe`/`powershell.exe` 可用；插件会处理 `.cmd/.ps1` |
| composer 里同时有原生和插件两个模型选择器 | 插件只在宿主提供 `modelDirectories` 服务时接管模型位。更新插件后要**重启 `link:` 的 profile** 才会加载新的客户端代码；重启后仍有两个，说明宿主版本没有这个服务（此时是预期的回退） |
| 模型位点了没变化 | 选择从**下一条消息**起生效，正在运行的一步保留它启动时的模型；面板里显示宿主的拒绝原因（如会话被另一个 DSH 实例占用） |
| 某个 CLI 的模型行全灰、写着“读取失败” | 最近一次探测失败（常见是超时：`codex app-server` 冷启动要 6–9 秒）。行是上一次成功读到的列表，点「重试」 |
| 与原生团队抢文件 | 原生队友与 CLI worker 分开文件；写作用域重叠时串行 |

### Worker 自带的派发工具（host 侧 scope）

支持宿主工具的内置 CLI worker 每次运行使用独立端点或动态工具连接。直接 worker 可用 `agent_hub_subagents` 批量派出自己的子任务，也可用 `agent_hub_team_directory` 读自己团队/lead 范围内的队友目录（子 worker 不继承目录工具）。符合依赖和文件预留的任务自动运行，同批结算后续接父 worker 的原生会话。任务键可以安全重试，依赖只能引用同级任务。替代派单保留旧结果和替换原因，同一条链可以重派两次。子 worker 可使用团队邮件、便笺和自己的检查点。`agent_hub_worker_dispatch` 是 lead/架构师专属：worker 桥不列它，直接调也会被拒绝。Claude 的临时 MCP 配置会在回合结束后清理。

### 测试与产物

- `node scripts/build-provider-logos.mjs`：从上游 `src/assets/providers` 重新生成品牌标记（幂等，19/19，254,848 字节）
- 2026-11-28 Windows 规则部署快照的 `npm test` 共 **2,032 项，2,029 通过、0 失败、3 项 ONNX 跳过**。`npm run check` 的 242 个文件语法检查与客户端 Hook 检查均通过，`git diff --check` 退出码为 0。
- 2026-11-28 Windows 项目内搜索最终集成的 `npm test` 共 **2,048 项，2,045 通过、0 失败、3 项 ONNX 跳过**。`npm run check` 的 242 个文件语法检查及客户端 Hook 检查均通过，`git diff --check` 日志为空。日志位于 `%TEMP%/dsh-search-final-PI273l/`。
- 原生终端斜杠入口集成的 `npm test` 共 **2,140 项，2,137 通过、0 失败、3 项 ONNX 跳过**。`npm run check` 的 245 个文件语法检查及客户端 Hook 检查均通过。
- 0.2.0 发布前的全量 `npm test` 共 **2,381 项，2,378 通过、0 失败、3 项 ONNX 跳过**。`npm run check` 的 255 个文件语法检查、客户端 Hook 检查与 `git diff --check` 均通过。
- 0.3.0 改名为 `dsh-agent-deck` 后重跑全量 `npm test`，同样 **2,381 项，2,378 通过、0 失败、3 项 ONNX 跳过**；`npm run check` 与 `git diff --check` 通过。
- 在 `0.4.0` 的源码上执行 `npm pack` 会生成 `dsh-command-deck-0.4.0.tgz`。`package.json` 的 `files` 是白名单：`tools/`、`test/`、`docs/`、`tools/preview/vendor-deps/` 都不进包。
- 界面颜色全部走 token：浅色是默认规则，深色在 `body[data-ds-dark-theme]`（宿主自己的调色板开关）之下覆盖。文字对比度按用途分两层，不再承诺全局最小值：只读 WCAG 审计测得 muted/faint 家族最低 4.77:1；状态色文字/状态点的前景色改用独立的 `--ah-*-ink` 令牌，取值见 `client/client.js`，映射见 [`docs/pandacode-ui-map.md`](docs/pandacode-ui-map.md)。

