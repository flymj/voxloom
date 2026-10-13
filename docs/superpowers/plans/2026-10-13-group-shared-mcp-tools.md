# 群共享只读工具实施计划

设计：`docs/superpowers/specs/2026-10-13-group-capability-delegation-design.md`（修订版）。共四个切片，每个切片单独提交。S1 与 S2 互不依赖，可以并行；S3 依赖 S1 和 S2；S4 依赖 S2。

通用规则：

- 每个切片只改动本节列出的文件，以及与之配套的测试和生成产物。
- 每个切片都要通过本节列出的测试文件和 `bun run typecheck`。
- 与切片前基线相比，受影响的套件不新增失败用例。

## S1 挂载代理：群共享 grant 限制

文件：`src/mcp/mount-server.ts`、`src/mcp/mount-host.ts`、`src/executor/mcp-mount.ts`、`tests/mcp-mount-server.test.ts`、`tests/mcp-mount-instruction.test.ts`。如需新增，可加 `tests/mcp-mount-host-restrict.test.ts`。

1. `McpMountGrantInput` 新增可选 `restrict`：
   ```ts
   interface McpGrantRestriction {
     readOnly: true;                                   // 写工具（无 readOnlyHint / confirm 匹配）一律不可见
     tools: ReadonlyMap<string, ReadonlySet<string>>;  // serverId → 显式工具名；不在名单 = 不可见
     guard?: (serverId: string, tool: string | null) => boolean; // 每次 tools/list（tool=null）与 tools/call 重新判定
     maxCalls?: number;                                // 本 grant 的 tools/call 总数上限（含被拒的调用不计）
     maxResultChars?: number;                          // 每次结果中 text 内容的总字符上限，超出截断并追加「…（结果已截断）」
     context?: { installationId: string; senderId: string };
   }
   ```
   - `visibility()` 在受限 grant 下的规则：`classifyTool(config, tool)` 必须允许，按 `readOnly=true` 判定不得为写，并且工具在名单内。
   - `listTools`：对每个服务器先过 `guard(serverId, null)`，返回 false 就跳过该服务器。
   - `callTool` 的顺序：
     1. 解析名称；
     2. 确认服务器在 grant 内；
     3. `guard(serverId, tool)` 返回 false 时，outcome 为 `revoked`，错误文本 `"shared access revoked"`；
     4. 名单和只读检查不通过时，outcome 为 `unknown_tool` 或 `refused_read_only`；
     5. 超过 `maxCalls` 时，outcome 为 `budget_exceeded`，错误文本 `"tool call budget exhausted for this run"`；
     6. 调用上游；
     7. 截断结果。

     受限 grant **永远不调用** `options.confirmation`（由只读规则保证，另加断言：受限 grant 若走到写分支，直接返回 refused）。
   - `McpAuditOutcome` 增加 `revoked` 和 `budget_exceeded`。`McpAuditLine` 增加可选 `installationId` 和 `senderId`，取自 `restrict.context`。
2. `McpMountHost.prepare` 透传 `restrict`（类型从 mount-server 导出）。生成 grant 说明用的工具清单时也只列名单内、tier 为 `read` 的工具，此时 `servers[].readOnly` 固定为 `true`。
3. `src/executor/mcp-mount.ts` 新增 `sharedMcpInstruction(grant)`，只列只读工具，内容为设计 5.2 的宿主文本。不提确认码。工具名格式与 `mcpMountInstruction` 相同。

测试与验收：

- 受限 grant 下：写工具、名单外工具、上游新增工具均不出现在 `tools/list` 中。调用这些工具返回错误，计数上游**零次**到达。
- `guard` 改为 false 后，下一次 list 不含该服务器，call 返回 `revoked`。
- 第 `maxCalls + 1` 次调用返回 `budget_exceeded`，且没有到达上游。
- 超长文本被截断。
- 确认端口在任何受限场景下调用次数为 0。
- 审计行带 `installationId` 和 `senderId`。
- 非受限 grant 的既有用例全部保持通过（回归）。
- `sharedMcpInstruction` 快照测试：只列只读工具，不含「确认」字样。

## S2 存储、管理 API 与 CLI

文件：

- `src/domain.ts`（`ConversationInstallation.sharedMcp`）
- `src/storage/registry.ts`：列 `shared_mcp_json`，`REGISTRY_SCHEMA_VERSION` 从 64 升到 65 并加迁移；`setInstallationSharedMcp(installationId, servers, expectedRevision)`；`rebindInstallation` 和 `unbindInstallation` 清空该列
- `src/admin/admin-service.ts`（`setInstallationSharedMcp`，含校验与确认）
- `src/admin/console-server.ts`（`PUT /api/admin/v1/installations/:id/shared-mcp`；installation 列表中带 `sharedMcp` 及每条的 `status`）
- `src/mcp/servers-http.ts`：DELETE 的 `in_use` 增加 `installations`
- `src/cli.ts`（`installation shared-mcp`）
- 新文件 `src/mcp/shared-mcp.ts`：纯函数，包括 `sharedMcpFingerprint(config)`、`normalizeSharedMcp(input)`（去重排序，最多 8 个服务器、每个 1 到 64 个工具，名称匹配 `^[A-Za-z0-9_.:-]{1,100}$`）、`sharedMcpEntryStatus(entry, scope)`、`sharedMcpPreviewText(servers, labels)`、`isShareExpansion(prev, next)`
- 测试：`tests/installation-shared-mcp.test.ts`（新）、`tests/mcp-http.test.ts`（DELETE `in_use`）；`tests/account-authorization-version.test.ts` 若断言 schema 版本，同步更新

