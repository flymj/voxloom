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

| **R0 可观测性底座**（2026-10-17 补） | §10.3 的 O1–O5、O7 actor 列、O9–O12：correlation id、群运行 trace、`authority.resolved`、MCP 审计持久化、投递尝试表、`channel inspect` CLI、最小 logger 与 worker 日志回收 | R1 | 中：触及 ledger/trace/registry schema；每项都是加列加事件，不改行为 |

建议顺序：R1 → R8 → **R0** → R2 → R3 → R4 → R6 → R7 → R5 → R9 → R10。R1/R8 立刻可做且无争议；R0 先于身份改造，让 R2 起的每一片都带着身份与路由的 trace 落地；R2–R4 是用户可感知的最大改善；R6 是最重的工程，放在身份模型稳定之后。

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

---

## 9. 拍板结果与修订（2026-10-17）

| # | 结果 |
|---|---|
| D1 | **采纳**：钉钉企业身份直接作帐号；跨连接按 `corpId+staffId` 合并；每 corp 建号上限由 operator 配置 |
| D2 | **放宽**（见 §9.1）：默认读用共享人、写/高危只用发起人本人；共享人在**配置共享时**对明确标为写的 MCP 工具 / Skill 确认一次后，群里可用共享人身份执行这些写；未确认的写仍只走本人；审计同时记录发起人与实际身份 |
| D3 | 采纳：三模式收敛为单一 `shareSource` |
| D4 | 采纳：藏（编译期开关 + operator 页面），不删代码 |
| D5 | 采纳：`bound_users` 改为 operator `isolation` 配置并保留闸门 |
| D6 | **修改**（见 §9.2）：operator 级网页访问开关为默认值；每个会话可单独关闭（纯知识库会话只用知识库回答）；会话未设置则跟随 operator |
| D7 | 采纳：magic link（10 分钟、一次性、仅私聊卡片） |
| D8 | 采纳：主动私聊，无法私信时退回群内提示 |

### 9.1 D2 修订：共享写的「配置时一次确认」

**模型**。`shareSource` 下每个共享项带 `confirmedLevel`：

```
shareSource: {
  accountId,
  mcp:     [{ serverId, tools: [{ name, level: read|write|high, confirmedLevel: read|write|high }] }],
  skills:  [{ name, digest, level, confirmedLevel }],
  plugins: [{ pluginId, confirmedLevel }],   // 插件动作按 approvalClass 映射 read/write
  confirmations: [{ item, level, confirmedBy, confirmedAt, fingerprint }]   // 审计
}
```

- `level` 是系统判定的级别（MCP：annotations / `tools.levels`；Skill：`voxloom-access` + 静态检测；插件：动作的 `approvalClass`）。
- `confirmedLevel` 默认 = `read`。共享人（或代其配置的 operator，见下）把某项提升到 `write`/`high` 时弹一次确认框，文案点明「群里任何成员都能以你的身份执行这些写操作，不会再逐次问你」；确认写入 `confirmations`，并要求 `fingerprint` 匹配（工具列表 / Skill digest 变化即失效，回落到 `read`，共享人收到私信提醒）。
- **谁能确认**：operator 配置共享来源是现状（§1 I5）。但「以我的身份写」的同意权必须在身份所有者手里：operator 可以把项目标为 `write`，状态为 `pending_confirm`，**共享人本人**在私聊里收到卡片 [同意共享写] / [拒绝]，或在「共享给群」页确认后才生效。这把 S3 决策「来源帐号无需确认」收窄为「只读共享无需确认，写共享需要一次确认」。

**运行时路由（兜底在工具调用那一刻，不做事前意图分类）**。每次工具调用：

```
level = resolveToolLevel(tool)                      // read | write | high
if level == read:            identity = shareSource ?? self
elif shared.confirmedLevel ≥ level:  identity = shareSource    // 共享人已确认
elif self 已注册且已连接对应能力:   identity = self
elif self 已注册未连接:       → 场景 D（私聊连接）
else:                         → 场景 A（私聊建号）
trace: tool_route {tool, level, chosen: shared|self, reason, requester, principal}
```

`high` 级与现状一致保留 `maxHighCalls` 上限，并且共享身份的 `high` 只在 `confirmedLevel = high` 时允许。

**(a) 标为写的 Skill 在群里如何挂载**

