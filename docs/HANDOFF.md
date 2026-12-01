# 交接文档（HANDOFF）

写给接手这个仓库的下一位 agent / 工程师。读完 §0 和 [`ENGINE.md`](ENGINE.md) 就能继续，不需要翻聊天记录。

> **2026-11-26 凌晨换 agent 的交接在 §0。** 这一轮做完了：对话中途插话（所有驱动 + 引擎半边）、Claude Code 的流式输入驱动、npm shim 的直接启动与程序查找（`launch.js`）、Devin 的模型发现、Claude 的逐工具审批与计划模式放行、每家 CLI 的程序/环境变量设置（后端 + 设置页）。**`ENGINE.md` 是这一块的权威文档**：宿主接口核实过的事实（§2）、模块（§3）、驱动接口与插话做法（§3.2）、权限映射（§3.3）、协议归属与程序启动（§4）、没做的（§7）、真实桌面端要看的清单（§8）、验证状态（§8.1）、当前状态（§9）。

## 0. 换 agent 交接

### 当前反馈与待查（2026-11-30）

- **模型选择器。** 隔离预览在 Edge 的 1280×820 和 1024×768 均通过。Codex「会话设置」展开后留在选择器内，模型列表尺寸保持不变，Pi 模型可见。架构师入口按来源折叠，默认展开当前来源，会话模式隐藏框架侧栏。预览由仓库的 `pandacode-run.sh` 启动，选择器场景使用合成数据。
- **工作智能体回传。** 参照 PandaCode 的父会话和结算归属，`/overview?teamSessionId=` 现在提供当前会话的工作智能体状态和回传。团队面板以稳定 ID 去重，未选团队时也可显示已确认归属的结果。宿主原生子会话卸载后，仍可用带发送会话 ID 的结算通知或公开只读历史恢复摘要。看板任务和团队消息沿用各自的归属。历史截图中的 `bg_…` ID 部分被遮盖，且缺少原始工具调用和父会话记录，其来源仍无法确认。截图位于 `%TEMP%/codex-clipboard-6ad4d2a0-8590-433e-8492-a6521ab10b67.png`。
- **Codex 空闲目标。** 创建和恢复通过宿主常规入口续跑同一个原生线程，收到该线程的 `turn/started` 后才确认成功或写入迁移记录。替身测试覆盖暂停收尾、绑定、工作目录、沙箱与会话变化、RPC 失败和重复请求。正式安装版仍待验证此新增路径。
- **Windows 桌面。** 安装版 0.2.1-rc.5 的历史隔离 trace 停留在 “HARNESS / Loading plugins…”。静态代码显示进模块加载前需等待 `dshDesktopBoot.ready`。历史 CDP 未观测到首个 loopback workspace 请求，截断的 NetLog 无法证明代理错误的因果关系。再次启动可能经单实例锁聚焦现用 DSH，本机缺少可访问的独立 Windows 环境，因此未复跑。待捕获 `ready` 调用及结算、模块加载起点和首个工作区请求。
- **逐 CLI 验收。** 247 项替身测试通过。MiniMax 本机 npm 包与 ACP 握手均报告 0.8.0，隔离 `session/new` 要求登录。线上实际加载版本和 Plan 广告仍未知，各 CLI 的实机权限覆盖与待验组合见 [CLI-COVERAGE.md](CLI-COVERAGE.md) 和 [ENGINE.md](ENGINE.md)。

### 0.0 规则部署验收与接手顺序（2026-11-28）

在 `<仓库路径>` 接手当前长期目标。先读本节、§0.5 和 [ENGINE.md](ENGINE.md)，用 `git status --short` 和 `git log -1` 核对工作区。本轮接手时在 `main`，`HEAD` 为 `ec3b814`，前几轮的未提交改动和未跟踪源文件都在工作区。以 `<PandaCode 源码>` 的 Rust 和 TypeScript 源码核对功能与交互。

**「CLI 技能总览 → 规则」已完成本地验收。** 规则存储在 [`src/skill-rules.js`](../src/skill-rules.js)，目标解析在 [`src/skill-inventory.js`](../src/skill-inventory.js)，`POST /skills/rules` 经 [`src/routes.js`](../src/routes.js) 调用 [`src/index.js`](../src/index.js) 的会话范围校验和写入流程。Git 本地排除由 [`src/skill-git-exclude.js`](../src/skill-git-exclude.js) 处理，界面在 [`client/client.js`](../client/client.js) 的 `SkillRulesPanel`。

**接手前四项定向验证**

- 客户端使用当前 Markdown 草稿做预览，写入及停用都需要单独确认。
- HTTP 入口允许本机 JSON 预览，写入要求有效的目标 ID 和确认令牌，并拦截不符合要求的请求。
- 目标解析覆盖 Codex 的 `AGENTS.md`、Claude Code 的 `CLAUDE.md`，以及项目、用户和当前命名连接的路径映射。
- Git 排除测试验证新建项目规则文件使用本地排除，文件仍存在时保留条目，文件移除后清理自有条目并保留手工规则。

**本轮最终验收**

