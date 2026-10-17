# VoxLoom 做减法：按两条主线重审概念、页面、配置与流程

日期：2026-10-17 · 基线：origin/main `1979495` · 性质：分析与设计，不含实现

## 0. 结论摘要

VoxLoom 当前支撑 6 种渠道、11 种运行类型、3 种群共享模式、2 种任务准入模式、12 个会话开关、16 个 settings 键、约 26 个个人 Console 页面、45 个 CLI 命令组。回到第一性原理，产品只需要做好两件事：

1. **群聊·共享身份**：共享人把自己的 Skill / MCP / 工作帐号（a1 等）借给群；任何人 @Agent 就能用这些能力 + 联网完成只读工作并在群里回复；**写操作必须用发起人自己的身份**；未注册的发起人由 Agent 主动私聊，一步步完成注册和绑定。
2. **私聊·本人身份**：用户私聊 Agent，用自己的能力和身份干活。

对照这两条主线，当前最大的三个偏差是：

- **注册和绑定是两件事、两个地方**。注册在 Console（用户名+密码），绑定在 Console 生成 `vlb_` 码再去私聊机器人。而钉钉企业身份（`corpId + staffId`，来自受信连接）本身就是比密码更强的身份证明。**建议把「钉钉身份」直接当作帐号**：首次私聊即建号，注册与绑定合并为零步骤；密码变成可选项，Console 登录改用机器人私聊里发的一次性链接。
- **群聊里写操作在三种模式下三种结局**。`none` 走本人身份；`mcp` 用共享人身份写（需「确认 CODE」）；`account` 直接禁写且禁止提示注册（`service.ts:744`）。这与「写必须本人」矛盾。**建议收敛为一种语义：读用共享人，写用本人**。模式字段退化为「有没有共享来源」。
- **大量能力与两条主线无关**，但占据个人导航、settings、CLI 和运行时分支：飞书 / PZone / chat / board 渠道、A2A、QCA 远程 Agent、协作团队、主动广播、会话推送计划、执行机器 / 运维任务、代码仓库绑定、Dream 覆盖、Agent 版本钉住等。建议分三档：**删除**（已死代码）、**合并**（重复概念）、**藏到 operator**（有人用但不属于主线）。

本文第 5 节是重点：私聊里用对话完成注册与绑定的完整流程、消息脚本、状态机和安全分析。第 8 节列出需要拍板的 8 个决策。

## 1. 第一性原理：两条主线各自需要什么

| | 群聊·共享身份 | 私聊·本人身份 |
|---|---|---|
| 触发 | 群里 @Agent | 私聊机器人 |
| 身份·读 | 共享人（operator 指定的来源帐号）的 Skill / MCP / 插件 + Agent 自带知识库 + 联网 | 本人 |
| 身份·写 | **发起人本人**（未注册则先注册） | 本人 |
| 结果 | 群里回复；涉及本人私密数据的部分私信 | 私聊回复 |
| 前置条件 | 群已绑定 Agent；operator 配好共享来源 | 发起人已是帐号（≈ 已被机器人认识） |
| 配置方 | operator（绑定 Agent、共享来源、联网开关） | 用户自己（工作帐号、MCP、Skill） |

由此推出的不变量，后面的删减都以它们为准：

- I1 **一个钉钉企业身份 = 一个 VoxLoom 帐号**。帐号不需要先于身份存在。
- I2 **写操作的 principal 永远是发起人本人**；共享人身份只出现在只读调用里。
- I3 **用户在钉钉里能完成的事，不要求他打开 Console**；Console 是可选的管理台，不是必经之路。
- I4 **群里只出现群能看的内容**；需要本人身份的交互（授权、确认、私密结果）一律私信。
- I5 **operator 配置群，用户配置自己**；两类配置不混在同一页。

## 2. 现状盘点（压缩版）

### 2.1 注册与绑定的现状路径

