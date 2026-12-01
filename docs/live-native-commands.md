# 真实 CLI 原生命令跑测记录

状态快照：2026-12-02（Asia/Shanghai，含同日复核更正）。本页只记录**本轮真实启动的 CLI**，不把源码、假进程或单测结论改写成“已验证”；旧归因被推翻的条目会明确标为“已更正”。

## 1. 环境与口径

- 工具：`node tools/e2e/engine-turn.mjs`。它跑的是真实 `src/engine.js`、真实 detector / runner / driver，hub state 用私有临时副本，不写真实 hub state；CLI 跑在临时工作目录。
- 机器：Windows 11，PowerShell 7，Node `v24.14.1`。每个回合 `--timeout 120`，逐 CLI 串行，没有并行跑多个 CLI。
- 关键限制：engine-turn 的 secret store 是本次新建的空文件，**只继承环境变量**，不读取 hub 已保存的密钥。因此“没配密钥”的失败不能直接归因于 CLI 未登录。
- 未登录：本轮没有 CLI 返回“未登录/需要登录”。`codex login status` 明确返回 `Logged in using ChatGPT`；claude、mcode、opencode、pi、zcode 都产出了模型回复。deepseek 在 hub 内的登录态仍未确认；当轮失败曾归因于 dsh 启动 shell，**该归因已于 2026-12-02 更正**：干净临时 workspace 下 `dsh --profile headless` 可返回 `PONG`，真实失败是仓库 cwd 的沙箱写授权和缺 `DS_API_KEY`（§4.4/§4.5）。
- 进程计数：**23 次 engine-turn 入口**（7 个 CLI × A/B 两组 = 14，另 9 次失败重试/附加拦截验证）；其中 **21 次在回合里拉起 CLI**，2 次在引擎/启动器层被拒。另有 **16 次非回合诊断 CLI 调用**：7 个 `--version`、`codex login status`、`codex exec --help`、一次 `codex exec`、`dsh --help`、`dsh --profile acp --help`、`dsh headless`、1 次 opencode ACP 目录探测、2 次 zcode shim `--version`。合计 **37 次顶层 CLI 启动**；不含 engine-turn 内部模型探测可能拉起的短进程。§4.4/§4.5 的 2026-12-02 复核不计入这组计数。
- 本页不写 API key、token、完整 profile 路径或会话工作目录。

### 版本与登录/可用性

| CLI（catalog ID） | 命令 | 实测版本 | 本轮登录/可用性 |
| --- | --- | --- | --- |
| Claude Code (`claude`) | `claude` | 2.1.325 | 可用；A 回合有模型回复 |
| Codex (`codex`) | `codex` | 0.169.1 | 已登录（`Logged in using ChatGPT`）；但后端请求超时，模型无回复 |
| DeepSeek (`deepseek`) | `dsh` | 0.2.0-rc.2 | hub 内未确认；当轮在启动阶段失败。2026-12-02 复核：干净 workspace 的 headless 可回 `PONG`，失败归于沙箱写授权/缺 `DS_API_KEY`（§4.4） |
| MiniMax Code (`minimax`) | `mcode` | 0.8.0 | 可用；A/B 都有回复 |
| OpenCode (`opencode`) | `opencode` | 1.19.6 | 可用；当轮需显式指定 `opencode-go/...` 模型；2026-12-02 复核 43 个 id 已对齐 |
| Pi (`pi`) | `pi` | 1.5.2 | 可用；A/B 都有回复 |
| ZCode (`zcode`) | `zcode` | 0.18.0 | 可用（workspace-write）；read-only 被拒（plan 未应用，硬边界）；`.cmd` 启动器需包装 |

## 2. 结果表

耗时取 engine-turn 的 `chunks:` 行（回合开始到最后一个 chunk），不是整个 node 进程的总耗时；表中秒数为对应毫秒四舍五入到 0.1s，带“总”的数值见第 3 节。证据截到 120 字以内，已脱敏。

| CLI | A 普通提问（`Reply with exactly: PONG`） | B 原生命令 | 耗时 | 证据（回复首行 / 错误首行） |
| --- | --- | --- | --- | --- |
| Claude Code | ✅ `PONG` | ✅ `/context` 原生上下文报告；`/status` ❌；`/help` 被引擎拦截 | A 5.5s；B 4.5s | A `PONG`<br>B `## Context Usage` |
| Codex | ❌ 120s 超时、无文本（两次） | ⚠️ `/compact` 已作为 RPC 发出（`contextCompaction` 工具卡），后端失败 | A 120s；B 112s | A（空）<br>B `Error running remote compact task: workspace routing discovery timed out` |
| DeepSeek | ❌ 约 6s 报错；旧归因已更正（§3.3） | ❌ `/help` 同错 | 约 6s | `deepseek: [Credential detail omitted]`；`系统找不到指定的路径。` |
| MiniMax Code | ✅ `PONG` | ✅ `/help` 原生“Available commands”列表 | A 9.8s；B 9.6s | A `PONG`<br>B `Available commands:` |
| OpenCode | ✅ `PONG`（显式模型；目录对齐见 §4.4） | ✅ `/review` 原生 review 子智能体；`/help`、`/compact` 不在服务端 9 项目录 | A 5.0s；B 22.7s | A `PONG`<br>B `**Summary of task output:** The review subagent found no reviewable code changes.` |
| Pi | ✅ `PONG` | ⚠️ `/help` 被模型当作普通消息自答，不是原生命令 | A 2.9s；B 11.7s | A `PONG`<br>B `Here's a quick overview of what I can help with in this session:` |
| ZCode | ✅ `PONG`（workspace-write） | ⚠️ `/help` 更像模型自答；bundle 的静态 help 输出格式不同 | A 5.0s；B 7.2s | A `PONG`<br>B `Here's a quick reference for working with me in this session.` |

