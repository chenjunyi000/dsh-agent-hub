# PandaCode 团队浮层规格：单一列表 + 同层详情

> **用途**：给下一个 writer 一份可以直接照着改 `dsh-agent-hub` 团队面板的规格。结论在前，测量表带来源行，§10 是可粘贴的 CSS。
>
> **参考基线（只读）**：`pandacode-src/pandacode-0.3.100`。
> **本仓库基线**：`dsh-agent-hub/client/client.js`（下称 `cl`）。调研期间该文件正被并行编辑，**行号会漂移，选择器才是稳定锚点**；本文引用 `cl` 时以选择器为准。
>
> **范围**：只描述浮层的 DOM、尺寸、状态、交互与空/加载/错误写法，不涉及团队编排的后端逻辑。本文没有启动应用做截图比对；“px”要么来自源码，要么是标注了 ▲ 的求和值。截图特征来自任务描述，不是对图片的像素采样。

---

## 0. 结论先行

1. **一个浮层、两种视图**：列表视图只有一条纵向列表；点击任意一行，在**同一个浮层内**把列表替换成详情（头部不重挂、不新开弹窗）。没有 tabs、没有卡中卡、没有状态卡/会话卡/配置卡。
2. **头部只有一行**：左边是当前状态句（粗体，唯一标题），右边是总数 + 4 个图标按钮。4 个按钮依次是 **暂停 / 停止 / 设置 / 关闭**；截图里的“停车”是 **停止团队（Stop）**，不是“停靠（Dock）”。暂停后，暂停按钮原位换成“继续”。
3. **行是整行可点的按钮**：左侧 32px 状态圆（▲落地值；源码 28px），中间 16px 标题 + 13px 副行，右侧一个 chevron；行高 72px（▲落地值；源码 64px），整行 hover 浅底，**没有分隔线、没有 active、没有选中态**（选中后列表已被详情替换）。
4. **状态图形只有 5 种**：完成=实心圆+勾；进行中=虚线圆+中心点（旋转）；待处理/需要输入=虚线圆+三点；失败=实心圆+感叹号；已解决/空闲=只有虚线圆（或一个实心小点）。颜色只用 success / team / warn / danger / muted 五个语义色。
5. **详情页是“头部固定 + 一整块滚动正文”**：左上 32px 圆形返回（▲落地值；源码是 24px 方形图标按钮），标题是工作智能体名；正文 14px/1.6，代码块 12.5px/1.55、内衬底 + 10–12px padding + 8px 圆角，横向可滚，不撑破浮层。
6. **空/加载/错误都没有骨架屏**：列表为空时是一句随团队状态变化的说明；详情加载是一行 `Loading worker…`；加载失败是同一行错误文字 + 一个 `Retry loading worker` 小按钮。参考实现的详情错误**没有变红**，这是缺陷，不要照抄。
7. **小窗口不变全屏**：参考浮层宽 `min(400px, 100vw - 96px)`，高度由 JS 夹到视口内（顶部至少 8px、底部 12px；横向 dock 20px）；没有任何“全屏”断点。截稿时本仓库的 `@media(max-width:560px)` 会把面板拉到 `100vw - 24px / 100dvh - 24px`，这是与参考最大的尺寸分歧，需要产品明确取舍（见 §8）。
8. **旧版要删掉的**：`.ah-team-tabs`（4 个 tab）、`.ah-team-card` / `.ah-team-inner` 的嵌套、状态卡、会话卡、配置卡、`WorkersPanel` 的行内展开与 `.ah-modal` 二次弹窗。保留它们的**数据**，但把入口收进详情页或右上角菜单。

### 0.1 截图口径 vs 源码口径（必须先对齐）

任务描述里的截图是一个**更松、更大**的版本；0.3.100 源码是一个**更密**的版本。两者不是同一组数值，直接混用会做出“行高 72 但标题 13px”的四不像。本文的处理：**测量表以源码为准，落地列以截图 + DSH 令牌为准**，并在每处标明依据。

| 项 | 截图/任务描述 | 0.3.100 源码 | 本文落地 | 说明 |
|---|---|---|---|---|
| 浮层宽度 | 未给（截图目测约 400px，未量） | `.agents-flyout` `min(400px, 100vw - 96px)`（`ad:70`） | `min(480px, 100vw - 24px)` | 480 给 16px 标题和 448px 正文留空间；400 也成立 |
| 头部高度 | 未给 | ▲38px：24px 按钮 + 上 8 + 下 6（`ar:118,122`） | 56px | 26px 按钮 + 上下 15；比源码松一档 |
| 行高 | 72–76px | **64px**（`ar:131`） | **72px** | 16px 标题 + 13px 副行 + 上下留白 |
| 标题 | 16px 粗体 | **13px / 500**（`ar:143`） | **16px / 600** | 这是截图唯一明确压过源码的字号；若要严格 PandaCode 对齐改回 13/500 |
| 副行 | 未给字号（只给 14px 图标） | **11px**（`ar:144`） | **13px** | 用 `--ah-ds-text-meta`；14px 也可以，但会和标题太近 |
| 状态图标 | 32px | **28px**（`ar:132`） | **32px** | 28px 的 SVG 可原样放大到 32，viewBox 不变 |
| 返回按钮 | 左上圆形 | **24px 方形** `.icon-button`（`ar:122`） | **32px 圆形** | 圆形是截图/产品要求，不是源码行为 |
| 14px 智能体图标 | “副行带一个 14px 小图标” | 14px 徽标挂在**状态圆右下角**（`ar:140-141`） | 同源码：挂在状态圆右下角 | 不要放在副行文字里；那样会和状态词抢注意力 |
| 头部标题 | 「架构师正在工作…」 | 标题**就是**状态句（`at:440`），没有独立状态 chip | 同源码：状态句即标题 | 不要“标题 + 状态胶囊”两层 |
| 计数 | “104 tasks” | `${workers.length} tasks`（`at:442`） | 行数 + “项任务” | 源码数的是 worker 数，不是 task 数（见 §3.4） |

> **为什么行高会差 8px**：PandaCode 的尺寸用 rem，`:root{font-size:calc(14px * var(--ui-scale,1))}`（`ui:1`）。若截图是在 `--ui-scale > 1` 或高分屏缩放下量的，64→72–76 正好落在 1.12–1.19 倍。这个解释只是假设，**不能当作源码行为**；源码只有 64px。

---

## 1. 证据口径与文件缩写

| 缩写 | 仓库相对路径 | 用途 |
|---|---|---|
| `ar` | `pandacode-src/pandacode-0.3.100/src/architect.css` | 浮层头部、行、详情、状态图标的全部样式 |
| `at` | `pandacode-src/pandacode-0.3.100/src/architect.ts` | 浮层 DOM、文案、按钮可见性、滚动与加载 |
| `st` | `pandacode-src/pandacode-0.3.100/src/styles.css` | `.floating-menu` 外壳、`.markdown` 排版、全局 focus |
| `ds` | `pandacode-src/pandacode-0.3.100/src/design-system.css` | `--ds-*` 令牌、`.icon-button`、焦点与行 primitives |
| `tok` | `pandacode-src/pandacode-0.3.100/src/tokens.css` | `--text-*`、`--leading-*` 字号阶 |
| `ui` | `pandacode-src/pandacode-0.3.100/src/ui-size.css` | `:root` 的 14px / `--ui-scale` 基准 |
| `ad` | `pandacode-src/pandacode-0.3.100/src/action-dock.css` | `.agents-flyout` 外壳、窄窗与 reduced-motion |
| `adt` | `pandacode-src/pandacode-0.3.100/src/action-dock.ts` | flyout 的定位与最大高度 |
| `dm` | `pandacode-src/pandacode-0.3.100/src/dom.ts` | 24px 线性图标路径 |
| `sm` | `pandacode-src/pandacode-0.3.100/src/streaming-markdown.ts` | 流式 Markdown 如何加 `.markdown` 类 |
| `tm` | `pandacode-src/pandacode-0.3.100/src/team-messages.css` | 列表下方的团队消息折叠行 |
| `tmt` | `pandacode-src/pandacode-0.3.100/src/team-messages.ts` | 团队消息的加载/空/错误文案 |
| `pm` | `pandacode-src/pandacode-0.3.100/src/popover-motion.ts` | `showPopover()` 给面板加 `.floating-menu` |
| `cl` | `dsh-agent-hub/client/client.js` | 本仓库团队面板；行号漂移，按选择器检索 |

**换算**：PandaCode 的 `:root` 以 14px 为 1rem（`ui:1`），字号阶见 `tok:3`：`--text-2xs`=10px、`--text-xs`=11px、`--text-sm`=12px、`--text-md`=13px、`--text-lg`=15px；`--leading-body`=1.6、`--leading-code`=1.55（`tok:6`）。

**标记**：表格里的 `▲` 是求和/推导值（例如 6+5+8=19），不是源码直接写的数。

---

## 2. DOM 骨架与挂载位置

### 2.1 先看检索结果（任务要求的 grep）

在 `pandacode-src/pandacode-0.3.100/src` 的 `*.ts` / `*.css` 上做简单字符串检索：

| 检索词 | 命中数 | 结论 |
|---|---|---|
| `架构师正在工作` | **0** | 0.3.100 是英文界面；标题在 `at:440` 写作 `Architect is working…`。中文标题来自截图/本地化，不能拿它反推字号 |
| `team-overlay` | **0** | 没有这个类名 |
| `architect-panel` | 29 | 团队浮层的根，唯一锚点 |
| `architect-worker-row` | 9 | 列表行 |
| `drawer` | 24 | 全部是 `terminal-drawer` / `drawer-heading` 的终端抽屉，不是团队浮层 |
| `tasks` | 335 | 绝大多数是任务看板/工具；浮层里只出现在计数文案（`at:442`） |

所以：**没有 `team-overlay`，也没有团队 `drawer`；团队浮层就是 `.architect-panel`，行就是 `.architect-worker-row`。**

### 2.2 参考实现的树（实际类名）

```text
section.architect-panel[role="dialog"][aria-label="Workers"]
├─ div.architect-panel-heading
│  ├─ button.icon-button.architect-back[aria-label="Back to workers"][hidden]
│  ├─ strong.architect-panel-summary          ← “Architect is working…”
│  ├─ small.architect-panel-count             ← “104 tasks”
│  ├─ span.architect-panel-controls
│  │  ├─ button[data-team-control="pause"]
│  │  ├─ button[data-team-control="resume"]   ← 与 pause 互斥，同一位置
│  │  ├─ button[data-team-control="stop"]
│  │  ├─ button.architect-configure
│  │  └─ button.architect-assist              ← 可选，动态 append
│  └─ button.icon-button.architect-close
├─ p.architect-panel-error[role="status"][hidden]
└─ div.architect-panel-scroll                 ← 唯一滚动容器
   ├─ div.architect-worker-list
   │  └─ button.architect-worker-row × N
   │     ├─ span.architect-worker-glyph[data-glyph]
   │     │  ├─ svg
   │     │  └─ span.architect-worker-logo
   │     ├─ span.architect-worker-copy
   │     │  ├─ strong
   │     │  └─ small > span.architect-worker-state[data-tone]
   │     └─ svg.icon（chevron）
   ├─ details.team-messages                   ← 可选，插在 list 之后
   └─ div.architect-worker-detail[hidden]
      ├─ div.architect-worker-meta
      ├─ details.architect-assignment
      ├─ details.architect-worker-checkpoint
      ├─ div.architect-worker-history
      ├─ div.architect-worker-live
      ├─ div.architect-worker-tools
      ├─ div.architect-worker-approvals
      ├─ div.architect-worker-inputs
      ├─ p.architect-worker-empty[role="status"]
      └─ button.secondary-button.architect-history-retry[hidden]
```

