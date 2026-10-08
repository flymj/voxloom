---
status: design-accepted-for-implementation
date: 2026-10-08
code-baseline: d61a629
relates-to: 2026-10-08-a2a-collaboration-design.md, ../plans/2026-10-08-a2a-hardening-plan.md
---

# 协作团队：多 Agent 工作流的配置界面与按角色选技能

## 1. 需求与现状

需求：
1. 一个足够丰富的设置界面，让操作者为"一个协调 Agent + 若干角色 Agent"的工作流做配置，而不是靠手写指令。
2. 从文件夹导入 Skills，并给不同角色的 Agent 选不同的 Skills。

现状（代码事实）：
- Skills 的文件夹导入已存在：`SkillCatalogService` 按服务端固定的根目录（`agent-sources`、`projects`、`pool-*`、单进程模式下的 `home`）browse / scan，`apply` 把选中的 Skill 以摘要固定的快照装进**该 Agent 自己**的目录并写入 `AgentDefinition.skills`；Console 有 `createSkillPicker`，在 Agent 编辑页"知识与技能"和"扩展"页复用。缺的是：UI 不能新增根目录；一次只能给一个 Agent 选。
- 工作流不存在：没有团队/角色/模板对象。`agent_call` 的可调用集合 = 发起人可用的全部 Agent（自有 + 用户组授权），协调者不能被限定到特定成员；`agent_call.list` 给模型的只有 `serviceProfile` 摘要；限额是全局常量。

## 2. 设计

### 2.1 领域对象：团队（`agent_teams`）

团队属于一个帐号（存在其租户 registry，v60），字段：

| 字段 | 说明 |
|---|---|
| teamId、name、description、enabled、revision、createdAt、updatedAt | 基本信息 |
| coordinator: AgentGrantRef | 协调者，必须是本帐号的本地 Agent |
| members: Array<{ ref: AgentGrantRef; role: string; brief: string; whenToCall: string; expectedOutputs: string; suggestedWaitSeconds: number | null }> | 角色成员（≤ 12），可引用本帐号或他人授权来的 Agent，含 `kind:"a2a"` 的外部 Agent |
| policy: { restrictCalls: boolean; maxChildrenPerTask: number | null; maxDepth: number | null; allowMemberToMember: boolean } | `restrictCalls` 为真时协调者只能调成员；成员互调默认关闭；限额只能收紧，不能超过 `AGENT_CALL_LIMITS` |
| instructionsAddendum: string | 附加给协调者的工作流说明（可空） |

一个 Agent 可以在多个团队中担任协调者或成员；运行时按"本次任务的 Agent 是哪个团队的协调者"解析（同一 Agent 协调多个团队时取启用的第一个并在 Console 提示冲突）。

### 2.2 运行时接入（`agent_call`）

- 新增 `TeamResolver`（照 `PersonalAgentResolver` 的只读租户 registry 模式）：`teamOf(ownerAccountId, agentId)`、`list(ownerAccountId)`。
- `callableAgents(userId, parentAgent)`：若 parentAgent 是某启用团队的协调者且 `restrictCalls`，集合 = 团队成员 ∩ 发起人可用集合；每个目标的 `summary` 改为"角色：brief"，`agent_call.list` 额外返回 `role`、`when_to_call`、`expected_outputs`、`suggested_wait_seconds`（协议 `agentCallTargetViewSchema` 增加可选字段）。
- 成员互调：`allowMemberToMember` 为假时，成员任务里的 `callableAgents` 不含其他成员（只剩自有/授权集合里非本团队的 Agent），避免绕过协调者。
- 限额：团队 `maxChildrenPerTask` / `maxDepth` 覆盖全局默认但不得超过它。
- 指令注入（`agent-run.ts`）：协调者运行时追加一段自动生成的"团队工作流"说明：成员角色表、何时调用、期望产出、建议等待、`agent_artifacts` 交接惯例、限额；成员运行时追加"你在团队 X 中担任 Y，结果交回协调者"。注入在宿主侧，模型不能改。

### 2.3 Skills：可配置根目录与按角色选技能

