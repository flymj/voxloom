---
status: implemented (S1–S5 landed 2026-10-10; S6 verification done)
date: 2026-10-10
design: ../specs/2026-10-10-team-console-cli-capability-design.md
code-baseline: f24ca09
---

# 团队 Console / CLI 实施计划（文件级）

Fable 负责切片定义、评审、测试与提交；Sonnet 5.5 子代理负责实现。每片一个提交，推送 `origin HEAD:main`。
本文记录与设计稿相比由代码事实带来的调整，以及每片的文件级任务。

## 0. 代码事实带来的调整

| 设计稿 | 代码事实 | 处理 |
|---|---|---|
| §5 新接口放在 root `/api/auth/v1/teams/:id/...` | 团队 CRUD 与 preview 在 admin 树 `/api/admin/v1/teams`，由 root 代理到账号 worker（`console-server.ts:1440–1457`、`admin-service.ts:505–530`） | CRUD、删除 CAS、dry-run、确认机制留在 worker 的 admin 路由；check / preview / limits / runs 新增在 root `/api/auth/v1`，因为它们要用 root 的 `TeamResolver`、`PersonalAgentResolver` 和授权事实 |
| §2 全局上限改为管理员设置 | `AGENT_CALL_LIMITS` 被 zod schema 在构建期绑定（`domain.ts:637`、`agent-call-protocol.ts:109`） | schema 上限改为硬天花板（子调用 12、深度 4）；`settings.json` 新增 `agentCallLimits`（默认 6 / 2）；root 在 admission 与 agent_call 处按 `min(团队策略, 全局设置, 天花板)` 生效；check 对超过全局设置的团队策略给提醒 |
| §4.2 快照由 admission 生成 | 团队上下文现在在 `#start` 时按 Agent 查 `teamFor`（`service.ts:1066`），`limitsFor` 只按调用方 Agent 取（`agent-calls.ts:201`） | admission 时解析并写入 `team_context_json`；`#start`、`callableAgents`、`limitsFor` 全部改为读快照 |
| §5 子任务待处理项到达用户 | 子任务已经作为独立行出现在“我的任务”（`tasks()` 不过滤 provider=agent）；本地子任务 `waiting_for_account/approval` 只写 trace note（`service.ts:497–500`） | 根任务 `attention` 聚合后代；协作页签子任务行加操作；渠道协调器对后代待处理项发提示 |
| §7 `--member` 可重复 | `parseOptions` 拒绝重复选项（`cli-support.ts:38`） | 照 `extractAcks`（`agent-config-cli.ts:15`）先抽取 |
| §7 Origin | 个人写路由要求 Origin 与服务 canonical origin 严格相等（默认 `http://127.0.0.1:47821`，`localhost` 会被拒） | CLI 以 `--server` 原样作为 Origin；写入被拒时报错指明要用服务的 canonical origin |
| §7 `--password-stdin` | 仓库没有管道 stdin 读取 | 新增；TTY 用现有 `readMaskedSecret` |
| §6.3 任务页签深链接 | `#tasks/:id` 正则不接受子段（`routes.ts:178`） | 增加 `#tasks/:id/collab` |

## 1. 切片

### S1 能力摘要、继承、可配置上限、删除 CAS、dry-run、确认

后端，不碰 personal-tools 的任务流。

