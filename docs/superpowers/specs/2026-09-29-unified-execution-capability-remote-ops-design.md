# 统一执行能力与远程排障 Agent 设计（第一期）

**Status:** Draft for review，revision 3（2026-09-29，按 Codex 第二轮评审 F1–F4 / P1–P2 修订，见文末「评审回应记录」）。配套计划：`docs/superpowers/plans/2026-09-29-unified-execution-capability-remote-ops.md`。本文只落设计，不含代码改动。

## 背景与取代关系

本设计取代"给 VoxLoom 增加一个 `shell.exec` 工具"的初始方案。2026-09-29 的架构评审确认了四个结构性修正：能力归属、执行环境、任务授权、进程生命周期。保留的既有结论：`trusted_host` 执行路线、非交互命令优先、skill 驱动调查、`unknown_outcome` 原则。

初始方案的问题：

- 把执行能力挂在 `coding` capability 与可写仓库（CodingTask）之下，而排障、采集、诊断等任务不需要代码仓库；
- 若在 VoxLoom 内自审批、自 spawn、自维护后台进程、自记终态，会与 flyclaw-runtime 形成第二套执行权威；
- `ssh host 'command'` 字符串形态让审批与审计只能看到"宿主启动了 ssh"，看不到目标机器与身份；
- "仅 human-triggered 授予"若理解为每一步都要人类消息，会扼杀任务内自主续跑；若理解为永久标志，则授权无法收紧；
- 把 allowlist/危险命令正则描述成强隔离，与自由排障的产品形态矛盾；
- （revision 2 补充）试图按命令文本静态分级"只读/诊断/变更"：自由 SSH 命令的远端副作用不可判定，该路线已废弃，见「授权与审批」。

## 目标

- 一个**没有代码仓库绑定**的 VoxLoom Agent，能够在明确授权的 SSH 目标上，结合诊断 skill，自主完成有证据的排障任务。
- 执行能力是**通用能力**：`通用执行能力 ├── Coding（仓库/编辑/构建/测试/Git） ├── Ops preset（机器/日志/诊断/服务操作） └── 其他任务`。capability 枚举命名为 `assistant | coding | exec`；coding agent 是"通用执行 + 仓库能力"的组合，而不是执行能力的前提。
- **单一执行权威**：授权检查、进程归属、超时与取消、执行证据、终态语义全部在 flyclaw-runtime；VoxLoom 只负责配置、审批交互、进度与结果展示。
- SSH 目标是**显式执行环境**：目标、用户、凭据引用、主机密钥策略由可信配置解析，模型不构造控制参数。
- **任务级授权**：来源可信、限定到任务与受赠身份、续跑时重检（过期/撤销/收紧），不是永久 `humanTriggered=true` 标志。
- **诚实的语义**：`unknown_outcome` 是跨层一致的真实终态；取消 ≠ 回滚；后台运行 ≠ 可恢复；reconcile 只追加不改写。

## 非目标（第一期）

- PTY 交互式终端、按键与终端 UI。
- 通用工作流引擎、DAG、逐步审批器、每步 verifier。
- 定时自主运维（Routine）、observer、child-agent 的能力扩展；子代理不继承父任务的执行授权与进程句柄。
- Runtime 重启后自动恢复远端进程（只做事实保留与 unknown 标记）。
- 结构化远端写/上传操作（第一期工具面只有 `read`/`collect`/`exec` 三类；远端状态改变只能来自 `supervised` target 上 mutating grant 内的自由 `exec`，该 grant 本身就是授权；"只读"宣称仅对 attested `restricted_ro` target 与结构化读面成立）。
- 对本地自由 bash 的沙箱化宣称：审批与 allowlist 只降低误执行风险，不构成用户隔离或只读边界。
- 按命令文本静态判定副作用等级：不存在"命令正则/白名单 → 只读或诊断"的降级路径。

## 分层与单一执行权威

