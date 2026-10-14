# 群能力共享设计（群授权能力，第二次修订）

日期：2026-10-13，2026-10-14 第二次修订（含同日澄清）。状态：模式 A 的只读部分已实现（`8196ce5`），读写标注已实现（`71f7089`）。本次修订的实施计划见 `docs/superpowers/plans/2026-10-14-group-sharing-modes.md`。

## 0. 修订记录

- **第一次修订（2026-10-13）**：把初稿的跨账号委托体系收敛为“安装宿主把自己 MCP 范围内的只读工具共享给群”。
- **第二次修订（2026-10-14）**：
  1. 群共享 MCP 不再限于只读。每个工具标「读」或「写」，写工具每次调用都要发起人在群里确认，并有审计和额度。
  2. 新增并列模式「账号能力共享」（原称“群管理员”）。
- **同日澄清**：群共享的配置是 **operator 的职责**。operator 本身没有个人身份，所以由它在 installation 上**指定一个特定账号作为能力来源**，并从该账号已安装的插件（或该账号范围内的 MCP 工具）中多选共享给群。**不需要该账号本人登录确认**。

  为保证来源账号知情，并能随时撤回，本修订加入：来源账号可见、可一键撤回、全程审计。此前“管理员本人勾选插件”的设计作废。

## 1. 目标

每个钉钉群选择以下三种方式之一（**每个群只能选一种**）：

| 模式 | 谁配置 | 能力来源 | 能做什么 |
|---|---|---|---|
| 不共享（默认） | — | 成员本人 | 共享只读问答；个人操作走成员自己的私人任务 |
| A 选定 MCP 能力共享 | 宿主（平台安装为 operator） | 来源范围内的 MCP 服务凭据：平台范围，或 operator 指定的账号 X | 选定的 MCP 工具：读工具直接用，写工具逐次确认 |
| B 账号能力共享 | 宿主（平台安装为 operator） | operator 指定的账号 X 的插件凭据 | operator 从 X 已安装插件中选定的插件；群里的个人能力请求都以 X 的身份运行 |

两种模式下，群成员都无需注册或绑定。模式互斥，因为同一个群里有两套“默认身份”时，成员无法判断结果用的是谁的权限。

**账号自有安装**（宿主是普通账号，即其账号 worker 托管的连接和群）只能以宿主本人作为来源。账号 worker 不能代表别的账号。

## 2. 共同原则

| 编号 | 原则 |
|---|---|
| P1 | **一次运行只有一个权限来源**：模式 A 是来源范围的 MCP grant，模式 B 是来源账号，未共享时是成员本人。不同来源不在同一次运行中拼接。 |
| P2 | **配置权属于宿主**：平台安装由 operator 配置，账号安装由该账号本人配置。来源账号本人**不参与配置**，但**始终知情、可撤回**（第 4.4 节）。 |
| P3 | **结果属于本群**：共享运行的结果直接发到本群，不再因“含个人数据”改为私信。配置预览写明这一点。 |
| P4 | **全程可追溯**：每次配置变更都记录操作者（operator 或宿主账号）、来源账号和变更内容。每次使用都记录真实发起人（钉钉 sender）；来源账号在 Console 中能看到使用记录。 |
| P5 | **撤销即刻影响后续调用**：持久配置是唯一权威，每次调用或准入都重新读取。已公开的消息无法撤回。 |
| P6 | **复用既有路径**：模式 A 走共享只读会话（前台运行）加 MCP 挂载代理；模式 B 走私人任务（异步，ledger → coordinator → 个人运行）。 |

## 3. 模式 A：选定 MCP 能力共享

### 3.1 来源与共享单位

installation 上的 `shareSourceAccountId` 决定 MCP 范围：

- **`null`（默认）**：宿主范围。平台安装是平台 MCP 设置和凭据（operator 配置），账号安装是该账号的范围。
- **账号 X**（仅平台安装可设）：X 的租户 MCP 设置和凭据。平台进程的 mount host 用 `scopeOf(X)` 解析，不与平台范围混用。

