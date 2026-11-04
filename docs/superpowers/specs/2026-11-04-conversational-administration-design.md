# 控制面统一：让 Agent 在对话里管理 VoxLoom

日期：2026-11-04 · 状态：S1–S4 已实现（2026-11-04） · 范围：VoxLoom 全部管理面（账号范围先行，operator 范围预留）

## 0. 一句话

用户不应该为了「建一个 Agent」「把这些钉钉文档做成知识库挂到某个 Agent 上」「停掉某个 Agent」而打开控制台。
长期目标是**任何**管理需求都能通过和 Agent 对话完成。为此把管理操作收敛成一个与传输无关的**控制面（Control Plane）**：同一份工具目录、同一套执行器、同一组稳定错误码、同一个确认模型，分别由对外 MCP、对话内宿主能力、CLI 和控制台消费。对话只是控制面的又一个入口，而不是一组单独为聊天写的操作。

## 1. 现状（代码事实）与问题

| 事实 | 位置 |
|---|---|
| 对外 MCP（Aerie / `voxloom my` 桥）已有一份以 principal 为中心、与传输无关的管理 API：工具目录 `MCP_TOOLS`（名称、描述、JSON schema）、执行器 `executeInboundTool`、租户内写操作 `executeTenantAgentTool`（create/update/delete Agent，幂等、修订号、分类与确认）、稳定错误码 | `src/mcp/inbound/tools.ts`、`execute.ts`、`agent-writes.ts` |
| 租户写操作在所有者 worker 内执行：父进程把 `/api/mcp/v1` 的 tools/call 转发给 worker（worker token + `x-voxloom-mcp-principal`），单进程时直接用租户 AdminService；两段逻辑都是 console-server 里的内联闭包 | `console-server.ts:1419-1453,1515-1545` |
| 对话内（钉钉已注册发送者、Workbench、Web 任务页）的个人运行有 `agent_self.*`：只改**自己**的 7 个字段、定时任务、MCP 只读、技能；扩大能力的修改走所有者批准（钉钉「确认 码」/ Workbench 卡片） | `src/executor/self-capability.ts`、`personal-tools/self-protocol.ts`、`service.ts:2964-3062,4053`、`self-approvals.ts` |
| 一键建库（钉钉文档链接 / 上传）只在根进程的 Console cookie 路由后面：`KbCreateService`（创建 → 后台七步 → `JobView`） | `src/knowledge/kb-create/service.ts`、`http.ts`、`console-server.ts:1330` |
| 可见知识库清单 `listVisibleKnowledge`（self / 分发 / 自加来源） | `knowledge-visible-api.ts:36` |
| 运行身份 `tracked.authority = { principal, requester }` | `src/accounts/run-authority.ts` |
| 控制台 ≈ 150 条 `/api/admin/v1/*` 路由，大多数既服务 operator（平台 registry）又服务账号（代理到自己的 worker）；operator 只是持有控制台 token | 调研见会话记录；`gateway.ts:106-203`、`console-server.ts:1875-1920` |

问题：

1. 对话内的 Agent **没有任何**账号级工具：建不了别的 Agent、建不了知识库、改不了会话绑定。对外 MCP 有一半，控制台有全部，三者各写一套。
2. 继续把操作堆进 `agent_self`（它的语义是「我自己」，错误码是闭合枚举，结果 schema 逐个手写）只能解决眼前两个需求，长期会形成第四套管理 API。
3. 「扩大能力需要本人确认」在三个入口的表达不一致：MCP 说「去控制台 / CLI 确认」，对话内有审批记录，控制台直接带 ack 键。

## 2. 目标与非目标

目标：

1. **一份工具目录**（名称、schema、描述、效果分级、作用域、入口）同时供对外 MCP 与对话内宿主能力使用；新增一个管理操作只写一次。
2. 对话内 Agent 以**发起人本人账号**执行账号范围的控制面工具：Agent 的列出 / 创建 / 修改 / 启停 / 删除 / 发布（granted 以内）、知识库的列出 / 查询 / **创建（钉钉文档链接）** / 进度、MCP 服务、持续任务、任务。
3. 扩大能力的变更在**发起人所在的渠道**确认（钉钉回复「确认 码」、Workbench 卡片、Console 任务页都可），而不是让用户去控制台。
4. 可用性、拒绝原因、回执都进入「关于你自己」与 `describe`，模型只按宿主事实行事。

非目标（本轮不做，架构上预留）：会话绑定与群共享、operator 范围（分发、渠道、账号组）、聊天附件上传建库、DWS 登录在对话内完成。见 §8。

