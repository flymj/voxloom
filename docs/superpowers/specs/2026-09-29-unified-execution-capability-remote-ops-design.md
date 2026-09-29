# 统一执行能力与远程排障 Agent 设计（第一期）

**Status:** Draft for review，revision 7（2026-09-29，按 Codex 第六轮评审修订：可信 Run assembly 的 grantContext/registry 快照来源、ops authority boundary 与可信人工审批通道（强制 manual checkpoint）、backend 二次复验失配终态冻结、waives target 条目版本化（含删除重建单调版本）、namespace 隔离扩至 callId 直达 reconciliation 与 canonical 声明字段、phase-1 内置 collector 范围与 M4 交付统一、只读表述收窄为探针矩阵+成员关系 containment、M2 开闸前最小可信创建入口，见文末「评审回应记录」）。配套计划：`docs/superpowers/plans/2026-09-29-unified-execution-capability-remote-ops.md`。本文只落设计，不含代码改动。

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
- 结构化远端写/上传操作（第一期工具面只有 `read`/`collect`/`exec` 三类；远端状态改变只能来自 `supervised` target 上 mutating grant 内的自由 `exec`，该 grant 本身就是授权；"只读"宣称仅对 attested `restricted_ro` target 与结构化读面成立（探针矩阵路径写禁止 + 逐读 containment，不作全范围 OS 级只读宣称）。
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

- `restricted_ro`：远端侧以专用受限身份强制只读（forced-command / restricted shell / 文件权限）。只允许结构化只读操作（`read`、pinned collector）；自由 `exec` 一律拒绝（**无升级路径**：attestation 失败时亦然，见第三条）。只读的顺畅性来自**受限身份的强制配置**（探针矩阵验证其覆盖路径的写禁止；矩阵外路径的可写性由 backend 逐读 containment 强制，见第三条），不来自命令审查。
- `supervised`：允许自由 `exec`，但授权一律按 `mutating` 级要求（见「授权与审批」）；不宣称任何只读顺畅路径。target 从 `restricted_ro` 改判 `supervised` 只能由 operator 在 console 显式修改 registry（记 journal、需重新绑定确认），不存在自动降级回退。
- （revision 6 重写，F1 残余关闭）**读范围 containment 由 backend 强制，attestation 只提供新鲜性**：`read`/`collect` 的安全性不依赖探针——RemoteExecBackend 对每次读执行 containment 强制：目标侧解析符号链接后要求 resolved path ⊆（grant `pathScopes` ∩ target `pathScopes`），越界一律 deny（与 attestation 状态无关）；因此"根目录不可写 ≠ 子树/挂载点/符号链接目标不可写"不构成读面缺口；containment 仅证明路径成员关系，不证明远端路径不可写（第六轮 F1）。`pathScopes` 对 `restricted_ro` target 为绑定时刻**必填**（无默认整target读；缺失/空即 read 拒绝），对 `supervised` 可选（exec 不依赖它）。**collect 的 containment 契约**：phase 1 `collect` 仅允许 Runtime 内置 collector（路径行为经审计、冻结在代码中，逐 collector 可核查 containment）；第三方/pinned 脚本 collector 推迟 phase 2，须附声明式 path manifest（pin 时冻结）且 backend 在执行前逐 manifest 条目强制 containment，运行期越界即终止并记 journal（第五轮 P1 collect）。
- （revision 6 重写，F1 残余/P2 supervised 关闭）**enforcement attestation 状态模型**：attestation（受限身份写探针）**仅适用于 `restricted_ro`**；`supervised` target 的 `attestationStatus` 恒为 `n/a`（不适用），其安全依赖 grant ceiling + 审批而非写禁止宣称。registry target 记录持两个字段——配置值 `enforcement ∈ {restricted_ro, supervised}` 与运行时派生 `attestationStatus ∈ {fresh, stale, failed, missing, n/a}`（由最近一次 `enforcementAttestation` 推导；`unverified` 是 `attestationStatus ∉ {fresh, n/a}` 的简称，不是 enforcement 的第三值）。绑定时刻与周期性地（**冻结默认 7 天**，per-target `attestationIntervalDays` 覆盖，或 target 配置/凭据变更时立即）由 Runtime 以受限身份执行 (i) **probe vector** canary 写探针（覆盖每个 target `pathScopes` 根目录 + 每根目录一层子目录 + 配置列明的挂载点，期望写入被权限拒绝）与 (ii) 配置摘要采集（shell/forced-command/groups），产出 `enforcementAttestation {targetId, probedAt, probeVector, probeResult, configDigest, verifier}` 记入 registry 与 journal。**宣称范围冻结**：fresh attestation 仅支撑两条宣称——probe matrix 路径上的 OS 级写禁止、配置摘要新鲜；**不作**全范围只读宣称（路径内可写性由 backend 逐读 containment 独立强制，第五轮 F1 残余）。stale/failed/missing 时 target 为 `unverified`：`read`/`collect` **一律拒绝**（无审批升级例外——`waives` 不能补 ceiling/attestation，升级路径不可执行，第五轮 P1），自由 `exec` **仍一律拒绝**（不存在"按 supervised 处理"的回退）；console 展示两个字段与 probe 覆盖范围。残余风险声明：OS 级强制依赖目标机配置正确性，attestation 降低但不消除 misconfiguration 风险，故 M4 集成须以 probe vector 路径矩阵（非单 canary）验证写禁止。

模型面工具形态（接口示意）：

```text
exec(target = "gpu-lab-01", command = "…", cwd = "/srv/inference", timeout = …)  # 自由命令，恒 mutating 级
read(target = "gpu-lab-01", path = "…")                                          # 结构化只读
collect(target = "gpu-lab-01", collector = "gpu-util", args = …)                 # registry  pinned collector，结构化只读
```

