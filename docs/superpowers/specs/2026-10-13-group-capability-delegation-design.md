# 群能力共享设计（群授权能力，第二次修订）

日期：2026-10-13，2026-10-14 第二次修订。状态：模式 A 的只读部分已实现（`8196ce5`）；本次修订增加模式 A 的写工具和模式 B，实施计划见 `docs/superpowers/plans/2026-10-14-group-sharing-modes.md`。

## 0. 修订记录

- **第一次修订（2026-10-13）**：把初稿的跨账号委托体系收敛为“安装宿主把自己 MCP 范围内的只读工具共享给群”。
- **第二次修订（2026-10-14）**，按新需求作两项调整：
  1. 群共享 MCP 不再限于只读。每个工具标「读」或「写」，由宿主选择；写工具每次调用都要发起人在群里确认，并有审计和额度。
  2. 新增并列模式「群管理员」：为群指定一个已绑定账号作为管理员，群里的个人能力请求一律以管理员身份运行，只能使用管理员选定共享的插件（a1、dws、github 等，可多选）。

## 1. 目标

一个钉钉群按需要选择以下三种共享方式之一（**每个群只能选一种**）：

| 模式 | 适合 | 谁的凭据 | 能做什么 |
|---|---|---|---|
| 不共享（默认） | 现状 | 成员本人 | 共享只读问答；个人操作走成员自己的私人任务 |
| A 选定 MCP 能力共享 | 精确控制到工具 | 安装宿主的 MCP 服务凭据 | 宿主勾选的 MCP 工具：读工具直接用，写工具逐次确认 |
| B 群管理员能力共享 | 想省事，“这个群就用我的 a1” | 群管理员账号的插件凭据 | 管理员选定的插件；群里的个人能力请求都以管理员身份运行 |

两种模式下，群成员都无需注册或绑定 VoxLoom。模式互斥，是因为一个群里同时存在两套“默认身份”时，成员无法判断某个结果用的是谁的权限；单一模式让每次运行只有一个权限来源。

## 2. 共同原则

| 编号 | 原则 |
|---|---|
| P1 | **一次运行只有一个权限来源**：模式 A 是宿主的 MCP grant，模式 B 是管理员账号，未共享时是成员本人。不同来源不在同一次运行里拼接。 |
| P2 | **凭据所有者主动选择、主动确认**：模式 A 由宿主在自己的范围里勾选；模式 B 由宿主指定管理员，再由管理员本人选择要共享的插件。任何人都不能替别人共享凭据。 |
| P3 | **结果属于本群**：共享运行的结果直接发到本群，不再按“含个人数据”改为私信。共享时的预览写明“结果公开在本群”。 |
| P4 | **发起人始终可追溯**：真实发起人（钉钉 sender）贯穿确认、审计和投递；凭据所有者在 Console 中能看到每一次使用。 |
| P5 | **撤销即刻影响后续调用**：持久配置是唯一权威，每次调用或准入都重新读取，已公开的消息无法撤回。 |
| P6 | **复用既有路径**：模式 A 走共享只读会话（前台运行）加 MCP 挂载代理；模式 B 走私人任务（异步，ledger → coordinator → 个人运行）。都不新建执行器。 |

## 3. 模式 A：选定 MCP 能力共享

### 3.1 授权人与共享单位

授权人是**安装宿主**，即拥有该机器人连接、Agent 和群 installation 的账号（平台安装的宿主是操作者）。宿主从自己 MCP 范围的服务中多选服务，每个服务再多选工具。每个工具标「读」或「写」：

- `mcpToolTier({...config, readOnly: false}, tool)` 的结果为 `read` 时标「读」，为 `write` 时标「写」，为 `denied` 时不列出（被服务的 deny 或 allow 规则排除）。
- 服务本身是 `readOnly: true` 时，它的写工具显示但不可勾选，提示“该服务为只读，需先在「MCP 服务」中开启写入”。服务级写开关仍然是宿主的总闸。
- 保存的条目为 `{ serverId, tools: [{ name, access: "read" | "write" }], fingerprint, confirmedAt }`。旧格式里的字符串工具一律读作 `access: "read"`。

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

## 4. 模式 B：群管理员能力共享

### 4.1 角色与配置

- **宿主**（installation 所有者）指定一个**群管理员账号** `groupAdminAccountId`：
  - 平台安装：操作者可以从“在该机器人连接上有钉钉绑定的已启用账号”中选择，即“选他绑定的账号”；
  - 账号自有安装：只能指定宿主本人。账号 worker 不能代表别人，coordinator 会复核这一点。
- **管理员本人**在 Console「我管理的群」中看到指定给自己的群，从自己**已安装的插件**中多选要共享的（例如只选 a1）。预览写明：
  > 本群任何成员（含未绑定成员）@机器人提出需要个人能力的请求时，都会以你的账号运行，并可使用你选中的插件「a1」执行它支持的任何操作（包括写入），与你本人在私人任务中能做的相同。结果公开在本群。每次运行都会出现在你的「我的任务」中。

  确认后保存，并记录共享时的插件授权 generation。