## 3. 架构

```
                 ┌──────────────── 控制面 src/control ────────────────┐
                 │  catalog.ts     工具目录 ControlToolSpec[]           │
                 │  execute.ts     executeControlTool(name,args,ctx)   │
                 │  agent-writes   租户内 Agent 写（worker 内执行）     │
                 │  knowledge-jobs 建库任务工具（根进程执行）            │
                 │  tenant-client  父进程 → worker 转发 / 单进程回退    │
                 │  principal.ts   ControlPrincipal（account | operator）│
                 └───────▲───────────────▲────────────────▲───────────┘
                         │               │                │
      对外 MCP /api/mcp/v1      对话内 voxloom_admin.*      CLI / Console（后续）
      (src/mcp/inbound/http)    (executor provider + link    （现在仍走 HTTP 路由，
      principal: 个人 token      admin.invoke + 父进程端口）    逐步改为调用控制面）
                                principal: tracked run 的本人账号
                                确认：渠道内审批（SelfApprovals → ChangeProposal）
```

### 3.1 控制面（`src/control/`）

把 `src/mcp/inbound/{tools,execute,agent-writes}.ts` 迁移为控制面并泛化（移动与改名，行为不变）：

- `catalog.ts`：`ControlToolSpec = McpToolSpec & { scope: "account" | "operator"; effect: "read" | "write" | "widening"; surfaces: ReadonlySet<"mcp" | "chat"> }`。`CONTROL_TOOLS` 即原 `MCP_TOOLS` 加标注；`MCP_TOOLS`、`TENANT_AGENT_TOOLS`、`MANAGEMENT_MCP_TOOLS` 保留为派生导出，`src/mcp/inbound/tools.ts` 变成对 `src/control` 的 re-export，外部 import 路径不变。
- `principal.ts`：`ControlPrincipal` 现在就是 `McpPrincipal`（userId、displayName、preset、anonymous、guest），加一个可选 `channel: "mcp" | "chat"`，供执行器决定确认提示的措辞；operator principal 留作后续扩展点（`kind` 字段），不在本轮实现。
- `execute.ts`：`executeControlTool` = 原 `executeInboundTool`；`ControlContext` = 原 `InboundToolContext` 加 `knowledgeJobs?`（§3.2）。
- `tenant-client.ts`：把 console-server 里的两段闭包抽成 `createTenantToolClient({ workers | null, paths, runtimeConfig, registry, platformRefusal })`，返回 `invoke(principal, name, args): Promise<ToolOutcome>`；worker 模式走 `/api/mcp/v1`（worker token + 受信 principal 头），单进程走租户 AdminService。对外 MCP 的 `forwardTenantTool` 与对话内端口共用它。

效果分级在目录里是静态标注（给文档、给 `tools/list` 过滤、给对话内说明），**真正的确认判定仍在执行点**（AdminService 分类、publish 的 audience 比较），这一点不变。

### 3.2 建库任务进入目录（根进程执行）

新增 account 范围工具（MCP 与对话同时获得）：

| 工具 | 参数 | 结果 | 效果 |
|---|---|---|---|
| `preview_dingtalk_knowledge` | `links[]`（1–50 条 https） | 每条链接：ok、title、type、docs、skipped、error；totals | read |
| `create_knowledge_base` | `name`、`source: { kind: "dingtalk", links[], excludeNodeIds?[] }`、`agentIds?[]`、`idempotencyKey` | job 视图 | write |
| `get_knowledge_job` / `list_knowledge_jobs` / `cancel_knowledge_job` / `retry_knowledge_job` | `jobId` | job 视图 | read / write |

job 视图：`jobId、name、state、percent、phases[]{key,label,state,done,total,unit}、kbRef、error{code,phase}、report{included,omitted,skipped}（计数）、agentIds、createdAt、updatedAt`。`ControlContext.knowledgeJobs` 由根进程注入 `KbCreateService`；worker 与匿名 principal 不提供（`unavailable`）。错误码：`knowledge_job_active`、`dingtalk_login_required`、`dingtalk_unavailable`、`invalid_state`、`not_found`、`invalid_arguments`、`insufficient_disk`。`idempotencyKey` 复用 `mcpIdempotencyRecord`（账号 DB），与 `create_agent` 同一机制。

把新知识库挂到 Agent：`update_agent`（其它 Agent）或 `agent_self.update_config`（当前 Agent）的 `knowloomKbs`；新增知识库是 widening，在对话内走 §3.4 的确认。上传来源（`source.kind: "upload"`）留给附件 IO 设计。

### 3.3 对话内入口 `voxloom_admin.*`