## 3. 逐 CLI 证据

### 3.1 Claude Code（`claude` 2.1.325）

命令形状：

```text
node tools/e2e/engine-turn.mjs claude --prompt 'Reply with exactly: PONG' --sandbox read-only --timeout 120
node tools/e2e/engine-turn.mjs claude --prompt '/context' --sandbox read-only --timeout 120
```

- A：`5,468ms`，241 chunks（2 text / 233 reasoning），回复 `PONG`，`final {"kind":"stop"}`。总进程约 11.0s。
- B（成功）：`/context` 在 `4,529ms` 返回 5 chunks，回复以 `## Context Usage` 开头，正文有 `**Model:** claude-opus-5`、`**Tokens:** 17.9k / 1m (2%)` 和分类表；`final {"kind":"stop"}`。这是只有 CLI 才知道的上下文统计，不是模型复述。帧内 usage 全 0（`inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens/totalTokens/costUsd` 都是 0），`total_cost_usd` 是会话累计；见 §6.4。DSH 以前按全 0 展示（伪造），现改为 `usage: null` + 可读提示，回复文本保留。
- B（失败）：`/status` 在 `1,558ms` 返回 4 chunks，`reply` 以 `{"type":"control_response","response":{"subtype":"success","request_id":"agent-hub-init"...` 开头（看起来是初始化命令目录帧被当成文本输出，截断处已能看到 `graphify-windows` 等命令），`final` 是 `Claude Code 当前会话不再提供 /status，请重新选择命令。`（`PROVIDER_ERROR`）。也就是说，Claude 2.1.325 的 stream-json 初始化目录里没有 `/status`，驱动在发出前就拒绝了。
- 附加拦截验证：`/help` 在 `3ms` 返回，`sessionId` 为 `null`，没有启动 CLI；错误是 `此命令由桌面控件或 Claude Code 终端处理。可在 / 菜单中选择当前会话支持的命令。`（`AGENT_HUB_ENGINE_COMMAND`）。这是 26 个本地命令集合中 `help` 名字的真实样例。

### 3.2 Codex（`codex` 0.169.1）

命令形状：

```text
node tools/e2e/engine-turn.mjs codex --prompt 'Reply with exactly: PONG' --sandbox read-only --timeout 120
node tools/e2e/engine-turn.mjs codex --prompt '/compact' --sandbox read-only --timeout 120
```

- A：跑了两次，`120,017ms` 和 `120,026ms`；都只有 1 个 chunk（0 text / 0 reasoning），`reply` 为空，`final {"kind":"aborted","failure":{"message":"the turn was cancelled"}}`，`lastMessageId` 为 `null`。第一次与第二次现象一致，不是偶发启动慢。
- B：`/compact` 在 `112,144ms` 返回；输出里出现一个 `contextCompaction` 工具卡，session 日志有 `tool/call` / `tool/result`，证明这条命令被识别为 Codex 的原生 RPC，而不是当模型文本发送。随后 `final` 报错，首行是 `Error running remote compact task: workspace routing discovery timed out`；详情里还有 `chatgpt.com/backend-api/ps/mcp` transport closed、`failed to refresh available models: request timed out`。
- 诊断：`codex login status` 返回 `Logged in using ChatGPT`；直接 `codex exec -s read-only 'Reply with exactly: PONG'` 在 180s 内没有任何输出（已终止）。所以这轮 Codex 的“无回复”不是 engine-turn 独有，后端网络/工作区路由在这台机器上不可用。

### 3.3 DeepSeek（`deepseek` / `dsh` 0.2.0-rc.2）

命令形状：

```text
node tools/e2e/engine-turn.mjs deepseek --prompt 'Reply with exactly: PONG' --sandbox read-only --timeout 120
node tools/e2e/engine-turn.mjs deepseek --prompt '/help' --sandbox read-only --timeout 120
```