- 规则存储 26/26、HTTP 53/53 通过。回归覆盖预览零写入、草稿／目标／动作／文件版本绑定、CRLF 与 BOM 字节保留、手改／重复标记／未托管区块保护、并发确认、写入中断与启动恢复。项目规则文件的 Git 本地排除也覆盖启动重试和手工条目保留。
- Windows 的 `npm test` 共 **2,032 项，2,029 通过、0 失败、3 项 ONNX 跳过**。`npm run check` 的 242 个文件语法检查和客户端 Hook 检查均通过，`git diff --check` 退出码为 0。日志位于 `%TEMP%/dsh-agent-hub-integration-fd3929d7aac545098b845220003d855e/`。
- 隔离安装版 DSH Desktop 0.2.1-rc.5（Electron 44.7.0）实测了 Codex 项目规则的界面预览、取消和确认。两家 CLI 各自的项目和用户目标、重启持久化、写入保护与 Git 排除由同一桌面渲染进程调用真实插件路由验证。隔离报告 `%TEMP%/dsh-skill-rule-desktop-811y8X/report.json` 的阶段为 `verified`，记录了 0 个本地模型请求和 0 次原生回合启动。分项和边界见 [ENGINE.md](ENGINE.md#11-规则部署验收2026-11-28)。
- Copilot 桌面验收轮的历史基线为 191 个归档文件、1,998 项测试（1,995 通过、3 跳过、0 失败）和 240 个检查文件。本轮桌面运行快照归档含 192 个文件，报告记录 133 个运行文件逐字节匹配及 13 个关键文件的 SHA-256。固定发行件路径为仓库根目录 `dsh-agent-hub-0.1.0.tgz`。

从仓库根目录用 `npm pack --ignore-scripts --json --pack-destination <临时目录>` 生成归档，可用 `tar -tzf <归档路径>` 核对清单。将实际归档路径赋给 PowerShell 变量 `$archive` 后，以下命令把归档中每个文件与同路径的工作区文件逐字节比较。

```powershell
python -c "import sys, tarfile; from pathlib import Path; t = tarfile.open(sys.argv[1], 'r:gz'); members = [m for m in t.getmembers() if m.isfile()]; diffs = [m.name for m in members if not m.name.startswith('package/') or not Path(m.name[8:]).is_file() or t.extractfile(m).read() != Path(m.name[8:]).read_bytes()]; print(f'{len(members)} files, {len(diffs)} mismatches'); print(*diffs, sep=chr(10)); sys.exit(not members or bool(diffs))" $archive
```

按 §0.5 继续实际缺项，再根据 [ENGINE.md §10](ENGINE.md#10-后续功能候选) 和 PandaCode 源码评估可补齐的功能。真实上游登录、推理及商业额度触发仍以各自的实际证据验收。

可并行分派互不冲突的任务，新开的子智能体继承当前模型。用中文在主对话同步阶段结果和卡点。界面沿用独立的 SVG 和磨砂玻璃风格，保留键盘操作与减少透明度回退。文件预览、浏览器和终端直接复用宿主已有能力。用户点名时才使用 Superpowers。提交、推送、删除或外发前先确认。

### 0.1 目标与验收标准

- 以 `<PandaCode 源码>` 的 Rust 和 TypeScript 源码核对功能。交互复用 DSH 已有入口，插件界面采用独立的 SVG 和磨砂玻璃设计。功能对齐后继续评估源码中的增量能力。
- 这个 goal **还没有完成**。剩下的工作见 §0.5，按那里的顺序做；每做完一项：读两边源码 → 改 → 补测试 → 更新 `ENGINE.md` → 跑全量。
- 用户会说中文，回复也用中文；提交/删除/外发这类动作先确认。

### 0.2 凌晨交接基线（最新验证见 §0.5）

- `npm test`：**1358 项，1355 通过，0 失败，3 跳过**（57 个 `test/*.test.mjs`，自动发现；2026-11-26 凌晨实测）。
- `npm run check`：**116 个 JS 文件通过**（逐个 `node --check` + 客户端“提前 return 之后不得调用 Hook”）。
- 安装包 `dsh-agent-hub-0.1.0.tgz`：**本轮已重打**（2026-11-26，89 个文件，4.6 MB）。以后改了 `src/`、`client/`、`docs/` 或 `README.md` 记得再 `npm pack`。
- 项目已建立本地 Git 仓库。接手时用 `git status` 核对未提交改动，用 `git log -1` 查看当前版本。
- 预览（真 React + 宿主主题 + 插件自己的后端，跑在状态的脱敏副本上）：`node tools/preview/serve.mjs [端口]`，默认 4173，只监听 127.0.0.1。本轮在 4191 端口起过一个预览做设置页的实看；会话结束后它可能已经不在，重开即可。

### 0.3 这一轮做完的（2026-11-25 晚 → 11-26 凌晨）

按主题列，文件都在 `src/`，测试在 `test/`：

1. **对话中途插话（steer）**——原版每种协议都有的那一半，现在都有了：
   - 引擎（`engine.js`）：`STEER_POLL_MS = 200`、`MAX_STEERED = 32`；`startSteerWatch(driver, sessionId, signal, known)` 盯 `scope.get('agents').get(sessionId).inbox.nextStep`，只把新出现的、人写的消息（`role === 'user'` 且 `source.kind === 'user'`）交给 `driver.steer({ id, text })`；`delivered` 的 id 记进会话绑定的 `steered`。DSH 在这一轮结束后为这条消息开 step 时，`converse()` 发现请求里只有这些消息，**不再启动 CLI**，立即 `yield* turn.finish({ kind: 'stop' })`（DSH 把没有可见内容的 step 标成 hidden）。失败的/被取消的回合什么都不算送达；`nextTurn` 里的追问永远不插话。
   - 驱动：ACP（`acp-driver.js`，照 `acp.rs:1211-1327`，OpenCode/Devin 是实时、其余先存着；最多 16 条 × 16 MiB）、Codex（`codex-appserver-driver.js` 的 `turn/steer`，id 从 `2**40` 起，带 `expectedTurnId`；被拒绝或没有回合时存着，作为同一线程的下一次 `turn/start`）、Pi/omp（`pi-rpc-driver.js` 的 `steer` 命令）、Muse（`muse-driver.js` 的 `turn/steer`，带自己的 `commandId`；晚到的插话作为独立一轮）、ZCode（`zcode-driver.js` 一律先存着，本轮之后作为同一会话的下一轮）、Claude 这一支（`claude-driver.js`，流式输入，原版 `steering.rs` 的 Claude 状态机）。
   - 事件：驱动额外产出 `{ type: 'steer', id, status: pending|delivered|failed, mode: live|next-turn }`（`ENGINE.md` §3.1）。
   - 真实验证：OpenCode（含“工具运行中插话”）、Pi、Claude Code 都真实跑过 `--steer`，回复里两句话都在同一轮里，DSH 随后为插话开的 step 只花 1–2 毫秒。Muse / ZCode / Codex 只有假进程测试（Codex 要 VPN，Muse/Devin 没装）。
2. **Claude Code 的流式输入**（新文件 `src/claude-driver.js`，935 行）：原版 `providers.rs` 的 Claude 运行循环 + `providers/steering.rs` 的 Claude 状态机逐个函数移植。`-p --input-format stream-json --permission-prompt-tool stdio --replay-user-messages [--include-hook-events]`；先握手（`initialize` 控制请求），开场提示词作为一条 user 消息（带图时图片块在文字前），回声表示插话被收下；一轮在 `result` 结束，除非还欠着（没回声的实时插话、settled 的后台 agent、子 agent 的后台命令），每种等待都有上限（`CLAUDE_TURN_GRACE_MS` 10 秒、`CLAUDE_INPUT_GRACE_MS` 15 分钟、`CHILD_SHELL_HOLD_MS` 5 分钟、`SHELL_NOTICE_GRACE_MS` 120 秒）；子 agent 的转录（`parent_tool_use_id`）不是主回复；进程一轮后退出是干净结束，中途退出算失败。
   - 引擎怎么用它：`engine.js` 的 `startTurn` 在 `liveInput === true` 且 `baseOf(harness) === 'claude'` 时直接调 `startClaudeTurn`；**驱动表里没有 `claude`**（worker 的一次性 argv 要保留 `extraArgs`：权限参数、主导简报、hub 的 MCP）。GLM/MiMo 仍在表里，走 `claudeFamilyDriver` → `startClaudeTurn`（`liveInput`）。
   - `--include-hook-events` 由检测器决定：`detect.js` 的 `claudeListsHookEvents(executable, …)` 问一次 `--help`（缓存每个程序，失败不缓存），答案挂在检测结果的 `hookEvents` 上；驱动只读 `options.hookEvents`，所以没有测试会因此启动真实 CLI。
   - 真实验证（Claude Code 2.1.325，本机）：纯文本回 OK；写文件（工具卡片 + 文件真的写出来了）；同一会话第二轮答出只在第一轮出现的数字（续接）；纯红 PNG → `Red`；`--steer` → `ONETWO`；`--approve` 下 `node -e "…"` 被批准并答出输出，拒绝时它答“命令被拒绝了”。
3. **插件自身接线里的一个真 bug（本轮抓到并修掉）**：`src/index.js` 给引擎的是**包过驱动的 runner**（`withDrivers`），而 GLM/MiMo 的驱动经这个 runner 再启动进程时，`runner-drivers.js` 会把这次运行又改派回驱动自己——一轮在自己里面又起了一轮（内层是丢掉 `extraArgs` 的一次性形式，外层读到的却是纯文字）。以前靠“最终文本回退”碰巧还能显示回复，但没有流式、工具卡片、用量、权限参数和主导简报；换成流式输入后直接失败。修法：驱动自己启动进程时带 `fromDriver: true`（`engine-driver.js` 与 `claude-driver.js`），`runner-drivers.js` 见到它就直通被包住的 runner。`test/harness-drivers.test.mjs` 有一条按插件自己的接线写的测试；`tools/e2e/engine-turn.mjs` 也改成了这个接法。
4. **程序的查找与启动**（新文件 `src/launch.js`，624 行）：原版 `providers/launch.rs` 和 `providers.rs` `executable` 的移植。
   - 查找目录：PATH 之后依次是用户目录下的 `.local/bin`、`.kimi-code/bin`、`.kimi-code/Scripts`、`.opencode/bin`、`.kilo/bin`、`.cargo/bin`、`.bun/bin`、`.grok/bin`、`.volta/bin`、`.npm-global/bin`；版本管理器装的 Node（fnm/nvm/mise/asdf/nvm-windows，默认版本优先否则最新）；Windows 的 `%APPDATA%\npm`、`LOCALAPPDATA%\Microsoft\WinGet\Links`、`LOCALAPPDATA%\pi-node\current`、`%ProgramFiles%\nodejs`、PowerShell 目录（别的平台是 `/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin`、`/bin`）；npm 全局目录（`NPM_CONFIG_PREFIX`、`~/.npmrc` 的 `prefix`，否则真实 `node` 的前缀）和 pnpm 全局目录。扩展名顺序照 cmd.exe：`.exe`、`.com`、`.cmd`、`.bat`；Unix 要有可执行位。
   - 桌面应用自带的 CLI：ZCode（Windows `%LOCALAPPDATA%\Programs\{ZCode,zcode}`、`%ProgramFiles%\{ZCode,zcode}`；Linux `/opt/{ZCode,zcode}`；macOS `/Applications` 和 `~/Applications` 下的 `ZCode.app/Contents/Resources/glm/zcode.cjs`），ZCode 那份跑在应用自己的 Electron 上（`ELECTRON_RUN_AS_NODE=1`）；Devin 只有 macOS 的 app bundle。本机 ZCode 在 `D:\Program Files\Zcode`，**不在**这些默认位置，所以自动找不到（原版同样找不到）——用新的“可执行文件覆盖”可以指定。
   - npm 的 `.cmd`/`.bat` shim **不再经 cmd.exe**：读包里的 `package.json` `bin`，直接启动声明的入口（原生 exe 直启，脚本用 `node.exe`）；pnpm 的 shim 只在 `%~dp0` 指向的正是声明入口时才算；pi.dev 的 `node … pi-launcher.js` 只认 shim 旁边那个脚本。入口是 shell 或会跑出包 → 拒绝（原版的话）。
   - 读不出启动方式的 shim（名字不在 npm 表里、包里没声明、没有 node）**仍然经 `cmd.exe /d /s /c` 兜底**，参数逐个加引号；参数里带换行时拒绝（cmd.exe 会在换行处截断），回原版那句 `This batch launcher is unsupported. Select the native harness executable instead.`。经 cmd.exe 时 `%名字%` 仍会被展开——这是保留的已知界限。本机只有 `~/.local/bin/zcode.cmd` 属于这一类。
   - 所有进程启动点都改走它：`runner.js`（+ 启动被拒绝即失败、启动自带的 env、`widenPath` 补 PATH）、`jsonrpc-stdio.js`、`line-process.js`（被拒绝时用 `refusedStart` 模拟“启动失败”）、`model-discovery.js`、`accounts.js`（登录）。`detect.js` 的 `resolveCommandPath` 用它查，`toSpawnTarget` 用它启动，并加了 `launchEnv` / `launchFailure` 两个读法。
   - 真实机器上验证：检测器经声明入口启动本机 claude / codex / opencode / pi / dsh / zcode，六家 `--version` 都答了（5.4 秒）；经 `dsh` 的声明入口（`node.exe … bin/lib/bin.js`）发一个**带换行**的提示词，答出只在第二行出现的两个词。
5. **Devin 的模型发现**（`model-discovery.js` 的 `devinModels` / `devinProbe` / `devinCatalog`）：照 `devin.rs` `models`，两个进程各开四个空会话（临时目录 `agent-hub-devin-discovery`，空目录避免它扫描系统临时目录）、逐个 `session/set_config_option` 切换模型并读每个模型自己的 `thought_level`、`fusion-*` 不切（列出来但没有档位）、用完 `session/delete`（给 2 秒收尾）。只有对着假 ACP 服务器的测试；本机没有 Devin。
6. **Claude 这一支的权限**：对话回合带 `--permission-prompt-tool stdio`，Claude 在流上发 `can_use_tool`：
   - `AskUserQuestion` 一律谢绝（`behavior: deny` + “Ask the user in your response…”），不把布尔值当结构化回答；
   - 计划模式（`approval: 'plan'`）下，只读工具在安全路径上直接放行——新文件 `src/plan-reads.js`（148 行，原版 `providers/plan_reads.rs` 的移植，原版四组测试逐条改写，`test/plan-reads.test.mjs`）：解析 `~`、相对路径、`..`、符号链接，按组件不分大小写比较；凭据/密钥/浏览器配置/应用数据、从家目录或更上层开始的搜索，交给用户；
   - 其余交给 DSH 的审批卡片（`options.approve` → `hostApproval`，卡片上是命令本身，没有命令时是工具名）；同意 → `behavior: allow` + 原输入，拒绝 → `deny` + `Declined by the user`；没有宿主服务时一律拒绝。
   - Claude 收回问题（`control_cancel_request`）或回合已结束时，迟到的回答不再写回；其他 `control_request` 回 `Control request unsupported`，不让它干等。
   - 真实 Claude 上验证了批准/拒绝。
7. **每家 CLI 的设置**（新文件 `src/harness-settings.js`，270 行；原版 `provider_settings.rs` 的移植）：
   - 每家可执行文件路径的覆盖（绝对路径、文件存在、Unix 要有可执行位；空 = 自动查找；Claude 的位置也是 GLM/MiMo 的）；全局环境变量 + 每家自己的环境变量（名字/值校验，每家最多 64 条、值 4096 字符；读的时候也校验，手改过的 state 里的垃圾进不了启动）。
   - 落在哪：`detector` 的 `executableOverride` / `environmentFor`（还有个 `invalidate(ids)`，程序变了就重新探测）、`runner` 的 `environmentFor`（运行、worker、架构师）、`engine` 的 `environmentFor`（对话回合）、`model-discovery` 的 `environmentFor`（用 `AsyncLocalStorage` 标记当前探测的 harness，因为探测是并行的）。顺序：保存的变量在前，启动自己加的（登录、端点、Pi 的 bridge、`ELECTRON_RUN_AS_NODE`）在后并盖过它；`envRemove` 最后删。
   - 路由（`routes.js`）：`GET /harness-settings`，`PUT /harness-settings/executable`，`PUT|DELETE /harness-settings/environment`，`PUT|DELETE /harness-settings/global-environment`，`PUT /harness-settings/use-global`。拒绝的话原样回 400（原版的话）。
   - 设置页（`client/client.js` 的 `HarnessSettingsPanel` / `EnvVars`）：「提供方」页最下面，「CLI 程序与环境变量」；每家一行（已安装的排前面；GLM/MiMo 写“Claude Code 的程序”），展开后是可执行文件路径 + “使用全局环境变量” + 这一家自己的变量。预览里点过、存过、清过、非法名字拒过。
   - 真实验证：在私有 state 副本上把 ZCode 指定为本机的 `D:\Program Files\Zcode\resources\glm\zcode.cjs`，检测器探到 v0.18.0，错误路径（相对路径 / 目录 / 不存在）都回原版的话。
8. **Codex worker 的 `extraArgs` 不再丢**：`runner-drivers.js` 把 `extraArgs` 交给驱动，`harness-drivers.js` 的 Codex 驱动把它放在 `app-server` 之前（`launch.args = extraArgs`）。真机 Codex 0.169.1 上试过 `codex -c … app-server --enable goals` 能完成 `initialize`（没有模型调用）。
9. **文档**：`ENGINE.md` 的 §2–§9 全部按这一轮更新（宿主 inbox 事实、模块、驱动接口、权限、程序启动、§7 没做的、§8 清单、§8.1 验证、§9 状态）；`README.md` 的功能列表、Claude 的形式/图片/插话/设置与测试数也照这一轮改了。

### 0.4 新增 / 改动的文件（按用途）

| 文件 | 是什么 |
|---|---|
| `src/claude-driver.js`（新，935 行） | Claude Code 流式输入：握手、提示词、插话、后台 agent 等待、`can_use_tool` 权限、`--include-hook-events` |
| `src/launch.js`（新，624 行） | 原版 `launch.rs`：查找目录、bundled CLI、Electron 运行时、npm shim 直接启动、PATH 拓宽 |
| `src/plan-reads.js`（新，148 行） | 计划模式下哪些只读路径不用问（原版 `plan_reads.rs`） |
| `src/harness-settings.js`（新，270 行） | 每家程序路径与环境变量（原版 `provider_settings.rs`） |
| `src/runner-drivers.js` | 新增 `fromDriver` 直通与 `extraArgs` 透传 |
| `src/engine.js` | `startSteerWatch`、`liveInput` → `startClaudeTurn`、`hookEvents`、`environmentFor` |
| `src/detect.js` | 接 `launch.js`；`claudeListsHookEvents` / `hookEvents`；`executableOverride` / `environmentFor` / `invalidate`；`launchEnv` / `launchFailure` |
| `src/runner.js` | 启动被拒绝即失败、启动自带 env、`widenPath`、`environmentFor` |
| `src/jsonrpc-stdio.js`、`src/line-process.js` | 同样走 `toSpawnTarget` / `launchEnv` / `widenPath` / `refusedStart` |
| `src/model-discovery.js` | Devin 发现；`runCliExchange` 支持“结束后给进程 linger”；per-harness 环境；launch 层 |
| `src/accounts.js` | 登录也走 launch 层，被拒绝时说清 |
| `src/store.js` | `SECTION_NAMES` 加 `harnessSettings`（浅归一，模块自己校验） |
| `src/routes.js` | `/harness-settings*` 五条 |
| `src/index.js` | 组合根：settings → detector / runner / models / engine，路由带上 |
| `src/harness-drivers.js` | Codex 的 `extraArgs` 放 `app-server` 之前 |
| `src/catalog.js` | Hermes 的别名加 `hermes-acp` |
| `client/client.js` | 设置页 `HarnessSettingsPanel` / `EnvVars`；行文案（“已指定程序 / 自动查找 / 未找到”、GLM/MiMo 显示“Claude Code 的程序”） |
| `test/claude-driver.test.mjs`（新，748 行） | 原版 `steering.rs` / `claude_stream_tests.rs` 的帧与行为 + 权限应答 |
| `test/launch.test.mjs`（新，485 行） | 原版 `launch.rs` / `zcode.rs` / `devin.rs` 的测试在一张文件表上逐条改写 + 真实磁盘一项 |
| `test/plan-reads.test.mjs`（新，121 行） | 原版 `plan_reads.rs` 的四组测试 |
| `test/harness-settings.test.mjs`（新，329 行） | 设置的值校验、作用范围（detector / runner / driver / 发现 / 路由） |
| `tools/e2e/engine-turn.mjs` | `--steer [<text>]`、`--steer-after`、`--approve`、`--image`、`--resume`、`--tools`；用 `withDrivers` 按插件自己的接法串 |
| `docs/ENGINE.md` | 本块的权威文档，已更新到本轮 |
| `docs/HANDOFF.md` | 本页 |

### 0.5 剩下的工作（按优先级）

开工前先核对已安装的 DSH 和本插件的现有入口。宿主已提供的功能直接使用，独立文件预览属于这一范围。源码对齐只补实际缺口。

规则部署的本地验收已通过，见 §0.0 和 [ENGINE.md](ENGINE.md#11-规则部署验收2026-11-28)。命名连接由自动化测试覆盖，桌面端对其逐项操作以及 CLI 在模型回合中读取已部署规则均未在本轮实测。外部账号和真实商业额度触发仍按本节各项记录为待验。

团队改动已接入宿主与 worker。正式桌面已验证文件切换、作者和补丁显示。Windows 安装版用真实 Codex 0.169.1 和隔离的非提权沙箱复验「工作区内修改」，成功写入工作区并显示补丁。「允许一次」「拒绝」和「仅可查看」也已分别验收。配置前提及未配置时的对照见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证) 和[桌面截图](codex-workspace-write.png)。

本轮已在正式桌面核对 Pi 侧栏所列的两项本机模型。Codex 项目技能已走通流程预检及实际执行，原生输入包含技能文件和调用参数。详见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证) 和 [Pi 桌面截图](picker-pi-dark.png)。

命名连接可直接通过模型名称或 ID 搜索。同一模型 ID 在不同连接分别显示，只有选中结果才应用连接与模型。隔离安装版已用真实 Codex 和 Pi 核对两次命名搜索切换、上下文续接与重开后的勾选。见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

切换到另一家 CLI 并成功收到回复后，回合末尾可展开「续聊」查看前后使用的模型。Windows 安装版搭配真实 Codex、Pi 和本地模型端点验证了仅选模、成功跨 CLI 续聊、同 CLI 换模型与连接、Enter 展开和减少透明度。[桌面截图](cli-handoff.png)

`/btw` 已支持把完成的旁路回复追加到主草稿。Windows 安装版验证了短回复、长回复全文、保留原草稿，以及主动发送后回到同一 Codex 主线程。旁路面板按消息来源隐藏宿主注入的技能清单和时间信息。[桌面截图](btw-insert-main-draft.png)

Codex 的 `/jobs` 或模型选择器内「后台任务」可以刷新、停止当前回合的后台命令。Windows 安装版用真实 Codex 和两个隔离线程验证任务隔离、只停止所选命令、结束清空和零额外模型请求。[桌面截图](codex-jobs.png)

「任务看板 → 工作智能体」展开父级即可读取子任务的排队原因。Windows 安装版验证了等待依赖、等待并发名额、等待释放共享文件，以及开始运行后清除原因。[桌面截图](worker-queue-reasons.png)

同团队、同工作树的父级停驻时保留写入范围。同一工作树里新派的直属工作智能体也会等待其他团队释放重叠范围。Windows 安装版验证了持有者名称、等待中取消和释放后自动启动。[桌面截图](direct-worker-queued.png)

Windows 安装版另验证运行中的工作智能体被取消后，文件和并发名额仍保留到执行器结束。写入、派发和审查分别使用大小写不同、带 `\.` 和经过目录联接的路径指向同一工作目录。两项排队任务在收尾期间没有发送请求，释放后各启动一次。[ENGINE.md §10](ENGINE.md#10-后续功能候选)

旁路面板在首次发送前可选择模型、命名连接、推理强度和权限。Windows 安装版验证了关闭再打开面板后仍显示所选设置，经面板或主输入框的 `/btw 问题` 都能使用该配置。旁路追问沿用自己的原生线程，主会话以自己的配置续接。[桌面截图](btw-first-send-settings.png)

从宿主菜单归档旁路会隐藏关联，恢复后 `/btw` 继续同一 Codex 原生线程。Windows 安装版核对归档、恢复和续接协议记录，归档与恢复期间没有新增模型请求。[ENGINE.md §10](ENGINE.md#10-后续功能候选)

Windows 安装版复验 `/btw` 的实时打开。首个状态请求延迟时，当前会话仍从宿主的命令事件打开旁路面板。关闭面板或重新进入会话后，原命令保持已处理。[ENGINE.md §10](ENGINE.md#10-后续功能候选)

Codex 当前会话可通过宿主 `/` 菜单补全项目及连接的技能。安装版已验收宿主技能去重、两个隔离项目及 `CODEX_HOME` 私有技能。Tab 补全只编辑草稿，发送时使用原生技能文件。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

Pi 和 Oh My Pi 已接入同一斜杠菜单。Windows 安装版验证真实 CLI 展开项目和连接中的提示模板，Tab 补全不调用模型。有前文的 Pi 命名连接切换按原版先用普通消息恢复，随后可执行模板。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

Claude Code、GLM 和 MiMo 的可流式执行命令已接入斜杠菜单。安装版 Claude Code 验证私有技能、原生参数、原始 PNG 与团队指引同时送达。Claude Code 命名连接显式配置的 MCP 提示也已通过异步目录发现及普通、团队两组桌面派发。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

OpenCode、Kilo 和 Kimi 已接入同一斜杠菜单。Windows 安装版分别验证真实项目模板、项目技能和 Kimi `/status`。Tab 补全只填草稿，命令携带附件时提示移除。详见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

DeepSeek 已接入 `/` 技能补全。安装版普通、团队、只读会话均验证了独立配置中的私有技能和原生参数展开。恢复上下文和标题请求中引用的旧技能标记按原生规则转义。见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

DeepSeek 命名连接以桌面权限选择为准。旧命名绑定在首次收到新消息时重建原生会话并交接前文；之后保持同权限的原生续接。Windows 安装版已核对原生环境、协议及持久日志。见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

Muse Code 已接入 `/` 技能补全。安装版普通及团队带图场景验证原生技能块的选择器与参数、同请求的原始 PNG，以及 Tab 零模型请求。见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

GitHub Copilot CLI 与 Antigravity 已接入同一斜杠菜单。Windows 安装版核对 Copilot 的项目技能、`/usage` 和桌面权限拦截，以及 Antigravity 的项目技能与原始 PNG 同行。见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

Grok Build 和 Hermes Agent 已接入斜杠菜单。Grok 的私有技能和只读 `/session-info` 通过 Windows 安装版验收。Hermes 真 CLI 的 `/context`、`/usage` 与 `/status` 均返回本地诊断且不调用模型。见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

Command Code 项目命令已通过 Windows 安装版斜杠补全及真实 ACP 派发，原生展开命令模板和单行参数。Cline 3.0.75 的真实 ACP 实测未公布目录，收到的斜杠文本进入普通推理。见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

Windows 的命名连接已回归混合大小写的环境覆盖。隔离桌面用真实 Pi 跑通两套命名配置及切回默认，也验证了从 Codex 直接选入 Pi 命名连接。保存失败会保留前一连接和原生上下文。普通对话跨 CLI 切换会立即使旧原生续接、Codex 目标和任务设置失效。桌面验收覆盖同 CLI 换模型、未发送就跨 CLI 切回、首轮交接和后续续接。Codex「默认」已通过目录冷启动选中和真实首轮验收，切换时清除原 Pi 推理档位。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

普通 CLI 选模已通过同一后端事务解除旧命名连接，晚到的列表响应不会覆盖新选择。Windows 安装版已验收连接清单延迟、普通和「最近使用」选模、同连接仅调推理等级，以及随后使用正确的 Pi 默认配置。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

选模失败回滚保留原限额、重置时间和自动继续。同模型从选择器换到新连接后，预约使用新连接。真实 Codex 和本机 429 的安装版验收覆盖命名与默认连接两次写入失败，回滚后只提交一次继续消息由测试时钟验证。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

标题栏支持导入当前默认 CLI 配置下的 Codex 和 Claude Code 会话。两者均在隔离安装版验证了按原工作目录归入 DSH 工作区、导入和重复导入期间零模型请求，以及重启后仍以原生会话 ID 续接。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

Codex 控件支持派生原生会话，复用宿主的项目归属和会话分支。隔离安装版验证了零模型请求、暂停目标及预算的继承、父会话和子会话的独立续接，以及重启后仍以派生线程 ID 继续。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

Codex 会话的输入框 `/compact` 和模型控件均已在 Windows 安装版验证原生压缩。切回内置模型后，输入框命令由宿主执行。模型控件的空白说明及多行自定义审查也已通过真实 CLI 和本地端点的安装版验收。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

会话标题栏的「编辑已发送的提示」复用宿主分支和输入框。Windows 安装版搭配真实 Codex CLI 和本地测试端点，验证了创建分支时零模型请求、草稿预填，以及首轮问答和改稿各一次送达新线程。[桌面截图](rewind-edited-reply.png)

DSH 的改名、归档和恢复菜单已同步绑定 Codex 线程。隔离安装版验证了三次原生操作各执行一次且零模型请求，归档状态跨重启保存，恢复后沿用原生线程 ID。同步队列按绑定和配置目录校验目标。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

标题栏「进度快照」可回看应用截图和 SVG 草图。隔离 Windows 安装版用真实 Codex 与本地测试端点，经原生审批在同一线程发布两版，验证了源图删除后仍能读取、时间线播放、对比、放大、重启恢复、会话隔离和清空。已通过桌面媒体模拟器验证减少透明度时切换为不透明材质。[桌面截图](progress-comparison.png)

右侧文件栏的「项目内搜索」同时查找文件名和正文，复用宿主原生预览。Windows 安装版在两个 Git 工作区核对了各自独占文件、同名文件的不同正文、Git 忽略、文件名打开时无需行号、正文定位第 207 行、无效正则保留字面文件名结果、方向键、Esc 焦点恢复和减少透明度，期间零模型请求、零原生回合。历史正文验收保留中文目录、`#`、emoji 和 CRLF 覆盖。参考 PandaCode 的 `src/search-panel.ts`、`workspace/file_search.rs` 和 `workspace/text_search.rs`，最终报告为 `%TEMP%/dsh-project-filename-desktop-ITYNtp/report.json`。详见 [ENGINE §10](ENGINE.md#10-后续功能候选)。

左下角「智能体活动」从宿主实时读取运行与待处理状态。安装版用真实 Codex 验证并发运行、待审批和待回答，用宿主原生 DeepSeek 路由与本地模型端点验证待审阅计划。键盘跳转复用宿主交互，完成后活动条目自动移除。见 [ENGINE §10](ENGINE.md#10-后续功能候选)。

提供方设置已显示默认 Claude Code、GLM、OpenCode Go 的剩余额度与重置时间，以及 DeepSeek API 余额。Windows 安装版配合模拟供应商数据验证逐项刷新、失败时保留上次结果和减少透明度。Claude 命名连接也可逐个查看额度。安装版已核对两套独立登录配置、自定义端点及默认配置隔离。[桌面截图](named-claude-quota.png)

Codex 提供方及命名连接各有「Codex 全局偏好」入口，使用相应 app-server 读取和逐项保存。回读显示生效值，程序或连接变化时需刷新后再保存。

Codex、Claude Code、GLM、MiMo、Kimi、OpenCode、Pi、Oh My Pi、Muse Code、Grok、Cline 和 Hermes 会话可从模型菜单续接原生终端，也可从空白会话打开独立终端。收起面板保留终端，退出后宿主继续处理待发消息。Pi、Oh My Pi 和 Hermes 需要完全访问模式，Hermes 续接时还要求当前配置符合原本机网关会话策略。GitHub Copilot CLI 支持空白 Standard、空白 Plan 和 ACP 会话的 Plan 续接。使用额外启动参数的命名连接及其余 CLI 仍待支持。

正式 Windows DSH 0.2.1-rc.5 用真实 Pi 1.5.2、Oh My Pi 19.2.0 和 Kimi 2.7.3 分别完成主对话 → 原生终端 → 主对话。终端持有期间待发消息发送 0 次，终端正常退出后发送 1 次，续接同一原生 ID 并带上主对话和终端问答。Pi 和 Oh My Pi 使用完全访问，Kimi 保持「仅可查看」。模型请求均走本地端点，报告与 Kimi 早期失败见 [ENGINE.md §10](ENGINE.md#10-后续功能候选)。

支持原生终端的会话可发送 `/console` 打开终端。带斜杠命令时，终端有可见输出后可先插入命令，再用 Enter 执行。隔离 Windows 安装版用真实 Codex 验证一次粘贴、同一终端重开、减少透明度和零模型请求。Devin 同一原生会话往返仍需已登录的隔离配置验收。见 [ENGINE.md §10](ENGINE.md#10-后续功能候选)。

Kimi 与 Claude 系列已识别专属终端命令。原生终端可用时，输入框斜杠菜单将其显示在 CLI 的终端分组，Tab 补全为可编辑草稿，直接提交则打开终端预览。Kimi 保留 ACP 已公布命令的优先级。见 [ENGINE.md §10](ENGINE.md#10-后续功能候选)。

右侧文件栏的「CLI 技能总览」汇总 Codex、Claude Code、Pi、DeepSeek、OpenCode、Kimi Code 和 Cline 的本地技能来源。Windows 安装版已验收同名归组、命名连接与默认目录、两个工作区隔离、筛选、Esc 焦点恢复及减少透明度。新加入的三个 CLI 已验证项目与用户来源、同名归组和筛选。浏览总览期间没有模型请求。[桌面截图](skill-inventory-extra-cli.png)

同名技能可在同一面板按需比对 `SKILL.md` 及资源文件。Windows 安装版用隔离配置验收一致、仅资源文件不同、键盘启动、磨砂面板和减少透明度。比对期间零模型请求。详见 [ENGINE.md §10](ENGINE.md#10-后续功能候选)。

「CLI 技能总览 → 部署」支持把选定的技能副本部署到 Codex 或 Claude Code。预览列出来源、目标和文件数，确认后写入。可更新、恢复或停用。停用时保留手工修改和新增文件，项目目录无剩余内容时清理插件持有的 Git 排除条目。按技能名查询可找到来源和副本均已缺失时的部署记录。详见 [ENGINE.md §10](ENGINE.md#10-后续功能候选)。

现有项目、用户和命名连接中的技能可保存到本机技能库。库中版本可独立更新，已部署副本仍用现有确认流程更新。源目录移走后，部署列表仍可选择保存的技能。移出库中副本前检查所有工作区和命名连接的同名托管部署。

右侧「CLI 技能总览」可切换查看 MCP、Claude Hook 和插件来源。Windows 安装版验证了两个工作区和命名连接的隔离，打开与筛选均无额外模型请求。[桌面截图](cli-configuration-inventory.png)

右侧「CLI 技能总览」的「斜杠命令」按当前项目和命名连接比较原生命令及 CLI 公布的目录。Windows 安装版验证了两个工作区的目录隔离、Codex 原生 `/review` 和命名连接私有技能。横向和纵向滚动时固定命令列与表头，两个项目浏览期间均为零模型请求。[桌面截图](cli-command-matrix.png)

「设置 → 智能体 → 资源用量」可按需读取 DSH 后端常驻内存、运行中会话、插件工作智能体、看板终端和插件本地存储。安装版已验证运行中会话与真实看板终端的计数变化，以及减少透明度设置。[桌面截图](resource-usage.png)

「提供方 → 用量活动 → 提示缓存」汇总各 CLI 已报告的读取和写入量，并显示固定指引方式。Windows 安装版验证 Codex 实际日志、Claude 日志样本、零值与未报告、日期范围和 CLI 筛选。打开和筛选没有增加模型请求。[桌面截图](usage-cache-alignment.png)

会话标题栏的「任务流程」在选中名称时展示说明、原始步骤、依赖和当前 CLI 的预检结果。编辑可从独立按钮打开，取消编辑后可回到已预检的流程。Windows 安装版验证了替代提示、依赖阻断、零预检模型请求和通过后的顺序执行。[桌面截图](recipe-preview.png)

从左侧会话菜单加入「会话对照」，右侧标签读取后台会话的近期文字，并支持切换到主会话。Windows 安装版已核对原生审批、后台流式回复、切换、移出及退出重开后的对照列表恢复。关闭标签或移出卡片后释放宿主引用。见 [ENGINE §10](ENGINE.md#10-后续功能候选) 和[桌面截图](session-comparison.png)。

「文件 → 设计批注」使用宿主预览打开项目 HTML 画板，支持按 CSS 选择器和可选行号添加批注、附到会话草稿、解决和删除。Windows 安装版验证了正常重启恢复，以及切到宿主纯文本视图后按批注跳转源码行。真实 Codex 同一原生会话完成读取、审批后解决和只读回合读取。渲染视图上的鼠标拾取仍需宿主提供接口。见 [ENGINE §10](ENGINE.md#10-后续功能候选) 和[桌面截图](design-review.png)。

「文件 → 本地服务」枚举本机回环可达的 TCP 监听项，点击后使用宿主浏览器。Windows 安装版已验证 IPv4、IPv6、刷新移除已关闭服务、Esc 焦点恢复及减少透明度。见 [ENGINE §10](ENGINE.md#10-后续功能候选) 和[桌面截图](local-services-browser.png)。

2026-11-28 项目内搜索最终 Windows 集成为 2,048 项测试，2,045 通过、0 失败、3 项 ONNX 跳过，242 个文件语法检查及客户端 Hook 检查通过，`git diff --check` 日志为空。原始日志见 `%TEMP%/dsh-search-final-PI273l/`。Copilot 桌面验收轮的历史基线为 1,998 项测试，1,995 通过、0 失败、3 跳过，检查覆盖 240 个文件。规则部署轮结果见 §0.0。看板 `@` 文件补全修复了高负载下小目录尚未读完就耗尽扫描预算的问题，回归测试模拟了目录读取期间超过预算。工具运行期间的插话顺序已用安装版 DSH Session 回归，覆盖最后一个工具正常结束、回复提前到达和原生流成功结束时补齐工具结果。独立浏览器的全局变量表单已复验。OpenCode 的环境更新、宿主选模和真实本地回合，以及 Claude 图文插话的完整 PNG 投递均已复验。Claude Code、ZCode、Muse、OpenCode、Cline、Command Code 和 Kimi 已在隔离配置下通过正式安装版 Electron 的插话和排队验收，证据见 [ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)。

> 2026-11-26 后续进展见 [ENGINE.md §7–§9](ENGINE.md#9-2026-11-26-本轮验证)。本节保留换 agent 时的基线。宿主工具、Pi 工具桥、命名连接、Codex 控制、遥测退出、回合后的项目检查、`/btw` 旁路会话和编辑已发提示已落地。§7 记录仍待对齐的差异，§8.1 与 §9 记录真机覆盖，包括以本地模型服务验证的 Antigravity、Grok、Muse、Hermes、Copilot、Kimi、Cline、Kilo 和 Oh My Pi，[§10](ENGINE.md#10-后续功能候选) 记录源自原版的后续功能。

Windows **DeepSeek Harness Recovery** 已按复制快捷方式的目标与隔离参数复核。正式 0.2.1-rc.5 由 CreateProcess 启动，真实 Claude Code 2.1.325 经回环 Anthropic SSE，用 CDP 键盘复验开场、Ctrl+Enter 插话及 Enter 排队各一次。此场景的 Explorer 双击路径未覆盖。Claude Haiku 4.5 和 Muse Code Default 已通过宿主 `/model` 选择及真实 CLI 回合。Codex、Pi 与 Oh My Pi 的插话和排队顺序已在正式桌面通过，Oh My Pi 也已从当前对话选中发现的模型。OpenCode、Devin 的即时 ACP 插话按提交时间分步。[ENGINE.md §8.2](ENGINE.md#82-桌面验收记录)

独立架构师在隔离安装版 0.2.1-rc.5 上已通过可视按钮验收。重启后从空白会话点「团队 → 任务看板 → 架构师 → 继续上次运行」，按运行 ID 回到原项目与原生 Claude 会话。紧急消息只确认一次，后台结果只审查一次。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证)

Kilo、Kimi、GitHub Copilot、Grok、Cline、Antigravity、Command Code、GLM、MiMo 和 Hermes 已通过正式桌面宿主选模、真实 CLI 本地回合及模型和原生会话绑定持久化核对。Hermes 在网关自动启动的冷配置下通过，早期 ACP `session/new` 偶发超时原因待确认。Devin 已验证 Default 选择，完整目录、思考档位和推理需要已登录环境。Harbor 仅检测，本机无程序。任务级限额提示、手动恢复及重启后按重置时间先恢复再发送原队列，已通过真实 Codex 与本地 429 的正式桌面验收。另已复验账号池在同一回合自动切换连接，沿用原生线程并保留历史。真实商业场景仍待验收。Command Code 需商业登录及上游推理，GLM 和 MiMo 需各自有效的专用凭据，MiMo 还需有效集群。Claude Code 和 Codex 的实际额度触发、换号及续接需要可触发限额的真实账号池。候选功能按 §10 的评估顺序继续。[ENGINE.md §9](ENGINE.md#9-2026-11-26-本轮验证) · [§10](ENGINE.md#10-后续功能候选)

界面沿用独立交互入口，按用户更新的目标逐步采用类似苹果液态玻璃的视觉。桌面验收同时检查文字可读性、键盘焦点和减少透明度时的回退。

#### 按原清单回查（2026-11-26）

| 原项 | 当前交付及验收依据 | 剩余边界 |
| --- | --- | --- |
| 1 桌面验收 | [ENGINE §8.2](ENGINE.md#82-桌面验收记录) 按 17 个场景列出使用的宿主、CLI 和测试条件。§9 保留原生绑定、会话重启、附件及模型端点的证据。 | 各提供方的真实账号要求见 §9。Harbor 在此机仅做程序检测。 |
| 2 宿主工具 | `src/turn-mcp.js`、各协议驱动和 `test/turn-mcp.test.mjs` 涵盖会话归属、工具注册、调用及释放。各真实 CLI 的覆盖见 §8.1。 | Command Code 1.93.3 已在本地端点完成两轮原生续接及经宿主批准的图板查询。商业账号登录与上游推理仍待验。 |
| 3 Pi 工具桥 | `bin/agent-hub-pi-bridge.mjs` 使用扩展 API 注册工具并回调宿主。定向回归同时核对计划模式权限。真实 Pi、Oh My Pi 的记录见 §8.1。 | 工具桥使用会话私有配置。 |
| 4 命名连接 | `src/connections.js` 和设置面板支持独立配置及按会话分配。真实 Codex 在本地 429 后自动换到备用连接，两轮成功并保留原生线程。 | 商业账号的真实额度触发尚无证据。 |
| 5 Codex 控制 | 已核对 `/compact`、`/review`、目标、每任务协作与速度选项、子线程详情。真实桌面同一会话已复验普通、快速、再切回普通，只有中间请求携带 priority 档。带预算目标的创建、暂停、继续、清除已与同一原生线程的数据库记录逐步核对。真实 Codex 在本地端点驱动下已创建子线程，已核对子线程回复、逐次工具审批、桌面工具轨迹及持久化父子关系。详见 ENGINE §9。 | 查验具体模式时应按安装的 Codex 版本和模型公布的能力判断。 |
| 6 分步 | `test/engine-dsh-session.test.mjs` 使用安装版宿主验证并发工具结算及插话顺序。§9 的正式桌面图文插话记录含 2 轮 3 步。 | 各驱动使用的原生交付信号见 §7。 |
| 7 文档与包 | README 记录当前测试数字，npm 包按白名单打包，已逐文件核对内容。 | 发布件为项目根目录的 `dsh-agent-hub-0.1.0.tgz`。 |

原第 8 项记录的是交接时的 agent 配额。创新候选和源码依据见 [ENGINE §10](ENGINE.md#10-后续功能候选)。

#### 凌晨交接时的原始清单

1. **在真实 DSH 桌面端里验证**：原验收清单见 [ENGINE.md §8](./ENGINE.md#8-人来验证的清单)，独立 Electron 的已有证据和正式入口待复验项见 [§8.2](./ENGINE.md#82-桌面验收记录)。桌面配置使用本地 `link:`，复验时需完全重启桌面应用。
2. **给其他 harness 挂宿主的工具**（原版 host tools / MCP 桥）：只有 Claude 这一支有（`src/hub-mcp.js`，`--mcp-config` + `--strict-mcp-config` + `--allowedTools`）。原版参考：`providers/host_tools.rs`、`providers/mcp_host.rs`、`agent_tools.rs`；ACP 要经 `initialize` 的 `mcpCapabilities.http` 和 `session/new` 的 `mcpServers`（`acp.rs` 的 `mcp_server` / `mcp_required` 分支），Codex 是 app-server 的 MCP 请求（驱动 `handleRequest` 里 `type: 'tool'` 的路径），Pi/omp 是扩展工具桥（`bin/agent-hub-pi-bridge.mjs`）。这是剩下的最大一项。
3. **Pi 工具桥里连宿主工具的那部分**：扩展现在只做权限拦截，没有 PandaCode 的 tool bridge；原版 `pi-extension.mjs` 是参照。
4. **命名连接**（原版 `connections.rs`）：同一 harness 的多套配置（可执行文件、额外参数、环境、配置目录、按任务指定）。本轮做的是“每家的设置”，不是这一层；DSH 的会话模型目录没有连接这一层，选择器里也没有做（见 §7）。
5. **Codex 的小项**：`/compact`、`/review`、每任务设置（原版 `task_controls.rs` 的 `codex_settings`：协作方式、服务档位）、goal 的界面控制、子线程（`providers/subagents.rs` 的 Codex 分支）。
6. **分步**：codingns4dsh 对支持分段的驱动在工具完成处结束一个 DSH step；我们整轮在一个 step 里（`ENGINE.md` §7 第 7 条）。
7. **文档尾巴**：`ENGINE.md` 与 `README.md` 已按本轮更新（README 的功能列表、Claude 的流式输入/图片/插话/设置、测试数都改了）；安装包也已重打。以后每次改完再跑一次 `npm pack`。
8. 子智能体额度：2026-11-25 12:57 起因 5 小时额度用尽、16:31 起周额度也用尽（预计 11-26 11:17 恢复）。恢复前主会话自己做；派的时候**限定文件、限定调用次数、各写各的新文件、只给契约和要读的 Rust 文件**，并让它们报告“集成方要做的事”，产出要对照 Rust 抽查。

### 0.6 规则（必须保留）

- 先读 Rust/TS 源码再改；源码里有的行为都要有，源码里没有的不要发明。
- **测试绝不启动真实 CLI**：一律 `spawnImpl` / `spawnProcess` / `runCommand` 替身。真实 CLI 只在 `tools/e2e/engine-turn.mjs` 里、用一两句很短的提示词、在私有临时目录里跑（会花该 CLI 一次模型调用的钱，并留下它自己的历史）。
- 不要连用户正在用的 DSH 会话；预览/e2e 只跑在**脱敏的状态副本**上（不复制 `secrets.json`），只监听 127.0.0.1。
- 不在仓库根目录 `npm install`（预览的 React 在 `tools/preview/vendor-deps/`，在它里面装）。
- 换行符：只有 `src/catalog.js`、`src/detect.js`、`src/model-discovery.js`、`src/runner.js` 和 `test/adapters-permissions`、`detect`、`model-discovery`、`routes-p5`、`runner`、`tasks`、`workers-approval` 这些 `.test.mjs` 是 CRLF，其余全是 LF；`client/client.js` 必须 LF（客户端测试按 `\n` 比对源码）。用脚本改 CRLF 文件时，读写都要还原 CRLF（本轮踩过：node 脚本写回后变 LF，靠再转一次修回）。
- `client/client.js` 顶部的 CSS 是模板字符串：**注释里不能出现反引号**。
- 很多客户端测试断言的是**源码文本**（`source.includes(...)`、函数切片）：改 `client/client.js` 后跑全量，别让切片悄悄变空。
- 破坏性/外发动作先确认；不要把密钥打印出来或写进日志。

### 0.7 常用命令

```bash
cd dsh-agent-hub
npm test                      # 1358 项；test/*.test.mjs 自动发现
npm run check                 # 语法 + 客户端 Hook 顺序
npm pack                      # 重打 dsh-agent-hub-0.1.0.tgz（本轮已重打：89 个文件）
node tools/preview/serve.mjs 4187
#   http://127.0.0.1:4187/?scene=settings&tab=providers   （新的设置面板在最下面）
node tools/e2e/engine-turn.mjs claude --steer
node tools/e2e/engine-turn.mjs claude --image D:/tmp/red.png --resume
node tools/e2e/engine-turn.mjs opencode --model opencode-go/deepseek-v4.1-flash --tools --approve
node tools/e2e/engine-turn.mjs pi --steer
```

本机事实（2026-11-26）：已装 Claude Code 2.1.325、Codex 0.169.1、OpenCode 1.19.6、Pi 1.5.2、DSH 0.2.0-rc.2、ZCode 0.18.0（命令行在桌面端外没有模型）。Codex 的完整一轮要 VPN（用户没有）；Muse、Devin、Kimi、Cline、Kilo、Hermes、Copilot、Command Code、Antigravity、Grok、omp 都没装；GLM/MiMo 没有密钥。

### 0.8 建议先读的几处

1. `docs/ENGINE.md` §2（DSH 宿主事实，含 inbox）、§3.2（驱动接口 + 插话“不重复发送”的做法 + `fromDriver`）、§3.3（权限，含 Claude 的 `can_use_tool`）、§4（协议归属 + 程序查找/启动）、§7（没做的）、§8.1（验证状态）。
2. `src/engine.js` 的 `converse()` / `startTurn()` / `startSteerWatch()`。
3. `src/claude-driver.js` 的 `startClaudeTurn()`（流式输入、权限、收尾）。
4. `src/launch.js` 的 `resolveLaunch()` / `searchDirectories()` / `bundledCommand()`。
5. `src/harness-settings.js`（设置）与 `src/model-discovery.js` 的 `devinModels()`。
6. 对应的测试文件：`test/claude-driver.test.mjs`、`test/launch.test.mjs`、`test/plan-reads.test.mjs`、`test/harness-settings.test.mjs`。

### 0.9 本轮新增的坑（速查）

- **`fromDriver`**：驱动自己启动进程必须带它，否则在插件自己的接线（引擎拿包过驱动的 runner）下会被改派回驱动，一轮套一轮。
- **Claude 流式输入的入口**：`engine.js` 的对话回合和 `runner-drivers.js` 的持久 worker 都按 `liveInput` 进入 `startClaudeTurn`。内置 runner 支持 stdin，独立架构师保留一次性形式。见 `ENGINE.md` §3。
- **npm shim**：认识的 shim 直启声明入口；不认识的（本机 `zcode.cmd`）仍经 cmd.exe，`%名字%` 会展开，带换行的参数会被拒绝。改了 `toSpawnTarget` 要同时想清楚这四种情况：原生、Node 脚本（含 Electron）、认识的 shim、不认识的 shim。
- **保存的环境变量只在**：运行 / worker / 架构师 / 对话回合 / 模型发现 / `--version` 探测。没有“终端”这种东西。
- **设置改了程序路径**：`detector.invalidate([...])` 才会重新探测（路由已经做了；自己写脚本时记得）。
- **Devin 发现用 `AsyncLocalStorage`** 标记当前 harness；因为 `discoverAll` 是并行的，不能用模块级变量。
- **Codex `-c` 在 `app-server` 之前**（真机验证过）；`app-server --enable goals` 和 `-c agents.max_threads=1024` 仍由驱动加在它后面。
- **插话的测试替身**：假驱动必须返回 `{ done: false, value }` / `{ done: true, value: { result } }`；`pi`/`muse`/`zcode` 测试里 `child.written` 是原始行，`acp`/`codex` 是解析后的帧。
- **e2e 的 `--steer`**：成功的样子是回复里两句话都在同一轮（如 `ONETWO`），随后 DSH 为插话开的 step 只得到一个 `finish`（几毫秒）。OpenCode 要指定可用模型 `opencode-go/deepseek-v4.1-flash`。
- **`npm run check` 的 Hook 检查**：客户端组件里 Hook 不能写在 `if (x) return` 之后；新的 `HarnessSettingsPanel` 已经照这个写（`useEffect` 在 return 之前）。

## 1. 这是什么

`dsh-agent-hub` 是一个 **DeepSeek Harness（DSH）插件**，把 PandaCode（`pandacode-src/pandacode-0.3.100`）
的「agent hub」那一整套能力，用 DSH 的插件机制重做一遍：设置四页（智能体框架 / 提供方 / 智能体团队 / 模型路由）、
composer 的模型位（当前对话的模型）与团队默认 CLI、Architect & workers 弹层、Ready for review 状态卡、全屏任务看板、
审批 / 工作树 / 工作消息 / 架构师抽屉、子智能体、agent updates。

用户的验收标准是一句话：**功能和 UI 要和 PandaCode 原版一致**。所以判断对错的唯一依据是
`pandacode-src/pandacode-0.3.100`（Tauri + Rust 后端 `src-tauri/src/*.rs`，前端 `src/**`，`docs/*.md`），
不是“看起来能用”。实现任何新东西前先读对应 Rust/TS 源文件。

## 2. 路径与命令

```
仓库            <仓库路径>
PandaCode 源码   <PandaCode 源码>
本轮之前的快照   <快照归档>（2026-11-24 12:18，改动前的全部文件，可用来 diff/回滚）
安装包           dsh-agent-hub-0.1.0.tgz（npm pack）
桌面安装方式     dsh.cmd plugin --profile desktop add link:<仓库路径>
```

```bash
cd dsh-agent-hub
npm test                              # 见 §8 末尾的最近一次结果；test/*.test.mjs 自动发现
npm run check                         # ① 全部 JS 逐个 node --check ② 客户端不得在提前 return 之后调用 Hook
npm pack                              # 重打安装包（本轮已重打：89 个文件）
node tools/preview/serve.mjs [端口]   # 本地预览（真 React + 宿主主题 + 插件自己的后端），默认 http://127.0.0.1:4173/
node scripts/build-provider-logos.mjs # 重新生成品牌标记（幂等）
node tools/e2e/engine-turn.mjs claude --steer          # 真实 CLI 的一轮（花钱、留它自己的历史）
node tools/e2e/engine-turn.mjs opencode --model opencode-go/deepseek-v4.1-flash --tools --approve
node tools/e2e/engine-turn.mjs claude --image <一张 PNG> --resume
```

项目现由本地 Git 仓库管理。本轮的单文件备份、补丁脚本和改前文档在 `%TEMP%\ah-exp\`（`*.before-*.js`、`patch-*.mjs`、`ENGINE.before.md`、`HANDOFF.before.md`）。

## 3. 代码地图

| 目录 / 文件 | 作用 |
|---|---|
| `src/index.js` | 组合根：建 store / harness settings / detector / providers / accounts / usage / updates / models / worktrees / tasks / approvals / coordination / subagents / workers / architect，注册工具与路由 |
| `src/catalog.js` | 20 个 CLI 的静态行 + 能力矩阵 `CAPABILITY_ROWS`；`models` 只剩 `['default']`；Hermes 的别名含 `hermes-acp` |
| `src/model-discovery.js` | 按 `providers.rs::list_models` 移植的 20 条探针；`retainLastGood`：失败的读取保留上一次成功的列表；Devin 是“逐个切换模型读它自己的档位”的发现；探测进程带该 harness 保存的环境 |
| `src/adapters.js` / `detect.js` / `runner.js` / `launch.js` | argv 构造与 `supports()`、安装检测（含 `hookEvents` 与程序覆盖）、单次无头调用（启动层、保存的环境）、**程序查找与启动**（原版 `launch.rs`：查找目录、bundled、Electron、npm shim 直启、PATH 拓宽） |
| `src/claude-driver.js` | **Claude Code 的流式输入**：握手、提示词、插话、后台 agent 等待、`can_use_tool` 权限。`engine.js` 在 `liveInput` 下直接用它，驱动表里没有 `claude` |
| `src/plan-reads.js` | 计划模式下哪些只读路径不用问，其余交给审批卡片（原版 `plan_reads.rs`） |
| `src/harness-settings.js` | 每家 CLI 的程序路径与环境变量（原版 `provider_settings.rs`）；`/harness-settings*` 路由与设置页的来源 |
| `src/workers.js` / `architect.js` / `subagents.js` / `tasks.js` / `worktrees.js` / `approvals.js` / `coordination.js` | 持久 worker、外部架构师、子智能体、看板任务、git worktree、审批、团队笔记与消息 |
| `src/accounts.js` / `usage.js` / `updates.js` / `providers.js` | 账号池、用量限额、版本检查与安装、provider 行 → 环境变量 |
| `src/router.js` / `keyword-router.js` / `model-tiers.js` / `model-health.js` | **Panda Router**：原版的关键词启发式（含中文关键词扩展）、模型分级与排除、失败后的冷却与换 harness；`router.js` 是对外的入口（候选池、`routeTask`、主导简报里的路由说明） |
| `src/routes.js` / `tools.js` / `prompt.js` / `mcp.js` | HTTP 路由、MCP 工具（21 个）、会话提示词、MCP 服务器与 worker 白名单 |
| `src/engine.js` / `engine-driver.js` / `engine-events.js` | **会话引擎**：把 CLI 注册成 DSH 的 provider 路由并在 `llm/stream` 里接管对话；驱动接口；各家 stdout → 事件的解析；**对话中途插话**（`startSteerWatch`）与 `fromDriver` 的启动约定。见 `ENGINE.md` §3、§3.2 |
| `src/host-questions.js` / `images.js` | 会话引擎里宿主之外的两样输入：agent 的提问 ↔ DSH 的问题卡片（`userQuestions.ask`）；DSH 附件库里的图片 → 各 harness 收的图片块（原版 `attachments.rs` 的 `load`；Claude 这一支的图片放在流式输入的开场消息里）。见 `ENGINE.md` §3、§9 |
| `src/jsonrpc-stdio.js` / `line-process.js` | 协议驱动的进程底座（JSON-RPC / 每行一个 JSON）；两者都走 `launch.js` 的查找、启动、PATH 与环境 |
| `src/hub-mcp.js` / `lead-prompt.js` | 把宿主的 MCP 服务挂到 Claude 的 argv；主控简报（架构师和会话引擎共用） |
| `client/client.js` | 全部 UI：单文件、零构建、`window.__ModuleLoader__.load({...})` 闭包，只有 `react` 一个依赖。本轮新增 `HarnessSettingsPanel` / `EnvVars`（提供方页最下面） |
| `client/client.js` → `ComposerModelSeat` | composer 的模型位：接管宿主的 `conversation.input.model`，显示并切换当前会话的模型 |
| `client/client.js` → `ModelPicker` | 选择器：`conversation`（当前对话目录，仅模型位传入）、`anchorRef`（锚定在触发按钮上方）、`onClose(reason)` |
| `bin/agent-hub-mcp.mjs` | 给外部架构师 / worker 用的 stdio MCP 桥 |
| `tools/preview/` | 本地预览夹具：`serve.mjs`（嵌入真实后端 + 抽宿主主题）、`index.html` + `stage.js`（场景）、`theme.mjs` |
| `tools/check-syntax.mjs` / `check-hooks.mjs` | `npm run check` 的两半 |
| `src/team.js` / `lead-guidance.js` / `lead-prompt.js` | 团队状态的读取（团队开关、生效的配置、命名团队的名单规则）、主导指导（团队自己的盖过设置里的）、主导简报 |
| `src/protocol-harnesses.js` | 哪些 harness 走协议驱动（和 `src/harness-drivers.js` 的表一致，有测试守着） |
| `tools/e2e/engine-turn.mjs` | **真实验证工具**：真实的 DSH `Session` + 包过驱动的 runner + 真实的 CLI 跑一轮；`--image`、`--resume`、`--tools`、`--approve`、`--steer [<text>]`、`--steer-after`（`ENGINE.md` §8.1） |
| `test/` | 57 个 `*.test.mjs`；`test/check-tools.test.mjs` 测检查工具自身；协议驱动的测试一律用假进程，绝不启动真实 CLI |

## 4. 这一轮做了什么（2026-11-24）

### 4.1 模型选择的逻辑（用户报告的问题）

现象：composer 里原生和插件各有一个模型选择器，插件那个选了没用。

根因（两边源码都读过）：原版 `main.ts::showModel` 的 picker 选中即 `configure_session { sessionId, provider, model }`，
改变的是**当前对话**的引擎和模型，推理强度点一下立即 `set_reasoning_effort`。移植后 `ComposerControls` 只 `POST /defaults`
（任务 / worker 的默认值），当前会话的模型完全归原生选择器管。

修法：插件在官方 `single` 插槽 `conversation.input.model` 上以 `priority: -10` 登记 `ComposerModelSeat`
（最低 priority 渲染，插件停用自动还原；宿主没有 `modelDirectories` 服务时不接管，保持原样）：

- 按钮显示会话**实际在用**的模型和推理强度，读 `ctx.modelDirectories.directoryFor(sessionId).store`，与 `/model` 同一份状态。
- 面板顶部「当前对话」按提供方分组，选中即 `directory.select()`（`session.selectModel`），下一条消息起生效；推理强度立即保存。
- 模型位侧栏「当前对话 · CLI 智能体」将所选 CLI 和模型应用到当前会话。团队默认模型从「智能体框架」设置。

宿主契约对照已发布的实现逐条核实过（`dsh-client-ui-slots/lib/index.js`、`dsh-client-ui-renderer/lib/client.js`）：
`single` 插槽只对**同 priority** 报错、不同 priority 共存且最低者渲染；`slots.inject(key, cb)` 在插槽已声明时同步执行；
注入函数第一个参数是会话 id；遮蔽类插槽有“崩溃即退位”。**还没在真实桌面端里看过**（见 §7）。

### 4.2 真实渲染发现并修掉的 bug（单元测试和假数据都发现不了）

| # | 问题 | 修法 |
|---|---|---|
| 1 | 一次失败的模型探测把缓存里上次成功的列表抹掉（实测 Codex 超时后 152 → 141 个模型），界面只说“还没有读取到实时模型” | `retainLastGood`：失败条目保留 `models` + `lastOkAt`；界面写明原因与时间，行置灰，提供重试 |
| 2 | `TeamModal` 有一个 `useMemo` 写在 `if (!draft) return` 之后：概览接口慢时打开弹层 → 数据到达 → React #310 → 整个插槽被卸载，composer 的团队控件消失 | Hook 移到 return 之前；新增 `tools/check-hooks.mjs` 永久防这类错 |
| 3 | 模型位面板在概览数据到达前就用空默认值初始化，“当前默认”高亮错行 | 挂载时读一次目录，打开时数据没回来就等它 |
| 4 | 团队弹层比视口高，“保存设置 / 取消”在折叠区之下，没有任何提示 | 底栏 `position: sticky; bottom: 0` |
| 5 | 设置页“默认模型”行被截成 `opencode-go/dee…`：`.ah-row-value{max-width:64%}` 相对自己所在的列解析，等于自己限制自己 | 列改成 `fit-content(64%)`，容器 `max-width:100%` |
| 6 | `.ah-team-count` 被团队编辑器的模型计数和 composer 徽标共用，两条规则互相覆盖 | 编辑器计数改名 `ah-team-model-count` |
| 7 | **浅色主题下所有玻璃面板黑底黑字**（`--ah-glass` 写死深色值）；深色下弱化文字对比度只有 3.7:1 | token 分两套：浅色是默认规则，深色在 `body[data-ds-dark-theme]` 下覆盖；弱化色按原版比例（深 55%、浅 66%）。文字对比度不再承诺全局最小值：只读 WCAG 审计测得 muted/faint 家族最低 4.77:1；状态色文字/状态点的前景色改用独立的 `--ah-*-ink` 令牌（见 `client/client.js`、[pandacode-ui-map.md](pandacode-ui-map.md)） |

### 4.3 选择器对齐原版（`src/model-picker.ts`，已逐条读过两边）

- 侧栏只列**已安装**的框架（`groups()`：未安装的不列，除非是当前保存选择在用的那个），搜索与占位符计数跟随。
- 行改成单行：名称在左，上下文窗口（`200K`）和模型 id 在右；侧栏行同样单行。
- 侧栏：在用的框架带圆点（`has-current`），不可选的行变暗（`is-dim`）；`role="tablist" / tab / aria-selected`。
- “默认”行只写「默认」（原版 `fallbackModel`：使用 harness 自己选定的模型）；原来写的“默认 · <第一个模型>”是臆断。
- 搜索完全没命中时给一条自定义模型 id 行（`custom`）；GitHub Copilot CLI / Devin 除外（`advertisedModelsOnly`）。
- 面板关闭时把原因交给调用方（`escape / select / save / button / backdrop`），模型位据此决定是否把焦点还给触发按钮。
- 锚定在触发按钮上方（桌面最大 592×500 CSS 像素，按可用视口收缩），不再居中遮罩。

### 4.4 工具

- `npm test` 改成自动发现 `test/*.test.mjs`，`npm run check` 按目录发现并增加 Hook 顺序检查（都改掉了原来手工维护文件清单的做法）。
- `tools/preview/`：真 React + 宿主真实主题样式表 + 插件真实后端（状态的副本）。用法见 README「本地预览」。
- UI 视觉基准来自 PandaCode 0.3.100 的 design-system 令牌层；规格与逐项映射见 [pandacode-ui-map.md](pandacode-ui-map.md)。

### 4.5 架构师 = 当前对话（用户要求“按 PandaCode 的做法”）——**结论已更正，见 §9**

用户在弹层里把架构师选成 Claude Code · Opus，然后问对话“你是什么模型”，发现没变。这一节当时读原版后写的结论是：

- 原版 `architect.rs::wake_lead` 把架构师的轮次挂在**团队的那个会话本身**上再正常启动——架构师不是一个独立进程，就是当前对话这一轮。
- 原版 `architect.rs::configure_state` / `apply_setup`：架构师的默认值取自会话自己的选择（`ModelSelection::from_session`），保存时若不同就 `apply_selection` **直接应用到会话**。

**这两条里第一条是误读，第二条推出来的限制也是错的**（用户拿 `@jingyi0605/codingns4dsh` 反驳，成立）：

- 原版 `launch_team_task` → `launch_operation_admitted` → `prepare_task_run_in_project` 起的是一个 `RunningAgent`（带 `input` 通道、`approvals`、`pending_requests` 的 **CLI 进程**）。在 PandaCode 里“对话智能体选 Claude Code”的意思就是**这个对话由 Claude Code 这个进程来跑**。
- 当时写“DSH 这边会话引擎只有 DSH 自己的 agent 循环，插件换不了”，是因为只查了 287 个**官方**包里有没有 ACP 引擎，漏掉了 `@deepseek-ai/dsh-llm` 自己声明的扩展点。正确的机制见 §9。

这一节留下的、现在仍然成立的部分（原生会话模式 = 用 DSH 已接入的模型回答）：

- `conversation.input.right` 和 `conversation.session.header.corner` 两个会话作用域插槽的 `inject` 返回 `{ sessionId }`，`ComposerControls` / `TeamAction` 把它传给 `TeamModal`。
- `hostServices.conversationFor(sessionId)` 在 `apply` 拿到 `modelDirectories` 时设置（`tools/preview/stage.js` 里是替身）。
- `TeamModal` 顶部用 `useExternalStore` 订阅会话目录；`sessionLeads` 时架构师行 = `当前会话 · <模型> · <推理强度>`，点击打开 `ModelPicker` 的 `conversationOnly` 模式。
- 外部 CLI 模式下选一个可运行的 CLI 即切到该模式（以前选了会存在原生模式下、永不被用）。**CLI 真正当上会话引擎是 §9 的事，前端这一步还没接上（见 §10 第 6 条）。**

### 4.6 架构师后端（审计发现，已对照两边源码核实）

| 问题 | 修法 | 依据 |
|---|---|---|
| 启动外部架构师时，弹层里配置的 CLI/模型/推理强度全被丢掉，固定跑 Claude Code 默认模型 | `architect.start` 从当前 profile 的 `architect` 补全调用没给的 agent/model/effort/providerId；路由和 `agent_hub_architect_start` 透传 `agent`、`profile_id`、`effort`、`force` | `architect.ts` `setupHelp`：“Applies to the next architect turn” |
| 提示词没有并行上限，也缺五句原版规则 | `architectPrompt(goal, guidance, { maxParallel, workers, teamName })`：补齐批量派发、key 与验收标准、`readOnly: true`、不用原生 subagent、显式处理失败 worker，末尾 `Maximum parallel workers: N|unlimited.` 和团队名单；会话提示词同样加并行上限 | `architect.rs:739` |
| 默认超时 10 分钟早于 20 分钟静默看门狗，看门狗永远到不了 | 默认超时 = max(10 分钟, 静默预算 + 1 分钟)，上限 30 分钟；调用方给了超时就照给 | `watchdog.rs:7`、docs 132–137 |
| 静默轮次被当成普通失败立刻重试 | 静默不重试，链存成 silent，下次启动用看门狗那句开场并“继续计划”；派发了工作的静默轮清零链 | docs：“a silent architect turn … gets one Continuing the plan turn” |
| 失败轮次立刻重试 | 至少等 60 秒（`sleep` 可注入，测试用替身） | docs：“retries it at least a minute later” |
| “继续轮”只要产出文字就算完成 | 用户发起的那一轮只回答不派发算完成；“继续轮”仍不派发就暂停 | `architect.rs:2508–2538` |
| 运行记录不存用的是哪个 CLI、为何停下 | `store.js` 白名单新增 `agent / effort / providerId / paused / pauseReason / silent`；面板标题写明 CLI，记录行显示 CLI·模型·推理强度，停下来的那一轮有“继续上次运行” | `architect.ts:445`（Resume） |

### 4.7 路由（2026-11-25 重做：照原版移植）

§7 审计列出的第 1–4 条都做完了，全部对着 `panda_router/*.rs`、`model_routing.rs`、`model_health.rs`、`architect/routing.rs` 移植：

- **打分器**（`src/keyword-router.js`，4560 行，其中 2289 行是原版 `include_str!` 进来的数据表）：原版在 x86_64 Windows 上没有 ONNX profiler，走的是纯数学 + 正则的关键词启发式。原版自带的 248 条路由期望和 31 份画像（`parity.json`）逐个数值对上（`test/keyword-router.test.mjs`，348 项）。关键词补了中文同义词（213 条、419 个写法）；原版按空白分词，中文短句会被判成“需求模糊”，这是已知的界限（`ENGINE.md` §7 第 10 条）。
- **模型分级 / 排除**（`src/model-tiers.js`，34 项测试）：`state.routingTiers`（S–D，按卡片存）、`state.routingExclusions`（设置里“用于团队的模型”开关）。设置本身换成原版的形状 `{ enabled, mode: balanced|cheapest|quality, minP, version }`；旧的 `cheap / best / minSuccess` 读进来时自动转换，不用迁移。
- **健康度**（`src/model-health.js`，28 项测试）：失败过的模型暂停 10 分钟起、每次翻倍到 2 小时；一个 harness 有两个模型被暂停就整个 harness 暂停；成功一次就清掉。存在 `state.modelHealth` 里，重启不丢。一次运行只有它自己的结果才算数：用户停止不算失败，看门狗超时算。
- **候选过滤**：池子是“已安装 harness 的已发现模型”（命名团队用自己的名单），去掉被关掉的、被暂停的；未安装的行和解析不到卡片的 `default` 行不会被选中。没有合格模型时 `pick` 是 `null`、`decidedBy` 是 `none:all_filtered`——界面上就是“没有评级合适的模型。由主导来选择。”，工具里回退到主导自己的模型并注明原因。
- **失败后的升级**（`routing.rs::failed_chain`、`replaceable`、`staff`）：`replaces` 现在也能替换“完成了但结果没过审”的 worker（要带 `replaceReason`）；被替换的那些已完成结果的模型成为路由器的 `failed`，只升不降。一个 worker 的运行在它的 harness 上失败时，同一模型在另一个健康 harness 上有的话自动换过去重试（`fail_over`，算一次尝试），结果里带 `failover` 说明。
- **没照搬的一处**：原版“什么都不指定也路由”（`by_default`）。插件的工具约定是不指定就用默认智能体，主导简报里让它显式写 `model: "auto"`。
- 接口：`GET/PUT /routing`（带 `status`）、`POST /route`、`GET/PUT /routing/exclusions`、`GET/PUT /routing/tiers`、`GET /routing/health`、`POST /routing/health/clear`。

### 4.8 团队语义（2026-11-25）

- **团队开关**（`state.teamEnabled`，默认开）：“使用单智能体”只关团队，不清名单；`PUT /profiles { …, teamEnabled } `、`POST /profiles/activate`。团队关着时：会话提示词里没有团队那一段，会话引擎不给 CLI 挂团队的 MCP 工具，并发上限不再读配置里的数字。
- **主导指导**：设置里一份 `state.defaults.leadGuidance`（`PUT /lead-guidance`），团队自己的盖过它（`architect.rs:724-738` `rules`）。原版不限长度，插件也不再截断。
- **命名团队**（`profile.rosterOnly`，`architect.rs::staff_from_roster`）：只能用名单里的模型；名字 1–80 字符、不能重名；最多 24 个；主控是名单里的一个模型；每个模型可以有自己的思考强度。
- 测试：`test/lead-guidance.test.mjs`、`test/team-switch.test.mjs`、`test/named-teams.test.mjs`。

### 4.9 协议类 harness 可以当 worker / 架构师 / 任务（2026-11-25）

原版的 18 个 harness 都能当 worker。插件里 ACP 那 11 个和 Muse、omp 以前在目录里还是“仅检测”（`adapter: null`），所以进不了 worker、架构师和任务，也不进路由池。现在：

- 目录里它们各有 `adapter: '<自己的 id>'` 和 `team: true`（`src/catalog.js`）；GLM / MiMo 两行没动——它们照旧作为 Claude Code 的提供方行运行。Harbor 仍然是“仅检测”（原版里没有它）。
- `src/adapters.js` 多了一个 `capable()`：“这个 harness 能不能被要求这个能力”——有已验证的 argv 形式（`supports()`）或者走协议驱动而 CLI 的能力矩阵不拒绝，都算能。`supports()` 保持只说 argv 形式。worker / 架构师问“能不能续接”改用 `capable`。
- 裸的 `createRunner()`（不带驱动表）遇到协议 harness 会报“X runs through its protocol driver, not a headless command”；组合根永远带着驱动表，所以真实运行走驱动。

### 4.10 提问、图片转交、选择器实测后的修正（2026-11-25 晚）

- **选择器（在真实浏览器里实测键盘之后）**：单元测试全过，但在预览里用鼠标点开面板后方向键没反应。查出三处，都修了并补了测试：
  1. 锚定在按钮上的面板在量好位置之前是 `visibility: hidden`，这时挂载效果里的聚焦落空，焦点留在触发按钮上。现在面板显示出来之后再聚焦搜索框（原版 `model-picker.ts` 打开时也是聚焦搜索框）。
  2. 在「推理强度」上按方向键换一档会立刻保存，保存期间单选按钮是 `disabled`，浏览器把焦点拿掉，之后方向键和打字都没反应。现在保存结束把焦点还给刚保存的那一档（没有就还给搜索框），被拒绝的选模也回到搜索框（原版 `saveEffort` 的 `finally`、`select` 的 `catch`）；用户在保存期间主动去了别处则不动。
  3. 路由页上「不可用的模型」卡片在没有暂停的模型时也画了出来（卡片的 `display:flex` 盖过了 `hidden` 属性）。现在只在有暂停的模型时才渲染。

  另外照原版补了侧栏底部的渐隐（`syncRailFade`）：窗口矮、侧栏下面还有内容时，最后一行淡出。为此把测试里「看板 / 抽屉 / 选择器里不用渐变」收窄为「不用颜色渐变」——原版的这个渐隐本身就是 `mask-image: linear-gradient`。
- **提问、图片**：做法见 `ENGINE.md` §3（模块）、§9（状态），与原版的出入见 §7 第 2 条。
- **真实验证**：`node tools/e2e/engine-turn.mjs opencode --image …` 跑了带图片的一轮（模型答 `red, blue`）。这一跑抓到一个单元测试没抓到的问题：DSH 的附件库给的是普通 `Uint8Array`，没有 Buffer 的 `.equals`。测试里的替身现在给的也是普通 `Uint8Array`。
- **没验证的**：真实的 DSH 问题卡片和附件库要桌面端；Codex、Muse 的提问和图片没有在真实的 CLI 上跑过（`ENGINE.md` §8.1）。

## 5. 踩过的坑（改之前先看）

- **换行符**（用 Node 数字节核实过，别信 Git Bash 的 grep——它对 `\r` 的文件模式会给出错误结果）：仓库里只有 11 个文件是 CRLF，其余全是 LF。CRLF 的是：`src/catalog.js`、`src/detect.js`、`src/model-discovery.js`、`src/runner.js`、`test/adapters-permissions.test.mjs`、`test/detect.test.mjs`、`test/model-discovery.test.mjs`、`test/routes-p5.test.mjs`（原本就混合）、`test/runner.test.mjs`、`test/tasks.test.mjs`、`test/workers-approval.test.mjs`。`client/client.js` 是 LF，必须保持（客户端测试按 `\n` 比对源码文本）。编辑工具会保留原文件的换行；新文件一律写 LF。
- **`client/client.js` 顶部的 `CSS` 是模板字符串：注释里不能出现反引号**，否则字符串在那里提前结束、整份文件语法错误（本轮犯了两次）。
- **不要在仓库根目录 `npm install`**：会写进插件的 `package.json` 并建出 `node_modules`。预览用的 React 在 `tools/preview/vendor-deps/`（有自己的 `package.json`），在那里面装。
- **假 React 测不出三类问题**：Hook 顺序（真 React 才报 #310）、布局与截断、颜色对比度。改 UI 后开预览看一眼：`node tools/preview/serve.mjs`。
- **Windows 上 claude / codex / opencode / dsh 都是 npm `.cmd` shim**：`spawn('claude')` 会 ENOENT/EINVAL，必须 `resolveCommandPath` + `toSpawnTarget`。
- **DeepSeek `dsh` 的 ACP model `value` 是服务端给的 JSON 字符串**（`"[\"ds\",\"deepseek-v4.1-flash\"]"`），不要拆，切换模型要原样回传。
- **架构师的续聊 / 停摆侧车写在 `state.json` 旁边**：测试里把 `state.json` 放在 `%TEMP%` 会让多个 store 共用侧车，用 `mkdtemp` 私有目录。
- **`store.js::normalizeWorkerRecord` 是白名单**：新字段不加进去就只在内存里。
- **`client.js` 是单文件闭包，没有文件 import**：资源都要内联（品牌标记用 `scripts/build-provider-logos.mjs` 生成，别手改标记块内部）。
- **很多客户端测试断言的是源码文本**（`source.includes(...)`、函数之间的切片）：移动或重命名会让它们失败，改动要有意识地同步测试，并确认每条被改的断言原先固化的是不是与原版不一致的行为。
- **`package.json` 的 `files` 是白名单**：`tools/`、`test/` 不进包；新增要发布的目录记得加。
- **本机实测 `codex app-server` 冷启动要 6–9 秒**，原版和插件都是 8 秒超时，所以超时会发生；靠“失败保留上次列表 + 重试”兜底，不要把超时悄悄调大来掩盖。
- **子智能体要派得窄**：宽范围的 7 个并行审计子智能体触发了 5 小时用量上限、全部失败零产出；后来限定到“只读这几个文件、最多 45 次调用、用满 40 次就交报告”的两个窄范围审计都成功了。
- **测试里的源码切片依赖函数签名**：把 `function Foo()` 改成带参数的签名，`source.indexOf('function Foo()')` 这类切片就悄悄变空；`probeClient` 里替换 `ComposerControls` 开头的那段文本也要跟着改。
- Git Bash 的小坑：Node 把 `/tmp` 解析成 `D:\tmp`（用 `$(cygpath -m /tmp)`）；`tar` 的路径带 `D:` 要加 `--force-local`；内联脚本里别用反引号。

**本轮（2026-11-26）新增的**（也在 §0.9）：

- **`fromDriver`**：驱动自己经 `runner.run` 启动进程时必须带 `fromDriver: true`。`src/index.js` 给引擎的是包过驱动的 runner，不带它的话 `runner-drivers.js` 会把这次运行改派回驱动自己——一轮在自己里面又起一轮（丢掉 `extraArgs` 的一堆东西）。
- **不要把 `claude` 加进驱动表**：Claude Code 当 worker 走一次性 argv（`runner.js`），只有那条路能带权限参数、主导简报、hub 的 MCP；当会话引擎时由 `engine.js` 的 `startTurn` 在 `liveInput` 下交给 `startClaudeTurn`。
- **npm shim 的四种情况**：原生程序直接启动；Node 脚本用 `node.exe`（ZCode 的 bundled 用应用自己的 Electron + `ELECTRON_RUN_AS_NODE`）；认识的 npm shim 直启声明入口（不经 cmd.exe）；不认识的（本机 `~/.local/bin/zcode.cmd`）仍经 `cmd.exe /d /s /c`，`%名字%` 会展开、带换行的参数会被拒绝。改 `toSpawnTarget` 时四种都要想。
- **保存的提供方环境只在这些进程上**：运行 / worker / 架构师 / 对话回合 / 模型发现 / `--version` 探测；顺序是“保存的在前，启动自己加的（登录、端点、Pi bridge）在后并盖过它”，`envRemove` 最后。
- **改了程序路径要 `detector.invalidate([...])`** 才会重新探测（路由已经做了；脚本里自己记得）。Claude 的路径也是 GLM/MiMo 的。
- **Devin 发现用 `AsyncLocalStorage`** 标记当前探测的 harness；`discoverAll` 是并行的，不能用模块级变量。
- **Codex 的 `-c` 放在 `app-server` 之前**（真机 0.169.1 验证过）；`app-server --enable goals` 和 `-c agents.max_threads=1024` 仍由驱动加在后面。
- **`model-discovery` 的 `runCliExchange` 支持“结束后 linger”**（`{ result, linger }`）：Devin 删除会话时用；别把返回值改成别的形状。
- **插话替身的形状**：假驱动必须 `{ done: false, value }` / `{ done: true, value: { result } }`；`pi`/`muse`/`zcode` 测试里 `child.written` 是原始行，`acp`/`codex` 是解析后的帧。
- **`harness-settings` 的路由是异步的**：`edit()` 里接住 `AGENT_HUB_INVALID` 回 400，别的错误继续抛；`provider` 缺失是 400 而不是 500。

## 6. 预览夹具怎么用来看界面

```bash
cd tools/preview/vendor-deps && npm install && cd ../../..
node tools/preview/serve.mjs        # http://127.0.0.1:4173/
```

`?scene=settings&tab=framework|providers|teams|routing`、`?scene=team|architect|board|card`；`&theme=light`、`&compact`、`&fallback`、`&refuse=session/writer-held`。
后端跑在状态的副本上（私有临时目录，运行记录清空，`secrets.json` 不复制），只监听 127.0.0.1；不要点会启动 worker / 架构师的按钮。
截图用 `playwright-cli`（已全局安装）：`playwright-cli -s=ah open http://127.0.0.1:4173/`、`screenshot`、`eval`。

## 7. 还没做 / 需要人来看的

**需要用户做的（我做不了）**：在真实桌面端看模型位。更新的是 `link:` 的客户端代码，要**重启 `desktop` profile**。检查清单：

1. composer 只剩一个模型选择器（插件的），显示的是会话当前的模型和推理强度；点开面板在按钮正上方。
2. 「当前对话」里选一个别的模型 → 面板关闭、按钮更新 → 发一条消息，确认回答的模型变了；`/model` 里显示的也是它。
3. 点一下推理强度 → 立即保存、面板保持打开、下一条消息生效。
4. 在 `/model` 里切换 → 模型位的按钮同步变化。
5. 在模型位侧栏选 Pi，然后点一个具体模型。重开选择器，检查模型位与勾选项一致，再核对团队默认设置保留原值。
6. 窗口拉窄到放不下 → 模型位收成只剩图标。
7. 设置里切到浅色主题 → 所有面板可读。
8. **团队弹层 → 架构师**：原生会话模式下那一行是“当前会话 · <对话的模型>”，点开是 DSH 已接入的模型（现在也包括各 CLI 的路由，如「Claude Code」），选一个后对话下一条消息用它、composer 模型位同步变。
9. **会话引擎**（清单在 `ENGINE.md` §8）：在 `/model` 或模型位里选「Claude Code」下的一个模型 → 发消息 → 由 Claude Code 回答，思考过程和工具卡片显示在对话里；再发一条不重发上一条；点停止回合立刻停；没选 CLI 的会话一切照旧。
10. **选择器的键盘**：用鼠标点开模型位的面板，什么都不点，直接按 ↓ / End / Home → 高亮行跟着动；打字 → 过滤；Enter → 选中。Tab 在搜索框、侧栏当前分组、推理强度之间循环；在推理强度上按 ← / → 换一档后焦点还在那一档上。
11. **提问**：选 Codex（或 Muse）的模型，让它先问你两个选择题 → DSH 自己的问题卡片出现（`ENGINE.md` §8 第 13 条）。
12. **图片**：选 OpenCode、Codex 或 Claude Code 的模型，贴一张图问颜色 → 它看得见（`ENGINE.md` §8 第 14 条）。
13. **插话**：选 Claude Code / OpenCode / Pi 的模型，发一个长问题，在它回答时用「插话发送」（Ctrl/Cmd+Enter）再发一句 → 同一轮里答完两句，这一轮之后**不会**再多出一轮问同样的话（`ENGINE.md` §8 第 15 条）。
14. **每家 CLI 的设置**：设置 → 提供方 → 最下面「CLI 程序与环境变量」，按 `ENGINE.md` §8 第 17 条点一遍（指定程序、清空、加变量、非法变量名被拒）。

不对时的回退：停用插件即还原原生选择器；或从本轮之前的快照恢复。

**审计做到的范围**：第一次派的 7 个宽范围审计全部因用量上限失败。后来改派 2 个窄范围的（限定文件和调用次数）都按时返回了：**模型路由**、**架构师与团队**。它们的发现我都对照两边源码核实过，处理结果见下。**还没审计的**：设置四页（框架 / 提供方 / 团队页 / 路由页的界面与 `src/settings.ts` 等的对照；本轮只给提供方页加了「CLI 程序与环境变量」，没有回头审计四页）、看板与审批、worker / 任务 / 工作树 / 审批的后端语义、整体重构方案。

**审计确认、但没做的**：§7 原来列的 1–7 条（路由打分、模型分级、候选过滤、失败后升级、主导指导的全局默认、单智能体、命名团队）在 2026-11-25 都做完了（§4.7、§4.8）；弹层、选择器和设置里的模型路由页的界面也做完了（§4.7、§4.10）。剩下：

1. 架构师的“review settled workers”轮：带宿主会话身份的 `wait:false` 持久 worker 已接入后台结算。独立架构师重开后可恢复批次，内嵌领队随 DSH 会话恢复并通过原生消息日志去重。两种恢复均用真实 Claude 与 Kilo 验证，内嵌领队集成使用真实 DSH Session 和替身 Agent。子任务工具已按父 worker 和运行身份绑定，支持逐文件范围、后台调度、替代任务、跨 CLI 切换共享预算及自动模型升级。直接启动的持久 worker 也已通过真实 Kilo 接手和续接验证。紧急消息已验证真实 Codex 与 Claude 持久 worker 的原生插话和回执，以及等待中的独立 Claude 架构师收到紧急消息后协调和审查。内嵌领队的正式桌面恢复已验收，见 [ENGINE.md §8.2](./ENGINE.md#82-桌面验收记录)。
2. 其余见 `ENGINE.md` §7：**给其他 harness 挂宿主的工具**（剩下最大的一项）、Pi 工具桥连宿主工具、命名连接、Codex 的 `/compact` / `/review` / 每任务设置 / goal 界面控制 / 子线程、分步、ZCode 的环境事实、路由里没照搬的 `by_default`、提问和图片与原版的出入。**对话中途插话已经在 2026-11-26 做完了**（`ENGINE.md` §3.2、§9）。

选择器里还差原版的（读过源码、未实现）：

- 命名连接（connections）：原版是同一提供方下的多套凭据。DSH 的会话模型目录没有这一层，各账号本来就是各自的分组（如「DeepSeek 账号」「9op」），所以没有再做。

已经做完的：键盘（Tab 循环、打字进搜索框、方向键 / Home / End / Enter、在面板任何地方打字都进搜索框）、带滑块的分段强度控件（默认档圆点、每档说明、点一下立即保存、方向键换档）、团队行（堆叠的标记 + “主控 · N 个模型”）、侧栏底部的渐隐。

实看时注意到、但没对照原版所以没动的：

- 看板卡片底部框架名被截得很短（“OpenC…”），工作树名也截断。
- 设置「智能体框架」第一行（Claude Code）有高亮底色，不确定是不是有意的。
- 提供方页每一行都带一整条能力标签，密度很高；不确定原版是否这样。
- 「主导指导」这个译法没有对照原版文案。

看板项目筛选已接入宿主工作区，支持按名称和路径搜索、按项目展示各列数量和创建任务。任务详情支持编辑标题和描述，运行时禁用。新建和编辑描述支持输入 `@` 提及项目或工作树文件。看板已支持自定义首条消息、空闲时回复和运行中按序排队。看板也支持当前回合插话、队列编辑、拖动或按钮排序及立即发送。GitHub 已接入开放 Issue 导入与未开始任务同步。看板任务也可关联同仓库已有的 Pull Request。看板按项目自动刷新 Issue 与 PR 状态。看板也支持在确认后推送并创建同仓库 PR。真实 GitHub 登录和写入、跨仓库 fork、原生 Agent Teams roster 注册以及 DSH 外壳（侧栏、Changes inspector、终端）仍需单独核对。后台 worker 审查的后续进展见上条。

## 8. 建议的下一步

1. 先补齐 [ENGINE.md §8.2](./ENGINE.md#82-桌面验收记录) 仍需桌面实测的项目。内嵌领队的关闭、恢复、审查去重及追问已在正式桌面验证。正式 Windows 入口已复验插件模型目录、非终端启动的 CLI 检测，以及真实 Claude 对话和完整退出后重开的原生续接。正式 Electron 的插件看板已走通真实 Claude 与 Kilo worker 的派单、原生续接与结算，并复验了 Kilo worker 中断重启后的状态及主动续接。正式桌面已验证宿主默认路由、从 `/model` 选择 DeepSeek ACP、换到 Claude 后移交历史，以及 Claude 停止时退出 Windows 进程树。正式桌面也已验证切换到已保存的外部领队、单智能体保留名单和续接中实时修改主导指导。此前独立 DSH Electron 已完成 Claude 审批和附件交互。
2. §0.5 保留原工作顺序。宿主工具、Pi 工具桥、命名连接及 Codex 原生命令的最新覆盖与供应商凭据缺口，以 [ENGINE.md §8.1](./ENGINE.md#81-验证状态) 和 [§9](./ENGINE.md#9-2026-11-26-本轮验证) 为准。
3. 派子智能体的经验：**每个限定文件和调用次数、各写各的新文件、只给契约文档和要读的 Rust 文件，并让它们报告“集成方要做的事”**。这一轮这样派出去的 6 个都交付了（第一批 4 个同时跑，有两个各停了 15 分钟以上，很慢但没有死）；更早一次 7 个宽范围的审计全因用量额度失败。它们的产出要对照 Rust 抽查——它们一共指出了我这边代码里的 4 个真实缺陷（环境变量丢失、审批说明不显示、EPIPE 崩溃、异常被吞），并纠正了我任务说明里的一处错误前提（原版不处理 `fs/*`、`terminal/*`）。2026-11-25 12:57 起子智能体的 5 小时额度用尽（16:31 起周额度也用尽，预计 11-26 11:17 恢复），之后的工作都是主会话自己做的；用之前先试一个小的，看额度是否真的恢复。
4. 每发现一处差距：先读两边源码，改，补测试，开预览看一眼。**单元测试全过不等于在浏览器里能用**：§4.10 的三处选择器问题都是预览里实测出来的；本轮设置面板的文案/排序问题也是预览里看出来的。
5. 重构（去重、拆分 `client/client.js`）放在对齐之后做，每一步都要 `npm test` + `npm run check` 通过。
6. 本轮已 `npm pack` 重打过安装包（102 个文件）；以后改了 `src/`、`client/`、`docs/` 或 `README.md`，收尾时再打一次。

正式桌面已验证 Claude、OpenCode ACP、Pi RPC 和 Codex app-server 命令审批的拒绝与允许一次。Claude 快照重放去重及各 CLI 的审批日志与文件核对，见 [ENGINE.md §8.2](./ENGINE.md#82-桌面验收记录) 第 9 项和 §9。

看板 PR 详情已接入概览、提交和文件。关联或创建成功后自动打开，任务工具栏可重开。详情从任务已保存的 PR 和工作树解析仓库，首次展开文件时才读取补丁，切换文件复用补丁。合并支持三种策略，取消关联保留任务与 Issue。正文、评论和审查通过插件解析 Markdown，图片显示为链接。安装包声明了 Markdown 运行时依赖，手动链接且缺依赖的旧配置使用纯文本回退。干净签出的测试依赖准备见 README。

看板在后台回合成功后可从当前智能体输出识别 PR。实际工作目录须与登记项目或活动工作树一致，并按原版的源分支或创建时间判断。保留现有开放 PR 及草稿，异步查询期间手动链接或变更目录时丢弃旧结果。

看板已接入当前项目的 GitHub Actions。可按事件和 PR 筛选、搜索及查看每个 PR 或分支的最新运行，按需读取作业、步骤和产物元数据。作业支持 Markdown 摘要，可回看最近五次历史尝试。部分查询失败会保留已读结果。失败运行和工作流检查可生成项目任务草稿，可选择智能体、审批和工作树，确认后按普通任务流程启动。取消草稿返回原筛选与详情。

Issue 入口新增讨论与解决。讨论保存为待处理，解决提交后按任务审批启动。两者保存经仓库核对的 Issue 关联，已有任务直接打开，批量同步不会覆盖这些自定义描述。

PR 详情新增讨论、审查、失败检查修复和审查意见处理。讨论任务保存后待处理，其他草稿经确认后走原任务启动与审批流程。同项目的同一 PR 与同一操作复用已有任务。修复提示默认在本地验证，远端改动需要另行确认。

项目级 PR 列表支持开放 PR 搜索、详情、按 PR 打开 Actions 和直接发起关联任务。项目入口和已有任务入口共用去重，现有 PR 关联上的显式合并入口继续可用。

Actions 已可在 GitHub 缺少 PR 关联时匹配 fork 的开放 PR。只补齐 PR 事件，使用来源仓库、分支和 SHA 区分同名分支，保留明确关联。附加查询失败时仍返回运行列表。

看板 PR 创建已支持从配置了推送远程的 fork 向直接上游发起。预检列出经核对的目标仓库及上游分支。提交固定 SHA 后才创建上游 PR，同源同目标的开放 PR 会复用。已关联上游 PR 的详情和状态刷新仍按验证过的仓库关系读取。

任务详情的工作区更改面板支持分层补丁、暂存、取消暂存及本地提交。看板项目和任务终端使用宿主 subprocess 服务的 `spawnTerminal` 和 xterm。看板项目终端在已登记项目根目录运行，任务终端可绑定受管工作树，收起面板保留进程，关闭标签页、撤销绑定或卸载插件时清理。项目根目录、受管工作树和任务各自隔离。尝试关闭活动或无法确认状态的终端时，界面提供收起保留和确认关闭两种操作。项目和任务都可直接运行当前检出的 `pandacode-run.sh`，复用运行标签，并按脚本声明打开预览。已安装的实验性 Agent Teams 能读取原生名单并创建由 DSH 管理的子会话，尚无接口可把现有外部 CLI worker 注册为同一个原生成员。

任务启动后绑定原工作树。隔离安装版使用两个真实工作树和 Codex，验证旧状态错绑后暂停队列，恢复正确绑定后才向原线程发送一次。

Copilot 桌面验收轮的全量基线为 `npm test` **1,998 项，1,995 通过、0 失败、3 跳过**，`npm run check` **240 个文件**通过。规则部署轮的全量结果见 §0.0。