| 步骤 | 今天 | 代码 |
|---|---|---|
| 注册 | Console 或 Workbench 注册页，用户名 + ≥10 位密码；邀请码已废弃但表、API、schema 字段仍在 | `src/accounts/http.ts:162-205`，`store.ts:525-561`（`register()` 注释 "registration no longer uses invitations"），`admin-api.ts:89-151` 邀请 API 仍可用但不拦任何事 |
| 建号后 | `app_users` + `account_channel_task_permissions(enabled=1)` + 14 天会话；`afterRegister` 只建 `users/<id>/{home,tmp,projects}` 和 settings.json | `store.ts:555`，`tenant-layout.ts:56-88` |
| 绑定钉钉 | 「我的账号」生成 `vlb_` 码（10 分钟有效，30 秒冷却）→ 私聊机器人发「绑定 vlb_…」→ 机器人回「绑定成功」（b4ba7ee 起一步完成） | `dingtalk-bindings.ts`（`issue/complete`），`adapter.ts:645-731 #acceptBindingFrame` |
| 群里撞到未绑定用户 | 分类为 `personal_operation` → 访客问答（无工具）→ 若 `authenticationRequired` 则 **park 15 分钟**，私信 `buildRegistrationGuide`（仅 staff），群里发回执 | `channel-coordinator.ts:250-261 #park`，`registration-help.ts:29-43` |
| 残留 | `buildRegistrationGuide` 第 4 步仍说「回到 Console …点击确认绑定。发送指令本身还没有完成绑定」；`PENDING_BINDING_TEXT`、`sender_unbound` 无人引用；Console `confirm/cancel` 路由仍在 | `registration-help.ts:29-43`，`channel-messages.ts:26,52`，`http.ts:211+` |
| 绑定工作帐号（a1） | Console「我的账号」→ 插件市场 → 连接 → `authSession` 返回 `a1_callback.authorizationUrl` → 浏览器带 Console 会话 cookie 走 OAuth 回调 | `http-contract.ts:21,307`，`personal-tools/http.ts:473` |

结论：b4ba7ee 已把绑定做成机器人侧一步完成，但注册仍必须在网页，且绑定码仍必须在网页生成——**用户为了在钉钉里用机器人，要先离开钉钉两次**。

### 2.2 群聊 @ 的现状路径（`dispatcher.ts #processInbox :670`）

```
发现/安装 → trustedChannel → [account 模式短路 → #handlePrivateTaskInbox 作为来源帐号]
         → inspectSender → sharedEntries(mcp 模式) → classifyChannelIntent
         → public_read / shared_operation → 前台只读运行（requestedCapabilities:["read"]，共享人或 host 身份）
         → personal_operation → #handlePrivateTaskInbox → ledger → coordinator #handle
              → 未绑定: guestAnswer → park/guestReply
              → 已绑定: decideChannelAdmission(allowlist | bound_users) → 本人身份运行
         → unavailable → channel_intent_unavailable
```

写操作在三种模式下的结局（探查结论）：

| 模式 | 未注册成员要写 | 已注册成员要写 |
|---|---|---|
| `none` | 访客问答 + park + 私信注册指南（仅 staff 且可私信） | 本人身份；个人 MCP 写需私信「确认 CODE」 |
| `mcp` | 共享工具覆盖：以**共享人身份**写，群里「确认 CODE」；未覆盖：同 `none` | 同左 |
| `account` | `delegatedPolicy` 删掉所有 `caller_exact` 动作 → **不能写、且指令禁止提示注册** | 同左（发起人身份被忽略，requester.accountId=null） |

### 2.3 概念 / 页面 / 配置 / 子系统的规模

| 维度 | 数量 | 其中与两条主线直接相关 |
|---|---|---|
| 渠道 provider | 6（dingtalk 3489 行, workbench 4298, feishu 1702, pzone 1101, chat 657, board 148） | dingtalk（workbench 作为 Console 内置聊天可留） |
| 运行类型 | 11（前台会话、私有任务、coding 任务、routine、个人 schedule、Dream、A2A、QCA、agent_call、team、ops/announcement） | 前台会话、私有任务（+ coding 作为私有任务的一种执行器） |
| 会话安装开关 | 12（`domain.ts:550-577`） | 4（webAccessEnabled、共享来源、共享项、replyMode） |
| settings 键 | 16（`config/settings.ts`） | 5（mcpServers、skillSourceHosts、webAccessEnabled、channelTaskAccess、maxConcurrentInbox） |
| Agent 字段 | 25+ | 约 12 |
| 个人 Console 页面 | 26（含 6 个 hidden 的 ops 页） | 10 |
| CLI 命令组 | 45 | 约 15 |
| 群共享模式 | 3 + skill grants | 1 |
| 任务准入模式 | 2（allowlist / bound_users） | 1 |

