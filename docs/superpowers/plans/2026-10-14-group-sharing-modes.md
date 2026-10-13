# 群共享模式实施计划（MCP 写工具 + 群管理员模式）

设计：`docs/superpowers/specs/2026-10-13-group-capability-delegation-design.md`（第二次修订）。基线：`8196ce5`。共五个切片，每个切片单独提交。执行顺序为 S5 → S6 → S7，之后 S8 与 S9 并行（两者文件不重叠）。

通用规则：

- 只改本节列出的文件，以及配套的测试和生成产物。
- 每个切片都要通过所列测试文件（每个文件单独起一个 bun 进程运行），并且 `bunx tsc --noEmit` 干净。
- 与基线相比不新增失败。已知的环境失败：`console-client/installations` 的 "binding editor uses the visible-KB picker…"、`console-client/access` 和 `console-client/agent-workspace` 各 1 条。

## S5 MCP 写工具：配置与代理

**文件**：

- `src/mcp/mount-server.ts`、`src/mcp/mount-host.ts`、`src/mcp/shared-mcp.ts`
- `src/admin/admin-service.ts`、`src/mcp/servers-http.ts`、`src/cli.ts`
- `src/domain.ts`、`src/storage/registry.ts`（只改 JSON 解析的兼容逻辑，不升 schema）
- `src/executor/mcp-mount.ts`、`src/dispatch/channel-intent.ts`、`src/dispatch/shared-mcp-run.ts`
- 测试：`tests/mcp-mount-server.test.ts`、`tests/mcp-mount-host-restrict.test.ts`、`tests/installation-shared-mcp.test.ts`、`tests/mcp-http.test.ts`、`tests/mcp-mount-instruction.test.ts`、`tests/channel-intent.test.ts`、`tests/dispatcher-shared-mcp.test.ts`

**改动**：

1. **领域类型与解析**
   - `InstallationSharedMcpServer.tools` 改为 `{ name: string; access: "read" | "write" }[]`。
   - registry 解析旧格式时，字符串视为 `{ name, access: "read" }`。
   - `normalizeSharedMcp` 接受两种输入：字符串表示读，对象 `{name, access}` 均可。结果按 name 去重并排序；同一个 name 同时出现读和写时报 `shared_mcp_invalid`。
2. **`McpGrantRestriction`**
   - 删除 `readOnly: true`。`tools` 改为 `ReadonlyMap<string, ReadonlyMap<string, "read" | "write">>`，新增 `maxWriteCalls?: number`。
   - 可见性规则：
     - 访问级别为 `read`：需要 `allowed && !confirm`；
     - 访问级别为 `write`：需要 `allowed && confirm && config.readOnly === false`。
     - 两者都要求工具在名单内。
     - 写工具的描述加上「（写操作，执行前需发起人在群里确认）」。
   - 调用流程：
     - 写工具先检查 `maxWriteCalls`（outcome 为 `budget_exceeded`），再走 `options.confirmation.request`，之后才计入总的 `maxCalls`。
     - 名单内标「读」但当前为写的工具：outcome `refused_read_only`，不可见。
   - 删除“受限 grant 永不确认”的断言，改为“只有名单中标写的工具会进入确认”。
3. **`mount-host.prepare`**
   - 把 restriction 透传给 grant。
   - 指令清单按访问级别列出名单内的工具：读要求 tier 为 `read`；写要求服务未设只读且 tier 为 `write`。`servers[].readOnly` 只在全部是读工具时为 true。
4. **`sharedMcpInstruction`**
   - 分「只读」和「写操作（需发起人在群里确认）」两组列出。
   - 说明：写调用会暂停，等待发起人回复「@机器人 确认 CODE」；拒绝或超时即失败；不得重试或绕过。
5. **`servers-http` 的工具列表**：每个工具增加 `share` 字段，值为 `mcpToolTier({...config, readOnly:false}, tool)`，即 `read`、`write` 或 `denied`。
6. **`admin-service.setInstallationSharedMcp`**
   - 写工具的校验条件：服务 `readOnly === false`，否则报 `shared_mcp_server_read_only`；并且 `share === "write"`，否则报 `shared_mcp_tool_not_write`。读工具仍要求 tier 为 `read`。
   - 扩展判定：新工具或从读改成写都算扩展。
   - 新增或升级了写工具时，`acknowledged` 必须包含 `group_share_write`，否则返回 409 `confirmation_required`，并附 `details.changes: ["group_share_write"]` 和包含写工具清单的预览。
   - 预览文本增加写工具段落，措辞见设计 3.3。
