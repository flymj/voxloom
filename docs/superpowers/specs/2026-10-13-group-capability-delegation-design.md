# 群共享只读工具设计（群授权能力，修订版）

日期：2026-10-13。状态：已修订，按 `docs/superpowers/plans/2026-10-13-group-shared-mcp-tools.md` 实施。

修订说明：初稿设计了一个跨账号委托体系，包括群查询专用运行模板、能力代理、a1/dws 操作适配器、委托 claim、五张新表、六个专用 API 和授权人/安装管理员双方确认。按第一性原理复核后，初稿的大部分机制可以由现有边界直接承担：

- 安装宿主即资源所有者；
- 共享只读会话；
- 通用 MCP 挂载代理；
- 发起人私人任务与钉钉确认。

本修订只保留一个新概念：**安装宿主把自己 MCP 范围内的若干只读工具共享给这个群**。初稿删除的内容和原因见第 9 节。

## 1. 目标

一个研发群里，任何成员（无需注册或绑定 VoxLoom）@机器人，都可以查询群所有者明确共享的代码、CI 流水线、产物等只读信息。机器人本身没有 a1/dws 身份，查询使用群所有者在 VoxLoom 中配置的 MCP 服务凭据。需要个人身份的操作和一切写操作，仍走发起人本人的私人任务和既有确认，行为不变。

## 2. 核心决策

| 编号 | 决策 | 理由 |
|---|---|---|
| D1 | **授权人 = 安装宿主账号**：拥有该机器人连接、Agent 和群 installation 的账号。平台安装的宿主是平台（操作者），账号自有安装的宿主是该账号。 | installation、连接和 Agent 都存放在宿主的 registry 中（`agentOwnerId = hostAccountId`）。宿主本来就决定机器人在这个群里能做什么，再用自己的凭据共享数据，不需要第二方接纳，也不存在“替别人授权”。跨账号出借凭据（A 的凭据给 B 的机器人用）不在本期，见第 10 节。 |
| D2 | **共享单位 = 宿主 MCP 范围里的服务器 + 显式工具名单**。a1/dws 的原生 CLI 不直接共享。 | MCP 挂载代理已经能让上游凭据不离开宿主进程，并支持每次运行签发和撤销 grant、工具分级与审计。a1/dws 原生 CLI 走 shell 中的自由 argv，凭据目录与个人运行强绑定（`native-cli-host.ts` 要求运行用户一致）。不重写就无法证明“只能读、只能读这些”。要共享 a1/dws 的查询，先做成 MCP 服务（第 10 节）。 |
| D3 | **执行路径 = 现有共享只读会话**（dispatcher 的 `public_read` 前台运行）。不新建运行模板、broker 或私人任务。 | 现有共享只读会话就是“本群成员不需要个人账号即可使用的能力”：读取已绑定的共享仓库、知识库问答，回复直接进群。群共享工具只是这条路径上多一类只读资源，和 `repositoryBindings` 的只读仓库同类。 |
| D4 | **强制只读，永不产生确认**。即使服务器本身可写，群共享 grant 也只暴露 tier 为 `read` 且在名单内的工具。 | 写操作的确认人必须是凭据所有者或其授权的发起人，而群成员都不是，所以群共享不可能有合理的写确认人。写操作留给发起人自己的私人任务，沿用钉钉确认码。 |
| D5 | **范围 = 凭据可读范围 ∩ 工具名单**。宿主不做参数级或资源级过滤。 | 参数过滤无法可靠证明子资源归属（流水线属于哪个项目、搜索结果混入别的仓库），还会给人虚假的安全感。需要项目级隔离时，宿主应为该项目单独配置一个 MCP 服务，并使用只覆盖该项目的凭据（项目级 token），由上游强制。授权预览如实说明这一点。 |
| D6 | **数据只发往本群**：挂载了群共享工具的运行强制关闭联网（`webAccessEnabled=false`），不能推送到其他机器人，不能写私人数据。 | 防止上游返回内容中的提示注入把数据带出群。群共享运行本就没有个人插件和 shell，关闭联网后剩下的出口只有本群回复。 |
| D7 | **撤销即刻生效于后续调用**：每次 `tools/list` 和 `tools/call` 都重新读取 installation 配置。已公开的群消息无法撤回。 | 持久配置是唯一权威，不需要另外的运行状态机。 |
| D8 | **不新增运行持久状态**。配置作为 installation 的一个字段，审计写进既有 MCP 审计行。 | 群共享运行就是一次前台运行，崩溃或重启时 lease 随进程消失，现有 inbox 重试语义不变。 |

## 3. 与现有机制的关系