规则：

- 校验通过 `McpMountHost.tools(scopeOwner, serverId)` 获取当前目录。每个工具都必须存在，并且对 `{ ...config, readOnly: true }` 求 `mcpToolTier` 的结果为 `read`。
- 错误码：`shared_mcp_server_unknown`（含 knowloom profile）、`shared_mcp_not_authenticated`、`shared_mcp_upstream_unavailable`、`shared_mcp_tool_unknown`、`shared_mcp_tool_not_read_only`、`shared_mcp_direct_conversation`、`revision_conflict`。HTTP 返回 400 或 409。
- 已发现会话的 `conversation_kind = direct` 时拒绝；provider 不是 `dingtalk` 时拒绝。
- 新增服务器或工具（`isShareExpansion`）时没有 `acknowledged` 包含 `"group_share"`，返回 409 `confirmation_required`，`details.preview` 为预览文本。缩减和清空不需要确认。
- 写入时为每个条目记录 `fingerprint` 和 `confirmedAt`（只有新增或扩大的条目刷新 `confirmedAt`）。
- 列表 `status` 由 `sharedMcpEntryStatus` 给出：
  - `active`；
  - `needs_reconfirm`：fingerprint 不一致；
  - `unavailable`：服务器不存在、属于 knowloom 或未认证。
- CLI：`voxloom installation shared-mcp --installation ID (--servers JSON | --clear) --expected-revision N [--ack] [--json]`。需要确认却没带 `--ack` 时，打印预览，以退出码 2 结束。usage 文本与 `installation web-access` 并列。

测试与验收：

- 迁移：v64 数据库升级后为 `'[]'`，旧 installation 可正常读取。
- CAS 冲突。
- rebind 和 unbind 清空，pause 保留。
- 新增需要确认，缩减不需要。
- 每个错误码各有用例：用假 mount host 返回目录，包括无 `readOnlyHint` 的工具、名单外工具和上游不可达。
- fingerprint：改 URL 后为 `needs_reconfirm`；只轮换凭据仍为 `active`。
- 服务 DELETE 返回 `in_use`，`installations` 中包含被引用的 installation。
- CLI 的 `--ack` 和退出码 2。
- `tests/installation-task-mode.test.ts`、`tests/web-access-config.test.ts`、`tests/mcp-http.test.ts` 回归通过。

## S3 运行时接入

文件：

- `src/runtime/runtime-host.ts`：coordinator 分支在 `coordinator.prepare` 之后，若有 `externalMcp`，执行 `prepareExecutorMcp(identity, grant, trackedAdapter, prepared, webAccess)`，并沿用非 coordinator 分支的 run-scoped 条目跟踪和清理
- `src/dispatch/dispatcher.ts`
- `src/dispatch/channel-intent.ts`
- `src/app.ts`：serve 进程创建本进程范围的 `McpMountHost`，作为 `sharedMcp` 依赖注入 Dispatcher，关闭时 `close()`
- 如需要，新文件 `src/dispatch/shared-mcp-run.ts`：资格判定、guard 和 prepare 封装
- 测试：`tests/dispatcher-shared-mcp.test.ts`（新）、`tests/channel-intent.test.ts`、`tests/runtime-host-knowledge-scope.test.ts`

规则：

1. `DispatcherOptions` 新增可选 `sharedMcp?: { host: McpMountHost; ownerAccountId: string }`。`ownerAccountId` 在平台 serve 中为 `PLATFORM_OWNER_ACCOUNT_ID`。在账号 worker 中，worker 的 `paths` 已经是租户根，需要“本进程根”的范围，因此给 `createMcpMountHost` 加 `selfScope: true` 选项：它让任意 owner 都解析为 `options.paths`，只供 serve 进程使用。也可以用其他等价方式实现，但不得在 worker 内嵌套解析 `users/<id>`。
2. 资格判定见设计 5.1：`trustedChannel`、`event.conversationKind === "group"`、`humanTriggeredEvent`、`installation.state === "active"`、`publicReadConversation`、`installation.sharedMcp` 中至少一个有效条目。有效条目按当前 settings 计算，fingerprint 一致且凭据已配置。
3. 意图分类：`isPublicReadIntent` 新增可选 `sharedTools: { server: string; tools: string[] }[]`。仅当 installation 是群、且存在有效条目时传入。系统提示追加一条规则：能用 shared_tools 只读回答的查询属于 public_read；明确要求用本人账号、写入或执行的请求仍是 personal_operation；shared_tools 不授予权限。
4. 运行：
   - 在 `execute` 之前调用 `host.prepare`。`restrict` 内容：
     - `readOnly: true`；
     - 名单来自有效条目；
     - `guard` 每次重新读取 `registry.getInstallation(id)`，核对 enabled、active、bindingEpoch 与本轮相同，条目仍在，fingerprint 一致，`tool === null` 或工具在名单内；
     - `maxCalls: 16`，`maxResultChars: 32_768`；
     - `context: { installationId, senderId }`。
   - confirmation 端口固定返回 `"rejected"`。
   - 运行输入加 `externalMcp: lease.grant`，并强制 `webAccessEnabled: false`，`instructions` 追加 `sharedMcpInstruction(lease.grant)`。
   - 在 `finally` 中 `await lease.close()`。
   - `prepare` 返回 null 或抛错时，按无共享工具运行，并 `console.warn("shared_mcp_unavailable", installationId)`，不含任何凭据。