- A：`5,994ms`，1 个 chunk，`reply` 为空；错误首行 `deepseek: [Credential detail omitted]`，Details 是 `系统找不到指定的路径。`（原始日志把中文按 GBK 误解码成乱码，这里按原意还原；不是插件输出的中文）。再用 `--sandbox workspace-write` 重跑一次，`6,042ms`，错误完全相同。
- B：`/help` 在 `5,966ms` 返回同样的错误。命令没有被执行，也没有模型文本。
- 诊断：`dsh --profile acp --help` 正常（ACP profile 存在）；直接 `dsh headless 'Reply with exactly: PONG'` 失败，错误是 `Error: spawn %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe ENOENT`（实际系统目录以 `%SystemRoot%` 代）。这个 powershell.exe 在文件系统里存在，也能从 PowerShell 手动运行，但 dsh 的 spawn 失败。因此失败点在 dsh 启动 shell，早于模型/鉴权（旧结论，见下方更正）。
- 环境里没有 `DEEPSEEK_API_KEY`；engine-turn 的空 secret store 也不会提供 hub 保存的 key。当轮看到的是路径/spawn 错误，不是“缺少 key”或“未登录”提示；该归因已被下面的复核更正。

**更正（2026-12-02，真实复核）**：上面“`%SystemRoot%` ENOENT / 失败点在 dsh 启动 shell / 环境不完整”的归因**已推翻**。

- 旧页把错误写成 `spawn %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe ENOENT`；其中 `%SystemRoot%` 是本文的脱敏占位符，**不是 dsh 输出的字面量**，不能据此说 `%SystemRoot%` 未展开。
- hub 的 ACP 启动 env 里 `SystemRoot`、`WINDIR`、`ComSpec`、`PATHEXT`、`Path` 均存在且为真值；`resolvePwshPath` 能解析出 `powershell.exe`。所以不是 DSH 丢了环境变量。
- 干净临时 workspace 下，裸 `dsh --profile headless "Reply with exactly: PONG"` 返回 `PONG`、exit 0。
- 真实失败分两类，均为【上游边界】（上游/环境边界）：(a) 在仓库 cwd 下，dsh 的 Windows 沙箱无法设置写授权，报 `SetNamedSecurityInfoW Win32 5 grantWrite`，在 spawn 前失败；(b) hub 选中 `ds` provider 但缺 `DS_API_KEY` 时，`session/prompt` 返回 no credential。
- 因此 §6.6 的旧结论一并更正；这两类失败是上游/环境边界，不是 DSH 的 bug。

### 3.4 MiniMax Code（`minimax` / `mcode` 0.8.0）

命令形状：

```text
node tools/e2e/engine-turn.mjs minimax --prompt 'Reply with exactly: PONG' --sandbox read-only --timeout 120
node tools/e2e/engine-turn.mjs minimax --prompt '/help' --sandbox read-only --timeout 120
```

- A：`9,754ms`，34 chunks（2 text / 27 reasoning），回复 `PONG`，`final {"kind":"stop"}`。
- B：`/help` 在 `9,635ms` 返回 4 chunks，回复首行 `Available commands:`；随后逐行列出 `/help`、`/new`、`/model [provider/model[#variant]]`、`/status`、`/doctor`、`/context`、`/skills [filter]`、`/mcp [filter]`、`/usage`、`/compact [instructions]` 等。`final {"kind":"stop"}`。这是本轮最干净的 ACP 原生命令样例：不是模型猜的菜单，而是 CLI 自己的帮助文本。

### 3.5 OpenCode（`opencode` 1.19.6）

命令形状：

```text
node tools/e2e/engine-turn.mjs opencode --prompt 'Reply with exactly: PONG' --model 'opencode-go/deepseek-v4.1-flash' --sandbox read-only --timeout 120
node tools/e2e/engine-turn.mjs opencode --prompt '/review' --model 'opencode-go/deepseek-v4.1-flash' --sandbox read-only --timeout 120
```

- A（第一次，失败）：`2,325ms`，1 个 chunk，`reply` 为空；错误首行 `The harness does not advertise the selected model "opencode/beam-free".`，随后列出会话实际提供的 `opencode-go/beam-contributor`、`opencode-go/claude-haiku-5-5`、`opencode-go/deepseek-v4.1-flash` 等。模型发现给出的 `opencode/beam-free` 与 ACP 会话实际目录不在同一命名空间（2026-12-02 复核：43 个 id 已对齐，该行是陈旧行，见本节末更正）。
- A（重试，成功）：显式传 `--model opencode-go/deepseek-v4.1-flash` 后，`4,972ms` 返回 4 chunks，回复 `PONG`，`final {"kind":"stop"}`。
- B（`/help`，失败）：`4,385ms`，`reply` 为空，`final` 是 `当前会话不再提供 /help，请重新选择命令。`（`PROVIDER_ERROR`）。
- B（`/compact`，失败）：`4,511ms`，同样报 `当前会话不再提供 /compact，请重新选择命令。`。这两个都不是模型回答，而是驱动按本会话已公布的命令目录拒绝；服务端发布的 9 项本身不含这两项，所以是服务端边界，不是 DSH 过滤。
- B（`/review`，成功）：`22,720ms`，79 chunks（45 text / 27 reasoning）；session 里出现 `task` 和 `read` 两个工具卡；回复首行是 `**Summary of task output:** The review subagent found no reviewable code changes.`，并说明临时目录不是 git 仓库、只有 `state.json`；`final {"kind":"stop"}`。
- 目录探测：另跑了一次 `readAcpCommands('opencode')`（不是回合），拿到 9 个命令：`/auto-visio-helper`、`/customize-opencode`、`/find-skills`、`/frontend-design`、`/graphify-windows`、`/init`、`/oil-ui`、`/playwright-cli`、`/review`。其中没有 `/help` 或 `/compact`；`/init` 通常会写 `AGENTS.md`（本轮未跑，不作为只读样例），`/review` 是这批里最适合只读验证的，所以 B 最终用 `/review`。