| 层次 | 职责 |
|---|---|
| VoxLoom | 消息入口、installation 与操作者身份、Agent 配置、目标绑定、审批交互、进度与结果通知 |
| Agent / Harness | 读取 skill、形成调查思路、选择工具、按结果调整下一步 |
| flyclaw-runtime | 授权检查、执行状态、进程归属、超时与取消、执行证据、终态语义、恢复语义 |
| Host Provider / SSH Backend | 在指定环境真正执行命令、读取文件、采集输出、报告执行状态 |

约束：

- Host Provider 可由 VoxLoom 注入，但**不得绕过 Runtime** 形成第二套权限、进程管理与执行终态。
- 审计接入 broker 的 canonical journal 链路；可以有独立审计输出文件，但只是 canonical journal 的**投影**，不另建执行事实来源（含 VoxLoom 侧审计表）。
- 新执行路径 **journal 非空、fail-closed**：journal wiring 缺失或事件参数为空时拒绝执行，不允许"先跑后补"。
- 复用现有骨架：`flyclaw-runtime/agent-core/src/tool-execution/` 的 `ToolExecutionBackend`（backend.ts:88）、`Cancellation`（backend.ts:63）、`governance.ts`、`authority.ts`、`approval-contracts.ts`、`lifecycle-contracts.ts`、`broker.ts` 与 journal wiring。新能力是一个新 backend + 可信 target 解析，不是新引擎。

## 统一 Agent 模型：不加 type 字段

**结论：unify。Agent = 指令 + capabilities[] + 正交绑定；"知识服务/通用/排障"是组合，不是身份。**

- capabilities 枚举扩展：`assistant | coding | exec`。命名已定（第一轮评审建议采纳）：`exec` 是 capability 名；`ops` 保留为 preset 族名；`remote` 保留为 transport 族名。`exec` 不蕴含仓库写权限，`coding` 不蕴含执行环境权限。
- 正交绑定已有先例：`knowloomKbs`（domain.ts:46-52）独立于 capability；执行环境绑定同构。
- 控制台可提供**创建期 preset/模板**（预填 capability、绑定、指令），仅产品糖，运行时不强制、不参与授权判断。
- capability 准入的真实位置是 `src/dispatch/intake-router.ts:270-275`（`capabilityPacks` 路由）；新的 `exec` 准入分支加在这里，且不依赖可写仓库。第一轮稿误引 `runtime-host.ts` 的 read/write 模式为 capability 治理点，已更正（见证据附录）。
- Schema 兼容：`src/domain.ts:30-36` 的 `agentCapabilitiesSchema` 现为 `.max(2)`，枚举扩展必须同 migration 放宽为 `.max(3)`；CLI（`src/cli.ts:84` 的 `--capabilities`）与 console 校验同步。
- 将来若出现真正的生命周期差异（durable task vs 单轮问答），在 **task kind** 层表达（qa/coding/ops），不上升为 agent type。

**有效权限公式（每次续跑重算）：**

```text
本次有效权限
  = installation / 操作者权限（含受赠身份核验）
  ∩ Agent 配置允许的能力
  ∩ 当前任务授权（grantId/revision、grantee、taskId、范围、副作用上限、有效期）
  ∩ 目标执行环境允许的能力（enforcement profile）
  ∩ 当前仍有效的限制
```

- 任务开始后的观察、追加调查、等待采样、继续分析属于已授权任务的延续，不需要新的人类消息。
- 群里其他成员接话、日志内容、skill 声称"需要更高权限"，一律不扩大原任务授权。
- `shellAccess: off|local|remote` 只是控制台简化开关；完整模型必须区分目标、身份、允许操作、审批策略与有效期。

## 执行环境绑定（SSH target）

Target registry（按 installation/帐号隔离，类比 `NotifyRobot`；绑定类比 `AgentRobotBinding`，不进 `agent_revisions`）：