| 现有机制 | 现状（源码） | 本设计 |
|---|---|---|
| 意图分流 | `isPublicReadIntent`（`src/dispatch/channel-intent.ts`）把请求分为 `public_read` 和 `personal_operation`，拿不准时选 `personal_operation`。 | 分类输入新增 `shared_tools`：本群共享工具的服务器名、工具名和简短描述。能用这些工具回答的查询属于 `public_read`。明确说“用我的账号”或涉及写入、执行的请求仍是 `personal_operation`。分类只决定路由，不授予权限。 |
| 共享只读会话（同步） | 群聊和单聊里的 `public_read` 都是前台运行，按发送者分 session（`<installation>:<sender>:public-read`），挂载只读仓库、知识库，联网由 installation 开关控制。回复走 AI 卡片：群里不流式发正文，结束后发最终卡片。 | 只在**群** installation 的这条路径上额外挂载群共享工具。单聊 installation 不受影响：单聊的对方要么就是宿主本人（走自己的私人任务），要么不应拿到宿主凭据。 |
| 私人任务（异步） | `personal_operation` 进入 intake ledger：确认收到 → coordinator 准入 → 以发起人身份运行。群里只发安全状态，含个人数据的完整结果私信给发起人。 | 不变。群共享工具从不挂载进私人任务。私人任务里的 MCP 仍只在“发起人 = Agent 所有者”时挂载其自己的服务器（`service.ts` 的既有 gate）。个人路径被拒时不会退回群共享重试。 |
| 回退续接 | 共享只读回答完成后，`needsPersonalCapability` 若判定缺少个人能力，就把原请求转入私人任务。 | 不变。群共享工具不够用时同样转入私人任务，以发起人本人身份重新准入。 |
| 访客（未绑定）问答 | 私人任务路径上的未绑定发送者只得到 completion-only 的访客回答，没有工具。 | 不变。未绑定成员使用群共享工具的入口是共享只读会话（与读取共享仓库相同），不是访客路径。 |
| 通用 MCP 挂载 | `McpMountHost.prepare` 签发每次运行的 loopback grant，凭据留在宿主进程。按 `readOnly`、`tools.allow/deny/confirm` 和 `readOnlyHint` 分级，写工具调用 `McpConfirmationPort`。 | 复用。grant 增加四项可选限制：强制只读、按服务器的工具名单、每次请求的有效性 guard、每次运行的调用上限。同时补足共享只读会话进程内的挂载（第 5.3 节）。 |
| 钉钉确认 | 写工具调用会暂停，发起人回复「确认/取消 CODE」。群里只发一行安全提示，详情私信。 | 群共享 grant 不可能请求确认（D4）。确认端口固定拒绝，作为纵深防御。 |
| 钉钉 AI 卡片 | 有卡片模板时，回复只用 AI 卡片发出；卡片回调只承载点赞/点踩反馈。 | 不变。群共享查询的结果就是普通的共享会话回复卡片，不新增卡片类型和按钮。 |

## 4. 数据模型

`installations` 新增列 `shared_mcp_json TEXT NOT NULL DEFAULT '[]'`（registry schema 版本 +1），领域类型为：

```ts
interface InstallationSharedMcpServer {
  serverId: string;          // 宿主 MCP 范围内的 serverId（同一 registry 所有者）
  tools: string[];           // 显式工具名，1..64，去重排序；没有通配符，空数组无效
  fingerprint: string;       // sha256(serverId \0 url \0 auth.kind) 的前 16 位十六进制
  confirmedAt: number;
}
// ConversationInstallation.sharedMcp: InstallationSharedMcpServer[]，最多 8 个服务器
```

- 写入沿用 installation 的 `revision` CAS。
- `rebind`、`unbind` 时清空，因为它们会改变 `bindingEpoch` 或绑定对象。
- `pause` 和 `disable` 保留配置，但运行时不挂载。
- `fingerprint` 记录确认时的上游地址和认证方式。宿主之后修改 URL 或认证方式，该条目自动失效，需重新确认；只轮换凭据（URL 和方式不变）不失效。
- 不保存任何凭据和工具描述。

**有效条目**必须同时满足：

- 服务器仍在宿主 MCP 范围内；
- 不是 `knowloom` profile；
- 需要认证时凭据已配置；
- fingerprint 一致。

每个工具在**调用时**还必须：

- 在名单内；
- 在当前上游目录中存在；
- 按“强制只读”分级为 `read`。

上游新增的工具不会自动出现。工具失去 `readOnlyHint`、被 deny 或被加入 confirm 后，立即不可见、不可调用。

## 5. 运行时

### 5.1 资格

dispatcher 只在以下条件全部成立时挂载群共享工具：