**更正（2026-12-02，真实复核）**：

- `opencode models` 与 ACP `session/new` 的 43 个模型 id 现已一致；发现层增加了会话核对和 `opencode/x ⇄ opencode-go/x` 的同模型映射（`src/model-discovery.js:1479-1503`）。上面历史回合里的 `opencode/beam-free` 是**陈旧行**，不再代表当前发现结果（§6.1）。
- `/help`、`/compact` 仍然不可用，但原因是它们不在服务端 `session/new` 公布的 9 项命令里——这是**服务端边界，不是 DSH 过滤**。`/review` 能跑通也说明通道本身可用。

### 3.6 Pi（`pi` 1.5.2）

命令形状：

```text
node tools/e2e/engine-turn.mjs pi --prompt 'Reply with exactly: PONG' --sandbox read-only --timeout 120
node tools/e2e/engine-turn.mjs pi --prompt '/help' --sandbox read-only --timeout 120
```

- A：`2,899ms`，5 chunks，回复 `PONG`；usage 是 `2329 input / 4 output`，`final {"kind":"stop"}`。
- B：`/help` 在 `11,679ms` 返回 33 chunks（20 text / 7 reasoning）；回复首行 `Here's a quick overview of what I can help with in this session:`，内容是模型自己的工具/技能概览（`read`、`bash`、`edit`、`write`、graphify 等）。reasoning 明确写着：“slash commands like /help are typically handled by the harness itself, but it seems it was passed to me as a message.” 没有工具卡，`final {"kind":"stop"}`。因此这是**模型自答**，不是 Pi 的原生命令执行；插件把 `/help` 透传给 `prompt.message` 的行为本身是通的。

### 3.7 ZCode（`zcode` 0.18.0）

命令形状（`--executable` 指向临时 native shim；shim 的内容是 `node <zcode.cjs> %*`）：

```text
node tools/e2e/engine-turn.mjs zcode --executable <TEMP>\zcode-native-shim.exe --prompt 'Reply with exactly: PONG' --sandbox workspace-write --timeout 120
node tools/e2e/engine-turn.mjs zcode --executable <TEMP>\zcode-native-shim.exe --prompt '/help' --sandbox workspace-write --timeout 120
```

- 启动器（未加 `--executable`）：`engine-turn` 在模型探测阶段直接失败：`This batch launcher is unsupported. Select the native harness executable instead.` 本机 `zcode` 命令是用户目录下的 `.cmd` shim，转发到 `node ...\zcode.cjs %*`。`launch.js` 在 `.cmd`/`.bat` 上先查 `NPM_PACKAGES` 表，名字不在表里就直接返回上面这个错误（`src/launch.js:580-582`）；这不是 `SHELL_HOSTS` 分支（`src/launch.js:596`）。
- 绕过：在 `<TEMP>` 编译了一个原生 `.exe` shim，把 `app-server` 等参数原样转发给 `node ...\zcode.cjs`，stdin/stdout/stderr 逐字节透传。用它之后 ZCode 的模型探测成功，列出 3 个模型（`default`、`deepseek-flash`、`deepseek-v4-pro`）。ZCode 0.18.0 本身没有 native CLI exe：安装目录只有桌面 `ZCode.exe` 和 `resources\glm\zcode.cjs`；这个 native shim 是测试临时编译的，不是官方 CLI。
- A（read-only，失败）：`3,525ms`，1 个 chunk，`reply` 为空，`final` 是 `ZCode did not apply the selected access mode`（`PROVIDER_ERROR`）。复核确认：服务端接受 `session/create{mode:plan}` 但不应用，返回的 `settings.mode.current` 仍是 `build`；所以 read-only 是硬边界。驱动现已把这一情形细化为明确错误 `ZCode cannot run a read-only session: its plan mode was not applied (0.18.0 keeps the session in build)...`，且**不静默降级**为 workspace-write（`src/zcode-driver.js:88`、`src/zcode-driver.js:959-962`）。
- A（workspace-write，成功）：`4,962ms`，6 chunks（2 text），回复 `PONG`；usage `15028 input / 3 output`，`final {"kind":"stop"}`。
- B：`/help` 在 `7,226ms` 返回 14 chunks（10 text），回复首行 `Here's a quick reference for working with me in this session.`，内容是基础用法、`/help`、`/clear`、技能列表等；usage `15024 input / 643 output`，`final {"kind":"stop"}`。另外查了 ZCode bundle：静态 `/help` 实现返回的是 `Slash commands:` + `- usage: summary` 列表，本轮首句“Here's a quick reference...”不在 bundle 里。因此这更像模型自答，**不能证明**是服务端 custom command 执行；按“未证实/更像模型”记录。

