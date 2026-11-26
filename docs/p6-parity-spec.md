# P6 parity spec — make the plugin look and behave like PandaCode

Source of truth: `../pandacode-src/pandacode-0.3.100` (`src/settings.ts`,
`src/settings.css`, `src/agent-teams.ts`, `src/agent-teams.css`,
`src/architect.ts`, `src/architect.css`, `src/provider-settings.ts`,
`src/model-routing.ts`, `src/design-system.css`, `docs/screenshots/*`).

The current plugin mixed four different surfaces into Settings → 智能体团队.
PandaCode does not: Settings has four panels, the team setup is a popover, and
the board is its own full page. This round separates them and adopts the
PandaCode design system.

## 0. 达成情况（2026-11-24 按当前代码核对）

这张表是这份 spec 的状态说明；下面各节保留原始目标描述（那是设计输入，不是完成的证明）。每次只按**代码里真的存在**的东西打勾。

| Spec 节 | 状态 | 证据（读过的文件） |
|---|---|---|
| §1 设计系统 token | ✅ 已做 | `client/client.js` 的 `--ah-*` token 块（text/muted/faint/card/border/accent/success/danger/warn/info/team/worktree/plan/full、radius、shadow） |
| §2 四个设置页签 | ✅ 已做 | `settings.section` → 四个 tab：智能体框架 / 提供方 / 智能体团队 / 模型路由 |
| §2.1 智能体框架 | ✅ 已做 | 默认智能体 / 默认模型 / 智能体更新 / 每轮结束后检查项目 / 已安装智能体 / 高级（发现全部模型） |
| §2.1 真实 provider logo | ❌ 未做 | 头像仍是 `agent.color` 底色 + `agent.letter` 首字母（`agentAvatar()`），没有图片资源；`docs/*.png` 里的截图也是字母头像 |
| §2.2 提供方 | ✅ 已做 | 10 行默认 provider（`DEFAULT_PROVIDERS`）、折叠卡、Base URL/Key/模型/账号池 |
| §2.3 智能体团队 | ✅ 已做（lead 的 effort 在 picker 里选，团队编辑器本身没有 effort 下拉） | 经典团队设置 / 智能体团队 / 主导指导 / 团队编辑器（模型复选框 + 主控单选 + N 个模型计数） |
| §2.4 模型路由 | ✅ 已做 | 模式分段控件、最低成功率、本地启发式、试路由（`/routing`、`/route`） |
| §3 Architect & workers 弹层 | ✅ 已做（另加子智能体区） | 弹层结构按 §3；后面新增 **子智能体** 区（`/subagents*`） |
| §4 Workers 面板 | ✅ 已做 | 看板抽屉 **工作智能体**：行状态、transcript、live output、follow-up、cancel、checkpoint |
| §5 全屏任务看板 | ✅ 已做（四列/卡片/详情/添加任务/五个抽屉） | `client.js` 的 `ah-board-*` 四个 stage、400px 详情、Add task 对话框 |
| §5 项目筛选（PandaCode 的 `All projects`） | ❌ 未做 | 看板标题写死为「全部项目」，没有筛选控件、也没有 project 维度 |
| §5 任务评论 | ❌ 未做 | `src/tasks.js` / `client.js` / 路由里都没有 comment 实体 |
| §5 GitHub 导入 | ❌ 未做 | 没有任何 GitHub issue/PR 导入路由或 UI |
| §6 状态卡 + composer 按钮 | ✅ 已做 | `conversation.session.header.corner` 胶囊 + `conversation.input.right` 团队按钮 |
| §7 后端补遗 | ✅ 已做 | `defaults.classicTeamSetup`、session 架构师的 agent/model/effort 元数据、`overview.host.cwd` |
| §8 测试/验收 | ✅ 已做（数字每次都重跑） | 见 `docs/verification.md` 的 2026-11-24 节 |
| §9 DSH 外壳（侧边栏 / Changes / GitHub / 终端） | ⏸ 不做（边界，不是缺口） | 本插件只拥有 agent-hub 的四个设置页 + 弹层 + 看板；不伪造 DSH 自己的外壳 |