## 3. 问题清单（按严重度）

**P0 — 直接挡住主线**

1. **注册必须在网页**。`register()` 只接受用户名+密码；钉钉身份不能建号（`store.ts:556,584` 是唯二的建会话入口）。群里未注册成员被 @ 后，机器人只能给一份 5 步网页指南，15 分钟后作废。
2. **account 共享模式下不能写也不能提示注册**（`service.ts:483 delegatedPolicy`，`:744` 指令「不要要求群成员注册、绑定个人账号」）。这是「群聊·共享身份」主线上唯一一个不可能完成的分支。
3. **`mcp` 共享模式允许以共享人身份写**（`maxWriteCalls:4, maxHighCalls:2`，群内「确认 CODE」）。与 I2 冲突：发起人的确认不能替代发起人的身份。
4. **三份注册文案与 b4ba7ee 后的事实不一致**（`registration-help.ts:29-43` 第 4 步、`buildRegistrationGroupReply`、`channel-messages.ts:26,52`）。用户会被要求去 Console 确认一个已经完成的绑定。

**P1 — 让主线变复杂、变慢**

5. **联网需要两个开关都开**：settings `webAccessEnabled`（默认 false，改了要重启）和 installation `webAccessEnabled`（`app.ts:810`, `runtime-host.ts:2185,2662`, `dispatcher.ts:1538`）。群聊主线要求「Agent 能联网」，这应该是默认而不是双开关。
6. **意图分类是一次额外的模型调用且失败即拒绝**（`channel-intent.ts:24,49-50`：解析失败 → `personal_operation` 或 `unavailable`）。在「读用共享人、写用本人」的统一语义下，不再需要事先分类——运行时按工具的读/写级别选身份即可。
7. **准入有两套（allowlist / bound_users）、三层来源**（DB 行 → `channelTaskUsers` → 7 道 bound_users 闸门）。b4ba7ee 后新帐号默认 DB 行 enabled，allowlist 实际上等于「所有注册用户」。
8. **群共享模式三选一 + skill grants 四种配置面**（`groupShareMode`, `sharedMcp[]`, `sharedPluginIds`, `CapabilityGrant`），同一件事（共享人借能力给群）分散在 installation 字段和 grant store 两处。
9. **私聊会话也要先有 installation**（`registry.ts:5047-5075` 用 `connection.defaultAgentId` 自动安装），私聊主线本应只依赖「连接默认 Agent」。

**P2 — 与主线无关却占据界面和心智**

10. 个人导航下的「执行机器」「代码仓库」「协作团队」「定时任务」以及 6 个 hidden ops 页（任务看板、运行记录、诊断、推送计划、主动广播、概览）。
11. settings 里的 `codingBriefTimeoutMs`、`codingBriefSettlementMarginMs`、`personalRunEventStreaming`（无 UI）、`knowledgeSources`（legacy）、`skillRoots`（只 CLI）、`localExecution`、`agentCallLimits`。
12. installation 里的 `codingWorkspaceId`（legacy）、`knowloomKb`（v13 起休眠）、`agentRevisionPolicy/pinnedAgentRevision`、`dreamTimeOverride`、`taskMode`（钉钉路径忽略）。
13. Agent 定义里的 `kind: qca|a2a`、`a2a*`、`qca*`、`pzoneAccess`、`serviceProfile`、`codingExecutionMode`、`memoryModelId`、`discloseCodePaths`。
14. 已死代码：邀请码表与 API、`isPublicReadIntent`（无引用）、`PENDING_BINDING_TEXT`、`sender_unbound`、Console 绑定 `confirm/cancel` 路由、`needsPersonalCapability` 残余。
15. 4 个非钉钉渠道适配器共 3608 行，各自有 discovery/hint 分支（pzone）、push-intent/isolation 分支（chat）。

## 4. 删减、合并、隐藏建议

**档位含义**：删 = 从代码里移除（含表/路由/CLI）；合 = 两个概念并成一个；藏 = 保留实现，从个人 Console 和 `my` CLI 移到 operator（或仅 CLI / 环境变量）。