7. **CLI**：`installation shared-mcp` 新增 `--ack-write`，`--servers` 支持新格式，usage 同步更新。
8. **dispatcher 侧的接入**
   - `shared-mcp-run.ts` 按访问级别构造 `tools` Map，写入 `maxWriteCalls: 4`，guard 校验名单的访问级别。
   - 确认端口暂时保持 `rejected`（S6 才接入）。
   - `channel-intent` 的 `sharedTools` 带上 `access` 字段，规则改为“能用共享工具（读，或需确认的写）完成的请求属于 public_read”。

**测试与验收**：

- 名单内的写工具可见；它会调用确认端口，确认通过才到达上游，拒绝时上游 0 次。
- `maxWriteCalls` 生效。
- 只读服务上的写工具不可见。
- 标读的工具变成写后不可见、不可调用。
- 旧的字符串格式读作 `read`。
- 两级确认生效：只有读时只需 `group_share`，有写时缺 `group_share_write` 返回 409。
- `shared_mcp_server_read_only` 和 `shared_mcp_tool_not_write` 两个错误码。
- 工具列表的 `share` 字段。
- CLI `--ack-write`。
- 指令里有两组工具。
- 既有用例全部回归通过。

## S6 写确认流程、持久审计与额度

**文件**：

- 新文件 `src/dispatch/shared-mcp-confirm.ts`
- `src/dispatch/shared-mcp-run.ts`、`src/dispatch/dispatcher.ts`
- `src/accounts/personal-tools/mcp-approvals.ts`：TTL 可配置，默认值不变
- `src/storage/registry.ts`：schema 65 升到 66，新增审计索引和方法
- `src/app.ts`、`src/admin/admin-service.ts`、`src/admin/console-server.ts`、`src/cli.ts`
- 测试：`tests/dispatcher-shared-mcp.test.ts`、新文件 `tests/shared-mcp-confirm.test.ts`、`tests/installation-shared-mcp.test.ts`、`tests/personal-mcp-confirmation.test.ts`（回归）

**改动**：

1. **`createSharedMcpConfirmationRouter`**
   - 依赖：
     - `approvals`，一个新的 `McpApprovals` 实例，TTL 240_000；
     - `send(context, text)`；
     - `audit(installationId, detail)`；
     - `countApprovedSince(installationId, sinceMs)`；
     - `now`。
   - 接口：
     - `register(runRef, ctx)` 返回注销函数。`ctx` 为 `{ installationId, connectionId, conversationId, senderId, senderDisplayName, hostLabel }`。
     - `port: McpConfirmationPort`。
     - `decideReply({ connectionId, conversationId, senderId, text })`，返回 `"approved" | "rejected" | "unknown_code" | null`。`null` 表示不是确认回复，或该 sender 没有待确认记录。
   - `port.request` 的处理：
     - runRef 未登记：直接返回 `rejected`。
     - 1 小时内已获准次数 ≥ 20：审计 `hourly_limit`，返回 `rejected`。
     - 否则：创建记录，审计 `requested`，发出群提示（@发起人，含服务、工具、参数摘要、宿主、确认码、有效期），等待 `settled`，再审计 `approved`、`rejected` 或 `expired`。
   - `signal` 中止时，记录按 `expired` 结算。