宿主从来源范围的服务中多选服务，每个服务再多选工具。每个工具标「读」或「写」：

- `mcpToolTier({...config, readOnly: false}, tool)` 的结果为 `read` 时标「读」，为 `write` 时标「写」；为 `denied` 时不列出。
- 服务本身为 `readOnly: true` 时，它的写工具不可勾选。
- 条目为 `{ serverId, tools: [{ name, access }], fingerprint, confirmedAt }`。
- 更换来源账号会清空已选条目，因为同名服务属于另一个范围。

### 3.2 运行（沿用第一次修订，改动部分）

资格、挂载、guard、关闭联网、lease 关闭和 runtime scope 合并都与已实现的版本相同。改动如下：

- grant 的 restriction 由“强制只读”改为**逐工具声明访问级别**：`tools: Map<serverId, Map<tool, "read" | "write">>`。
  - 标「读」的工具若在当前目录中变成写工具（失去 `readOnlyHint`，或被加入 `confirm`），立即不可见，不会被当作读工具执行。
  - 标「写」的工具需要服务当前 `readOnly === false`，并且每次调用都必须确认。
- 新增每次运行的写调用上限：`maxWriteCalls = 4`，包含在总上限 16 之内。
- 运行指令列出“只读”和“写操作（需发起人在群里确认）”两组工具，写明拒绝或超时即失败、不得重试或绕过。
- 意图分类的 `shared_tools` 带上访问级别。能用共享工具完成的请求（含需确认的写）属于 `public_read`，即共享路径。

### 3.3 写工具的安全设计

**确认**

- 每次写调用都暂停，在群里发一条宿主文本。文本 @ 发起人，内容是：服务名、工具名、脱敏后的参数摘要（沿用 `summarizeMcpArguments`）、“使用 <宿主> 共享的账号执行”、确认码，以及“回复「@机器人 确认 CODE」执行、「@机器人 取消 CODE」拒绝，4 分钟内有效”。
- **只有同一发起人**（同一 connection、群、sender）的回复有效，其他成员的回复会被忽略并提示。
- 拒绝、超时、运行结束或撤销，都会让该次调用失败。
- 群里发全文，因为结果本来就公开在本群；也不能依赖私信，部分企业禁止机器人单聊（`chatbotId.notAllow.sendOTO`）。
- 确认没有“记住选择”，每次调用都单独确认。
- 宿主本人在群里发起时同样需要确认。确认针对的是模型的具体动作，不是身份。

**回复截获**

- 确认回复在 dispatcher `#dispatchClaimedInbox` 中、进入 per-sender 前台 lane 之前就被截获，否则会排在被阻塞的运行后面形成死锁。
- 截获条件：可信入口、群消息、@ 了机器人、人类触发、正文匹配 `parseMcpConfirmationReply`，并且该 sender 有待确认记录。命中后决定该记录，标记 inbox 完成，并回一条简短结果（“已确认，正在执行” / “已取消”），不占运行槽位。
- 码不属于该 sender 的待确认记录时，消息照常往下走，所以私人任务的「确认 CODE」流程不受影响。

**确认端口**

- 一个 dispatcher 进程只有一个 mount host。它的确认端口改为**进程级路由器**：按 `runRef`（即 inboxId）找到该运行登记的群上下文 `{installationId, conversation, senderId, hostLabel}`，创建记录（复用 `McpApprovals`，TTL 改为 240 秒，低于 Runtime 的 300 秒上限），再发出群提示。
- 没有登记的 `runRef` 一律拒绝。

**审计（持久）**

每次写调用的各个结果都写一行 registry 审计，action 为 `installation.shared_mcp.write`，entity 为 installation。

- 结果包括：`requested`、`approved`、`rejected`、`expired`、`ok`、`upstream_error`、`budget_exceeded`、`hourly_limit`。
- 字段包括：`senderId`、`serverId`、`tool`、`argsSummary`、`inboxId`。不含凭据和完整参数。
- 读调用仍按既有方式输出 stdout 审计行。
- Console 的会话编辑页显示最近 20 条写调用记录；CLI 用 `voxloom installation shared-mcp-audit --installation ID`。