- 平台设置 `skillRoots: Array<{ id; label; path }>`（`settings.ts`），Console 设置页可增删；校验：绝对路径、存在且为目录、不在 VoxLoom 私有数据根下、不含符号链接逃逸。`SkillCatalogAdmin.#roots()` 把它们并入根列表（`root-<id>`），browse / scan / apply 全部复用。
- 团队编辑页里，每个成员一行"技能"：显示该 Agent 当前已选 Skills，点开抽屉内嵌现有 `createSkillPicker`，`apply` 到该 Agent（协作存储不变）。再提供"从同一目录给多个成员选"：先 scan 一次根目录，勾选 Skills 后选择要分配到的成员，逐成员 `apply`（每个成员一次 `POST /agents/:id/skills/apply`，失败逐条显示）。
- 不新建中心化 Skill 库：按摘要固定的快照已经让同一 Skill 在不同 Agent 之间共享来源与版本；真正缺的是"一次分配到多个 Agent"的操作，不是新存储。

### 2.4 Console

新增一级入口"协作团队"：
- 列表：名称、协调者、成员数、启用、最近试运行结果。
- 编辑器分区：基本信息；协调者选择（本帐号本地 Agent，显示其 `maxTaskRuntimeSeconds`，低于成员上限之和时提示）；角色成员表（添加/排序/删除，每行：Agent 选择器含外部 A2A Agent、角色名、职责 brief、何时调用、期望产出、建议等待秒数、技能摘要与"选技能"按钮）；策略（限定调用、成员互调、每任务子调用数、深度）；附加说明；授权检查（协调者的使用者是否都能用到每个成员：按用户组授权交叉判断，列出缺口并给到用户组页的链接）；预览（宿主将注入给协调者的说明全文）。
- 试运行：选一个发起人（当前登录用户）和一句任务，用协调者创建个人任务，跳到任务详情的"协作"标签。
- Agent 编辑页"权限与限制"下方显示"所属团队"。

### 2.5 不做

不做可视化流程图编排、不做固定顺序/条件分支的工作流引擎（分工与顺序由协调者模型按说明决定，这是本项目一贯的边界）；不做中心化 Skill 库；不改 Room / Workbench / QCA。

## 3. 切片

| 片 | 内容 | 验收 |
|---|---|---|
| T1 服务端团队 | registry v60 两表、domain schema、AdminService CRUD、管理 API（`/api/admin/v1/teams`）、TeamResolver、`agent_call` 的限定/角色视图/限额/指令注入 | 协调者只能调成员；`agent_call.list` 带角色字段；成员互调被拒；超限收紧；注入文本含全部角色；非协调者行为不变 |
| T2 服务端技能根目录 | settings `skillRoots`、校验、并入目录根、管理 API 增删、Console 设置页 | 新根可 browse/scan/apply；非法路径被拒；私有目录被拒 |
| T3 Console 团队 | 团队列表与编辑器、成员技能抽屉与多成员分配、授权检查、注入预览、试运行、Agent 页所属团队 | 用 PM 四角色配出团队并试运行成功；为两个成员分别选不同 Skills |

## 已落地（T3）

- Console 新增 `#teams`（导航“协作团队”，位于 Agents 之后）：`features/teams/{model,view,index}.ts`，列表（含 localStorage 记录的上次试运行）、编辑器各分区、成员技能抽屉（复用 `createSkillPicker` 与 `/agents/:id/skills/apply`，同名覆盖需确认）、批量分配（以第一个本帐号成员浏览目录，逐成员追加到其现有技能，失败逐条显示）、注入预览、试运行（`POST /api/auth/v1/personal-tasks` 后跳转 `#tasks/<id>`）。Agent 编辑页“权限与限制”增加只读“所属团队”。
- 与设计的偏差：团队只在参与者帐号的 worker 内可用（操作者会话不请求）；外部成员候选取自 `/api/auth/v1/agents` 中非本帐号的授权 Agent（`/agent-catalog`、`/groups` 对帐号会话返回 `operator_required`）；“授权检查”依赖 `/groups`，非操作者会话只显示无权读取的说明，不改服务端。
- 未新增服务端接口；测试见 `tests/console-client/teams.test.ts`。

## 已落地（授权检查端点）

- 新增参与者可读的 `GET /api/auth/v1/agent-grants?agents=<owner>/<agent>,...`（≤32 项，格式错误 400）：返回调用者所在用户组 `groups` 与每个 Agent 的 `visible / ownedByCaller / groupIds`；自己名下的 Agent 给出全部授权组，其他 Agent 只给与调用者所在组的交集，不泄露调用者不在的组。实现于 `PersonalAgentResolver.grantsFor` 与 `PersonalHttp` 的 `agentGrantsQuery`。
- Console“授权检查”改用该端点（不再依赖操作者的 `/groups`），缺口按调用者所在、可用协调者的组计算，并标注“你当前不能使用该 Agent”的成员；外部成员候选仍取自 `/api/auth/v1/agents`。取代上文“非操作者只显示无权读取说明”的偏差。