### 4.1 身份与准入

| 项目 | 动作 | 理由 | 风险 |
|---|---|---|---|
| 邀请码（表、`/api/admin/v1/invitations`、`registerSchema.invitationCode`、Console 文案） | 删 | 2ff15d9 起不拦任何事 | 无 |
| `vlb_` 绑定码 + Console 绑定面板 + `confirm/cancel` 路由 | 合 → 删 | 钉钉身份即帐号后不再需要「把网页帐号绑到钉钉」；保留反向：已有密码帐号想关联钉钉时，由机器人私聊发起（§5.6） | 老用户习惯；分片期间双轨 |
| `channelTaskAccess: allowlist \| bound_users`、`channelTaskUsers` | 合 → 一个布尔 `任务权限`（DB 行已存在） | allowlist 已被 DB 行取代；bound_users 的 7 道闸门属于「多用户隔离」部署形态，是 operator 的事 | bound_users 若还在用，改为 operator 级 `isolation` 配置而非准入模式（D5） |
| `localExecution` | 藏 → operator 隔离配置 | 同上 | — |
| `TaskModeApprovals` | 删 | 仅 bound_users + 跨帐号 Agent 需要；主线下群 Agent 由 operator 装、运行身份是本人，不需要再审批 | 若保留 bound_users 则保留 |
| 用户名 / 密码 | 变可选 | I1、I3；Console 登录改为机器人发一次性链接（§5.5） | 需要 magic link 的安全模型（D7） |

### 4.2 群共享

| 项目 | 动作 | 理由 | 风险 |
|---|---|---|---|
| `groupShareMode none\|mcp\|account` | 合 → `shareSource: {accountId, pluginIds, mcp[], skills[]} \| null` | 一种语义：有来源就把来源的只读能力挂进群 | 迁移现有 installation（`mcp` 模式的 `sharedMcp` 并入；`account` 模式等价） |
| 共享 MCP 的 `write/high` 级别与群内「确认 CODE」（`shared-mcp-confirm.ts`，`mount-server.ts` 的 `maxWriteCalls/maxHighCalls`） | 删（D2） | I2：写必须本人身份 | 刚在 P1 交付；若 operator 确有「群共用一个写工具」的场景则改为显式例外 |
| `classifyChannelIntent` 及 `channel_intent_unavailable` | 删 | 运行时按工具级别选身份（§6），不需要事前分类 | 失去「只读请求不建私有任务」的省资源效果——用「本人无需写则不触发注册」替代 |
| 前台 `:public-read` 运行 vs 私有任务两条执行路径 | 合 → 一条群运行 | 两条路径各自挂 Skill/KB/MCP/web，分叉 7 处 | 最大的一片重构 |
| `#handleShared` / `sharedPlan` / `delegatedPolicy` | 删（并入统一群运行） | 来源身份只做只读挂载后，不再有「以来源身份跑整任务」 | 同上 |
| skill grants（G2 store） | 保留，作为 `shareSource.skills` 的存储 | 已是统一 grant；MCP/插件共享也可迁入（G2 原规划） | — |
| 「共享给群」页（`#shares`）| 保留并简化为「我被借给了哪些群 / 撤回」 | I4 的知情与撤回 | — |

### 4.3 会话安装与 settings

| 项目 | 动作 | 理由 |
|---|---|---|
| installation `webAccessEnabled` + settings `webAccessEnabled` | 合 → 一个 operator 级开关，默认开（D6） | 主线要求联网 |
| `taskMode` | 删（钉钉忽略；workbench 直接用私有任务） | 只剩一条路径 |
| `codingWorkspaceId`、`knowloomKb` | 删 | legacy / 休眠 |
| `agentRevisionPolicy`、`pinnedAgentRevision` | 藏 → operator | 群默认 follow_latest |
| `dreamTimeOverride`、memory stewards | 藏 → operator「群知识」 | — |
| `repositoryBindings` | 藏 → operator | coding 在私聊主线里是「本人任务的一种执行方式」，群绑仓库是 operator 配置 |
| `codingBrief*`、`agentCallLimits`、`maxConcurrentInbox` | 藏 → operator / 环境变量 | 平台参数 |
| `personalRunEventStreaming` | 删（无 UI，常开） | — |
| `knowledgeSources` | 删（已迁 mcpServers） | — |
| `skillRoots` | 藏 → operator Skill 库 | 已无个人 UI |
| `integrations`（QCA/Exa/Brave） | QCA 藏到 operator；Exa/Brave 留在设置「联网」 | QCA 是远程执行器 |