一句话结论：**布局和交互 parity 已完成；“真实 logo / 项目筛选 / 评论 / GitHub 导入” 四项仍旧没做，DSH 外壳仍然不属于本插件。** 其余地方不要再写“与 PandaCode 完全一致”。

## 1. Design system (dark, measured from PandaCode)

Use these values in the plugin stylesheet (fall back to DSH tokens where the
host already supplies text/bg):

```
text        #f3f4f6 (DSH label primary)
muted       color-mix(in srgb, var(--ah-text) 60%, transparent)
faint       color-mix(in srgb, var(--ah-text) 42%, transparent)
page        DSH bg layer 1
card        color-mix(in srgb, var(--ah-text) 2%, transparent)
card-inner  color-mix(in srgb, var(--ah-text) 3.5%, transparent)
raised      color-mix(in srgb, var(--ah-text) 6%, transparent)
border      color-mix(in srgb, var(--ah-text) 7%, transparent)
border-2    color-mix(in srgb, var(--ah-text) 16%, transparent)
accent      DSH business primary
success #3fba50 · danger #fa524a · warn #f5a524 · info #15a0ec
team #b897fb · worktree #f27fb2 · plan #85aeff · full #f5a524
```

Geometry:

- content `width:min(720px, calc(100% - 48px)); padding:36px 0 64px`
- outer card: radius 16, 1px border, 6px padding, card fill, soft shadow
- inner card: absolute inset 6px, radius 10, card-inner fill, own hairline
- rows: min-height 48px with a subtitle, 40px single line, padding 4px 12px
- row title 15px/450; subtitle 13px muted; section heading 13px muted, 28px
  min-height, margin 24px 0 6px, padding 0 10px
- buttons 34px, radius 8; primary = text-colored fill with dark label
- toggle 37×24; segmented track 32px with a raised thumb
- panels/popovers: radius 14, glass `rgb(34 34 34 / .82)` + 1px hairline +
  backdrop blur 18px, shadow `0 10px 40px rgb(0 0 0 / .45)`
- no gradients, no literal greys outside this token block, no animated layout

## 2. Settings tabs — exactly four, original content

### 2.1 智能体框架 = PandaCode Settings → Agents

Order and labels:

1. group (outer + inner card):
   - row **Default agent** · right: control showing `provider logo + name + chevron`
   - row **Default model** · right: `model + chevron`
   - row **Agent updates** · right: `Check updates` button
   - row **Project checks after turns** · right: toggle, subtitle explains the
     project's own test/check command runs with the user's environment
2. heading **Installed agents** + refresh icon at the right
3. group of expandable diagnostic rows, one per real harness (exclude the
   GLM/MiMo aliases from the count):
   - summary: 20px avatar/logo, name, availability (`● Installed` /
     `Not installed` / `Needs setup`), chevron
   - expanded: `Version`, `Location` (code), `Models` (chips), `Adapter`
   - clicking a row does NOT change the default; explicit actions only
4. fold **Advanced**:
   - `发现全部模型` button (calls `/models/discover` with no ids)
   - note about GLM/MiMo sharing Claude Code
   - current provider discovery errors, if any

状态（见 §0）：结构、行、展开详情、高级区都已实装；**真实 provider logo 未做**，
头像仍是品牌色底 + 首字母。

Remove: the old "团队/刷新" header buttons, the 20-agent summary line, and the
custom card grid. Do not put team/board content here.

### 2.2 提供方 = PandaCode Settings → Providers (Connections)

- heading **Sign-ins and keys**
- one collapsible connection card per provider (10 rows), summary:
  logo + name + one state word (`Key saved` / `From environment` / `No key` /
  `Installed` / `Needs setup`) + chevron
