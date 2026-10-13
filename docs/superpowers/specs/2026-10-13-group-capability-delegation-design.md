# 群授权能力设计

日期：2026-10-13。状态：设计方案，尚未实现。

## 1. 目标与已确认约束

默穹可以在一个研发群中承担主要工作，同时为其他成员提供默认查询能力。群成员无需注册 VoxLoom 或绑定个人账号，即可查询群内获准的代码、CI 流水线和产物。已绑定成员也使用同一份群默认查询能力；需要个人能力时明确切换到个人任务。

机器人只是消息入口，不能自行拥有 a1/dws 身份。群能力由已绑定账号的用户显式提供，授权关系为：**指定群 → 授权账号 → 选中的认证来源 → 允许的操作与资源**。可以只授权 a1，不授权 dws；具体 MCP 服务独立选择。共享 Agent、安装机器人、加入个人任务白名单，都不自动产生群授权。

第一阶段只开放受控只读查询。写操作仍走发起者本人的绑定身份、个人任务准入和原有审批。本文仅设计与实施分期，不修改现有运行行为，也不把“群内写审批”作为本期能力。

## 2. 现有实现与缺口

源码核对基线为 GitLab `master` 的 `9712839`。工作区存在并行未提交修改；下表引用已存在的边界，实施时需按实际合入基线重新核对，不能将其他修改视为本方案交付。

| 现有位置 | 已有行为 | 本方案如何衔接 |
|---|---|---|
| `src/dispatch/private-task-intake.ts` | 向平台 channel ledger 移交消息，持有群、安装、接收机器人和发送者上下文 | 在私有任务/访客分流前提供独立的群能力路由，不用模型生成身份 |
| `src/accounts/channel-sender-context.ts` | 按 clientId、corpId、subjectKind、subjectId 解析绑定账号并提供个人能力提示 | 保留真实发送者；新增群能力摘要，与个人认证摘要分开 |
| `src/accounts/personal-tools/channel-coordinator.ts` | resolveSender、admission、个人任务和访客问答分流；处理后续消息与投递 | 接入群查询协调器，避免未绑定成员直接落入绑定等待，也避免既有个人任务回复被群默认路由抢走 |
| `src/accounts/personal-tools/channel-admission.ts` | allowlist/bound_users 个人任务准入；隔离与安装批准检查 | 原有个人准入不变；群授权有独立准入规则，不能复用授权人的 userId 冒充发起者 |
| `src/accounts/personal-tools/channel-guest.ts`、`channel-guest-completion.ts` | 访客模型回答不暴露执行工具；宿主可提供授权范围内的知识上下文 | 保留 completion-only 路径；新增群查询执行通道，不给原访客问答附加任意工具 |
| `src/accounts/personal-tools/service.ts` | 个人运行、撤销、插件快照；只有发起者为 Agent 所有者时挂载其 MCP | 不放宽个人 MCP 所有者条件；新通道使用显式群授权 |
| `src/accounts/personal-tools/native-cli-host.ts` | 核对运行用户一致性、插件快照、账号 generation，再 claimProvider、启动、清理 | 复用底层生命周期机制，但增加独立委托 claim，不能把 requester 替换成 grantor 来绕过检查 |
| `src/accounts/personal-tools/control-store.ts`、`plugin-snapshots.ts` | 个人账号、运行 claim、插件资源与授权快照 | 扩展受控委托资源类型，保留个人 claim 的不变量 |
| `src/plugins/command-host.ts`、`provider-environment.ts` | 可信包和二进制、受控环境、认证目录与子进程边界 | 仅宿主查询适配器可使用，执行器不直接得到授权人的目录 |
| `src/mcp/mount-host.ts`、`mount-server.ts`、`servers.ts` | 每运行可撤销代理授权，工具过滤、只读判定、写工具确认 | 扩展每授权的工具/参数/资源策略；不能仅凭现有 readOnly 或上游 annotation 声称项目级隔离 |
| `src/accounts/personal-tools/channel-ledger.ts` | intake/outbox/会话 epoch/投递幂等与恢复 | 复用消息来源和投递机制；新增群运行记录，不能把 grantor 写进原个人 user_id 字段 |
| `src/admin/console/client/features/installations/`、`src/accounts/personal-tools/http.ts` | 安装配置界面与个人认证 HTTP 边界 | 增加群授权界面和专用授权 API，凭据所有权从登录会话解析 |

