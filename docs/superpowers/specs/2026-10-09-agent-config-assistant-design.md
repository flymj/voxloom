---
status: implemented
date: 2026-10-09
scope: P0 + P1
implementation-status: implemented (5af490c, 8dd656b, eb2ca6f, a5ad6d7)
---

# Agent 配置助手：设计

目标：用户用一句话说清想让 Agent 怎么变，助手读出当前配置、给出可审阅的修改（diff），用户确认后生成新 revision，可随时回滚；扩大能力的修改必须由宿主渲染的确认步骤放行；改完可用同样的问题对比改前改后的回答。

本设计只做加法：现有 Agent 编辑器、接口和权限语义不变。

## 范围

| 做 | 不做（P2 以后或另立） |
|---|---|
| Agent 定义本身（`agents` 行）的字段 | 会话绑定、代码仓库绑定、机器人推送绑定、定时任务、协作团队（助手只解释并给出跳转链接） |
| revision 历史、回滚为新 revision | 改动 `agent_revisions` 旧行（被固定版本的会话依赖，保持不可变） |
| 改前/改后试运行对比（基于已保存的 revision） | 运行未保存的草稿配置（会触达宿主授权，风险大） |
| 请求/响应式对话 | 流式输出、从运行轨迹诊断（P2）、👎 反馈生成提议（P2） |

已知但不改的问题：Agent 自身工具 `agent_self.update_config` 可以直接改 `knowloomKbs`，没有确认步骤。本设计不改变它，单独记录待议。

## 授权模型

现状：能编辑 Agent 的就是账号所有者（根注册表为平台操作者），没有字段级角色。助手不引入新角色，**助手的权限永远等于发起对话的人**：

- 助手只**提议**，从不调用写接口；写入只由 Console 在用户点击后发出。
- 写入仍走 `Registry.updateAgent`（CAS `expectedRevision`），沿用现有的知识库来源、技能、qca 校验。
- 扩大能力的修改需要显式确认。服务端在写入时**重新分类**，不信任客户端或模型给出的分类。

## 修改分级（服务端纯函数 `classifyAgentChange(before, after)`）

| 级别 | 字段与条件 | 写入要求 |
|---|---|---|
| 直接 | `displayName`、`serviceProfile`、`instructions`、`dreamTime`；`thinkingEffort` 降低；`limits` 各项降低；`skills` 移除；`knowloomKbs` 移除；`capabilityPacks` 移除；`discloseKnowledgeSources`/`discloseCodePaths` 关闭；`pzoneAccess` 收窄 | 无需确认 |
| 需确认 | `knowloomKbs` 新增；`capabilityPacks` 新增；`codingExecutionMode` 变化；`skills` 新增；`pzoneAccess` 放宽（off→registered→public）；`a2aPublished` 置 true；`discloseKnowledgeSources`/`discloseCodePaths` 开启；`modelId`、`memoryModelId` 变化；`thinkingEffort` 升高；`limits` 任一项升高 | 写入请求必须携带 `acknowledged`，覆盖该次修改的全部需确认项 key；缺一项即 409 `confirmation_required`，返回服务端分类结果 |
| 禁止（助手不可提议，确认也不放行） | `kind`、`qcaAgentId`、`qcaEnvironmentId`、`a2aCardUrl`、`a2aAuth`、`a2aSkills`、`enabled`、A2A 令牌 | 助手接口拒收；用户仍可在现有编辑器里改 |

每个变更项的 key 形如 `knowloomKbs+:<ref>`、`capabilityPacks+:coding`、`modelId`、`limits.maxTaskRuntimeSeconds`，确认按 key 逐项进行。

## 服务端接口（新增）

所有路由在 `/api/admin/v1/agents/:id/` 下，与现有 Agent 路由同样经账号代理，权限与 `PATCH /agents/:id` 相同。

1. `GET revisions?limit=N`：revision 列表（新到旧），每项 `{revision, createdAt, changedKeys, source}`，`changedKeys` 由相邻 revision 比较得出，`source` 取自审计（`console` / `assistant` / `restore` / `self` / `unknown`）。
2. `GET revisions/:rev`：单个 revision 的完整定义（复用 `getAgentRevision`）。
3. `POST assistant/apply`：`{expectedRevision, patch, acknowledged: string[], source: "assistant" | "restore", restoredFrom?: number}`。服务端：校验 patch 只含允许字段 → 按当前定义计算分类 → 校验 `acknowledged` ⊇ 需确认项 → `updateAgent` → 写审计。返回新定义与分类。
4. `POST restore`：`{revision, expectedRevision, acknowledged}`。把旧 revision 中允许字段的值作为 patch，经第 3 条同一路径写入（回滚是一个新 revision，同样分级）。禁止字段不随回滚改变，并在返回中列出被跳过的项。
5. `POST assistant/message`：`{expectedRevision, messages: [{role, text}] (最近 12 条), message}` → `{reply, proposal?: {patch, rationale, classification, skipped}}`。只读，不写入。

