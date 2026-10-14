# 架构 review：群共享为什么比预期复杂，以及统一能力授予（capability grant）

日期：2026-10-14。性质：只读评审，不改代码。

评审对象：

- 群共享第一轮 `28760de…8196ce5`；
- 第二轮 `14c8f17…6a5b993`；
- 设计 `docs/superpowers/specs/2026-10-13-group-capability-delegation-design.md`。

## 1. 结论

复杂度主要不是群共享本身带来的。根本原因是：**系统里“谁的凭据”“谁发起”“结果发给谁”这三件事，从来没有被建模成一个对象。**

- 个人运行把这三件事都压在同一个 `userId` 上。
- MCP 有一个真正的授予对象（每次运行的 grant），插件没有。
- 安全检查跟着各条执行路径散落在各处。

于是，每增加一种“代谁用能力”，都要在三层身份、两条能力路径、两条执行路径上各开一个分叉。

你提的三点都成立，但需要补两点：

1. **执行路径二分**：前台同步运行与私人任务异步运行，两边的确认、投递、会话规则互不相通。
2. **配置的归属跟着进程拓扑走**：配置存在哪里、由哪个进程读写，取决于 root/worker 的拓扑，而不是取决于“谁有权”。

抽出统一的 capability grant，可以把群共享、私人任务、A2A、计划任务都变成“同一个对象的不同配置”。但它解决不了原生 CLI 无法区分读写这个**能力粒度**问题，也不应该一次性迁移。

## 2. 复杂度来源（对照三点核对）

### 2.1 身份分散在三层：成立，问题更深一层

| 层 | 现状 | 本批工作中的代价 |
|---|---|---|
| 钉钉成员 | `ChannelSender {clientId, corpId, subjectKind, subjectId}`，经绑定解析为账号 | 未绑定成员要绕开绑定等待；成员隔离要在 session key 上手工追加 `#member:<subjectId>` |
| 平台账号 | 运行用户 `userId` 同时承担凭据所有者、审批人、会话 key、taint key、MCP 确认人、投递目标等职责 | 账号能力模式要把“运行账号 = 来源 X”和“发起人 = 成员”拆开。运行账号的约 10 处用途要逐一判断，哪些属于权限、哪些属于寻址（S8 改了 coordinator、service、ledger 和 control-store） |
| tenant registry | installation、Agent、连接的所有权由“存在哪个 registry”隐式决定（`agentOwnerId = hostAccountId`）；平台侧是一个伪 owner | 配置写在宿主 registry，插件授权在平台控制库；worker 读不到控制库，所以 S7 只能在运行时由 root 复核插件。coordinator 必须重读平台 registry，`private-task-channel` 也要对 worker 的提交做二次校验 |

更深一层的问题是：**权限没有一个显式主体**。各处检查用的都是 `userId` 相等：

- `native-cli-host` 的 `scope.userId === input.userId`；
- `claimProvider`；
- `capture(initiatorUserId)`；
- MCP 的 `ownerAccountId === tracked.userId`；
- 知识的 sender 绑定与运行用户一致。

这些检查在“只有本人”时是安全的，但一旦出现“代用”就必须逐个改写。改绑和失效也各有一套机制：

- `bindingEpoch`；
- MCP 的 fingerprint；
- 插件的 generation；
- installation 的 revision；
- 每次调用的 guard 重读。

它们都是同一件事（授予已不再有效）的不同表达。

### 2.2 MCP 与 plugin 两条路径：成立，这正是出现两种并列模式的直接原因