- **执行器侧** `src/executor/admin-capability.ts`：每个对话命名空间一个 provider（`voxloom.admin` / `voxloom_admin` 与 `voxloom.knowledge` / `voxloom_knowledge`，由目录的 `CHAT_NAMESPACES` 与工具 `domain` 划分），operations **由目录生成**（`surfaces` 含 `chat` 且 `scope === "account"` 的工具：name → description + inputSchema 原样）。结果是任意 JSON（≤ 64 KiB）；错误用控制面的稳定 `code` 透传为 `HostCapabilityError(code, message)`。绑定：`adminBindingForDispatch`，与 self / machines 等合并进同一个 `hostCapabilityBinding`。对话面按目录定义的命名空间拆分，因为 Runtime 限制单个 provider 最多 16 个 operation、单个 binding 最多 8 个 grant；两者在目录加载时（超限即抛错）和 `tests/personal-admin-runtime-registration.test.ts` 中都被强制检查。说明文本 `ADMIN_INSTRUCTION`（中文一句话：这些工具以你的使用者本人账号执行，先读「关于你自己」）。
- **链路** `link-server.ts`：新方法 `admin.invoke`，params `{ runRef, name, args }`（args 为 JSON 对象，≤ 256 KiB），result `{ ok: true, payload } | { ok: false, code, message, details? }`，codes 固定为控制面错误码集合 + `admin_unavailable`、`admin_cancelled`、`admin_timed_out`。
- **父进程端口** `src/accounts/personal-tools/admin-port.ts`：`createAdminPort({ tracked, request, ports })` 返回 `AdminExecutionPort.invoke(name, args, ctx)`：
  1. 资格（§3.5）不满足 → `admin_unavailable`（带固定 reason）。
  2. `name` 必须在 chat 入口的目录子集里，args 用目录 schema 校验（`invalid_arguments`）。
  3. principal = `{ userId: principalAccountId(authority), displayName, preset: "management", channel: "chat" }`。
  4. 租户工具 → `tenantClient.invoke`；其余 → `executeControlTool`（context 与对外 MCP 完全相同，由 console-server 构造一次、复用）。
  5. `confirmation_required` 且 `details.items` 可分类（`update_agent`）→ §3.4 转成渠道内审批，返回 `{ status: "awaiting_user_approval", needsApproval, message }`（与 `agent_self.update_config` 同形）。
  6. 每次 write/widening 记一条 `task.self_management` 回执事件（tool、outcome、code、agentId / jobId，不记值）。
- **描述** `self-context.ts`：`selfOperationStatuses` 增加 `voxloom_admin` 一组（`admin: { available: boolean; code | null }`），「关于你自己」增加一行「账号管理（voxloom_admin）：可用 <工具名…> / 不可用（code：原因）」；`describe.available_operations` 同步（条目形如 `voxloom_admin.create_agent`）。

### 3.4 确认模型（渠道内）

控制面的约定：模型发起的 widening 变更**永远不会**在调用里被确认；执行点返回 `confirmation_required` + 冻结的变更描述。入口负责把它交给本人：

- 对外 MCP：如今返回提示去 CLI / Console（不变）。
- 对话内：`update_agent` 的 `details.items`（AgentChangeItem[]）→ `SelfApprovals.create({ ..., agentId: 目标 Agent })`（现有 `#proposeSelfChange` 增加 `agentId` 参数；`#decideSelfApproval` 已按记录里的 agentId 写入，批准走现有 `updateAgent` 端口 `/agents/:id/self-apply`）。钉钉发「确认 码」卡片、Workbench 发审批卡片、Console 任务页可见，三处任一决定。
- 泛化（后续）：`ChangeProposal { kind, frozen, items, apply }` 抽象，使 `publish_agent` 扩大受众、`add_mcp_server` 写权限等也能在渠道内确认；本轮只实现 `agent_config` 一种，但 `admin-port.ts` 的接口按 `ConfirmationBridge.propose(kind, frozen): AwaitingApproval` 来写。

### 3.5 对话内资格

| 条件 | 原因 |
|---|---|
| `source.provider ∈ {web, workbench, dingtalk}` | 定时、agent_call、A2A、数字分身、远程 MCP 发起的运行都不是「本人在对话」 |
| 无 delegation，`tracked.sharedPlugins === null` | Workbench 讨论群委托与群共享能力的成员运行不以本人账号为 principal |
| `principal.kind === "account"` 且 `requesterAccountId === principalAccountId` | 群共享身份下成员的运行 principal 是共享者，不得替共享者管理账号 |
| 非 rehearsal；父进程已接线 | 彩排不写；没有 worker 池或建库服务的部署报 `unavailable` |