2. **mount host 共用一个确认端口**：app.ts 创建 router，并把 `router.port` 作为 dispatcher 那台 mount host 唯一的确认端口；`prepareSharedMcpRun` 不再传每次运行自己的端口。`SharedMcpDependency` 增加 `confirmations` 字段。在 prepare 之前调用 `register(inboxId, …)`，在 lease 关闭时注销，同时调用 `approvals.expireTask(inboxId)`。
3. **上游结果的审计**：mount host 的 `audit` sink 接收 tier 为 write 的审计行，并按 runRef 关联到 installation，写入持久审计（`ok`、`upstream_error`、`budget_exceeded`）。读调用的审计行仍输出到 stdout。
4. **dispatcher 截获回复**：在 `#dispatchClaimedInbox` 中、`#enqueueForeground` 之前判断。条件为：
   - 可信入口；
   - `provider === "dingtalk"`、群消息、`mentioned`、人类触发；
   - `router.decideReply(...)` 返回非 null。

   命中后用合成 key 回复：`approved` 回“已确认，继续执行。”，`rejected` 回“已取消该写操作。”，`unknown_code` 回“确认码无效或已过期。”。合成 key 的写法参照 `memory-feedback.ts`：`inboxId: <key>`、`replyToInboxId: inbox.inboxId`。然后完成该 inbox，不占 lane 或槽位。

   为让 `unknown_code` 不误吞私人任务的确认码：只有当该 sender 在 router 中有待确认记录时，router 才会返回 `unknown_code`；没有待确认记录时返回 null，消息照常往下走。
5. **群提示的发送**：用合成 outbound（`inboxId: shared-mcp-confirm:<approvalId>`，`replyToInboxId: runRef`），经 `pathPolicy.sanitize`。
6. **registry**
   - schema 升到 66，新增索引 `audit(entity_type, entity_id, action, created_at)`。
   - 新增公开方法：
     - `recordSharedMcpWrite(installationId, detail)`：action 为 `installation.shared_mcp.write`；
     - `countSharedMcpWrites(installationId, { outcome: "approved", since })`；
     - `listSharedMcpWrites(installationId, limit)`。
7. **审计的查看入口**：`GET /api/admin/v1/installations/:id/shared-mcp/audit`，返回最近 20 条；CLI `installation shared-mcp-audit`。

**测试与验收**：

- router 单元测试：
  - 未登记的 runRef 被拒绝；
  - 只有同一 sender 的码有效；其他 sender 回复时返回 null；
  - 已有待确认记录时，错误的码返回 `unknown_code`；
  - 超时结算为 expired；
  - 1 小时额度生效，测试用注入的计数函数和 now；
  - 每个结果都写审计；
  - 群提示的文本包含参数摘要、码和发起人。
- dispatcher 测试（假 runtime 在 run 中调用 router 的端口模拟阻塞）：
  - 同一 sender 的「@机器人 确认 CODE」在第一个 inbox 仍在运行时就被处理（不被 lane 阻塞），运行随后完成；
  - 取消时工具失败；
  - 其他 sender 的回复走正常路径。
- registry 迁移 65→66，以及审计方法。
- audit API 和 CLI。
- `tests/personal-mcp-confirmation.test.ts` 和 `tests/personal-channel-coordinator.test.ts` 回归通过。

## S7 群共享模式与群管理员配置

**文件**：

- `src/domain.ts`
- `src/storage/registry.ts`：schema 66 升到 67，新增 `group_share_mode TEXT NOT NULL DEFAULT 'none'` 和 `group_admin_account_id TEXT`。迁移时 `shared_mcp_json != '[]'` 的行设为 `mcp`。rebind 和 unbind 清空 admin，mode 改为 `none`
- `src/admin/admin-service.ts`、`src/admin/console-server.ts`、`src/cli.ts`
- `src/dispatch/dispatcher.ts`：shared MCP 仅在 mode 为 `mcp` 时生效
- `src/accounts/personal-tools/control-store.ts`：新表 `group_admin_shares`，user_version +1
- 新文件 `src/accounts/personal-tools/group-admin-shares.ts`（store 与 service）
- `src/accounts/personal-tools/http.ts`：`/api/auth/v1/group-admin-shares`
- CLI `my group-admin`：`src/cli.ts`，以及 my 命令所在的文件
- 测试：新文件 `tests/group-sharing-config.test.ts`、新文件 `tests/group-admin-shares.test.ts`、`tests/installation-shared-mcp.test.ts`、`tests/dispatcher-shared-mcp.test.ts`、`tests/cli-my.test.ts`、registry 相关测试

**改动**：

