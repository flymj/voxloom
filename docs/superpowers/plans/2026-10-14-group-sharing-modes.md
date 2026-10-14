# 群共享模式实施计划（MCP 写工具 + 群管理员模式）

设计：`docs/superpowers/specs/2026-10-13-group-capability-delegation-design.md`（第二次修订，含 2026-10-14 澄清：群共享由 operator 配置，来源账号知情可撤回）。基线：`8196ce5`。共五个切片，每个切片单独提交。执行顺序为 S5 → S6 → S7，之后 S8 与 S9 并行（两者文件不重叠）。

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

## S7 群共享模式、来源账号与知情撤回（配置面）

> 2026-10-14 澄清后改写：配置由宿主完成（平台安装为 operator），来源账号无需登录确认，但能看到共享并撤回。不新建控制库表。

**文件**：

- `src/domain.ts`
- `src/storage/registry.ts`
  - schema 66 → 67，新增列：
    - `group_share_mode TEXT NOT NULL DEFAULT 'none'`
    - `share_source_account_id TEXT`
    - `shared_plugin_ids_json TEXT NOT NULL DEFAULT '[]'`
  - 迁移时，`shared_mcp_json != '[]'` 的行设为 `mcp`。
  - rebind、unbind 以及 retained 行的 rebind 一律清空：模式改为 `none`，来源和插件置空，sharedMcp 也清空。
- `src/admin/admin-service.ts`、`src/admin/console-server.ts`、`src/cli.ts`
- `src/mcp/shared-mcp.ts`：来源范围的解析
- `src/dispatch/dispatcher.ts`、`src/dispatch/shared-mcp-run.ts`：只在 mode 为 `mcp` 时挂载，owner 取 `shareSourceAccountId ?? 进程自身范围`
- `src/mcp/servers-http.ts`：`tools?source=`
- 新文件 `src/accounts/capability-shares.ts`：来源账号的列表与撤回逻辑，root 侧
- `src/accounts/personal-tools/http.ts`（或 `/api/auth/v1` 路由所在处）：`capability-shares` 路由
- CLI `my capability-shares`
- 测试：新文件 `tests/group-sharing-config.test.ts`、新文件 `tests/capability-shares.test.ts`、`tests/installation-shared-mcp.test.ts`、`tests/dispatcher-shared-mcp.test.ts`、`tests/cli-my.test.ts`，以及 registry 相关测试

**改动**：

1. **字段与写入**
   - `ConversationInstallation` 新增：`groupShareMode: "none" | "mcp" | "account"`、`shareSourceAccountId: string | null`、`sharedPluginIds: string[]`。
   - registry 新增 `setInstallationGroupSharing(id, { mode, sourceAccountId, pluginIds }, expectedRevision, by)`：
     - 写审计 `installation.group_sharing`，内容为 `{ mode, sourceAccountId, pluginIds, by }`；
     - 来源变化时同时清空 sharedMcp。
2. **`admin-service.setInstallationGroupSharing`**
   - 只允许 DingTalk 群（与 shared-mcp 相同的 direct 和 provider 检查）。
   - 来源账号：
     - 平台宿主：注入的 `accounts` port 判定账号已启用；
     - 账号宿主：必须等于本 worker 的账号 id。
   - `mode === "account"`：要求有来源，并且 pluginIds 非空且都是来源已安装的插件。插件清单由注入的 port 提供，root 读取 `PluginInstallations.listInstalled(X)`。
   - `mode === "mcp"`：来源可以为 null。
   - 扩展判定：新来源或新增插件需要 `acknowledged` 包含 `account_share`。预览按设计 4.1 的文本。
   - 错误码：`group_share_source_invalid`、`group_share_source_must_be_host`、`group_share_plugin_not_installed`、`group_share_direct_conversation`。
   - worker 中没有 accounts 和 plugins port 时，只允许以本人为来源；插件清单通过 worker 调用 root 的现有 IPC 或代理取得。拿不到时返回 `group_share_unavailable`，并在报告中说明。
