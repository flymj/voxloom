# 控制面统一 · 实现计划（文件级）

依据：`docs/superpowers/specs/2026-11-04-conversational-administration-design.md`。每个切片一个提交；实现者不提交、不推送（由审查者完成）。
通用规则：不改动三个历史脏文档（`docs/superpowers/specs/2026-10-18-dingtalk-file-io-design.md`、`2026-10-18-openclaw-hermes-voxloom-memory-deep-dive.md` 及其它未跟踪文件）；只 stage 本切片的文件；不改 `src/admin/console/generated.ts` 等生成物；不降低任何现有安全检查。

## S1 控制面骨架（行为不变）

新建 `src/control/`：

- `principal.ts`：`McpPrincipal` 从 `mcp/inbound/tools.ts` 移来，改名 `ControlPrincipal`，增加可选 `channel?: "mcp" | "chat"`；`export type McpPrincipal = ControlPrincipal`。
- `catalog.ts`：`ControlToolSpec extends McpToolSpec { scope: "account" | "operator"; effect: "read" | "write" | "widening"; surfaces: ReadonlySet<"mcp" | "chat"> }`；`CONTROL_TOOLS: ControlToolSpec[]`（原 `MCP_TOOLS` 全部条目 + 标注，见下表）；`MCP_TOOLS = CONTROL_TOOLS.filter(mcp)`（去掉标注后与今天完全一致）；`chatControlTools()`；`TENANT_AGENT_TOOLS`、`MANAGEMENT_MCP_TOOLS`、`parseAgentRef`、`agentRef`、payload / require* 辅助函数、`ToolOutcome`、`ok`、`toolError`、`McpToolError` 全部移到这里（或拆到 `payloads.ts` / `args.ts`，保持导出名）。
- `execute.ts`：原 `mcp/inbound/execute.ts`，`InboundToolContext` → `ControlContext`（保留别名导出），`executeInboundTool` → `executeControlTool`（保留别名导出）。
- `agent-writes.ts`：原文件移入，`TenantAgentWriteDeps` 不变。
- `tenant-client.ts`：`createTenantToolClient(options)`，把 `console-server.ts` 里 `directTenantWrite`（单进程回退）和 `forwardTenantTool`（worker 转发，worker token + `x-voxloom-mcp-principal`，回环校验，1 MiB 响应上限，30 s 超时）抽出来。接口：
  ```ts
  interface TenantToolClient { invoke(principal: ControlPrincipal, name: TenantAgentTool, args: Record<string, unknown>): Promise<ToolOutcome> }
  createTenantToolClient({ workers: AccountWorkerPool | null, paths, runtimeConfig, platformRefusal?: (name, args, principal) => ToolOutcome | null })
  ```
  对外 MCP 的 `forwardTenantTool` 改为：先 recheck bearer（这段保留在 console-server，因为它需要原始 request），再 `client.invoke(...)` 并把 `ToolOutcome` 交还 `McpInboundHttp`（它已支持返回 ToolOutcome）。`platformRefusal` 就是现有 `platformDeleteRefusal`。
- `src/mcp/inbound/tools.ts`、`execute.ts`、`agent-writes.ts` 改为 re-export shim（`export * from "../../control/..."`），现有 import 路径和测试不变。

标注表（scope 全部 account；effect / surfaces）：

| 工具 | effect | surfaces |
|---|---|---|
| server_info | read | mcp |
| list_agents, get_agent, list_agent_entries, list_models, list_mcp_servers, test_mcp_server, list_knowledge_bases, query_knowledge, list_loops | read | mcp, chat |
| create_agent, delete_agent, unpublish_agent, add_mcp_server, remove_mcp_server, control_loop | write | mcp, chat |
| update_agent, publish_agent | widening | mcp, chat |
| submit_task, list_teams, get_task, list_tasks, task_events, list_task_artifacts, get_task_artifact, reply_task, cancel_task, approve_task, revoke_task_receipt | read/write 按语义 | mcp |

测试：`tests/control-catalog.test.ts`（每条有标注；`MCP_TOOLS` 去标注后深等于目录；chat 子集不含 mcp-only 工具、不含 approve_task / submit_task）；`tests/control-tenant-client.test.ts`（worker 模式：请求头、回环校验、非 JSON / 超限响应 → `account_service_unavailable`；单进程：真实租户 Registry 创建一个 Agent；`platformRefusal` 先于转发）。回归：`bun test tests/mcp-inbound.test.ts tests/mcp-agent-idempotency.test.ts tests/mcp-models.test.ts tests/mcp-inbound-artifacts.test.ts tests/mcp-approval-provenance.test.ts`。