- body: short explanation, Base URL input + Save, key form (password + Save /
  Remove), discovered model chips + `发现模型`, provider model chips, and for
  Codex/Claude the existing account panel (import current, add account, pool).
- Keep the existing security rules: keys never come back to the browser.

### 2.3 智能体团队 = PandaCode Settings → Agents → Agent teams

Only this (NOT the architect/worker editor, NOT task board, NOT worktrees):

1. group:
   - row **Classic team setup** · toggle (`defaults.classicTeamSetup`)
   - row **Agent teams** · `New team` button
   - row **Lead guidance** · `Save` button; textarea below (global guidance)
   - team list: one row per saved profile with avatar, name,
     `lead · N models`, `使用中` chip for the active profile, `Edit`, `Delete`
2. team editor (hidden until New/Edit):
   - `Team name`
   - `Filter models…`
   - grouped checkboxes by harness (installed agents); each row: model name,
     `Lead` radio (only enabled for checked rows), optional effort select only
     when the model advertises efforts
   - `N models` count, Cancel, Save team

状态（见 §0）：除“每行的 optional effort select”以外都已实现；lead 的 effort 通过
模型 picker 选择并存进 `architect.effort`，团队编辑器里没有 effort 下拉。
3. empty state: “还没有团队。新建一个团队，选择它可编排的模型和主控模型。”

Mapping to the existing state: a team is a `profiles[]` entry. Lead =
`architect` (`mode:"session"`, `agent`, `model`, `effort`). Included models =
`workers[]` (`provider`, `model`). Saving sets `activeProfileId`. Do not create
a second team store.

### 2.4 模型路由 = PandaCode Settings → Agents → Model routing

- group:
  - row **Model routing** + short explanation that this is the local heuristic
  - row **Pick worker models locally** · toggle
  - row **Mode** · segmented control `Cheap / Balanced / Best`
  - row **Minimum chance of success** · number/range, visible only for Cheap
  - row **Profiler** · status `Local heuristic` / `Ready`
- group: **Try routing**
  - textarea, `Route` button, result with pick (logo, model, harness),
    success %, cost index, difficulty, alternatives in compact rows
- Keep the current `/routing` and `/route` logic.

## 3. Team popover — “Architect & workers”

Trigger: the status card button **Architect & workers**, and (if the official
slot is safe) `conversation.input.right` with a people icon + count.

Structure (match `architect.ts`):

1. header: **Architect & workers** + close
2. **Team profile** row: picker (saved profiles) + `Save as…` + manage/delete
3. **Architect** section label `Plans & reviews`
   - model button: provider logo + model name + harness + chevron; click opens
     a picker of installed agent/models (search)
   - **Lead guidance** textarea + `Reset to default`
4. **Workers** section + `Add`
   - numbered rows: `1`, model button (logo + model + harness), remove icon
   - role hint `Workers share this checkout`
5. **At once** row: `Unlimited` checkbox + number input
6. note: shared checkout, overlapping write scopes wait
7. footer: `Use a single agent` (left, secondary) + `Save setup` (right,
   primary). Saving writes the active profile and keeps the selected models.

Move the existing `TeamModal` content here and restyle; remove it from the
settings tab.

## 4. Workers panel — like PandaCode `architect-panel`

A side panel (right drawer, 420px) opened from the team popover or status card:

- header: `Workers` + task count + close
- one 64px row per persistent worker: 28px glyph, worker name, model · harness,
  state (`Working…` / `Done` / `Needs you` / `Failed`), chevron
- detail: assignment, transcript, streaming output, follow-up input,
  cancel button, checkpoint (summary/next/blocker), approvals for that worker
- keep polling at 4s; do not add a second timer.

## 5. Project board — full-page overlay

Trigger: status card **任务看板** and a board icon in the header card.

Layout (match `board.webp`):

