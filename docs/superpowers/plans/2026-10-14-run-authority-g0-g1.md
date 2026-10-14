# RunAuthority：G0 不变量矩阵 + G1 纯重构

来源：`docs/superpowers/specs/2026-10-14-capability-grant-architecture-review.md` §4 的 G0 和 G1。基线：`5529038`。约束如下：

- **行为不变。** 不改对外 API、存储 schema、提示文本和投递。
- 每片单独 commit，只在本地，**不 push**。
- 不碰今天平台模型迁移改过的函数：
  - `runtime-host.ts` 的 `start`、`close`、`#dispatch`、`#observeModelAdoption`；
  - `console-server.ts` 的 provisions 和 models 路由；
  - coordinator 的 `#modeFor`、`#observe`、`#publishLogGrowth`；
  - `stream-pump.ts`。

**验证方式**

- 每个切片完成后，运行 `tests/` 下 108 个相关套件（personal-*、private-task-*、channel-*、a2a*、agent-call-*、agent-teams、team-*、routine-*、scheduler-*、dispatcher*、shared-mcp-*、group-sharing、capability-shares、account-share-run、installation-shared-mcp、plugin-snapshots），每个文件单独起一个 bun 进程。
- 对比失败名单与基线；需要真实执行器的套件已经预置 provider bundle。
- `bunx tsc --noEmit` 必须干净。

## 模型

新文件 `src/accounts/run-authority.ts`，只有类型和纯函数：

```ts
export type RunPrincipal =
  | { kind: "account"; accountId: string }        // 用谁的凭据和权限：插件、claim、执行器、知识、machines、自有资源
  | { kind: "host"; hostAccountId: string };      // 前台会话运行：宿主进程自身（平台或账号 worker），不带个人凭据
export type RunRequester =
  | { kind: "account"; accountId: string }        // Console、Workbench，以及经绑定的本人渠道任务
  | { kind: "channel_member"; sender: ChannelSender; accountId: string | null }  // 群成员（账号共享时为未绑定或他人）
  | { kind: "a2a_key"; tokenId: string }
  | { kind: "schedule"; scheduleId: string }
  | { kind: "parent_task"; requestId: string };
export interface RunAuthority { principal: RunPrincipal; requester: RunRequester; delegation: TaskDelegation | null }
export function principalAccountId(a: RunAuthority): string;   // 只对 account principal 返回；host 则抛错
export function requesterAccountId(a: RunAuthority): string | null;
export function authorityForAccount(userId: string): RunAuthority;   // 本人：principal 与 requester 相同
export function describeAuthority(a: RunAuthority): string;          // 测试与 trace 用，不进入提示词
```

规则：

- 一次运行只有一个 principal，`delegation` 只是 principal 的一种来源方式。
- 权限检查读 `principal`。寻址（确认人、投递、会话分隔、追问匹配）读 `requester`；requester 只有 sender 而没有账号时，按现状保持原逻辑。
- G1 不改变任何判定结果：在 requester 与 principal 是同一账号的路径上，两种读法取到的是同一个值。

## G0 不变量矩阵（只加测试）

**文件**：新文件 `tests/run-authority-invariants.test.ts`。可以抽取或复用现有 fixture，例如 `tests/account-share-run.test.ts`、`tests/personal-channel-coordinator.test.ts`、`tests/agent-a2a-inbound.test.ts`、`tests/personal-schedule-host.test.ts`、`tests/agent-call-local.test.ts`、`tests/dispatcher-shared-mcp.test.ts`、`tests/shared-mcp-confirm.test.ts` 里的 helper。不改动任何 `src`。

以表驱动的 `describe` 实现，每行一个准入方式：

| 准入方式 | 运行账号（principal） | 确认人 | 收结果 | 关闭的 gate |
|---|---|---|---|---|
| Console 私人任务 | 本人 | 本人（审批、MCP 确认） | 本人任务页 | 无 |
| 钉钉本人私人任务（群/单聊） | 绑定账号 | 发起人本人（「确认 CODE」只认同一 sender） | 单聊发给本人；群里带个人数据时发安全摘要，全文私信 | 无 |
| 群共享 · MCP（前台） | 宿主进程，MCP 来源账号或平台 | 发起人本人（群内确认，其他 sender 无效） | 本群 | 联网关闭；非名单工具不可见 |
| 群共享 · 账号能力 | 来源账号 X | 无确认动作（需审批的动作已移除） | 本群全文，问题 @发起人 | MCP、知识、machines、agent_call、自修改、计划任务、技能写入 |
| Workbench | 登录账号（必须等于宿主和 Agent 所有者） | 本人（卡片） | 本人 | 无 |
| A2A | key 绑定的账号 | key 所属账号；其他 key 看不到该任务 | 调用方（同一 key） | 与 key 所属账号一致 |
| 计划任务 | 计划所有者 | 所有者 | 任务页 | 停用账号跳过 |
| agent_call 子任务 | 父任务的 principal | 父任务 principal | 父任务 | 不扩大父任务的能力 |
| 前台共享只读 | 宿主（无个人凭据） | 无 | 本群或单聊 | 无个人插件 |

要求：

- 每行至少一个断言。现有测试已覆盖的，可以调用同一 fixture 在矩阵里再断言一次，或者在注释中引用现有测试名并补充矩阵独有的断言。
- 必须补齐三个空白：
  1. 前台共享只读运行不带个人凭据（run input 不含 `pluginResources` 或 `externalMcp`，除非是群共享 MCP）；
  2. 委托运行中 `#liveTask` 按 sender 匹配、按 principal 核对，他人无法接续；
  3. 编码任务的 actor 记录为 sender。
