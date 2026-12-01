# PandaCode 0.3.100 UI 规格提取与 DSH 映射

> **用途**：给下一个只改 `dsh-agent-hub/client/client.js` 的 writer 照着改。本文只做规格与差异地图，不修改 `client/**`、`src/**`、`test/**`、`tools/**`。
>
> **参考基线（只读）**：`pandacode-src/pandacode-0.3.100`。
> **我方基线**：`dsh-agent-hub/client/client.js`（下称 `cl`），**2026-12-02 01:03:22 的快照**（1,484,553 bytes / 19,495 行 / Git blob `71dcc22`）。
>
> **快照警告**：并行 writer 已把 PandaCode 的 `--ah-ds-*` 令牌层从 `.ah-team-orchestrator` 提升到 `.ah-root`，并迁移了 `input/btn/seg/chip/dot/team-tabs` 的一部分（见 `cl:41-46`、`cl:107-164`）。下表把这类改动记为「已落地」，**不重复建议**；行号会随并行编辑漂移，改前请用选择器检索，本文的选择器名是稳定锚点。

## 0. 证据约定与结论摘要

**文件缩写**（全部为仓库相对路径）：

| 缩写 | 文件 | 行数 |
|---|---|---|
| `ds` | `pandacode-src/pandacode-0.3.100/src/design-system.css` | 409 |
| `st` | `.../src/styles.css` | 1013 |
| `tok` | `.../src/tokens.css` | 29 |
| `mo` | `.../src/motion.css` | 170 |
| `ui` | `.../src/ui-size.css` | 8 |
| `at` | `.../src/agent-teams.css` | 40 |
| `ar` | `.../src/architect.css` | 151 |
| `ad` | `.../src/agents-dock.css` | 52 |
| `ab` | `.../src/approval-bar.css` | 33 |
| `mp` | `.../src/model-picker.css` | 139 |
| `rc` | `.../src/redesign/conversation.css` | 202 |
| `cl` | `dsh-agent-hub/client/client.js` | 19,495（快照 `71dcc22`） |

**换算**：PandaCode 的 `rem` 以 `:root{font-size:calc(14px * var(--ui-scale,1))}` 为基准（`ui:1`），所以 `1rem=14px`；`--text-xs=.7857rem=11px`、`--text-sm=.8571rem=12px`、`--text-md=.9286rem=13px`、`--text-lg=1.0714rem=15px`（`tok:3`）。本文的 px 都是这个基准下的源码值或标注「计算」的求和。

**结论摘要**：

1. **令牌值已经不需要再抄一遍**：`cl:41` 已迁移的那批 `--ah-ds-*` 与 `ds:27-100` 的对应值逐项一致（含浅/深覆盖）；真正的缺口是**消费端**——`--ah-ds-text-title/-row-lg/-body/-sub`、`--ah-ds-row-h/-h-sub/-pad-*/-gap`、`--ah-ds-card-pad`、`--ah-ds-section-gap`、`--ah-ds-track-strong`、`--ah-ds-row-ink` 在快照里**只定义、没有第二处引用**（全文件扫描）。
2. **按钮只差圆角**：`cl:113` 已是 36px 高 / 8px 圆角，PandaCode `.ds-btn` 是 36px 高 / **10px** 圆角（`ds:266,271`），而 `cl:113` 误用了 `--ah-ds-radius-control`（8）而不是 `--ah-ds-radius-inner`（10）。
3. **团队行牌仍是旧阶梯**：`cl:555-556` 的 14.5/500 + 12.5 与 PandaCode `.ds-row-title` 16/450 + `.ds-row-sub` 15（`ds:239-240`）差一档；这是团队弹层最明显的视觉差。
4. **Picker 是最大结构差**：DSH 居中 760×720、rail 200–240、行 32–34px（`cl:1769,1774,1823,1849`）；PandaCode `.model-menu` 是 160px rail、28px 行、列表为唯一 inset 面板（`mp:4,18,24,43,50`）。
5. **审批的“有效样式”不是 `approval-bar.css` 本体**：`.conversation-pane .approval-bar` 被 `rc:162-169` 覆盖成 16px 圆角卡片、28px 按钮；只读 `ab` 会得到过时的 24px 按钮（`ab:23`）。
6. **动效已有令牌但仍大量写死**：`cl:41` 已有 `--ah-ds-ease-*`/`spring`/`press`；`cl:165,563,1868` 仍是 `.16s ease-out`，`cl:573` 虽已接 `--ah-ds-ease-out` 但仍未做 hover 门控。PandaCode 的规则是 color 120ms in / 180ms out、`spring-fast` 240ms（`st:3`、`mo:6`、`ds:98-100`）。
7. **P6 spec 的几何是早期近似**：`p6-parity-spec.md:65-70` 写 15/13 字号、34px 按钮、14px 面板圆角；源码实际是 16/15、36px、无 14px 面板圆角。照 P6 改会二次偏离，本文一律以源码为准。
8. **不要动宿主 slot**：`.ah-trigger`、`.ah-seat`、`.ah-model-trigger` 位于 `conversation.session.header.corner` / `conversation.input.right`，它们的 28px 高与 `max-width`（`cl:1117,1308-1309`）属于宿主布局契约；本文的测量表不含这些“不要把 popover 撑出 composer”的项。

---

## 1. 令牌层

### 1.1 基础调色板（`--ds-*` 依赖的底层变量）

| 基础 token | 浅色 | 深色 | 证据 |
|---|---|---|---|
| `--bg` | `#ffffff` | `#151515` | `st:4`、`st:740` |
| `--panel` | `#fbfbfa` | `#191919` | `st:4`、`st:740` |
| `--raised` | `#f1f1ef` | `#262626` | `st:4`、`st:740` |
| `--border` | `#e3e3df` | `#2e2e2e` | `st:4`、`st:740` |
| `--text` | `#242423` | `#e2e2e2` | `st:4`、`st:740` |
| `--muted` | `#656560`（设计系统补丁 `#5a5a55`） | `#959595` | `st:4`、`st:741`、`ds:112` |
| `--faint` | `#71716c`（补丁 `#5f5f5a`） | `#8a8a8a` | `st:4`、`st:741`、`ds:112` |
| `--focus` | `#8b6c00` | `#e4be37` | `st:4`、`st:742` |
| `--success` | `#237345` | `#3fba50` | `st:4`、`st:743` |
| `--danger` | `#b03535` | `#fa524a` | `st:4`、`st:743` |
| `--info` | `#2f6fc7` | `#15a0ec` | `tok:22`、`tok:29` |
| `--warning` | `#a8700a` | `#e3b24f` | `tok:22`、`tok:29` |

> DSH 侧没有 `--focus`；焦点环用 `--ah-accent`（宿主的 business primary，`cl:53`）。这是**有意/未决**的偏差，见 §4 第 45 行。

### 1.2 `:root` / `html[data-theme="dark"]` / `html:not([data-theme="dark"])` 全量对照

阅读方式：`:root` 是浅色默认；`dark` 列只列覆盖值，`—` 表示继承；`浅色补丁` 列指 `html:not([data-theme="dark"])`（`ds:104-109`）及紧随其后的 light text 补丁（`ds:112`）。DSH 列以快照 `cl:41` / `cl:46` 为准。

判定列：`✅` = 已落地且同值；`◐` = 已有 `--ah-*` 对应但值/作用域不同；`＋` = 缺失，需新增或可由已有 token 等价推导；`×` = 宿主没有该状态（wallpaper/VSIX），不迁移。需要判断是否迁移的 PandaCode 特有项是 tone/`-fill`、toggle 三件套和 wallpaper/VSIX 分支；seg 上/下边缘已迁移且同值。DSH 已有同值的是 card/raised/border/hover/press/radii/shadows/primary 及 dark 状态色（warn 除外）。

#### A. 表面、边框、墨色

| 令牌 | `:root`（浅色默认） | `[data-theme=dark]` | 浅色补丁 | DSH 现状 | 判定 |
|---|---|---|---|---|---|
| `--ds-card` | `color-mix(text 3%, transparent)` `ds:27` | `text 2%` `ds:123` | — | `--ah-ds-card` 同值 `cl:41/46` | ✅ 已落地 |
| `--ds-card-inner` | `color-mix(bg 92%, transparent)` `ds:28` | `text 2.5%` `ds:124` | — | `--ah-ds-card-inner` 同值 | ✅ |
| `--ds-card-inset` | `var(--ds-card-inner)` `ds:29` | 继承 | — | 别名 `--ah-ds-card-inset` | ✅ |
| `--ds-raised` | `color-mix(bg 92%, transparent)` `ds:30` | `text 4.2%` `ds:125` | — | `--ah-ds-raised` 同值 | ✅ |
| `--ds-border` | `text 9%` `ds:31` | `text 7%` `ds:126` | — | `--ah-ds-border` 同值 | ✅ |
| `--ds-border-strong` | `text 14%` `ds:32` | `text 16%` `ds:127` | — | `--ah-ds-border-strong` 同值 | ✅ |
| `--ds-border-inner` | `var(--ds-border)` `ds:34` | `text 1%` `ds:128` | — | 同名 token `cl:41/46` | ✅ |
| `--ds-chip-border` | `text 4%` `ds:35` | 继承 | — | 同名 token；`.ah-chip` 已消费 | ✅ |
| `--ds-glyph-faint` | `mix(text 40%, bg)` `ds:37` | `mix(text 34%, bg)` `ds:130` | — | 同名 token | ✅ |
| `--ds-title-ink` | `var(--text)` `ds:39` | `mix(text 25%, white)` `ds:129` | — | 同名 token | ✅ |
| `--ds-row-ink` | `mix(text 96%, bg)` `ds:40` | 继承 | — | 同名 token（未消费） | ✅ 值；◐ 未接线 |
| `--ds-row-tracking` | `.02em` `ds:41` | 继承 | — | 同名 token；seg/tab 已消费 | ✅ |

