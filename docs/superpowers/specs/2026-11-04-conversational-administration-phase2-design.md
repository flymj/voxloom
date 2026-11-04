# 对话式管理 · 第二阶段（A5–A11）设计

日期：2026-11-04 · 状态：已实现（C0–C6，2026-11-04，本地提交 baa9b73d…50a092eb；box 复验见 `docs/verification/2026-11-04-conversational-admin-box.md`） · 前序：`2026-11-04-conversational-administration-design.md`（控制面、`voxloom_admin`/`voxloom_knowledge`、§8 后续）· 基线：本地 `d6961579`（Origin `92b7ca78` + 记忆 P0 六个提交）

## 0. 一句话

把"对话里能做的事"从 Agent / 知识库 / 记忆扩到**会话绑定、账号连接、发布与共享的确认、operator 平台管理、附件建库、CLI**，仍然只有一份工具目录：钉钉、Workbench、`voxloom my` / Aerie 经 MCP 调用的是同样的工具、同样的参数与结果；渠道只决定 principal 是谁、确认在哪里出现。

## 1. 先解一个硬约束：Runtime 的两个上限

| 事实 | 位置 |
|---|---|
| 每个 host capability provider ≤ 16 个操作，每个 binding ≤ 8 个 grant | agent-core `src/in-process/host-capabilities.ts:28-29` |
| 今天 `voxloom_admin` 15/16、`voxloom_knowledge` 15/16；一次个人运行 7/8 grant（machines、self、admin、knowledge、agent_call、artifacts、loop） | `src/control/catalog.ts:274-314`、`tests/personal-admin-runtime-registration.test.ts` |
| A5–A9 需要约 25 个新工具（会话 4、账号连接 1、附件建库 1、operator 16+） | 本文 §3–§6 |

**决定（C0）**：在 flyclaw-runtime 把 `MAX_HOST_CAPABILITY_OPERATIONS` 提到 32、`MAX_HOST_CAPABILITY_GRANTS` 提到 12，同步其 schema/测试；VoxLoom 的目录守卫与注册级测试改为断言新值（测试直接 import Runtime 常量，所以两边不一致会立刻失败）。理由：上限是我们自己 Runtime 里的安全常量，不是外部协议；为了绕过它而把工具塞成泛化的 `call({tool,args})` 会毁掉模型侧的 schema 质量，拆成更多命名空间又撞 grant 上限。本机 `node_modules/@aerie/agent-core` 是 `file:` 拷贝：Runtime 提交后用 `bun install --frozen-lockfile` 刷新；网络不通时把 agent-core 的 `src/` 同步进拷贝（只动 node_modules），并在汇报里写明。

## 2. C1 · 渠道内确认的泛化（A6）

现状：只有 `update_agent` 的扩能变更能变成审批（`SelfApprovals`，kind `agent_config`/`agent_skills`），批准时固定调 `updateAgent`；`publish_agent` 扩大受众与 `add_mcp_server` 的写/内网只会返回 `confirmation_required` 让人去 CLI/Console。

设计：

- 控制面约定一个**结构化的确认请求**：工具返回 `confirmation_required` 时 `details.proposal = { tool, args, summary, items: [{ key, label, before, after }] }`（宿主生成的展示文本，不含模型文本）。
- `ControlContext.ownerConfirmed?: true` 是宿主专用标志（参数里不存在，MCP 请求无法注入）：带它时，`publish_agent` 跳过"扩大受众/匿名执行"拒绝，`add_mcp_server` 接受 `readOnly:false` / `allowPrivate:true`（等价于 CLI 的 `--ack write/private`；bearer 等密钥**不**走聊天，仍只在 CLI/Console）。
- `SelfApprovals` 新 kind `control_tool`：记录冻结的 `{ tool, args, agentId? }`；批准时 `#decideSelfApproval` 走新分支：以同一 principal 重新执行该工具并带 `ownerConfirmed: true`（租户工具经 tenant-client，其余经 `executeControlTool`），结果 applied / stale（`revision_conflict`）/ failed。钉钉「确认 码」、Workbench 卡片、Console 任务页三处与今天一致（`approvalKind` 增加 `control_tool`，`summary` 来自 proposal.summary）。
- 聊天端口：`confirmation_required` 且带 `details.proposal` → 建审批并返回 `{ status: "awaiting_user_approval", needsApproval: [...labels] }`；没有 proposal 的 `confirmation_required` 保持原样（指向 CLI/Console）。
- `update_agent` 现有路径不动（后续可迁到同一机制）。
- MCP 外部调用：行为不变（仍返回 `confirmation_required`），因为那里没有"渠道内审批"——除非调用方是 Console/CLI 的交互式确认。