### 4.4 个人导航（目标）

```
首页                 对话 + 需要你处理
Agents               列表 / 编辑 / 助手
个人资源             工作帐号 · MCP · Skill · 知识库
会话                 我的私聊 / 我所在的群（只读：绑了谁、共享了谁）
共享给群             我被借出去的能力 / 撤回
我的账号（头像菜单） 钉钉身份 · 设置密码(可选) · 联网搜索 key · 模型
```

移到 operator：执行机器、代码仓库、协作团队、定时任务（个人 schedule 并入「我的任务」）、任务看板/运行记录/诊断/推送计划/主动广播、入站连接、推送机器人、平台帐号/用户组/共享资源。

### 4.5 子系统

| 子系统 | 动作 | 说明 |
|---|---|---|
| feishu / pzone / chat / board 适配器（3608 行） | 藏 → 编译期开关或独立包（D4） | 不删代码，但从默认 binary 的路由、Console、CLI 中拿掉 |
| A2A（inbound/outbound ~1950 行）、QCA 远程 Agent、`kind: a2a\|qca` | 藏 → operator Agent 编辑器高级区（D4） | 个人 Agent 只有 `local` |
| 协作团队、announcements、routines、ops/execution targets | 藏 → operator | 保留 CLI |
| Dream | 保留但不暴露 UI | 自动运行 |
| 邀请码、`isPublicReadIntent`、死文案、Console 绑定路由 | 删 | — |

## 5. 重点：在私聊里用对话完成注册和绑定

### 5.1 设计原则

- **零步注册**：受信连接送来的 `staff` 身份（`clientId + corpId + staffId`）就是身份证明。首次与机器人产生需要本人身份的交互时，自动建号。不问用户名、不设密码。
- **按需绑定**：「绑定」不再指「把钉钉绑到帐号」（已自动），而是指**连接工作帐号**（a1 等）。只在任务需要某个工作帐号时才引导，引导在私聊里完成，浏览器只在 OAuth 那一跳出现。
- **群里只留回执**：群里出现的永远是「我已私信你」；所有引导、授权链接、确认码都在私聊。
- **请求不丢**：群里触发的请求 park 在 ledger（现有机制），注册/绑定完成后自动续跑，TTL 从 15 分钟放宽到 30 分钟。
- **Console 可选**：任何一步都能用「打开管理台」链接跳到 Console，但不是必需。

### 5.2 身份模型变化

| 今天 | 建议 |
|---|---|
| `app_users(username, password_hash NOT NULL)` | `password_hash` 可空；新增 `origin: console \| dingtalk`；`username` 默认 `dt_<corpId 前 6>_<staffId>`，可改 |
| `dingtalk_bindings` 由 `vlb_` 挑战产生 | 同一张表，新增产生方式 `auto`（受信连接 + staff 身份首次私聊建号时直接写入 confirmed） |
| 会话只由 `register/login` 产生 | 新增 `login_links`（一次性，10 分钟，绑定 userId + 发出它的 dingtalk 身份，使用后作废） |
| 任务权限 DB 行注册即 enabled | 不变 |

身份键不变（`(client_id, corp_id, subject_kind, subject_id)` 唯一），因此：

- 同一 staff 已通过 `vlb_` 绑定到密码帐号 → `resolve()` 直接命中，不会重复建号。
- `open` 主体（非企业用户）→ **不自动建号**，回「本机器人只服务本企业成员」。
- 同一 staff 在两个连接（不同 clientId）→ 两条 binding 指向同一帐号：第二个连接首次私聊时先按 `corpId + staffId` 找已有帐号再建 binding（需要一次「跨连接匹配」规则，D1 附带决策）。

### 5.3 状态机（每个钉钉身份一份）

```
unknown ──首次需要本人身份──▶ registering ──自动建号+写 binding──▶ registered
registered ──任务需要工作帐号 X──▶ connecting(X) ──OAuth 回调成功──▶ registered(+X)
registered ──「登录」/需要打开 Console──▶ 发一次性链接（不改变状态）
任意状态 ──「注销」──▶ 禁用帐号（operator 可恢复）
```