3. **路由**
   - `PUT /api/admin/v1/installations/:id/group-sharing`。
   - `GET /api/admin/v1/installations/:id/group-sharing/candidates`：平台宿主返回 `[{ accountId, displayName, plugins: [{ id, label }], mcpServers: [{ serverId, label }] }]`，账号宿主只返回本人。
   - installation 列表附带上述字段，以及 `sharingStatus`：
     - `active`
     - `inactive_source_disabled`
     - `inactive_no_plugins`
     - `withdrawn`：最后一次审计的 by 为 `source_withdrawn`，且当前模式为 none
     - `none`
4. **MCP 模式的来源范围**
   - `setInstallationSharedMcp` 的工具校验和 fingerprint 取自来源范围，owner 为 `shareSourceAccountId ?? PLATFORM_OWNER_ACCOUNT_ID`。
   - `GET mcp/servers/:id/tools?source=X` 只有 operator 可用，worker 拒绝。
   - dispatcher 的 `currentSharedEntries`、prepare 和 guard 都用同一个 owner，guard 还要校验来源不变。
   - root 进程的 mount host 用 `scopeOf(X)` 读取 X 的租户 settings 和凭据。
5. **来源账号的知情与撤回**
   - `/api/auth/v1/capability-shares`（root，cookie 会话）
     - GET：平台 registry 中 `share_source_account_id = me` 且 mode 不为 none 的 installation。返回内容：群显示名、Agent、模式、插件，或 MCP 条目（含 access）、最近一次配置的审计（by、时间），以及最近 10 条使用记录：MCP 写审计，或本人名下该 installation 的委托任务，后者在 S8 之后可用，S7 先返回空数组。
     - `POST capability-shares/:installationId/withdraw`：以当前 revision 调用 `setInstallationGroupSharing(mode none, by "source_withdrawn")`，返回 204。
   - CLI `my capability-shares list|withdraw --installation ID`。

**测试与验收**：

- 迁移 66→67。
- 模式、来源、插件的 CAS 与审计。
- 改绑后全部清空。
- 平台宿主可指定任一已启用账号；账号宿主只能指定本人。
- 插件必须已安装。
- 扩展需要 `account_share`，缩减不需要。
- 模式为 mcp 且来源为 X 时，工具校验与挂载都走 X 的范围：测试用 X 的租户 settings 加 mock MCP；平台范围的同名服务不会被使用。
- 更换来源会清空 sharedMcp。
- 模式为 account 或 none 时 dispatcher 不挂载。
- capability-shares 列表只含本人作为来源的条目；撤回生效，写审计，列表状态变为 withdrawn。
- 两组 CLI 命令。

## S8 账号能力共享：运行

**文件**：

- `src/dispatch/private-task-intake.ts`：`SubmitIntakeInput.capabilitySource`
- `src/dispatch/dispatcher.ts`：mode 为 account 时附带 capabilitySource，并传给 inspectSender
- `src/accounts/personal-tools/channel-ledger.ts`：intake 新列 `capability_source_json`，ledger schema +1
- `src/accounts/channel-sender-context.ts`
- `src/accounts/personal-tools/channel-coordinator.ts`、`src/accounts/personal-tools/service.ts`
- `src/accounts/personal-tools/control-store.ts`、`plugin-snapshots.ts`：`capture` 支持 pluginIds 过滤
- 说明文本所在文件（`account-awareness.ts` 等）
- `src/admin/console-server.ts`：coordinator 的 wiring，提供 `resolveCapabilitySource`，用于读取平台 registry 复核
- `src/accounts/capability-shares.ts`：补充委托任务的使用记录
- 测试：新文件 `tests/account-share-run.test.ts`、`tests/personal-channel-coordinator.test.ts`、`tests/private-task-intake.test.ts`、`tests/plugin-snapshots.test.ts`、`tests/personal-channel-ledger.test.ts`、`tests/capability-shares.test.ts`；回归：`tests/personal-http.test.ts`、`tests/personal-task-flow.test.ts`、`tests/personal-service*.test.ts`

**改动**：