**不要求** `owned`：新用户往往先通过别人共享给他的 Agent 开始对话，他要能给自己创建第一个 Agent；所有写入都落在 principal 自己的租户，别人的 Agent 不可见、不可改（控制面本身保证）。删除当前正在运行的 Agent 由端口拒绝（`agent_in_use`）。

### 3.6 安全不变量

- 身份只来自 tracked run；参数里没有账号、路径、凭据；principal 头只在父 → worker 的回环连接上出现。
- 对话内只暴露 `scope: account` 且标注 `chat` 的工具；operator 工具永不进入聊天（operator 身份如何在对话里确立是后续课题）。
- widening 变更不能被模型确认；对话内审批记录 10 分钟过期，批准后在 worker 内重新分类（现有行为）。
- 结果与错误经固定 schema 和大小上限；控制面 payload 不含 URL、token、路径。
- 建库只接受 https 链接；DWS 凭据不出宿主；预览 180 秒超时；同一账号同时一个任务。

## 4. 与现有部件的关系

| 部件 | 变化 |
|---|---|
| `src/mcp/inbound/tools.ts`、`execute.ts`、`agent-writes.ts` | 迁入 `src/control/`，原路径保留 re-export，测试不动 |
| `console-server.ts` | 两段租户转发闭包 → `createTenantToolClient`；构造一次 `ControlContext` 工厂，MCP 与对话端口共用；向 `PersonalToolsService` 注入 `admin` 端口 |
| `PersonalToolsService` | 新选项 `admin?: AdminPorts`；dispatchRun 传 `admin` 端口；`#proposeSelfChange(…, agentId)`；`#implementedSelfOperations` 增加 admin 可用性 |
| `agent_self` | 不变；长期看 `update_config` 可以变成 `voxloom_admin.update_agent` 的别名，本轮不动 |
| `skills/voxloom/references/remote.md` | 成为控制面工具的唯一参考，补建库工具；`skills/voxloom-self-management/SKILL.md` 新增「以本人账号管理」一节，指向同一份工具名 |

## 5. 测试

- `tests/control-catalog.test.ts`：目录完整性（每个工具有 scope / effect / surfaces；chat 子集不含 operator、不含匿名工具）；`MCP_TOOLS` 派生等价。
- `tests/control-tenant-client.test.ts`：worker 模式转发头、单进程回退、平台层删除拒绝。
- `tests/control-knowledge-jobs.test.ts`：建库工具的参数、幂等、错误码映射（注入假 `KbCreateService`）。
- `tests/mcp-inbound.test.ts`：现有端到端不变 + 新工具在 `tools/list` 出现。
- `tests/personal-admin-port.test.ts`：资格门禁顺序、principal 不来自参数、confirmation → 审批记录（agentId 为目标 Agent）、回执事件、`agent_in_use`。
- `tests/personal-admin-capability.test.ts`：provider 由目录生成、绑定校验、结果大小上限、错误码透传。
- `tests/personal-self-context.test.ts`：「关于你自己」账号管理行与 describe 条目。

## 6. 验证

`bun test <受影响文件>`、`bun run typecheck:server`（忽略两条已知 agent-core TS2307）、`bun run typecheck:console`；涉及二进制行为时 `bun run verify`。

## 7. 切片（每片一个提交，推 origin）

- **S1 控制面骨架**：`src/control/` 迁移 + 标注 + `tenant-client.ts`；console-server 改用；行为不变。
- **S2 建库工具**：目录 + 执行 + 根进程接线 + MCP 端到端。
- **S3 对话内入口**：执行器 provider + link + 父进程端口 + 审批泛化 + 描述 + console 接线。
- **S4 文档**：Skill、README、CHANGELOG、本文状态。

## 8. 后续（按同一架构追加）

1. 会话绑定：`list_conversations` / `bind_conversation(agentId)`——让本人新建的 Agent 直接回答当前钉钉私聊或 Workbench；群绑定属于 operator / 群主，另定授权。
2. 发布与共享：`publish_agent` 扩大受众在渠道内确认（ChangeProposal 泛化）；账号组授权。
3. operator 范围：`scope: operator` 工具（分发、渠道、账号组）+ 对话内 operator 身份的确立方式。
4. 附件建库：聊天附件 → `KbCreateService` upload 源。
5. DWS 登录引导：`dingtalk_login_required` 时在对话内走设备码。
6. CLI / Console 逐步改为调用控制面（`voxloom my` 先行）。