## 4. 与原生命令矩阵（`docs/CLI-COVERAGE.md`）的差异

矩阵在本轮跑测前（2026-12-02 快照）只写到【替身】层：“本轮证据只到【替身】层”，“【实机】本轮为空”。下面的 4.1 把若干条目推进了一步，4.4/4.5 记录同日复核和更正；整张矩阵仍未升级。证据等级：旧快照里的【实机】与本文【实测】同层（真实启动 CLI）；【上游边界】指对端 CLI/服务端/Windows 行为，DSH 不能修正。

### 4.1 从【替身】升级为【实测】的

| 矩阵条目 | 本轮实测证据 | 结论 |
| --- | --- | --- |
| Claude `maintenance` 命令（以 `/context` 验证；`/status` 另见失败） | `/context` 返回真实上下文统计 `## Context Usage`、`claude-opus-5`、`17.9k / 1m (2%)` | `/context` 升级为【实测】；`/status` 未通过；usage 归属见 4.5 |
| Claude 26 个本地/终端命令在启动 CLI 前被拦 | `/help` 3ms 返回 `此命令由桌面控件或 Claude Code 终端处理...`，`sessionId: null` | `help` 这个名字升级为【实测】；其余 25 个未逐个跑 |
| Codex `/compact` → `thread/compact/start` | `/compact` 出现 `contextCompaction` 工具卡，证明不是模型文本 | RPC 派发路径升级为【实测】；命令本身因后端网络失败，未成功 |
| MiniMax ACP 单文本块 `/name` | `/help` 返回 CLI 自己的 `Available commands:` 列表 | 升级为【实测】 |
| OpenCode ACP 单文本块 `/name` | `/review` 触发 `task`/`read` 工具卡并返回 review 子智能体结果 | `/review` 升级为【实测】 |
| OpenCode“已公布目录且明确不含该名字时按过期命令拒绝” | `/help`、`/compact` 都返回 `当前会话不再提供 /...` | 该规则升级为【实测】；两项都不在服务端 9 项目录里 |
| ZCode 的 read-only 支持 | `--sandbox read-only` 被服务端拒绝：`ZCode did not apply the selected access mode`；workspace-write 才跑通 | plan 接受但不应用（返回 `build`），read-only 是硬边界；驱动明确报错，不静默降级 |
| ZCode 的 `.cmd` 启动器 | 默认启动器被 `launch.js` 拒绝，必须给 native executable | 已定位 `NPM_PACKAGES` 缺失分支，不是 `SHELL_HOSTS`；0.18.0 无 native CLI exe |

### 4.2 仍然是【替身】/未验证的

- Codex 的另外两个 RPC：`/review`、`/goal`（以及运行中 steer 的挂起）没有跑；只验证了 `/compact` 的派发。Codex 的模型回复本身也未验证成功（网络超时）。
- Claude 的 `/console` 和其余 25 个本地命令：只跑了 `/help`；`/status` 是“不在 stream 目录里”的失败，不是本地拦截。26 个名字的集合仍然只有静态/单测证据。
- ACP 其余 10 个 harness：12 个 ACP 项里只成功跑了 `minimax` 和 `opencode`；`antigravity`、`grok`、`deepseek`、`commandcode`、`cline`、`kilo`、`github-copilot`、`devin`、`hermes`、`kimi` 都没有成功回合。
- Pi 的 prompt / skill / extension 三类原生命令：`/help` 不属于这三类，只证明了“不是原生命令”；真正的 skill 展开没有跑。
- DeepSeek 的四条技能路径（技能校验、附件同发、团队指引、只读前缀）：仍未验证。旧写的“dsh 在 shell 启动阶段就失败”已更正：headless 在干净临时 workspace 可返回 `PONG`；hub 回合失败于仓库 cwd 沙箱写授权或 `ds` provider 缺 `DS_API_KEY`（§4.4）。
- Muse 的结构化 skill、GLM/MiMo 的 Claude 通道、以及未安装的 CLI：仍然只有【代码】/【替身】。

### 4.3 本轮新发现（矩阵没有写的）