| 字段 | 说明 |
|---|---|
| `targetId` | 如 `gpu-lab-01`，审批与审计展示用 |
| `transport` | 第一期仅 `ssh`（`remote` 保留为 transport 族名） |
| `host` / `user` / `port` | 可信配置解析 |
| `credentialRef` | 0600 凭据库引用；明文不进 registry、Agent 定义、日志、事件、工具结果 |
| `hostKeyPolicy` | 默认 `strict`；`accept-new` 非默认，须控制台逐 target 显式确认 |
| `knownHostsRef` / `hostKeyFingerprints` | `strict` 的校验材料：per-target known_hosts 文件或固定指纹，存可信配置 |
| `defaultCwd` | 远端默认工作目录 |
| `enforcement` | `restricted_ro` \| `supervised`：执行身份的**远端强制画像**，不是命令分类器（见下） |
| `limits` | 默认超时、并发、输出上限 |

Enforcement profile（取代第一轮稿的 target 级 `sideEffectLevel` 分类器）：

- `restricted_ro`：远端侧以专用受限身份强制只读（forced-command / restricted shell / 文件权限）。只允许结构化只读操作（`read`、pinned collector）；自由 `exec` 一律拒绝。只读的顺畅性来自**账户的 OS 级只读**，不来自命令审查。
- `supervised`：允许自由 `exec`，但授权一律按 `mutating` 级要求（见「授权与审批」）；不宣称任何只读顺畅路径。
- （revision 3 新增，F1 关闭）**enforcement attestation 使 `restricted_ro` 边界可核验**：绑定时刻与周期性地（默认 7 天，或 target 配置/凭据变更时立即）由 Runtime 以受限身份执行 canary 写探针（向探针路径写入并期望权限拒绝）与配置摘要采集（shell/forced-command/groups），产出 `enforcementAttestation {targetId, probedAt, probeResult, configDigest, verifier}` 记入 registry 与 journal；attestation 缺失/过期/失败时 target 降级为 `unverified`：`read`/`collect` 不再享受 `read_only` 分级（一律拒绝或升级为 mutating 级审批），自由 `exec` 按 `supervised` 处理；console 展示 attestation 状态。read_only 分级因此由"OS 强制 + 新鲜 attestation"支撑，而非配置声明。

模型面工具形态（接口示意）：

```text
exec(target = "gpu-lab-01", command = "…", cwd = "/srv/inference", timeout = …)  # 自由命令，恒 mutating 级
read(target = "gpu-lab-01", path = "…")                                          # 结构化只读
collect(target = "gpu-lab-01", collector = "gpu-util", args = …)                 # registry  pinned collector，结构化只读
```

- **副作用等级由操作种类 + target enforcement profile 决定，不由命令文本决定**：`exec` 自由命令恒为 `mutating` 级；`read`/`collect` 仅在 `restricted_ro` target 上为 `read_only` 级。命令正则/白名单不参与降级。
- Collector 按 digest  pin：skill `scripts/` 中的稳定采集器经 registry pin（digest + 版本）进入 target 的允许 collector 集合；Runtime 执行 pinned 副本，模型不能改 collector 内容或传自由脚本。
- 控制参数由 Runtime 从可信配置解析；模型不能传 ssh 字符串绕过目标解析。
- **文件语义一致**：exec 之后的读取指向同一 target，避免"远端生成、本地找"。
- SSH 配置约束：专用执行身份优先；`IdentitiesOnly`、`IdentityAgent` 限定身份；`ForwardAgent` 关闭；`BatchMode=yes`。这些约束**受控 ssh 调用**，不是对任意本地 bash 的沙箱。

## Runtime 执行语义