- `provider = dingtalk`，`event.conversationKind = group`；
- 人类触发；
- 通过既有 `trustedChannel` 校验（接收 clientId、robotCode、连接、installation 和 Agent 均启用）；
- installation `state=active`；
- 本轮被路由为 `public_read`；
- 至少一个有效条目。

dispatcher 不读取群成员名单，以“经认证的入站事件证明此人在该群发了这条消息”为准。群内外部成员同样是群成员，授权预览会写明。

### 5.2 一次运行

1. `prepare({ runRef: inboxId, serverIds, ownerAccountId: <宿主范围>, confirmation: refuseAll, restrict })`。`restrict` 的内容：
   - `readOnly: true`；
   - `tools: { [serverId]: string[] }`；
   - `guard`：重新读取 installation，核对 enabled、active、bindingEpoch 和条目仍在；条目在，还要求名单包含被调用的工具、fingerprint 一致；
   - `maxCalls: 16`；
   - `maxResultChars: 32_768`，超出部分截断并标注；
   - `context: { installationId, senderId }`，写入审计。
2. 运行输入带 `externalMcp: grant`，并设置 `webAccessEnabled: false`。指令追加一段宿主文本：
   > 本群共享只读工具（由本群机器人所有者授权，使用其账号只读访问）：<清单>。结果会公开在本群。只用于回答本条请求，回答中注明使用了本群共享能力。不得尝试写操作或调用未列出的工具。
3. 运行结束（含失败或取消）后，在 `finally` 中执行 `lease.close()`，在途调用随之中止。
4. 挂载失败（上游不可达、grant 签发失败）不阻断回答：本轮按无共享工具运行，并记录一条 warn。

### 5.3 进程与范围

dispatcher 在自己的 serve 进程内持有一个 `McpMountHost`，范围是**本进程自己的数据根**：

- 平台 serve 进程使用平台 settings 和凭据；
- 账号 serve worker 使用其租户 settings 和 `credentials.json`。

这正好是 D1 的宿主范围，不需要跨租户解析。in-process RuntimeHost 在知识 coordinator 分支里，当前会忽略 `externalMcp`；本设计要求两个分支都把 MCP mount 合入同一 `mcp_scope`（`prepareExecutorMcp(…, base)`）。

### 5.4 审计

`McpAuditLine` 增加可选字段 `installationId`、`senderId`，以及 outcome `revoked` 和 `budget_exceeded`。审计行与既有 MCP 审计同路输出。上游只看到宿主凭据，不能识别具体群成员，这一点在 Console 中说明。

## 6. 管理面

API 沿用 installation 现有的设置模式（参照 `web-access`），都在宿主自己的范围内（操作者在平台根，账号用户经 worker 代理）：

- `GET /api/admin/v1/installations`：返回 `sharedMcp`，每条附带 `status: active | needs_reconfirm | unavailable`。
- `PUT /api/admin/v1/installations/:id/shared-mcp`：请求体为 `{ servers: [{ serverId, tools }], expectedRevision, acknowledged?: ["group_share"] }`。
  - **新增服务器或新增工具时**必须带 `acknowledged: ["group_share"]`，否则返回 409 `confirmation_required`，并附预览文本。与 MCP `readOnly:false` 的确认方式一致。
  - **只减少或清空时**不需要确认。
  - 校验：服务器存在于本范围且不是 knowloom；每个工具在当前 `tools/list` 中且强制只读后为 `read`。失败返回 `shared_mcp_server_unknown`、`shared_mcp_tool_not_read_only`、`shared_mcp_tool_unknown`、`shared_mcp_upstream_unavailable` 或 `shared_mcp_direct_conversation`（已发现的会话类型为单聊）。
  - 写入时用当前配置计算 fingerprint。
- MCP 服务 `DELETE` 的 `in_use` 冲突除了 Agent，也列出引用它的 installation。
- CLI：`voxloom installation shared-mcp --installation ID (--servers JSON | --clear) --expected-revision N [--ack] [--json]`。不带 `--ack` 新增时，打印预览并以非零状态退出。
- Console 的会话（installation）编辑页新增「群共享只读工具」：
  - 选择本范围的 MCP 服务，勾选该服务当前的只读工具；
  - 显示预览：“本群任何成员（含外部成员，无需绑定）@机器人时，可以用你在「<服务名>」的凭据调用以下只读工具，结果会公开在本群；这些对话将不能联网；范围由该服务凭据的可读范围决定”；
  - 勾选“我已了解”后保存；
  - 条目失效时显示“需重新确认”。

## 7. 安全论证