- OpenCode 的模型发现与会话目录命名空间已对齐（2026-12-02 复核）：`opencode models` 与 ACP `session/new` 的 43 个 id 一致，发现层做会话核对与 `opencode/x ⇄ opencode-go/x` 同模型映射；旧记录的 `opencode/beam-free` 是陈旧行（§4.5）。
- OpenCode 的 ACP 命令目录只有 9 项（7 个技能/自定义命令 + `/init` + `/review`），没有 `/help`、`/compact`；所以“ACP 单文本块透传”不等于常见命令都能用；这两项不在服务端发布的 9 项里，是服务端边界，不是 DSH 过滤。
- Claude `/status` 不在 stream-json 初始化目录里；驱动会报“当前会话不再提供 /status”，并且这次初始化 `control_response` 的原始 JSON 出现在了 `reply` 文本里。
- Claude `/context` 的帧内 usage 全 0，`total_cost_usd` 是会话累计；DSH 以前会把它渲染成全 0 账户（伪造），现已改为 `usage: null` + 可读提示，回复文本保留（§6.4）。
- Codex 的 App Server 能派发 `/compact`，但这台机器到 `chatgpt.com/backend-api` 的请求超时；普通 prompt 也 120s 无文本。
- dsh 0.2.0-rc.2 的边界已复核：干净临时 workspace 的 headless 返回 `PONG`/exit 0；hub 回合失败来自仓库 cwd 的沙箱写授权和缺 `DS_API_KEY`。旧“`%SystemRoot%` ENOENT/启动 shell 失败”描述已推翻（§3.3、§4.5）。
- ZCode 0.18.0 没有 native CLI exe（只有桌面 `ZCode.exe` + `resources\glm\zcode.cjs`）；`.cmd` shim 被 `launch.js` 的 `NPM_PACKAGES` 缺失分支拒绝。plan 模式服务端接受但不应用，read-only 是硬边界（§3.7）。
- Pi 的 `/help` 在 RPC 下只是普通消息，Pi 自己也没有把它当命令。

### 4.4 2026-12-02 复核：四条已确认边界

下面四条来自真实启动 CLI 的复核，可引用、不再重跑；只覆盖当次入口、版本和目录。证据等级：【实测】真实进程/协议帧，【代码】仓库静态路径，【上游边界】对端 CLI/服务端/Windows 行为。

1. **dsh（`deepseek`）失败不是 DSH 的 env 或路径展开 bug。**【实测】【上游边界】
   - 干净临时 workspace：裸 `dsh --profile headless "Reply with exactly: PONG"` 返回 `PONG`、exit 0。
   - hub 的 ACP 启动 env 里 `SystemRoot`、`WINDIR`、`ComSpec`、`PATHEXT`、`Path` 均存在且为真值；`resolvePwshPath` 能解析出 `powershell.exe`。【实测】
   - 失败 (a)：仓库 cwd 下 dsh 的 Windows 沙箱无法设置写授权，报 `SetNamedSecurityInfoW Win32 5 grantWrite`，spawn 前即失败。【上游边界】
   - 失败 (b)：hub 选中 `ds` provider、缺 `DS_API_KEY` 时，`session/prompt` 返回 no credential。【上游边界】

2. **ZCode 0.18.0 的安装形态和只读能力都是硬边界。**【实测】【代码】【上游边界】
   - 没有 native CLI exe：只有桌面 `ZCode.exe` 和 `resources\glm\zcode.cjs`。
   - `.cmd` shim 被 `launch.js` 的 `NPM_PACKAGES` 缺失分支拒绝（`src/launch.js:580-582`），不是 `SHELL_HOSTS`（`src/launch.js:596`）。
   - `plan` 服务端接受但不应用：`session/create{mode:plan}` 返回的当前 mode 是 `build`，read-only 因此不可用；驱动现在给明确错误，不静默降级为 workspace-write（`src/zcode-driver.js:88`、`src/zcode-driver.js:959-962`）。

3. **OpenCode 的模型目录已对齐，命令缺口在服务端。**【实测】
   - `opencode models` 与 ACP `session/new` 的 43 个 id 一致；发现层做会话核对，并把 `opencode/x` 与 `opencode-go/x` 映射为同一模型（`src/model-discovery.js:1479-1503`）。
   - 历史 `opencode/beam-free` 是陈旧行，不再作为本轮结论。
   - `/help`、`/compact` 不在服务端公布的 9 项原生命令里；拒绝来自服务端目录，不是 DSH 过滤。

4. **Claude 由 CLI 本地执行的命令没有可归属的单命令 token 账户。**【实测】【上游边界】
   - `/context` 这类由 CLI 本地执行的命令，帧里 usage 全 0，`total_cost_usd` 是会话累计值，不能当单命令成本。
   - DSH 以前会把全 0 帧渲染成“全 0 账户”（伪造）；现在改为 `usage: null` + 可读提示，回复文本保留（`src/claude-driver.js:825-842`）。【代码】

### 4.5 已被推翻/更正的旧描述