- **副作用等级由操作种类 + target enforcement profile 决定，不由命令文本决定**：`exec` 自由命令恒为 `mutating` 级；`read`/`collect` 仅在 `restricted_ro` target 上为 `read_only` 级。命令正则/白名单不参与降级。
- Collector pin（phase 2 生效）：skill `scripts/` 中的稳定采集器经 registry pin（digest + 版本）进入 target 的允许 collector 集合；Runtime 执行 pinned 副本，模型不能改 collector 内容或传自由脚本。phase-1 `collect` 仅开放 Runtime 内置 collector，本 pinning 流程与相应 M4 交付清单自 phase 2 起生效（第六轮 closure 4）。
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
reconcile: 只追加 reconcile_note / reconcile_terminal（引用原事件 digest；reconcile_terminal 仅用于启动时一次性终态推导，其后纠正只以 reconcile_note 追加），不改写原事件
run/task:  反映 call 终态 + reconcile 注解；VoxLoom 展示同一词汇与注解
```

- （revision 6 重写，F4 残余关闭）**跨层映射与唯一终态冻结**：attempt→call 终态映射表冻结为 `completed→succeeded`、`failed→failed`、`cancelled→cancelled`、`lost→unknown_outcome`（唯一映射；`denied` 是 **call 层独有**终态，由 governance/approval 在 attempt 分配前拒绝产生，attempt 终态集合不含 denied，映射表不列）；backend 拥有 attempt 终态，call 终态由 broker 依映射表统一推导，禁止各层自行解释。**单写者**：call/admission/attempt/receipt 事实的 canonical writer 是 `JournalToolLifecycle`（flyclaw-runtime `tool-lifecycle.ts:94-95`；现有 guard `:499-501` **不充分**——它要求终态且已有 `canonical_receipt`，底层 transition `:544-577` 只阻止改成*不同*终态、同状态仍可写新 payload，故无条件终态槽单写列为 M1 实现条件，见下）；每个 (attemptId, callId) 终态槽 first-write-wins，Runtime 重启后 startup reconciler 经同一 writer 对未确认 running 项做**一次性** `lost`（attempt）+ `unknown_outcome`（call）推导写入，其后 reconcile 只追加 `reconcile_note`（引用原事件 digest），不做第二次终态写入、不改写。**恢复执行者与顺序冻结**：exec 路径（backend namespace `remote-exec`）的 attempt/call 只由 TS `JournalToolLifecycle` 链恢复——TS startup reconciler 依映射表对未确认 running 项（含 Python recovery 置为 suspended 的 call）做一次性终态推导写入；Python recovery/reconcile 路径（runtime/tools/execution.py:469-517、561-604）在 M0/M1 加 namespace 过滤，**不写不改写** exec 路径 attempt/call 终态（消除 suspended 被改写为 succeeded 的现存路径）；过滤落地前 exec 路径不得启用。**持久化 namespace 标识冻结**（第五轮 F4 残余）：现有 attempt 契约（contracts.py:361-374）与写入（tool-lifecycle.ts:299-319）均无 namespace 字段，过滤依据不得依赖内存态——attempt 记录在 M1 增加持久化 `backendNamespace` 字段（Python canonical 先行、forward-compatible：missing/unknown = legacy namespace）；Python recovery/reconcile 扫描仅处理 `backendNamespace ∉ {remote-exec}` 的 attempt，TS reconciler 仅处理 `= remote-exec`，分工与单写顺序以此字段为准；字段落地前 exec 路径不得启用。隔离同时覆盖按 callId 直达的 `apply_reconciliation`（execution.py:527,588）：其写终态前必须先回查 `active_attempt_id` 关联 attempt（含 execution.py:499-505 清空后的回查）并跳过 remote-exec 的 call；`backendNamespace` 为 canonical schema 的**声明字段**（contracts.py:38-39 禁止未声明附加字段），TS parse/dump（lifecycle-contracts.ts:92）与投影写入（tool-lifecycle.ts:299）同批更新；missing=legacy 仅指新版读取兼容旧记录，不指旧 canonical 自动接受新字段（第六轮 closure 3）。**终态槽写保护实现条件**（flyclaw-runtime owner 协调，M1）：无条件终态槽单写（不论 receipt 存在与否、不论同状态 payload，第二次终态写入一律拒绝）；落地前本文不宣称现有 guard 已具备该保证。
- **append-only 约束**：超时、取消、reconcile 都不得改写已写入的 completed/failed/unknown 事件；事后发现终态判错只能以追加注解事件表达。
- `unknown_outcome` 语义：失去连接且无法确认远端状态时由 backend 记录；broker 原样上透；不当作成功、失败或已取消；**不自动重放**可能产生副作用的命令；由人工或后续显式任务 reconcile。
- 进程句柄：后台执行返回 Runtime 管理的 handle；支持增量输出、等待、取消、最终状态确认。handle 归属 task + installation + grantee 身份，跨 installation/操作者/任务不可借用。
- 取消：停止本地 ssh 并尝试确认远端；**取消 ≠ 回滚**，已发生的修改需单独检查；取消事件追加，不覆盖既有事件。
- 重启语义：Runtime 重启后 startup reconciler 对未确认 running 项做一次性终态推导写入（attempt `lost` → call `unknown_outcome`，见上一条单写者约束），journal 事实保留；其后纠正只以追加 `reconcile_note` 注解表达；不自动恢复、不自动重放。
- 超时与输出上限由 Runtime 强制；输出 redact 敏感内容。

## 授权与审批

**TaskGrant schema（M0 冻结）：**

```text
TaskGrant {
  grantId, revision            # revision 单调递增；supersedes 指向被取代的 grantId
  taskId                       # 绑定具体 durable task，跨任务不可复用
  grantee { installationId, operatorId, agentId }   # 可核验身份；群内他人不匹配
  issuer  { operatorId, surface: workbench | human_turn, sourceEventId }
  scope   { targetIds[]（条目为 targetId@configVersion）, operationKinds[exec|read|collect|handle_read|handle_cancel], sideEffectCeiling, pathScopes（restricted_ro target 必填、supervised 可选） }
  issuedAt, expiresAt, revokedAt?
}
```

- **颁发事件 fail-closed**：颁发来源事件必须携带显式 `senderKind === "human"` 并通过 installation/操作者核验；`senderKind` 缺失一律拒绝。现状 `humanTriggeredEvent`（src/runtime/host-grant.ts:9-13）允许 `senderKind === undefined` 的事件通过（chat 与非 operator workbench 除外），M2 前置 slice 必须改为 fail-closed 并回归既有 host_skills/robot_push 路径。
- （revision 5 重写，F3 关闭）**senderKind 填充迁移先于 fail-closed**：现状仅 pzone（`src/channels/pzone/payload.ts:17,49,76,101`）与 chat（`src/channels/chat/adapter.ts:310`）填充 `senderKind`；dingtalk（`src/channels/dingtalk/payload.ts:211-213`）、feishu（`src/channels/feishu/payload.ts:156-158`）、workbench（`src/channels/workbench/adapter.ts:467-469`）adapter 均不填充（domain.ts:250 字段 optional）。现状真实资格（host-grant.ts:9-13）：chat 被策略恒判非 human-triggered（共享 chat 面不是 grant 颁发面）；dingtalk/feishu 以 missing senderKind **直接通过**；workbench 仅 operator 通过。故过渡期 grant 颁发资格由 grant-service 显式 allowlist **分阶段**执行（不依赖 host-grant 现状）：phase 1（M2 前置 slice 起）仅 pzone（senderKind=human）；workbench-operator 入口**仅当** workbench adapter 的 `senderKind=human` 填充与 operator 会话核验落地并通过回归后（即在 slice (a) 内完成）才启用，填充前不启用、无例外规则；chat 保持策略性关闭，dingtalk/feishu 待 (a)+(b) 后开放；每个颁发事件一律校验 `senderKind === "human"`。M2 前置 slice 拆两步：(a) 各 adapter 在事件构造处按**平台信号映射表**填充 `senderKind`（逐 provider 列明信号来源；无可靠 bot/human 信号的 provider 一律填 missing、在 grant 颁发处 fail-closed，**不得默认 human**；workbench 仍叠加 operator 校验；填充点在 adapter，不在 host-grant 兜底）；(b) 再翻 host-grant fail-closed，回归矩阵覆盖五 provider × {human, bot, missing} 与分阶段 allowlist 入口。
- **撤销/收紧生效点**：每次工具调用按 grantId 查 grant store 最新 revision 重检（不缓存为永久标志）；撤销自下一次检查起阻断新调用；在飞的后台执行不因撤销自动终止，是否取消由颁发者显式决定并记 journal。
- **副作用准入（解决"自由命令副作用不可判定"）**：自由 `exec` 恒为 `mutating` 级，要求 grant 的 `sideEffectCeiling = mutating` 且 scope 枚举该 target@configVersion（缺枚举可由 mutating ceiling 内的 `approvalException.waives` 补齐，ceiling 本身无审批替代路径）；`read`/`collect` 仅在 target enforcement 为 `restricted_ro` **且 attestationStatus 新鲜**时可在 `read_only`/`diagnostic` grant 内顺畅，读面 = grant `pathScopes` ∩ target `pathScopes`（backend 目标侧解析符号链接强制 containment、越界一律 deny，与 attestation 状态无关）；`pathScopes` 对 `restricted_ro` target 绑定时刻必填、缺失/空即 read 拒绝；`collect` phase 1 仅内置 collector（见「执行环境绑定」）。不存在按命令内容分级的路径。
- （revision 4 重写，F2 关闭）**两层准入与审批例外**：Runtime governance 预准入（flyclaw-runtime `governance.ts:447-458`：`requiredAuthorityEffects` → `effectCeiling` deny）位于审批 checkpoint（`:470-476`）**之前**，逐项审批只能在当前执行 authority ceiling **之内**产出 scoped 审批记录，**不能**越过 authority ceiling，也不能越过 grant lineage。审批例外以 `approvalException {approvalId, grantId@revision, callDigest, operatorId, issuedAt, expiresAt, waives}` 追加进 grant store，`waives` **仅**取当前 grant ceiling 内的缺枚举补项（`targetIds` 子集补加且以 targetId@configVersion 版本锚定、`operationKinds` 子集补加），**不含** `sideEffectCeiling` 或任何 ceiling 字段：自由 `exec` 的 `sideEffectCeiling = mutating` 要求（上一条）不存在审批替代路径，审批只能补"target 未枚举/操作种类未枚举"。grant 被 supersede/revoke 时，未 re-anchor 到新 revision 的例外一律失效；续跑重检按锚定 revision 一并校验例外。"逐项审批"因此是 lineage 内的例外凭证，不是 lineage 外的旁路。waives 的 target 条目锚定 checkpoint propose 时刻读取的 registry 快照版本（即缺枚举时的版本取值）；target 配置变更后 waiver 随 grant scope 条目一并失效，恢复仅 grant 重颁；同一 target id 删除重建延续单调 configVersion，旧 waiver 不得命中重指向/重建后的新 target（第六轮 closure 2）。
- （revision 6 重写，P0-1 残余关闭）**exec 路径逐次强制授权落点 = 准入级 preflight**：强制授权检查位于 **broker 准入阶段、attempt 分配之前**（`execPreflight`，与 checkpoint propose 同段 broker.ts:968-980，先于 attempt 分配 broker.ts:1115-1136），不依赖可选的 permission_checker（governance.ts:388-431），也不依赖可被 `host_user` authority 分支跳过的 resource checker（governance.ts:530-537）。preflight 强制清单：ToolBrokerScope 非空且携带 `grantContext`；grantId@revision 有效且未撤销；`grant.taskId` == 当前 call 的 taskId；`grant.grantee` == 当前 run 的 grantee 身份（installationId+operatorId+agentId 三元比较）；target@configVersion ∈ grant scope 条目 ∪ 生效 `approvalException.waives`；operationKind ∈ scope.operationKinds；sideEffectCeiling 满足。任一缺失按下一条分流。**可信 grant 上下文传递**：ToolBrokerScope 扩展 `grantContext {grantId, revision, taskId, grantee, targetConfigVersions}`（M1/M2 实现条件，flyclaw-runtime owner 协调；现有 scope governance.ts:350-388 与 backend 入参 broker.ts:2098-2155 无该上下文）；`grantContext` 落地前 exec 路径工具不得注册（开闸条件）。`RemoteExecBackend` pre-exec 降为**第二道复验**：复验 preflight 结果 digest + target configVersion，不一致一律 deny 并记 journal（defense-in-depth）。governance ceiling 预准入保持上游（两层结构不变）。**grantContext 可信来源（第六轮 closure 1）**：exec call 的 ToolBrokerScope 与 `grantContext` 仅由可信 Run assembly 路径构造（governed-assembly.ts:2724 的 ops 对应物；VoxLoom runtime-host.ts:1893-1945 提交链路相应扩展），独立读取 grant store 最新 revision 与 target registry 快照，不接受调用方自报；preflight 不得以 grant 自带身份与 grant 自比较；新增字段须经过 `scope.refresh()` 重建路径（governance.ts:614）。**resource check 适用性**：exec/read/collect descriptor 声明 workspace resource checker 不适用（resourceCheck: none 或 target-aware checker），避免 restricted 无 workspace scope 被 governance.ts:579 误拒；resourceCheck: none 不构成 vacuous allow——execPreflight 仍是唯一必装授权落点。**二次复验竞态终态**：attempt 分配后 pre-exec 复验失配输出 attempt 终态 `failed` + error code `preflight_mismatch`（`deny` 仍为 call 层独有、分配前终态），broker 依映射表映为 call `failed`（broker.ts:2215）并记 journal；测试冻结该终态/错误码对。
- （revision 6 重写，N2 残余/第五轮 P1 审批返回点关闭）**缺枚举审批的可达路径（attempt 分配前）**：preflight 发现**仅** target/operationKind 缺枚举（ceiling 满足、身份与 configVersion 匹配）时，在 attempt 分配**前**返回结构化 `authorization_required{missing}`；broker 将 call 挂起到审批 checkpoint（workspace 可空变体）propose，operator 批准后追加 `approvalException{waives}`（锚定 grantId@revision + callDigest），call 续跑重过 preflight 通过后才分配 attempt；backend 协议（backend.ts:6-24、139-150 仅 progress + 三终态）**不扩展**挂起态，挂起发生在 broker 准入层。其余缺失（scope/grantContext/身份/ceiling/configVersion）一律 `denied`（call 层终态、attempt 分配前，与冻结状态图一致）。例外签发顺序为"preflight propose → checkpoint 批准 → preflight 复验 → attempt 分配"，无需独立预签发入口。**人工审批通道（第六轮 closure 1）**：ops checkpoint 运行于独立 ops authority boundary，配可信人工通道（owner workbench 或 senderKind=human 核验的会话轮）；`authorization_required` 映射为 manual checkpoint descriptor，`policy=allow` 不得将其转为自动 checkpoint（broker.ts:957 自动路径对 ops descriptor 排除）；该 boundary 同时满足 broker.ts:1463 的 host_user boundary 前提。
- （revision 6 新增，第五轮 P1 target 重指向关闭）**target 配置版本锚定**：registry target 记录持单调递增 `configVersion`；任何配置变更（host/user/credential/enforcement/pathScopes/attestation 参数）递增该版本。grant scope 的 target 条目为 `targetId@configVersion` 对；配置变更使旧版本条目失配，preflight 一律 deny，恢复途径**仅** grant 重颁（supersede 到新 revision 锚定新版本），不存在审批替代路径（配置变更等同目标重指向，旧 grant 不得继续有效）。同一 target id 删除重建延续单调 configVersion（不复用旧版本号），旧 grant 与 waiver 不得命中重建后的 target（第六轮 closure 2）。
- （revision 4 新增，P1-3 关闭）**handle 操作授权**：后台执行 handle 的 `output`/`wait` 归 `handle_read`、`cancel` 归 `handle_cancel`，均须列入 grant scope `operationKinds` 并按调用重检（与 exec 同撤销/收紧生效点）；process-control 现状按 run ID 定归属（`agent-run/process-control.ts:175-196`，ownerRunId 键控）只是 exec 路径 handle 的必要条件、非充分条件：exec 路径 handle 操作另校验 grant grantee（installationId/operatorId）匹配，跨 grant 借用一律拒绝。
- （revision 6 重写，P0-1 关闭）**执行路径 scope fail-closed**：现状 broker 在 ToolBrokerScope 缺失时回退 `compatibility-unscoped` allow（broker.ts:765-767，`_requestScope` 可返回 null 见 :703-705），permission checker 可选（governance.ts:431），resource checker 只看 repository/resource 类参数、不看 target（governance.ts:579-610）。M0 契约要求：exec 路径工具注册**恒**携带非空 ToolBrokerScope（含 `grantContext`）；descriptor 标 `requiresScope: true` 者 scope 或 grantContext 缺失一律 deny（fail-closed，工具级策略，不改动既有路径的 compat 行为）；exec 路径 target/grant/身份/configVersion 枚举检查落在**准入级 execPreflight**（见上条），**不**落在 governance resource checker 扩展——后者可被 `host_user` authority 分支跳过（governance.ts:530-537），不能作为必装检查点；缺失按 preflight 分流规则 deny 或进入审批。
- （revision 4 新增，P1-1 关闭）**无仓库审批 checkpoint**：现状 `_admit_checkpoint` / `_propose_frozen_approval_attempt` 在 `scope.workspace === null` 时一律返回 unavailable（broker.ts:1250-1256、1412-1418），无仓库 ops 任务没有审批路径。M2 契约：checkpoint 存储与 propose input 允许 workspace 可空，checkpoint 身份键改为 `(installationId, taskId, toolCallId)`（workspace 为可选字段），exec 路径审批 checkpoint 走该变体；既有 coding 路径行为不变。
- （revision 5 重写，P1-2/N1 关闭，M0 冻结）**callDigest 绑定点与 hook 决策**：冻结决策：exec/read/collect descriptor 声明 `hooks: none`（禁止 PreToolUse 改参 hook 挂到 exec 路径），消除"先准入/审批、后 hook 改参"（broker.ts:843-845 准入先于 hook、:1688-1738 hook 浅合并改写、:2134-2140 backend 收 hook 后参数）导致最终参数脱离授权的现状；callDigest 在 admission arguments（= 最终 arguments）计算，审批 checkpoint 与 approvalException 锚定该 digest；broker 在 dispatch 前复验 digest 一致作为 defense-in-depth，不一致一律 deny 并记 journal。"hook 后 digest"方案废弃：digest 相等不能证明改写后的参数已通过 grant/scope/authority 检查（第四轮 N1）。
- 跨目标、跨身份、跨副作用等级、授权过期/撤销：一律阻断；仅 target/operationKind 缺枚举（ceiling 满足）可走上一条审批例外路径（第六轮 (e) 收窄）。
- 审批定位：降低误执行风险，**不是**用户隔离或文件系统只读边界；真正的边界由执行账户、文件权限、网络边界或受限执行后端（`restricted_ro`）提供。
- 不使用"危险命令正则 + 命令名白名单"宣称只读或强隔离，也不用于副作用降级；自由排障无法穷举命令。
- "未授权不得重启""备份未确认不得修改"等硬约束由副作用上限 + 审批策略在工具层保证，不靠模型记住。

## Skill 约定

结构：

```text
目标与适用条件 → 环境与权限检查 → 基线采集 → 根据现象选择调查分支
→ 追加验证 → 需要修改时申请授权 → 修改后的验证 → 结论、证据与未排除的问题
```

- 稳定、重复的采集动作：phase 1 仅用 Runtime 内置 collector；skill `scripts/` 稳定采集器以 digest pin 进 target 的 collector 集合属 phase-2 流程（见「执行环境绑定」）；需要判断的部分交给模型。
- "建议先检查 A 再调查 B"由 skill 引导，允许按证据调整分支。
- 轻量调查 receipt：当前步骤、关联命令与结果、支持的判断、还缺什么证据；优先复用现有工具调用记录，不建通用 DAG。
- Skill 不增加权限：skill 要求更高权限时，走授权申请流程，不自动放行。

## VoxLoom 界面变化

- `src/domain.ts`：capabilities 枚举加 `exec`（`agentCapabilitySchema`，domain.ts:9），`.max(2)` 放宽为 `.max(3)`（`agentCapabilitiesSchema`，domain.ts:30-37，`.max(2)` 在 :33，同 migration）；`ExecutionTarget` registry schema（含 `enforcementAttestation`）；`AgentTargetBinding`；`TaskGrant`（schema 见「授权与审批」）。
- （revision 4 重写，P1 关闭）**ops durable task 存储**：workspace-store task 表为 coding 专用（`coding_workspace_id TEXT NOT NULL`，workspace-store.ts:188，另 :861、:1124；状态约束不含 `unknown_outcome`），ops task **不复用该表**；新建 `ops_tasks` 表（per-installation 分区约定同 workspace-store；无 repository 字段而非可空；状态词汇含 `unknown_outcome`），存储模块 `src/ops/ops-task-store.ts`，forward-only migration 与 M1 registry migration 同批，保证 M2 grant 有 taskId 可绑；registry.ts:826-850 schedule 记录复用约定不变。
- `src/dispatch/intake-router.ts`：在 capabilityPacks 路由（:270-275）加 `exec` 准入分支，**实现落 M2**（enablement flag 后、默认关），ops task 准入不依赖可写仓库；续跑重检授权；background 模式完成主动通知。（revision 6 重写）M2 开闸前必须齐备：最小 capability schema（domain.ts:9-33 枚举加 `exec`、`.max(2)`→`.max(3)` 位于 domain.ts:30-33，同批 migration）、`AgentTargetBinding` schema 与准入检查（agent→target 绑定参与准入：未绑定的 target 不可被该 agent 的 exec call 引用）、CLI/console capability 校验面（cli.ts:252-260、console model.ts:54-60 接受第三枚举值）——否则开闸后无合法 exec Agent 与绑定可进入分支（第五轮 P1 启用顺序）；最小可信创建入口（owner 核验 senderKind=human 的 workbench/CLI 创建 target、凭据与 AgentTargetBinding）与 creation→bind→grant→exec 端到端验收同批落地（第六轮 closure 5）；M3 只保留 console/CLI 界面打磨、绑定管理 UI 与 preset 模板。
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

- 场景 1 与 4 的全链路都必须跑真实 OpenSSH；fake ssh 只承担单元覆盖，不能替代集成（revision 6 与计划 M4 gate 统一为"和"）。

## 风险与开放问题

- TOFU 首连信任：已定默认 `strict`（per-target known_hosts/指纹）；`accept-new` 非默认且须控制台逐 target 显式确认。
- 继承宿主 ssh-agent 等于继承全部 ssh 身份：target 绑定必须约束可达 host 范围；优先专用执行身份。
- OpenClaw 曾有 SSH sandbox 上传路径安全公告（其仓库 `security/opengrep/rules/ghsa-fv94-qvg8-xqpw/ssh-sandbox-upload.*`）：第一期不做**结构化**远端写/上传操作，结构化文件面（`read`/pinned `collect`）只读；远端状态改变只能来自 `supervised` target 上 mutating grant 内的自由 `exec`（见「非目标」与「授权与审批」），该公告是不做结构化上传的理由。
- 后台进程耐久性：journal 保留事实，但远端进程存活性依赖重连确认；不宣称 durable task 能力。
- 命名已定：capability=`exec`、preset 族=`ops`、transport 族=`remote/ssh`；迁移与 console 兼容随 domain.ts 上限放宽处理。
- 实现方式：runtime 语义 slice 采用 test-first（第一轮评审建议采纳）；总体方式开工时确认。
- （revision 2 新增）lifecycle-contracts.ts:51-67 的归约点改动触及与 Python 侧共享的 canonical 契约，M0 须与 flyclaw-runtime owner 确认同步改动范围与翻译件更新流程。
- （revision 2 新增，revision 3 强化）`restricted_ro` 的远端强制画像（forced-command/restricted shell）依赖目标机配置正确性；M4 集成测试须验证受限身份确实无法写；运行时以 enforcement attestation canary 探针保新鲜，探针失败降级 `unverified`（见「执行环境绑定」）。
- （revision 4 重写）启用顺序：M1 的 backend/registry 代码落地后**默认不启用**（工具不注册）；intake `exec` 准入分支**实现落 M2**（同一 enablement flag 后、默认关），M2 末尾在 grant 重检、senderKind 过渡 allowlist 与 scope fail-closed 全部上线后统一翻闸；M3 只做 console/CLI 界面、不再承载准入分支实现，避免"开闸早于分支实现"的窗口。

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

## 评审回应记录（2026-09-29 第三–五轮，Codex）

| Finding | 修订落点 |
|---|---|
| F1 partial：canary 单路径拒绝 ≠ 全读面不可写；attestation 失败"自由 exec 按 supervised 处理"与 :97 一律拒绝矛盾 | 「执行环境绑定」重写：probe vector 覆盖 pathScopes 根目录、read_only 宣称限 pathScopes 内；unverified 仍一律拒绝自由 exec，改判 supervised 仅 operator 显式 registry 变更；M4 改 probe vector 路径矩阵写禁止检查 |
| F2 partial：plan:72"（或逐项审批）"与 spec:156 双条件冲突 | 「授权与审批」approvalException 增 `waives` 字段：仅补 ceiling 内 target/operationKind 缺枚举，ceiling 无审批替代路径；plan 侧同步删除"（或逐项审批）" |
| F3 partial：过渡期资格自相矛盾（workbench-operator 未填充却在列、chat 被 host-grant.ts:10 拒、DingTalk 默认 human 缺 bot 信号） | 「授权与审批」重写：过渡 allowlist = {pzone(senderKind=human), workbench-operator}；chat 策略性关闭；slice (a) 改平台信号映射表、无可靠信号填 missing 不默认 human |
| F4 partial：映射表含非 attempt 终态 denied；重启"唯一终态写入"与"注解"两处表述冲突；canonical writer 实为 JournalToolLifecycle；Python recovery 标 attempt lost 但 suspend call | 「Runtime 执行语义」重写：映射表去 denied（call 层独有终态）；重启 reconciler 经 JournalToolLifecycle 一次性终态推导写入、其后纠正只追加 reconcile_note；Python suspended call 由 TS reconciler 依映射表一次性补齐 |
| P1 partial：workspace-store 为 coding 专用（coding_workspace_id NOT NULL、状态不含 unknown_outcome） | 「VoxLoom 界面变化」改新建 `ops_tasks` 表 + `src/ops/ops-task-store.ts`，不复用 workspace-store |
| P1 partial：M2 开闸早于 M3 intake 分支实现 | 「VoxLoom 界面变化」与计划：intake 分支实现移 M2（flag 后）、闸在 M2 末尾翻、M3 只做界面 |
| P1 partial：plan:38/spec:204 仍说"无远端写" | 「非目标」「风险」措辞改"无结构化写/上传；远端改变仅来自 mutating grant 内 supervised exec" |
| P0-1 新：broker 无 scope 时 compat unscoped allow、grant checker 可选、resource checker 不看 target | 「授权与审批」新增 exec 路径 scope fail-closed：requiresScope descriptor 缺 scope 一律 deny；resource checker 扩展或 backend 前置 hook 落 target 枚举检查 |
| P1-1 新：workspace=null 时 checkpoint 被拒、无仓库审批无路径 | 「授权与审批」新增 checkpoint workspace 可空变体，身份键 (installationId, taskId, toolCallId) |
| P1-2 新：PreToolUse hook 审批后改写参数、与 callDigest 冲突 | 「授权与审批」新增 hook 后 dispatch 前单一 digest 点 + dispatch 前复验，或 exec 路径 hooks: none |
| P1-3 新：handle output/wait/cancel 不在 operationKinds、process-control 按 run ID 定归属 | 「授权与审批」TaskGrant scope operationKinds 扩 handle_read/handle_cancel + handle 操作 grantee 复验 |

### 第四轮 findings 与 revision 5 回应

| Finding | 修订落点 |
|---|---|
| F1 partial 残余：probe 覆盖根与代表点 ≠ 全范围只读宣称（子目录/挂载点/符号链接未证） | 读面 containment 改由 backend 解析符号链接强制（与 attestation 无关）；probe vector 扩为根+一层子目录+配置挂载点；attestation 只提供 OS 级写禁止新鲜性 |
| F3 partial 残余：workbench-operator 未填充却列入 allowlist，与逐颁发 senderKind=human 校验矛盾 | 过渡 allowlist 分阶段：phase 1 仅 pzone(senderKind=human)；workbench-operator 入口在其 adapter 填充+operator 核验落地后才启用；无例外规则 |
| F4 partial 残余：Python reconcile 仍可把 suspended call 改写为 succeeded；TS recovery 未迁移 | 恢复执行者冻结：exec namespace 仅 TS JournalToolLifecycle 链恢复；Python recovery 加 namespace 过滤不写 exec 终态；过滤落地前不启用 |
| P1-enablement partial 残余：exec capability schema 在 M3，M2 开闸后无合法 exec Agent 可入分支 | 最小 schema（枚举 + `.max(3)` 校验 migration）前移至 M2 开闸前；M3 只做界面与 preset 模板 |
| P0-1 partial 残余：非空 scope ≠ grant 重检；host_user 分支跳过 resource check（governance.ts:530-537） | target/grant 枚举检查改落 RemoteExecBackend 强制 pre-exec 授权；不用可选 permission_checker 或可跳过 resource checker 作必装落点 |
| P1-2 partial 残余 + N1 P0：broker 先准入后 hook 改参；post-hook digest 不能证明最终参数已授权 | M0 冻结 exec 路径 `hooks: none`；callDigest = admission arguments；post-hook digest 方案废弃；dispatch 复验留作 defense-in-depth |
| N2 P1：target 枚举例外在 checkpoint 前被 deny、无可达审批路径 | backend pre-exec 返回 `authorization_required{missing}` → broker 挂起到 workspace 可空 checkpoint → 批准追加 `waives` → 续跑复验；ceiling 缺项不走此路径 |
| N3 P1：`unverified` 状态模型未冻结；pathScopes 可选与读面范围矛盾 | enforcement 配置值 + attestationStatus 派生状态两字段模型；pathScopes 对 restricted_ro 必填（缺失即 read 拒绝）；读面 = grant∩target pathScopes |
| N4 P1：tool-lifecycle.ts:499-501 guard 不充分（需 canonical_receipt；同状态 payload 可重写 :544-577） | 无条件终态槽单写列为 M1 实现条件（flyclaw-runtime owner 协调）；文档不再宣称现有 guard 已具备该保证 |
| N5 P2：probe 周期 spec 已定 / plan 待定 | 冻结默认 7 天 + per-target `attestationIntervalDays` 覆盖，两文档统一表述 |

### 第五轮 findings 与 revision 6 回应

| Finding | 修订落点 |
|---|---|
| F1 残余 partial：有限探针仍支撑 OS 级只读宣称；collect 无可核查 containment | 宣称范围冻结为 probe matrix 写禁止 + 配置摘要新鲜两条；collect phase 1 仅内置 collector，脚本 collector 推迟 phase 2 + path manifest |
| F4 残余 partial：持久化过滤标识未冻结（contracts.py:361-374、tool-lifecycle.ts:299-319 无 namespace） | attempt 记录 M1 增加持久化 `backendNamespace`（missing = legacy）；Python/TS 恢复扫描分工以该字段为准；字段落地前不启用 |
| P0-1 残余 partial：强制清单未比较 taskId/grantee；scope/backend 入参无可信 grant 上下文 | execPreflight 强制清单加入 taskId/grantee 三元比较；ToolBrokerScope 扩展 `grantContext`（落地前不注册）；backend pre-exec 降为第二道复验 |
| N2 残余 partial + P1 审批返回点：backend 在 attempt 分配后、协议仅终态 | 授权与 `authorization_required` 移至准入级 preflight（attempt 分配前、checkpoint 同段）；backend 协议不扩展挂起态；其余缺失一律分配前 denied |
| P1 失鲜"升级审批"不可执行（waives 不能补 ceiling/attestation） | 失鲜一律拒绝 read/collect，删除升级例外 wording |
| P1 targetId 可在原 grant 下指向新目标 | target 单调 `configVersion`；grant scope 条目为 targetId@configVersion；配置变更失配即 deny，恢复仅 grant 重颁 |
| P1 M2 开闸早于绑定/创建入口 | AgentTargetBinding schema+准入检查、CLI/console 校验面前移 M2 开闸前；M3 只做界面 |
| P2 旧口径残留（P:45 allowlist 未分阶段、S:290 guard 误称、.max(2) 位置、验收 或/和） | 四处统一修订：phased allowlist、guard 不充分表述、domain.ts:30-33、场景 1 和 4 |
| P2 supervised 探针状态未定义 | attestation 仅适用 restricted_ro；supervised attestationStatus 恒 n/a |

## 评审回应记录（2026-09-29 第六轮，Codex）

| Finding | 修订落点 |
|---|---|
| F1 残余 partial：spec:33/97 仍有 OS 级只读措辞；containment 不能证明路径不可写 | 非目标与 restricted_ro 措辞收窄为"强制配置 + 探针矩阵写禁止"；containment 补"仅成员关系、非不可写" |
| F4 残余 partial：apply_reconciliation 按 callId 直达仍可写 succeeded | namespace 隔离扩至 callId 直达 reconcile（写终态前回查 attempt）；backendNamespace 改 canonical 声明字段、TS parse/dump/投影同批；missing=legacy 收窄为新版读旧记录 |
| P0-1 残余 partial：可信 grant 与独立 run 身份来源未规定 | 冻结 grantContext/scope 仅由可信 Run assembly 构造（独立读 grant/registry 快照、不自比较、过 refresh 路径）；resource checker 声明不适用且非 vacuous |
| N2 残余 partial：人工 checkpoint 通道与 boundary 未规定 | ops authority boundary + 可信人工通道；authorization_required 强制 manual checkpoint（排除 policy=allow 自动路径）；满足 broker.ts:1463 前提 |
| P1 新：backend 二次复验失配终态未冻结 | 冻结 attempt `failed` + `preflight_mismatch` → call `failed` 并记 journal |
| P1 残余 partial：waives 无版本，与 targetId@configVersion 冲突 | waives target 条目版本化并锚定 propose 时快照；变更失效仅重颁；删除重建单调版本 |
| P1 残余 partial：phase-1 collector 与 M4 脚本 pinning 冲突 | 统一 phase-1 仅内置 collector；pinning 流程与 M4 交付清单移 phase 2 |
| P1 残余 partial：M2 开闸前无可信创建入口 | 最小可信创建入口 + creation→bind→grant→exec 验收前移 M2 开闸前 |
| P2 (e)：spec:166 笼统"阻断或审批"；reconcile_terminal 与 append-only 表述冲突 | 收窄为仅缺枚举可审批；reconcile_terminal 限启动时一次性终态推导 |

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
- Durable task 存储：`src/workspaces/workspace-store.ts` per-installation task 记录（dispatcher.ts:943-949 使用 `taskStore.listCodingTaskAttempts`），**coding 专用**（`coding_workspace_id TEXT NOT NULL`，:188）；`src/storage/registry.ts:826-850,885-887` schedule 记录。ops task 用新建 `ops_tasks` 表（revision 4）。
- （revision 4 新增，第三轮引用核对，revision 6 更正末句）flyclaw-runtime：broker.ts:703-705 `_requestScope` 可返回 null scope、:765-767 缺 scope 回退 `toolPolicyDecision("allow", "compatibility-unscoped")`；:1250-1256 与 :1412-1418 `scope.workspace === null` 时 checkpoint unavailable；:1688-1738 PreToolUse hook 准入后浅合并改写 arguments、:2134-2140 backend 收 hook 后参数。governance.ts:431 permission_checker 可选；:579-610 `resourceScopeAllows` 的 resource 参数名不含 target。tool-lifecycle.ts:94-95 `JournalToolLifecycle` 为 call/admission/attempt/receipt 唯一 canonical writer；:499-501 终态 guard 要求终态且已有 canonical_receipt、:544-577 同状态 payload 可重写，**无条件单写尚不具备**（M1 实现条件，revision 6 更正 revision 4 误称）。agent-run/process-control.ts:175-196 `ProcessControlService` 以 ownerRunId 键控进程归属。
- （revision 4 新增）voxloom：host-grant.ts:9-13 现状 chat 恒 false、missing senderKind 通过（非 operator workbench 除外），即 dingtalk/feishu 缺失现状可通过、chat 现状被拒；workspace-store.ts:188/:861/:1124 `coding_workspace_id TEXT NOT NULL`。
- （revision 5 新增，第四轮引用核对，revision 6 更正 registry 句）flyclaw-runtime：governance.ts:388-431 permission_checker 可选且可选链调用、:530-537 `host_user` authority 分支跳过 resource scope check；broker.ts:843-845 准入先于 PreToolUse hook、:968-980 checkpoint propose 顺序、:1729-1738 hook 浅合并改参、:2134-2140 backend 收 hook 后参数；tool-lifecycle.ts:19-23 lifecycle 接口、:499-501 终态 guard 另要求已有 canonical_receipt、:544-577 transition 只阻止改成*不同*终态、同状态 payload 可重写；runtime/tools/execution.py:469-517、561-604 Python recovery/reconcile 可把 suspended call 改写为 succeeded。voxloom：domain.ts:9-33 capability 枚举仅 assistant|coding、`.max(2)` 上限位于 domain.ts:30-33（registry 校验引用 domain schema）；workbench/adapter.ts:467-479 不填 senderKind；process-control.ts:403-415 handle 入口仅 run 归属检查。
- （revision 6 新增，第五轮引用核对）flyclaw-runtime：contracts.py:361-374 attempt 契约与 tool-lifecycle.ts:299-319 写入均无 namespace 字段；broker.ts:1115-1136 attempt 分配先于 backend 调用；backend.ts:6-24、139-150 backend 协议仅 progress + 三终态；descriptor.ts:33-71 无 hooks 字段；governance.ts:350-388 ToolBrokerScope 与 broker.ts:2098-2155 backend 入参无 grant 上下文。voxloom：cli.ts:252-260 与 console client features/agents/model.ts:54-60 仅接受两种 capability。