现有机制没有表达“未绑定成员发起、由另一账号显式委托、结果允许发到指定群”的统一授权类型。MCP 工具数量、a1/dws 命令以及可用资源范围均应从实际版本和适配器获取，不固化“14 读/12 写”或依赖 MCP 组序位。

## 3. 方案选择

考虑三种实现：

1. **独立群查询通道与宿主能力代理（采用）**：请求以真实成员归属运行，宿主代理代表授权账号执行有限操作。个人与委托权限有明确类型边界，可支持未注册成员。
2. 将群成员请求作为授权人的个人任务：能复用较多代码，但混淆任务归属、审批权、会话和凭据所有权，违反当前个人执行的一致性检查，排除。
3. 给机器人创建专属 a1/dws 账号：依赖不存在的认证能力，排除。未来若供应商提供服务账号，可作为新的认证来源接入，不作为本方案前提。

第一阶段每个群最多有一个生效的授权账号，该账号可提供多个来源。不同人不能在一次群查询里拼接凭据。未来多授权人支持需要独立设计冲突选择和结果公开规则。

## 4. 身份、作用域与路由

### 4.1 三种角色

- requester：可信钉钉入口解析的真实成员，记录 clientId/corpId/subjectKind/subjectId，绑定账号可为空。
- grantor：在 Console 登录并主动提供认证的已启用账号，群成员、模型和安装管理员均不能替其指定授权。
- installation：授权的接收范围，绑定 hostAccountId、connectionId、installationId、conversationId、bindingEpoch 及 Agent 标识。相同 Agent 或机器人在其他群没有继承权。

群授权运行使用 `authority.kind = group_delegated_read`，个人运行保持 `authority.kind = personal`。grantorId 仅是宿主凭据解析和授权管理依据；requester 仍是任务发起者。审计同时保存双方。上游 a1/dws/MCP 通常只看到授权账号，不能声称上游原生审计也能识别实际群成员。

### 4.2 消息路由顺序

1. 核验可信入口、接收机器人、群 installation、群会话类型与来源去重。伪造、私聊、Workbench、机器人自发消息不进入群能力路径。
2. 优先处理已建立的个人任务回复/取消/确认；群查询后续回复必须匹配该群、同一 requester 和该查询上下文。群内多人查询不能共享一个可被他人接续的运行。
3. 明确选择“用我的账号”或个人操作时进入现有个人路径，重新解析绑定和准入。个人拒绝后不自动用群身份重试。
4. 其余查询默认按该群公开能力执行；已绑定与未绑定成员采用相同策略。模型只能提出 operation 和参数，宿主决定其是否属于已授权查询。
5. 超范围、缺适配器或写请求在执行前拒绝；需个人身份的请求给出绑定/切换入口。普通问答继续走现有 guest completion。

一个运行只持有一种 authority，不能同时访问群共享数据和个人数据。需组合两种数据时拆成独立请求；原群授权不携带到个人会话、子 Agent、计划任务或后台自动化。

### 4.3 成员身份的可信程度

“无需注册”仍要求有可信钉钉发送者身份。第一阶段以已认证入站事件证明该成员在该群触发了该条消息，不承诺实时读取完整群成员名单。查询授权短期有效，每次新消息重新核验来源；不向成员发长期 bearer。不能凭成员曾经发过消息就在脱群后通过外部 API继续调用。

## 5. 绑定与 Console 体验

入口为“群设置 → 群默认能力”。安装管理权决定能否接纳这份授权，认证所有权决定能否提供认证，二者分开检查。