| Skill 判定级别 | `confirmedLevel` | 共享身份群运行中的挂载方式 |
|---|---|---|
| read | — | 正常挂载 |
| write / high | read（未确认） | **挂载说明，不授予写能力**：Skill 的 `allowed-tools` 与运行时能力取交集，运行时能力为 `["read"]`（无 `write_file` / `shell.*` / `run_command`），其调用的 MCP 写工具按上表路由到本人；Skill 正文可读，模型知道「这项需要你本人身份」 |
| write / high | ≥ 判定级别 | 完整挂载：运行时能力含 `write`（限共享人的 Agent 工作目录），MCP 写工具以共享身份执行 |

不挂载（第三种选项）被否决：Skill 往往读写混合，不挂会让只读部分也失效。

**(b) Skill 经 shell / HTTP 绕开 MCP 直接写**

绕路只有三条：运行时 shell、运行时文件写、`web_fetch`。处置：

1. **能力即围栏**：共享身份群运行默认 `requestedCapabilities: ["read"]`（`runtime-host.ts:290,671`），运行时没有 shell 和文件写工具可调；只有 `confirmedLevel ≥ write` 的 Skill 在场时才申请 `["read","write"]`。
2. **`web_fetch` 只允许 GET** 且走 `net-policy.ts` 的私网/凭据拦截；共享身份运行里对 `web_fetch` 增加**出网主机白名单**（来源帐号 MCP 服务器主机 + 搜索引擎 + operator 配置），避免用 `GET ?action=delete` 之类的「读请求写副作用」。这是新增项（现状没有按身份区分的 egress 策略）。
3. **凭据不入环境**：共享身份运行中，来源帐号的插件 token / MCP 凭据只在 host 进程里代用（现有 `mount-server` 代理模式），不下发到执行器环境，shell 即使存在也拿不到。P3 已把 MCP 凭据放在 credential store，插件 token 的下发方式要核实（R6 的检查项）。
4. **静态检测兜底**：`detectSkillAccess`（`skill-access.ts:100`）已把 `scripts/`、`shell.*`、`run_command`、`write_file` 等判为 write；判为 write 的 Skill 未确认时走 (a) 的「只挂说明」。

### 9.2 D6 修订：网页访问三态

- settings `webAccessEnabled`（operator 级）→ 默认值，去掉重启要求。
- installation `webAccess: inherit | on | off`，默认 `inherit`。`off` 用于纯知识库群。
- 私聊会话同样三态，默认 `inherit`。
- 生效值 = `installation.webAccess === "inherit" ? settings.webAccessEnabled : installation.webAccess === "on"`，在运行记录里写入 `webAccess: {effective, source: installation|settings}`（§10）。

## 10. 可观测性：现状、缺口与要补的内容

### 10.1 现有的落点

| 落点 | 内容 | 位置 |
|---|---|---|
| 个人任务步骤 trace（JSONL，每任务一文件） | `seq, at, origin(host\|executor\|runtime), kind, level, title, detail`；host 步骤 `task.admitted, run.prepared, skills.levels, mcp.attached, authorize.*, approval.*, operation.*…`；runtime 步骤 `tool.*, model.*` | `trace/trace-store.ts:296-394`，`service.ts #note :756`，`run-trace.ts:220`；CLI `voxloom personal trace`，HTTP `service.trace`（仅本人） |
| 运行事件日志（用户可见投影） | `status/stage/body/question/terminal`，无工具与身份细节 | `run-events/log-store.ts` |
| 遥测库 | `telemetry_runs(trace_id, task_id, correlation_id, installation_id, model_id)`、`telemetry_events`；Console「诊断」页 | `telemetry/store.ts:98-120` |
| 渠道账本 | `inbox(inbox_id, transport_event_id…)`、`intake(intake_id, message_id, subject_*, user_id, request_id, outcome, reason)`、`outbox(delivery_id, intake_id, state, attempts, error_code)`、`sessions.scope_key` | `storage/registry.ts:519`，`channel-ledger.ts:312,393` |
| registry `audit` 表 | `action, entity_type, entity_id, detail_json`，**无 actor 列**；动作 `installation.{web_access,shared_mcp,group_sharing,shared_mcp.write,…}`、`mcp.tool_level` | `registry.ts:774,5359,5395` |
| grant 审计 | `grant_audit(actor_kind, actor_account_id, revision, detail_json)` | `grants/store.ts:33` |
| MCP 审计行 | `mcp_tool_call {runRef, serverId, tool, tier, level, outcome, installationId?, senderId?}`，默认 `console.log` | `mount-server.ts:43-55,183` |
| 进程日志 | `logs/voxloom.log` 只有 telemetry 错误写入；其余是裸 stdout/stderr | `observability/process-log.ts` |