| 威胁 | 处理 |
|---|---|
| 伪造发送者、其他群、同一机器人的其他 installation、单聊 | 共享工具只挂到群 installation 自己的前台运行，资格条件见 5.1，配置挂在 installation 上，换群或改绑会清空。 |
| 模型或提示注入调用写工具、未选工具或伪造工具名 | 代理按 grant 的名单和强制只读判定，拒绝的调用不会到达上游（测试用计数上游证明）。 |
| 凭据泄漏给执行器或模型 | 沿用 loopback 代理：执行器只拿到每次运行的 grant token，上游凭据始终在宿主进程内，结果文本经过 `client.redact`。 |
| 数据外泄到群外 | 运行强制关闭联网；共享只读运行没有 shell、个人插件、机器人推送和写工具；回复只回本群。 |
| 宿主修改服务器 URL 或认证方式 | fingerprint 失效，条目停用，需要宿主重新确认。 |
| 撤销与竞态 | 每次调用都过 guard。撤销后不再发生新的上游调用；已到达上游的读取和已发出的群消息无法撤回，预览写明。 |
| 滥用和额度 | 每次运行最多 16 次调用，每次结果最多 32 KiB；并发沿用 `maxConcurrentInbox`。上游按宿主凭据限流，Console 提醒宿主。 |
| 个人数据与群数据混合 | 群共享只出现在共享只读运行中，私人任务从不挂载；两条路径的 session scope 本来就不同。 |
| 数据留存 | 回答像其他群回复一样进入本群会话历史，可能进入本群记忆或知识候选，仅本群可见。撤销不会清除已有历史，需要时用既有的 forget 命令清除。 |

## 8. 验收

- 未绑定和已绑定成员在同一群都能通过共享只读会话调用名单内的工具；单聊、其他群、未 @ 机器人、installation 暂停或配置为空时，不挂载共享工具。
- 只有名单内、强制只读后为 `read` 的工具可见、可调用。写工具、名单外工具、上游新增工具、失去 `readOnlyHint` 的工具一律被拒，且不到达上游。
- 群共享运行不能联网，没有确认请求。私人任务路径和既有 MCP 所有者 gate 的行为不变（回归测试覆盖）。
- 撤销、修改名单、修改 URL 或认证方式、改绑以后，后续调用立即被拒。
- 调用超过上限返回 `budget_exceeded`，过长结果被截断。
- 新增需要确认，缩减不需要；CAS 冲突返回 409；校验错误码稳定；服务 `DELETE` 时报告 installation 引用；CLI 与 Console 等价。
- 执行器输入、日志、审计行中不出现上游凭据。
- 仓库默认验证（`bun test` 中受影响的套件、`bun run typecheck`）不出现退化。

## 9. 相对初稿删除的内容

| 初稿内容 | 删除理由 |
|---|---|
| 授权人与安装管理员两方确认、`accept` API | D1：授权人就是 installation 所有者，没有第二方。 |
| 五张新表（grants/sources/rules/runs/audit）和专用 HTTP 模块 | 配置只是 installation 的一个字段，运行就是一次前台运行，审计使用既有 MCP 审计行。 |
| 群查询专用 Runtime 模板、GroupQueryCoordinator、GroupCapabilityBroker | 共享只读会话已经满足“无个人能力”；MCP 代理就是 broker。 |
| a1/dws 委托 claim 与 CLI 操作适配器（初稿 P3/P4） | 自由 argv 不可证明只读；改动 `native-cli-host` 的用户一致性不变量风险大。改为“先做成 MCP 服务”（第 10 节）。 |
| 参数和资源级规则（resourceIds、字段过滤、项目别名解析） | D5：范围交给凭据，由上游强制。宿主侧过滤无法证明子资源归属。 |
| 群查询会话 key、ledger 新 outcome、outbox 再校验、群查询运行状态 | 前台运行不经过私人任务 ledger。 |
| 多级预算（每群、每发送者、每提供者并发）和 120 秒限时 | 保留每次运行调用上限和结果大小；并发沿用既有 `maxConcurrentInbox`，时限沿用 Agent 运行时限。 |
| `expiresAt`、suspended/expired 状态机 | 撤销即删除条目，失效由 fingerprint 和 guard 实时判定。需要定时失效时再加。 |

## 10. 后续（不在本期）

- **跨账号出借**：一个不是宿主的已绑定账号把自己的服务共享到他人机器人所在的群。需要宿主接纳，并在 grant 中记录出借人范围（`ownerAccountId = lender`）。挂载机制本身不变，增加的只是 installation 上的 `lenderAccountId` 和宿主接纳流程。
- **a1/dws 查询**：做成宿主侧只读 MCP 服务（固定操作、结构化参数、固定 argv），以宿主自己的认证运行，然后按本设计共享。不改个人运行不变量。
- **参数固定**：当上游缺少项目级凭据时，可以给单个工具增加“参数必须等于常量”的简单约束。只用于直接参数，不承诺子资源归属。