#### B. 阴影、hover/press、fill、轨道、分段

| 令牌 | `:root` | dark | 浅色补丁 | DSH 现状 | 判定 |
|---|---|---|---|---|---|
| `--ds-shadow-card` | `0 1px 2px rgb(0 0 0/.04), 0 2px 8px rgb(0 0 0/.04)` `ds:42` | `.../.3, .../.25` `ds:133` | — | `--ah-ds-shadow-card` 别名 `--ah-shadow-card` 同值 | ✅ |
| `--ds-shadow-raised` | `.../.08, 0 1px 1px .../.04` `ds:43` | `.../.45, .../.25` `ds:134` | — | `--ah-ds-shadow-raised` 同值 | ✅ |
| `--ds-row-hover` | `text 5%` `ds:44` | 继承 | — | `--ah-ds-row-hover` 同值 | ✅ |
| `--ds-row-press` | `text 8%` `ds:45` | 继承 | — | 同名 token | ✅ |
| `--ds-fill` | `text 5%` `ds:46` | `text 5.5%` `ds:136` | — | 同名 token；`.ah-chip` 已消费 | ✅ |
| `--ds-fill-hover` | `text 9%` `ds:47` | `text 9%` `ds:137` | — | 同名 token | ✅ |
| `--ds-track` | `text 3%` `ds:48` | `rgb(0 0 0/.1)` `ds:138` | — | 同名 token | ✅ |
| `--ds-track-strong` | `text 12%` `ds:49` | 继承 | — | 同名 token（未消费） | ✅ 值；◐ 未接线 |
| `--ds-seg-edge-top` | `text 16%` `ds:51` | `rgb(0 0 0/.62)` `ds:139` | — | 同名 token；`.ah-seg`/tabs 已消费 | ✅ |
| `--ds-seg-edge-bottom` | `text 6%` `ds:52` | `text 18%` `ds:141` | — | 同名 token；已消费 | ✅ |
| `--ds-seg-shadow` | `inset 0 1px 1px rgb(0 0 0/.04)` `ds:53` | `inset .../.12, 0 1px 2px .../.3` `ds:142` | — | 同名 token；已消费 | ✅ |
| `--ds-thumb` | `var(--ds-raised)` `ds:54` | `text 2.5%` `ds:140` | — | 同名 token；已消费 | ✅ |
| `--ds-thumb-shadow` | `inset 0 0 0 1px border-strong, shadow-raised` `ds:56` | 顶亮边+3%内圈+外阴影 `ds:144` | — | 同名 token；已消费 | ✅ |

#### C. 主按钮、开关

| 令牌 | `:root` | dark | 浅色补丁 | DSH 现状 | 判定 |
|---|---|---|---|---|---|
| `--ds-primary-bg` | `var(--text)` `ds:57` | `mix(text 60%, white)` `ds:131` | — | 同名 token；计算约 `#eee`，与 `ds:13` 注释一致 | ✅ |
| `--ds-primary-fg` | `var(--bg)` `ds:58` | 继承 | — | 同名 token | ✅ |
| `--ds-primary-hover` | `mix(text 86%, bg)` `ds:59` | 继承 | — | 同名 token | ✅ |
| `--ds-primary-shadow` | `0 1px 2px rgb(0 0 0/.12)` `ds:60` | `.../.35` `ds:135` | — | 同名 token；已消费 | ✅ |
| `--ds-toggle-off` | `mix(text 12%, transparent)` `ds:61` | `rgb(0 0 0/.2)` `ds:145` | — | 未迁移：`.ah-switch` 两种模式都用 12%（`cl:127`） | ＋ |
| `--ds-toggle-knob-off` | `var(--bg)` `ds:62` | `var(--muted)` `ds:146` | — | 未迁移：`.ah-knob` 两种模式都用 muted（`cl:129`） | ＋ |
| `--ds-toggle-knob-shadow` | `0 1px 2px .../.18` `ds:63` | `none` `ds:147` | — | 未迁移 | ＋ |

#### D. 状态色

| 令牌 | `:root` | dark | 浅色补丁 | DSH 现状 | 判定 |
|---|---|---|---|---|---|
| `--ds-success` | `var(--success)` `ds:65` | 继承 | `mix(success 85%, text)` `ds:105` | `--ah-success` = 宿主 alias，fallback `#3fba50`；dark 固定 `#3fba50` `cl:41/46` | ◐ 深色同值；浅色未做 85% 步进 |
| `--ds-danger` | `var(--danger)` `ds:66` | 继承 | `mix(danger 90%, text)` `ds:106` | 浅色 fallback `#d93025`（PandaCode 浅色是 `#b03535`），dark `#fa524a` | ◐ 浅色值不同 |
| `--ds-info` | `var(--info)` `ds:67` | 继承 | `mix(info 75%, text)` `ds:107` | 浅色 `#2f6fc7`，dark `#15a0ec` | ◐ 浅色未做 75% 步进 |
| `--ds-warn` | `var(--warning)` `ds:68` | 继承 | `mix(warn 70%, text)` `ds:108` | 浅色 `#a8700a`，dark `#f5a524`（PandaCode dark `--warning` 是 `#e3b24f`） | ◐ 深色值不同 |

> 状态色来自宿主的 `--dsw-alias-state-*`；如果宿主已经做过对比度校正，再套一遍 `ds:105-108` 的 mix 会“双重校正”。**是否要在 DSH 侧再 mix，未验证**（见 §6）。

#### E. 状态 tone（PandaCode 特有，DSH 只覆盖 3/7）

| 令牌 | `:root`（=浅色 hue，keep 100%） | dark | 浅色补丁 | DSH 现状 | 判定 |
|---|---|---|---|---|---|
| `--ds-hue-plan`, `--ds-hue-edit`, `--ds-hue-full`, `--ds-hue-team`, `--ds-hue-saver`, `--ds-hue-remote`, `--ds-hue-worktree` | `#1c52ad / #075f55 / #874300 / #5f35b3 / #17652f / #08587b / #9c2260` `ds:72` | `#85aeff / #2fcfb4 / #f5a524 / #b897fb / #5ccc6c / #45bff0 / #f27fb2` `ds:148` | — | DSH 有 `--ah-plan #85aeff`、`--ah-team #b897fb`、`--ah-worktree #f27fb2`、`--ah-full #a8700a/#f5a524`；无 edit/saver/remote | ◐ 3/7 + full |
| `--ds-tone-keep` | `100%` `ds:73` | 继承 | wallpaper dark 70% / light 90%；vsix 62%；contrast 50% `ds:159-172` | 无对应 | ＋（基础 100% 可推导；wallpaper/vsix 分支不迁移） |
| `--ds-tone-toward` | `var(--text)` `ds:73` | 继承 | wallpaper dark `white` `ds:160` | 无 | ＋（可推导为 `var(--ah-text)`；wallpaper 分支不迁移） |
| `--ds-tone-fill-amount` | `10%` `ds:73` | `14%` `ds:149` | vsix 8% `ds:163` | 无 | ＋（10/14 可推导；vsix 8% 不迁移） |
| `--ds-tone-plan`, `--ds-tone-edit`, `--ds-tone-full`, `--ds-tone-team`, `--ds-tone-saver`, `--ds-tone-remote`, `--ds-tone-worktree` | keep 100%，所以等于浅色 hue：`#1c52ad / #075f55 / #874300 / #5f35b3 / #17652f / #08587b / #9c2260` `ds:74-80` | 等于 dark hue：`#85aeff / #2fcfb4 / #f5a524 / #b897fb / #5ccc6c / #45bff0 / #f27fb2` | 同上 | DSH 用 `is-running/is-done/is-warn/is-danger` 类，不用 tone token | ＋ 若要做状态胶囊可加 |
| `--ds-tone-plan-fill`, `--ds-tone-edit-fill`, `--ds-tone-full-fill`, `--ds-tone-team-fill`, `--ds-tone-saver-fill`, `--ds-tone-remote-fill`, `--ds-tone-worktree-fill` | `mix(tone 10%, transparent)` `ds:81-87` | `mix(tone 14%, transparent)` `ds:149` | vsix 8% `ds:163` | 无 | ＋ |

#### F. 几何

| 令牌 | 值 | 证据 | DSH 现状 | 判定 |
|---|---|---|---|---|
| `--ds-radius-card` | `16px` | `ds:89` | `--ah-ds-radius-card:16px`；`--ah-ds-radius` 别名 | ✅ |
| `--ds-radius-inner` | `10px` | `ds:89` | `10px` | ✅ |
| `--ds-radius-control` | `8px` | `ds:89` | `8px` | ✅ |
| `--ds-radius-chip` | `6px` | `ds:89` | `6px`；`.ah-chip` 已消费 | ✅ |
| `--ds-card-pad` | `6px` | `ds:90` | `6px`（`--ah-ds-card-pad`，未消费） | ✅ 值；◐ 未接线 |
| `--ds-row-h` | `38px` | `ds:91` | `38px`（未消费） | ✅ 值；◐ |
| `--ds-row-h-sub` | `48px` | `ds:91` | `48px`（未消费） | ✅ 值；◐ |
| `--ds-row-pad-y`, `--ds-row-pad-x` | `3px` / `10px` | `ds:91` | 同名 token（未消费） | ✅ 值；◐ |
| `--ds-row-gap` | `12px` | `ds:91` | `12px`（未消费） | ✅ 值；◐ |
| `--ds-btn-h` / `--ds-btn-primary-h` | `36px` / `36px` | `ds:92` | `36px`；`.ah-btn` 已用前者 | ✅ / ◐ |
| `--ds-toggle-w`, `--ds-toggle-h` | `37px` / `24px` | `ds:93` | `.ah-switch` 37×24，但未用 token | ✅ 值 |
| `--ds-section-gap` | `11px` | `ds:94` | `11px`（未消费） | ✅ 值；◐ |