### 10.2 缺口（按用户要求的六项逐一对照）

**① 发起人与实际身份**
- `RunAuthority{principal, requester, delegation}` 不写入任何 trace 步骤；`describeAuthority` 只有测试在用（`run-authority.ts:37`）。
- 任务表只存 principal（`personal_requests.user_id`）；requester 只在 delegated run 的 `team_context_json.delegation` 里（`team-snapshot.ts:39`），`a2a_key / schedule / parent_task / channel_member` 不落盘。
- trace 文件按 **principal** 的 userId 存放（`service.ts:207`）：共享运行里发起人看不到自己的请求轨迹。
- MCP 审计行有 `senderId` 没有 principal（`mount-server.ts:183`）。
- dispatcher 发起的群运行 / 共享运行**完全没有步骤 trace**，只有遥测与 stdout。

**② 每次工具调用的级别与路由决定**
- MCP：审计行有 `level/outcome`，但 Console 进程的 mount 不传 audit 选项（`console-server.ts:779`）→ 个人运行的 MCP 决定只到 stdout；根进程只持久化 `tier=write` 且 outcome ∈ {ok, upstream_error, budget_exceeded} 的行（`app.ts:772-778`），`revoked / refused_level / refused_read_only / unknown_tool` 丢失。
- 步骤 trace 里 MCP 调用只是 runtime 的 `tool.*`（名字+参数），没有 level、限制决定、serverId；`mcp.attached` 只记 `{count, write_enabled}`。
- 每运行预算计数（4 写 / 2 高 / 16 总）在内存里，不导出。
- Skill：只有 write/high 的加载记 `skills.levels`；read 级加载与 `skills.fetch` 不记。
- 插件：`authorize.*` 不含 `approvalClass`。
- **没有「为什么用了谁的身份」这一条**——现状也没有按级别选身份的路由点。

**③ 注册 / 连接的暂停与恢复**
- `#park / claim / expire` 全部无事件（`channel-coordinator.ts:235-261`，`channel-ledger.ts:790`）；park 时间被 `updated_at` 覆盖，没有恢复计数。
- 唯一的恢复信号 `channel.binding_claimed {subject_kind}` 发生在任务已创建之后。
- 注册帮助私信 / 回执只有 outbox 行；不与任务关联的投递永远不进 trace。

**④ 共享确认记录**
- `installation.shared_mcp` 审计缺 `fingerprint / confirmedAt / 确认键 / actor`（`admin-service.ts:1940-2058` 无 actor 参数）；`group_sharing` 缺 `account_share` 确认键；撤回只记 `by:"source_withdrawn"` 且新行 `sourceAccountId:null`，撤回者要从上一行推断。
- grant 审计不存 `acknowledged` 键。
- 群内「确认 CODE」审计不存 approvalId / code；`unknown_code` 与提示发送失败不审计。

**⑤ 会话网页访问生效值**
- 四处各自决定（`service.ts:1366-1392` 异常静默为 false；`app.ts:810`；`runtime-host.ts:2185,2662,2782`；`dispatcher.ts:1538`），只记 `run.prepared.web_access` 的**请求值**，不记生效值与来源；dispatcher 运行什么都不记。

**⑥ 钉钉 AI 卡片投递结果**
- outbox 只留最后一次 `error_code`，无逐次尝试、HTTP 状态、钉钉原始错误码；`chatbotId.notAllow.sendOTO` 只在样例消息路径映射为 `dingtalk_oto_not_allowed`（`adapter.ts:1271`），卡片路径只分 permanent/transient（`:1221`，`openapi.ts:384`）。
- 投递回执进 trace 依赖**内存里**有上限、重启即丢的 `#receipts` map（`channel-coordinator.ts:1180`）；trace 里没有 `delivery_id`。