- **生效条件**：installation 的模式为 `admin` 且 `groupAdminAccountId = X`，同时存在 X 本人对该 `(host, installation, bindingEpoch)` 的有效共享记录，X 的账号已启用，且至少选了一个插件。任一条件不满足，群里按“不共享”处理，并在 Console 显示原因。
- **撤销**：
  - 管理员随时移除插件或整份共享；
  - 宿主随时改换或清除管理员，也可以切换模式；
  - 改绑（bindingEpoch 变化）使原共享失效，需要管理员重新确认。

### 4.2 存储

| 数据 | 位置 | 理由 |
|---|---|---|
| `groupShareMode: "none" \| "mcp" \| "admin"`、`groupAdminAccountId` | installation（宿主 registry，schema +1） | 宿主的决定，跟随 installation 的 CAS 和改绑清理 |
| 管理员的插件选择 `group_admin_shares(host_account_id, installation_id, binding_epoch, admin_user_id, plugin_ids_json, confirmed_at, revision)` | 平台控制库 `control/personal-tools.sqlite`（root 进程） | 管理员对自己凭据的同意，只能由管理员本人的登录会话写入，宿主无法伪造 |

迁移：已有 `sharedMcp` 非空的 installation，模式设为 `mcp`，其余设为 `none`。

### 4.3 运行

- **路由**：模式 B 的群里，共享只读问答照旧，不带个人凭据。`personal_operation` 请求进入私人任务路径。dispatcher 在 intake 中附带 `groupAdmin: { accountId, bindingEpoch }`，它来自宿主侧的可信 installation，不是模型输出。意图分类的 `sender_context` 改为管理员共享的插件服务状态，经 `inspectSender`（root 进程）解析。
- **身份**（coordinator）：
  - intake 带有 `groupAdmin` 且生效条件成立时，**运行账号 = 管理员**，绑定和未绑定成员都一样；未绑定成员不再进入绑定等待。
  - 宿主不是平台时，`groupAdmin.accountId` 必须等于 `hostAccountId`。
  - 准入照常对管理员执行 `decideChannelAdmission`，包括个人执行白名单或 `bound_users`，以及跨账号 Agent 的操作者批准。管理员没有个人执行权时，群里回复稳定原因，例如“群管理员的账号当前不能运行任务”。
- **成员隔离**：会话 scope 的 `conversationId` 追加 `#member:<subjectId>`，每个成员在管理员账号下有独立会话。`#liveTask`、追问、取消、「确认 CODE」继续按 sender 匹配，所以成员只能接续自己的任务。
- **委托运行（delegation）**：`admitChannelTask` 带 `delegation: { kind: "group_admin", requester, installationId, pluginIds }`，service 据此：
  - 插件快照 `capture(requestId, admin, { pluginIds })` 只包含选中的插件；policy 只保留这些插件 provider 的动作，并**移除需要 Console 审批的写动作**（`caller_exact`，例如 `dws.todo.self.create`），因为发起人无法在管理员的 Console 里审批；
  - 不挂载 MCP、不准备个人知识、不提供 machines，不允许 agent_self 修改、计划任务和 agent_call 子任务，只读的 describe 除外；
  - 指令改用群管理员的说明：“本轮以群管理员 <名> 的账号运行，发起人是 <成员>；只可使用共享插件 <列表>；结果公开在本群”。它取代“使用共享 Agent 也不会切换到其所有者的账号”那段文本。
- **投递**：委托运行的结果视为本群公开（P3），全文发到本群，不做私信改投。需要发起人回答的问题也在群里 @ 发起人。
- **原生 CLI**：沿用管理员账号的 native bridge 规则，包括单用户 pin 或 `VOXLOOM_NATIVE_CLI_MULTI_USER`，以及 provider claim 互斥。CLI 没有逐命令写确认（现状如此，argv 无法可靠分类），所以预览明确说“包括写入”。管理员通过「我的任务」审计每一次运行，并可随时撤销。
- **额度**：每个群同时最多 2 个委托任务，每个发起人同时 1 个（已有任务时作为追问处理）。超出时回复“本群共享任务较多，请稍后再试”。管理员账号原有的每用户并发和 provider 互斥照旧生效。
- **审计**：任务归管理员所有，出现在管理员的「我的任务」中，并标注发起人（显示名和 subjectId 的后 4 位）；任务 trace 记录插件调用。

## 5. 管理面

**API**