> `--ds-value` 不是根令牌：它是 `.ds-meter > span` 的局部自定义属性（`ds:313`），由每个 meter 段自己设置宽度；因此不列入根令牌表。

#### G. 字号阶

| 令牌 | 声明 | 计算 px（14px root） | DSH 现状 | 判定 |
|---|---|---|---|---|
| `--ds-text-title` | `1.3571rem` `ds:97` | 19 | `--ah-ds-text-title:19px`（未消费） | ◐ |
| `--ds-text-lead` | `1.2143rem` | 17 | 未迁移 | ＋ |
| `--ds-text-row-lg` | `1.1929rem` | 16.7 | `16.7px`（未消费） | ◐ |
| `--ds-text-body` | `1.1429rem` | 16 | `16px`（未消费） | ◐ |
| `--ds-text-head` | `1.1071rem` | 15.5 | 未迁移 | ＋ |
| `--ds-text-check` | `1.0929rem` | 15.3 | 未迁移 | ＋ |
| `--ds-icon-tray` | `19px` | 19 | 未迁移 | ＋ |
| `--ds-text-sub` | `var(--text-lg)` = `1.0714rem` | 15 | `15px`（未消费） | ◐ |
| `--ds-text-ui` | `1rem` | 14 | `14px`；input/btn/seg 已消费 | ✅ |
| `--ds-text-meta` | `var(--text-md)` = `.9286rem` | 13 | `13px`；tabs 已消费 | ✅ |
| `--ds-text-chip` | `.8929rem` | 12.5 | `12.5px`；chip 已消费 | ✅ |

#### H. 运动

| 令牌 | 值 | 证据 | DSH 现状 | 判定 |
|---|---|---|---|---|
| `--ds-ease-in` | `120ms` | `st:3` | `--ah-ds-ease-in:120ms` `cl:41`；但 165/563/1868 仍写 `.16s`，573 未做 hover 门控 | ◐ |
| `--ds-ease-out` | `180ms` | `st:3` | `--ah-ds-ease-out:180ms`；曲线 token `ease-out` | ◐ |
| `--spring-fast` | `cubic-bezier(.2,.9,.3,1)` | `mo:6` | `--ah-ds-spring` 同值 | ✅ |
| `--spring-fast-duration` | `240ms` | `mo:6` | `--ah-ds-spring-duration:240ms` | ✅ |
| `--ds-press` | `.98` | `ds:100` | `--ah-ds-press:.98`；`.ah-btn` 已用 | ✅ |

> 结论：**不要新增第二套 `--ah-ds-*`**；缺的是把已有 token 接到 `.ah-team-*`、`.ah-picker-*`、`.ah-workers-*`、`.ah-approval*` 上，以及补 `--ah-ds-text-lead/head/check/icon-tray`、`--ah-ds-toggle-*` 这几组。

### 1.3 `:root`→DSH 选择器映射规则

| PandaCode 选择器 | DSH 对应 | 说明 |
|---|---|---|
| `:root`（浅色默认） | `.ah-root`（无 dark class 时） | `cl:41` |
| `html[data-theme="dark"]` | `body[data-ds-dark-theme] .ah-root` | `cl:46` |
| `html:not([data-theme="dark"])` | 默认 `.ah-root`（不必再写 `not`） | `ds:104` 的 4 个状态色 + `ds:112` 的 muted/faint 是浅色补丁 |
| `.workspace[data-wallpaper]`、`html[data-vsix]` | **不迁移** | DSH 客户端全文无 `wallpaper`/`vsix`/`data-theme`（全文件扫描），这些分支会是死 CSS |
| `@media(prefers-contrast:more)` / `forced-colors` | 可按需保留 | DSH 已有若干 `forced-colors` 块（`cl:339,467`），但不是本轮重点 |

### 1.4 与既有 `p6-parity-spec.md` 的数值冲突（重要）

| 项 | P6 spec 写法 | 源码实际 | 结论 |
|---|---|---|---|
| 行标题/副标题 | 15/450、13 `p6:65` | 16/450、15 `ds:239-240` | 以 `ds` 为准；当前团队 14.5/12.5 既不是 P6 也不是 ds |
| 按钮 | 34px、radius 8 `p6:67` | 36px、radius 10 `ds:266,271` | 以 `ds` 为准 |
| 面板 | radius 14、blur 18 `p6:69-70` | 无 14px 面板 token；`.model-menu` radius 16 `mp:6`，`.floating-menu` radius 12 `ds:378` | 以 `ds`/`mp` 为准 |
| faint | 42% `p6:47` | `.ah-root` 66%，dark 55%（`cl:41/46`）；HANDOFF:418 记录 66/55 | P6 已过时 |

---

## 2. 基础元件（`design-system.css` 实测）

### 2.1 哪些 primitive 真的被团队/工作流界面使用

| Primitive | 使用证据 | 说明 |
|---|---|---|
| `.ds-row` / `.ds-row-icon` / `-main` / `-title` / `-sub` / `-meta` / `-trail` | `src/github-pull.ts:161-170,178,182,202,205,211`；`src/redesign/gallery.ts:12,35,52,90,100-110` | 工作流/看板/PR 的行牌基准；团队设置本身用自定义行，但尺寸与它同源 |
| `.ds-card` / `.ds-card-inner` / `.ds-card-inset` | `src/github-pull.ts:185,196,202,211`；`gallery.ts:41-64,87-95` | 外卡 16px/6px pad + 内卡 10px/2px pad；团队 `.ah-team-card > .ah-team-inner` 已照此实现（`cl:517-518`） |
| `.ds-seg` | `src/settings.ts:178`（设置子导航）；`gallery.ts:69,83,106` | 分段控件；`model-picker.css` 的 effort 轨道是它的紧凑变体（`mp:86`） |
| `.ds-btn` / `.ds-btn-primary` / `.ds-btn-split` | `src/github-pull.ts:117-124`；`gallery.ts:72,111,115` | 主/次按钮与 split |
| `.ds-chip` | `src/github-pull.ts:153-154`；`gallery.ts:68,105` | 24px 胶囊 |
| `.icon-button` | `src/github-pull.ts:197`；`gallery.ts:92,100` | 28px 方形图标按钮 |
| `.ds-field` | **不存在** | `design-system.css` 全文无 `.ds-field`；字段样式由 `ds:362-369` 的全局 `input/select/textarea` 规则和组件自有规则（`at:18,39-40`、`ar:41`）承担。不要去找不存在的 primitive。 |
| `.ds-toggle` | `ds:287-299` | 开关；团队设置里用原生 checkbox/开关，尺寸 37×24 与 DSH 一致 |

### 2.2 盒子模型与排版测量

| 元件 | 布局/盒子 | 尺寸 | 间距/圆角 | 排版 | 颜色 token | 证据 |
|---|---|---|---|---|---|---|
| `.ds-card` | `flex column` | `min-width:0` | `gap:2px; padding:6px; border:1px; radius:16px` | — | `bg:--ds-card; border:--ds-border; shadow:--ds-shadow-card` | `ds:219` |
| `.ds-card-inner` / `-inset` | `flex column` | `min-width:0` | `gap:2px; padding:2px; border:1px; radius:10px` | — | `bg:--ds-card-inner; border:--ds-border-inner` | `ds:220` |
| `.ds-card-foot` | `flex row` | `min-height:40px` | `gap:12px; padding:4px 0 0 10px` | `font-size:16px` | `color:--text` | `ds:224` |
| `.ds-row` | `flex row; align-items:center` | `min-height:38px`（有 sub 时 48） | `gap:12px; padding:3px 10px; radius:calc(10px-2px)=8px` | `font-size:14px; line-height:1.3` | `color:--text`；hover `--ds-row-hover` | `ds:228-230` |
| `.ds-row-icon` | `inline-grid; place-items:center` | `24×24` | — | icon `24px`, stroke `1.65` | `color:--muted` | `ds:234-235` |
| `.ds-row-title` | 单行省略 | — | `letter-spacing:.02em` | `16px / 450` | `color:--ds-row-ink` | `ds:239` |
| `.ds-row-sub` | 单行省略 | — | `letter-spacing:.02em` | `15px / 400` | `color:--muted` | `ds:240` |
| `.ds-row-meta` | `flex:none` | — | `gap` 由 trail 10px | `15px / 400; tabular-nums` | `color:--faint` | `ds:243-244` |
| `.ds-row-trail` | `inline-flex; margin-left:auto` | — | `gap:10px` | 图标 22px；末位 chevron 16px | `color:--muted`；chevron `--ds-glyph-faint` | `ds:244-248` |
| `.ds-seg` | `flex; align-items:stretch; isolation:isolate` | 内容 36 + pad 6 + border 2 = **44px**（计算） | `gap:2px; padding:3px; radius:calc(10px+3px)=13px` | 子项 `17px`，tracking `.02em` | `bg:--ds-card`；上/下边 `--ds-seg-edge-*`；`box-shadow:--ds-seg-shadow` | `ds:257-258` |
| `.ds-seg > button` | `flex:1 1 0` | `height:36px` | `padding:0 12px; radius:10px` | `17px / 400` | `color:--muted`；选中 `--text`；thumb `--ds-thumb` + `--ds-thumb-shadow` | `ds:258-263` |
| `.ds-btn` | `inline-flex; center` | `height:36px` | `gap:8px; padding:0 14px; radius:10px` | `14px / 500` | `bg:--ds-raised`；`inset 0 0 0 1px --ds-border` + raised shadow | `ds:266,271` |
| `.ds-btn-primary` | 同上 | `height:36px` | `padding:0 18px; radius:10px` | `16px / 500` | `bg:--ds-primary-bg; fg:--ds-primary-fg; shadow:--ds-primary-shadow` | `ds:268` |
| `.ds-btn.ds-btn-icon` | 方形 | `36×36` | `padding:0` | — | `color:--muted`；hover `--text` | `ds:273-274` |
| `.ds-chip` | `inline-flex; center` | `height:24px` | `gap:5px; padding:0 8px; radius:6px` | `12.5px; mono; line-height:1` | `bg:--ds-fill`；`inset 0 0 0 1px --ds-chip-border`；`color:--faint` | `ds:302` |
| `.ds-dot` | `inline-block` | `8×8` | `radius:50%` | — | `background:currentColor`，默认 muted | `ds:306` |
| `.ds-avatar` | `inline-grid; center` | `22×22` | `radius:50%` | `--text-xs`，strong | `bg:--ds-avatar` 或 muted；白字 | `ds:309` |
| `.icon-button` | 组件自带尺寸 | 常见 28×28（`ds:215,248`） | `radius:8px` | — | hover `--ds-row-hover` | `ds:346-348` |
| 全局字段 | `input/select/textarea` | 无统一高度 | `radius:8px` | — | `bg:--ds-card-inner`；`inset 0 0 0 1px --ds-border`（仅 select 与 dialog/settings 字段） | `ds:362-363` |