## 3. C2 · 会话（A5）与账号连接（A9）

### 3.1 会话绑定的边界（代码事实）

- 账号租户 registry 里只有 **Workbench** 安装（每个 Agent 一个线程 `agent:<agentId>`）与 chat 连接；**钉钉的私聊与群安装都在平台 registry**（`hostAccountId = PLATFORM_OWNER`），绑定的是平台 Agent（`app.ts:1173,1197`、`channel-ledger.ts:32`）。
- 所以"让我新建的 Agent 回答当前钉钉私聊"今天在架构上是**平台操作**（§4 operator 范围）；个人账号能做的是：列出/管理自己租户里的会话，和在 Workbench 打开该 Agent 的线程。

### 3.2 工具（`voxloom_admin`，租户执行）

| 工具 | 参数 | 行为 |
|---|---|---|
| `list_conversations` | 无 | 本人租户的安装：Workbench 线程（agentId、state、taskMode、revision）与其它非 chat 安装 |
| `open_conversation` | `agentId` | Workbench：`openAgentThread(agentId)`（不存在则创建、不活跃则重绑），返回 `{ conversationId: "agent:<id>", url }`；聊天里"让 X 在这里回答"对 Workbench 来源就是这个工具 |
| `set_conversation_state` | `conversationId`/`installationId`、`expectedRevision`、`action: pause\|resume\|unbind` | 租户安装 |
| `set_conversation_mode` | `installationId`、`expectedRevision`、`taskMode?`、`replyMode?` | 租户安装 |

执行位置：租户 worker（与 Agent 写同路径）：`TENANT_AGENT_TOOLS` 泛化为 `TENANT_TOOLS`，`agent-writes.ts` 旁新增 `installation-writes.ts`，worker 的 `McpInboundHttp.execute` 与单进程 `direct()` 同时接上。聊天端口在 `request.source.installation.hostAccountId === principal` 时把当前安装作为默认 `installationId`。

### 3.3 账号连接

`connect_account { provider: "dws"|"a1"|"github", action: "begin"|"check"|"revoke" }`（`voxloom_admin`）：`begin` 返回 `PersonalAuthSessionView`（验证地址 / 设备码 / 过期时间，不含令牌）；`check` 返回状态；`revoke` 撤销。聊天里模型把地址和码**原样**转给用户，让用户完成后再说"好了"，再 `check`。`dingtalk_login_required` 的建库失败就此闭环。

## 4. C3 · operator 范围（A7）

### 4.1 身份

平台 settings 新增 `operatorAccounts: string[]`（账号 id），只能用控制台 token 改（`PATCH /settings`，worker 拒绝）。满足以下任一者是 operator principal：持控制台 token（Console/CLI）；或 principal 是 `operatorAccounts` 中的账号（聊天：钉钉已绑定账号、Workbench；MCP：该账号的 management 令牌）。聊天里的资格叠加现有规则（交互式本人运行）。`describe` 与「关于你自己」增加一行"平台管理（voxloom_operator）：可用 / 不可用（原因）"。

### 4.2 工具（新命名空间 `voxloom_operator`，根进程执行，`scope: "operator"`）