审计：`Registry.audit` 的 detail 增加 `{actor, source, revision, changedKeys}`，动作 `agent.update`（经助手）、`agent.restore`。不改审计表结构。

## 助手调用

- 新 `AdminService` 端口 `agentAssistant?: AgentAssistantPort`，按 `announcementDraft` 的方式在 `console-server.ts` 经 `ensureRuntime()` 接线；账号 worker 各自有自己的端口实例。
- 实现用 `RuntimeHost.completePrompt`（无工具、无会话），`TelemetrySource` 新增 `agent_assistant`。
- 模型：用被编辑 Agent 的 `modelId`（凭据已就绪）；不可用时返回明确错误，不回退到其他模型。
- 输入：去除凭据后的当前定义、可选模型列表、可见知识库列表、已安装技能列表、分级规则摘要、最近对话。输出 JSON，zod 校验：`{reply: string, patch?: object, rationale?: string}`。解析失败 → 回复「没能生成有效修改，请换个说法」，不报 500。
- 服务端对 `patch` 再做一遍：剔除禁止字段（列入 `skipped`）、按 `agentPatchSchema` 校验、对当前定义计算分类；patch 与当前值相同的字段剔除。
- 单次调用受 Console 代理 60 秒超时约束：提示词与上下文控制在可在此时间内完成的规模。

## Console（新增页面，不改动现有编辑器）

Agent 工作区新增入口「配置助手」（路由 `#agents/<id>/assistant`），三块：

1. **对话**：消息列表与输入框；对话历史只在页面内存中，不持久化。
2. **修改提议卡片**：逐字段 diff（旧值 → 新值，长文本按行 diff），每项标注「直接生效」或「需要确认」；需确认项各带一个勾选框，文字由前端根据服务端分类渲染，不使用模型生成的文字。全部勾选后「应用修改」才可点；冲突（409 revision）时提示重新读取并保留提议。
3. **版本记录**：revision 列表（时间、来源、改动字段），可查看任一版本，「恢复到此版本」走 `restore`，需确认项同样逐项勾选。

**试运行对比（P1）**：卡片中可填 1–3 条示例问题。「记录改前回答」用当前 revision 发起个人任务（复用 `POST /api/auth/v1/personal-tasks`），应用修改后「运行改后回答」用新 revision 发起同样问题；两栏对比展示最终回答与状态。仅对本地、已启用、含 `assistant` 能力包的 Agent 提供；否则显示原因。任务照常出现在「我的任务」。

## 切片

| 切片 | 内容 | 验收 |
|---|---|---|
| S1 | `classifyAgentChange` 纯函数；revision 列表/详情；`assistant/apply`；`restore`；审计 detail | 单元测试覆盖分级表每一行（含禁止字段与回滚跳过）、确认缺项 409、CAS 冲突 409、审计写入 |
| S2 | `AgentAssistantPort` + `assistant/message`；提示词；zod 解析；telemetry | 假端口测试：正常提议、禁止字段被剔除、无变化字段剔除、非法 JSON 降级、模型不可用 |
| S3 | Console「配置助手」页：对话、提议卡片、确认勾选、应用、版本记录与恢复；`console:build` | 前端测试：需确认项未勾选时不可应用；冲突处理；恢复流程；现有编辑器测试不受影响 |
| S4 | 试运行对比 | 前端测试：不可用原因、改前/改后各一次任务、对比展示 |
| S5 | `CHANGELOG.md` Unreleased、操作说明 | — |

每个切片：`bun test`（与 main 的失败集合比对，不新增失败）、`bun run typecheck`、客户端改动后 `bun run console:build` 与 `console:check`。

## 实现记录（2026-10-09）

| 切片 | 提交 |
|---|---|
| S1 分级、revision 历史、带确认的写入、回滚、审计 | `5af490c` |
| S2 助手对话接口（含 S1 部分 `limits` 补默认值的修复） | `8dd656b` |
| S3 Console「配置助手」页 | `eb2ca6f` |
| S4 试运行对比 | `a5ad6d7` |
| S5 说明与 CHANGELOG | 本提交 |

实现中确定的细节与已知限制：

- 审计中的 actor 是 AdminService 的所属账号（账号 worker 内为账号 ID，根 Console 为 `platform`），代理不转发具体登录用户。
- 只有助手写入和回滚会写审计；现有编辑器、启用/停用和 Agent 自身更新不写，版本记录里这些版本的来源显示「未知」。
- 同名技能 digest 变化记为需确认（`skills~:<name>`）；`thinkingEffort` 从未设置到任意值、或改为 `auto`，记为需确认；限额从数值改为不限记为放宽。
- 助手只能使用 Console 模型目录中的模型；账号私有路由的模型返回 `assistant_model_unavailable`。
- 指令超过 16k 字符时只把首尾发给模型，此时助手不会改写指令。
- 试运行失败时，现有任务详情接口只给状态不给原因，对比栏提示到任务详情查看；完成任务的回答文本若未保留在服务器内存中，同样提示打开任务。
- 待议：`agent_self.update_config` 仍可不经确认直接修改 `knowloomKbs`。