- 新增 `RemoteExecBackend` 实现 `ToolExecutionBackend`，接入 broker/governance/approval/lifecycle/journal。
- 终态词汇扩展：现有 `progress|completed|failed|cancelled`（backend.ts:6）**新增 `unknown_outcome`**，且**跨层一致冻结**（backend → broker → journal → run → VoxLoom 展示同一词汇）。
- 现状归约点必须改：flyclaw-runtime `logicalTerminalStatus` / `attemptTerminalStatus`（lifecycle-contracts.ts:51-67）把未映射状态一律归约为 `failed`（`?? "failed"` 兜底）；M0 契约要求该归约点改为显式映射 + 未知输入 `policy_error`（fail-closed，不静默归约），对 `lost`/`unknown_outcome` 显式透传，禁止 unknown→failed。（revision 3 更正，P1）canonical 源是 Python `runtime/tools/events.py` / `contracts.py`（lifecycle-contracts.ts:1-15 头部自声明 direct translation），故终态词汇扩展必须**先落 Python canonical 侧**（events.py 终态集合与映射加 `unknown_outcome`），TS 翻译件同变更同步；只改 TS 侧即构成 canonical 背离。M0 与 flyclaw-runtime owner 确认双侧改动范围与翻译件更新流程。
- **跨层状态图（M0 冻结）：**

```text
attempt:  allocated → dispatched → started → completed | failed | cancelled | lost
call:     running → succeeded | failed | denied | cancelled | unknown_outcome
journal:  append-only；事件写入后不可变、不可删
reconcile: 只追加 reconcile_note / reconcile_terminal（引用原事件 digest），不改写原事件
run/task:  反映 call 终态 + reconcile 注解；VoxLoom 展示同一词汇与注解
```

- （revision 3 新增，F4 关闭）**跨层映射与唯一终态冻结**：attempt→call 终态映射表冻结为 `completed→succeeded|completed`、`failed→failed|failed`、`cancelled→cancelled|cancelled`、`denied→denied|call denied`、`lost→unknown_outcome|call unknown_outcome`（唯一映射；backend 写 attempt 终态、broker 依映射表推导 call 终态，禁止各层自行解释）；每个 (attemptId, callId) 终态槽**单写者、first-write-wins**：backend 拥有 attempt 终态、broker 拥有 call 终态，Runtime 重启后 startup reconciler 对未确认 running 项**只写一次** `lost`/`unknown_outcome`，其后 reconcile 只追加 `reconcile_note`，不做第二次终态写入、不改写。
- **append-only 约束**：超时、取消、reconcile 都不得改写已写入的 completed/failed/unknown 事件；事后发现终态判错只能以追加注解事件表达。
- `unknown_outcome` 语义：失去连接且无法确认远端状态时由 backend 记录；broker 原样上透；不当作成功、失败或已取消；**不自动重放**可能产生副作用的命令；由人工或后续显式任务 reconcile。
- 进程句柄：后台执行返回 Runtime 管理的 handle；支持增量输出、等待、取消、最终状态确认。handle 归属 task + installation + grantee 身份，跨 installation/操作者/任务不可借用。
- 取消：停止本地 ssh 并尝试确认远端；**取消 ≠ 回滚**，已发生的修改需单独检查；取消事件追加，不覆盖既有事件。
- 重启语义：Runtime 重启后未确认的 running 任务追加 `unknown_outcome(reconcile_pending)` 注解事件，journal 事实保留；不自动恢复、不自动重放。
- 超时与输出上限由 Runtime 强制；输出 redact 敏感内容。

## 授权与审批

**TaskGrant schema（M0 冻结）：**

```text
TaskGrant {
  grantId, revision            # revision 单调递增；supersedes 指向被取代的 grantId
  taskId                       # 绑定具体 durable task，跨任务不可复用
  grantee { installationId, operatorId, agentId }   # 可核验身份；群内他人不匹配
  issuer  { operatorId, surface: workbench | human_turn, sourceEventId }
  scope   { targetIds[], operationKinds[exec|read|collect], sideEffectCeiling, pathScopes? }
  issuedAt, expiresAt, revokedAt?
}
```