5. 不挂载的场景：私人任务、单聊、PZone、Workbench、chat、robot push 轮、`admission !== null` 的 foreground replay。replay 不重新挂载，原运行的 lease 已关闭。

测试与验收（`tests/dispatcher-shared-mcp.test.ts`，用假 runtime 捕获 run input，用假 mount host 记录 prepare 和 close）：

- 群里的 `public_read` 且有有效条目：
  - 未绑定发送者的 run input 含 `externalMcp`，`webAccessEnabled === false`，指令含共享段落；
  - 已绑定发送者结果相同；
  - lease 在成功、失败、抛错三种情况下都被 close。
- 以下情况不 prepare：单聊、未 @、installation 暂停、`personal_operation`、`sharedMcp` 为空、fingerprint 不一致。
- `guard` 闭包：修改 installation（清空名单、rebind）后返回 false。
- prepare 抛错时运行照常，不带 `externalMcp`。
- `tests/channel-intent.test.ts`：带 `sharedTools` 时提示中含共享工具段，不带时提示与原来逐字相同。
- `tests/runtime-host-knowledge-scope.test.ts`：coordinator 分支下 `externalMcp` 合入 `mcp_scope.server_ids`，并在运行结束后清理。
- 回归：`tests/dispatcher.test.ts`、`tests/private-task-intake.test.ts`、`tests/private-task-ingress-identity.test.ts`、`tests/dispatcher-multibind-repositories.test.ts`、`tests/mcp-mount-server.test.ts`、`tests/executor-knowledge.test.ts`。每个文件单独运行一个 bun 进程，与基线对比。

## S4 Console 与文档

文件：

- `src/admin/console/client/features/installations/`（model、编辑器）
- `src/admin/console/generated.ts`（`bun run console:build` 生成）
- `tests/console-client/installation-editor.test.ts` 或 `tests/console-client/installations.test.ts`
- `skills/voxloom-product-guide/references/configuration.md`（若路径不同，以仓库内产品指南为准）
- `CHANGELOG.md`

内容：

1. installation 模型增加 `sharedMcp: { serverId; tools; status }[]`。编辑页新增「群共享只读工具」区块，仅在群会话中显示：
   - 服务下拉框，数据来自同范围的 `GET /api/admin/v1/mcp/servers`，排除 knowloom；
   - 选中服务后，通过同范围 MCP 工具接口取得工具列表，只列出强制只读后为 `read` 的工具，供勾选。若现有 API 没有工具列表，在 `servers-http.ts` 增加 `GET servers/:id/tools`，返回 `mount host.tools()` 的 name、tier、description；这项改动算在 S4 中；
   - 显示设计第 6 节的预览文本；
   - 有新增项时，必须勾选「我已了解」才能保存，提交时带 `acknowledged: ["group_share"]`；
   - 处理 409 `confirmation_required` 和 `revision_conflict`；
   - 失效条目标「需重新确认」或「不可用」。
2. 产品指南说明群共享只读工具的用途、范围由凭据决定、联网关闭、撤销方式和 CLI 用法。
3. CHANGELOG 增加一条记录。

测试与验收：

- 客户端测试：群会话显示该区块，单聊不显示。
- 只能勾选只读工具。
- 有新增时未勾选确认，保存按钮不可用；缩减时可直接保存。
- 409 会显示错误。
- 状态标签渲染正确。
- `bun run console:check` 通过。
- `tests/console-client/installations.test.ts` 和 `tests/console-client/installation-editor.test.ts` 不新增失败（该目录有已知环境失败名单，对比基线）。
- `bun run typecheck` 通过。

## 收尾

- 全部切片完成后，在 `/workspace/fly-family/` 下建 detached worktree 跑一次完整基线对比，或按 S1–S4 列出的文件逐个运行。确认没有新增失败。
- 每个切片一个 commit。推送前 `git fetch origin`，按需要 rebase 到 `origin/main`，再执行 `git push origin HEAD:main`，不使用 force。