`registering` 实际上是同步的一步，保留为状态只是为了在日志和 trace 里可见（`channel_registration.auto`）。

### 5.4 对话脚本

**场景 A：群里 @，发起人未注册，任务需要写**

群内（不变的回执，去掉「核对本人身份并完成确认」）：
> @张三 这件事需要用你自己的身份来做。我已经私聊你了，请在私聊里完成后我会继续处理这条请求（30 分钟内有效）。

私聊（第 1 条，卡片）：
> 你好，我是 <Agent 名>。你在「<群名>」里让我「<请求摘要 ≤40 字>」，这需要用你自己的身份执行。
> 我已经根据你的钉钉企业身份为你创建了 VoxLoom 帐号（无需设置密码）。
> 接下来需要连接你的工作帐号 **a1**：点下面的按钮，在浏览器里登录一次即可。
> [连接 a1]　[先不用，只回答]　[打开管理台]

- 「连接 a1」= 一次性登录链接，落地后自动创建 `authSession(a1)` 并 302 到 `authorizationUrl`；回调页只有一句「已连接，回钉钉继续」。
- 「先不用，只回答」= 用共享人身份只读完成，并在群里回复只读结果。
- 工作帐号连接成功 → 私聊第 2 条：「a1 已连接，正在继续处理「<群名>」里的请求。」→ parked 请求续跑。

**场景 B：群里 @，发起人未注册，任务只需读**

不触发注册。以共享来源只读完成，群里直接回复。（这是对现状 `account` 模式行为的保留。）

**场景 C：用户第一次私聊机器人**

> 你好，我是 <Agent 名>。我已经认出你的钉钉企业身份并为你创建了 VoxLoom 帐号，现在可以直接给我派任务。
> 需要我用你的工作帐号（a1 / GitHub / DWS）做事时，我会在这里发连接链接；你也可以随时说「连接 a1」。说「打开管理台」可以进 Console。

然后正常处理这条消息。

**场景 D：私聊里任务需要尚未连接的工作帐号**

> 这一步需要用你的 a1 帐号。[连接 a1]　连接后我会接着做。

（当前 `approvalNeededText` 把人赶去 Console「我的任务」，改为私聊内闭环。）

**场景 E：「登录」/「打开管理台」**

> 这是你的管理台登录链接（10 分钟内有效，只能用一次，请勿转发）：<link>
> 如需长期用密码登录，可在管理台「我的账号」里设置密码。

**场景 F：open 主体 / 非本企业**

> 本机器人只服务本企业成员，无法为你创建帐号。你仍可以在群里向我提问。

**场景 G：机器人无法私信（无卡片模板 / `chatbotId.notAllow.sendOTO`）**

群内：
> @张三 这件事需要用你自己的身份来做。请主动私聊我（点我的头像），我会在私聊里引导你完成。

私聊一到即进入场景 C/A 的脚本，并续跑 parked 请求。

### 5.5 一次性登录链接（magic link）

- 形式：`https://<console>/login/link/<token>`，token 32 字节随机，仅存 digest；记录 `userId, dingtalkIdentity, purpose(login | connect:a1), expiresAt, usedAt`。
- 发放：只经机器人私聊卡片发给 `staff` 身份；每身份 30 秒冷却；10 分钟有效；一次使用。
- 落地：校验 → 建 14 天 Console 会话（与密码登录同一 `#createSession`）→ 若 `purpose=connect:a1` 则立刻 `authSession` 并跳转 OAuth。
- 防转发：使用时记录 UA/IP；同一 token 二次使用 → 401 并私聊提醒「有人尝试重复使用你的登录链接」。
- 这是密码的替代而非补充；已有密码的帐号同样可用。

### 5.6 老帐号与反向绑定

- 已有用户名+密码且已 `vlb_` 绑定的帐号：无变化。
- 已有密码帐号、未绑定钉钉：第一次私聊时会被**自动建一个新号**。为避免两个号，私聊脚本 C 增加一句：「如果你已经有 VoxLoom 帐号想关联到这个钉钉身份，说「关联已有帐号」」→ 机器人发一次性链接，落地后要求密码登录，成功后把当前 dingtalk 身份改绑到该帐号并合并/禁用自动号（只允许在自动号尚无数据时合并，否则拒绝并提示 operator）。
- `vlb_` 流程在此之后删除。