1. **dispatcher**：mode 为 account 且来源存在时，submit 带上 `capabilitySource: { accountId, pluginIds, bindingEpoch }`。
2. **coordinator 的 `#handle`**：intake 带 capabilitySource 时，先调用 `resolveCapabilitySource(intake)` 复核：
   - 平台宿主：重新读取平台 registry 中的 installation，要求模式为 account、来源一致、bindingEpoch 一致，以当前 pluginIds 为准；
   - 账号宿主：accountId 必须等于 hostAccountId，pluginIds 以 intake 为准；
   - 来源账号已启用。

   复核失败时回复“本群共享的账号能力当前不可用”，intake 以 rejected 结束。复核成功时 `who = { userId: X }`，跳过绑定等待，并以 delegation 进入 `#proceed`。
3. **`#proceed` 的委托分支**
   - 会话 scope 的 `conversationId` 追加 `#member:<subjectId>`。
   - 额度：每个 installation 同时最多 2 个委托任务（按 open intake 统计）；同一发起人已有任务时作为追问处理。
   - 调用 `admitChannelTask(X, …, { delegation })`。
   - 投递按 public 处理：全文发到群，问题在群里 @ 发起人。
   - X 没有个人执行权时，回复“本群共享账号当前不能运行任务”。
4. **service**
   - 新增 `Tracked.delegation`。
   - 插件快照和 policy 只保留 pluginIds 中仍已安装的插件，并移除 approval 为 `caller_exact` 的写动作。
   - 关闭 MCP mount、知识 prepare、machines、agent_self 写操作和 schedules、agent_call。
   - 替换指令。
   - 任务视图带上 `delegatedRequester: { displayName, subjectSuffix, installationId }`。
5. **inspectSender**：带 capabilitySource 时，返回来源账号已共享插件的状态。
6. **capability-shares 使用记录**：补上来源账号名下该 installation 的最近 10 条委托任务。

**测试与验收**：

- 未绑定和已绑定的成员都以 X 被准入，requester 保留。
- 快照只含选中且已安装的插件；需审批的动作不出现；MCP、知识、machines、自修改、计划任务、子任务都不可用；指令中有共享账号说明。
- 成员会话隔离，取消和追问只作用于本人任务。
- 每群并发上限 2。
- 撤回、来源停用或改绑之后，新请求被拒绝。
- 账号宿主伪造其他来源时被拒绝。
- 平台 installation 已改为别的来源时，以 registry 的当前值为准。
- 结果全文发到群。
- X 的任务视图显示发起人。
- 非委托的既有用例全部回归通过。

## S9 Console 与文档

**文件**：

- `src/admin/console/client/features/installations/`
- 个人 Console 新页面「我的能力被共享到」，挂在合适的 personal 路由下
- `src/admin/console/client/core/errors.ts`
- `src/admin/console/generated.ts`
- `tests/console-client/*`
- `skills/voxloom-product-guide/references/configuration.md`
- `CHANGELOG.md`

**内容**：

- **会话编辑页「群共享」**
  - 单选模式：不共享 / 选定 MCP 能力 / 账号能力。
  - 选择来源账号：平台安装列出候选，MCP 模式可选“平台”；账号安装固定为本人。
  - MCP 模式：服务和工具多选，每个工具标「读」或「写」；只读服务的写工具禁用；写工具需额外勾选「我已了解写操作风险」，并分别处理两类 409；显示写调用记录。
  - 账号模式：多选来源已安装的插件，显示预览并勾选确认。
  - 显示状态，包括「已被来源账号撤回」。
- **「我的能力被共享到」**：列出共享与使用记录，提供撤回按钮。
- **文档**：产品指南写明 operator 配置、两种模式、写确认、审计与额度、来源账号的知情与撤回、CLI；CHANGELOG 增加条目。

**测试与验收**：

- 客户端测试覆盖：模式切换、来源选择、读写标签、写工具二次确认、只读服务写工具禁用、插件多选与确认、撤回状态、新页面的列表与撤回。
- `console:check` 通过。
- `typecheck:console` 只剩已知的报错。

## 收尾

- 运行受影响套件的基线对比、`bun run compile` 和 `smoke:compiled`。
- push 前执行 `git fetch origin`，必要时 rebase，再 `git push origin HEAD:main`，不使用 force。