```
┌ Project board · All projects                  [审批 N] [工作树 N] [+ Add task] [×] ┐
│  ● Pending 3   ● In progress 1   ● Review 5   ● Settled 1                       │
│  card          card               card          card                            │
└──────────────────────────────────────────────────────────────────────────────────┘
```

状态（见 §0）：四列看板、卡片、详情、添加任务、五个抽屉已实装；图中的
`All projects` 目前只是写死的标题文字，**没有项目筛选、没有评论、没有 GitHub
导入**——这三项不要当成已完成。

- full-screen fixed overlay, dark page, max width 1400px, padding 32px
- four columns; each header: stage dot, label, count, `+` (opens Add task with
  that stage)
- task card: title (15px), provider logo + agent name + workspace basename,
  chips (`approval`, `worktree branch`, `worker`), pending `▶ Start` button,
  running dot, error line
- click card selects it and opens a right detail panel (400px): title,
  description, agent/model/approval/worktree, runs, transcript, start/stop/
  settle/reopen/delete, approvals, worktree status
- Add task dialog: title, description, agent, approval, active worktree; body
  creates a task with `cwd` = selected worktree path or current workspace.
- Board also hosts:
  - **Approvals** button → list with approve/deny
  - **Worktrees** button → create/status/remove (force = approval)
  - **Team messages** drawer with notes/messages
- Move these out of settings entirely. The settings tabs must not mention tasks.

## 6. Status card — like “Ready for review”

Header trigger stays in `conversation.session.header.corner`:

- compact pill: people icon + `Team` + running/total count
- popover:
  - header: `Ready for review` (or `Team is working…`) + `N tasks` + settings icon
  - task rows / worker rows: glyph, name, model · harness, state (`Done`,
    `Working…`, `Needs approval`), chevron
  - fold **Team messages** with recent messages + unread count
  - footer: `Architect & workers`, `任务看板`, `刷新`
- no generic "CLI 团队 0" text if there are no workers; show
  `No active workers` + setup button.

Optional official composer button: `conversation.input.right` with a people
icon, opening the Team popover. Test in the desktop app; if it crowds the
composer, keep only the header trigger.

## 7. Backend additions required

1. `defaults.classicTeamSetup: false` in store/defaultState, normalized as a
   boolean; `/defaults` already passes the body through.
2. `normalizeProfile`: for `architect.mode === "session"`, preserve optional
   `agent`, `model`, `effort` metadata (validate a known agent when present)
   instead of forcing nulls. `cli` still requires a runnable adapter.
3. `overview.host.cwd = process.cwd()` so the board can default a task cwd.
4. No new task/worktree/approval routes: the existing P5 API is enough.

## 8. Tests / acceptance

- Update `test/client-load.test.mjs` for the new section labels/classes:
  four tabs, `Installed agents`, `Classic team setup`, `Architect & workers`,
  board stages, status card.
- `test/store.test.mjs` / `store-p5` for `classicTeamSetup` and session
  architect metadata.
- Desktop screenshots at 1280×820: Agents, Providers, Teams, Routing, Team
  popover, Board, Status card. Compare against PandaCode's `settings.webp`,
  `agents-flyout.webp`, `board.webp`.
- Keep `npm test` green; no new runtime dependencies.

## 9. Boundaries

状态（见 §0）：这一节是**边界**，不是待办。DSH 自己的外壳（侧边栏、Changes
inspector、GitHub、终端）仍不由本插件复现；需要它们时用 DSH 原生。

- The whole PandaCode app (sidebar, Changes inspector, GitHub, terminal) is not
  reproduced; this plugin only owns the agent-hub surfaces. Do not fake them.
- The DSH settings modal width is host-controlled. The four panels must look
  right at the host's content width; the board and team popover use their own
  full-screen/floating surfaces so they are not constrained.
- No third-party plugin dependencies. Only official DSH slots.