### 5.7 安全分析

| 威胁 | 处置 |
|---|---|
| 伪造 staff 身份 | 身份只来自受信连接（`#trustedChannelIngress` 校验 clientId/robotCode）；DingTalk Stream 帧由平台签发，与今天 `vlb_` 绑定的信任基础完全相同 |
| 自动建号被滥用（灌号） | 只对 staff 建号；每个 corpId 可设上限（operator 配置）；建号只发生在「需要本人身份」或「主动私聊」时，群里被 @ 的只读请求不建号 |
| magic link 泄露 | 一次性、10 分钟、私聊卡片、二次使用报警；OAuth 回调仍由 login.alibaba-inc.com 校验本人 |
| 无密码帐号被 operator 冒用 | 与今天一致：operator 本就能 mint 会话；审计里标记 `origin=dingtalk` 与 `login_link` 事件 |
| 群里误把私密内容外泄 | 不变的 taint 规则（`basePlan`）；注册/授权交互一律私聊 |
| 自动号与已有号冲突 | 身份键唯一；§5.6 的「关联已有帐号」只在自动号为空时合并 |
| 发起人在 30 分钟内未完成 | parked 请求作废，群里一条「已作废，完成后请重新 @ 我」（现有 `BINDING_EXPIRED_TEXT` 改文案） |

### 5.8 这一块删掉什么

`vlb_` 挑战（issue/observe/confirm/complete、`#acceptBindingFrame` 的拦截、Console 绑定面板、`/api/auth/v1/dingtalk/challenges/*`）、邀请码、`buildRegistrationGuide` 的 5 步网页指南、`PENDING_BINDING_TEXT`、`sender_unbound`、`sender_not_allowed` 文案（任务权限默认开，拒绝只剩 operator 关闭一种情形）、访客问答 `createChannelGuestAnswer` 的「未绑定」变体（未注册只剩「只读 → 共享身份」「要写 → 建号」两种结果，不再需要无工具访客问答；保留「本企业外成员」的一句固定回复）。

## 6. 群聊主线的收敛：读用共享人，写用本人

统一群运行（替代 `:public-read` 前台运行、`shared_operation`、`#handleShared` 三条）：

1. **principal = 发起人本人**（已注册）或 **null**（未注册）；**shareSource** = installation 的共享来源（只读挂载：来源的插件读动作、MCP `read` 级工具、Skill grants、Agent 自带 KB、联网）。
2. 工具按级别路由：`read` → 可用共享来源的实现，也可用本人的；`write/high` → **只用本人的**（本人未连接相应工作帐号 → 场景 D；本人未注册 → 场景 A）。
3. 「群里只读完成、不打扰未注册者」= 现状 `account` 模式的价值被保留；「要写就必须本人」= 现状 `none` 模式的价值被保留；`mcp` 模式的「共享人代写」被移除。
4. 删除事前意图分类：模型在运行中第一次碰到写工具时触发注册/连接；在此之前的只读工作已经完成，不浪费。
5. 结果投递沿用 `basePlan` 的 taint 规则；共享来源的 MCP/KB 不算 taint（群本来就能看）。

RunAuthority 变化：`delegation` 只剩「只读挂载来源」一种；G0 不变量矩阵里 `account` 相关的行改为「shareSource 只读」。

## 7. 分片顺序与风险