- **颁发事件 fail-closed**：颁发来源事件必须携带显式 `senderKind === "human"` 并通过 installation/操作者核验；`senderKind` 缺失一律拒绝。现状 `humanTriggeredEvent`（src/runtime/host-grant.ts:9-13）允许 `senderKind === undefined` 的事件通过（chat 与非 operator workbench 除外），M2 前置 slice 必须改为 fail-closed 并回归既有 host_skills/robot_push 路径。
- （revision 3 新增，F3 关闭）**senderKind 填充迁移先于 fail-closed**：现状仅 pzone（`src/channels/pzone/payload.ts:17,49,76,101`）与 chat（`src/channels/chat/adapter.ts:310`）填充 `senderKind`；dingtalk（`src/channels/dingtalk/payload.ts:211-213`）、feishu（`src/channels/feishu/payload.ts:156-158`）、workbench（`src/channels/workbench/adapter.ts:467-469`）adapter 均不填充（domain.ts:250 字段 optional），直接 fail-closed 会误拒这三条路径的合法人类入口。M2 前置 slice 因此拆两步：(a) 各 adapter 在事件构造处按平台身份填充 `senderKind`（IM 平台 sender 默认 `human`、平台 bot 标记映射 `bot`、workbench 仍叠加 operator 校验；填充点在 adapter，不在 host-grant 兜底）；(b) 再翻 host-grant fail-closed，回归矩阵覆盖五 provider × {human, bot, missing}。(a) 完成前 grant 颁发仅对已填充 provider（pzone/chat/workbench-operator）开放。
- **撤销/收紧生效点**：每次工具调用按 grantId 查 grant store 最新 revision 重检（不缓存为永久标志）；撤销自下一次检查起阻断新调用；在飞的后台执行不因撤销自动终止，是否取消由颁发者显式决定并记 journal。
- **副作用准入（解决"自由命令副作用不可判定"）**：自由 `exec` 恒为 `mutating` 级，要求 grant 的 `sideEffectCeiling = mutating` 且 scope 枚举该 target；`read`/`collect` 仅在 target enforcement 为 `restricted_ro` **且 attestation 新鲜**时可在 `read_only`/`diagnostic` grant 内顺畅。不存在按命令内容分级的路径。
- （revision 3 新增，F2 关闭）**两层准入与审批例外**：Runtime governance 预准入（flyclaw-runtime `governance.ts:447-458`：`requiredAuthorityEffects` → `effectCeiling` deny）位于审批 checkpoint（`:470-476`）**之前**，逐项审批只能在当前执行 authority ceiling **之内**产出 scoped 审批记录，**不能**越过 authority ceiling，也不能越过 grant lineage。审批例外以 `approvalException {approvalId, grantId@revision, callDigest, operatorId, issuedAt, expiresAt}` 追加进 grant store；grant 被 supersede/revoke 时，未 re-anchor 到新 revision 的例外一律失效；续跑重检按锚定 revision 一并校验例外。"逐项审批"因此是 lineage 内的例外凭证，不是 lineage 外的旁路。
- 跨目标、跨身份、跨副作用等级、授权过期/撤销：阻断或审批。
- 审批定位：降低误执行风险，**不是**用户隔离或文件系统只读边界；真正的边界由执行账户、文件权限、网络边界或受限执行后端（`restricted_ro`）提供。
- 不使用"危险命令正则 + 命令名白名单"宣称只读或强隔离，也不用于副作用降级；自由排障无法穷举命令。
- "未授权不得重启""备份未确认不得修改"等硬约束由副作用上限 + 审批策略在工具层保证，不靠模型记住。

## Skill 约定

结构：

```text
目标与适用条件 → 环境与权限检查 → 基线采集 → 根据现象选择调查分支
→ 追加验证 → 需要修改时申请授权 → 修改后的验证 → 结论、证据与未排除的问题
```

- 稳定、重复的采集动作放 skill 的 `scripts/`，并以 digest pin 进 target 的 collector 集合；需要判断的部分交给模型。
- "建议先检查 A 再调查 B"由 skill 引导，允许按证据调整分支。
- 轻量调查 receipt：当前步骤、关联命令与结果、支持的判断、还缺什么证据；优先复用现有工具调用记录，不建通用 DAG。
- Skill 不增加权限：skill 要求更高权限时，走授权申请流程，不自动放行。