**横切**
- 没有统一 correlation id：inbox→intake 只靠 `transport_event_id = message_id`；intake 行无 `inbox_id`、无 session scope；`clientRequestId = voxloom:<correlationId>` 不进 trace，trace 与遥测无法 join。
- `voxloom personal intake` 不打印 intakeId / deliveryId，不能按 id 查。
- 无 logger 抽象、无级别、无 `LOG_LEVEL`；`#warned` 一次性告警掩盖重复失败；`installProcessLogMirror` 是死代码。
- 帐号 worker 的 stdout 被 `ignore`、stderr 被读掉丢弃（`worker-manager.ts:115-124,427`）→ worker 内所有诊断（含 MCP 审计）不可恢复。
- trace 追加是 best-effort（锁 250 ms 忙则吞掉），只有 `trace.truncated / trace.dropped` 两种可见丢失。
- 脱敏只有钉钉/飞书适配器装了 `installRedactingConsole`，只盖渠道 client secret。

### 10.3 要补的内容（作为切片 **R0 可观测性底座**，排在 R1 之后、R2 之前，并在后续每片里按表落点）

| 项 | 内容 | 落在哪一片 |
|---|---|---|
| O1 统一 correlation | 一条钉钉消息从 `inbox_id` 起生成 `correlation_id`，写入 intake 行（新增 `inbox_id, correlation_id, scope_key` 列）、任务 `source_json`、trace 每行、遥测 `correlation_id`、outbox 行、MCP 审计 `runRef` | R0 |
| O2 群运行也有 trace | dispatcher 发起的群运行写同一种步骤 trace，文件按 **installation** 存放（`traces/installations/<id>/<correlation>.jsonl`），发起人与共享人都可按 correlation 查 | R0 |
| O3 身份步骤 | 新步骤 `authority.resolved {principal:{kind,accountId}, requester:{kind,subjectId,accountId?}, delegation:{kind,sourceAccountId?}}`，在 `task.admitted` 之后必写；个人任务表新增 `requester_json`；`describeAuthority` 投入使用 | R0，R6 扩展 |
| O4 工具路由步骤 | 新步骤 `tool.route {tool, server, level, identity: shared\|self, reason: read_default\|shared_confirmed\|self_write\|self_unregistered\|self_unconnected\|denied}`；MCP 审计行加 `principalAccountId`、`correlationId`；Console 进程 mount 也接 audit；所有 outcome 持久化到 registry `mcp_audit` 表（替代按 tier 过滤）；预算计数在 `run.settled` 里导出 `{writeCalls, highCalls, totalCalls}` | R0（审计持久化）/ R6（route 步骤） |
| O5 Skill / 插件 | `skills.levels` 对所有级别记录（含 origin 与 confirmedLevel）；`skills.fetch` 记 `{name, digest, bytes, cache}`；`authorize.*` 加 `approvalClass` | R0 |
| O6 暂停与恢复 | 新事件 `onboarding.parked {intake_id, correlation_id, reason: unregistered\|unconnected:<provider>, expires_at}`、`onboarding.resumed {waited_ms}`、`onboarding.expired`、`onboarding.help_sent {kind: private\|receipt, delivery_id, outcome}`；写入 intake 行 `parked_at`、`resume_count` 与 ledger 事件表 | R3 |
| O7 共享确认审计 | `audit` 表加 `actor_kind, actor_id` 列（旧行 null）；`installation.shared_mcp` / `web_access` / `group_sharing` 带 actor、fingerprint、confirmedAt、确认键；§9.1 `confirmations[]` 每条同时写审计 `share.confirmed {item, level, confirmedBy, fingerprint}`、`share.confirmation_invalidated`、`share.withdrawn {by}`；grant 审计存 `acknowledged`；群内确认码存 `approvalId`，`unknown_code` 与提示发送失败也审计 | R0（actor 列）/ R6 |
| O8 网页访问生效值 | 一处函数 `resolveWebAccess(settings, installation, host) → {effective, source: installation\|settings\|host_unsupported\|binding_inactive}`；写入 `run.prepared.web_access` 与群运行 trace；`service.ts:1366-1392` 的异常不再静默，记 `web_access.error` | R8 |
| O9 卡片投递 | outbox 新增 `delivery_attempts(delivery_id, attempt, at, http_status, dingtalk_code, error_code)`；卡片路径同样映射 `dingtalk_oto_not_allowed`；回执改为从 outbox 行投影进 trace（去掉内存 `#receipts`）；trace 步骤带 `delivery_id` | R0 |
| O10 排查入口 | `voxloom personal trace --correlation <id>` 与 `voxloom channel inspect <message_id \| intake_id \| correlation_id>`：一条命令输出 inbox → intake → 身份 → 任务 → 工具路由 → 投递尝试的时间线；Console「诊断」页按 correlation 搜索 | R0（CLI）/ R9（Console） |
| O11 日志底座 | 最小 logger：JSON 行 `{at, level, component, correlation_id?, msg, ...}`，`VOXLOOM_LOG_LEVEL`；worker stdout/stderr 接回根进程并带 `account_id` 前缀写 `logs/voxloom.log`；去掉 `#warned` 一次性模式改为限频；`installRedactingConsole` 在根进程启动时安装并覆盖 MCP 凭据、插件 token、magic link token | R0 |
| O12 trace 丢失可见 | 追加失败写 `trace.append_failed` 计数到遥测，CLI 显示 | R0 |

