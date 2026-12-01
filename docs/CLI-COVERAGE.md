# CLI 覆盖矩阵

状态快照：2026-11-30；原生命令与上游边界补充：2026-12-02。此页把插件源码声明、桌面探测、已保存团队名单、原生能力和验证方式分开记录；“代码映射”不等同于真实 CLI 行为已实测。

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

## 原生命令（斜杠命令）

状态快照：2026-12-02。本节只回答“`/name args` 怎样到达 CLI、字节是否被改写”，不回答“某个真实版本和账号是否接受它”。**矩阵行本身的证据仍停在【代码】/【替身】：没有为这些行启动、登录或操作真实 CLI，所以没有【实机】行。** 2026-12-02 另有一轮真实跑测，只把四个 CLI 的边界以【实测】/【上游边界】补在表后，不升级整行结论。真实验收仍须逐个 CLI 登录后按其版本重跑，不能把本节当成实机通过。

- **【代码】**：静态阅读可复核，给 `src/文件.js:行`。
- **【替身】**：单测用 fake RPC / 假进程逐字节比对请求，给 `test/文件.test.mjs:行`。
- **【实机】**：矩阵行为空。历史实机记录只能在 [ENGINE §9](./ENGINE.md#9-2026-11-26-本轮验证) 按原日期引用，不代表本轮。
- **【实测】**：2026-12-02 真实启动 CLI 得到的进程结果、协议帧或错误首行；只覆盖当次入口和版本，详见 [live-native-commands](./live-native-commands.md)。
- **【上游边界】**：对端 CLI/服务端/Windows 行为，DSH 不能修正，只能显式报错或选择不降级。

20 个可运行 CLI 的通道分成四类：**app-server RPC**（只有 Codex 的三个命令）、**原生 prompt**（ACP 的 11 个、Claude 系列、Pi/omp、ZCode）、**结构化 skill**（Muse）、**文本技能标记**（DeepSeek）。Harbor 无 adapter，不适用。ACP 适配项共 12 个（`src/acp-harnesses.js:812-941`）：它们都没有命令专用 RPC；其中 11 个把 `/name args` 作为单条 `session/prompt` 文本发送，`deepseek` 是刻意的第 12 个例外。`glm`/`mimo` 复用 Claude Code 的 stream-json（`src/claude-family.js:35`、`src/harness-drivers.js:85-94`），不是 ACP；`zcode` 走 app-server，也不在 ACP 12 个内。

| CLI（catalog ID） | 命令通道 | 是否逐字保真 | 证据等级 | 已知边界 |
| --- | --- | --- | --- | --- |
| Claude Code (`claude`) | 原生 prompt（stream-json `type:'user'` 消息） | 驱动层逐字；引擎只把命令名与参数间的连续空白规范为一个空格 | 【代码】`src/claude-driver.js:585-587`、`src/engine.js:2997-2999`、`src/slash-catalog.js:71-83`；【替身】`test/claude-driver.test.mjs:874-887`、`test/engine.test.mjs:1186-1227` | 26 个本地/终端命令在启动 CLI 前被拦，不到 CLI；改用 `/console /名` 或桌面控件；`mcp__` 提示须本次连接公布；`commands_changed` 只刷新菜单（`src/claude-driver.js:855-866`） |
| Codex (`codex`) | app-server RPC：`/compact`→`thread/compact/start`、`/review`→`review/start`、`/goal`→`thread/goal` 的 get/clear/set；其他 `/x` 仅原生 prompt 文本 | 否：命令名精确；`/compact` 无参数，`/review`/`/goal` 参数按 RPC 语义解析；其他 `/x` 作为模型文本进 `turn/start.input`（可能带 briefing/历史包装） | 【代码】`src/codex-appserver-driver.js:725-735`、`src/codex-appserver-driver.js:1668-1686`、`src/engine.js:2905-2914`；【替身】`test/codex-appserver-driver.test.mjs:1730-1742`、`test/codex-appserver-driver.test.mjs:1744-1774`、`test/engine.test.mjs:1452-1494` | 运行中发这三个命令改为挂起下一回合，且不与其他消息合并（`src/codex-appserver-driver.js:855-868`、`src/codex-appserver-driver.js:913-923`）；其他 `/x` 只是模型文本；`/compact` 参数与截图附件被拒（`src/codex-appserver-driver.js:725-735`） |
| Kimi Code (`kimi`) | 原生 prompt（单条 `session/prompt` 文本） | 正文逐字；命令名与参数间空白规范为一个空格 | 【代码】`src/acp-driver.js:1540-1541`、`src/slash-catalog.js:188-191`、`src/engine.js:3018-3021`；【替身】`test/acp-driver.test.mjs:1606-1637`、`test/acp-driver.test.mjs:1677-1730`、`test/model-discovery.test.mjs:1895-1903` | 无命令 RPC；目录按会话合并（空帧不抹、重复帧幂等）；未公布的原生终端名走 `/console`；只读前缀回退会拒绝斜杠（`src/acp-driver.js:1532`）；附件命令被拒（`src/engine.js:3041-3043`） |
| MiniMax Code (`minimax`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP；正文逐字，分隔空白规范 | 【代码】`src/model-discovery.js:877`、`src/model-discovery.js:2247-2249`、`src/acp-driver.js:1195-1210`；【替身】`test/model-discovery.test.mjs:1807-1865`、`test/model-discovery.test.mjs:1866-1884`、`test/acp-driver.test.mjs:1677-1730` | 无命令 RPC；`mcode` 公布的目录按会话合并；空帧不结束探测也不抹目录；没有目录时按探测失败处理，不缓存成长期空菜单 |
| OpenCode (`opencode`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/acp-driver.js:41-44`、`src/acp-driver.js:1195-1210`；【替身】`test/acp-driver.test.mjs:1606-1637`、`test/acp-driver.test.mjs:1677-1730` | 无命令 RPC；命令只能一个文本块；会话目录更新按帧合并；本会话已公布目录且明确不含该名字时，驱动仍按过期命令拒绝（`src/acp-driver.js:1525-1528`） |
| GLM Coding Plan (`glm`) | 原生 prompt（同 Claude Code 的 stream-json） | 同 `claude`：驱动层逐字，引擎只规范分隔空白 | 【代码】`src/claude-family.js:35`、`src/harness-drivers.js:85-94`、`src/claude-driver.js:585-587`；【替身】`test/claude-driver.test.mjs:874-887`（替身跑的是同一 Claude 驱动，不是 GLM 实进程） | 同 Claude：26 个本地/终端命令由 DSH 拦下；`glm` 只换端点和凭据，不改变命令通道 |
| Antigravity (`antigravity`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/slash-catalog.js:215-240`、`src/engine.js:3041`；【替身】`test/acp-driver.test.mjs:1677-1730` | 无命令 RPC；普通技能命令可带图片，文件必须单独发；maintenance 命令连图片也要单独发；目录空帧不抹 |
| Grok Build (`grok`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/slash-catalog.js:199-212`、`src/acp-driver.js:1530-1532`；【替身】`test/acp-driver.test.mjs:1732-1754`、`test/acp-driver.test.mjs:1756-1797` | `/always-approve` 是桌面权限动作，不按普通命令发（`src/slash-catalog.js:203-207`、`src/engine.js:2993-2995`）；不带参数的 `/context`、`/session-info` 只读诊断可绕过 plan 前缀；无命令 RPC |
| MiMo Token Plan (`mimo`) | 原生 prompt（同 Claude Code 的 stream-json） | 同 `claude` | 【代码】`src/claude-family.js:35`、`src/harness-drivers.js:85-94`、`src/claude-driver.js:585-587`；【替身】`test/claude-driver.test.mjs:874-887`（替身跑的是同一 Claude 驱动，不是 MiMo 实进程） | 同 Claude：26 个本地/终端命令由 DSH 拦下；`mimo` 只换端点和凭据，不改变命令通道 |
| Pi (`pi`) | 原生 prompt（RPC `prompt.message`） | 驱动层逐字（含制表、换行、图片）；引擎只规范分隔空白 | 【代码】`src/pi-rpc-driver.js:408-414`、`src/slash-catalog.js:50-68`；【替身】`test/pi-rpc-driver.test.mjs:419-437`、`test/pi-rpc-driver.test.mjs:439-466` | 无命令 RPC；prompt/skill/extension 源；steer 接受 `/` 并由 Pi 自行展开；扩展命令被 Pi 拒绝时留到下一回合；图片随提示 |
| DeepSeek (`deepseek`，实现别名 `dsh`) | 文本技能标记（扫描整段提示，不是 ACP 斜杠通道） | 技能名与参数不改写；整段提示还带团队指引/历史，旧技能引用会被转义 | 【代码】`src/engine.js:190-196`、`src/engine.js:2894-2896`、`src/engine.js:3221-3227`、`src/deepseek-skills.js:8-11`、`src/deepseek-skills.js:82-121`；【替身】`test/engine.test.mjs:1271-1323`、`test/engine.test.mjs:1629-1664`、`test/model-discovery.test.mjs:1886-1893` | 四条理由见下；只认固定技能根目录的 `SKILL.md`；补全只列小写连字符名；附件与技能同请求；不做 ACP 命令目录探测 |
| Command Code (`commandcode`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP；参数必须单行，换行被拒 | 【代码】`src/acp-driver.js:1540-1541`、`src/engine.js:3046-3048`；【替身】`test/acp-driver.test.mjs:1677-1730`、`test/engine.test.mjs:1229-1269` | 无命令 RPC；多行参数在引擎前报错；附件需单独发 |
| Cline (`cline`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/acp-driver.js:41-44`、`src/model-discovery.js:2563-2575`；【替身】`test/acp-driver.test.mjs:1677-1730` | 无命令 RPC；CLI 可能不公布目录，`/x` 仍以单个文本提示透传；不要在目录外合成候选；附件规则同 ACP |
| Kilo Code (`kilo`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/acp-driver.js:1195-1210`、`src/slash-catalog.js:215-240`；【替身】`test/acp-driver.test.mjs:1606-1637`、`test/acp-driver.test.mjs:1677-1730` | 无命令 RPC；目录按会话合并；附件和 maintenance 命令在斜杠路径被拒；只读前缀回退拒绝斜杠 |
| Oh My Pi (`omp`) | 原生 prompt（RPC `prompt.message`） | 驱动层逐字；引擎只规范分隔空白 | 【代码】`src/pi-rpc-driver.js:348-356`、`src/pi-rpc-driver.js:408-414`、`src/slash-catalog.js:50-68`；【替身】`test/pi-rpc-driver.test.mjs:419-437`、`test/pi-rpc-driver.test.mjs:439-466`、`test/pi-rpc-driver.test.mjs:527-550` | 无命令 RPC；prompt/builtin/skill/extension/file/custom/mcp_prompt 源可用；steer 中的 `/` 被拒绝并留给独立回合（`src/pi-rpc-driver.js:353-356`） |
| GitHub Copilot CLI (`github-copilot`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/slash-catalog.js:197-207`、`src/slash-catalog.js:215-240`、`src/acp-driver.js:1540`；【替身】`test/acp-driver.test.mjs:1732-1754`、`test/acp-driver.test.mjs:1756-1797`、`test/acp-driver.test.mjs:1825-1834` | `/allow-all`、`/permissions`、`/autopilot`、`/add-dir`、`/sandbox`、`/reset-allowed-tools` 属桌面权限动作，不当普通命令发；只保留技能、上下文、用量和压缩命令 |
| Muse Code (`muse`) | 结构化 skill：`turn/start.input` 中的 `{ type:'skill', selector, arguments }` | 参数内容逐字（结构化字段，不拼文本；只做首尾 trim） | 【代码】`src/muse-driver.js:784-815`、`src/muse-driver.js:1492-1504`；【替身】`test/muse-driver.test.mjs:1094-1107`、`test/muse-driver.test.mjs:1288-1312` | 不是文本命令；选择器须在本次 `skill/list`；`turn/steer` 只有 text，命令 steer 被拒绝并留在队列；图片可随 skill |
| Devin CLI (`devin`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/acp-harnesses.js:896-907`、`src/acp-driver.js:866-907`；【替身】`test/acp-driver.test.mjs:1639-1675`、`test/acp-driver.test.mjs:1677-1730` | 无命令 RPC；`login`、`logout`、`ask`、`plan`、`code`、`bypass`、`normal` 及别名被隐藏，不当普通命令发；模式走会话 mode |
| ZCode (`zcode`) | 原生 prompt（app-server `session/send.content`） | 驱动层逐字；引擎只规范分隔空白 | 【代码】`src/zcode-driver.js:871-880`、`src/engine.js:2894-2896`、`src/engine.js:3007-3015`；【替身】`test/zcode-driver.test.mjs:1099-1112`、`test/engine.test.mjs:1122-1184` | 服务端 custom command resolver 解析 `content`；CLI 不发布命令目录，批量夹带直接报“请单独发送”；TUI-only builtin（如 `/model`）没有 app-server 通道；团队指引不能与命令同请求 |
| Hermes Agent (`hermes`) | 原生 prompt（单条 `session/prompt` 文本） | 同 ACP | 【代码】`src/slash-catalog.js:200-212`、`src/acp-driver.js:1530-1532`；【替身】`test/acp-driver.test.mjs:1677-1730`、`test/acp-driver.test.mjs:1732-1754` | 无命令 RPC；本地诊断 `help`、`tools`、`context`、`usage`、`status`、`version` 和 `compress` 才保留；只读诊断需当前会话声明，单条发送 |
| Harbor Agent (`harbor`) | 不适用 | 不适用 | 【代码】`src/catalog.js:254-257`、`src/catalog.js:641-651`（`adapter: null`） | 无 adapter，不能派工；没有可发送的命令通道 |

**真实失败模式（表下补充，2026-12-02；不新增列，保持上表 5 列结构）**

- **Claude Code (`claude`)**：`/context` 这类由 CLI 本地执行的命令，帧内 usage 全 0、`total_cost_usd` 是会话累计，不能当单命令成本。DSH 以前会把它渲染成全 0 账户（伪造）；现已改为 `usage: null` + 可读提示，并保留回复文本。失败模式在用量归属，不在命令通道。【实测】【代码】
- **OpenCode (`opencode`)**：`/help`、`/compact` 不在服务端 `session/new` 公布的 9 项里，驱动按“当前会话不再提供”拒绝；这是服务端目录边界，不是 DSH 过滤。`opencode models` 与 ACP `session/new` 的 43 个模型 id 已一致，历史 `opencode/beam-free` 是陈旧行。【实测】
- **DeepSeek (`deepseek`，`dsh`)**：真实失败两类，均为上游/环境边界：(a) 仓库 cwd 下 dsh 的 Windows 沙箱无法设置写授权（`SetNamedSecurityInfoW Win32 5 grantWrite`），spawn 前即失败；(b) hub 选中 `ds` provider 但缺 `DS_API_KEY` 时，`session/prompt` 返回 no credential。干净临时 workspace 下裸 `dsh --profile headless "Reply with exactly: PONG"` 返回 `PONG`、exit 0；不是 DSH 丢环境变量，也不是 `%SystemRoot%` 展开 bug。【实测】【上游边界】
- **ZCode (`zcode`)**：0.18.0 没有 native CLI exe，只有桌面 `ZCode.exe` 与 `resources\glm\zcode.cjs`；`.cmd` shim 被 `launch.js` 的 `NPM_PACKAGES` 缺失分支拒绝（`src/launch.js:580-582`），不是 `SHELL_HOSTS`（`src/launch.js:596`）。`plan` 服务端接受但不应用（`session/create{mode:plan}` 返回 `build`），read-only 是硬边界；驱动现在给明确错误，不静默降级为 workspace-write（`src/zcode-driver.js:88`、`src/zcode-driver.js:959-962`）。【实测】【代码】【上游边界】

### 已确认的上游边界（2026-12-02）

以下四条只覆盖当次入口、版本和目录，不外推到其他 CLI、账号或安装形态。证据等级用【实测】（真实进程/协议帧）、【代码】（仓库静态路径）、【上游边界】（对端 CLI/服务端/Windows 行为，DSH 不能修正）。

1. **dsh（`deepseek`）：不是 DSH 丢环境变量，也不是 `%SystemRoot%` 展开 bug。**【实测】【上游边界】
   - 干净临时 workspace 下，裸 `dsh --profile headless "Reply with exactly: PONG"` 返回 `PONG`、exit 0。
   - hub 的 ACP 启动 env 里 `SystemRoot`、`WINDIR`、`ComSpec`、`PATHEXT`、`Path` 均存在且为真值；`resolvePwshPath` 能解析出 `powershell.exe`。【实测】
   - 失败 (a)：仓库 cwd 下 dsh 的 Windows 沙箱无法设置写授权，报 `SetNamedSecurityInfoW Win32 5 grantWrite`，在 spawn 前失败。
   - 失败 (b)：hub 选中 `ds` provider 但缺 `DS_API_KEY` 时，`session/prompt` 返回 no credential。
2. **ZCode 0.18.0：没有 native CLI exe，read-only 是硬边界。**【实测】【代码】【上游边界】
   - 安装产物只有桌面 `ZCode.exe` 和 `resources\glm\zcode.cjs`，没有 native CLI exe。
   - `.cmd` shim 被 `launch.js` 的 `NPM_PACKAGES` 缺失分支拒绝（`src/launch.js:580-582`），不是 `SHELL_HOSTS` 分支（`src/launch.js:596`）。
   - `plan` 服务端接受但不应用：`session/create{mode:plan}` 返回的当前 mode 仍是 `build`，所以 read-only 不可用（`src/zcode-driver.js:959-962`）。驱动现在给明确错误，不静默降级为 workspace-write（`src/zcode-driver.js:88`）。
3. **OpenCode：模型目录已对齐，`/help`、`/compact` 的缺口在服务端。**【实测】
   - `opencode models` 与 ACP `session/new` 的 43 个 id 一致；发现层做会话核对，并把 `opencode/x ⇄ opencode-go/x` 映射为同一模型（`src/model-discovery.js:1479-1503`）。
   - 历史 `opencode/beam-free` 是陈旧行，不再作为当前结论。
   - `/help`、`/compact` 不在服务端公布的 9 项里；拒绝来自服务端目录，不是 DSH 过滤。
4. **Claude：`/context` 这类由 CLI 本地执行的命令没有可归属的真实 token usage。**【实测】【上游边界】
   - 帧里 usage 全 0，`total_cost_usd` 是会话累计值，不能当单命令成本。
   - DSH 以前会把这个全 0 帧渲染成“全 0 账户”（伪造）；现在改为 `usage: null` + 可读提示，回复文本保留（`src/claude-driver.js:825-842`）。【代码】

### Codex：三个 RPC，以及“命令单独成次”

`codexSlashCommand` 只认 `/compact`、`/review`、`/goal` 三个拼写（`src/codex-appserver-driver.js:725-728`）。`codexPrompt` 对 `/compact` 写 `thread/compact/start`，对 `/review` 写 `review/start`（参数作为 custom instructions，无参数则审查未提交改动），对 `/goal` 调 `goalOperation` 的 `thread/goal` get/clear/set（`src/codex-appserver-driver.js:1668-1686`、`src/codex-appserver-driver.js:737-750`）。其他 `/x` 不匹配，走普通 `turn/start` 文本。

运行中的 steer 若以这三个命令开头，不交给 `turn/steer`，而是记为 `next-turn` 挂起（`src/codex-appserver-driver.js:913-923`）。下一回合边界只把命令前的一段文本作为一批；命令自己单独一批，命令之后的文本再等下一次边界（`src/codex-appserver-driver.js:855-868`）。因此 `/review` 不会把同批后续文字吞成 review instructions，Command Code 式“多行参数合并”也不会发生在这里。

### Claude：26 个本地/终端命令为什么到不了 CLI

`src/slash-catalog.js:71-83` 列出 26 个名字：`help`、`exit`、`quit`、`color`、`focus`、`statusline`、`reload-plugins`、`doctor`、`checkup`、`clear`、`reset`、`new`、`model`、`permissions`、`config`、`settings`、`theme`、`resume`、`rename`、`btw`、`copy`、`pwd`、`diff`、`console`、`__remote-workflow`、`workflow-launch-exec`。它们是终端或桌面状态动作，不是对话内容；Claude 的 stream-json 输入只会把它们当成用户文本。宿主已注册的同名命令更早执行；未注册或直接进入引擎时，DSH 在启动 CLI 前用 `isClaudeLocalSlash` 拦下并返回“此命令由桌面控件或 Claude Code 终端处理”（`src/engine.js:2997-2999`），不会静默地让模型回答 `/model`。

怎么用：终端类命令走宿主 `/console /命令`（`/console` 本身也是宿主命令，先于引擎执行；终端入口要求没有额外启动参数，`src/engine.js:3892-3896`）；模型、权限、主题等用桌面控件。`mcp__...` 提示只有在本次命名连接公布时才可发送，否则引擎要求重新选择（`src/engine.js:3001-3002`、`src/engine.js:3023-3025`）。单测覆盖了 `focus`、`model`、`clear`、`help` 四个代表名和“CLI 未启动”（`test/engine.test.mjs:1215-1221`）；26 个名字的集合是静态代码证据，不是 26 次实机。

### ACP：12 个适配项，11 个斜杠通道

`ACP_LAUNCH` 的 12 个键是 `opencode`、`antigravity`、`grok`、`deepseek`、`commandcode`、`cline`、`kilo`、`github-copilot`、`devin`、`hermes`、`kimi`、`minimax`（`src/acp-harnesses.js:812-941`；`test/engine.test.mjs:1271-1323` 逐键断言）。引擎和命令探测都从这张表派生集合，并排除 `deepseek`（`src/engine.js:190-196`、`src/model-discovery.js:877`），新增 ACP 项不会悄悄漏掉斜杠通道。

这 12 个都没有命令专用 RPC。对其中 11 个，命令是 `session/prompt` 的**一个文本块**（`src/acp-driver.js:41-44`、`src/acp-driver.js:1540-1541`；`test/acp-driver.test.mjs:1677-1730` 对 12 个 harness 都断言一次 `session/prompt`，其中 `deepseek` 这一项只证明驱动能原样发送，不代表引擎实际走该通道）。主题、模型切换这类桌面动作不会进文本；Copilot 的 `/allow-all`、`/permissions`、`/autopilot`、`/add-dir`、`/sandbox`、`/reset-allowed-tools` 与 Grok 的 `/always-approve` 被当作权限动作，在引擎和驱动两层都拦下（`src/slash-catalog.js:197-207`、`src/engine.js:2993-2995`、`src/acp-driver.js:1540`；`test/acp-driver.test.mjs:1732-1754`、`test/acp-driver.test.mjs:1825-1834`）。

目录不是“覆盖式快照”。驱动按会话合并 `available_commands_update`：空帧直接忽略，重复帧只保留首次位置、必要时更新描述，不会把已公布的命令擦掉（`src/acp-driver.js:866-907`、`src/acp-driver.js:1195-1210`；`test/acp-driver.test.mjs:1606-1637`）。探测侧同样忽略空帧并合并早到的目录（`src/model-discovery.js:2460-2483`、`src/model-discovery.js:2563-2575`；`test/model-discovery.test.mjs:1840-1865`）。

边界有两层：目录缺失或读取失败时，引擎仍把开头 `/name` 当作 CLI 原生命令透传（`src/engine.js:3027-3058`；`test/engine.test.mjs:1399-1450`）；但若本会话已经公布过目录、且明确没有这个名字，ACP 驱动会按“过期命令”拒绝（`src/acp-driver.js:1525-1528`；`test/acp-driver.test.mjs:1799-1823`）。只读模式依赖提示前缀时，斜杠路径也会在发送前拒绝（`src/acp-driver.js:1532`）。除 Antigravity 的图片外，ACP 斜杠命令带附件会被要求单独发送（`src/engine.js:3041-3043`）。

### DeepSeek：故意不并入 ACP 斜杠通道

DeepSeek 也经 ACP 启动，但原生机制是**扫描整段提示里的技能标记**，不是 ACP 命令目录。`deepseek` 被排除在 `ACP_SLASH_HARNESSES` 之外（`src/engine.js:190-196`），`nativePromptHarness` 不含它（`src/engine.js:2894-2896`），发送时走 `enginePrompt` 而不是 `slashPrompt`（`src/engine.js:3221-3227`）。四条理由：

1. **技能校验**：可调用技能来自固定根目录下的 `SKILL.md` 元数据，补全名还要匹配小写连字符规则；补全读这份扫描结果，发送后由 CLI 再扫同一段提示（`src/deepseek-skills.js:82-121`、`src/engine.js:3835`）。再建一份 ACP 命令目录会形成第二套真相。
2. **附件同发**：技能标记只是提示文本，PNG 等图片作为同一个 `session/prompt` 的 content 块随行（`src/acp-driver.js:1509-1517`）。若并入 ACP 斜杠路径，带附件的命令会被判为 text-only 并要求拆开（`src/engine.js:3041-3043`）。
3. **团队指引**：团队 briefing 拼在同一段提示里（`src/engine.js:802-826`、`src/engine.js:3221-3227`）；DeepSeek 扫描整段文本，标记仍然生效。单行斜杠通道没有给 DeepSeek 的旁路指令通道。
4. **只读前缀**：计划模式的前缀也拼在文本前（`src/acp-driver.js:1513-1515`）；ACP 斜杠路径明确拒绝依赖提示前缀的只读模式（`src/acp-driver.js:1532`）。技能文本标记可以与前缀共存而不被改写。

旧技能引用会被转义（`src/deepseek-skills.js:8-11`；`src/engine.js:810`、`src/engine.js:815`、`src/engine.js:818`），所以历史记录里的 `/old-skill` 不会重新触发技能。`test/engine.test.mjs:1629-1664` 用临时技能目录验证“显式新文本触发、历史旧引用不触发”；本轮没有真实 DeepSeek 账号参与。

### Pi / omp、Muse、ZCode 的驱动差异

- **Pi / omp**：`prompt.message` 原样携带整段命令（`src/pi-rpc-driver.js:408-414`；`test/pi-rpc-driver.test.mjs:419-437`）。Pi 的完成目录保留 `prompt`、`skill`、`extension`；omp 另收 `builtin`、`file`、`custom`、`mcp_prompt` 及别名（`src/slash-catalog.js:50-68`）。omp 的 `steer` 绕过 builtin/custom 分派，所以开头 `/` 被拒绝并留在队列，等独立回合的 `prompt` 执行（`src/pi-rpc-driver.js:353-356`；`test/pi-rpc-driver.test.mjs:527-550`）；Pi 的 `steer` 自己能展开模板和技能，所以不拒。
- **Muse**：已公布技能以结构化 `turn/start.input` 的 `{ type:'skill', selector, arguments }` 发送，不降级成文本（`src/muse-driver.js:784-815`；`test/muse-driver.test.mjs:1094-1107`）。选择器必须仍在本次 `skill/list` 中，参数只做首尾 trim；`turn/steer` 只有 text，命令 steer 被拒绝并留待自己的 `turn/start`（`src/muse-driver.js:1492-1504`；`test/muse-driver.test.mjs:1288-1312`）。
- **ZCode**：app-server 的 `session/send.content` 原样承载提示，服务端 custom command resolver 从开头解析（`src/zcode-driver.js:871-880`；`test/zcode-driver.test.mjs:1099-1112`、`test/zcode-driver.test.mjs:1148-1160`）。ZCode 不发布命令目录，引擎因此不探测补全，批量夹带命令时直接报“请单独发送”（`src/engine.js:3007-3015`；`test/engine.test.mjs:1122-1184`）。TUI-only builtin（如 `/model`）没有 app-server 通道，只有服务端认识的 custom command 才可能执行；本轮只做了静态核对和替身请求，未在真实 app-server 上逐名验证。团队指引也不能和命令放进同一条 content（`src/engine.js:3193`）。

### 矩阵仍未跑实机的项

矩阵行仍停在【代码】/【替身】；2026-12-02 的真实跑测只补了上述四个 CLI 的边界，不升级整行。要升级为【实机】，至少需要逐个 CLI 登录后重跑：Codex 的三个 RPC 与运行中挂起、Claude 的 26 个拦截和 `/console`、ACP 11 个的单文本块与目录合并、DeepSeek 的技能+附件+团队指引+只读前缀、Pi/omp 的 prompt 与 steer、Muse 的 skill 块、ZCode 的 custom command。登录态、账号权限、上游版本对命令的接受度仍不在矩阵证据里；已确认的上游边界见上一小节和 [live-native-commands](./live-native-commands.md)。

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
- **2026-12-02 上游边界复核（【实测】/【上游边界】）：** dsh headless 成功与两类失败、ZCode 0.18.0 安装/plan 边界、OpenCode 43 个模型 id 对齐、Claude 由 CLI 本地执行的命令 usage 归属；证据是真实进程/协议帧，见 [live-native-commands](./live-native-commands.md)。这四项不把 20 个 CLI 的矩阵行升级为实机通过。
- **模拟/协议证据：** roster guard、持久 Worker、权限映射、Codex native-goal RPC tests，以及上述安装版 DSH 调度器交接探针；探针用真实 `Session`/projection 与已安装 GoalService/round-driver，但 runner 为 fake、且未完整启动应用。Board recovery 是隔离 Edge preview fixture，不代表已安装宿主验收。
- **未验证：** Claude Code 2.1.325 运行时是否向 DSH 当前会话广告 `/goal` 为 stream-invocable 命令，以及当前 Claude 扩展配置是否另行提供目标能力；OpenCode 1.19.6 的当前项目/会话扩展配置，以及 OpenCode v2.2.1+ 是否通过 DSH ACP 会话暴露原生目标命令或插件 RPC。OpenCode 首次方 `/goal` 的 v2.2.1 版本边界见上表；此处未据此推断本机 1.x 或当前扩展配置支持。另未验证 20 个 CLI 的真实模型回合/权限行为、逐 CLI 实际桌面状态和切换，以及当前机器未匹配项在其它安装路径或账号下是否可用。
- **明确不支持/不可用：** Harbor 没有 adapter；Antigravity Full access 的能力为 `null`，不会因检测到版本而开放。其它 `null` 原生能力保持“未知”，不改写成“不支持”。

## 证据文件

- 目录和能力：[`src/catalog.js`](../src/catalog.js)、[`src/protocol-harnesses.js`](../src/protocol-harnesses.js)、[`src/adapters.js`](../src/adapters.js)
- 派工和权限入口：[`src/tools.js`](../src/tools.js)、[`src/workers.js`](../src/workers.js)、[`src/approvals.js`](../src/approvals.js)、[`src/harness-drivers.js`](../src/harness-drivers.js)
- 目标桥接和路由：[`src/engine.js`](../src/engine.js)、[`src/codex-appserver-driver.js`](../src/codex-appserver-driver.js)、[`src/model-discovery.js`](../src/model-discovery.js)、[`src/routes.js`](../src/routes.js)
- 测试：[`roster-guard`](../test/roster-guard.test.mjs)、[`roster-worker-launch`](../test/roster-worker-launch.test.mjs)、[`adapters-permissions`](../test/adapters-permissions.test.mjs)、[`full-access-capabilities`](../test/full-access-capabilities.test.mjs)、[`full-access-dispatch`](../test/full-access-dispatch.test.mjs)、[`native-goals`](../test/native-goals.test.mjs)、[`client-load`](../test/client-load.test.mjs)