**额度**

- 每次运行最多 4 次写调用。
- 每个 installation 每滚动 1 小时最多 20 次**获准**的写调用，按审计表计数（为该查询加索引）。超限时直接失败（`hourly_limit`），不发确认。
- 每次结果最多 32 KiB。

**共享确认**

- 新增服务或工具需要 `acknowledged` 包含 `"group_share"`。
- **新增任何写工具**还需要包含 `"group_share_write"`，预览单独列出写工具并写明“群内任何成员都可以发起这些写操作，每次需发起人确认，使用你的凭据执行”。
- 与 MCP 服务 `readOnly: false` 需要 `["write"]` 的方式一致。

## 4. 模式 B：账号能力共享

### 4.1 配置

宿主在 installation 上设置以下字段：

- `groupShareMode = "account"`；
- `shareSourceAccountId = X`：
  - 平台安装：从已启用账号中选，不要求 X 有钉钉绑定；
  - 账号安装：只能是本人。
- `sharedPluginIds = [...]`：从 X **当前已安装**的插件中多选，例如只选 a1。

保存前显示给 operator 的预览：

> 本群任何成员（含未绑定成员）@机器人提出需要个人能力的请求时，都会以账号「X」运行，并可使用 X 的插件「a1」执行它支持的任何操作（包括写入），与 X 本人在私人任务中能做的相同。结果公开在本群。X 会在其 Console 看到这项共享和每一次使用，并可随时撤回。

新增来源或新增插件时，必须带 `acknowledged: ["account_share"]`；只减少插件或关闭共享不需要确认。

生效条件：

- 模式为 `account`；
- X 已启用；
- 至少选了一个插件，并且选中的插件中至少有一个 X 仍已安装（运行时只使用仍已安装的那些）；
- installation 处于 active。

### 4.2 存储

所有字段都在 installation 上（宿主 registry，schema +1），跟随 installation 的 CAS 和改绑清理：

| 字段 | 说明 |
|---|---|
| `group_share_mode` | `none \| mcp \| account` |
| `share_source_account_id` | 两种模式共用；`mcp` 下为 null 表示宿主范围 |
| `shared_plugin_ids_json` | 只在 `account` 模式下使用 |
| `shared_mcp_json` | 只在 `mcp` 模式下使用 |

迁移：已有 `shared_mcp_json != '[]'` 的行设为 `mcp`，其余设为 `none`。改绑或解绑时，模式变为 `none`，来源和插件全部清空。

每次变更都写一行 registry 审计 `installation.group_sharing`，内容为 `{mode, sourceAccountId, pluginIds, by}`。`by` 是 `operator`、宿主账号 id，或者 `source_withdrawn`（第 4.4 节）。

### 4.3 运行

**路由**

- 共享只读问答照旧，不带个人凭据。
- `personal_operation` 进入私人任务路径。dispatcher 在 intake 中附带 `capabilitySource: { accountId: X, pluginIds, bindingEpoch }`，取自宿主侧的可信 installation，不是模型输出。
- 意图分类的 `sender_context` 改为来源账号共享插件的状态，经 root 进程的 `inspectSender` 解析。

**身份（coordinator，root 进程）**

intake 带 `capabilitySource` 时，先复核：

- 宿主是平台：重新读取平台 registry 中的该 installation，确认模式、来源、插件和 bindingEpoch 与 intake 一致，以当前值为准；
- 宿主是账号：`accountId` 必须等于 `hostAccountId`；
- X 已启用。

复核通过后，**运行账号 = X**，绑定成员和未绑定成员都一样，未绑定成员不再进入绑定等待。准入照常对 X 执行 `decideChannelAdmission`，包括个人执行权和跨账号 Agent 的操作者批准。不满足时，在群里回复稳定原因，例如“本群共享账号当前不能运行任务”。

**成员隔离**