### 2.3 交互（hover / press / focus / transition）

| 元件 | hover | press / active | focus-visible | transition | 证据 |
|---|---|---|---|---|---|
| `.ds-row` | `background:--ds-row-hover` | `background:--ds-row-press; scale:.98` | 继承全局 2px `--focus` | color/bg/opacity `180ms ease-out`；hover 改 `120ms`；scale 用 `spring-fast 240ms` | `ds:229-233` |
| `.ds-seg > button` | 文字变 `--text`，120ms | — | 全局 focus | color/bg `180ms`，hover 120ms | `ds:258-259` |
| `.ds-chip`（可点击时） | `background:--ds-fill-hover; color:--text` | — | 全局 focus | 未声明（瞬时） | `ds:305`、`ds:344` |
| `.ds-btn-primary` | `background:--ds-primary-hover` | `scale:.98`（非 `aria-haspopup`） | 全局 focus | color/bg/shadow `180ms`；hover 120ms；scale 240ms spring | `ds:267,270,276` |
| `.ds-btn` | `background:mix(text 4%, raised)` | `scale:.98` | 全局 focus | 同上 | `ds:267,272,276` |
| `.icon-button` | `background:--ds-row-hover` | `scale:.94`（非 `aria-haspopup`） | 全局 focus | 未声明（瞬时） | `ds:346-348` |
| 全局 `button/a/summary` | — | — | `outline:2px solid --focus; outline-offset:2px` | — | `ds:344` |
| 字段 | `background:--ds-fill`（零特异性） | — | 脚本聚焦：`inset 0 0 0 1px --ds-border-strong`；键盘用组件自己的 ring | bg/shadow `180ms ease-out` | `ds:362,365-368` |
| `.ds-toggle` | — | knob `scale:1.12 1` | 2px `--focus` offset 2 | bg/shadow 180ms；knob translate 240ms spring | `ds:288-299` |

### 2.4 运动来源

- `--ds-ease-in:120ms`、`--ds-ease-out:180ms` 定义在 `styles.css:3`，**不是** `design-system.css`；曲线在 `ds:98` 写死为 `ease-out`。
- `--spring-fast:cubic-bezier(.2,.9,.3,1)`、`--spring-fast-duration:240ms` 定义在 `motion.css:6`；`--ds-press:.98` 在 `ds:100`。
- DSH 快照已把这些搬成 `--ah-ds-*`（`cl:41`），但 `.ah-team-tabs-thumb` 仍始终带 transition（`cl:573`），PandaCode 的 picker 只在 hover/focus 后启用 thumb 滑动（`mp:132`）。**初次挂载不应看到 thumb 从 0 滑到当前 tab**。

---

## 3. 团队与编排相关界面（逐文件）

### 3.1 `agent-teams.css`（Settings → Agents：经典团队 / 命名团队）

职责：设置页里的团队列表与编辑器；没有独立弹层。加载方式：`agent-teams.ts:3` 动态 import，所以它只在打开该设置页时到达。

| 结构 | 测量 | 颜色 | 交互 |
|---|---|---|---|
| `.agent-team-list` + `.agent-team-row`：竖列，行内 provider 小图标 + 名称/副标题 + 图标按钮 | 列表 `gap:2px`；行 `min-height:48px; padding:6px calc(10px-6px)=6px 4px; radius:10px; gap:12px`（`at:2-3`） | 行透明；hover `--ds-row-hover`（`at:4`）；名称 `--text`，small `--muted`（`at:7-8`） | hover 180ms out / 120ms in（`at:4`）；`.icon-button` 28×28（`at:9`） |
| `.agent-team-name strong / small` | strong 14px/500；small 13px；两者单行省略（`at:7-8`） | strong 继承文本色；small muted | — |
| `.agent-team-editor` + `.agent-team-field` + input/filter | 编辑器 `gap:10px; padding:4px 4px 12px`；字段行 `gap:10px`；input 高 32、padding 0 10、radius 8（`at:15-18`） | 字段背景 `--ds-card-inset`（`at:39`）；文本 `--text` | input focus-visible `2px --focus; offset 1px`（`at:19`）；textarea focus `0 0 0 2px --focus`（`at:40`） |
| `.agent-team-models` + `.agent-team-model`：可滚动模型复选列表 | 列表 `max-height:260px; gap:6px; padding-right:4px`；行 `min-height:36px; padding:0 8px; radius:8px`；复选 15×15（`at:22,25,29`） | 行透明；hover `--ds-row-hover`；effort 字号继承（`at:25-26,30`） | hover 180ms/120ms（`at:26`）；lead 选中 `--accent-ink`，dark `--accent`（`at:33-34`） |
| `.agent-team-loading` / `.agent-team-error` / `.agent-team-count` / `.agent-team-actions` | loading 13px muted `margin:6px 0`；error 13px danger；count 13px muted tabular；actions `gap:8px` 右对齐（`at:35-37`） | 见左 | error 用纯文字（无底/无框） |
| 空态/窄屏 | 无空态专用类；无 media query（全文件 40 行） | — | — |

**窄屏**：无响应式规则；在 560px 以下只能靠外层设置页滚动。

> 本文件没有状态 chip、圆点或分段控件；行状态由 provider 小图标和文字承担。

### 3.2 `architect.css`（架构师 setup + Workers 面板）

职责：`.architect-setup-popover`（团队配置 popover）与 `.architect-panel`（常驻 workers 列表/详情）。在 `action-dock` 里内嵌时，panel 被 `action-dock.css:75` 与 `wallpapers.css:66-71` 去掉外壳（透明、无边框、无阴影），所以**行/字的测量才是稳定目标**。

| 结构 | 测量 | 颜色 | 交互 |
|---|---|---|---|
| `.architect-setup-heading` + `.architect-setup-scroll` | heading `gap:12px; padding:.8rem .9rem .5rem`=`11.2/12.6/7px`；h2 13px/600/-.015em；关闭按钮 26px；scroll `padding:0 .9rem .9rem` + `scrollbar-gutter:stable`（`ar:2-5`） | 标题 `--text`；muted 说明 `--muted` | icon-button 26px（`ar:4`）；滚动区 `overscroll-behavior:contain`（`ar:5`） |
| `.team-library-*`：库选择、管理、编辑 | picker `padding:.55rem .65rem`=`7.7/9.1px`；radius 4；字号 12px；manage 28px；actions `gap:14px`（`ar:9-24`） | picker bg `mix(raised 55%, transparent)`；state `--accent-ink`；error `--danger`；actions muted（`ar:12,19,25,27`） | `background/color` 120ms ease-out（`ar:26`）；active bg `mix(accent 12%, transparent)`（`ar:28`） |
| `.architect-config-section` + `.architect-model` | 模型行 `padding:.55rem .65rem`、radius 4、min-height 36、字号 12、gap 8；小字 10（`ar:31,33,35`） | bg `mix(raised 55%, transparent)`；hover `mix(raised 88%)`；muted 小字；disabled opacity .5（`ar:33,37,38`） | 120ms bg/color（`ar:26`）；active accent 12%（`ar:28`） |
| `.architect-parallel` + footer | 行 `min-height:30px; gap:12px`；checkbox 14；number 高 28/宽 4.5rem；footer `padding-top:.75rem`，按钮 min-height 32、字号 11（`ar:54-64`） | 说明 `--muted`；错误 `--danger`；主按钮 accent 之外走全局 primary | focus-visible 2px `--focus` offset 2（`ar:67`） |
| `.architect-panel-heading`：标题 + 计数 + 3 个图标 + 关闭 | `padding:8px 8px 6px 14px`；summary 13px/650；count 11px muted tabular；icon 24px，icon glyph 13px（`ar:118-124`） | summary `--text`；count muted；icon muted；hover icon `--text` + `--raised`（`ar:119-123`） | `gap:6px`；controls `gap:1px`；assist 24px 高、11px、`--accent-ink`（`ar:121,125-126`） |
| `.architect-panel-scroll` + `.architect-worker-row` | scroll `padding:0 6px 8px`，溢出时底部 24px mask（`ar:129-130`）；行 **height:64px**、`padding:0 8px`、`gap:12px`、**radius:0**（`ar:131`） | row 透明；hover `mix(raised 70%)`（`ar:70`）；glyph 28px（`ar:132`） | glyph running 团队色 `--ds-tone-team`；completed success；failed danger（`ar:134,136-137`）；running 2.4s 线性旋转（`ar:139`） |
| `.architect-worker-copy` / `.architect-worker-state` | row 内 strong 13px/500，small 11px；state 继承列表的 11px（`ar:69`）+ 500（`ar:148`） | strong `--text`；small `--muted`；state muted；pending accent→`--ds-warn`；running accent→`--ds-tone-team`（`ar:72-75`） | row hover（`ar:70`）；error 纯文字 danger（`ar:151`） |
| `.architect-worker-detail` / meta / assignment / message | detail `padding:6px 8px 10px`；meta `gap:10px; margin-bottom:18px`，logo 25px；strong 12px；small 10px；assignment 11px/1.55；message 11px/1.65（`ar:77-89`） | meta small muted；assignment muted；message 小标题 10px muted；正文 `--text`（`ar:82-89`） | message hover 才显示 `.message-actions`（`ar:91`）；tool-activity 10px（`ar:95`） |
| `.architect-worker-checkpoint` / empty / error | checkpoint `margin:0 0 14px`、summary `padding:7px 0`、dl `gap:7px`、`4.2em + 9px` 两列（`ar:104-113`）；empty 11px/1.6（`ar:98`）；error 10px/1.45（`ar:128`） | checkpoint muted；blocker `--ds-warn`；empty muted；error danger；pause/stop 的 notice 用 muted（`ar:114,150`） | summary `›` 旋转 120ms，reduced-motion 关（`ar:106,115`） |