R0 的验收：用一条真实钉钉消息的 `message_id`，`voxloom channel inspect` 能打出完整时间线；G0 不变量测试增加「每个运行必有 `authority.resolved`」「每次 MCP 调用必有审计行」两条。

## 11. 兼容性核对：magic link、现有帐号、现有绑定、现有注册

对照代码（`store.ts`、`dingtalk-bindings.ts`、`http.ts`、`session.ts`、`workbench/assets.ts:1179`）逐项核对：

| 现有事物 | 事实 | 兼容方式 |
|---|---|---|
| `app_users.password_hash NOT NULL`（`store.ts:12`） | 密码必填 | 迁移为可空；`login()` 对 `password_hash IS NULL` 的帐号直接 `INVALID_CREDENTIALS`（现有 `DUMMY_PASSWORD_HASH` 路径天然覆盖，不泄露帐号是否存在） |
| `username` 约束 `^[a-z0-9][a-z0-9_.-]{2,63}$`、全小写、唯一 | 自动建号要生成合法用户名 | `dt-<corpId 前 8 位小写 hex>-<staffId 小写>` 截到 64；冲突追加 `-2`；用户可改 |
| `account_sessions`（token digest + user_id + expires_at） | 会话与登录方式无关 | magic link 落地后复用 `#createSession`，Console 完全不感知来源 |
| `account_dingtalk_bindings UNIQUE(client_id,corp_id,subject_kind,subject_id)`，一帐号多绑定 | 老绑定数据照用 | 自动建号只在 `resolve()` 为 null 时发生；已绑定的老用户走原路径，零改动 |
| `vlb_` 挑战表与 Console 面板 | 老用户在用 | R2–R4 期间保留；R5 才删。老帐号「关联已有帐号」替代它 |
| Console / Workbench 注册（`/api/auth/v1/register`，`session.ts:21-22`，`assets.ts:1179`） | 用户名+密码注册 | 保留不动。只是不再是必经之路；Console 登录页加一行「用钉钉机器人登录：私聊机器人发「登录」」 |
| 老密码帐号未绑定钉钉、首次私聊 | 会自动建一个新号 | 场景 C 增加「关联已有帐号」入口：机器人发 `purpose=link_existing` 的一次性链接 → 落地要求密码登录 → 成功后把当前钉钉身份写入该帐号的 binding，并把刚建的自动号在「无任务、无资源」时删除（否则保留并提示 operator 合并） |
| `account_channel_task_permissions` 注册即 enabled（b4ba7ee） | 新号即可跑任务 | 自动建号同样写 enabled 行 |
| `prepareAccountTenant` 由 `afterRegister` 触发 | 建号后租户目录异步创建 | 自动建号同样调用；首个任务前 `prepareAccountTenant` 已是幂等 |
| `inspectChannelSender` / `resolveSender` 调用点（dispatcher、coordinator、admission、guest） | 期望 `resolve()` 返回 null 代表访客 | 自动建号放在 coordinator `#handle` 的 `who === null` 分支之前一处（`channel-coordinator.ts:351`），其余调用点不变 |
| operator token 登录、`access_tokens`（chat/a2a） | 与用户会话无关 | 不受影响 |
| 审计 | 新增 `account_origin`、`login_links` 表，事件 `account.auto_provisioned`、`login_link.issued/used/replayed`、`binding.linked_existing` | 见 §10 |