- 文件头写明：这是 G1 的回归基线，**断言的是当前行为**；发现不一致时只记录，不修复。

**验收**：新文件全部通过；其他套件不受影响，因为没有改动 `src`。

## G1-1 类型、service 内部 authority 与各 admit 入口

**文件**：

- 新文件 `src/accounts/run-authority.ts` 和 `tests/run-authority.test.ts`（覆盖纯函数）；
- `src/accounts/personal-tools/service.ts`。

**改动**：

1. `Tracked` 新增 `authority: RunAuthority`，在 `#admitAndStart` 时构造。原有 `userId` 字段**删除**，用编译错误定位所有使用点；无法分清用途的地方，暂留一个只读 getter `principalId`，并在报告中列出。
2. 各入口由各自的参数构造 authority，**公开签名不变**：

   | 入口 | principal | requester |
   |---|---|---|
   | `createTask` | 本人 | 本人 |
   | `admitChannelTask`，无 delegation | 本人 | 本人；当前 service 拿不到 sender，coordinator 会在 G1-2 传入 |
   | `admitChannelTask`，有 delegation | X | `channel_member`，取 `delegation.requester` |
   | `admitA2aTask` | key 账号 | `a2a_key`，tokenId 取自 source 的 connectionScope `a2a:<tokenId>` |
   | `admitScheduledTask` | 所有者 | `schedule` |
   | `startChild` | 父任务的 principal | `parent_task` |

3. 用途替换（以 inventory §B 为准）：
   - **principal**：执行器 target、gate、accounts、admitRequest、team、runtime slot、`isUserEnabled`、`assertRunActionGrant`、native bridge 和 nativeCli、knowledge prepare、MCP owner gate、machines、self ownership 和 schedules、agentCalls 和 artifact port、trace 存储 key。
   - **requester**：`mcpApprovals.create` 的 `userId`，`selfApprovals.create` 的 `userId`，`#delegationSentence` 的发起人部分。在这些路径上 requester 与 principal 当前相同，委托运行则不会产生这两类审批，所以取值不变。
   - 公开的 decide、reply、cancel、task、list 方法签名不变，它们仍以登录用户或 principal 为 key。这属于“可见性”问题，留到 G2 之后再处理。
4. `delegation` 保留在 `Tracked` 中，改为从 `authority.delegation` 读取，gate 判断改用 `authority.delegation !== null`。

**测试**：`tests/run-authority.test.ts`。所有基线套件不新增失败，`tests/run-authority-invariants.test.ts` 全部通过。

## G1-2 coordinator 与 console-server 接线

**文件**：`src/accounts/personal-tools/channel-coordinator.ts`、`src/admin/console-server.ts`（只动 personal-service 和 coordinator 的 wiring），以及必要时的 `src/accounts/personal-tools/service.ts`（新增可选参数）。

**改动**：

1. `#handle`、`#handleShared`、`#parkedPass` 构造 `RunAuthority`：
   - 本人：principal 为绑定账号，requester 为 `channel_member { sender, accountId: 绑定账号 }`；
   - 共享：principal 为 X，requester 为 `channel_member { sender, accountId: null }`，并带上 delegation；
   - Workbench：principal 与 requester 都是本人账号。
2. `#proceed(intake, authority, …)` 取代原来的 `who` 加 `delegation` 两个参数：
   - `admission`、`policyFor`、`admitChannelTask`、`settleIntake`、streaming sink 读 principal；
   - `#sessionScope(authority, intake)`：userId 取 principal；需要成员隔离时，conversationId 追加 `#member:<subjectId>`，条件改为“requester 账号不等于 principal”，结果与现在的“共享”判断等价；
   - `#liveTask(intake, authority)`：按 sender 过滤，再按 principal 核对。
3. `Watch` 新增 `authority`，`delegated` 改为由 `authority.delegation !== null` 推导。
4. `admitChannelTask` 新增可选 `requester`，把 channel_member 传入 service，替换 G1-1 中本人渠道任务的 requester 占位值。
5. console-server 中知识 `platformChannel` 的绑定核对，改为读 authority 的 requester 账号与 principal：仍要求“sender 绑定的账号 = principal”，判定不变。

**测试**：基线套件；重点是 personal-channel-coordinator、account-share-run、private-task-*、workbench-*、channel-private-task-e2e。

## G1-3 dispatcher 前台运行与群共享 MCP

**文件**：`src/dispatch/dispatcher.ts`（只动前台运行的构造和 shared MCP 段，不动 `#handlePrivateTaskInbox`）、`src/dispatch/shared-mcp-run.ts`、`src/dispatch/shared-mcp-confirm.ts`（类型）。

**改动**：

1. 前台运行在调用 `runtime.run` 前构造 `RunAuthority`：
   - principal：`{ kind: "host", hostAccountId }`；群共享 MCP 时为 `account` 来源或平台，取自 `sharedMcpOwner`；
   - requester：`channel_member { sender: 由 event 构造, accountId: senderContext 的绑定账号或 null }`。
2. `prepareSharedMcpRun` 接受 `authority`：owner 取 principal，`SharedMcpRunContext.senderId` 取 requester。router 继续以 senderId 作为确认人，判定不变。
3. 这个 authority 只用于传参和 trace，不进入 run input 与提示词，Runtime 层不改。

**测试**：dispatcher*、shared-mcp-*、dispatcher-shared-mcp、group-sharing-config、installation-shared-mcp，以及基线全集。

## 收尾

- 全部基线套件对比、`tsc`、`console:check`，再在 detached worktree 中跑 `bun run compile` 和 `smoke:compiled`。
- 只在本地 commit，**不 push**；报告 commit 列表和测试结果后停下。