1. 管理员为指定 installation 发起配置；认证提供者登录 Console，看到可信群名称、接收机器人和目标 Agent。
2. 提供者勾选自己的认证来源，例如 a1；dws 默认不选，MCP 逐 server 选择。不允许填写别人的账号 ID 或凭据路径。注册/个人认证仍使用原有流程。
3. 在可委托操作目录内选择操作、资源和结果公开范围。目录只显示已安装、认证有效且有经过验证适配器的来源；认证成功但没有适配器显示“已连接，暂不支持群授权”。
4. 展示授权预览：“该群成员无需绑定个人账号即可查询项目 A 的代码和 CI；结果会发到本群”。提供者本人确认，安装管理员另行接纳；同一人具备两种权限时一次提交完成两项校验。管理员不能扩大提供者的授权。
5. 默认不设自动失效日期，提供可选 expiresAt；提供者确认长期授权含义。显示 active/suspended/revoked/expired 状态及暂停原因，不显示令牌或目录。
6. 提供者可立即撤销自己的一项来源或整份授权；安装管理员可停用群能力，但不能借停用/恢复扩大范围或替换凭据所有者。

新增来源、扩大资源/操作范围、替换提供者或重新认证后的启用，必须由提供者再次确认并由安装管理方接纳。缩小范围或撤销立即生效。installation 换群、机器人连接变更、bindingEpoch 改变或换 Agent，旧授权暂停，需重新确认；同一 Agent 的 revision 变化终止旧运行快照，新运行按当前策略重新准入，不因更新自动增加能力。

群里可查询“本群能做什么”，只返回来源的公开名称、允许操作和资源标签；不公开认证详情和内部账号标识。查询结果注明“使用本群授权能力”，避免成员误认是在用自己的权限。

## 6. 持久化与 API 契约（新增）

### 6.1 存储

授权记录放在平台控制域，凭据保留在提供者原有认证存储。禁止复制 token 到群工作区、消息或 Agent 定义。

| 记录 | 关键字段与约束 |
|---|---|
| group_capability_grants | grantId、hostAccountId、connectionId、installationId、conversationId、bindingEpoch、agentId、grantorAccountId、revision、status、expiresAt、acceptedBy；每安装最多一个 active grant |
| group_capability_sources | sourceId、grantId、kind=plugin/mcp、providerId 或 serverId、grantGeneration、认证 identity/generation 指纹、插件/服务策略版本、enabled；不含 secret |
| group_capability_rules | sourceId、operationId、显式 resourceIds、参数 schema/策略版本、responsePolicy；无隐式通配符、无空集合表示全量 |
| group_capability_runs | requestId、intakeId、真实 requester、可空 requesterAccountId、grantId/revision、来源快照、installation 快照、状态、deadlineAt、取消原因、投递状态 |
| group_capability_audit | requestId、双方身份、来源、operation、规范化资源 ID、策略 revision、决策与拒绝码、开始/结束时间、脱敏结果摘要；不记录原始凭据 |

复用 channel ledger 的 sourceKey 幂等语义，新增明确 `group_query` outcome/关联；原个人 intake.user_id 不存授权人。群查询会话 key 包含 installation/bindingEpoch、requester、grantId/revision、authority kind，避免多人和个人会话串线。授权和查询状态采用 CAS revision，变更通知只加快失效，持久状态才是最终判断依据。

### 6.2 HTTP

建议新增专用 `src/accounts/group-capabilities/` 模块，提供 Console 会话保护的接口：

- `GET /api/auth/v1/group-capabilities/installations`：当前用户可以管理或提供认证的安装视图；以宿主目录查找，不接受任意跨租户路径。
- `GET /api/auth/v1/group-capabilities/:installationId`：本人的授权草稿/已授权来源及其管理视图；管理员只能看到管理所需元数据。
- `POST /api/auth/v1/group-capabilities/:installationId/preview`：校验自身来源、策略、资源，并生成有期限的预览摘要。
- `PUT /api/auth/v1/group-capabilities/:installationId`：提交 expectedRevision 与预览摘要，由登录会话推导 grantor；预览变化则冲突重试。
- `POST /api/auth/v1/group-capabilities/:installationId/accept`：安装管理员接纳指定 revision；管理员同时为提供者时可以与提交在一次事务中完成。
- `POST /api/auth/v1/group-capabilities/:installationId/revoke`：提供者撤销全部或自己的指定来源；管理员仅能停用整份安装授权。