| 维度 | MCP | 插件（a1/dws/github） |
|---|---|---|
| 授予对象 | 每次运行一个 `McpRunGrant`（loopback token 加 server 列表），可撤销 | 没有授予对象，只有 `RunPluginSnapshot`（按运行用户捕获）和 provider claim |
| 粒度 | 每个工具都能判定读写（annotation、allow/deny/confirm） | 原生 CLI 是自由 argv，无法区分读写；只有 6 个遗留结构化动作 |
| 确认 | 写工具逐次确认（私人任务发确认码，群共享在群内确认） | 遗留写动作走 Console 审批；原生 CLI 没有确认 |
| 凭据隔离 | 凭据只在宿主进程，执行器只拿到 grant token | 凭据目录绑定运行用户，经 native bridge 和 claim 使用 |
| 审计 | stdout 审计行；群共享写调用另有持久审计（S6） | 任务 trace；没有逐次调用的持久审计 |

群共享被拆成「选定 MCP」和「账号能力」两种模式，根本原因是两种能力的**可授予粒度不同**：

- MCP 能精确到工具和读写；
- 插件只能整块授予，并且只能借用账号身份运行。

执行路径也随之分开：MCP 走前台共享会话，插件必须走私人任务。所以“做了两遍”同时发生在授权层和执行层。

### 2.3 安全兜底散落：成立

本批工作中，同一类保护分布在下列位置：

| 保护 | 位置 |
|---|---|
| 可见性与读写判定、名单、guard、调用和结果额度 | `mcp/mount-server.ts` |
| 凭据范围（owner scope） | `mcp/mount-host.ts` |
| 资格判定、关闭联网、确认回复截获 | `dispatch/dispatcher.ts` |
| guard 的条件 | `dispatch/shared-mcp-run.ts` |
| 群内确认、每小时额度 | `dispatch/shared-mcp-confirm.ts` |
| 配置校验、两级确认 | `admin/admin-service.ts` |
| fingerprint、配置审计、写调用审计 | `storage/registry.ts` |
| 来源复核、并发额度、公开投递 | `accounts/personal-tools/channel-coordinator.ts`、`channel-share-source.ts` |
| 委托运行的 6 处 gate（MCP、知识、machines、自修改、计划任务、子任务） | `accounts/personal-tools/service.ts` |
| 插件过滤 | `control-store.ts`、`plugin-snapshots.ts` |
| worker 提交校验 | `accounts/private-task-channel.ts` |

确认机制同样分散：

- 私人任务的 MCP 确认（`McpApprovals`）；
- 群共享写确认（router）；
- Console 审批（遗留动作）；
- 自修改审批（`SelfApprovals`）。

四套机制，审批人规则各不相同。审计有三处去向：

- stdout 审计行；
- registry 审计表；
- 任务 trace。

后果是：新功能要逐项回答“这一路还漏了哪个 gate”。例如委托运行里 MCP、知识、machines、自修改、计划任务、子任务这 6 个开关，是靠人工逐个想到的。它们是“默认全开、逐个关闭”，而不是“默认无、按授予打开”。

### 2.4 补充一：执行路径二分

前台共享会话（同步，dispatcher）和私人任务（异步，ledger、coordinator、service）在以下方面各有一套规则：

- 会话 key：`:public-read` 与 SessionScope；
- 投递：流式卡片与 outbox 加 taint 改投；
- 确认：前台 lane 截获与 coordinator `#followUp`；
- 失败与回退：`needsPersonalCapability` 转私人任务。

这一点和身份、能力问题叠加，结果是 2×2 种组合。群共享本批实际用到其中两种。

### 2.5 补充二：配置的归属跟着进程拓扑走

配置放在哪里，是由“哪个进程能读写”决定的：

- installation 字段放在宿主 registry，因为 worker 只能写自己的 registry；
- 插件授权放在 root 控制库；
- MCP 设置放在各 tenant 的 settings。

正确的依据应当是“谁有权决定”。由于依据错了，同一个“群共享”的配置被拆在三处，读取时要跨进程复核。

## 3. 统一 capability grant：模型与覆盖面

### 3.1 模型（草案）