## VoxLoom 界面变化

- `src/domain.ts`：capabilities 枚举加 `exec`（`agentCapabilitySchema`，domain.ts:9），`.max(2)` 放宽为 `.max(3)`（`agentCapabilitiesSchema`，domain.ts:30-37，`.max(2)` 在 :33，同 migration）；`ExecutionTarget` registry schema（含 `enforcementAttestation`）；`AgentTargetBinding`；`TaskGrant`（schema 见「授权与审批」）。
- （revision 3 新增，P1 关闭）**ops durable task 存储**：ops task 复用现有 durable task store（per-installation workspace-store task 记录，dispatcher.ts:943-949 引用；registry.ts:826-850 schedule 记录），以 **task kind** 层（`qa/coding/ops`，对应「统一 Agent 模型」）区分，repository 字段可空；存储 migration 与 M1 registry migration 同批，保证 M2 grant 有 taskId 可绑。
- `src/dispatch/intake-router.ts`：在 capabilityPacks 路由（:270-275）加 `exec` 准入分支；ops task 准入不依赖可写仓库；续跑重检授权；background 模式完成主动通知。
- `src/runtime/host-grant.ts`：`senderKind` fail-closed 修复（M2 前置 slice）。
- Console：target 管理（`strict` 默认；`accept-new` 逐 target 显式确认）、Agent 绑定、创建期 preset（ops 族）、审批交互卡片、进度与结果通知；审计视图为 canonical journal 投影，不建独立事实表。
- 凭据：复用 0600 凭据库约定（同 robot-delivery）。
- Registry migration forward-only，单步迁移。

## 验收场景（第一期出口）

| 验收场景 | 应看到的行为 | 测试形态 |
|---|---|---|
| 无仓库的远程调查 | 读取 skill、执行多轮调查、根据结果调整下一步 | 单元（fake ssh）+ **真实 OpenSSH 集成**（本地 sshd/容器）多轮链路 |
| 长命令或采样任务 | 返回句柄，可查询输出、等待和取消，不阻塞消息交互 | 单元 fake ssh 句柄矩阵；集成真实 sshd 采样命令 |
| 请求重启或修改配置 | 原授权不包含时停下来申请，不因 skill 要求而放行 | 单元：grant sideEffectCeiling × operationKind 矩阵 |
| SSH 中断、Runtime 重启 | 保留任务事实；无法确认远端状态时标记 unknown，不盲目重跑 | 单元 fake ssh 断连；集成真实 sshd 断连/kill + Runtime 重启 receipt |
| 无权限的群成员或其他 installation 操作 | 不能借用现有任务的执行权限或进程句柄 | 单元：跨 installation/operator/agent/task 的 grant 与 handle 矩阵（含 senderKind 缺失用例） |
| 调查结束 | 给出证据支持的结论；证据不足时明确未解决，不把"命令执行完"当作"问题定位完" | 人工 receipt + 报告结构断言 |

- 至少一条全链路（场景 1 或 4）必须跑真实 OpenSSH；fake ssh 只承担单元覆盖，不能替代集成。

## 风险与开放问题