关键事实：

- 面板是 `<section role="dialog" aria-label="Workers">`，**没有 `aria-modal`**（`at:368`）——它是非模态浮层。
- 列表和详情是**兄弟节点**，用 `hidden` 互斥（`at:456-457`），不是路由、不是两个 panel。
- 头部、错误行在滚动容器之外；列表和详情共用 `.architect-panel-scroll`（`ar:129`）。
- 列表行是 `<button>`，不是 `<a>`、不是 `<li>`；没有 `role="list"`。
- 图标按钮的 `svg.icon` 默认 `aria-hidden="true"`（`dm:86`）。

### 2.3 头部 markup 摘录（为可读性换行，属性未改）

来源：`at:369`。

```html
<div class="architect-panel-heading">
  <button class="icon-button architect-back" aria-label="Back to workers" hidden>…back…</button>
  <strong class="architect-panel-summary"></strong>
  <small class="architect-panel-count"></small>
  <span class="architect-panel-controls">
    <button class="icon-button" data-team-control="pause" aria-label="Pause team" title="Pause team">…pause…</button>
    <button class="icon-button" data-team-control="resume" aria-label="Resume team" title="Resume team">…play…</button>
    <button class="icon-button" data-team-control="stop" aria-label="Stop team" title="Stop team">…stop…</button>
    <button class="icon-button architect-configure" aria-label="View team setup" title="Team setup">…settings…</button>
  </span>
  <button class="icon-button architect-close" aria-label="Close workers" title="Close">…close…</button>
</div>
```

### 2.4 行 markup 摘录

来源：`at:498`（字符串模板原样；`${…}` 是运行时的值）。

```html
<span class="architect-worker-glyph" data-glyph="${glyph}">
  ${workerGlyphs[glyph]}
  <span class="architect-worker-logo">${providerLogo(worker.provider)}</span>
</span>
<span class="architect-worker-copy">
  <strong>${worker.name}</strong>
  <small${queueReason ? ` data-tip="…"` : ''}>
    <span class="architect-worker-state"${tone ? ` data-tone="${tone}"` : ''}>${verb}</span>
    ${modelName(worker, this.providers)}
  </small>
</span>
${icon('chevron')}
```

### 2.5 它挂在哪里

| 场景 | 外壳 | 宽度 | 最大高度 | 来源 |
|---|---|---|---|---|
| Agents flyout（截图这种） | `div.agents-flyout` 里的 `.architect-host > .architect-panel` | `min(400px, calc(100vw - 96px))` | JS 内联设置 | `ad:70-75`、`adt:377-386` |
| 独立 popover | `.architect-panel.floating-menu` | `360px` | `calc(100vh - 24px)` | `st:642`；`showPopover` 加类（`pm:19`） |
| 嵌在 flyout 时 | 外壳去边框/背景/阴影/圆角 | `width:auto` | `max-height:none` | `ad:75` |

`showPopover()` 会给面板加 `.floating-menu`（`pm:19`），所以**独立面板的宽度和玻璃来自 `st:642`，不是 `architect.css`**。嵌进 flyout 后，`ad:75` 用高特异性把这些外壳属性全部清零，浮层的玻璃由 `.agents-flyout` 提供。

---

## 3. 头部

### 3.1 测量表

| 项目 | 0.3.100 源码值 | 来源 | 落地建议（DSH） |
|---|---|---|---|
| 容器 | `display:flex; align-items:center; gap:6px; padding:8px 8px 6px 14px; flex-shrink:0` | `ar:118` | `min-height:56px; padding:0 8px 0 16px; gap:6px` |
| 头部高度 | ▲38px = 8 + 24 + 6 | `ar:118,122` | 56px |
| 标题 | `flex:1; min-width:0;` 溢出省略；`font-size:var(--text-md)`=13px；`font-weight:650`；`color:var(--text)` | `ar:119` | 15px / 600，单行省略 |
| 标题内容 | 用量限制时 `Usage limit, resumes at {time}`；活跃时 `Architect is working…`；否则 `statusNames[team.status]` | `at:440` | 团队状态句；中文文案见 §7 |
| 计数 | `flex:none; color:var(--muted); font-size:var(--text-xs)`=11px；`font-variant-numeric:tabular-nums; margin-right:2px` | `ar:120` | 13px、`--ah-ds-faint`、tabular |
| 计数文案 | `${n} ${n === 1 ? 'task' : 'tasks'}`；`title="Round ${team.round}"` | `at:441-442` | 行数 + “项任务”；`title/aria-label` 放轮次与明细 |
| 控制组 | `display:flex; gap:1px; flex:none` | `ar:121` | `gap:2px` |
| 图标按钮 | 24×24；`color:var(--muted)`；hover `color:var(--text); background:var(--raised)`；`icon 13×13` | `ar:122-124` | 26×26；图标 14；hover `--ah-ds-row-hover` |
| 关闭按钮 | 与其它 `.icon-button` 同尺寸，但在 `.architect-panel-controls` **之外**，与组之间隔 6px | `ar:118,122`；`at:369` | 同尺寸，固定最右 |
| 返回按钮 | 24×24，平时 `hidden`，详情时显示，位于 summary 左侧 | `ar:122`；`at:455` | 32px 圆形（见 §6.2） |
| 辅助按钮 `.architect-assist` | 高 24；左右 7；圆角 4；11px/550；`--accent-ink`；dark 用 `--accent` | `ar:125-127` | 可省略；若要保留，放在设置与关闭之间，做成文字按钮 |
| 错误行 | `padding:0 14px 8px; margin:0; color:var(--danger); font-size:var(--text-2xs)`=10px；`line-height:1.45` | `ar:128` | 12px；默认 danger，通知态 muted |
| 头部边框 | **无** | `ar:118` | 可保留 1px `--ah-ds-border`（DSH 滚动列表需要弱分隔；参考没有） |

**省略优先级**：标题 `flex:1; min-width:0`，计数和按钮 `flex:none`（`ar:119-122`）。窄窗时先省略标题，计数和按钮不压缩；如果 320px 还不够，在 `max-width:400px` 隐藏计数，而不是压按钮。

### 3.2 四个按钮到底控制什么

| 顺序 | 图标（24 viewBox / stroke 1.65） | `aria-label` / `title` | 触发 | 可见性 | 来源 |
|---|---|---|---|---|---|
| 1 | `pause`：两条竖线 `M9 5v14M15 5v14` | `Pause team` | `architect_control {action:'pause'}` | `teamActive`（running/waiting）且非远程时显示 | `dm:37`、`at:443` |
| 1' | `play`：实心三角 `m8 4 12 8-12 8Z` | `Resume team` | `architect_control {action:'resume'}` | 仅 `paused / failed / interrupted` 时显示；与 pause 同位置 | `dm:8`、`at:445-446` |
| 2 | `stop`：圆角方 `rect x=6 y=6 w=12 h=12 rx=2` | `Stop team` | `architect_control {action:'stop'}` | 远程隐藏；非活跃且不是 paused 时隐藏 | `dm:40`、`at:444` |
| 3 | `settings`：齿轮路径 | `View team setup` / `Team setup` | `options.setup(currentTarget)`，打开锚定在齿轮上的团队设置 popover | `team.config.auto` 或远程时隐藏 | `dm:24`、`at:386`、`at:438` |
| 4 | `close`：`m6 6 12 12M6 18 18 6` | `Close workers` | `close()` + `trigger.focus()` | 始终 | `dm:16`、`at:384` |

补充：

- 所有 `[data-team-control]` 在执行期间 `disabled = this.busy`（`at:447`），执行完重新 paint。
- 暂停/停止**没有二次确认**；点下去就调 `architect_control`（`at:413-418`）。如果产品担心误触，停止应加确认，但那是本仓库的产品决定，不是参考行为。
- “设置”打开的是**团队设置 popover**，不是应用设置页；它宽 `min(410*scale, viewport-24)`、高 `min(680*scale, viewport-24)`（`at:71-72`），锚定齿轮（`at:386`）。
- 远程团队的 `.architect-panel-controls` 整组可能隐藏，只有可恢复时例外（`at:449`）。
- 图标本身的绘制尺寸是 13px（`ar:124`），在 24px 按钮里居中；视觉线宽约 0.9px。
- **头部只留 4 个**：暂停/继续占一个位置，加上停止、设置、关闭。看板、团队消息、运行记录等入口不要各占一个图标；收进一个 `⋯` 菜单或详情页底部。头部一旦超过 4 个，标题在 480px 下就会被挤到 2–3 个字。

### 3.3 头部状态的三个来源

```text
heldUntil        → “Usage limit, resumes at …”     （at:439-440）
teamActive(team) → “Architect is working…”          （at:440；teamActive = running|waiting，architect-types.ts:101）
其它             → statusNames[team.status]        （at:32, 440）
```

`statusNames`（`at:32`）：`ready / running / waiting / paused / completed / failed / interrupted / queued / stopped / parked`，对应 `Ready / Working / Waiting / Paused / Ready for review / Needs attention / Interrupted / Queued / Stopped / Waiting on sub-workers`。

**不要**再加一个状态 chip：参考的标题就是状态句，计数在右，信息密度已经够。若你接手的 DSH 版本里还有 `.ah-team-header-chip` / `.ah-team-snapshot-state` 这类“标题 + 胶囊”的双层结构，删掉胶囊，只留标题。

### 3.4 计数语义（容易做错）

`at:442` 写的是 `${team.workers.length} tasks`。也就是说：

- 数字是 **worker 行数**，不是任务看板里的 task 数；
- 单数时是 `1 task`；
- 悬浮提示是 **`Round N`**，不是明细；
- 截图“104 tasks”在这套代码里等价于“104 个 worker 行”。

落到 DSH 时，如果列表行是 worker，建议文案用“{n} 个工作智能体”或保留“{n} 项”；如果沿用 `counts.tasks`，要确认行数据确实是 tasks，否则会出现“数字 104、列表 12 行”的错位。`teamCounts()` 已同时返回 `workers` 与 `tasks`（`cl` 的 `teamCounts`），不要随手取错。

### 3.5 交互与焦点

| 行为 | 参考实现 | 来源 | 落地建议 |
|---|---|---|---|
| 打开时焦点 | `.architect-close` 获得焦点 | `at:393` | 焦点给第一行；若列表为空给关闭 |
| 点行进入详情 | 列表替换为详情，`loadMessages()` | `at:489` | 同；把焦点移到返回按钮 |
| 返回 | 清空 `selected`，重绘；**不改滚动、不还焦点** | `at:385` | 返回后把焦点还给刚才那一行 |
| Esc（列表） | 关闭整个浮层 | `at:290` | 同 |
| Esc（详情） | **还是关闭整个浮层**，不是返回 | `at:290` | 建议改成“先返回列表，再按一次才关闭” |
| 关闭后焦点 | `trigger.focus()` | `at:384` | 在 flyout 里 trigger 是 `display:none!important`（`ad:76`），这样会丢焦点；应聚焦 Agents dock item |
| 点外部 | 面板自身没处理；由 flyout 的 pointerleave 关闭（300ms，pin 住除外） | `adt:364-370, 440` | 由外层负责；面板不要自己监听 document |

**ARIA 建议**：头部标题和计数加 `aria-live="polite"`（团队状态会变），错误用 `role="alert"`，普通说明用 `role="status"`；行按钮的可访问名由“标题 + 状态 + 副行”自然组成，不需要额外 `aria-label`，但要保证状态词在文本里。