```ts
interface CapabilityGrant {
  grantId: string; revision: number; status: "active" | "suspended" | "revoked";
  principal: { kind: "account"; accountId: string } | { kind: "platform" };   // 谁的凭据
  audience:                                                                   // 谁可以调用
    | { kind: "self" }                                                         // 私人任务
    | { kind: "installation_members"; installationId: string; bindingEpoch: number }
    | { kind: "a2a_key"; keyId: string }
    | { kind: "schedule"; scheduleId: string }
    | { kind: "child_of"; parentGrantId: string };                             // agent_call 削减
  capabilities: Array<
    | { kind: "mcp_tool"; serverId: string; tool: string; access: "read" | "write" }
    | { kind: "plugin_action"; actionId: string }                              // 结构化动作
    | { kind: "plugin_native"; pluginId: string }                              // 粗粒度：原生 CLI 整块
    | { kind: "knowledge"; kbId: string } | { kind: "machine"; machineId: string }
    | { kind: "self_op"; op: string } | { kind: "web" } | { kind: "schedule_write" }>;
  policy: {
    confirmWrites: "requester" | "principal" | "none";
    delivery: "requester_private" | "audience_public";
    budgets: { perRun?: number; perRunWrites?: number; perHourWrites?: number; concurrentRuns?: number };
    network: boolean;
  };
  bindings: { fingerprints: Record<string, string>; pluginGenerations: Record<string, number> };  // 失效判定
  issuedBy: "principal" | "operator" | { accountId: string }; issuedAt: number;
}

interface RunAuthority {          // 准入时一次解析，运行期不变
  principal: CapabilityGrant["principal"];
  requester: ChannelSender | { accountId: string } | { a2aKey: string } | { scheduleId: string };
  grantIds: string[];             // 必须来自同一个 principal（保持“一次运行只有一个权限来源”）
}
```

**执行侧**：一个宿主侧的“能力代理”统一提供以下职责，是 MCP mount proxy 的推广：

- 每次运行签发 token；
- 每次调用重新校验 grant；
- 一个确认 router，审批人由 `policy.confirmWrites` 决定；
- 一个额度计数器；
- 一个持久审计去向。

插件的结构化动作也以工具的形式经同一个代理暴露。原生 CLI 作为 `plugin_native` 这种显式的粗粒度能力保留，并在授予预览中单独标出。

### 3.2 现有功能如何变成配置

| 功能 | 现状 | 作为 grant 的配置 |
|---|---|---|
| 私人任务 | 隐式：运行用户 = 凭据 = 审批人 = 投递对象 | `principal = X`，`audience = self`，能力为 X 已安装的插件、自有 MCP、知识等（由隐式 grant 自动派生），`confirmWrites = principal`（此处等于本人），`delivery = requester_private` |
| 群共享 · MCP | installation 上的 `sharedMcp`、`groupShareMode = mcp`、专用 guard、router | `audience = installation_members`，能力为选中的 `mcp_tool`，`confirmWrites = requester`，`delivery = audience_public`，`network = false` |
| 群共享 · 账号能力 | `groupShareMode = account`、delegation 和 6 处 gate | 同一个 audience，能力为 `plugin_action` 或 `plugin_native`。**两种模式合并为一个能力列表**（同一 principal 的 MCP 工具与插件可以并存），模式字段消失 |
| A2A | `admitA2aTask` 以 key 所属账号运行，能力等于该账号的全部能力 | `audience = a2a_key`，能力可以收窄（受限 key），`delivery` 回给调用方 |
| 计划任务 | 以 schedule 所有者运行 | `audience = schedule`，能力在创建计划时冻结 |
| agent_call 子任务、共享 Agent | 各自的特殊规则 | `child_of`：只能从父 grant 中削减，不能扩大 |
| 来源知情与撤回 | `capability-shares` 专用 API | 按 principal 列出 grant，撤回就是 revoke。operator 配置与账号自配只是 `issuedBy` 不同 |