**注册代价**：新用户 0 步（首次需要身份时自动完成）；连接 a1 = 点一次卡片按钮 + 一次 OAuth 登录；进 Console = 对机器人说「登录」点链接；老用户关联 = 点链接 + 输一次旧密码。


## 12. 实施状态（2026-10-18）

R1–R10 全部落地（HEAD `7e8940b`，origin/main）。顺序按 §7 的建议：R1 → R8 → R0 → R2 → R3 → R4 → R6 → R7 → R5 → R9 → R10。

| 片 | 提交 | 落地内容 | 偏差 / 遗留 |
|---|---|---|---|
| R1 文案与死码 | `cac2e45`（`0ae97f1` 跟进 e2e 文案） | 改正注册引导、群回执、渠道拒绝表的过期文案；删邀请码、`isPublicReadIntent`、`personalRunEventStreaming`、`installation.knowloomKb` | `taskMode` 安装字段仍在（Workbench 适配器还用 `private_task`）；`knowloom_kb` sqlite 列未动 |
| R8 联网单开关 | `cc4e4ed` | `resolveWebAccess()` 单一决策点；`webAccessEnabled` 默认开且无需重启；会话级 inherit/on/off（registry v68）；`run.prepared.web_access` | 既有行一律迁为 `inherit` |
| R0 可观测性底座 | `c3e6c01`（R0a）、`f08fccf`（R0b/c） | 每条消息一个 correlation id（ledger v13/v14、outbox、`source_json`、trace、遥测、MCP 审计）；`authority.resolved`；群运行 trace（`traces/installations/`）；持久化 `mcp_audit`（v69）含 actor；`delivery_attempts`；`channel inspect`、`personal trace --correlation`；结构化 logger、`logs/voxloom.log`、worker 日志回收 | `trace.append_failed` 是每进程计数，重启清零；Console「诊断」页按 correlation 搜索（O10 的 Console 部分）未做 |
| R2 钉钉身份即帐号 | `812a2a0` | `app_users` 重建（v70，`password_hash` 可空，`origin`）；首次私聊自动建号与欢迎；每 corp 上限；密码可选；跨连接并入同一帐号 | 开放主体、无 corp 的 staff 仍走访客/暂停路径 |
| R3 群→私聊接力 | `07636de` | ledger v15（`parked_at`、`park_reason`、`resume_count`）；等待窗口统一 30 分钟；群里只发回执，引导走私聊；`onboarding.*` 事件 | 旧 `registration_help:*` 投递行仍可识别 |
| R4 一次性登录链接 | `ea52033` | `account_login_links`（仅存摘要，10 分钟，单次，30 秒冷却）；`/login/link/:token`；「登录」「连接 a1/GitHub/DWS」「关联已有帐号」；连接后续跑被暂停的任务 | a1 OAuth 回调是 127.0.0.1 粘贴流程（把 `http://127.0.0.1:PORT/callback?...` 地址贴回表单），不是自动回调 |
| R6-1 shareSource | `765a67a` | `shareSource` 模型（v71），每项 `level/requestedLevel/confirmedLevel`；升到 write/high 需来源帐号确认（DM 链接）；指纹变化降回 read；`installation share-source`；operator「共享来源」 | 旧三模式字段保留为派生只读视图（列仍在） |
| R6-2 群运行按发送者 | `56eafab` | 去掉意图分类模型调用；已注册或可建号者以本人身份运行（共享 MCP 作第二层），其余走只读共享路由并以场景 G 句收尾；`route.decided`、`tool.route` | 群运行由某帐号 worker 托管时，共享层被钳到只读；共享 MCP 的每小时上限（20 写 / 5 高风险）沿用 |
| R6-3 共享插件 | `e2662af` | 成员运行里按调用路由：自己的连接优先，其次共享人的连接（仅在 confirmedLevel 内），否则走连接卡片；`plugin_audit`（v72）；删 `#handleShared`、legacy 共享运行、`RunAuthority.delegation` | 原生 CLI 插件（echo-work、gh）不代发，只有目录型动作（a1、acode、dws）带 `approvalClass`；代发写没有每小时上限，只有每次运行 16/4/2；共享源孤儿 scope 的恢复未做；恢复任务时共享层从 `source_json` 重建 |
| R7 准入收敛 | `950ad90` | 唯一任务权限（默认开）；`isolation {mode, localExecution}` 取代 allowlist/bound_users/task-mode；CLI `channel users`、`isolation` | 旧 `channelTaskUsers` 在 Console 启动时迁为 enabled 行；旧 `bound_users` 迁为 `dedicated_executors`；隔离设置需重启生效 |
| R5 删 `vlb_` | `2affda6` | 删挑战表、适配器绑定帧拦截、worker→root IPC、challenges 路由和 Console 面板；绑定带 `auto\|linked\|legacy`（v73）；「钉钉身份」区；最后一个身份不可解除 | 空骨架的自动帐号在关联后合并，否则留给 operator |
| R9 两个壳 | `1642b33` | 参与者七项导航；operator 壳（用户与授权 · 供给 · 群接入 · 运行与健康 · 平台设置）；安装编辑器仅 operator，「高级」折叠；旧 hash 双壳别名 | 无新增；诊断页搜索留作后续 |
| R10 可选子系统 | `7e8940b` | `src/config/features.ts`：`channel:feishu\|pzone\|chat\|board`、`a2a`、`qca`、`teams`、`announcements`、`routines`、`ops`；构建期 define → `VOXLOOM_FEATURES` → bun test 下为 all，否则 none；`compile:all` 产出 `dist/voxloom-all` | 代码仍在树内，只关闭入口；源码运行和默认 binary 不启用任何可选功能，部署时要设 `VOXLOOM_FEATURES`；账号 worker 内 chat 适配器保持开启 |