---

## 4. 列表与行

### 4.1 列表容器

| 项目 | 0.3.100 源码值 | 来源 | 落地建议 |
|---|---|---|---|
| 滚动容器 | `.architect-panel-scroll`：`overflow:auto; min-height:0; overscroll-behavior:contain; padding:0 6px 8px; scrollbar-gutter:stable` | `ar:129` | 列表自身滚动；`padding:8px`；`scrollbar-gutter:stable` |
| 列表 | `.architect-worker-list`：`color:var(--muted); font-size:var(--text-xs); line-height:1.6; padding:0 5px` | `ar:69` | 去掉 list 的额外 padding，只留一个 8px gutter |
| 行间距 | **0**（行与行直接相接） | `ar:69,131` | 0；用 hover/圆角分隔，不用 gap |
| 分隔线 | **没有** | `ar:131` | 没有；如需，1px `--ah-ds-border`，左侧缩进 58px |
| 底部渐隐 | 溢出时 `.is-overflowing` 加 24px 底部 mask | `ar:130`；`at:501-502` | 可选；建议不做（最后一行会被淡掉） |
| 滚动条 | 原生，`scrollbar-gutter:stable` 预留 | `ar:129` | 6px 细滚动条（本仓库已有） |
| 团队消息 | 插在 list 之后，28px 摘要的 `<details>` | `at:382`；`tm:3-7` | 不放进列表；收进详情页或底部“团队消息”入口 |

### 4.2 行测量表

| 项目 | 0.3.100 源码值 | 来源 | 落地建议（DSH） |
|---|---|---|---|
| 行高 | **64px**（固定） | `ar:131` | **72px**（`min-height`，内容多时允许长高） |
| 宽度 | `width:100%` | `ar:131` | 同 |
| 左右 padding | `0 8px` | `ar:131` | `0 8px 0 16px`（左侧与头部标题对齐） |
| 图标与文字间距 | `gap:12px` | `ar:131` | `gap:14px` |
| 布局 | `display:flex; align-items:center; justify-content:flex-start; text-align:left` | `ar:131` | 同 |
| 圆角 | **0** | `ar:131` | 10px |
| 背景 | 透明 | `ar:131` | 透明 |
| 状态图标 | 28×28；`flex:none`；颜色 `--muted` | `ar:132-133` | 32×32 |
| 智能体徽标 | 绝对定位 `right:-3px; bottom:-3px`；`padding:1px`；圆形；背景 `--panel`；子图标 14×14 | `ar:140-141` | 18×18 圆底 + 14px 图标 + 1px 环（`--ah-page`） |
| 文案列 | `flex-direction:column; align-items:stretch; gap:3px` | `ar:142` | `gap:3px` |
| 标题 | 13px / 500 / `--text`；单行省略 | `ar:143`、`ar:146` | 16px / 600 / `--ah-text` |
| 副行 | 11px；`--muted`；单行省略 | `ar:144`、`ar:147` | 13px / `--ah-ds-muted` |
| 状态词 | `font-weight:500`；默认 `--muted` | `ar:148` | 500；按状态着色 |
| 右侧箭头 | `.architect-worker-row > .icon`：11×11，`color:var(--muted)` | `ar:76` | 16×16，`--ah-ds-glyph-faint` |
| 子 worker 缩进 | `row.style.paddingInlineStart = '32px'` | `at:489` | 32px；或用 24px + 一条 1px 竖线 |
| focus | 全局 `button:focus-visible`：2px `--focus`，offset 2 | `ds:344`、`st:12` | 2px `--ah-accent`，`outline-offset:-2px`（避免被卡片裁掉） |
| hover | 整行 `color-mix(in srgb, var(--raised) 70%, transparent)` | `ar:70` | `--ah-ds-row-hover`；只改背景 |
| active | **没有** | `ar:70,131` | 可加 `--ah-ds-row-press`，按下即松手 |
| 选中 | **没有**（详情替换列表） | `at:456-457` | 不做；若改主从布局，才加 `aria-current` |
| 分隔线 | **没有** | `ar:131` | 不做 |

### 4.3 行的几何（以参考 400px 浮层为例，▲计算值）

```text
浮层 400
└─ scroll padding 6 + list padding 5 = 11
   └─ row 378 宽（400 - 22）
      ├─ row padding-left 8  → 状态图标左边缘 x=19
      ├─ glyph 28            → 图标右边缘 x=47
      ├─ gap 12              → 标题左边缘 x=59
      ├─ copy flex:1
      ├─ chevron 11          → 右边缘 x=381（距浮层右 19）
      └─ row padding-right 8
```

标题左边缘 59px、头部标题左边缘 14px：两者不要求对齐；参考就是错开的。落地若把 row 左 padding 改成 16、gutter 8，则图标左 24、标题左 70，头部标题 16，仍然错开——这是正常的层级差。

### 4.4 行的内容与省略

- 标题是 `worker.name`，单行省略（`ar:146`）；**不要**把模型名塞进标题。
- 副行是 `状态词 + 模型名`，例如 `Done GPT-6-Luna`；状态词是 `<span>`，模型名是纯文本。参考没有给模型名单独省略，整段 `small` 一起省略（`ar:147`）。落地建议拆成两个 span：状态 `flex:none`，模型 `min-width:0; overflow:hidden; text-overflow:ellipsis`，避免长模型名把状态词挤没。
- 队列原因存在时，`small` 会带 `data-tip`，并用 `queueReason ?? modelName` 替换模型名（`at:498`）。这是 tooltip 数据，不会多一行。
- 子 worker 直接把行左内边距从 8px 改成 32px（`at:486-489`），没有连接线、没有不同背景。子行图标因此比父行右移 24px，但**不是**对齐到父行文本（父行文本在 59px）；它只是缩进一档，视觉上挂在父行下面。
- 行没有 `aria-label`；可访问名是标题 + 状态 + 模型。状态图标是装饰，`aria-hidden`。

### 4.5 行的 hover / active / 选中 / focus（明确回答）

| 状态 | 参考是否有 | 具体 | 落地 |
|---|---|---|---|
| hover | 有 | 整行底色 `mix(raised 70%)`，**无过渡**（瞬间） | `--ah-ds-row-hover`，120/180ms 颜色过渡 |
| active | 无 | 按下不改变 | 可加 `--ah-ds-row-press`；不要缩放整行 |
| 选中 | 无 | 点开即离开列表，没有“选中行” | 不做；返回时靠滚动位置找回上下文 |
| focus-visible | 全局 | 2px `--focus`，offset 2 | 2px `--ah-accent`，offset -2 |
| disabled | 无 | 行永远可点 | 详情加载中也允许再点别的行；旧请求的结果会被 `current()` 丢弃（不是 abort 网络请求） |

---

## 5. 状态图标

### 5.1 源码里的 5 个 SVG

来源：`at:37-44`。全部 `viewBox="0 0 28 28"`，外层 `span.architect-worker-glyph` 28×28（`ar:132-133`）。下面的对象字面量为了可读性省略了 `Record<string, string>` 类型标注；SVG 字符串本身未改。

```ts
const ring = (dash: string) =>
  `<circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" stroke-width="2"
     stroke-linecap="round" stroke-dasharray="${dash}"/>`;

const workerGlyphs = {
  running: `<svg viewBox="0 0 28 28" aria-hidden="true">
    <g class="architect-glyph-spin">${ring('2.5 4')}</g>
    <circle cx="14" cy="14" r="3.5" fill="currentColor"/>
  </svg>`,

  pending: `<svg viewBox="0 0 28 28" aria-hidden="true">
    ${ring('2.5 4')}
    <g fill="currentColor">
      <circle cx="9.5" cy="14" r="1.6"/>
      <circle cx="14" cy="14" r="1.6"/>
      <circle cx="18.5" cy="14" r="1.6"/>
    </g>
  </svg>`,

  completed: `<svg viewBox="0 0 28 28" aria-hidden="true">
    <circle cx="14" cy="14" r="13" fill="currentColor"/>
    <path d="m8.5 14.5 3.6 3.5 7.4-8" fill="none" stroke="var(--panel)"
      stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`,

  failed: `<svg viewBox="0 0 28 28" aria-hidden="true">
    <circle cx="14" cy="14" r="13" fill="currentColor"/>
    <path d="M14 7.5v8" stroke="var(--panel)" stroke-width="2.6" stroke-linecap="round"/>
    <circle cx="14" cy="20" r="1.6" fill="var(--panel)"/>
  </svg>`,

  idle: `<svg viewBox="0 0 28 28" aria-hidden="true">${ring('2.5 4')}</svg>`,
};
```

细节：

- 虚线环：`r=12`、`stroke-width=2`、`stroke-linecap=round`、`dasharray="2.5 4"`。不是“一个缺口”，是一圈均匀虚线。
- 完成/失败：`r=13` 的实心圆，直径 26px（28px 视口内上下左右各留 1px），勾/感叹号用 `--panel` 镂空。
- 完成勾：`m8.5 14.5 3.6 3.5 7.4-8`，线宽 2.4。
- 失败感叹号：竖线 `M14 7.5v8`（2.6）+ 点 `cx=14 cy=20 r=1.6`。
- 待处理三点：`9.5 / 14 / 18.5`，`r=1.6`。
- 圆点：进行中 `r=3.5`。

### 5.2 状态与颜色的完整映射

| 状态 | glyph | 颜色 | 状态词（`workerVerbs`） | 来源 |
|---|---|---|---|---|
| `running` | `running`（虚线环 + 中心点，2.4s 旋转） | `--ds-tone-team` | `Working..`，tone `accent` | `at:34`、`ar:134`、`ar:138-139` |
| `waiting` | `pending`（虚线环 + 三点） | `--ds-warn`（经 accent tone） | `Waiting` | `at:34`、`ar:135` |
| `queued` | `pending` | `--muted`（tone 为空） | `Queued`，tone `''` | `at:34`、`at:497` |
| `parked`（团队活跃） | `pending` | `--ds-warn` | `Waiting on sub-workers` | `at:34`、`at:497` |
| 需要输入（有 approval/input） | `pending` | `--ds-warn` | `Needs input`，tone `accent` | `at:492,496-497` |
| `completed` | `completed`（实心 + 勾） | `--ds-success` | `Done`，tone `success` | `at:34`、`ar:136` |
| `failed` | `failed`（实心 + !） | `--ds-danger` | `Failed`，tone `danger` | `at:34`、`ar:137` |
| `abandoned`（已解决） | `idle`（只有虚线环） | `--muted` | `Resolved`，tone `''` | `at:496-497` |
| `interrupted / paused / 未知` | `idle` | `--muted` | `statusNames[state]` | `at:496-497` |

状态词的颜色（`ar:72-75`）：

```css
.architect-worker-state[data-tone=accent]      { color: var(--ds-warn); }
.architect-worker-row:has(> [data-glyph=running])
  .architect-worker-state[data-tone=accent]     { color: var(--ds-tone-team); } /* 进行中优先团队色 */
.architect-worker-state[data-tone=success]     { color: var(--ds-success); }
.architect-worker-state[data-tone=danger]      { color: var(--ds-danger); }
```

也就是说：**进行中的状态词和图标是团队紫；需要输入/等待是琥珀；完成绿；失败红；已解决/闲置灰。**

### 5.3 动效

来源：`ar:138-139`。

```css
.architect-glyph-spin { transform-origin: 14px 14px; }
@media (prefers-reduced-motion: no-preference) {
  .architect-glyph-spin { animation: architect-glyph-spin 2.4s linear infinite; }
  @keyframes architect-glyph-spin { to { transform: rotate(360deg); } }
}
```