| 旧描述（本页旧快照或矩阵） | 2026-12-02 复核 | 证据 |
| --- | --- | --- |
| dsh `headless` 在本机 spawn `powershell.exe` 失败，疑似 `%SystemRoot%` 未展开或环境不完整 | 已推翻：`%SystemRoot%` 是本文脱敏占位符，不是字面量；ACP env 关键项均为真值，`resolvePwshPath` 可解析；干净 workspace 的 headless 返回 `PONG`/exit 0。真实失败是仓库 cwd 沙箱写授权与缺 `DS_API_KEY` | 【实测】【代码】【上游边界】 |
| DeepSeek 失败发生在 dsh 启动 shell 阶段，登录态无法判断 | 已更正：启动 shell 不是失败点；hub 回合失败于沙箱写授权或 `ds` provider 无凭据。hub 内登录态仍未确认 | 【实测】【上游边界】 |
| OpenCode 发现层 `opencode/beam-free` 与会话 `opencode-go/*` 命名空间不一致 | 已更正：43 个 id 已对齐，发现层做会话核对与同模型映射；`opencode/beam-free` 是陈旧行 | 【实测】 |
| OpenCode `/help`、`/compact` 被 DSH 按目录拒绝 | 已澄清：两项不在服务端公布的 9 项里，是服务端边界，不是 DSH 过滤 | 【实测】 |
| Claude `/context` usage 全 0，UI 按 0 显示像“没消耗” | 已更正：帧内确实全 0，`total_cost_usd` 为会话累计；DSH 旧行为伪造全 0 账户，现改为 `usage: null` + 可读提示并保留回复 | 【实测】【代码】 |
| ZCode `.cmd` shim 被 `launch.js` 拒绝（未定位分支） | 已定位：`NPM_PACKAGES` 缺失分支，不是 `SHELL_HOSTS`；0.18.0 无 native CLI exe | 【代码】 |
| ZCode read-only 只是“被服务端拒绝” | 已定位：plan 被接受但不应用（返回 `build`），read-only 是硬边界；驱动明确报错且不静默降级 | 【实测】【上游边界】 |

## 5. 边界与未做的事

- 每个 CLI 的 B 只选了一个命令；没有把 `CLI-COVERAGE.md` 的整张命令表逐条跑一遍。
- 没有并行跑 CLI；单组最多 3 次尝试（= 2 次重试）：Codex A 两次、DeepSeek A 两次、OpenCode A 两次、OpenCode B 三次、ZCode A 三次；Claude B 两次。
- 没有在真实桌面 hub state 上跑；engine-turn 使用私有临时 state，CLI 自己的历史仍会落在各 CLI 的默认位置。
- 没有写密钥、token、完整 profile 路径；`deepseek` 的错误行保留为插件自己的 `[Credential detail omitted]`。
- 原始日志只放在系统临时目录，不随仓库提交；本页只保留脱敏后的首行和关键字段。
- 没有 commit / push。

## 6. 这轮真实跑出来的问题

以下条目中 1、2、4、6、7 已按 2026-12-02 复核更新；标“已更正/已推翻”的是旧归因被修正，不是新增通过项。

1. **（已更正）OpenCode 的模型名曾出现 `opencode/beam-free` 陈旧行**

   2026-12-02 复核：`opencode models` 与 ACP `session/new` 的 43 个 id 现已一致；发现层增加了会话核对和 `opencode/x ⇄ opencode-go/x` 同模型映射。历史回合里的 `opencode/beam-free` 是陈旧行，不再是当前发现结果；本页保留当时“只有显式 `--model` 才能得到 `PONG`”的原始记录，但该条不再作为当前阻塞问题。

2. **OpenCode 的 ACP 命令目录只有服务端公布的 9 项（`/help`、`/compact` 不在其中）**

   直接发 `/help`、`/compact` 都在 4.4–4.5s 返回 `当前会话不再提供 /...，请重新选择命令。`，没有模型文本。目录探测确认只有 9 个名字，`/review` 是其中唯一适合只读验证的；`/init` 可能会写文件，技能命令可能进一步调用工具。这说明矩阵里“ACP 把 `/name` 当一个文本块发送”只解决了通道，**没有解决目录内容**。复核确认这两项的缺口在服务端发布的 9 项之外，是服务端边界，不是 DSH 过滤。

3. **Claude `/status` 不在 stream 目录里，且失败回合把初始化 JSON 当成了回复文本**  
   `/status` 回合的 `reply` 以 `{"type":"control_response","response":{"subtype":"success","request_id":"agent-hub-init"...` 开头，开头就是初始化命令目录（截断处已能看到多个命令）；紧接着 `final` 报 `Claude Code 当前会话不再提供 /status，请重新选择命令。`。不管这是驱动把 control frame 误当 text-delta，还是失败前把目录帧写进了消息，用户会看到一大段协议 JSON。建议单独查 `claude-driver.js` 的 control_response / text 分流。

4. **（已更正）Claude `/context` 的 usage 不应再显示为全 0 账户**

   回复是真实的 `## Context Usage` 分类统计，`final` 是 `stop`；但帧内 usage 全 0，`total_cost_usd` 是会话累计值，不能当单命令成本。DSH 以前会把这个全 0 帧渲染成“全 0 账户”（伪造）；现在改为 `usage: null` + 可读提示，回复文本保留（`src/claude-driver.js:825-842`）。这不是 Claude 命令失败。