**窄屏**：无宽度断点；只有两条 reduced-motion（`ar:115` 关 transition，`ar:139` 才允许旋转）。内嵌在 flyout 时宽度由外层决定。

> 本文件没有 `.ds-chip` 或分段控件；worker 状态由 28px glyph + state 文字色承担（`ar:132-148`）。

### 3.3 `agents-dock.css`（Agents 浮动列表 / 原生小窗）

| 结构 | 测量 | 颜色 | 交互 |
|---|---|---|---|
| `.agents-dock-popover` | `width:min(380px, 100vw-28px)`；`max-height:min(440px, 100vh-90px)`；`padding:12px`；`gap:9px`；radius 12（`ad:7,21`） | 玻璃底：radial + linear gradient、`blur(28px) saturate(1.5)`、`0 0 0 .5px ring`、inset 顶部高光（`ad:7`）；文字 `.82rem`=11.5px（`ad:7`） | popover 本身无 hover；`isolation:isolate`；reduced transparency 回退 `--panel`（`ad:51`） |
| `.agents-dock-head` + strong/summary/pin | head `padding:1px 1px 6px`、底边 1px；strong `.83rem`=11.6px/610；summary `.72rem`=10.1px；pin 26px，icon 14（`ad:8-13`） | strong `--text`；summary muted；pin muted；pin hover/pinned `glass-fill-hover` + `--accent-ink`（`ad:14`） | pin radius 5；`--press:1`（`ad:12`） |
| `.agents-dock-list` + `.agents-dock-row` | list `gap:2px`，滚动；row `gap:10px; padding:9px 8px; radius:6px`（`ad:15-16`） | row `--text`；hover/focus `--glass-fill-hover`（`ad:17`） | `--press:1`；focus-visible 继承全局 |
| `.agents-dock-status-dot` / title / detail / meta | dot 7px，`margin-top:5px`；title `.8rem`=11.2px/570；detail `.7rem`=9.8px；meta `.68rem`=9.5px（`ad:18-24`） | dot muted；running `--accent` + 3px 13% ring；detail muted；meta faint（`ad:19,23-24`） | elapsed tabular |
| `.agents-dock-empty` | `padding:18px 8px`，居中，`.78rem`=10.9px（`ad:26`） | muted | — |
| `.agents-dock-orb` / window panel | orb 76×76、`margin:8px`；panel `calc(100%-16px)`、`padding:8px`、`gap:8px`；head `padding:8px 9px 7px`；button 24px（`ad:34,38-43`） | 同玻璃配方 + `--accent-ink`（orb）；head button muted→text（`ad:34,45`） | orb/panel focus-visible 2px `--focus`（`ad:43-44`）；working icon `state-pulse 1.6s`（`ad:5,36`） |

> 注意：这个文件使用 radial/linear gradient + `--glass-ring` + inset highlight，和 `AGENTS.md` 的 “no top highlight or `--glass-ring` outline” 约定不一致。**不要把 `agents-dock` 的玻璃层当作新代码的目标范本**；它的行/字号可参考，材质以 `st:642` + `mo:25` 的 flat glass 为准。
>
> **窄屏**：没有宽度断点；`width:min(380px,100vw-28px)` 与 `max-height:min(440px,100vh-90px)`（`ad:7`）负责小视口；reduced-motion 在 `ad:50`，reduced-transparency/contrast 在 `ad:51-52`。
>
> 状态只有一个 7px 圆点（`ad:18`）；没有 chip，也没有分段控件。

### 3.4 `approval-bar.css`（审批条）

| 结构 | 测量 | 颜色 | 交互 |
|---|---|---|---|
| `.approval-bar` | `padding:3px 4px 3px 10px; margin:0 0 6px; radius:6px`；`font-size:12px`；`overflow:hidden`（`ab:2`） | `bg:--panel`；shadow `0 6px 18px -10px rgb(0 0 0/.35)`；`color:--text`（`ab:2`） | 容器无 transition |
| `.approval-line` / `.approval-list` | list 1 列、`gap:1px`；line `min-height:34px; gap:9px`；展开行 32px（`ab:4,8,20`） | — | group 展开多 3px 上内边距（`ab:7`） |
| `.approval-mark` / `.approval-summary` | mark 14px；summary `gap:8px`、mono 12px、单行省略；group strong 600、span 11px mono（`ab:10-17`） | mark `--ds-warn`；summary `--text`；group span muted（`ab:10,11,17`） | summary hover 文字 `--text`（`ab:14`）；chevron 12px，rotate 90（`ab:18-19`） |
| `.approval-actions` | `gap:4px`；按钮 `height:24px; padding:0 10px; radius:4px; font-size:11px; font-weight:550`（`ab:22-23`） | deny muted；hover `--text` + `--raised`；allow `--accent` / `--on-accent`；hover `--accent-hover`（`ab:24-27`） | 按钮 `--press:1`；disabled .5（`ab:23,28`）；无 reduced-motion 时 120ms color/bg，detail fade 160ms（`ab:33`） |
| `.approval-full` | `margin:0 0 6px 23px; padding:6px 8px; max-height:160px; radius:4px`；mono 11px/1.5（`ab:29`） | `bg:--raised`；`--text` | 展开 fade 160ms（`ab:33`） |

**有效覆盖**：真实对话里的 `#approval-bar` 在 `.conversation-pane` 内（`main.ts:510,2680`），所以 `rc:162-169` 会覆盖：

- 容器：`padding:6px 6px 6px 14px; border:1px --ds-border; radius:16px; bg:--ds-card; shadow:--ds-shadow-card`（`rc:162`）。
- 按钮：`height:28px; padding:0 12px; radius:8px; font-size:13px`（`rc:164`）。
- Allow：`--ds-primary-bg` / `--ds-primary-fg`（`rc:165`）；Deny：`--ds-raised` + inset hairline + `--text`（`rc:167`）。
- Full：`border:1px --ds-border; radius:10px; bg:--ds-card-inner`（`rc:169`）。

**结论**：给 DSH 的 `.ah-approval` 取测量时，用 `rc:162-169`（有效样式），不要用 `ab:23` 的 24px 按钮。

**窄屏**：没有断点；`max-width:100%; overflow:hidden`（`ab:2`）+ summary 单行省略（`ab:11`）+ actions `flex:none`（`ab:22`）保证长命令不会把按钮挤出容器；full 区自己滚动，`max-height:160px`（`ab:29`）。

> 没有 chip、圆点或分段控件；左侧 14px lock 图标 + 文本是唯一标记（`ab:10`）。

### 3.5 `model-picker.css`（模型/框架选择器）

| 结构 | 测量 | 颜色 | 交互 |
|---|---|---|---|
| `.model-menu.floating-menu` | `padding:0`；`max-width:calc(100vw-24px)`；radius 16；`font-size:13px`；`--model-rail:160px`；`--model-gap:6px`（`mp:4,6`） | 外壳是 `.floating-menu` 的 glass（`st:642`）；`--ds-card` 家族 | `model-menu *{transition:none}`，打开瞬间不继承控件动效（`mp:9`） |
| `.model-menu-search` | 高 `calc(32px + 6px)=38px`；横向 padding `calc(6px+8px)=14px`；图标 16（`mp:12-13`） | 无填充；icon muted；placeholder faint（`mp:12,15`） | 始终聚焦但不画 focus（`mp:11-16`） |
| `.model-menu-body` | grid `160px minmax(0,1fr)`；`gap:6px`；`padding:0 6px 6px`（`mp:18`） | — | rail/list 各自滚动，`overscroll-behavior:contain`（`mp:19`） |
| `.model-menu-rail` / `.model-menu-tab` | tab 高 28、`padding:0 8px`、radius 8、gap 8；icon 16；label 单行省略（`mp:22-30`） | rail 无填充；tab `--ds-row-ink`；icon muted；current 5px 点；hover `--ds-row-hover`；选中 `--ds-fill-hover` + 500（`mp:31,34-37`） | hover 120/180ms（在 `mp:130-131` 的 hover 门控内） |
| `.model-menu-list`（唯一 inset 面板） | `padding:2px; border:1px; radius:10px`；每个子项 `flex-shrink:0`（`mp:43-44`） | `bg:--ds-card-inner`；border `--ds-border`；shadow `--ds-shadow-card`（`mp:43`） | 列表自身滚动 |
| `.model-menu-option` / meta / check | option 高 28、`padding:0 8px`、radius 8、gap 8；meta 12.5、`max-width:45%`、右对齐；check 14（`mp:50,54-55`） | option `--ds-row-ink`；meta muted；current `--ds-fill-hover` + 500；active `--ds-row-hover`；disabled .45（`mp:62-68`） | active press `--ds-row-press`（`mp:65`）；focus-visible `2px --focus; offset -2px`（`mp:95`） |
| `.model-menu-effort` 轨道 | 高 30、`padding:2px`、border 1 + 上/下 edge、radius 8；thumb 绝对定位，宽高由 `--seg-*` 写入（`mp:86-87`） | `bg:--ds-track`；thumb `--ds-thumb` + `--ds-thumb-shadow`；选中 `--text`；默认点 3px `--faint`（`mp:86-91`） | `[data-segment-ready]:hover/:focus-within` 才给 thumb `translate 240ms spring`（`mp:132`）；reduced-motion 全关（`mp:133`） |
| 空/错误/窄屏 | empty `margin:8px; font-size:12.5; muted`；error `margin:0 14px 6px; 12.5; danger`（`mp:74-75`）；`@media(max-width:519px)`：rail 36px、隐藏 label/count/heading、effort 行单列（`mp:98-107`） | 见左 | 窄屏仍在同一 2 列骨架里收窄 rail，不是上下堆叠 |