所有写接口沿用 Console 的会话、来源校验与防跨站请求机制。普通群成员没有通过这些管理 API直接执行查询的入口；查询只能由可信群消息入口创建。外部输入不能提交 grantorAccountId、credentialRoot、任意运行授权或原始 CLI argv。

## 7. 执行架构

```text
可信钉钉群事件
  → intake / 去重 / 路由
  → GroupQueryCoordinator：真实成员、安装、授权快照、预算
  → 受限 Runtime 查询运行：仅 operation 工具
  → GroupCapabilityBroker：每次调用重新核验授权
      ├─ PluginReadAdapter → 委托 provider claim → PluginCommandHost
      └─ McpReadAdapter → 授权人所属 MCP 配置/客户端
  → 结果资源核验与字段过滤
  → 群 outbox → 发送前重新校验授权与目标
```

仍以内嵌 Flyclaw Runtime 为默认执行器，不引入另一个 Agent 执行器，不从 VoxLoom 启动 KnowLoom。群查询使用独立的受限运行模板：没有 shell、文件系统、原生 CLI 桥、个人插件发现、通用网络、机器连接、自修改、子 Agent、计划任务或机器人推送工具。执行器只收到本次 operation 代理的短期、可撤销授权；若 Runtime 不能证明这些工具隔离，则该部署不启用群查询，而不是借用全功能个人运行。

### 7.1 认证来源与操作分离

认证来源表示“由谁的哪种认证访问”，操作目录表示“具体可执行什么”。例如 a1 来源可以映射代码读取或 CI 查询；aone-ci MCP 是另一来源，不假定二者共用认证。选择 a1 不隐式启用 acode、dws 或任何依赖包能力。每个操作必须声明自身使用的认证来源；跨认证依赖在第一阶段禁止。

模型工具参数使用严格结构，例如 `query_ci_runs({ projectId, limit })`，不能使用 `run_a1({ argv })`。操作 ID 由适配器目录定义，不预先假定 a1/dws 的真实命令和版本语义。适配器负责构建固定 argv/SDK 参数、屏蔽认证覆盖选项、禁用任意 URL/脚本/文件落盘参数，并对版本进行验证。

只授权项目 A 时，项目别名先由宿主解析成规范 ID，再检查集合；流水线、任务、产物按宿主可信查询验证其归属。列表和搜索须带范围约束并过滤响应；无法可靠过滤或证明归属的工具不开放。代码读取绑定 repositoryId/ref/path，拒绝路径穿越和范围外仓库；第一阶段不挂载本地仓库工作区。产物只提供获准元数据，下载链接必须经过安全输出策略，默认不公开携带 bearer 的签名链接。

### 7.2 a1/dws 的委托执行

不能修改 `native-cli-host.ts` 的 `scope.userId === input.userId` 检查来允许两人不一致。新增 host-only delegated claim，明确记录 requester、grantor、group run、来源 generation、operation 和资源策略，由代理核验后向底层 process host 发起操作。

凭据使用 grantor 的当前个人认证目录，复用目录权限、generation、插件安装授权、inflight、process intent、取消及清理约束。委托 claim 与个人 operation claim 共享同一账号资源互斥/撤销注册，不能绕开账号忙碌和认证清理保护。个人运行的用户一致性不变量保持原样。

只允许通过验证的宿主适配器执行。第一阶段不将凭据文件或认证环境传入通用/远端执行器；当前 native bridge 的 local/dedicated 限制不能被默默解除。在宿主受控代理无法满足进程与目录隔离的部署上，该来源显示不可用。dws 即使已勾选，也要有对应的读取适配器后才实际开放；发消息、写文档、联系人全量导出等能力不因选中认证而获得。

### 7.3 MCP 的委托执行