1. **`ConversationInstallation` 新字段**：`groupShareMode: "none" | "mcp" | "admin"`、`groupAdminAccountId: string | null`；registry 新增 setter `setInstallationGroupSharing(id, { mode, adminAccountId }, expectedRevision)`。
2. **`admin-service.setInstallationGroupSharing`**
   - 只允许 DingTalk 群。
   - `mode === "admin"` 时必须提供 `adminAccountId`。
     - 平台宿主：账号必须已启用，并且在该 connection 的 clientId 上有钉钉绑定。可用账号存储和绑定存储的 port 注入，console 进程由 root 提供；worker 中这个 port 不存在。
     - 账号宿主：必须等于本 worker 的账号 id。
   - 错误码：`group_admin_account_invalid`、`group_admin_not_bound`、`group_admin_must_be_host`。
   - 新增 `GET /api/admin/v1/installations/:id/group-admin-candidates`，平台宿主返回 `[{accountId, displayName}]`。
3. **HTTP 与 CLI**：`PUT /api/admin/v1/installations/:id/group-sharing`；CLI `installation group-sharing`。
4. **控制库 `group_admin_shares`**：主键为 `(host_account_id, installation_id)`，字段 `binding_epoch`、`admin_user_id`、`plugin_ids_json`、`confirmed_at`、`revision`。
   - `GroupAdminShares.put(adminUserId, { hostAccountId, installationId, bindingEpoch, pluginIds, expectedRevision })`：校验 pluginIds 是管理员已安装的插件（`installations.listInstalled`）。
   - `get(hostAccountId, installationId)`、`revoke(adminUserId, …)`。
5. **`/api/auth/v1/group-admin-shares`**（root 进程，cookie 会话）
   - GET：汇总指定给本人的 installation，来源是平台 registry 中 `group_admin_account_id = me` 的行，以及本人 tenant registry 中 mode 为 admin、admin 为本人的行。每条返回 `{hostAccountId, installationId, conversation 显示名, agent, bindingEpoch, mode, sharedPluginIds, status, availablePlugins}`。
   - PUT 时重新核对：installation 当前确实指定本人、bindingEpoch 一致，并且 `acknowledged` 包含 `group_admin_share`（有新增插件时），否则返回 409 和预览。
   - DELETE 表示撤销。
6. **状态函数** `groupAdminShareStatus(installation, share, accountEnabled)`，返回值：
   - `active`；
   - `awaiting_admin`：尚无共享；
   - `stale_binding`：epoch 不一致；
   - `admin_disabled`；
   - `no_plugins`。

   宿主侧的 installation 列表附带该状态。宿主进程读不到控制库时为 `unknown`：账号 worker 无法读取 root 控制库，root 需在代理响应中补充；做不到时 worker 显示 `unknown`，并在文档中说明。
7. **CLI** `my group-admin list|share|revoke`，调用上述 auth API。

**测试与验收**：

- 迁移 66→67，已有 sharedMcp 的行设为 `mcp`。
- mode 和 admin 的 CAS；改绑时清空。
- 平台宿主只能指定已绑定且已启用的账号；账号宿主只能指定本人。
- 只有被指定的管理员本人能 PUT 共享；插件必须是本人已安装的。
- epoch 变化后状态为 stale；撤销生效。
- 模式为 admin 时，dispatcher 不挂载 sharedMcp。
- CLI `my group-admin` 和 `installation group-sharing`。

## S8 群管理员模式：运行

**文件**：

- `src/dispatch/private-task-intake.ts`：`SubmitIntakeInput.groupAdmin`
- `src/dispatch/dispatcher.ts`：mode 为 admin 时附带 groupAdmin，并传给 inspectSender
- `src/accounts/personal-tools/channel-ledger.ts`：intake 新列 `group_admin_json`，ledger schema +1
- `src/accounts/channel-sender-context.ts`：groupAdmin 生效时返回管理员共享插件的状态
- `src/accounts/personal-tools/channel-coordinator.ts`
- `src/accounts/personal-tools/service.ts`
- `src/accounts/personal-tools/control-store.ts`、`plugin-snapshots.ts`：`capture` 的 pluginIds 过滤
- `src/accounts/personal-tools/account-awareness.ts`（或该说明文本所在文件）
- `src/admin/console-server.ts`：resolveSender 和 admission 的 wiring
- 测试：新文件 `tests/group-admin-run.test.ts`、`tests/personal-channel-coordinator.test.ts`、`tests/private-task-intake.test.ts`、`tests/plugin-snapshots*.test.ts`（以实际存在的为准）、`tests/personal-executor-routing.test.ts`（只做回归）

**改动**：