- 只有 `no-preference` 才转；`reduce` 时保留静态虚线环 + 中心点，仍能看懂“进行中”。
- 2.4s 一圈，线性；没有缓动，避免呼吸感。
- 待处理、完成、失败都不动。

### 5.4 落到 DSH 的颜色与 SVG 调整

| 参考 token | DSH 用法 | 注意 |
|---|---|---|
| `--ds-tone-team`（浅 `#5f35b3` / 深 `#b897fb`） | `--ah-team` 只有 `#b897fb`，浅色下当 2px 环太淡 | 局部定义 `--ah-team-run-ink: color-mix(in srgb, var(--ah-team) 58%, var(--ah-text))`；深色用 `--ah-team` 原值 |
| `--ds-success` | `--ah-ok-ink`（完成填充）/ `--ah-success` | 浅色下 `--ah-success` 对 32px 图形约 2.6:1，填充圆够用；文字用 `--ah-ok-ink` |
| `--ds-danger` | `--ah-danger-ink`（填充）/ `--ah-danger` | 浅色用 ink，深色可回到 `--ah-danger` |
| `--ds-warn` | `--ah-warn-ink`（文字）/ `--ah-warn`（图形） | 琥珀在浅底偏黄，环用 ink 更稳 |
| `--muted` | `--ah-ds-muted` / `--ah-ds-faint` | 已解决/闲置用 faint |
| `--panel`（镂空） | `--ah-page` 或 SVG `<mask>` | 参考的 `--panel` 是不透明面板色；玻璃上直接用会在 hover 时留下一个色块。更稳的是 mask 镂空，或接受 `--ah-page` 的轻微色差 |

**建议用 SVG，不要用 CSS 虚线边框**：CSS `border: 1.5px dashed` 的段数和缺口长度由浏览器按边框宽度计算，不受控，通常会变成粗短的虚线；参考的 `dasharray="2.5 4"` 在 r=12 的环上能得到约 12 段细密缺口（周长 75.4 / 6.5 ≈ 11.6）。若一定要纯 CSS，用 `border:1.5px dashed var(--ah-ds-border-strong); border-radius:50%`，接受它比参考粗。

### 5.5 32px 版本的 SVG

viewBox 不变，外层 32×32；所有坐标按 28 设计，浏览器自动放大。若想保持 32px 的线宽视觉不变，可把 `stroke-width` 从 2 调到 1.75，但**不建议**：28→32 的放大正好让 2px 环变成 2.3px，和 32px 图标更匹配。完成/失败圆的 `r=13` 在 32px 下是 29.7px 直径，仍然顶满。

---

## 6. 详情页

### 6.1 进入 / 退出

- 点击行：`this.selected = worker.id; this.paint(); loadMessages()`（`at:489`）。
- `paint()` 里三件事同时发生（`at:455-457`）：
  1. `.architect-back` 取消 `hidden`；
  2. `.architect-worker-list` 加 `hidden`；
  3. `.architect-worker-detail` 取消 `hidden`。
- 头部**不重挂**：标题仍是团队状态，计数和四个按钮仍在。工作智能体名在详情第一块 meta 里（`at:462`），不在头部。
- 返回：`selected=''`，重绘（`at:385`）；不会清空历史、不会重置滚动、不会还焦点。
- 详情页的关闭仍是右上角 ×；Esc 关闭整个浮层（`at:290`）。

> **与截图/产品的差异**：截图要的是“返回 + 工作智能体名”当标题。参考实现没有这么做。落地建议按截图改：详情头部 = 返回 + 工作智能体名 + 关闭，隐藏计数与团队控制（团队控制留在列表页）。这是**有意的产品改动**，不是源码行为。

### 6.2 返回按钮

| 项目 | 0.3.100 | 来源 | 落地 |
|---|---|---|---|
| 尺寸 | 24×24 | `ar:122` | 32×32 |
| 形状 | 方形 `.icon-button`（圆角 8） | `ds:346` | 圆形 `border-radius:50%` |
| 位置 | 头部最左，summary 之前 | `at:369` | 同；距左 12–16px |
| 图标 | `back`：`m11 5-7 7 7 7M4 12h16`，24 viewBox | `dm:55` | 15px；箭头朝左，不要旋转 |
| 背景 | 透明，hover `--raised` | `ar:123` | `--ah-ds-raised` + 1px `--ah-ds-border`；hover `--ah-ds-fill-hover` |
| 标签 | `aria-label="Back to workers"` | `at:369` | “返回工作智能体列表” |
| 焦点 | 打开详情时 `back.focus()` | `at:409` | 同；返回后把焦点还给行 |

**坑**：截稿时工作区里已有 `.ah-team-detail-back svg{transform:rotate(180deg)}`（`cl` 的 `.ah-team-detail-back` 规则），配的是朝右的 `icons.chevron`。如果图标本身已经朝左，再转 180° 就变成朝右。要么用朝右的 chevron 再转，要么用 `back` 箭头并去掉 transform；不要两者都做。

### 6.3 详情标题与 meta

参考的详情第一块（`at:462`；`ar:78-82`）：

| 元素 | 样式 | 来源 |
|---|---|---|
| meta 容器 | `display:flex; align-items:center; gap:10px; margin-bottom:18px` | `ar:78` |
| 智能体 logo | 25×25（`svg,img`），`flex-shrink:0` | `ar:79` |
| 文案列 | `flex-direction:column; gap:5px` | `ar:80` |
| 名称 | `strong`，12px（`--text-sm`），可换行 | `ar:81` |
| 副行 | `small`，10px（`--text-2xs`），`--muted`；内容 `模型 · 状态 [· Read only]` | `ar:82` |
| 队列原因 | `<small class="architect-worker-queue" role="status" data-tip>` | `at:462` |
| 错误 | `<small class="architect-worker-error" role="status">`，block、danger | `ar:151` |

落地建议：

- 返回 + 名称放同一行：`back 32` + `gap 10` + 名称 16/600 单行省略；下一行 12.5px 的 `agent · model · provider · N 回合`。
- 状态放在名称行下面或右上角一个小号状态词，不要再用 32px 大图标（列表已经用过了）。
- 如果保留 28px 状态圆，放在状态行左侧，尺寸缩到 28（截稿时工作区已有 `.ah-team-detail-status .ah-team-row-mark{width:28px;height:28px}` 的先例）。

### 6.4 正文容器与滚动

| 项目 | 0.3.100 | 来源 | 落地 |
|---|---|---|---|
| 滚动容器 | `.architect-panel-scroll`（与列表共用） | `ar:129` | `.ah-team-detail-body` 自己滚 |
| 内边距 | scroll `0 6px 8px` + detail `6px 8px 10px` = ▲上 6 / 左右 14 / 下 18 | `ar:129`、`ar:77` | `14px 16px 20px` |
| 正文宽度 | ▲372px（400 - 12 - 16） | 计算 | ▲448px（480 - 32） |
| 滚动行为 | `overflow:auto; overscroll-behavior:contain` | `ar:129` | 同 + `scrollbar-gutter:stable` |
| 手势 | 原生滚轮/触控板；无拖拽、无下拉刷新 | `ar:129` | 同 |
| 头部 | 在滚动区外，固定 | `at:369` | 同 |
| 底部渐隐 | 详情打开时移除 `is-overflowing` | `at:479` | 不做 |
| 初始位置 | 首次加载后 `scrollTop = scrollHeight`（底部，聊天语义） | `at:595` | 文档型详情建议 `0`（顶部）；若要聊天语义则保留底部 |
| 预加载 | 滚动到距顶 72px 内或上滚时加载更早 | `at:390-391` | 若详情是完整文档，不需要分页；若是对话，保留 |
| 回填 | 首屏不足一屏时自动加载更早，直到填满 | `at:602` | 可选 |

**建议：列表和详情各自拥有滚动容器**（截稿时工作区里的 `.ah-team-list` / `.ah-team-detail-body` 就是分开的），不要像参考那样共用一个。共用会导致：从详情返回列表时，列表停在详情的底部位置；两个视图的滚动高度互相污染。分开后，列表的滚动位置可以保留，返回时更自然。

### 6.5 Markdown 正文排版

参考实现有两套（这是缺陷，见 §6.8）：

**实时输出**（`.architect-worker-live` 被 `streamMarkdown()` 加了 `.markdown` 类，`sm:222`）：

| 元素 | 规则 | 来源 |
|---|---|---|
| 正文 | 11px / 1.65；`white-space:pre-wrap`；`overflow-wrap:anywhere` | `ar:93` |
| 段落 | `margin:0 0 14px` | `st:156` |
| h1–h4 | 13px / 600 / 1.25；h1/h2 15px；`margin:20px 0 10px` | `st:158-159` |
| 列表 | `margin:0 0 16px; padding-left:18px`；li `1px 0 4px 2px` | `st:160-162` |
| 引用 | `padding:8px 14px; border-radius:4px; background:--fill-hover; color:--muted` | `st:184` |
| 表格 | `border-collapse; width:100%; font-size:--thread-font(16px)` | `st:185-188` |
| 行内 code | `--fill-active` 底、`--radius-xs` 2px、`padding:2px 4px` | `st:166` |
| 代码块 | `--surface-sunken` 底、`--radius-md` 6px、`padding:var(--space-3)`≈12px、`line-height:1.55`、`font-size:--mono-size`=12px、`overflow:auto` | `st:163-165` |

**历史消息**（`architect-worker-message`）：正文 `<div>` **没有** `.markdown` 类（`at:576`），只有 `white-space:pre-wrap`；当它含 `<p>` 时才恢复 `normal`（`ar:92`）。因此历史里的标题/代码块用的是 UA 默认样式 + 详情级 `pre` 规则；重开详情和流式时的观感会不一致。

**落地建议**：统一给详情正文加 `.ah-team-detail-md`（或直接复用 `.markdown`），并用 DSH 令牌重写：

| 元素 | 建议值 | 令牌 |
|---|---|---|
| 正文 | 14px / 1.6 / `--ah-text`；`overflow-wrap:anywhere` | `--ah-ds-text-ui` 14 |
| 段落 | `margin:0 0 12px` | — |
| h1 / h2 | 16px / 600 / 1.35；`margin:20px 0 8px` | `--ah-ds-text-body` |
| h3 / h4 | 14px / 600；`margin:16px 0 6px` | `--ah-ds-text-ui` |
| 列表 | `margin:0 0 12px; padding-inline-start:20px` | — |
| 行内 code | 0.92em mono；`padding:2px 5px; border-radius:4px; background:--ah-ds-fill` | — |
| 代码块 | 12.5px / 1.55；`padding:10px 12px`；`border-radius:8px`；`background:--ah-ds-inner`；1px `--ah-ds-border`；`max-width:100%; overflow:auto` | — |
| 引用 | 左 2px `--ah-ds-border-strong`；`padding:2px 0 2px 12px`；`color:--ah-ds-muted` | — |
| 表格 | `width:100%; border-collapse:collapse; font-size:13px`；单元格 `padding:6px 8px`，底边 1px `--ah-ds-border` | `--ah-ds-text-meta` |
| 图片 | `max-width:100%; border-radius:8px` | — |

### 6.6 代码块（重点）

参考的 `pre` 规则（`ar:97`）：

```css
.architect-worker-detail pre {
  max-width: 100%;
  overflow: auto;
  font-size: var(--text-2xs);   /* 10px */
  padding: 10px;
}
```

它**只**负责宽度、滚动、字号、内边距；背景、圆角、行高来自 `.markdown pre`（`st:163`），而历史消息没有 `.markdown` 类，所以历史代码块**没有背景和圆角**。这就是“同一段代码，流式时有底，重开时没底”的原因。