### 主线验收

每一步都能用 `voxloom channel inspect <message/intake/correlation id>` 查到时间线；审计在 `mcp_audit`、`plugin_audit` 与帐号审计里。

1. 群里成员 @ Agent：消息得到 correlation id（`channel.ingress`）。发送者已注册或是可建号的企业员工，则以本人身份起个人任务（`route.decided: self_task`，`authority.resolved` 的主体是本人），群共享的 MCP 与插件作为第二层挂入：读用共享人的身份，写用本人身份。
2. 无法建号的未注册发送者（开放主体、无 corp、关闭自动建号或达到上限）：走只读共享路由（`shared_read`），回复以场景 G 的句子提示去私聊。
3. 首次私聊：自动建号并收到一条欢迎私信（`account.auto_provisioned`），请求继续运行；群里首次触发的，群里只有指向私聊的回执，任务暂停至多 30 分钟后续跑（`onboarding.parked/resumed/expired`）。
4. 私聊里「登录」得到 Console 一次性链接；「连接 a1」得到连接卡片，授权后被暂停的任务续跑；「关联已有帐号」得到链接，输入旧密码后身份并入旧帐号。
5. 写操作：本人身份并等待发起人的「确认 CODE」；共享的写只在共享人配置时确认过该级别才可用，否则被拒绝并指向本人身份。
6. 排查：`channel inspect` 打出 inbox → intake → 身份 → 路由 → 任务 → 投递尝试；`personal trace --correlation` 打出全部 trace 文件；`logs/voxloom.log` 与 `VOXLOOM_LOG_LEVEL` 控制进程日志。详见 `docs/operators/dingtalk.md` 第 9 节。

### 运行后的截图

用源码启动 Console（`VOXLOOM_FEATURES=all`、临时数据目录），注册一个参与者，用无头 Chrome 截取；空状态因数据目录是全新的。

- 参与者首页：![](assets/2026-10-18-subtraction/participant-home.png)
- 我的任务：![](assets/2026-10-18-subtraction/participant-tasks.png)
- 个人资源 / 工作帐号：![](assets/2026-10-18-subtraction/participant-work-accounts.png)
- 会话（只读）：![](assets/2026-10-18-subtraction/participant-sessions.png)
- 共享给群：![](assets/2026-10-18-subtraction/participant-shares.png)
- 我的账号（含「钉钉身份」区）：![](assets/2026-10-18-subtraction/participant-account.png)
- operator 平台设置 · 运行设置（钉钉帐号 / 隔离行）：![](assets/2026-10-18-subtraction/operator-settings-runtime.png)

未截取：operator「会话管理」编辑器的「共享来源」区。它需要一个已发现并绑定的钉钉会话，全新数据目录里没有钉钉连接，且不应伪造数据库行；接上真实连接后再补。