> 本文件没有 `.ds-chip`；“当前”用 5px 圆点（`mp:31`），排序/筛选是文本 + 分段 effort。

---

## 4. 我方 `client/client.js` → PandaCode 映射表

**读法**：`H/R/F` = 高/圆角/字号（px）；`pad` = `上 右 下 左` 或 `y x`；`—` = 无声明。状态：`✅` 已对齐；`◐` 部分对齐；`○` 未迁移；`⏸` 有意不迁移。**行号是 2026-12-02 01:03:22 / blob `71dcc22` 快照**。

| # | DSH 表面（选择器 @ cl） | 当前值 | PandaCode 对应（ref） | 目标值 | 状态 / 风险 |
|---|---|---|---|---|---|
| 1 | `.ah-root` 令牌层 `cl:41-46` | 已有 `--ah-ds-*`，值同 `ds` | `ds:27-100`；`st:3`；`mo:6` | 保持；补 `--ah-ds-text-lead/head/check/icon-tray`、`--ah-ds-toggle-*` | ✅ **勿重抄**；新增 token 放 `.ah-root` 会全局可见 |
| 2 | `.ah-btn` `cl:113-116` | H36 / R8 / F14 / W500；gap8；hover 4%；active .98 | `.ds-btn` `ds:266,271-272,276` | H36 / **R10** / F14 / W500；gap8；hover `mix(text 4%, raised)`；active .98 | ◐ **只差 R8→10**；影响所有插件按钮（设置/弹层/picker），不碰宿主 |
| 3 | `.ah-btn-primary` `cl:118-120` | ds primary 色；W550；shadow primary | `.ds-btn-primary` `ds:268` | W500；其余同 | ◐ W550→500；影响主按钮字重 |
| 4 | `.ah-input/.ah-select/.ah-textarea` `cl:107-110` | H32 / R8 / F14；hover fill；focus shadow；focus-visible accent 2px | 全局字段 `ds:362-368`；`at:18-19,39-40` | H32（团队紧凑字段，`at:18`）；R8；bg card-inner + inset hairline；hover fill；180ms | ✅ 基本对齐；焦点色用 `--focus` 而非 accent（见 #45） |
| 5 | `.ah-icon-btn` `cl:123-125` | 28×28 / R8；hover raised 6%；无 active scale | `.icon-button` `ds:346-348` | 28×28 / R8；hover row-hover 5%；active .94 | ◐ 两处：hover 6%→5%，补 `scale:.94`；全局图标按钮 |
| 6 | `.ah-seg` `cl:132-136` | H32；子项 24；F14；R13/10；edges+thumb ✅ | `.ds-seg` `ds:257-263` | H44；子项 36；F17；R13/10 | ◐ 高度/字号差一档；seg 用于设置行，加高 12px 会影响设置页行高 |
| 7 | `.ah-chip` `cl:141-143` | H24 / R6 / F12.5 / fill + chip-border | `.ds-chip` `ds:302` | 同；颜色 faint（当前 muted）；可保留 sans（PandaCode 用 mono 是代码语境） | ◐ 结构已对齐；颜色差一档 |
| 8 | `.ah-dot` / `.ah-status-dot` `cl:151-164` | 8×8；running/info、done/success、warn、danger、muted | `.ds-dot` `ds:306` | 8×8；currentColor | ✅ 已对齐 |
| 9 | `.ah-pop` 共享玻璃 `cl:497-499` | fill .82；border 16%；R18；inset 顶部/左侧高光；blur 26/1.35；shadow pop | `.floating-menu` `st:642`；`mo:25-29`；`ds:378` | fill .72；border white 8%；R12（通用）/16（picker）；**无 inset 高光**；shadow `0 18px 48px -12px deep, 0 4px 12px -5px near` | ○ 改动面最大：所有插件 popover；建议先只改 `.ah-picker` 与 team，不动通用 `.ah-pop` |
| 10 | `.ah-team-orchestrator.ah-pop` `cl:500` | W620；max-H min(680,100dvh-120)；R16；border strong 16%；glass .82；blur 26/145 | `.model-menu.floating-menu` 的卡半径 16 `mp:6`；`.ds-card` 的 16 `ds:89`；flat glass `mo:25`、`st:642` | R16；border **glass 8%**（不是 16%）；fill .72；无高光 | ◐ 结构对，边框过重；只影响团队弹层，低风险 |
| 11 | `.ah-team-header-chip` `cl:506` | H24 / R6 / F11.5 / W500；muted | `.ds-chip` `ds:302` | H24 / R6 / F12.5；状态色可覆盖 | ◐ 字号 11.5→12.5；团队内，低风险 |
| 12 | `.ah-team-body` `cl:512` | pad 12 14 14；gap 12；滚动 | `.ds-card` 外 6 + inner 2；团队无直接对应 | gap 11（`--ds-section-gap`）或保持 12 | ✅ 视觉几乎无差；不必改 |
| 13 | `.ah-team-card` / `.ah-team-inner` `cl:517-518` | 外 pad6/R16/hairline/card+shadow；内 pad2/R10/inner | `.ds-card` / `.ds-card-inner` `ds:219-220` | 同 | ✅ 已精确对齐，勿动 |
| 14 | `.ah-team-status-row` `cl:520` | H48；pad 3 10；gap10；R8 | `.ds-row` `ds:228-230` | H48（带 sub）；pad 3 10；gap12；R8 | ◐ gap 10→12，一行改动；低风险 |
| 15 | `.ah-team-status-dot` `cl:522` | 8px + 3px 12% ring | `.ds-dot` `ds:306`；`.ds-row-icon>.ds-dot` 2px ring `ds:237` | 8px + 2px ring | ◐ ring 3→2；细节 |
| 16 | `.ah-team-snapshot-state` `cl:528` | 14.5 / 500 | `.ds-row-title` `ds:239` | 16 / 450 | ○ 最显眼的团队字号差；行高 48 可容纳，截断风险中 |
| 17 | `.ah-team-snapshot-meta` `cl:529` | 12.5 / muted | `.ds-row-sub` `ds:240` | 15 / muted | ○ 12.5→15；620px 弹层内会更多截断，需目测 |
| 18 | `.ah-team-snapshot-controls .ah-btn` `cl:531` | H28；pad 0 10；R8；F12.5；ghost | `.ds-link` 16/500 `ds:252`；或让位给 icon-button | 保持 28（文本动作），不要套 36 的 `.ds-btn` | ⏸ 结构不同；硬套 36 会挤爆状态行 |
| 19 | `.ah-team-actions` `cl:542` | H50；gap6；上边框；按钮 34 | `.ds-card-foot` H40/gap12 `ds:224`；`.ds-btn` 36 `ds:271` | H40；gap12；按钮 36 | ◐ 高度 -10、gap +6；团队底部按钮，低风险 |
| 20 | `.ah-team-section-head` `cl:549` | H32；pad 0 10；F13；muted | `.ds-section-head` `ds:212` | H32；pad 0 10；F15.5；muted | ○ 13→15.5；分组标题更清楚 |
| 21 | `.ah-team-config-row` `cl:552` | H48；pad 3 10；gap10；R8 | `.ds-row` `ds:228-230` | H48；gap12；R8 | ◐ gap 10→12 |
| 22 | `.ah-team-config-main strong` `cl:555` | 14.5 / 500 | `.ds-row-title` `ds:239` | 16 / 450 | ○ 团队主行标题 |
| 23 | `.ah-team-config-main small` `cl:556` | 12.5 / muted | `.ds-row-sub` `ds:240` | 15 / muted | ○ 团队副行 |
| 24 | `.ah-team-tabs` `cl:572-577` | H38；段 30；F13；R10/10；edges+thumb ✅ | `.ds-seg` `ds:257-263` | H44；段 36；F17；R13/10 | ◐ 高度/字号；4 个中文 tab 在 620px 内够用，但 +6px 头高；P1 |
| 25 | `.ah-team-tabs-thumb` `cl:573` | translate 180ms ease-out，始终启用 | `trackSegment` + `mp:132` 的门控 | translate 240ms spring；仅 hover/focus 或首次定位后启用 | ◐ 当前打开弹层可能看到 thumb 滑入；加 `data-segmented` 门控 |
| 26 | `.ah-team-orchestrator .ah-status-main strong/small` `cl:592-593` | 14.5/500；12.5 | `.ds-row-title/sub` `ds:239-240` | 16/450；15 | ○ 与 #16/#17 同一阶梯；可批量改 |
| 27 | `.ah-team-orchestrator .ah-status-state` `cl:595` | H24；pad 0 8；R6；F11.5；W500 | `.ds-chip` `ds:302` | H24；R6；F12.5 | ◐ 字号 |
| 28 | `.ah-team-task` / `-state` `cl:607,611` | 48；pad 6 10；R8；state 24/6/11.5 | `.ds-row` + `.ds-chip` | 48；R8；state 24/6/12.5 | ◐ 与 #14/#27 同步 |
| 29 | `.ah-msg-list` / `.ah-msg-line`（团队内）`cl:612-618` | gap2；line pad 8 10；head 11.5；body 13/1.5；unread 2px info 左条 | PandaCode 无消息卡；就近 `.architect-worker-message` 11/1.65 `ar:87-89` | 保留 13/1.5（阅读面），head 11.5 可保持 | ⏸ 有意不缩到 11px；不要为了“像素对齐”牺牲可读性 |
| 30 | `.ah-msg-line`（通用）`cl:1410-1415` | pad 6 8；border 1；R8；head 12；body 13 | 同上 | 团队消息用 scoped 覆盖；通用保持 | ⏸ 被 `TeamMessagesSection` 复用（`cl:11825`），不要改成无边框 |
| 31 | `.ah-team-member-file` `cl:624` | F11.5 mono；R5；border | `.ds-chip` 12.5 mono / R6 `ds:302` | 12.5 / R6 | ◐ 文件 chip |
| 32 | `.ah-team-member-approval-chip` `cl:630` | H22；pad 0 7；R6；F11.5；warn | `.ds-chip` 24/6/12.5 `ds:302` | H24；pad 0 8；F12.5 | ◐ 与 #27 同步 |
| 33 | `.ah-workers-row` `cl:1730` | 卡片：border 1；R10；card-inner | `.architect-worker-row` `ar:131` | 行 H64；R0；无卡边框（面板内行） | ○ 结构差；DSH 的行在 drawer 里是卡，改成无边框会破坏分组；P2 慎重 |
| 34 | `.ah-workers-head` `cl:1731` | min-H64；pad 8 10；gap8；R10 | `ar:131` | H64（固定）；pad 0 8；gap12；R0 | ◐ 高度已对；pad/gap 差 |
| 35 | `.ah-workers-main strong` `cl:1734` | 15 / 450 | `ar:143,146` | 13 / 500 | ○ 15→13；DSH 比 PandaCode 更松，缩放会显得更密 |
| 36 | `.ah-workers-main small` `cl:1735` | 13 / muted | `ar:144,147` | 11 / muted | ○ 13→11 |
| 37 | `.ah-workers-state` + `::before` `cl:1736-1737` | F12；dot 7 | `ar:148` + `.ds-dot` 8 | F11/500；dot 8 | ◐ 字号 -1、dot +1 |
| 38 | `.ah-workers-meta` `cl:1741` | F12 / faint | `ar:109` checkpoint time 10；`ar:147` 10 | 10–11 / faint | ○ 细节 |
| 39 | `.ah-workers-body` `cl:1742` | pad 8 10 10；gap7；top border | `.architect-worker-detail` `ar:77` | pad 6 8 10 | ◐ 上/左各 -2；低风险 |
| 40 | `.ah-workers-live` `cl:1759` | 12 mono；max-H160；pad 7 8 | `ar:97` | 10 mono；max-W100%；pad10 | ○ 10px 可读性差；建议 11px 折中（未验证观感） |
| 41 | `.ah-approval` `cl:1381` | pad 8 9；R10；card-inner；gap4；border line | 有效样式 `rc:162-169`；基础 `ab:2` | 保持 R10 内卡；外层参考 `rc:162` 的 pad 6 6 6 14；actions 28/12/8/13；deny raised | ◐ 只调 actions/deny，不套外层 16px（它已在 `.ah-card` 内） |
| 42 | `.ah-approval-head strong` `cl:1384` | 13 / 500 | `.approval-group strong` 12/600 `ab:16`；group span 11 mono `ab:17` | 12 / 600 | ◐ 字号 -1、字重 +100 |
| 43 | `.ah-approval-meta` `cl:1385` | 12 / faint；gap6 | `ab:17` | 11 mono / muted | ◐ 若要做“命令行”语义，改 mono；否则保持 |
| 44 | `.ah-approval-actions .ah-btn` `cl:1388` | H26；pad 0 9；R6；F12 | `rc:164` | H28；pad 0 12；R8；F13 | ○ 审批按钮最直接的对齐项；只影响审批区 |
| 45 | `.ah-root :focus-visible` `cl:53` | 2px `--ah-accent` offset 2 | `ds:344` + `--focus` | 2px `--focus` offset 2 | ⏸ 可选；换黄色焦点环会与 DSH 宿主蓝色体系冲突，**需产品决定** |
| 46 | `.ah-picker` `cl:1769` | W min(760,94vw)；H min(720,90vh)；R18；border 16% | `.model-menu.floating-menu` `mp:6`；`st:642` | R16；flat glass；border 8%；不固定的高度（内容决定） | ◐ R18→16 + 材质；宽度/高度是 P7 的刻意设计（HANDOFF:428），**不要改 anchored 尺寸** |
| 47 | `.ah-picker-search` `cl:1770` | pad 14 16；input H30/F15；底边 1 | `mp:12-14` | H38；pad 0 14；F13；无底边（glass 上裸行） | ○ 行高 -?：搜索区从 ~58 降到 38，列表多出 20px；影响居中 picker |
| 48 | `.ah-picker-body` `cl:1774` | grid 200–240 + 1fr；无 gap | `mp:4,18` | grid 160 + 1fr；gap 6；padding 0 6 6 | ○ rail 收窄 40–80px；列表更宽；anchored 仍用 inline 尺寸 |
| 49 | `.ah-picker-side` `cl:1814` | pad 10 8 4；右分割线 1 | `mp:19` | rail 无填充/无分割线；列表是唯一 inset 面板 | ○ 结构差；去掉分割线后靠列表卡边界分层 |
| 50 | `.ah-picker-side-item` `cl:1823` | min-H34；pad 0 8；R8；F13 | `mp:24` | H28；pad 0 8；R8；F13 | ◐ 34→28；点击目标变小，触摸屏风险 |
| 51 | `.ah-picker-harness` `cl:1829` | min-H32；gap9；F13 | `mp:24` | H28；gap8；F13 | ◐ 32→28 |
| 52 | `.ah-picker-model` `cl:1849` | min-H32；gap9；F13；active card-inner | `mp:50,63-64` | H28；gap8；F13；active fill-hover + 500 | ◐ 32→28；active 底改 9% |
| 53 | `.ah-picker-model-id` `cl:1856` | F11；45%；faint | `mp:54` | 12.5；45%；muted | ○ 11→12.5 |
| 54 | `.ah-picker-effort-options` `cl:1867` | H30；pad2；border line-2；R8；bg card | `mp:86` | H30；pad2；border + seg edges；R8；bg track | ◐ 加 edges/bg；几何已对 |
| 55 | `.ah-seg-thumb` `cl:1868` | 160ms；bg card-inner；shadow-thumb | `mp:87,132` | 240ms spring；bg `--ds-thumb`；仅在 hover/focus 后滑 | ◐ 首要动效缺口 |
| 56 | `.ah-picker-effort-option` `cl:1869` | H24；pad 0 10；R6；F12 | `mp:88` | H24；pad 0 4；R6；F12.5 | ◐ 字号 +.5 |
| 57 | `.ah-picker-empty` / `.ah-picker-error` `cl:1861,2008` | 13 faint / 12 danger | `mp:74-75` | 12.5 muted / 12.5 danger | ◐ 统一到 12.5 |
| 58 | `.ah-picker.is-anchored` 材质 `cl:1917-1928` | 蓝灰玻璃 `rgb(237 243 250/.68)`；R20；blur 34/1.55；inset glints；阴影双段 | flat glass `st:642`；`mo:25` | 中性 `.72` 玻璃、R16、26/1.45、无 glint；shadow deep/near | ○ 只影响 composer picker；视觉差最大，但需保留 inline 定位 |
| 59 | picker 窄屏 `cl:2020-2026`（`@700` 上下堆叠） | 单列 + 上下两行 | `mp:98-107`（`@519` rail 36、隐藏 label/count、effort 单列） | 保持 2 列，rail 收成图标列 | ○ 结构改动最大；P2，先量 519px 下是否可用 |
| 60 | `.ah-switch` `cl:127-130` | 37×24；knob 18；off 12%；on text；left 16 | `.ds-toggle` `ds:287-299` | 37×24；off dark `rgb(0 0 0/.2)`；knob off `--muted`/`--bg`；on `--ds-primary-bg/fg` | ◐ 几何已对；补 dark off/knob token 与“用户操作后才滑”的门控 |