落地必须补齐：

```css
.ah-team-detail-md pre {
  max-width: 100%;
  overflow: auto;
  margin: 12px 0 14px;
  padding: 10px 12px;
  border: 1px solid var(--ah-ds-border);
  border-radius: 8px;
  background: var(--ah-ds-inner);
  color: var(--ah-text);
  font: 12.5px/1.55 ui-monospace, SFMono-Regular, Consolas, monospace;
  tab-size: 2;
  -webkit-overflow-scrolling: touch;
}
.ah-team-detail-md pre code {
  font: inherit;
  white-space: pre;
}
```

注意：

- `pre` 只横向滚，**不要**设 `max-height`（参考没有）；超大输出由正文滚动承担。
- 代码块的 `overflow:auto` 会吃掉触控板的横向手势，这是预期；不要在外层再套一个滚动。
- 行内 code 不要继承代码块的背景/边框；用 `:not(pre) > code` 限定。
- 代码高亮如果由宿主提供，保留其 `span` 颜色；不要给 `code` 设 `color` 覆盖。

### 6.7 详情里的空 / 加载 / 错误

| 状态 | 参考文案 | 样式 | 来源 |
|---|---|---|---|
| 首次加载 | `Loading worker…` | `.architect-worker-empty`：11px / 1.6 / `--muted`；没有 spinner | `at:527`、`ar:98` |
| 没有消息 | `worker.error` → `worker.summary` → 排队中留空 → `Waiting for the worker’s first response.` | 同上；`:empty{display:none}` | `at:593`、`ar:99` |
| 加载失败 | `String(error)` | 同上，**仍是 muted，不是 danger**；`retry.hidden=false` | `at:597` |
| 重试按钮 | `Retry loading worker` | `.secondary-button.architect-history-retry`：10px；`margin-top:10px` | `at:388`、`ar:102`、`st:414-419` |
| 工作智能体自身报错 | `worker.error` | `.architect-worker-error`：block、danger、可换行 | `at:462`、`ar:151` |
| 团队级错误 | `team.error` + 跨机/裁剪提示 | `.architect-panel-error`：10px / 1.45 / danger；暂停/安静/重试等通知态 `.is-notice` 变 muted | `at:451-454`、`ar:128,150` |

落地建议：

- 加载：一行 `正在加载工作智能体…` + 一个 16px 的 `state-pulse` 点或 spinner，**延迟 200ms 出现**，避免闪烁。
- 空：区分三种文案（团队未启用 / 还没有 worker / worker 还没有输出），不要用同一个“暂无数据”。
- 错误：用 `--ah-danger-ink`，并保留重试；参考的 muted 错误是缺陷。
- 重试按钮用 `.ah-btn` 28px 高，不要用 10px 字的旧 `.secondary-button`。

### 6.8 参考实现里不要照抄的 4 个缺陷

1. **历史消息没有 `.markdown` 类**（`at:576`），导致标题、列表、代码块样式与流式不一致。落地统一加类。
2. **详情错误不红**（`ar:98` 的 `.architect-worker-empty` 是 muted）。落地用 danger。
3. **返回不还焦点、不重置滚动**（`at:385`）。落地把焦点还给行，并保留列表自己的滚动位置。
4. **关闭时焦点还给被 `display:none` 的 trigger**（`at:384`、`ad:76`）。落地聚焦 Agents dock item，或者关闭后把焦点交给 composer。

---

## 7. 空态、加载态、错误态总表

| 作用域 | 条件 | 参考文案 / 表现 | 来源 | 落地建议 |
|---|---|---|---|---|
| 整个浮层 | 没有 team | 面板根本不打开：`open()` 在 `!this.team` 时 return；`host.hidden = !team` | `at:366,422,426` | DSH 的“团队”入口始终在；没有团队时显示一句“尚未启用团队”+“打开团队设置”，不要空白浮层 |
| 列表 | 0 个 worker，`status==='ready'` | `Send a task to let the architect delegate the work.` | `at:483` | “发一个任务，让架构师开始分派工作。” |
| 列表 | 0 个 worker，其它状态 | `The architect is planning its first assignments.` | `at:483` | “架构师正在规划第一批分派。” |
| 列表 | 有 worker | 正常行；没有加载占位 | `at:482-500` | 行数据未到时用 3 行 72px 骨架？**不要**：参考没有骨架；最多一行“正在加载…” |
| 列表 | 模型目录加载中 | 仍用 fallback 模型名渲染，加载完再 paint | `at:392` | 同；不要闪空 |
| 详情 | 首次打开 | `Loading worker…` | `at:527` | “正在加载工作智能体…”；延迟 200ms |
| 详情 | 无消息 | `Waiting for the worker’s first response.`；queued 时留空 | `at:593` | 同上；queued 时显示“排队中，尚未开始” |
| 详情 | 加载失败 | 原始错误文字 + `Retry loading worker` | `at:597` | danger 文字 + “重新加载”按钮 |
| 详情 | worker 自身报错 | meta 里的 `.architect-worker-error` | `at:462` | 保留；不要和加载错误混在一起 |
| 团队级 | 有 `team.error` | 头部下方的 `.architect-panel-error` | `at:451-452` | 保留；长错误最多 2 行 + tooltip |
| 团队级 | 暂停/安静/重试中 | `.is-notice`，muted | `at:453-454` | 同；这不是错误，不要红 |
| 团队级 | 跨机裁剪 | “Some agent details were left out…” | `at:451` | 同；放在错误行或详情页顶部 |
| 团队消息 | 加载中 | `Loading team messages…` | `tmt:49` | 若保留，用 12px muted 一行 |
| 团队消息 | 空 | `No messages yet. Teammates can share questions and handoffs here.` | `tmt:66` | 或直接不显示入口 |
| 团队设置 | 加载中 | `Loading team setup…`（另一个 popover） | `at:58`、`ar:7` | 与本浮层无关，不要复用这句 |

**原则**：一个浮层里同时只允许一个“状态行”。不要头部一条错误、列表一条空态、详情一条加载；切视图时清掉上一个视图的临时状态。

---

## 8. 尺寸、响应式与最大高度

### 8.1 参考实现的三种外壳

| 外壳 | 宽度 | 最大高度 | 圆角 | 来源 |
|---|---|---|---|---|
| 独立 `.floating-menu` | `360px` | `calc(100vh - 24px)` | `var(--radius-md)`=6px | `st:642` |
| Agents flyout | `min(400px, calc(100vw - 96px))` | JS 内联 | `var(--ds-radius-card)`=16px | `ad:70`、`adt:383-385` |
| 嵌在 flyout 里的 panel | `width:auto` | `max-height:none` | 0 | `ad:75` |

### 8.2 flyout 的定位与高度（`adt:377-386`）

```ts
// 竖向 dock：浮层在 dock 左侧，与 Agents 项对齐
const right = header.right - dock.getBoundingClientRect().left + 10;
const top = Math.max(8, Math.min(box.top, innerHeight - 12 - Math.min(flyout.scrollHeight, 420)));
Object.assign(flyout.style, {
  right: `${Math.round(right)}px`,
  top: `${Math.round(top - header.top)}px`,
  maxHeight: `${Math.round(innerHeight - top - 12)}px`,
});

// 横向 dock（≤650px 的 header 行）：浮层在 dock 下方
Object.assign(flyout.style, {
  right: `${Math.round(Math.max(8, header.right - box.right))}px`,
  top: `${Math.round(box.bottom - header.top + 8)}px`,
  maxHeight: `${Math.round(innerHeight - box.bottom - 20)}px`,
});
```

要点：

- 顶部至少留 **8px**，底部留 **12px**（横向 dock 是 20px）。
- 竖向时给内容预留最多 **420px** 的高度预算；实际高度 = 视口 - top - 12。
- 浮层本身没有固定高度；内容少就矮，内容多就滚。
- 没有“全屏”分支。`@media(max-width:650px)` 只是把 dock 变成 header 里的一行（`ad:86-91`），浮层还是那张卡。

### 8.3 小窗口到底变不变全屏？

| 宽度 | 参考 | 截稿时本仓库（`@media(max-width:560px)`） | 建议 |
|---|---|---|---|
| > 650 | 400px 卡，dock 在右 | 480px 卡，`min(680, 100dvh-120)` | 保持 |
| 561–650 | 400px 卡，dock 在 header 行 | 480px 卡 / 视口 - 120 | 保持 |
| ≤ 560 | `min(400, 100vw - 96)`，仍留 96px 边距 | `100vw - 24px`，高 `100dvh - 24px`，右/下 12px；注意基础 `min(480, 100vw-24)` 在 560 处会被这条覆盖，宽度从 480 跳到 536 | **这是分歧**：要参考就保留 `min(480, 100vw - 24)` 继续缩小；要高可用性就保留近全屏；不要既叫“浮层”又铺满，也不要让宽度在 561→560 时反而变大 |
| ≤ 400 | 同上，宽度继续缩，标题省略 | 同上；计数可隐藏 | 隐藏计数，保按钮 |

`architect.css` 里只有两条媒体查询，都是 `prefers-reduced-motion`（`ar:115`、`ar:139`）；**没有任何宽度/高度断点**，所以参考不存在“小窗全屏”的源码分支。

**结论**：参考**不变全屏**；截稿时本仓库在 ≤560px 变成“近全屏卡”。本文建议：**≤560px 仍保留 12px 外边距的卡片**——沿用基础 `min(480px, 100vw - 24px)`，只把 `max-height` 放宽到 `calc(100dvh - 24px)`；这已经是“近全屏”，但不是无边框全屏。如果产品要手机 bottom sheet，再单独做，不要偷偷用同一个类。

### 8.4 落地的尺寸规则

```css
.ah-team-orchestrator.ah-pop {
  width: min(480px, calc(100vw - 24px));
  max-height: min(680px, calc(100dvh - 120px));
}
@media (max-width: 560px) {
  .ah-team-orchestrator.ah-pop {
    right: 12px !important;   /* 现有实现用内联 right/bottom，覆盖要 !important 或改 JS */
    bottom: 12px !important;
    /* 不要在这里写 width: calc(100vw - 24px)：
       基础规则已是 min(480px, 100vw - 24px)，再写 calc 会让 560px 时从 480 跳到 536。 */
    max-height: calc(100dvh - 24px);
  }
}
```

- `max-height` 必须落在**滚动的父级**（这里是 `.ah-pop`），否则子级 `overflow:auto` 不会生效。
- 面板本身 `display:flex; flex-direction:column; overflow:hidden; min-height:0`；列表/详情 `flex:1 1 auto; min-height:0; overflow:auto`。
- 头部 `flex:0 0 auto`；错误行也是 `flex:none`。
- 不要给列表设固定 `max-height`（参考没有）；由面板的 `max-height` 约束。
- 宽高都用 `dvh` 而不是 `vh`，避免移动端地址栏。

### 8.5 建议的断点验收矩阵

| 视口 | 期望 |
|---|---|
| 1280×820 | 480px 卡，右上/右下锚定；列表 8–9 行可见 |
| 800×600 | 480px 卡；`max-height: min(680, 480)`，列表滚动 |
| 560×700 | 480px 宽（base `min`；若保留 @560 的 `width:calc` 则是 536px，会跳宽），`max-height: 676`；头部 4 图标仍在一行 |
| 400×600 | 376px 宽；标题省略，计数可隐藏；行 72px 不变 |
| 320×480 | 296px 宽；4 个 26px 图标（含关闭）仍放得下；标题最多 1 行省略 |
| 高度 320 | 面板 max-height 296；头部 56 + 一行 72 可见；列表可滚 |