这样，“新增一种代用方式”就是新增一种 audience，或调整 policy 的默认值，不再是新开分叉。2.3 节中逐个关闭的 gate，会变成“默认无，按能力列表打开”。

**它解决不了的**：

1. **原生 CLI 的读写粒度**：它仍然只能整块授予 `plugin_native`。要做到逐命令确认，需要 a1/dws 提供结构化操作清单。
2. **执行路径二分**：前台与异步仍然是两条路径。但它们会和权限正交：路径按需要选择，不再由模式决定。确认和投递统一由 policy 驱动。

## 4. 收敛切片（不实现，只给方向）

| 切片 | 内容 | 风险与控制 |
|---|---|---|
| G0 不变量与刻画测试 | 把现有不变量写成测试矩阵，覆盖私人任务、群共享两种模式、A2A、计划任务、子任务；内容包括“一次运行一个 principal”、谁能确认、谁收结果、哪些 gate 关闭 | 低风险；它是后续每一片的回归基线。注意：真实执行器相关的套件在本工作区依赖环境 |
| G1 引入 `RunAuthority`（纯重构） | 在所有准入点（dispatcher 前台、coordinator、A2A、schedule、workbench）解析出 `{principal, requester}`，把以 `userId` 相等实现的权限检查改为读取 `authority.principal`，寻址改为读取 `authority.requester`；行为不变 | 中风险：触点多（service、control-store、native-cli-host、ledger）。逐个准入点推进，每片只换一个入口 |
| G2 grant 存储与解析 | root 控制库新增 grant 表和解析器；群共享配置双写到 installation 字段和 grant，读取以 grant 为准；`capability-shares` 改为按 principal 查询；失效判定（fingerprint、generation、epoch）集中到解析器 | 中风险：迁移线上配置；worker 需要经现有 IPC 读取解析结果；保留旧字段，以便回读兼容 |
| G3 统一能力代理 | 把 mount proxy 推广为能力代理：插件结构化动作作为工具接入；统一确认 router（requester 或 principal）、统一额度、统一持久审计；原生 CLI 作为显式粗粒度能力经代理登记 | 高风险：动到私人任务的工具路径；需要 G0 的全覆盖，以及 personal-executor 真实执行器套件的环境 |
| G4 合并群共享模式 | 一个群一个 grant，能力列表混合 MCP 与插件；Console 改为单一列表；`groupShareMode` 弃用 | 中风险：UI 与文档迁移；执行路径按能力自动选择（含插件时走任务） |
| G5 A2A、计划任务、子任务走 grant | 受限 A2A key；计划任务冻结能力；子任务削减 | 中风险：A2A 现在默认全量能力，收窄会改变外部调用方的可用能力，需要显式迁移 |

**建议**：

- **现在**：做 G0 和 G1。成本可控，并且立刻降低下一次“代用”需求的改动面。
- **G2 到 G3**：等下一个真实需求出现时再做，例如跨账号出借 MCP、受限 A2A key、原生 CLI 结构化写确认。
- **不要大爆炸式迁移**：每一片保持“一次运行一个权限来源”和现有对外行为，用 G0 矩阵把关。

## 5. 对三点观察的回应摘要

1. **身份分散在三层**：成立。更准确的表述是“权限没有显式主体，`userId` 身兼数职”，修复入口是 G1 的 `RunAuthority`。
2. **MCP 与 plugin 两条路径**：成立，而且是两种并列模式的直接原因。统一 grant 和能力代理（G3、G4）可以把两种模式合成一个列表。但插件（原生 CLI）的粒度问题仍在，需要供应方提供结构化操作。
3. **安全兜底散落**：成立。现状是默认全开、逐个关闭，应当改为默认无、按授予打开；确认、额度、审计各收敛为一处（G3）。

补充的两点：执行路径二分（2.4）、配置归属跟着进程拓扑走（2.5）。前者在统一 grant 后与权限正交；后者靠 G2 把 grant 放在 root、按 principal 授权来消除。