扩展 mount-server 的授权策略或由 broker 使用其客户端基础设施，绑定 grantor 的可信 tenant/config。MCP serverId 必须带所有者命名空间，不能从平台全局同名服务兜底。knowloom profile 继续走已有知识授权边界，不在通用 MCP 路径重新开放。

有效范围为群操作/资源规则、服务器 allow/deny、经验证工具目录三者的交集。现有 `readOnlyHint` 只作为分类依据之一，不能替代工具语义审查；未知工具、写工具、schema/策略漂移均拒绝。即使授权人的服务器配置可写，群代理仍强制只读，不生成群写审批。

上游原始响应先经过资源和字段过滤再返回模型。对无法限定项目的服务，不承诺项目级共享；该来源保持不可启用，直到具备可靠范围验证。

## 8. 校验、撤销与恢复

准入与调用共用以下六层校验，任一失败即拒绝：

1. 入口：消息来自已认证机器人连接和指定群 installation，安装启用且绑定快照一致。
2. 委托：授权 active、未过期、提供者/安装均有效，管理员已接纳，revision 与本次快照一致。
3. 来源：只有选中的来源可用；账号 connected、身份与 generation、插件安装 grant、包/服务策略版本符合快照。
4. 操作：严格 schema、operation 白名单、资源归属、响应字段策略；未知操作拒绝。
5. 执行：host-only run/claim 与 requester、grantor、installation 一致，进程环境与目录有效；无环境凭据、其他账号、其他来源兜底。
6. 输出：响应及附件/链接过滤；群结果只能发往原 installation，投递前重查当前授权与目标绑定。

撤销事务先更新 revision/status，再通知 broker 撤销代理、取消排队及在途操作。执行前、每次工具调用、接收响应后、最终结果投递前均查当前状态；必要字段更新与操作准入通过事务/claim fence 建立顺序。已经送达上游的读取无法保证被撤回，已发出的群消息无法保证收回：撤销后禁止新的上游调用和结果公开，取消在途工作并丢弃晚到结果，不声称能抹除已公开数据。

账号重连导致 identity 或 generation 变化、插件卸载/授权撤销、MCP 认证或配置指纹变化，暂停受影响来源并要求提供者重新确认；不自动追随新凭据授权。来源单独撤销不停止其他来源的新查询，但包含该来源的旧运行整体终止，避免旧上下文继续公开其结果。

进程重启后重新加载授权，旧临时代理失效。已运行查询不自动重放上游调用，标记 interrupted 并提示成员重新查询；尚未调用的排队请求重新准入。outbox 重试沿用幂等 key，并在每次发送前校验授权，旧绑定或旧 revision 的结果作废。第一阶段只用最终结果投递，不开启群查询结果流，避免撤销时尚未核验的片段提前公开。

## 9. 公开范围、上下文与限额

本功能授予的是“该群成员可读并可在该群公开”的数据范围，授权预览明确说明这一点。结果只进入独立群查询上下文，不混入提供者个人历史、私有记忆、账号配置或其他群消息。认证内容、内部目录、敏感响应字段及带认证链接在模型前过滤；不能只依赖提示词脱敏。

第一阶段群查询历史保持独立，不自动写入共享记忆、静态知识、检索索引或其他 Agent 上下文。提供者和安装管理员可查看脱敏审计，群成员只可追问/取消本人查询；本人取消仍需相同群和发送者身份。管理员停用与提供者撤销能终止全部相关运行。非发起成员不能接续他人的查询或通过回复确认将其升级成写任务。

默认预算：每群并发 2、每发送者并发 1、每提供者群查询并发 4；单查询总时限 120 秒、最多 8 次工具调用、每调用返回最多 32 KiB、最终群文本最多 8,000 字符。达到任一限额即停止继续调用，按可公开的已核验结果说明截断。限额允许管理员收紧；实施时与既有平台资源限制取更严格值。个人与委托调用仍受底层账号互斥约束，返回“账号忙”而非绕过互斥。