---

## 9. 落到 DSH 团队面板

### 9.1 迁移核对：旧结构 → 单一列表

调研早期（同一 checkout 的旧快照）里，本仓库的团队浮层是 `.ah-pop.ah-root.ah-team-orchestrator`（`cl`），列表视图由下面这些块组成。**截稿时并行 writer 已经删掉其中的 tabs、状态卡、会话卡、配置卡和四套列表，并开始写 `.ah-team-list` / `.ah-team-row*` / `.ah-team-detail-*`**；所以下表是“若你接手的版本还能搜到某个选择器，就按右列处理”的核对表，不是对当前代码的描述。

| 旧块（若仍存在） | 处理 | 原因 |
|---|---|---|
| `.ah-pop-head` + `.ah-team-header-chip` + `.ah-team-header-count` | 保留头部，**删状态 chip**；标题改成状态句 | 参考没有“标题 + 胶囊”两层 |
| `.ah-team-body` 里的 `.ah-team-status-card`（状态圆点 + 轮次 + 控制 + 摘要/错误） | **删**；控制按钮上移到头部，摘要/错误变成头部下一行 | 这是列表上方的第一张卡，视觉噪音最大 |
| `.ah-team-session-card`（当前会话 + 架构师入口 + 看板 + 刷新） | **删**；会话信息收进详情页 meta，入口收进右上角菜单 | 与“看团队进展”无关 |
| `.ah-team-config-section`（团队配置 + 成员 details） | **删**；需要时从设置/详情进入 | 配置不是高频信息 |
| `.ah-team-tabs`（工作/成员/任务/消息） | **删** | 目标就是“没有 tabs”；这四类内容变成行/详情/菜单 |
| `.ah-team-work-view` 的两段 `.ah-team-card > .ah-team-inner > .ah-status-list` | **删**；合并成一条 worker 行列表 | 卡中卡 + 两段分组是“杂乱”的主因 |
| `.ah-team-member-view` / `.ah-team-task-view` / `.ah-team-message-view` | **删**；成员=行，任务/消息进详情或独立面板 | 不要在一个浮层里塞四套列表 |
| `.ah-team-empty` | 保留，改成一行说明 | 空态仍在 |
| `WorkersPanel`（`.ah-workers-row` 手风琴） + `.ah-modal` | **改造**：行的数据挪到列表；展开内容挪到同层详情，去掉二次 modal | 参考没有二次弹窗 |

> 并行状态：截稿时 `cl` 里已经落地了一套 `.ah-team-list` / `.ah-team-row*` / `.ah-team-detail*`（例如 `.ah-team-row` 72px、`.ah-team-row-mark` 32px、`.ah-team-detail-back` 32px 圆形），但文件仍在被编辑。本文的类名与这套落地保持一致，**可直接沿用**；若并行 writer 最终改名，以“列表/行/详情”的语义为准，不要另起第三套。

### 9.2 建议的 DOM（列表视图）

```text
div.ah-pop.ah-root.ah-team-orchestrator[role="dialog"][aria-label="团队"]
├─ header.ah-pop-head
│  ├─ div.ah-pop-title
│  │  └─ div.ah-team-head-state[role="status"][aria-live="polite"]
│  │     ├─ span.ah-team-head-dot[data-state]        ← 可选；团队级状态点
│  │     └─ h2.ah-team-head-text                     ← “架构师正在工作…”
│  └─ div.ah-pop-actions.ah-team-head-actions
│     ├─ span.ah-team-header-count                   ← “12 项”
│     ├─ button.ah-icon-btn[data-team-action=pause]
│     ├─ button.ah-icon-btn[data-team-action=resume]
│     ├─ button.ah-icon-btn[data-team-action=stop]
│     ├─ button.ah-icon-btn[data-team-action=settings]
│     └─ button.ah-icon-btn[data-team-action=close]
├─ div.ah-team-alerts                             ← 团队错误/通知，最多 2 行
└─ div.ah-team-list-view
   └─ div.ah-team-list
      └─ button.ah-team-row × N
         ├─ span.ah-team-row-mark[data-state]
         │  ├─ svg
         │  └─ span.ah-team-row-logo
         ├─ span.ah-team-row-main
         │  ├─ strong.ah-team-row-title
         │  └─ small.ah-team-row-sub
         │     ├─ span.ah-team-row-status
         │     └─ span.ah-team-row-model
         └─ svg.ah-team-row-chevron
```

注意：参考没有 `role="list"`，容器只是一个 `div`，行是 `button`。不要给 `button` 硬加 `role="listitem"`（会覆盖 button 的交互语义）；若要语义化，用 `<ul><li><button>` 三层，而不是给 button 加 role。为了少改，建议保持 `<div class="ah-team-list">` + `<button>`。

### 9.3 建议的 DOM（详情视图）

```text
详情视图（条件渲染，无额外 wrapper）
├─ header.ah-pop-head
│  ├─ div.ah-pop-title                            ← flex:1; min-width:0
│  │  ├─ button.ah-team-detail-back[aria-label="返回列表"]
│  │  └─ h2.ah-team-detail-title                  ← 工作智能体名
│  └─ div.ah-pop-actions
│     └─ button.ah-icon-btn[data-team-action=close]
└─ div.ah-team-detail-body
   ├─ div.ah-team-detail-status                   ← 28px mark + 状态词
   ├─ p.ah-team-detail-meta                       ← agent · model · provider · N 回合
   ├─ details.ah-team-detail-section              ← 任务/写入范围（可折叠）
   ├─ details.ah-team-detail-section              ← 最新 checkpoint（可折叠）
   ├─ div.ah-team-detail-md                       ← Markdown 正文（流式 + 历史统一）
   └─ div.ah-team-detail-actions                  ← 继续对话 / 取消 / 重试等
```

- 详情头部**不要**再放计数和暂停/停止/设置；它们属于团队级，留在列表页。
- `.ah-team-detail-body` 是唯一滚动区；`header` 固定。
- 若保留 follow-up 输入框，放在 `.ah-team-detail-actions` 里，跟在正文后面；不要做 sticky footer（会再切出一个滚动层）。

### 9.4 行的数据契约

每个行对象至少需要：

| 字段 | 用途 | 现有数据来源 |
|---|---|---|
| `id` | key、aria-controls | `worker.id` |
| `title` | 标题 | `worker.name`（截断 42） |
| `status` | 决定 mark/颜色/状态词 | `worker.status` + `worker.checkpoint.blocker` |
| `statusLabel` | 副行状态词 | `workerStatusText(worker)`（`cl`） |
| `subtitle` | 副行模型/agent | `modelNameOf(...)`、`worker.agent`、`providerNameOf(...)` |
| `provider` | 14px 徽标 | `worker.providerId` / provider logo |
| `indent` | 子 worker 缩进 | `worker.parentWorker`（DSH 若有） |
| `error` | 行内错误（可选） | `worker.error` |
| `turns` | 详情 meta | `worker.turns` |
| `sessionId` | 详情 meta | `worker.sessionId` |
| `transcript` | 详情正文 | `worker.transcript` |
| `checkpoint` | 详情折叠块 | `worker.checkpoint` |
| `liveOutput` | 流式正文 | `worker.liveOutput` |
| `approvals` | 详情审批 | `data.approvals` |

`workerStatusText` / `workerStatusClass` 已有一套中文词（运行中/等待子任务/失败/完成…），可以直接作为 `statusLabel` 的基础，但**颜色映射要改**：截稿时 `failed` 也走 `is-warn`（`cl` 的 `workerStatusClass`），而参考是 danger。见 §9.5。

### 9.5 状态映射（本仓库 → 参考）

| 本仓库状态 | 参考 glyph / class | 参考颜色 | 建议中文状态词 | 备注 |
|---|---|---|---|---|
| `running` | `running` / `.is-running` | team 紫 | 工作中… | 保留旋转；不要用蓝色 `--ah-info`（截稿时实现用了 blue，和参考不一致） |
| `waiting` | `pending` / `.is-warn` | warn | 等待中 | |
| `queued` | `pending` / `.is-warn` | muted 或 warn | 排队中 | 参考 queued 是 muted；有队列原因时用 warn + tooltip |
| `parked`（团队活跃） | `pending` / `.is-warn` | warn | 等待子任务… | |
| `parked`（团队不活跃）→ paused | `idle` / `.is-idle` | muted | 已暂停 | 参考 `workerState()` 会把它映射成 paused |
| `completed` | `completed` / `.is-done` | success | 完成 | |
| `failed` | `failed` / `.is-danger` | danger | 失败 | 截稿时实现映射成 warn，要改 |
| `interrupted` / `cancelled` | `idle` / `.is-idle` 或 `.is-danger` | muted / danger | 需要关注 | 参考 `interrupted` 落到 idle；产品若想强调，用 danger |
| `checkpoint.blocker` | `pending` / `.is-warn` | warn | 需要关注 | 参考没有 blocker 单独图形，用 pending 即可 |
| 没有 worker | — | — | — | 显示空态，不要伪造一行 |

> 截稿时 `markToneOf()` 把 `queued` / `waiting` / `parked` **都**映射成 `is-running`（虚线 + 中心点，蓝），结果“排队中”也在转。按参考拆开：`running` → `is-running`（中心点，团队色）；`waiting` / `parked` → `is-pending`（三点，warn）；`queued` → `is-pending`（三点，muted 或 warn）；`completed` → `is-done`；`failed` → `is-danger`；其余 → `is-idle`。缺的正是 `.is-pending` 的三点规则。

### 9.6 头部映射

`cl` 里的类名正在从旧结构迁到新结构；下表左列是目标，右列是“旧版/新版都可能出现”的落点，按实际选择器检索。

| 参考元素 | DSH 对应（旧版 → 新版） | 改法 |
|---|---|---|
| 状态句标题 | 旧版 `.ah-team-header-chip` + `.ah-team-snapshot-state`；新版 `.ah-team-head-text` | 新版已经就位；若还有 chip，删掉，只留状态句 |
| 计数 | `.ah-team-header-count` | 已显示行数 `${agentRows.length} 项`；`title` 放 `teamCounts().breakdown` + 轮次 |
| 暂停/停止/继续 | 旧版 `.ah-team-snapshot-controls` 的文字按钮；新版 `.ah-team-head-actions [data-team-action]` | 26px 图标；可见性沿用 `teamControlButtons` 的状态机 |
| 设置 | `[data-team-settings]` | 齿轮，打开现有 `TeamModal` / 团队设置 |
| 关闭 | `.ah-pop-actions` 的 close | 保留，最右 |
| 错误 | `.ah-team-overview-error` / `.ah-team-control-error` | 合并到头部下方一行，最多 2 行 |
| 会话/配置/看板/消息 | 旧版 `.ah-team-session-card` / `.ah-team-config-section`；新版 `[data-team-panel=board]` / `[data-team-panel=messages]` | 会话/配置进详情；看板/消息收进 `⋯`，不要各占一个头部图标 |

### 9.7 计数该用哪个数

`teamCounts()` 返回 `workers` / `tasks` / `runningWorkers` / `inProgressTasks` / `reviewTasks` / `working` / `pendingApprovals`。本浮层的行如果是 worker，就用 `counts.workers`；如果产品坚持“任务”叙事，就把行改成 task 行，二者不要混。参考是 worker 行 + “tasks” 文案，本身就是含糊的；DSH 最好明确成“12 个工作智能体”或“12 项任务”。

---

## 10. 直接可用的 CSS 要点