- `src/accounts/agent-capability.ts`（新）：`publicCapabilitySummary(profile)`（intro → tagline → specialty，trim，空则 `""`），`CAPABILITY_MISSING_TEXT = "尚未填写能力说明"`，`rosterSummary({capability, brief})` 生成“能力：…；本队职责：…”（各 ≤180 字符，按 code point 截断，总 ≤400，brief 为空只给能力），`autoRoleName(name, taken)`（≤60，冲突加短后缀）。
- 替换现有三处拼接：`console-server.ts:763`、`a2a-server.ts:460`、Console 端 `features/home/index.ts:75`、`features/agents/service-profile.ts:107`（Console 端改动放 S4，这里只做服务端两处）。
- `src/accounts/agent-teams.ts` `narrowCallables`：summary 改用 `rosterSummary`，所有团队成员行都带 role/whenToCall/…（无论是否限定）。S2 会再改成按快照工作，这里先改文本规则并保持签名。
- `src/config/settings.ts`：`agentCallLimits: { maxChildrenPerTask: int 1..12 default 6, maxDepth: int 1..4 default 2 }`，`writeSettings` 支持；`AdminService.updateSettings` 与 `settingsPatchSchema`、`configCommand` 增加 `--agent-call-max-children` / `--agent-call-max-depth`。
- `src/accounts/personal-tools/agent-call-limits.ts`：保留常量但语义改为硬天花板（`maxChildrenPerTask: 12, maxDepth: 4`）；新增 `effectiveCallLimits(settings, teamPolicy?)`。`domain.ts:637–638`、`agent-call-protocol.ts:109`、`collaboration-store.ts` 的 CHECK 按天花板；`agent-calls.ts:201–209`、`agent-run.ts:54–55`、`executor/agent-call-capability.ts:60` 改为读 `effectiveCallLimits`（通过 options 注入 `readSettings`）。
- `src/storage/registry.ts` `deleteTeam(teamId, expectedRevision)` 抛 `RevisionConflictError`；`admin-service.deleteTeam` 包 `revisionChecked`；`console-server` DELETE `/teams/:id` 需要 body `{expectedRevision}`（缺失 → 400 `invalid_request`，说明需要 revision）。
- dry-run：`POST /teams?dryRun=1` 与 `PATCH /teams/:id?dryRun=1` 走完整校验（schema + `#assertTeamRefs`）后返回 `{dryRun:true, before, after}` 不写入。
- 确认机制：`src/admin/team-change.ts`（新）`classifyTeamChange(before|null, after)` 产出 `AgentChangeItem[]`：`restrictCalls true→false`、`allowMemberToMember false→true` 为 confirm；其余 direct。`admin-service.createTeam/updateTeam` 接受 `acknowledged: string[]`，未确认的 confirm 项抛 `AdminConfirmationRequiredError`。HTTP body 加 `acknowledged?: string[]`。
- 测试：`tests/agent-capability.test.ts`（新）、`tests/agent-teams.test.ts`（summary 规则、删除 CAS）、`tests/admin-teams-api.test.ts`（DELETE 无 revision 400、dry-run、confirmation_required + acknowledged）、`tests/settings-*.test.ts` 加 agentCallLimits、`tests/agent-call-local.test.ts` 的限额用例改为设置值。

### S2 团队引用、快照、v17、admission、子任务继承、名单