> 表格共 60 行，超过验收要求的 20 行；其中 `✅ 5 / ◐ 32 / ○ 19 / ⏸ 4` 是快照状态，不是完成度评分。

---

## 5. 优先级（视觉收益 / 风险）

### P0 — 先做，用户第一眼能看到，且作用域可控

| 动作 | 改完用户会看到什么 | 风险 / 边界 |
|---|---|---|
| 1. `.ah-btn` 圆角 `--ah-ds-radius-control` → `--ah-ds-radius-inner`（`cl:113`） | 所有插件按钮从“方一点”变成 PandaCode 的 10px 圆角，和 chip/seg 的圆角语言统一 | 影响全部 `.ah-btn`（设置/弹层/picker）；不碰宿主 |
| 2. 团队行牌阶梯：`cl:528-529,555-556,592-593,609-610` 的标题 16/450、副标题 15 | 团队状态/配置/任务行出现 PandaCode 的“大标题 + 15px 说明”层级，不再一律 14.5/12.5 | 只影响 `.ah-team-orchestrator`；620px 弹层内副标题会更多省略，需截图确认 |
| 3. 团队分组标题 `cl:549` 13→15.5 | “团队配置 / 工作 / 成员”等分组名与行标题拉开层级 | 仅团队弹层；不会撑高（32px 容器不变） |
| 4. 团队/任务/状态 chip `cl:506,595,611` 11.5→12.5 | 胶囊里的字更接近 PandaCode 的 24px chip，不再显得“小一号” | 会略增宽；`max-width:100%` + 省略已存在 |
| 5. 审批按钮 `cl:1388` 26/9/6/12 → 28/12/8/13；deny ghost→raised（`rc:164-167`） | 批准/拒绝变成 PandaCode 有效样式里的 28px 成对按钮，拒绝不再是透明文字 | 只影响审批区；批准仍是 neutral primary，不改语义 |
| 6. thumb/row 动效接线：`cl:573,1868` 用 `--ah-ds-ease-*` + 240ms spring；首次挂载先定位再启用 transition | tab 和 effort 滑块不再“打开就滑一下”，hover 时才平滑跟随 | 需要一帧测量或 `data-segmented` 门控；纯 CSS 可做 `transition:none` + `[data-ready]` |