> 下面的值按 §0.1 的落地列写：480px 浮层、56px 头部、72px 行、32px mark、16/13 两行文字、32px 圆形返回、14px 正文。颜色/圆角/阴影/动效全部走本仓库已有的 `--ah-*` / `--ah-ds-*`，不新增第二套令牌。可以直接粘到 `cl` 的团队样式区，再按实际类名微调。

### 10.1 外壳与头部

```css
.ah-team-orchestrator.ah-pop {
  --ah-team-gutter: 16px;
  --ah-team-row-h: 72px;
  --ah-team-row-radius: 10px;
  --ah-team-mark: 32px;
  --ah-team-run-ink: color-mix(in srgb, var(--ah-team) 58%, var(--ah-text));
  display: flex;
  flex-direction: column;
  width: min(480px, calc(100vw - 24px));
  max-height: min(680px, calc(100dvh - 120px));
  padding: 0;
  overflow: hidden;
  overscroll-behavior: contain;
  border-radius: var(--ah-ds-radius-card);
}
.ah-team-orchestrator,
.ah-team-orchestrator * { box-sizing: border-box; }
body[data-ds-dark-theme] .ah-team-orchestrator { --ah-team-run-ink: var(--ah-team); }

.ah-team-orchestrator > .ah-pop-head {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
  min-height: 56px;
  margin: 0;
  padding: 0 8px 0 var(--ah-team-gutter);
  gap: 6px;
  border-bottom: 1px solid var(--ah-ds-border); /* 参考无；DSH 滚动列表需要弱分隔 */
  background: transparent;
}
.ah-team-orchestrator > .ah-pop-head .ah-pop-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
}
.ah-team-head-state {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
}
.ah-team-head-text {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: .01em;
  color: var(--ah-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ah-team-header-count {
  flex: none;
  padding-inline-end: 4px;
  color: var(--ah-ds-faint);
  font-size: var(--ah-ds-text-meta);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ah-team-orchestrator .ah-pop-actions { gap: 2px; flex: 0 0 auto; }
.ah-team-head-actions .ah-icon-btn {
  width: 26px;
  height: 26px;
  border-radius: var(--ah-ds-radius-control);
  color: var(--ah-ds-muted);
}
.ah-team-head-actions .ah-icon-btn:hover:not(:disabled) {
  color: var(--ah-text);
  background: var(--ah-ds-row-hover);
}
.ah-team-head-actions .ah-icon-btn svg { width: 14px; height: 14px; }
.ah-team-head-actions .ah-icon-btn:disabled { opacity: .45; }
```

### 10.2 列表与行

```css
.ah-team-list-view {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}
.ah-team-list {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 8px;
  scrollbar-gutter: stable;
}
.ah-team-list::-webkit-scrollbar { width: 6px; }
.ah-team-list::-webkit-scrollbar-thumb {
  background: var(--ah-ds-border-strong);
  border-radius: 3px;
}

.ah-team-row {
  display: flex;
  align-items: center;
  gap: 14px;
  width: 100%;
  min-height: var(--ah-team-row-h);
  padding: 0 8px 0 var(--ah-team-gutter);
  border: 0;
  border-radius: var(--ah-team-row-radius);
  background: transparent;
  color: inherit;
  text-align: start;
  cursor: pointer;
  transition: background-color var(--ah-ds-ease-out) var(--ah-ds-ease-out-curve);
}
.ah-team-row:hover { background: var(--ah-ds-row-hover); }
.ah-team-row:active { background: var(--ah-ds-row-press); }
.ah-team-row:focus-visible {
  outline: 2px solid var(--ah-accent);
  outline-offset: -2px;
}
.ah-team-row:disabled { opacity: .5; cursor: default; }

.ah-team-row-mark {
  position: relative;
  display: grid;
  place-items: center;
  flex: none;
  width: var(--ah-team-mark);
  height: var(--ah-team-mark);
  color: var(--ah-ds-muted);
}
.ah-team-row-mark > svg { display: block; width: 100%; height: 100%; }
.ah-team-row-mark[data-state=running]   { color: var(--ah-team-run-ink); }
.ah-team-row-mark[data-state=pending]   { color: var(--ah-warn-ink); }
.ah-team-row-mark[data-state=completed] { color: var(--ah-ok-ink); }
.ah-team-row-mark[data-state=failed]    { color: var(--ah-danger-ink); }
.ah-team-row-mark[data-state=idle]      { color: var(--ah-ds-faint); }

/* 若沿用现有的 .is-* 类：把上面的 [data-state=…] 换成 .is-running/.is-pending/
   .is-done/.is-danger/.is-idle 即可；补一个三点规则给排队/等待： */
.ah-team-row-mark.is-pending::after {
  content: "";
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: currentColor;
  box-shadow: -6px 0 0 currentColor, 6px 0 0 currentColor;
}

.ah-team-row-logo {
  position: absolute;
  right: -3px;
  bottom: -3px;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--ah-page);
  box-shadow: 0 0 0 1px var(--ah-ds-border);
}
.ah-team-row-logo > svg,
.ah-team-row-logo > img { width: 14px; height: 14px; border-radius: 50%; }

.ah-team-row-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1;
  min-width: 0;
}
.ah-team-row-title {
  min-width: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--ah-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ah-team-row-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  line-height: 1.4;
  color: var(--ah-ds-muted);
}
.ah-team-row-status { flex: none; font-weight: 500; }
.ah-team-row-status.is-running { color: var(--ah-team-run-ink); }
.ah-team-row-status.is-done    { color: var(--ah-ok-ink); }
.ah-team-row-status.is-danger  { color: var(--ah-danger-ink); }
.ah-team-row-status.is-warn    { color: var(--ah-warn-ink); }
.ah-team-row-status.is-idle    { color: var(--ah-ds-faint); }
.ah-team-row-model {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ah-team-row-chevron {
  flex: none;
  width: 16px;
  height: 16px;
  color: var(--ah-ds-glyph-faint);
}
```

### 10.3 详情

```css
.ah-team-detail-back {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--ah-ds-border);
  border-radius: 50%;
  background: var(--ah-ds-raised);
  color: var(--ah-text);
  cursor: pointer;
}
.ah-team-detail-back:hover { background: var(--ah-ds-fill-hover); }
.ah-team-detail-back svg { width: 15px; height: 15px; } /* 箭头本身朝左，不要再 rotate */

.ah-team-detail-title {
  flex: 1;
  min-width: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: .01em;
  color: var(--ah-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ah-team-detail-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 14px 16px 20px;
  scrollbar-gutter: stable;
}
.ah-team-detail-body::-webkit-scrollbar { width: 6px; }
.ah-team-detail-body::-webkit-scrollbar-thumb {
  background: var(--ah-ds-border-strong);
  border-radius: 3px;
}
.ah-team-detail-status {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  color: var(--ah-ds-muted);
  font-size: 14px;
}
.ah-team-detail-status .ah-team-row-mark { width: 28px; height: 28px; }
.ah-team-detail-meta {
  min-width: 0;
  margin: 0;
  color: var(--ah-ds-faint);
  font-size: 12.5px;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ah-team-detail-section {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.ah-team-detail-section > h4 {
  margin: 0;
  color: var(--ah-ds-muted);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: .02em;
  line-height: 1.3;
}
.ah-team-detail-text {
  margin: 0;
  color: var(--ah-text);
  font-size: 14px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.ah-team-detail-text.is-error { color: var(--ah-danger-ink); }
.ah-team-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 2px;
}
.ah-team-detail-actions .ah-btn {
  min-height: 34px;
  padding: 0 14px;
  border-radius: var(--ah-ds-radius-inner);
  font-size: 13px;
}
```

### 10.4 详情 Markdown

```css
.ah-team-detail-md {
  min-width: 0;
  color: var(--ah-text);
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.ah-team-detail-md > :first-child { margin-top: 0; }
.ah-team-detail-md > :last-child { margin-bottom: 0; }
.ah-team-detail-md p { margin: 0 0 12px; }
.ah-team-detail-md h1,
.ah-team-detail-md h2 {
  margin: 20px 0 8px;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--ah-text);
}
.ah-team-detail-md h3,
.ah-team-detail-md h4 {
  margin: 16px 0 6px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
}
.ah-team-detail-md ul,
.ah-team-detail-md ol { margin: 0 0 12px; padding-inline-start: 20px; }
.ah-team-detail-md li { padding: 1px 0 3px; }
.ah-team-detail-md li::marker { color: var(--ah-ds-muted); }
.ah-team-detail-md blockquote {
  margin: 12px 0;
  padding: 2px 0 2px 12px;
  border-inline-start: 2px solid var(--ah-ds-border-strong);
  color: var(--ah-ds-muted);
}
.ah-team-detail-md a {
  color: var(--ah-accent);
  text-underline-offset: 2px;
}
.ah-team-detail-md table {
  width: 100%;
  margin: 0 0 12px;
  border-collapse: collapse;
  font-size: 13px;
}
.ah-team-detail-md th,
.ah-team-detail-md td {
  padding: 6px 8px;
  border-bottom: 1px solid var(--ah-ds-border);
  text-align: start;
}
.ah-team-detail-md th { color: var(--ah-ds-muted); font-weight: 500; }
.ah-team-detail-md img { max-width: 100%; border-radius: 8px; }

.ah-team-detail-md pre {
  max-width: 100%;
  margin: 12px 0 14px;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--ah-ds-border);
  border-radius: 8px;
  background: var(--ah-ds-inner);
  color: var(--ah-text);
  font: 12.5px/1.55 ui-monospace, SFMono-Regular, Consolas, monospace;
  tab-size: 2;
}
.ah-team-detail-md pre code { font: inherit; white-space: pre; }
.ah-team-detail-md :not(pre) > code {
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--ah-ds-fill);
  font: 0.92em/1.4 ui-monospace, SFMono-Regular, Consolas, monospace;
}
```

### 10.5 响应式与动效

```css
@media (max-width: 560px) {
  .ah-team-orchestrator.ah-pop {
    right: 12px !important;
    bottom: 12px !important;
    max-height: calc(100dvh - 24px);
  }
  .ah-team-orchestrator > .ah-pop-head { padding-inline: 12px 6px; }
  .ah-team-list { padding: 6px 4px 8px; }
  .ah-team-row { padding-left: 12px; padding-right: 4px; gap: 12px; }
  .ah-team-detail-body { padding-inline: 12px; }
}
@media (max-width: 400px) {
  .ah-team-header-count { display: none; }
}

.ah-team-glyph-spin { transform-origin: 14px 14px; }
@media (prefers-reduced-motion: no-preference) {
  .ah-team-glyph-spin { animation: ah-team-spin 2.4s linear infinite; }
  @keyframes ah-team-spin { to { transform: rotate(360deg); } }
}
@media (prefers-reduced-motion: reduce) {
  .ah-team-row { transition: none; }
  .ah-team-glyph-spin { animation: none; }
}
```

### 10.6 哪些可以照搬，哪些必须换