- 会话 scope 的 `conversationId` 追加 `#member:<subjectId>`。
- `#liveTask`、追问、取消和「确认 CODE」都按 sender 匹配，成员只能接续自己的任务。

**委托运行（delegation）**

`admitChannelTask(X, …, { delegation: { kind: "account_share", requester, installationId, pluginIds } })`：

- 插件快照只含选中且仍已安装的插件。
- policy 只保留这些插件 provider 的动作，并**移除需要 Console 审批的写动作**（`caller_exact`），因为发起人无法在 X 的 Console 里审批。
- 不挂载 MCP，不准备个人知识，不提供 machines；不允许 agent_self 修改、计划任务和 agent_call 子任务（只读的 describe 除外）。
- 运行指令写明：“本轮以共享账号 X 的身份运行，发起人是 <成员>；只可使用共享插件 <列表>；结果公开在本群”。这段替代“使用共享 Agent 也不会切换到其所有者的账号”的说明。

**投递**

- 委托运行的结果视为本群公开（P3），全文发到本群。
- 问题也发到群里，并 @ 发起人。

**原生 CLI**

- 沿用 X 账号的 native bridge 规则和 provider claim 互斥。
- CLI 没有逐命令写确认，所以预览明确写“包括写入”。

**额度**

- 每个群同时最多 2 个委托任务，每个发起人同时 1 个（已有任务时作为追问处理）。
- X 账号原有的每用户并发和 provider 互斥照旧生效。

### 4.4 来源账号的知情、撤回与审计

**知情**

- X 的个人 Console 新增只读页「我的能力被共享到」，由 root 汇总平台 registry 中来源为 X 的 installation。每条显示：
  - 群名、Agent、模式；
  - 共享的插件或 MCP 工具（含读写标注）；
  - 最近一次由谁、在什么时间配置；
  - 最近使用记录：账号共享模式下是 X「我的任务」中的委托任务，MCP 模式下是写调用审计。
- 账号安装的来源只能是本人，本人在自己的会话编辑页里就能看到，所以不再单列。

**撤回**

- X 在该页点「撤回」后，root 立即把该 installation 的模式设为 `none` 并清空来源，写审计（`by: "source_withdrawn"`）。
- operator 在会话编辑页看到“已被来源账号撤回”，记录在审计中。
- operator 可以重新配置。设计不阻止这种做法，但每次变更都会再次出现在 X 的页面和审计中。

**自动失效**

以下情况会自动失效，无需任何人操作：

- X 被停用；
- X 卸载了插件，该插件不再可用；
- X 的 MCP 服务被删除，或 URL / 认证方式改变（fingerprint 失效）；
- installation 改绑。

**使用审计**

- 账号共享模式：任务归 X 所有，出现在 X 的「我的任务」中，标注发起人（显示名和 subjectId 后 4 位），任务 trace 记录插件调用。
- MCP 模式：写调用有持久审计；读调用输出 stdout 审计行。

## 5. 管理面

**API**（`/api/admin/v1`，宿主范围：operator 在 root，账号在 worker）

- `PUT installations/:id/group-sharing`
  - 请求体：`{ mode, sourceAccountId?, pluginIds?, expectedRevision, acknowledged? }`。
  - 校验：只允许 DingTalk 群。来源账号在平台安装下须已启用，在账号安装下须是本人。插件须是 X 已安装的。
  - 新增来源或插件时需要 `account_share`。
  - 错误码：`group_share_source_invalid`、`group_share_source_must_be_host`、`group_share_plugin_not_installed`、`group_share_direct_conversation`。
- `PUT installations/:id/shared-mcp`：已有接口，S5 格式；来源取 installation 的 `shareSourceAccountId`。
- `GET installations/:id/group-sharing/candidates`：平台安装返回已启用账号，以及每个账号已安装的插件和 MCP 服务摘要；账号安装只返回本人。
- `GET mcp/servers/:id/tools?source=<accountId>`：列出来源账号范围的工具，仅 operator 可用。
- `GET installations/:id/shared-mcp/audit`：MCP 写调用审计（S6）。