### P1 — 收益高，但会动结构或跨面板

| 动作 | 改完用户会看到什么 | 风险 / 边界 |
|---|---|---|
| 7. Picker 单行密度：`cl:1823,1829,1849` 34/32/32 → 28；`cl:1774` rail →160、gap 6 | 居中 picker 从“稀疏列表”变成 PandaCode 模型菜单的紧凑单行列表，一屏多看 3–4 行 | 点击目标变小；触屏/窄窗需保留 32 的 hit area 或加 padding |
| 8. Picker 列表成为唯一 inset 面板：`cl:1814` 去右分割线，`cl:1867` 加 seg edges，列表用 `--ds-card-inner` + card shadow | rail 融进玻璃，右侧列表像 PandaCode 的 `.model-menu-list` 一样浮起 | 只影响 picker；anchored 的 inline 尺寸不变 |
| 9. 团队分段 38/30/13 → 44/36/17（`cl:572-574`） | 4 个 tab 变成 PandaCode 的 44px 分段轨，选中 pill 更明显 | 弹层头高 +6px；中文 4×2 字在 620px 内仍够，但窄屏 `@560` 仍会把按钮压到 12.5 |
| 10. Workers 面板向 architect 密度靠：`cl:1734-1735` 15/13 → 13/11，`cl:1731` pad 8/10 → 0/8、gap 12，行高固定 64 | 工作智能体列表从“宽松卡片”变成 PandaCode 的 64px 密集行，一屏更多 worker | 可读性下降；如果 DSH 的 drawer 更宽，建议只改到 14/12（折中，未验证） |
| 11. 浅色表面补丁：把旧别名 `--ah-card` / `--ah-card-inner` / `--ah-raised` 指向 `--ah-ds-card` / `--ah-ds-card-inner` / `--ah-ds-raised`（`cl:41` 目前两套并存，旧别名仍是 2/3.5/6%） | 浅色主题下卡片/内卡/抬升面不再共用深色 2/3.5/6%，看起来不再“灰成一片” | 需要宿主 `--dsw-alias-bg-layer-1` 可解析；宿主 token 行为**未验证**；会波及全部插件表面 |
| 12. `.ah-pop` 通用玻璃去高光、fill .72、border 8%（`cl:497`） | 所有插件 popover 从“亮面玻璃”变成 PandaCode 的 flat glass，和 picker/团队更统一 | 影响 progress/import/export/btw 等所有 popover；P1 而非 P0 |
| 13. 团队弹层边框 16% → glass 8%（`st:642`；卡内层才用 `--ah-ds-border` 7%，`cl:500`） | 弹层边缘从“明显描边”变成 PandaCode 的发丝线，更像一张浮起的卡 | 只影响团队弹层；深色下低对比，需确认不糊 |
| 14. 字段焦点色 `--ah-accent` → `--focus`（`cl:110`） | 键盘聚焦从蓝色描边变成 PandaCode 的暖黄焦点环 | 与宿主蓝色体系冲突；**需产品决定**，默认建议保持 |

### P2 — 细节/一致性，收益有限或有明确反例

| 动作 | 改完用户会看到什么 | 风险 / 边界 |
|---|---|---|
| 15. `.ah-workers-live` 12→11 mono（`cl:1759`） | 实时输出更接近 PandaCode 的 10px 代码块，稍紧凑 | 11 已接近可读下限；不要降到 10 |
| 16. `.ah-picker` R18→16（`cl:1769`） | 居中 picker 的圆角与卡片系统一致 | 与 anchored 的 20px 圆角（`cl:1917`）仍不一致；anchored 另议 |
| 17. `.ah-team-actions` 50→40、gap 6→12（`cl:542`） | 团队底部操作条更矮、按钮间距更松 | 高度变化会移动弹层底部；与 `@560` 的 `flex:1` 规则叠加需复测 |
| 18. `.ah-avatar` 20/6 → 22 圆形（`cl:167`） | 团队/列表头像从圆角方片变成 PandaCode 的圆形头像 | 影响所有使用 `.ah-avatar` 的插件表面；品牌字母排版会变 |
| 19. `.ah-chip` 颜色 muted → faint（`cl:141`） | chip 字更淡，和 PandaCode 的 quiet chip 一致 | 可能降低可读性；状态 chip 已有 is-ok/is-warn 覆盖 |
| 20. `.ah-workers-row` 去卡边框/圆角 0（`cl:1730`） | workers 列表变成 PandaCode 的“面板内平铺行” | 在 DSH drawer 里会失去分组边界；建议保留卡，改行内边距即可 |
| 21. `.ah-switch` dark off 轨道 `rgb(0 0 0/.2)`、knob 阴影（`cl:127-130`） | 深色下关闭态更“凹”，和 PandaCode 开关一致 | 影响所有开关；需确认 disabled/hover 不糊 |
| 22. picker 窄屏 `@700` 堆叠 → `@519` 图标 rail（`cl:2020-2026`） | 窄窗仍保持左右两栏，rail 只留图标，像 PandaCode | 519px 下图标 + 列表可用性未知；需真实截图，风险最高 |

---

## 6. 未验证、边界与不做的事

1. **宿主 token 的真实值未验证**：`--dsw-alias-label-primary`、`--dsw-alias-bg-layer-1`、`--dsw-alias-state-*` 由 DSH 宿主提供；本文只按 `.ah-root` 的 fallback（`cl:41`）讨论。浅色表面 (#11) 和状态色 (#1.2 D) 的最终观感取决于宿主，必须在真实桌面端截图后才能定稿。
2. **浅色对比度未复测**：`HANDOFF.md:418` 记录“两套主题最低 4.9:1”，但本次没有运行浏览器测量；`--ah-muted` 60% 在近白底上的实际对比度、以及 `ds:105-108` 的 85/90/75/70% 步进是否要再套一层，标「未验证」。
3. **没有启动 DSH、没有读真实 profile、没有截图**：本文的测量全部来自 CSS 源码与 `rem` 换算；`.ah-team-orchestrator` 在真实 620px 弹层里的换行/截断未截图验证。
4. **`.ds-field` 不存在**：`design-system.css` 无此选择器；字段样式来自 `ds:362-369` 与各组件自己的 input 规则（`at:18,39-40`、`ar:41`）。不要新增一个假的 `.ds-field` 只为了“对齐名字”。
5. **`html[data-theme="dark"]` 不能直接抄**：DSH 用 `body[data-ds-dark-theme]`（`cl:46`）；`html:not([data-theme="dark"])` 在 DSH 里就是默认分支，不需要写 `not`。wallpaper/vsix 分支不迁移（DSH 全文无这些属性）。
6. **`agents-dock.css` 的玻璃层与 `AGENTS.md` 的 flat-glass 约定冲突**（`ad:7,34,38` 有 gradient + ring + highlight；约定见 `AGENTS.md` 的 “no top highlight or `--glass-ring` outline”）。本文只把它的行/字号当参考，材质目标仍用 `st:642` / `mo:25`。
7. **`.approval-bar` 的有效样式是 `rc:162-169`，不是 `ab`**：`#approval-bar` 位于 `.conversation-pane`（`main.ts:510,2680`），后者在主样式之后加载（`main.ts:28`），所以 24px 按钮（`ab:23`）不会生效。只读 `ab` 会做错。
8. **行号会漂移**：`client.js` 在本文件写作期间被并行 writer 改过（token 层提升到 `.ah-root`）；本文锁定在 blob `71dcc22` / 2026-12-02 01:03:22。之后若再改，行号会漂移；改前用选择器名定位，本文的选择器表比行号更稳定。
9. **不要改宿主 slot 的占位尺寸**：`.ah-trigger`（`cl:1117`，28px 高）、`.ah-seat`/`.ah-model-trigger`（`cl:1308-1309`，`max-width:min(300px,44vw)`）位于 composer 的 header corner / input right；改它们会把宿主 composer 撑开或换行。本文的 P0/P1 都不含这些项。
10. **不要改 `[class*="_panel"]:has(.ah-settings)`**（`cl:38-40`）：它是插件设置页借用宿主面板宽度的唯一约定，改宽度会影响宿主设置外壳。

---

### 附：一句话交接

先做 P0 的 6 条（按钮圆角、团队行牌阶梯、分组标题、chip 字号、审批按钮、thumb 动效），再做 P1 的 picker 密度与 workers 密度；浅色表面与焦点色必须等真实宿主截图/产品确认后再动。