5. **Codex 普通提问 120s 无文本；`/compact` 也只到 RPC 派发就失败（环境/网络）**  
   两次 A 都是 `120,017ms` / `120,026ms`、1 个 chunk、`reply` 空、`lastMessageId: null`；`/compact` 虽然出现 `contextCompaction` 工具卡，但 112s 后报 `Error running remote compact task: workspace routing discovery timed out`，详情是 `chatgpt.com/backend-api/ps/mcp` transport closed 和模型目录刷新超时。`codex login status` 正常，`codex exec` 也 180s 无输出，所以不是插件独有的问题；但在这台机器上 Codex 实际上不可用。

6. **（已更正）DeepSeek/dsh 的失败不是“启动 shell 失败”，而是两类上游/环境边界**

   旧记录把 `spawn %SystemRoot%\...\powershell.exe ENOENT` 当作 dsh 未展开 `%SystemRoot%` 或环境不完整的证据；该描述**已推翻**：`%SystemRoot%` 是本文脱敏占位符，不是字面量；hub 的 ACP 启动 env 里 `SystemRoot/WINDIR/ComSpec/PATHEXT/Path` 均存在且为真值，`resolvePwshPath` 能解析出 `powershell.exe`。干净临时 workspace 下裸 `dsh --profile headless "Reply with exactly: PONG"` 返回 `PONG`、exit 0。真实失败：(a) 仓库 cwd 下 dsh 的 Windows 沙箱无法设置写授权（`SetNamedSecurityInfoW Win32 5 grantWrite`），在 spawn 前失败；(b) hub 选中 `ds` provider 但缺 `DS_API_KEY` 时，`session/prompt` 返回 no credential。两者都按【上游边界】记录（上游/环境边界），不是 DSH 的 bug；hub 内登录态仍未确认。

7. **ZCode：`.cmd` 启动器与 read-only 都是硬边界，`/help` 不能证实原生**

   - 0.18.0 没有 native CLI exe，只有桌面 `ZCode.exe` + `resources\glm\zcode.cjs`。默认 `zcode` 是 `.cmd` shim，`launch.js` 在 `NPM_PACKAGES` 里找不到名字就直接拒绝（`src/launch.js:580-582`），不是 `SHELL_HOSTS`；用临时 native shim 才能进入协议。
   - `--sandbox read-only` 报 `ZCode did not apply the selected access mode`；复核确认 `session/create{mode:plan}` 返回的当前 mode 仍是 `build`，plan 未应用。read-only 因此是硬边界；驱动现在给明确错误，不静默降级为 workspace-write。
   - `/help` 的回复是完整的“帮助样”文本，但 usage 是 15024 input / 643 output；ZCode bundle 的静态 `/help` 返回 `Slash commands:` 列表，本轮首句不在 bundle 里，所以更像模型自答。建议用 `/clear` 这类副作用可接受、输出确定的命令再验一次，或直接抓 ZCode app-server 的 command 帧。

8. **Pi 的 `/help` 不是原生命令（预期被纠正）**  
   回复是模型自答的 `Here's a quick overview ...`，reasoning 明确说 “it seems it was passed to me as a message”。Pi 的 RPC 只把 prompt/skill/extension 当斜杠入口；`/help` 是 TUI 侧命令，不在其中。插件透传没错，但“发 `/help` 看原生帮助”在 Pi 上不成立。

9. **（对照，不是问题）MiniMax 的 `/help` 是本轮最干净的通过样例**  
   `Available commands:` 后逐条列出 `/help`、`/new`、`/model`、`/status`、`/doctor`、`/context`、`/skills`、`/mcp`、`/usage`、`/compact`，4 个 chunk，`final stop`，没有模型复述的“我不确定”。这说明 ACP 的单文本块通道在目录确实包含该命令时工作正常。

### 每个 CLI 实际回复的特征（一句话）

- Claude：普通提问回 `PONG`；`/context` 回原生上下文统计（usage 为 `null` + 提示，不再伪造全 0）；`/status` 被拒且回显初始化 JSON；`/help` 在引擎层被拦。
- Codex：普通提问无文本（超时）；`/compact` 只有 `contextCompaction` 工具卡，随后网络错误。
- DeepSeek：无文本；当轮是 `[Credential detail omitted]` + `系统找不到指定的路径。`；复核后归因改为仓库 cwd 沙箱写授权/缺 `DS_API_KEY`，不是 env 或 `%SystemRoot%` bug。
- MiniMax：`PONG`；`/help` 回 CLI 自己的命令列表。
- OpenCode：`PONG`（需显式模型）；`/review` 回 review 子智能体结果；`/help`、`/compact` 不在服务端 9 项目录；模型目录已对齐（43 个 id）。
- Pi：`PONG`；`/help` 回模型自答的工具/技能概览。
- ZCode：`PONG`（workspace-write）；read-only 因 plan 未应用而被明确拒绝；`/help` 回帮助样文本，但更像模型自答，未证实为原生。