- `src/accounts/personal-tools/team-snapshot.ts`（新）：`TeamSnapshot` 类型 `{schemaVersion:1, ownerAccountId, teamId, revision, name, policy, instructionsAddendum, coordinator:{ref, agentRevision, name, capability}, members:[{ref, agentRevision, name, role, brief, effectiveBrief, capability, whenToCall, expectedOutputs, suggestedWaitSeconds, facts?}]}`；`TeamContextEnvelope = {schemaVersion:1, team: TeamSnapshot|null}`；`roleOf(snapshot, agentRef): "coordinator"|"member"|"collaborator"`；zod 解析，格式错误抛 `UNAVAILABLE`。
- `http-contract.ts`：`PersonalTaskCreateInput.team?: {teamId, revision}`；`personalTaskCreateSchema` 加 `team` 可选 strict；`taskRequest` 加 `team?: {ownerAccountId, teamId, revision, name}`；`PersonalHttpService.tasks(userId, limit, filter, teamId?)`。
- `control-validation.ts`：允许字段加 `team`（进入 `admission_json`，保证幂等比较含显式/省略团队）。
- `control-store.ts`：`MIGRATE_V16_TO_V17 = ALTER TABLE personal_requests ADD COLUMN team_context_json TEXT` + `PRAGMA user_version = 17`；导出 `SCHEMA_V16`；fresh `SCHEMA` 升到 17；`open` 允许 16 并迁移，`openReadOnly` 要求 17；`admitRequest(..., {requestId?, teamContext?: string})` 写入；`RequestRow` 与 `authoritativeRequest` 带 `teamContext`；`listRequests(userId, limit, {teamId?})` 过滤 `json_extract(team_context_json,'$.team.teamId')` 且排除 `source.provider='agent'`。更新所有断言 `user_version 16` 的测试。
- `service.ts`：
  - 新 option `resolveTeam: (userId, agent, team: {teamId, revision} | undefined) => TeamSnapshot | null`，root 提供（见 console-server）。错误码：`team_selection_required`、`team_unavailable`（PersonalControlError 新 code，`http.ts` FAILURES 映射 409）。
  - `#admitAndStart`：先按幂等匹配已有行（`admitRequest` 已做），新请求才调 `resolveTeam`；显式 team 失败 → 拒绝；省略 team → 唯一启用团队自动解析 / 多个 → `team_selection_required` / 无 → `null`。写 envelope。`startChild` 传父的 snapshot（options.teamContext），不再调 resolveTeam。
  - `#start`：删除 `#teamFor` 调用；从 request.teamContext 得到 snapshot 与 `roleOf`，构造 `PersonalTeamContext`（含通讯录全部成员、自身角色、互调规则）。collaborator 角色：有团队上下文但无 agent_call。
  - `#agentCallPort`：parent 带 `team: snapshot|null, role`。
  - `#view`：request 带 `team` 摘要。
- `agent-calls.ts`：`callableAgents(userId, parent)` 的 `parent` 增加 `team` 与 `role`；`limitsFor` 改为 `(parent)` 用 `parent.team?.policy` 与设置；`#create` 深度/次数用 `effectiveCallLimits`；list/call 校验成员 `agentRevision` 与当前目录 revision 一致，否则 `agent_call_target_changed`。
- `agent-teams.ts`：`narrowCallables(available, parent: {ref, team, role})`：coordinator+restrict → 成员∩available；coordinator 不限定 → available，成员行带分工；member 互调关 → `[]`；member 互调开 → 其他成员∩available；collaborator → `[]`；无团队 → available。删除 `memberTeams` 分支（成员普通任务放宽）。`TeamResolver` 增加 `teamsOfFresh(owner)` 绕过缓存，`coordinatedEnabledTeams(owner, agentId)`。
- `agent-run.ts` `renderTeamInstruction(snapshot, role, selfRef, options:{deepLink?})`：成员分支渲染完整通讯录、自身角色、交回对象、互调规则；协调者分支用 `effectiveBrief` 与结构化事实；可选深链接行。
- `console-server.ts`：实现 `resolveTeam`（`teamResolver.teamsOfFresh` + `resolver.list(userId)` 校验成员可用 + `agentCatalog` 取能力 + 自有成员从 registry 取 facts）；`callableAgents` 改签名；删 `teamFor`/`limitsFor` 旧实现；深链接 `publicOrigin ? \`${publicOrigin}/#tasks/${id}/collab\` : null`。
- 测试：`tests/agent-call-local.test.ts` T 系列改为显式 team 运行；新增 `tests/team-snapshot.test.ts`（解析、roleOf）、`tests/personal-team-admission.test.ts`（显式/自动/多团队/停用/版本过期/幂等重放/子任务继承/成员普通任务放宽/`?teamId=` 列表）。

### S3 root 检查、预览、上限、runs、attention 聚合、渠道提示