1. **dispatcher**：mode 为 admin 且 `groupAdminAccountId` 存在时，submit 带上 `groupAdmin: { accountId, bindingEpoch }`。
2. **coordinator 的 `#handle`**：intake 带 groupAdmin 时，先校验：
   - 宿主不是平台时，accountId 必须等于 hostAccountId；
   - 控制库中有共享记录，epoch 一致，且 pluginIds 非空；
   - 管理员账号已启用。

   校验失败时回复“本群的群管理员共享当前不可用”，intake 以 rejected 结束。成功时 `who = { userId: admin }`，跳过绑定等待，然后进入 `#proceed`，带上 delegation。
3. **`#proceed` 的委托分支**
   - 会话 scope 的 `conversationId` 追加 `#member:<subjectId>`。
   - 额度：同一 installation 同时最多 2 个委托任务，按 open intake 统计，超出时回复“本群共享任务较多，请稍后再试”。同一发起人已有在跑的任务时，沿用 `#liveTask` 作为追问。
   - 调用 `admitChannelTask(admin, …, { delegation })`。
   - 投递按 public 处理：taint 不改投私信，问题和结果都发到群里，并 @发起人。
4. **service**
   - `admitChannelTask` 接受 `delegation`，经 `#admitAndStart` 写入 `Tracked.delegation`。
   - `admitRequest` 和 `capture` 带上 `pluginIds` 过滤。
   - policy 只保留选中插件 provider 的动作，并去掉 approval 为 `caller_exact` 的写动作。
   - 有 delegation 时关闭：MCP mount、knowledge prepare、machines、agent_self 写操作和 schedules、agent_call。
   - 指令替换为群管理员说明。
   - 任务视图带 `delegatedRequester: { displayName, subjectSuffix }`，供「我的任务」显示。
5. **sender_context**：`inspectSender` 收到 groupAdmin 时，返回 `{ bound: true, personalExecution: <管理员准入>, services: <管理员已共享插件的连接状态> }`，并附说明“群管理员共享”。

**测试与验收**：

- 未绑定和已绑定的群成员，个人能力请求都以管理员身份 admit，requester 保留。
- 快照中只有选中的插件；需审批的动作不在 policy 中；MCP、知识、machines、自修改、计划任务、子任务都不可用；指令中有群管理员说明。
- 两个成员各自有独立会话，取消和追问只作用于本人任务。
- 每群 2 个的并发上限。
- 共享撤销、epoch 变化、管理员禁用之后，新请求被拒绝。
- 账号宿主伪造其他管理员时被拒绝。
- 结果全文发到群。
- 非委托的既有用例全部回归通过。

## S9 Console 与文档

**文件**：

- `src/admin/console/client/features/installations/`：模式选择、读写标签、管理员选择、审计列表
- 个人 Console 的「我管理的群」页面，挂在合适的 personal 路由下
- `src/admin/console/client/core/errors.ts`
- `src/admin/console/generated.ts`
- `tests/console-client/*`：installations 和新页面
- `skills/voxloom-product-guide/references/configuration.md`、`CHANGELOG.md`

**内容**：

- **会话编辑页「群共享」**
  - 单选模式：不共享 / 选定 MCP 能力 / 群管理员能力。
  - MCP 模式：服务和工具多选，每个工具标「读」或「写」；只读服务的写工具禁用并给出提示；写工具需要额外勾选「我已了解写操作风险」，处理 409 时区分两类确认；显示最近写调用记录。
  - 管理员模式：管理员候选下拉框；账号宿主只显示本人。显示管理员的确认状态和已共享的插件。
- **「我管理的群」**：列出群、宿主和状态，多选本人的插件，显示预览并确认，可撤销。
- **文档**：产品指南覆盖两种模式、写确认、审计、额度、CLI，以及“不在本期”的内容；CHANGELOG 增加条目。

**测试与验收**：

- 客户端测试覆盖：模式切换；读写标签；写工具的二次确认；只读服务的写工具被禁用；管理员候选；「我管理的群」的选择、确认和撤销。
- `console:check` 通过。
- `typecheck:console` 只剩已知的报错。

## 收尾

- 运行受影响套件的基线对比、`bun run compile` 和 `smoke:compiled`。
- push 前执行 `git fetch origin`，必要时 rebase，再 `git push origin HEAD:main`，不使用 force。
