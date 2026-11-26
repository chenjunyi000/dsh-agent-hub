# P7 spec — searchable CLI/model picker + Chinese localization

User request: “随意选择 cli 这里没有做，而且给我中文化”. The screenshot is
PandaCode’s model picker: search across all models/harnesses, recent, teams,
harness list, model list, and reasoning effort.

## 1. Model picker (new `ModelPicker` in `client/client.js`)

Visual target (adapt to our tokens; Chinese labels):

```
┌──────────────────────────────────────────────────────────────┐
│ 🔍 搜索 124 个模型、8 个框架…                                  │
├────────────────┬─────────────────────────────────────────────┤
│ ↺ 最近使用      │  ✳ Claude Code                               │
│ ◉ Teams   2     │  ✓ 默认 · Claude Opus 5                      │
│ 智能体框架       │    Claude Opus 5                             │
│ ✳ Claude Code • │    Claude Fable 5.2                          │
│ ◎ Codex         │    Claude Sonnet 5                           │
│ ▢ OpenCode      │    Claude Haiku 5.5                          │
│ Z GLM Coding    │                                             │
│ …               │                                             │
├────────────────┴─────────────────────────────────────────────┤
│ 推理强度   默认   低   中   高   极高   最高                     │
└──────────────────────────────────────────────────────────────┘
```

- Floating modal over everything (z-index above board 1300 and team modal 1200),
  width `min(760px, 94vw)`, height `min(720px, 90vh)`, dark glass, hairline,
  two columns, search row on top, effort row at the bottom.
- Search filters harness names + model ids/names across all harnesses; while
  searching show matching models grouped by harness.
- Left: 最近使用, Teams (count), 智能体框架 heading, one row per harness with
  logo/letter, name, selected dot. Show installed/not-installed subtly
  (`已安装` / `未安装`) but do not block selection (“随意选择”).
- Right: selected harness header, a `默认 · <first model>` row (value `default`),
  then models. Check mark on the selected model. For Teams, list saved profiles
  (`name`, `lead · model`); selecting one sets lead agent/model/effort.
- Bottom 推理强度: `默认 / 低 / 中 / 高 / 极高 / 最高` → `null / low / medium /
  high / xhigh / max`. Disabled with a short hint when the selected adapter is
  neither Claude nor Codex (we only apply these flags where verified).
- Persist recent selections in `localStorage` (`ah:recent-models`, max 6).
- Escape / outside click closes; search autofocuses; selecting a model closes.

### Catalog

Build from `overview`:

- `overview.agents[]`: `id`, `name`, `color`, `letter`, `installed`, `team`,
  `aliasOf`, `models` (strings, may include `default`).
- `overview.models.agents[agentId].models[]` (discovered CLI models, `{id,name}`).
- `overview.models.providers[providerId].models[]`; attribute to the provider’s
  `agent` when it matches.
- `overview.profiles[]` for Teams.
- Deduplicate by model id per harness; count all models/harnesses for the search
  placeholder. Include GLM/MiMo aliases (they are real picker entries).

## 2. Effort plumbing (must be real)

Values: `low | medium | high | xhigh | max`; `null` = CLI default.

- `store.js`: `defaults.effort` normalized to one of the values or null. Worker
  records get optional `effort`. Profile `architect.effort` already exists.
- `adapters.js`:
  - Claude: append `--effort <value>` (verified `claude --help`: low, medium,
    high, xhigh, max).
  - Codex: append `-c model_reasoning_effort="<value>"` before the trailing `-`.
  - Other adapters ignore effort.
- `runner.run` forwards `effort`; `workers.start/followup` store/reuse it;
  `architect.start` accepts it; `tasks` store an optional `effort` and pass it
  on the first turn; `agent_hub_run` / `agent_hub_worker_start` /
  `agent_hub_tasks` expose it.
- Defaults fall back to `store.get().defaults.effort` when a tool omits it.
- Unsupported adapters: ignore the flag, but the picker disables the control and
  says why; never pretend it applied.

## 3. Integrations

1. **Agents → Default agent / Default model**: both rows open the same picker
   seeded with `defaults.agent/model/effort`; saving POSTs `/defaults`
   `{agent, model, effort}`. The row controls show the current agent and model.
2. **Architect & workers → Architect**: the model row opens the picker seeded
   with `architect.agent/model/effort`; selecting updates the draft, preserving
   `mode` (session/cli) and metadata.
3. **Architect & workers → Workers**: each worker’s model row opens the picker
   seeded with `worker.provider/model/effort`; selecting updates that worker.
4. **Project board → Add task**: agent/model row opens the picker (agent + model
   + effort); POST `/tasks` includes `model` and `effort`, plus `worktreeId`.
5. Keep the existing `<select>` fallbacks only where a picker is not mounted
   (older host); no new dependencies.

## 4. Chinese localization

All user-facing labels in the plugin become Chinese (model ids and harness
product names stay as-is). Keep the PandaCode layout/density.

| Surface | Chinese |
|---|---|
| settings tabs | 智能体框架 / 提供方 / 智能体团队 / 模型路由 |
| settings page title | 智能体 |
| Agents | 默认智能体 / 默认模型 / 智能体更新 / 每轮结束后检查项目 / 已安装智能体 / 高级 |
| Providers | 登录与密钥 / 已保存密钥 / 来自环境变量 / 未配置密钥 / 已安装 / 需配置 / 发现模型 / 账号 / 添加账号 / 导入当前账号 / 账号池 |
| Agent teams | 经典团队设置 / 智能体团队 / 主导指导 / 新建团队 / 团队名称 / 筛选模型 / 主控 / 保存团队 / 取消 / 使用中 |
| Routing | 模型路由 / 本地选择 Worker 模型 / 模式 / 最低成功率 / 本地启发式 / 试路由 / 路由 |
| Team popover | 架构师与工作智能体 / 团队配置 / 架构师 / 计划与审查 / 主导指导 / Workers / 同时运行 / 无限 / 共享 checkout / 使用单智能体 / 保存设置 |
| Status card | 待审查 / 团队工作中… / 团队 / N 个任务 / Worker / 团队消息 / 架构师与工作智能体 / 任务看板 / 刷新 |
| Board | 任务看板 / 全部项目 / 待处理 / 进行中 / 待审查 / 已结算 / 添加任务 / 任务详情 / 启动 / 重试 / 停止 / 结算 / 重新打开 / 删除 |
| Board drawers | 审批 / 工作树 / Worker / 消息 / 架构师 / 没有待处理审批 / 批准 / 拒绝 / 历史 / 创建工作树 / 刷新 / 移除 / 强制移除（需审批） |
| Approval modes | 标准 / 自动接受编辑 / 代理审批 / 计划模式 / 完全访问 |
| Effort | 默认 / 低 / 中 / 高 / 极高 / 最高 |

Do not translate tool names (`agent_hub_*`), model ids, CLI product names,
`shared checkout` can stay `共享 checkout`, and raw logs.

## 5. Tests / acceptance

- `test/client-load.test.mjs`: picker labels/classes, search placeholder,
  harness/model/team/recent/effort rendering, selection callback, Chinese tabs.
- Backend: store/adapters/runner/workers/tasks/tools/routes effort tests.
- `npm test` green; `npm run check`; desktop screenshots of the picker from
  Agents → Default model and Architect model, plus Chinese settings/board.