- `personal-tools/http.ts` 新路由：`GET /api/auth/v1/teams/limits`、`GET /api/auth/v1/teams/:id/check`、`GET /api/auth/v1/teams/:id/preview?revision=N`，`GET /api/auth/v1/personal-tasks?teamId=`。
- `src/accounts/personal-tools/team-check.ts`（新）：`checkTeam(...)` 返回 `{revision, blocking:[{code, target:{kind:"team"|"member"|"field", ref?, field?}, message}], warnings:[...]}`；阻断：协调者无效、成员不可用、无成员、团队停用；提醒：能力说明缺失（每成员）、授权缺口（复用 `agentGrantsFor`）、策略超过全局设置、预算不足（协调者 maxTaskRuntimeSeconds 对比成员等待之和，指出最大项）、协调者多团队。
- preview：复用 S2 的快照构建与 `renderTeamInstruction`，返回 `{revision, coordinator:{ref, text}, members:[{ref, role, text}]}`。
- attention 聚合：`#view` 对根任务计算 `attention = own ?? firstDescendantAttention`，加 `attentionSource?: {taskId, agentName}`；`personalTaskSchema` refine 放宽；`taskSummary` 用聚合值；`channel-coordinator` 对后代待处理项发 `question/approval_needed/account_needed` 提示（文本注明来自成员子任务与子任务 ID）。本地子任务 `waiting_for_account/approval` 也让 agent_call 记录进入 `auth_required`（父模型可见）。
- 测试：`tests/personal-team-check.test.ts`（新）、`tests/personal-http.test.ts` 新路由、`tests/personal-service.test.ts` attention 聚合、`tests/channel-coordinator*.test.ts` 子任务提示。

### S4 Console

- `core/routes.ts`：`#teams/new`、`#teams/:id`、`#tasks/:id/collab`；`routeHash`；`app.ts renderFeature` 为 teams 传 id；更新 `fixtures/route-tables.snapshot.json`。
- `features/teams/`：重写为列表 + 单面团队页（§6）。model：`loadLimits`、`loadCheck`、`loadPreview(revision)`、`loadRuns(teamId)`、`runTeam(teamId, revision, input)`（POST personal-tasks 带 team）、`deleteTeam(id, revision)`、`saveTeam` 带 `acknowledged` 与 `confirmation_required` 处理；删除 localStorage trial 历史与技能抽屉；`teamLimits` 改为服务端值。view：列表行（名称、摘要、协调者、成员数、就绪状态、运行/打开）、组成区（协调者 select、成员名单、选中成员详情、协作流程框）、高级 `<details>`、运行块、最近运行、检查标记。
- `features/agents/view.ts:469` 团队链接指向 `#teams/:id`；`service-profile.ts` 与 `home/index.ts` 摘要改用与服务端相同规则（intro → tagline → specialty）；agent 编辑器 profile 区 `intro` 标签改“能力说明”，并放入常用区（compact 模式）。
- `features/personal-tasks/collaboration.ts`：子任务行显示待处理项并提供 回答 / 批准 / 拒绝 / 取消 操作（调用 `base/<child>/reply|approvals|cancel`）；`detail.ts` 支持从路由选中 collab 页签；`index.ts` `replaceSubviewHash` 接受 `/collab`。
- CSS：`layout.css` 增加团队页网格（名单 | 详情，窄屏上下）、`.team-check-mark`、复用 `.agent-config-folds` 折叠样式。
- 测试：重写 `tests/console-client/teams.test.ts`；`route-migration.test.ts` 快照；`personal-task-collaboration.test.ts` 子任务操作。`bun run console:build` 更新 `generated.ts`。

### S5 CLI `voxloom my`