**来源账号的接口**（`/api/auth/v1`，root，cookie 会话）

- `GET capability-shares`：列出来源为本人的平台 installation。
- `POST capability-shares/:installationId/withdraw`：撤回。

**CLI**

- `voxloom installation group-sharing --installation ID --mode none|mcp|account [--source ACCOUNT_ID] [--plugins a1,dws] --expected-revision N [--ack]`
- `voxloom installation shared-mcp …`：已有命令，S5 格式。
- `voxloom installation shared-mcp-audit --installation ID [--json]`
- `voxloom my capability-shares list|withdraw --installation ID`

**Console**

- 会话编辑页「群共享」：
  - 选择模式：不共享 / 选定 MCP 能力 / 账号能力。
  - 平台安装可选择来源账号；MCP 模式下来源可选“平台”。
  - MCP 模式：服务和工具多选，每个工具标「读」或「写」；写工具需要二次确认；显示写调用记录。
  - 账号模式：多选来源账号已安装的插件，显示预览并确认。
  - 显示“已被来源账号撤回”等状态。
- 个人 Console 新增页面「我的能力被共享到」，可撤回。

## 6. 安全论证（增量）

| 威胁 | 处理 |
|---|---|
| operator 未经同意使用某账号的凭据 | 这是需求本身允许的：配置权属于 operator。为此保证 X 知情（专页列出全部共享和使用记录），X 可一键撤回且立即生效，每次配置都有审计（操作者、来源、内容）。预览提醒 operator，X 会看到这项共享。 |
| 账号 worker 伪造来源 | coordinator 复核：非平台宿主的来源只能是本人；平台宿主以 root 重新读取的 installation 为准。 |
| 提示注入诱导写操作 | 模式 A 的写调用要真实发起人逐次确认，并看到参数摘要，另有每次运行和每小时额度。模式 B 的插件写入没有逐次确认（CLI 无法分类），预览如实说明。X 和 operator 可通过审计发现异常并撤回。 |
| 其他成员替发起人确认或接续任务 | 确认和追问只匹配同一 sender，每个成员有独立会话。 |
| 群成员借此访问 X 的其他私人数据 | 委托运行不挂 MCP、个人知识、machines，不允许自修改、计划任务、子任务，只有选中的插件。 |
| 读工具悄悄变成写工具 | 访问级别逐次调用实时判定。 |
| 审批无法完成 | 委托运行移除需要 Console 审批的动作。 |
| 已公开的数据 | 无法撤回，预览写明。 |

## 7. 验收（增量）

**模式 A**

- 读写分别标注；勾选写工具需要两级确认；只读服务的写工具不可勾选。
- 写调用在群里提示，只有同一发起人能确认，确认回复不被前台 lane 阻塞。
- 额度和持久审计生效。
- 来源可选平台或账号 X，挂载解析到对应范围；更换来源会清空条目。

**模式 B**

- operator 设置来源和插件即生效，无需 X 登录。
- 账号安装只能以本人为来源；coordinator 拒绝伪造的来源。
- 群成员的个人能力请求都以 X 运行，只能用选中且仍已安装的插件；需审批的动作被移除；MCP、知识、machines、自修改、计划任务、子任务都不可用。
- 成员会话隔离；每群和每发起人的并发额度生效；结果发到群。
- X 的「我的任务」显示发起人。

**知情与撤回**

- X 在「我的能力被共享到」中能看到两种模式的共享；撤回后立即生效，写审计，operator 看到撤回状态。
- X 停用、卸载插件、改绑等情况会自动失效。

**通用**

- 模式互斥。
- 受影响的测试套件相对基线无退化；typecheck、`console:check` 和 compiled smoke 均通过。

## 8. 不在本期

- 原生 CLI 的逐命令写确认（需要 a1/dws 的结构化写操作清单）。
- 来源账号的主动推送通知（钉钉卡片或私信）。部分企业禁止机器人单聊；本期只做 Console 专页加审计。
- 账号共享模式下，成员显式切换回“用我自己的账号”。成员可以在单聊中使用本人能力。
