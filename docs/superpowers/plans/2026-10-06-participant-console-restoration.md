# 普通用户 Console 还原（09 participant 方向）— Implementation Plan

> **For agentic workers:** Sonnet 5.5 implements one task at a time; Opus 5.5 supervises, reviews each slice before commit, and runs a whole-plan review at the end. Steps use checkbox (`- [ ]`) syntax.

**Why:** 用户实际运行后确认：普通用户登录后落在 Agent 配置列表（`#agents`，只隐藏了平台管理入口），导航与管理员相同（Agents / 任务 / 资源 + 7 个任务子页 + 9 个资源子页），偏离已批准的 09 participant 方向。**当前普通用户页面不能算原设计验收通过。**

**Direction (user, 2026-10-06):** 普通用户进来先能做事，想定制助手的人再进入配置。

| 区域 | 内容 | 依据 |
|---|---|---|
| 首页（落地） | 选择一个助手、输入要做的事、查看最近任务 | 用户描述；形式对应 08 首页（选择 + composer + 最近任务），视觉按 09 |
| 我的任务 | 突出结果、待回复、待确认；技术记录收进详情 | 09 我的任务（筛选、主从布局、`.action-needed`、任务与结果 / 执行过程 tabs） |
| 我的账号 | 工作账号与个人授权，按需引导连接 | 09 我的账号 |
| 创建与配置 Agent | 次级入口；修订、模型、技能、资源配置放这里 | 现有 Agent 配置界面整体移到这里 |

视觉以 `docs/superpowers/prototypes/console-v2/09-participant.html` 为准：卡片、留白、层级、3px 面板圆角、`.badge.wait/.good`、amber `.action-needed`、`--amber-bg` / `--violet` 等 token。09 的「我的对话」（会话线程、偏好、个人 Skill）不在本计划内，记为后续项（对话目前只在 workbench 聊天里）。

## Global Constraints

- 只改变**非运维（`operator=false`）**账号的信息架构与落地页；运维/平台管理员的 Console 行为不变。
- 不新增视觉模式：从 09 原型搬运类名、结构和 token 到 `styles/`，与现有 `tokens.css` 映射（`--bg→--canvas` 等），补齐缺失 token；不引入新组件库。
- 任务的真实状态、确认、回复、取消全部沿用现有个人任务 API；前端从不推断成功。
- 技术事实（UUID、版本、generation、subject id、运行 id）只出现在任务详情的“执行过程 / 技术记录”区域。
- 新增的后端只读接口必须做调用者授权（只列该用户可用的 Agent），不暴露其他用户的私有信息。
- 每片都要更新受影响的 Console 测试（落地路由、导航断言等），并用 `bun run console:build` 重新生成 bundle；`typecheck:server`（2 个已知错误）与 `typecheck:console`（0）都要跑。
- 保留无关脏文件；提交由监督者评审后进行。

## Task U1: Backend support

- `GET /api/auth/v1/agents`：调用者可用的 Agent（复用 `TenantAgentDirectory.list(userId)`），返回 `{ownerAccountId, agentId, revision, name, serviceProfile(specialty, tagline, intro, example, portrait), access}`；严格 schema，无配置细节。
- 个人任务视图增加 `result: {text, completedAt} | null`（运行完成时的最终结果文本，经与 `question` 相同的安全处理），以及 `attention: "reply" | "confirm" | "account" | null` 与 `counts` 所需字段（或独立 `GET .../personal-tasks/summary` 返回各筛选计数）。列表上限保持，支持 `?filter=all|attention|running|done`。
- [x] 测试：授权（看不到他人私有 Agent）、字段不含配置/路径/引用、结果文本安全处理、计数正确。

## Task U2: Shell, navigation and routing for participants

- 非运维账号：侧栏三项 **首页 / 我的任务 / 我的账号**（我的任务带待处理计数）；次级入口 **创建与配置 Agent**（侧栏底部或账号菜单），进入后呈现现有 Agent 列表与工作区（含资源配置）。顶栏「个人工作空间 / {页面}」。
- 落地路由改为首页；旧 `#agents` 等深链继续可用（进入次级配置区）；任务子页（看板、诊断、广播等）对非运维隐藏。
- [x] 测试：改写 `app.test.ts`、`route-migration.test.ts` 中针对非运维的落地与导航断言；运维断言不变。

## Task U3: Home

- 助手选择：09 `.pick-service` 风格卡片（头像、专长、简介、示例「你可以问：…」）；无可用助手时 `.first-use` 空状态。
- Composer：placeholder「告诉它要做什么，或者补充这次工作的背景…」，提示「进度和结果会保存在「我的任务」」；提交走 `POST /api/auth/v1/personal-tasks`（agent revision 来自 U1，幂等键前端生成），成功后跳转任务详情。
- 最近任务：最多 5 条 `.recent-row`，状态徽章与 09 一致，[查看全部]。
- [x] 测试：选择、提交、失败安全文案、空状态、最近任务渲染。

## Task U4: 我的任务

- 09 布局：`.notice`（N 件需要你处理 → 去处理）、筛选（全部 / 待我处理 / 进行中 / 已完成，带计数）、搜索、主从 `.task-workspace`。
- 详情「任务与结果」tab：状态卡（`.action-needed`：待回复显示问题 + 回复框；待确认显示操作预览 `dl.operation` + 批准/拒绝；待账号显示连接引导 + 恢复）、结果 `.result`、原始请求收在 `<details>`、`.scope-note`、取消。「执行过程」tab：工作账号固定信息、确认记录、ID/版本等技术记录。
- 状态映射到 09 五种徽章（待授权 / 待确认 / 进行中 / 已完成 / 已停止），待回复归入「待我处理」。
- [x] 测试：沿用并改写 `personal-tasks-actions.test.ts`、`personal-tools.test.ts` 中的动作测试（路由与 revision 不变），新增布局/筛选/徽章映射测试。

## Task U5: 我的账号

- 09 顺序：身份与用户组 → 个人访问 Key → 可选入口：钉钉身份 → 工作账号（「用到哪项，再连接哪项」，a1/Code 与 DWS 行，状态 + 连接/更新/断开；当前后端连接仍 UNAVAILABLE 时显示未开放并说明）→ 侧栏「三件事，各司其职」。
- 个人集成密钥（QCA / Exa / Brave）移到次级配置区或折叠的「高级」部分，不在首屏。
- [x] 测试：改写 `personal-account*.test.ts` 的结构断言，保留功能断言。

## Task U6: Visual fidelity pass

- 对照 09 原型逐屏核对间距、圆角、字号、颜色、空状态与移动端（窄屏）布局；补齐 token；截图式结构测试（关键类名与层级）。
- [x] 整体评审后提交。

## Not in this plan

09「我的对话」会话线程、个人偏好与个人 Skill；真实账号连接（依赖 auth/provider 项目）；运维界面改版。