- `src/cli/my/session.ts`（新）：`CredentialStore` 新 key 族 `cli-session:<sha256(origin)>`（`putCliSession/getCliSession/deleteCliSession/listCliSessions`），value JSON `{schemaVersion:1, origin, accountId, username, expiresAt, secret}`；`<root>/cli-session.json` 记录最近服务地址。
- `src/cli/my/client.ts`（新）：`MyClient` 发送 `cookie: voxloom_session=…`、`x-voxloom-account-id`、`origin`，`redirect:"error"`，非 loopback 只允许 https，统一错误 `{code,message}` → `MyError`。
- `src/cli/my/commands.ts`（新）：`login`（`--server --username [--password-stdin]`，TTY 用 `readMaskedSecret`，成功后 `GET /api/auth/v1/agents` 验证）、`status`、`logout`；`team list|show|add|export|apply|enable|disable|delete|check|preview|run|runs`；`agent list|show|update --ability|--profile-file`；`task show|collaboration|reply|approve|reject|cancel`。`--member` 用预抽取。CAS：未给 `--expected-revision` 先读一次。`confirmation_required` → 退出码 3，列出 `--ack KEY`。
- `src/cli.ts`：`my` 分支在 `personal` 之后、`mkdirSync` 之前（不要求本地数据目录存在，但凭据文件在 `paths.credentialsFile`，需要时创建目录）；HELP 增加 `my` 段；`collectCliSecrets` 加 `--password`（禁止）。
- 测试：`tests/cli-my.test.ts`（新）：用 `tests/account-console.test.ts` 的 `fixture()` 起真实服务，走 login → team add → export/apply → check → run → task show → logout；凭据文件 0600、输出无 cookie；无会话时报错。

### S6 文档、生成产物、验证

- `skills/voxloom/references/cli.md` 新 `## Signed-in personal commands (voxloom my)` 段；`CHANGELOG.md` 一条 Unreleased 条目（含 v17、settings 字段、DELETE 需 revision 的升级说明、成员普通任务放宽）；`docs/operators/console.md` 团队页说明。
- `bun run console:build`、`bun test`（受影响文件集 + 全量后台）、`bun run typecheck`、`bun run compile`。

## 2. 实现规则（给子代理）

- 不提交、不推送；只改本片列出的文件及其直接依赖；不动 `docs/superpowers/specs/*`。
- 保留现有测试风格（`bun:test`、临时目录、in-process 服务）。新行为必须有测试。
- 运行本片相关的测试文件与 `bun run typecheck`，在报告中给出命令与结果；不要声称未运行的测试通过。
- 中文面向用户文案，英文代码注释；不新增依赖。

## 3. 落地记录（2026-10-10）

| 片 | 提交 |
|---|---|
| S1 | `ddb8f1f` |
| S2 | `7a4beca` |
| S3 | `5f9e6ad` |
| S4 | `9206b58` |
| S5a / S5b | `0c6412e` / `48bae6b` |
| S6 验收测试 | `tests/team-issue-flow.test.ts`（§12 参考流程，桩问题单/仓库能力，4 次子调用，临时 git 仓库 2 次提交）与 `tests/cli-my.test.ts` CLI↔Console CAS 一致性 |

S6 验证：`bun run typecheck`、`bun run console:check`、`bun run compile` 通过；受影响测试文件 330 通过。已知环境失败不变（`personal-service.test.ts` "disabled caller…"、`account-console.test.ts` "provider form opened as Alice…"、`route-migration.test.ts` 8 个 navigation convergence、`app.test.ts`）。

留给后续的点：

- Workbench 对话里子任务审批只发文本提示，不发可交互卡片（决策路径校验请求属于根 intake；需要 ledger 改动）。批准/拒绝在 Console 或 `my task approve|reject --task <childId>`。
- 子任务的待处理项同时计入根任务（聚合）和子任务自己的行，“待我处理”计数会出现 2。
- Runtime 的 no-progress 守卫（`repeated_tool_observation_after_feedback`）会在同一目标返回四次同形结果时终止运行；真实返工结果不同不会触发，但脚本化测试要交替目标。
- `budget_tight` 提醒按成员默认运行上限求和，两名默认成员即触发；如嫌吵可改为只在显式等待时间之和超出时提醒。
- `checkTeam` 的 `grant_gap` 只看发起人自己的用户组。