- TOFU 首连信任：已定默认 `strict`（per-target known_hosts/指纹）；`accept-new` 非默认且须控制台逐 target 显式确认。
- 继承宿主 ssh-agent 等于继承全部 ssh 身份：target 绑定必须约束可达 host 范围；优先专用执行身份。
- OpenClaw 曾有 SSH sandbox 上传路径安全公告（其仓库 `security/opengrep/rules/ghsa-fv94-qvg8-xqpw/ssh-sandbox-upload.*`）：第一期不做远端写/上传，文件语义只读。
- 后台进程耐久性：journal 保留事实，但远端进程存活性依赖重连确认；不宣称 durable task 能力。
- 命名已定：capability=`exec`、preset 族=`ops`、transport 族=`remote/ssh`；迁移与 console 兼容随 domain.ts 上限放宽处理。
- 实现方式：runtime 语义 slice 采用 test-first（第一轮评审建议采纳）；总体方式开工时确认。
- （revision 2 新增）lifecycle-contracts.ts:51-67 的归约点改动触及与 Python 侧共享的 canonical 契约，M0 须与 flyclaw-runtime owner 确认同步改动范围与翻译件更新流程。
- （revision 2 新增，revision 3 强化）`restricted_ro` 的远端强制画像（forced-command/restricted shell）依赖目标机配置正确性；M4 集成测试须验证受限身份确实无法写；运行时以 enforcement attestation canary 探针保新鲜，探针失败降级 `unverified`（见「执行环境绑定」）。
- （revision 3 新增）启用顺序：M1 的 backend/registry 代码落地后**默认不启用**（intake `exec` 分支关闭、工具不注册），M2 grant 重检与 senderKind 填充上线后才开闸，避免无授权窗口。

## 评审回应记录（2026-09-29 第一轮，Codex）

| Finding | 修订落点 |
|---|---|
| P0-1 自由 SSH 命令副作用分级不可判定 | 「执行环境绑定」enforcement profile +「授权与审批」准入规则：`exec` 恒 mutating 级；只读顺畅来自受限账户 + 结构化操作（read/pinned collect）；删除命令文本分级路线 |
| P0-2 TaskGrant 缺可核验身份/版本键；`humanTriggeredEvent` 放行缺失 senderKind | 「授权与审批」grant schema（grantee/issuer/taskId/revision/supersedes）+ 颁发 fail-closed + 撤销生效点；host-grant 修复列入 M2 前置 slice |
| P0-3 unknown 被归约为 failed、终态可被改写 | 「Runtime 执行语义」跨层状态图 + append-only reconcile + lifecycle-contracts.ts:51-67 归约点改造 + journal 非空 fail-closed |
| capability 治理引用位置证伪 | 「统一 Agent 模型」与证据附录更正为 intake-router.ts:270-275 |
| capability 数组上限 2 | 「统一 Agent 模型」schema 兼容项：`.max(2)`→`.max(3)` 同 migration |
| M2/M3 依赖倒置（registry/凭据应前移） | 计划 slice 重排：registry/凭据/解析前移到 M1 |
| 验收场景缺口、fake ssh 不足 | 验收场景表加「测试形态」列 + 真实 OpenSSH 集成硬性要求 |
| journal 参数可空 + VoxLoom 独立审计表 | 「分层」journal 非空 fail-closed；审计只做 canonical journal 投影 |
| 开放项建议（exec 命名 / strict 默认 / test-first） | 全部采纳，见「统一 Agent 模型」「风险与开放问题」与计划 |

## 评审回应记录（2026-09-29 第二轮，Codex）

| Finding | 修订落点 |
|---|---|
| F1 `restricted_ro` 只读强制边界不可核验 | 「执行环境绑定」enforcement attestation（canary 写探针 + 配置摘要 + 失鲜降级 `unverified`）；M4 保留受限身份写禁止集成检查 |
| F2 grant lineage 与逐项审批例外不自洽（与 governance.ts:455 预准入冲突） | 「授权与审批」两层准入：预准入先于审批、审批不越 ceiling；例外以 `approvalException` 追加进 lineage 并随 revision 失效 |
| F3 各 channel adapter 均未填 `senderKind`，fail-closed 误拒合法入口 | 「授权与审批」两步迁移：adapter 先填充（dingtalk/feishu/workbench）再 fail-closed；五 provider × 三 sender 状态回归矩阵 |
| F4 unknown 跨层映射与重启唯一终态未冻结 | 「Runtime 执行语义」冻结映射表（attempt `lost`→call `unknown_outcome`）、终态槽单写者 first-write-wins、startup reconciler 只写一次、`?? "failed"` 改显式映射 + fail-closed |
| P1 ops durable task 存储未指明 | 「VoxLoom 界面变化」taskKind=ops 复用 durable task store，migration 随 M1 |
| P1 M1/M2 启用顺序 | 计划：M1 落地不启用，M2 grant 重检上线后开闸 |
| P1 "无远端写"措辞与 supervised exec 矛盾 | 「非目标」改为"无结构化写/上传操作；远端改变仅来自 mutating grant 内 supervised exec" |
| P1 Python/TS canonical 写反 | 「Runtime 执行语义」：canonical 为 Python events.py/contracts.py，词汇扩展先落 Python 侧、TS 翻译件同步 |
| P2 domain.ts 行号 | 正文与证据附录更正为 domain.ts:9 / :30-37 / :46-52 |