| 参考值 / 写法 | 能否照搬 | 本仓库替换 |
|---|---|---|
| 行高 64px | ✗（和截图不符） | 72px（`min-height`） |
| 标题 13/500、副行 11px | ✗（太小） | 16/600 + 13；或严格对齐改回 13/500 + 11 |
| 状态图标 28px | ✓ 结构，✗ 尺寸 | 32px；viewBox 不变 |
| 120ms/180ms 的 ease | ✓ 思想 | `--ah-ds-ease-in` / `--ah-ds-ease-out` + `--ah-ds-ease-out-curve` |
| 整行 hover、无分隔线、无选中 | ✓ | `--ah-ds-row-hover` |
| 24px 图标按钮 / 13px 图标 | ✗（触控太小） | 26 / 14 |
| 38px 头部 | ✗（太挤） | 56px |
| 400px 浮层 | ✓ 可，✗ 宽 | 480px（或 400，只要正文 ≥ 360） |
| 6px 面板 padding（独立） | ✗（DSH 用 `.ah-pop`） | 0；`.ah-pop` 自己控制 |
| `--ds-tone-team / --ds-success / --ds-danger / --ds-warn` | ✗ | `--ah-team`（+ ink mix）/ `--ah-ok-ink` / `--ah-danger-ink` / `--ah-warn-ink` |
| `--panel` 镂空 | ✗ | `--ah-page` 或 SVG mask |
| `--text-*` rem 阶 | ✗ | `--ah-ds-text-*` px 阶 |
| `.markdown pre` 的 `--surface-sunken`、6px 圆角 | ✗（DSH 无此 token） | `--ah-ds-inner`、8px 圆角、1px 边框 |
| 10px 正文 / 10px 代码 | ✗（不可读） | 14px 正文 / 12.5px 代码 |
| 24px 方形返回 | ✗（截图要圆） | 32px 圆形 |
| 共用滚动容器 | ✗（会串位置） | 列表和详情各自滚动 |
| 底部 24px 渐隐 | ✓ 可，✗ 建议 | 不做；或 16px 且只在列表 |
| 原生滚动条 + `scrollbar-gutter:stable` | ✓ | 6px 细滚动条 + stable |

---

## 11. 验收清单

> 本文只做静态规格与源码核对，**没有运行应用、没有跑测试**。下面是对 writer 的验收建议。

**结构**

- [ ] 列表视图里 `document.querySelectorAll('.ah-team-tabs, .ah-team-card, .ah-team-inner').length === 0`（或至少不在列表主路径）。
- [ ] 只有一个主滚动区；头部不随内容滚动。
- [ ] 头部正好 4 个图标按钮（暂停/继续算同一个位置）+ 关闭；没有多余的文字控制。
- [ ] 计数与行数一致；单数时文案正确。
- [ ] 点击行 → 同一浮层内出现详情；再点返回 → 列表，URL/滚动不跳。
- [ ] 详情里能看到 28/32px 状态、标题、meta、正文；没有二次 modal。

**视觉**

- [ ] 72px 行高，16/13 两行，32px 状态圆，14px 徽标，16px chevron。
- [ ] hover 是整行浅底；没有分隔线；行之间没有 gap。
- [ ] 完成/进行中/失败/待处理/已解决 5 种状态在一屏内可区分。
- [ ] 长标题、长模型名都省略，不换行、不撑宽。
- [ ] 代码块横向滚动，背景/边框/圆角在流式与重开后一致。
- [ ] 亮色/暗色都检查状态色对比；`--ah-team` 在亮色下不糊。

**交互**

- [ ] 暂停后按钮变继续；停止后按钮消失或变继续；设置对 auto 团队隐藏。
- [ ] 执行中按钮 disabled；执行完恢复。
- [ ] Esc 在列表关闭；在详情先返回（建议）或关闭（参考）。
- [ ] 返回后焦点回到刚才的行；关闭后焦点不回隐藏元素。
- [ ] 触屏上 hover 不粘住（`@media (hover:hover)` 可选）。

**尺寸**

- [ ] 1280/800/560/400/320 宽；600/480/320 高。
- [ ] 无全屏意外；≤560 的决定与产品一致。
- [ ] 320px 下 4 个图标不换行；计数在 ≤400 隐藏。

**可访问性**

- [ ] 头部状态/计数有 `aria-live`（或至少状态变化可被读出）。
- [ ] 行按钮的可访问名包含标题 + 状态；图标 `aria-hidden`。
- [ ] 错误 `role="alert"`，通知 `role="status"`。
- [ ] 键盘 Tab 能走完 4 个按钮 → 行 → 详情返回 → 关闭。

---

## 12. 关键证据原文

> 下面是为了核对数值而摘的原文；`…` 表示省略，换行只为可读。完整上下文见对应文件行。

**A. 头部布局（`ar:118-124`）**

```css
.architect-panel-heading { display: flex; align-items: center; gap: 6px; padding: 8px 8px 6px 14px; flex-shrink: 0; }
.architect-panel-summary { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); font-size: var(--text-md); font-weight: 650; }
.architect-panel-count { flex: none; color: var(--muted); font-size: var(--text-xs); font-variant-numeric: tabular-nums; margin-right: 2px; }
.architect-panel-controls { display: flex; align-items: center; gap: 1px; flex: none; }
.architect-panel-heading .icon-button { width: 24px; height: 24px; color: var(--muted); }
.architect-panel-heading .icon-button:hover:not(:disabled) { color: var(--text); background: var(--raised); }
.architect-panel-heading .icon-button .icon { width: 13px; height: 13px; }
```

**B. 行（`ar:131-148`）**

```css
.architect-worker-row { display: flex; width: 100%; height: 64px; align-items: center; justify-content: flex-start; text-align: left; gap: 12px; padding: 0 8px; border-radius: 0; }
.architect-worker-glyph { position: relative; display: flex; flex: none; width: 28px; height: 28px; color: var(--muted); }
.architect-worker-glyph > svg { width: 28px; height: 28px; }
.architect-worker-row .architect-worker-copy strong { font-size: var(--text-md); font-weight: 500; }
.architect-worker-row .architect-worker-copy small { font-size: var(--text-xs); }
.architect-worker-copy { display: flex; align-items: baseline; gap: 7px; min-width: 0; flex: 1; }
.architect-worker-row > .icon { width: 11px; height: 11px; color: var(--muted); }
```

**C. 行 hover 与状态色（`ar:70-75`、`ar:134-137`；pending 的 warn 在 `ar:135`）**

```css
.architect-worker-row:hover { background: color-mix(in srgb, var(--raised) 70%, transparent); }
.architect-worker-state[data-tone=accent] { color: var(--ds-warn); }
.architect-worker-row:has(> [data-glyph=running]) .architect-worker-state[data-tone=accent] { color: var(--ds-tone-team); }
.architect-worker-glyph[data-glyph=running] { color: var(--ds-tone-team); }
.architect-worker-glyph[data-glyph=completed] { color: var(--ds-success); }
.architect-worker-glyph[data-glyph=failed] { color: var(--ds-danger); }
.architect-worker-row:has(.architect-worker-state[data-tone=accent]) > .architect-worker-glyph[data-glyph=pending] { color: var(--ds-warn); }
```

**D. 头部行为（`at:440-446`）**

```ts
panel.querySelector<HTMLElement>('.architect-panel-summary')!.textContent =
  heldUntil ? `Usage limit, resumes at ${resetTime(heldUntil)}`
  : teamActive(team) ? 'Architect is working…'
  : statusNames[team.status];
count.textContent = `${team.workers.length} ${team.workers.length === 1 ? 'task' : 'tasks'}`;
count.title = `Round ${team.round}`;
panel.querySelector<HTMLButtonElement>('[data-team-control=pause]')!.hidden = !teamActive(team) || remote;
panel.querySelector<HTMLButtonElement>('[data-team-control=stop]')!.hidden = remote || (!teamActive(team) && team.status !== 'paused');
const resumable = ['paused', 'failed', 'interrupted'].includes(team.status);
panel.querySelector<HTMLButtonElement>('[data-team-control=resume]')!.hidden = !resumable;
```

**E. 空列表与行缩进（`at:482-489`）**

```ts
const list = panel.querySelector<HTMLElement>('.architect-worker-list')!;
if (!team.workers.length) {
  list.textContent = team.status === 'ready'
    ? 'Send a task to let the architect delegate the work.'
    : 'The architect is planning its first assignments.';
  return;
}
if (!this.rows.size) list.replaceChildren();
const ordered = team.workers.filter(w => !w.parentWorker)
  .flatMap(parent => [parent, ...team.workers.filter(w => w.parentWorker === parent.id)]);
...
if (worker.parentWorker) row.style.paddingInlineStart = '32px';
```

**F. 详情布局（`ar:77-82`、`ar:87-98`）**

```css
.architect-worker-detail { padding: 6px 8px 10px; }
.architect-worker-meta { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; }
.architect-worker-meta > svg, .architect-worker-meta > img { width: 25px; height: 25px; flex-shrink: 0; }
.architect-worker-meta strong { font-size: var(--text-sm); overflow-wrap: anywhere; }
.architect-worker-meta small { font-size: var(--text-2xs); color: var(--muted); }
.architect-worker-message { margin-bottom: 16px; font-size: var(--text-xs); line-height: 1.65; overflow-wrap: anywhere; }
.architect-worker-live { font-size: var(--text-xs); line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.architect-worker-detail pre { max-width: 100%; overflow: auto; font-size: var(--text-2xs); padding: 10px; }
```

**G. 详情空/错误（`at:527`、`at:593`、`at:597`）**

```ts
if (initial) empty.textContent = 'Loading worker…';
...
empty.textContent = !this.historyMessages.size && !live?.text
  ? worker.error || worker.summary || (worker.status === 'queued' ? '' : 'Waiting for the worker’s first response.')
  : '';
...
catch (error) {
  if (current()) {
    empty.textContent = String(error instanceof Error ? error.message : error);
    retry.hidden = false;
  }
}
```

**H. 历史消息没有 `.markdown` 类（`at:576` / `at:621` / `sm:222`）**

```ts
// 历史
const body = document.createElement('div');
article.append(label, body);
bindFileLinkContext(body, fileContext);
void markdown(body, message.content, scroll);

// 实时
streamMarkdown(output, live?.text ?? '', panel.querySelector<HTMLElement>('.architect-panel-scroll')!);
...
if (!state.formatted) state.target.classList.add('markdown');
```

**I. 外壳宽度与最大高度（`ad:70` / `adt:383-385` / `st:642`）**

```css
.agents-flyout { position:absolute; z-index:8; width:min(400px,calc(100vw - 96px)); display:flex; flex-direction:column; overflow:hidden; border-radius:var(--ds-radius-card); color:var(--text); text-align:left; cursor:auto }
```

```ts
Object.assign(flyout.style, {
  right: `${Math.round(right)}px`,
  top: `${Math.round(top - header.top)}px`,
  maxHeight: `${Math.round(innerHeight - top - 12)}px`,
});
```

```css
.floating-menu{position:fixed;z-index:80;display:flex;flex-direction:column;width:360px;max-height:calc(100vh - 24px);padding:6px;overflow:hidden;border-radius:var(--radius-md);background:var(--glass-warm);backdrop-filter:blur(26px) saturate(1.45);-webkit-backdrop-filter:blur(26px) saturate(1.45);box-shadow:0 18px 48px -12px var(--glass-shadow-deep),0 4px 12px -5px var(--glass-shadow-near);color:var(--text);font-size:var(--text-sm);isolation:isolate;opacity:1;transform:none}
```

**J. 图标路径（`dm:16,37,40,55`）**

```ts
close: '<path d="m6 6 12 12M6 18 18 6"/>',
pause: '<path d="M9 5v14M15 5v14"/>',
stop:  '<rect x="6" y="6" width="12" height="12" rx="2"/>',
back:  '<path d="m11 5-7 7 7 7M4 12h16"/>',
```

---

## 附：一句话给 writer

**把“状态卡 + 4 个 tab + 四套列表 + 二次 modal”全部拿掉，只留“头部一行 + 一条 72px 的行列表 + 同层详情”；行里只放 32px 状态圆、16/13 两行字、一个 chevron；详情只留返回、标题、一个滚动正文。**