拒绝原因使用稳定代码，例如 `group_grant_unavailable`、`group_source_not_granted`、`group_operation_denied`、`group_resource_denied`、`group_source_changed`、`group_query_budget_exceeded`、`group_execution_unavailable`。群提示只解释可操作原因，不泄露授权账号的认证信息。

## 10. 交付分期与代码落点

| 阶段 | 主要工作 | 完成标准 |
|---|---|---|
| P1 授权控制面 | 新增 group-capabilities model/store/service/http；Console 安装界面支持来源、规则、公开预览、接纳和撤销 | 两种管理权分离、CAS、跨租户隔离、来源独立启停、默认关闭；此阶段不宣称群成员已能执行 |
| P2 群查询运行与 MCP | 新增 coordinator/broker；intake 和 ledger 接入 group_query；受限 Runtime、MCP 操作适配器、资源过滤、outbox 授权校验 | 未绑定成员可查询一个测试服务的指定资源；无任意工具、无写调用、可撤销、重启安全 |
| P3 a1 受控读取 | 新增 delegated claim 与 a1 读取适配器，接入既有插件/账号 lifecycle | 认证来自提供者，真实发起者不丢失；命令、资源、进程、撤销和版本均有证据后启用 |
| P4 dws 受控读取 | 复用代理框架，逐操作实现 dws 适配器和公开字段策略 | 可单独授权 dws，也可只给 a1；未实现操作不出现在可授权目录 |

不修改默认 coding executor，不扩展个人任务白名单含义，不自动迁移现有 installation 或 Agent 的 MCP 为群授权。迁移新增表和字段向后兼容，默认无 active grant。回滚先禁用群功能并撤销所有代理；旧进程遇到 group_query 记录必须安全忽略或明确拒绝，兼容读取尚未完成前不做混合版本滚动启用。

## 11. 验收与验证

以下为实施验收要求，本文提交不代表这些测试已通过：

- 未注册、已绑定两种成员在同群使用相同默认查询；无可信发送者、私聊、其他群、相同机器人另一安装均被拒绝。
- 只选 a1 时，任何 dws/MCP 操作和凭据访问均不可达；选择多个来源不隐式扩大操作或插件依赖权限。
- 普通群查询不会生成提供者的个人任务，不改变 requester；个人任务失败不会转群重试，个人/群上下文互不可见。
- 工具名伪造、提示注入、CLI 参数覆盖、路径穿越、项目别名、跨项目子资源、混合资源列表及未知 MCP annotation 均不能越界。
- 来源/规则/安装变更覆盖排队、启动前、响应返回、最终投递四个时点；撤销后晚到结果不发群；无法承诺撤回已公开消息。
- 个人 CLI 用户一致性、插件快照、目录权限、generation、inflight 清理和认证互斥既有测试保持有效；委托运行增加独立测试。
- 控制面测试覆盖提供者确认、管理员接纳、跨租户 serverId、CAS、账号禁用/重连、插件卸载、MCP 配置漂移和单来源撤销。
- 并发成员会话、他人取消/追问、投递重复、重启、旧 token 重放、预算耗尽、账号忙和无隔离执行器均有端到端负例。
- 用受控假上游计数，证明拒绝请求没有到达上游；检查执行器输入、模型上下文、日志和群消息不存在 token/credentialRoot。
- 每个真实操作适配器需针对所用 CLI/MCP 版本验证只读语义、资源归属和输出过滤；不能用示例服务器测试替代真实适配器准入证据。

实施阶段执行仓库默认验证：`bun install --frozen-lockfile`、`bun test`、`bun run typecheck`；涉及运行代码和发货二进制时执行 `bun run verify`。真实群演练需使用明确授权的测试群和资源，不能借正式负责人的全量权限代替策略验证。

## 12. 本次文档交付边界

本次仅提交设计文档，检查本地源码引用、方案一致性、Markdown 与提交范围。没有运行生产群查询、没有变更群授权或凭据、没有实现上述 API，也没有对 CLI/MCP 做真实认证测试。源码测试/编译门禁留给实施阶段，本次不据文档检查声称运行功能已验证。