| 域 | 工具 |
|---|---|
| 用户 | `list_users`、`set_user_enabled`（禁用 → 确认）、`set_channel_task_permission` |
| 账号组 | `list_groups`、`create_group`、`update_group`（名称/描述/成员/Agent 授权，Agent 授权需经 catalog 校验）、`delete_group`（确认） |
| 渠道 | `list_channels`、`set_channel_enabled`、`set_channel_default_agent` |
| 平台会话 | `list_installations`（含 discovered）、`bind_installation`（bind/rebind，确认）、`set_installation_state`（unbind 确认）、`set_installation_mode`（taskMode/replyMode） |
| 平台 | `get_platform_settings`（默认模型、features、web access、operatorAccounts）、`set_default_model`（确认）、`set_operator_accounts`（确认，且不能移除自己） |

共 16。所有"确认"项走 §2 的 proposal 机制。根 `ControlContext` 对 operator principal 附带 `platform` 端口（root `AdminService`、`registry.accounts()`、provisions root、settings），并复现 `admin-api.ts` 的副作用（禁用账号撤 LLM 代理令牌与知识 reconcile、组成员变更 reconcile）。

## 5. C4 · 附件建库（A8）

事实：dispatcher 运行（钉钉群/私聊）把入站文件存到安装工作区 `.inbound-files/`（≤8 个、20 MiB/个、60 MiB），运行输入里有 `files[]`；个人任务（Workbench）只带图片，没有文件上传路由。

设计：`create_knowledge_base` 的 `source` 增加 `{ kind: "attachments" }`，只在聊天可用：聊天端口把本次运行的 `files`（宿主可信：path、filename、size、sha256）交给控制面；执行侧创建 upload 任务、从保存路径按 1 MiB 分块写入 spool（校验 sha256）、`startJob`。不支持的扩展名按现有 `classifyFile` 报 `unsupported_type`。Workbench 暂不可用（无上传），工具描述写明。

## 6. C5 · CLI（A10）

`voxloom my memory list|get|remember|recall|retire|restore|forget`、`voxloom my conversation list|open|state|mode`、`voxloom my account connect|check|revoke`、`voxloom operator ...`（users/groups/channels/installations/default-model）——全部经 `openPersonalMcp` 调控制面工具（与 `my knowledge list` 同模式），不再另写 HTTP 客户端代码；operator 命令用 operator 账号的 management 令牌或控制台 token。

## 7. A11 · 真实验证

box（`/workspace/voxloom-box`）：重建二进制 → 重启 serve/console → 以 flymj 会话在 Workbench 发"帮我新建一个叫 X 的 Agent，然后在这里打开它的会话""把 Y 发布给组内""记住我们用 pnpm""忘掉这条"，核对审批卡片与回执；并用 `voxloom my` 走同一组工具。记录到 `docs/verification/2026-11-04-conversational-admin-box.md`。

## 8. 切片与顺序

C0（Runtime 上限）‖ C1（确认泛化）→ C2（会话 + 连接）→ C3（operator）→ C4（附件建库）→ C5（CLI + 文档）→ A11。每片一个提交，本地 `main`，不推送。

## 9. 验收

- C0：Runtime 测试 + VoxLoom 注册级测试（真实 provider 注册不抛；常量相等）；seeded 真实执行器 e2e 15/15。
- C1：`publish_agent` 扩大受众在聊天里 → 审批 → 批准后入口生效；`add_mcp_server` 写权限同；拒绝/过期不写；MCP 外部调用行为不变。
- C2：Workbench 线程打开/重绑/暂停经聊天与 MCP 一致；`connect_account` begin/check 往返（假 lifecycle）。
- C3：非 operator 账号看不到 `voxloom_operator`；operator 账号在聊天里禁用用户、改默认模型需确认；副作用（令牌撤销、reconcile）有测试。
- C4：群消息带 PDF → `create_knowledge_base attachments` → 任务进入 queued（假 KnowLoom）。
- C5：命令 → MCP 工具 → 输出 JSON。