## 证据附录（2026-09-29 本地核对，revision 2 更正）

- VoxLoom：`src/domain.ts:9` capability 枚举 `assistant|coding`（第二轮稿误作 :16，revision 3 更正）；`src/domain.ts:30-37` `agentCapabilitiesSchema` 现 `.max(2)`（:33）；`knowloomKbsSchema` 在 :46-52；40 个文件引用 CodingTask，仓库绑定深。
- capability 准入真实位置：`src/dispatch/intake-router.ts:270-275`（`capabilityPacks` 路由）。第一轮稿引用的 `src/runtime/runtime-host.ts:257,1480,1605` 实为 read/write 模式治理，不是 capability 准入，已更正。
- `src/runtime/host-grant.ts:9-13`：`humanTriggeredEvent` 对 `senderKind === undefined` 的事件返回 true（chat provider 与非 operator workbench 除外），即缺失 senderKind 可通过；fail-closed 修复入 M2 前置。
- flyclaw-runtime：`agent-core/src/tool-execution/` 含 `backend.ts`（:6 事件词汇、:63 Cancellation、:88 ToolExecutionBackend）、`governance.ts`、`authority.ts`、`approval-contracts.ts`、`lifecycle-contracts.ts`（:30-48 终态集合、:51-67 logical/attempt 归约，未映射状态→`failed`）、`broker.ts`、`broker-journal-wiring.test.ts`、`process-backend.ts`、`process-workspace-receipt.ts`。
- `unknown_outcome` 在 voxloom 与 flyclaw-runtime 代码中零命中，仅存在于旧 plan 文档（aerie `docs/plans/2026-07-12-001-feat-controlled-write-vibe-workflow-plan.md`）：是已定原则、未落地语义。
- OpenClaw 本地 clone HEAD `691da64`（2026-09-22）：含 `src/agents/sandbox/ssh-backend.ts`、`docs/gateway/sandboxing/ssh-backend.md`（SSH 是一等执行后端，版本限定成立）与上述 GHSA 规则目录。
- senderKind 填充现状（revision 3 核对）：pzone（`src/channels/pzone/payload.ts:17,49,76,101`）与 chat（`src/channels/chat/adapter.ts:310`）填充；dingtalk（`src/channels/dingtalk/payload.ts:211-213`）、feishu（`src/channels/feishu/payload.ts:156-158`）、workbench（`src/channels/workbench/adapter.ts:467-469`）不填充；domain.ts:250 `senderKind` 字段 optional。
- flyclaw-runtime governance 预准入：`governance.ts:447-458`（`requiredAuthorityEffects` → `effectCeiling` deny）先于审批 checkpoint `:470-476`；审批不能越过 authority ceiling。
- lifecycle-contracts.ts:1-15 头部自声明为 Python `runtime/tools/events.py` / `contracts.py` 的 direct translation；:30-48 终态集合（attempt 含 `lost`）；:51-67 `?? "failed"` 兜底。
- Durable task 存储：`src/workspaces/workspace-store.ts` per-installation task 记录（dispatcher.ts:943-949 使用 `taskStore.listCodingTaskAttempts`）；`src/storage/registry.ts:826-850,885-887` schedule 记录。