| 片 | 内容 | 依赖 | 风险 |
|---|---|---|---|
| **R1 文案与死码** | 改正 §2.1 三份过期文案；删邀请码、`isPublicReadIntent`、`PENDING_BINDING_TEXT`、`sender_unbound`、`knowledgeSources`、`personalRunEventStreaming`、`codingWorkspaceId`、`knowloomKb`、`taskMode` | 无 | 低；schema 迁移要带版本 |
| **R2 钉钉身份即帐号** | `password_hash` 可空、`origin`、首次私聊自动建号（staff only）、脚本 C/F、跨连接匹配、每 corp 上限 | R1 | 中：影响 `resolveSender` 全部调用点；需要 G0 风格的不变量测试 |
| **R3 群 → 私聊接力** | 场景 A/B/G 脚本，park TTL 30 分钟，`registration_help` 改为 `onboarding:private/receipt`，续跑 | R2 | 中：依赖卡片私信在本企业可用（已验证 200） |
| **R4 一次性登录链接 + 私聊内连接工作帐号** | `login_links`、`/login/link/:token`、`purpose=connect:<provider>`、场景 D/E、Console 登录页「用钉钉机器人登录」 | R2 | 中高：安全评审；OAuth 回调页改造 |
| **R5 删 `vlb_` 与 Console 绑定面板；关联已有帐号** | §5.6、§5.8 | R2–R4 稳定一个版本后 | 低 |
| **R6 群运行收敛** | `shareSource` 字段与迁移、统一群运行、按级别路由、删分类器与 `#handleShared`、删共享 MCP write/high | R2（需要「本人未注册」的触发） | **高**：涉及 dispatcher/coordinator/service 三处核心路径；G0 矩阵全部重跑；现有 e2e（group-mcp-high-risk 等）要改写 |
| **R7 准入收敛** | 删 `channelTaskAccess/channelTaskUsers/TaskModeApprovals`，`localExecution`+bound_users 闸门改为 operator `isolation` 配置 | R6 | 中：取决于 D5 |
| **R8 联网单开关** | 合并两处 `webAccessEnabled`，默认开，去掉重启要求 | 无 | 低 |
| **R9 导航与设置瘦身** | §4.4 导航；settings/Agent 字段按 §4.3 藏到 operator；`my` CLI 同步 | R6/R7 完成后 | 低；大量 UI 改动，可用 Sonnet 并行 |
| **R10 非钉钉渠道与 A2A/QCA/团队隔离** | 编译期/配置开关或拆包；默认 binary 不含 | 无 | 中：构建脚本与 verify 流程 |

建议顺序：R1 → R8 → R2 → R3 → R4 → R6 → R7 → R5 → R9 → R10。R1/R8 立刻可做且无争议；R2–R4 是用户可感知的最大改善；R6 是最重的工程，放在身份模型稳定之后。

## 8. 需要拍板的决策

| # | 决策 | 建议 | 不选建议的后果 |
|---|---|---|---|
| **D1** | 钉钉企业身份直接作为帐号（无密码自动建号）？含：跨连接按 `corpId+staffId` 合并到同一帐号；每 corp 建号上限由 operator 配置 | **是** | 保留用户名+密码时，只能把现有 5 步指南改成对话式提示，用户仍需离开钉钉两次 |
| **D2** | 删除共享 MCP 的 `write/high` 级别与群内「确认 CODE」（P1/P3 刚交付） | **删**，写一律本人身份 | 保留则需定义「共享人代写」何时允许，与 I2 长期冲突 |
| **D3** | `groupShareMode` 三模式收敛为单一 `shareSource`（读用来源、写用本人） | **是** | 保留三模式则 R6 变为「修补 account 模式允许写」，复杂度不降 |
| **D4** | feishu / pzone / chat / board、A2A、QCA、协作团队：藏（operator/编译开关）还是删 | **藏**（编译期开关 + operator 页面），不删代码 | 删则不可逆；藏则 verify 流程要覆盖两种构建 |
| **D5** | `bound_users` 多用户隔离模式：改为 operator `isolation` 配置并保留闸门，还是整体删除 | **改为 operator 配置**（与 agent-os-account-isolation 方向一致） | 删则丢掉专用执行器边界校验 |
| **D6** | 联网：单一 operator 级开关、默认开 | **是** | 否则群聊主线默认不能联网 |
| **D7** | 接受 magic link 作为 Console 登录与 OAuth 起跳方式（10 分钟、一次性、仅私聊卡片） | **接受** | 否则私聊内无法完成 a1 连接，仍需 Console 登录 |
| **D8** | 群里被 @ 的未注册成员：主动私聊（需卡片模板）还是只在群里提示「请私聊我」 | **主动私聊**，无法私信时退回群内提示（场景 G） | 只提示则多一步，但实现更简单 |

另有两处小决策随 R1 处理，不单独拍板：park TTL 15 → 30 分钟；个人 schedule 并入「我的任务」。