## S2 建库工具

- `src/control/knowledge-jobs.ts`：`KnowledgeJobsPort`（`KbCreateService` 的子集：hasCollector、create、get、list、cancel、retry、preview）；`executeKnowledgeJobTool(name, args, principal, { port, idempotency })`；job 视图投影 `knowledgeJobPayload(view)`；`ApiError` → 稳定码映射（spec §3.2）。幂等：`create_knowledge_base` 用 `accounts.mcpIdempotencyRecord / claimMcpIdempotency / completeMcpIdempotency`（与 create_agent 同，键名 `create_knowledge_base`），request digest = name + source + agentIds。
- `catalog.ts`：6 个新工具（effect / surfaces 见 spec），JSON schema 严格（additionalProperties false）。
- `execute.ts`：`ControlContext.knowledgeJobs?`；匿名 / guest → `auth_required`；缺端口 → `unavailable`。
- `console-server.ts`：根进程 `ControlContext` 注入 `accountContext.kbCreate`（它在 personalService 之后创建，用 getter）。
- 测试：`tests/control-knowledge-jobs.test.ts`（假端口：参数、幂等重放 / 冲突、每个错误码、payload 不含 files / ctx）；`tests/mcp-inbound.test.ts` 增加 `tools/list` 含新工具、`create_knowledge_base` 走到假 `KbCreateService`（通过 `startAdminConsole` 的 `kbCreate` 选项注入 `client` / `collector`）。

## S3 对话内入口 `voxloom_admin`

- `src/executor/admin-capability.ts`：`ADMIN_PROVIDER_ID = "voxloom.admin"`，namespace `voxloom_admin`，`createAdminCapabilityProvider({ runForClientRequestId, invoke })`，operations 由 `chatControlTools()` 生成；结果 ≤ 64 KiB；错误 → `HostCapabilityError(code, message)`；`adminBindingForDispatch`；`ADMIN_INSTRUCTION`。
- `src/executor/link-server.ts`：`PARENT_METHODS.adminInvoke = "admin.invoke"`，params `{ runRef, name, args }`，result `{ ok: true, payload } | { ok: false, code, message, details? }`；`RunEntry.admin?: AdminExecutionPort`；dispatchRun 传 `admin: true`。`executor-main.ts`：`adminEnabled` / `adminBinding`，绑定合并，说明文本追加。
- `src/accounts/personal-tools/admin-protocol.ts`：`AdminExecutionPort`、`adminEligibility()`（spec §3.5，返回固定 reason）、结果 / 错误 zod schema。
- `src/accounts/personal-tools/admin-port.ts`：`createAdminPort(deps)`：资格 → 目录校验 → principal → 租户工具走 `TenantToolClient`，其余走 `executeControlTool`；`confirmation_required` + items → `confirm.propose("agent_config", frozen, agentId)`；`delete_agent` 当前 Agent → `agent_in_use`；回执回调。
- `service.ts`：选项 `admin?: { context: () => ControlContext | null; tenant: TenantToolClient | null }`；dispatchRun 增加 `admin` 端口；`#proposeSelfChange(tracked, request, operation, change, agentId = request.agent.agentId)`；`#implementedSelfOperations` 与 `built.self` 增加 admin 可用性；`self-context.ts`：`selfOperationStatuses({ admin })`、「关于你自己」账号管理行、`describe` 条目 `voxloom_admin.<name>`。
- `console-server.ts`：构造 `ControlContext` 工厂一次（MCP 与对话共用）；`PersonalToolsService` 注入。
- 测试：`tests/personal-admin-port.test.ts`、`tests/personal-admin-capability.test.ts`、`tests/personal-self-context.test.ts` 更新、`tests/personal-self-capability.test.ts` 不变。

## S4 文档

`skills/voxloom/references/remote.md`（建库工具、对话入口同名说明）、`skills/voxloom-self-management/SKILL.md`（「以本人账号管理 Agent 与知识库」一节 + 错误码表）、`README.md` 一段、`CHANGELOG.md`、spec 状态行。