| 接口 | 说明 |
|---|---|
| `PUT /api/admin/v1/installations/:id/shared-mcp` | 请求体 `{ servers: [{ serverId, tools: [{ name, access }] }], expectedRevision, acknowledged? }`；`tools` 也接受字符串数组（视为读）。新增写工具需要 `group_share_write` |
| `GET /api/admin/v1/mcp/servers/:id/tools` | 每个工具增加 `share: "read" \| "write" \| "denied"` |
| `PUT /api/admin/v1/installations/:id/group-sharing` | 请求体 `{ mode, adminAccountId?, expectedRevision }`，宿主专用。设为 `admin` 时校验账号（平台安装：已启用、在该连接 clientId 上有钉钉绑定；账号安装：必须是本人）。设为 `mcp` 不会清除 sharedMcp 配置，但只有在 `mcp` 模式下才生效 |
| `GET /api/admin/v1/installations/:id/shared-mcp/audit` | 最近写调用记录 |
| `GET /api/auth/v1/group-admin-shares` | 登录用户被指定管理的群（root 进程汇总平台 registry 和本人 tenant registry），附各群当前共享的插件和状态 |
| `PUT /api/auth/v1/group-admin-shares/:hostAccountId/:installationId` | 请求体 `{ pluginIds, expectedRevision?, acknowledged: ["group_admin_share"] }`，只能由被指定的管理员本人调用；`pluginIds` 必须是本人已安装的插件。空数组表示撤销 |

**CLI**

- `voxloom installation shared-mcp … --servers '[{"serverId":"x","tools":[{"name":"t","access":"write"}]}]' [--ack] [--ack-write]`
- `voxloom installation group-sharing --installation ID --mode none|mcp|admin [--admin ACCOUNT_ID] --expected-revision N`
- `voxloom installation shared-mcp-audit --installation ID [--json]`
- `voxloom my group-admin list|share --host H --installation I --plugins a1,dws --ack|revoke --host H --installation I`

**Console**

- 会话编辑页的「群共享」区块：先选模式（不共享 / 选定 MCP 能力 / 群管理员能力）。
  - MCP 模式：服务和工具多选，每个工具后标「读」或「写」；写工具需要额外勾选「我已了解写操作风险」；显示最近写调用记录。
  - 管理员模式：从候选账号中选择管理员，显示管理员是否已确认、共享了哪些插件。
- 个人 Console 新增「我管理的群」：列出群、宿主和状态，多选本人的插件，阅读预览后确认，可随时撤销。

## 6. 安全论证（增量）

| 威胁 | 处理 |
|---|---|
| 提示注入诱导写操作 | 每次写调用都要真实发起人确认，并看到具体参数摘要；同时有每次运行和每小时的额度。 |
| 其他成员替发起人确认 | 确认只匹配同一 sender，截获逻辑校验可信入口和人类触发。 |
| 读工具悄悄变成写工具 | 访问级别逐次调用实时判定，标「读」的工具一旦变成写就不可见。 |
| 宿主替别人共享凭据 | 模式 B 的插件选择只能由管理员本人的登录会话写入，宿主只能“指定人选”。 |
| 账号 worker 伪造管理员 | coordinator 复核：非平台宿主只能指定本人。 |
| 管理员凭据被群成员用于管理员的私人数据 | 委托运行不挂 MCP、个人知识、machines，也不允许自修改、计划任务和子任务，只有选中的插件。插件本身能读到的数据就是管理员同意共享的范围。 |
| 成员之间串话 | 每个成员有独立会话 scope，追问和取消按 sender 匹配。 |
| 审批无法完成 | 委托运行移除需要 Console 审批的动作；模式 A 的写确认在群内完成。 |
| 已公开的数据 | 无法撤回，预览写明。 |

## 7. 验收（增量）

**模式 A 写工具**

- 读和写分别标注；勾选写工具需要两级确认；只读服务的写工具不可勾选。
- 写调用在群里提示，只有同一发起人的确认有效；确认后到达上游，拒绝、超时或运行结束时不到达。
- 确认回复不会被前台 lane 阻塞，测试证明存在待确认时同一 sender 的回复会被即时处理。
- 每次运行 4 次、每小时 20 次的额度生效；各结果都有持久审计；读工具变成写后不可调用。
- 私人任务的 MCP 确认流程不受影响。

**模式 B**

- 宿主指定、管理员确认、两边任一撤销后立即失效；改绑后失效；账号安装只能指定本人。
- 未绑定和已绑定成员的个人能力请求都以管理员身份运行，只能使用选中插件，未选插件的动作和 skill 不出现。
- MCP、个人知识、machines、自修改、计划任务、子任务均不可用；需审批的动作被移除。
- 结果发到群；成员会话隔离，他人无法接续；每群和每发起人的并发额度生效。
- 管理员的「我的任务」显示发起人。
- 模式互斥：模式 B 下 sharedMcp 不挂载；模式 A 下 intake 不带 groupAdmin。

**通用**

- 受影响套件与基线相比没有退化，typecheck 通过，`console:check` 通过，编译后的 smoke 测试通过。

## 8. 不在本期

- 跨账号出借 MCP（模式 A 的服务来自非宿主账号）。
- 原生 CLI 的逐命令写确认。需要 a1/dws 的结构化写操作清单后，才能可靠地区分读写。
- 模式 B 下成员显式切换回“用我自己的账号”。成员可在单聊中使用本人能力。
