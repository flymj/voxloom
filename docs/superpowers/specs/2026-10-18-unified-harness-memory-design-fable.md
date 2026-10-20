# Harness 减法与记忆分层：统一改进方向设计

日期：2026-10-18。性质：讨论与方向设计，不是实施计划；不改代码。评审者：Fable 5.1。

基线：VoxLoom `045aa98`，Flyclaw Runtime `d81a8b67`。只核对这两个仓库的源码；OpenClaw / Hermes 的事实取自用户收集的 deep-dive 文档与 Codex 评审，本文未重新核实上游。

输入材料：

- `2026-10-18-agent-loop-harness-direction-review.md`（Codex）
- `2026-10-18-agent-loop-harness-direction-review-fable.md`（我对 Codex 的复核，下称“复核”）
- `2026-10-18-openclaw-hermes-voxloom-memory-deep-dive.md`（记忆对照，下称“deep-dive”）
- `2026-10-08-voxloom-long-term-memory-review.md`（上一轮记忆评审，下称“10-08 评审”）

用户已定的记忆模型：Session 承载连续对话（消息、任务关系、artifact 引用、当前话题）；Run 承载每次执行（工具、授权、状态、结果，结束后回到 Session）；长期记忆只放跨会话稳定的事实、偏好、决定、经验；短期连续性不依赖长期记忆；普通事实可带证据自动沉淀，影响权限的内容不能自动生效。

## 0 结论

**可以做一次统一设计，但统一的对象不是“harness 和记忆”，而是它们共同依赖的三样东西：Session 的身份、Run 的上下文契约（给了模型什么、Run 结束交回什么）、以及按 Run 记录的证据。** 这三样今天各有两到三份实现，harness 的减法和记忆分层都卡在它们上面。把它们定下来之后，harness 内部的减法（Runtime 侧）和长期记忆的生命周期（VoxLoom 侧）可以分开推进，只需遵守同一份契约。

不建议把 Runtime 的通用循环抽取和记忆生命周期治理塞进一个项目：前者是 4000 行编程策略的拆分，后者是群/个人两套授权的治理，工作量、风险和验收方式都不同。

## 1 现状：同一个概念有几份实现

下表是本文所有判断的事实基础。

| 概念 | 实现 1 | 实现 2 | 实现 3 |
|---|---|---|---|
| **Session（对话连续性）** | VoxLoom `conversation_messages`：按 installation 存全群消息，每轮取最近 8 条 / 12k 字符作 `RECENT_CONVERSATION_CONTEXT`，标注为不可信（`src/dispatch/conversation-context.ts:5-7, 41-46`；dispatcher `:1366-1398`） | Runtime session：key 为 `${installationId}:foreground:${senderId}`（dispatcher `:164-172`），**按发送者**保存 `SessionContextTurn{user, assistant, work_checkpoint}`，每 Run 渲染为 `conversation_memory`（≤8 轮、16k 字节、按 4 轮一档滑动；`session-context.ts:111-124, 904, 917, 1079-1139`），另有 session 级 compaction 与 `transcript.recall`（`governed-assembly.ts:3474-3476, 3700-3728`） | 个人任务：`sessionScopeId: personal:${requestId}`（`agent-run.ts:220`）不延续；DM 的连续性靠 channel-ledger 的 `sessionKey = digest(scopeKey:epoch)`（`channel-ledger.ts:225-226, 538`）和 executor 的 durable session |
| **Run 的上下文冻结** | Runtime 在 admission 冻结 session 快照（`snapshotFromAdmission`，`governed-assembly.ts:3462-3473`） | VoxLoom 在提交前冻结记忆注入 `memory_injections{id, revision, digest}` 并 `recheck`（`memory-profile.ts:211-240, 305-327`） | forget epoch：组装与提交之间变化即重组，最多 3 次（dispatcher `:1597-1602`；runtime-host `:1912-1931`） |
| **Run → Session 的回流** | Runtime `SessionWorkCheckpoint{last_candidate, completion_feedback, compacted_conclusions, recent_observations}`（`session-context.ts:56-64`） | VoxLoom `retainAssistantMessage`（最终文本入 `conversation_messages`） | 子 Run：`runtime.coding.children` 回执，结果作为父 Run 的工具结果（runtime-host `:1720-1752`） |
| **Session 失效** | 能力/仓库 digest 变化 → 新 session（runtime-host `:1932-1945`） | 注入过的记忆条目被编辑/撤回/过期 → 新 session（`memory-profile.ts:305-317`；`memory-lifecycle.ts:1307-1323`） | forget epoch 变化 → 新 session |
| **压缩** | Run 级 transcript compaction，受保护层含 `system/objective/goal_contract/memory_checkpoint/workspace/current_run`（`compaction.ts:42-56`） | Session 级 compaction（`session-compaction.ts:132`） | VoxLoom 8 条窗口 + 30 天消息保留 |
| **长期记忆** | VoxLoom 群记忆生命周期（feature `group-memory`，默认关：`features.ts:18`；dispatcher `:1406`） | Runtime 统一记忆：`memoryPort` scopes `run/session/profile/principal/...`、状态 `active/proposed/superseded/tombstoned`、Run 后 capture（≤3 条提议、宿主审核）、review RPC（`memory-port/types.ts:3-27`；`memory-capture.ts` 头注释；`memory-review.ts:1-48`）——VoxLoom 以 `experience:"none"`、`memoryTools:"disabled"` 关闭并断言（runtime-host `:830-831, 892`） | — |
| **Steer（运行中送入消息）** | Runtime 支持 `services.inputs` 与 `run.input.accepted`（`coding-adapter.ts:1049-1089`） | VoxLoom 从不使用（源码无 `steer`）；运行中的新消息要么作为问题回复绑定（dispatcher `:1050-1056`），要么成为同一 session 的下一个 Run | — |
| **证据/遥测** | 记忆侧：`memory_injections`、`memory_tool_reads`、`memory_audit_events`、Dream `source_handles` | harness 侧：`model.retry`、`run.output.discarded`、`phase.changed`、`harness.*`、`completion.rejected` 被 VoxLoom 遥测白名单丢弃（`normalize.ts:92-96`） | — |

两点值得先说明：

1. deep-dive §4 写的是 `e371d4b` 时 group-memory 仍在主路径的实现；现在它已是默认关闭的 feature（R14 落地）。本文按当前状态讨论。
2. Runtime 里已经存在一套完整的个人记忆管线（port、capture、review、scope），VoxLoom 选择关闭它。这不是“VoxLoom 没有个人记忆能力”，而是“没有接入并按 VoxLoom 的身份与治理包装”。10-08 评审已指出这一点，deep-dive 只在对照表里提了一句。

## 2 耦合点：哪些是同一个根因

### 2.1 根因一：Session 的身份定义了两次，而且 Runtime session 身兼两职

VoxLoom 把“对话”定义为 installation（群线程，所有成员）；Runtime 把 session 定义为 installation × sender。群里一次 Run 因此同时拿到两份重叠但范围不同的历史：Runtime 的“这个人之前几轮”（含 work_checkpoint、可 recall 工具结果）和 VoxLoom 的“全群最近 8 条”（纯文本、不可信标注）。DM 里两者重合，群里不重合。

同时 Runtime session 还是**授权容器**：能力 digest 或仓库 digest 变了就换 session（runtime-host `:1932-1945`），`requested_mode` 由能力推出（`runtime-host.ts:316-323`，复核 §1.2）。于是：

- harness 减法要停止“由能力推模式”，就会碰到 session 以能力 digest 为轮换条件；
- 记忆分层要把“注入了哪些记忆”从 session 属性改成 Run 属性，也会碰到 session 因记忆变化而轮换（`memory-profile.ts:305-317`）。

两边都在改 Runtime session 的含义。这是必须一起设计的一处：**Session 只管对话连续性；授权、能力、模式、注入的记忆都是 Run 的属性。** 决定了这条，harness 侧可以删掉“能力 → requested_mode”，记忆侧可以把 session 轮换收缩到只剩 forget（擦除语义），其余变化只影响下一个 Run 的选择。

### 2.2 根因二：没有一份“这个 Run 看到了什么、harness 做了什么”的记录

冻结快照有三份实现（§1 第二行），证据记录两边各一半：记忆侧记了注入的 id/revision，harness 侧的干预事件根本没进遥测。复核 §6 要的“先补采集”，10-08 评审要的“frozen manifest 应记录实际供给的内容版本与范围”，deep-dive 对 OpenClaw “晋升候选必须带 `Source: path#Lx-Ly`”的描述，指向同一个对象：**按 Run 的上下文清单（ContextManifest）+ 事件流**。它既是减法实验的对照数据，又是记忆来源（provenance）的锚点，又是“Run 自己的状态与结果”的载体。一起设计，一次做。

### 2.3 根因三：Run 的终态是否基于事实，决定 Session 记录和学习输入是否可信

harness 的 incomplete-turn 耗尽会把完整回答变成 `run.partial`（`coding-adapter.ts:1990-1999`），语言守卫会撤回已展示文本；这些终态和被撤回的候选会进入 `work_checkpoint.completion_feedback` 与 VoxLoom 的 `conversation_messages`，再被 observer / Dream / Runtime capture 当作学习输入（capture 读的正是 intent、steer、result，`memory-capture.ts` 头注释）。用户的规则“普通事实可带证据自动沉淀”以证据可靠为前提；harness 制造的假 partial、假撤回会污染证据。所以**harness 的事实化终态是记忆自动沉淀的前置条件**，顺序上 harness 先。

### 2.4 可以分开推进的部分

| 事项 | 为什么可以分开 | 需要遵守的共同契约 |
|---|---|---|
| Runtime 内部：从 `coding-adapter.ts` 抽通用循环、删闲聊折叠、incomplete-turn 收缩 | 纯 Runtime 侧，不碰记忆表 | Run 的输入是 ContextManifest 描述的层；输出是终态 + WorkCheckpoint + 事件 |
| VoxLoom 记忆生命周期：确认/撤回/遗忘/Dream、两项 P2、个人 scope | 纯 VoxLoom 侧治理 | 注入是 Run 属性；来源引用 Run id + 句柄；不再以记忆变化轮换 session（forget 除外） |
| 检索引擎（词项 vs 向量）、Dream 调度、外部引擎旁路 | 不改变职责边界 | 最终注入预算在渲染边界成立（P2-1） |
| Steer、子 Run 事实化、a2a 产物 | 增量能力 | 子 Run 结果回父 Run，不回 Session；子 Run 产物不是记忆候选 |

### 2.5 逐项耦合点

- **上下文组装 / 冻结快照**：根因一、二。合并为一份 Run 级清单；两份 session 历史合为一份。
- **Compaction**：Run 级压缩是 harness 的执行边界，保留；Session 级连续性靠 WorkCheckpoint 与 `transcript.recall`，**不**引入 OpenClaw 式“压缩前把事实写进长期笔记”，因为那正是用户禁止的“短期连续性依赖长期记忆”。耦合只在“受保护层清单”：当记忆注入成为 Run 层后，`memory_checkpoint` 受保护层的语义要改为“本 Run 的注入清单”。
- **完成判定**：根因三。完成门只认事实（无工具调用的回复 = 候选；Build 的 plan 条目门只在模型自己建了 plan 时生效，通用 Agent 不应暴露 `update_plan`）。
- **Steer**：今天 VoxLoom 不用，所以新消息要等上一 Run 结束。按用户模型，“Session 承载消息，Run 执行”意味着 Session 的消息应能送入运行中的 Run；这是第 4 阶段的能力，不是根因。
- **子 Run 回流**：Runtime 已把子 Run 当父 Run 的工具结果与完成事实（`live_child_runs`）；缺的是 harness 用正则猜“已派出子任务”（复核 §1.5）。改为事实即可，与记忆无关，但子 Run 产物不可晋升这条规则要写进记忆侧。
- **遥测/证据**：根因二。

## 3 OpenClaw / Hermes：借鉴与不适合

按 VoxLoom 的两条主线分别判断。群线：共享身份，多人、一个 Agent、一个群记忆 scope，闸门在人。DM 线：个人身份，一人一 Agent，可以更接近单用户助手。

### 3.1 执行职责划分

| 做法 | 来源 | 群线 | DM 线 | 理由 |
|---|---|---|---|---|
| 一个聊天 = 一个 session；个人档案按**请求者**选择，不按模型给的 id | OpenClaw Gateway | **借鉴** | 天然成立 | 直接解决根因一：session 按线程，发送者是消息属性 |
| 执行与 session 生命周期分离：外层管队列、上下文、投递，内层只跑模型-工具循环 | OpenClaw orchestrator / embedded runner | 借鉴 | 借鉴 | 等于用户模型里的 Session / Run 之分；VoxLoom 的 dispatcher + RuntimeHost 已接近，缺的是把 Runtime session 的授权职责拿掉 |
| 子代理只带指令文件，不带身份与记忆；其产出不可晋升 | OpenClaw | 借鉴 | 借鉴 | VoxLoom 已排除“仅助手回复”来源；补上子 Run / routine 产物不可晋升 |
| 后台 review 不改父提示、2 秒内让路、不挡回复 | Hermes | 借鉴（observer 已是回答后异步） | 借鉴 | 记忆副作用不能吃掉回复 |
| 过程知识放 skill，索引常驻、正文按需 | Hermes | 借鉴 | 借鉴 | 与 Codex §5.4/§7、复核 §4.3 一致：`AUTHORIZED_CODING_AUTONOMY` 的方法部分去技能层 |
| 阻塞式召回子代理（Active Memory `escalate`） | OpenClaw | 不适合 | 不适合 | 触发条件是“消息像在问过去”的文本启发式，正是 harness 减法要去掉的那类；VoxLoom 已有模型自选的 `transcript.recall` 与 `group_memory.recall` |
| 一个 home 只能一个 agent 进程 | Hermes | 不适合 | 不适合 | VoxLoom 多租户、多进程（serve / Console / executor） |

### 3.2 记忆生命周期

| 做法 | 来源 | 群线 | DM 线 | 理由 |
|---|---|---|---|---|
| 来源是代码写的列，不从正文解析；注入过的记忆带结构标记，再抽取时丢弃（“召回一百次仍是一个事实”） | OpenClaw | **借鉴**（`origin` 列已有；缺“注入文本不参与再学习”的标记） | 借鉴 | 防止 Dream / capture 把模型复述的档案学成第二条；VoxLoom 的精确去重只挡原文相同 |
| 热路径只追加候选，晋升靠证据门槛（召回次数、查询多样性） | OpenClaw dreaming | **部分**：召回证据可用来**建议**确认、排序 pending，不能**生效**——群线闸门在人 | **借鉴**：用户规则允许普通事实带证据自动沉淀，召回证据 + 来源句柄就是“证据”；影响权限的内容仍只能人确认 | 两条线的差异正好对应用户规则里“普通事实”与“影响权限”的分界 |
| 压缩前把事实 flush 进长期笔记 | OpenClaw | 不适合 | 不适合 | 违反“短期连续性不依赖长期记忆”；VoxLoom 的 WorkCheckpoint + recall 是正确替代。deep-dive 对照表把“没有 flush”列为 VoxLoom 的缺口，我不同意 |
| 小而冻结的系统提示前缀，会话内不变 | Hermes | 不适合 | 不适合 | VoxLoom 的“一轮一冻”更适合聊天：下一条消息就能看见刚确认的档案，且不打断缓存的其余部分 |
| 容量是硬错误，模型必须同批合并；提示头显示用量 | Hermes | 借鉴“显示用量”，不借鉴“模型自己合并” | 借鉴两者（个人档案可由本人授权模型整理） | 群档案的整理权在管理人；但 `profileTruncated` 只计数不告知模型，应把预算占用显示给模型 |
| 关于人的句子写陈述句，避免变成自我指令 | Hermes | 借鉴（群本来不收偏好） | 借鉴为默认；少数需强制的设置用宿主模板的祈使句（如 `reply_language`） | 与 VoxLoom 现状一致，也避开 OpenClaw “Always/Never” 在群里被当作成员授权的风险 |
| 前瞻意图编译成 cron / intent 表而不是散文 | OpenClaw | 已是（routines） | 已是 | 保持 |
| 模型可直接 `add/patch/remove` 核心文件 | Hermes | 不适合 | **部分**：仅 retrieval 层、带证据；profile 层仍需本人确认 | 群线共享身份不允许模型以自己名义生效 |
| 情景检索跨全部历史会话 | Hermes `session_search` | 仅限本 installation | 仅限本人 × Agent | 跨 installation / 跨人检索是泄漏 |
| 导入其他 agent 的记忆文件但不并入开场 | OpenClaw | 可选 | 可选 | 低优先 |

## 4 统一改进方向设计

### 4.1 目标架构

```
渠道消息 ──▶ Session（VoxLoom 持有身份；历史由 Session 存储承载）
               │  key: 群线 = installation(+thread)；DM 线 = person × agent
               │  内容: 消息(actor 归属) / Run 列表与关系 / artifact 引用 / 当前话题(WorkCheckpoint)
               ▼
            Run（每次执行）
               │  ContextManifest: 指令块 digest、Session 窗口(消息 id)、记忆条目(id/rev)、技能快照、能力 digest
               │  授权: 请求者的能力 + 配置的目录/MCP；没有 Plan/Build 模式
               │  harness: 工具执行、预算、事实驱动恢复、快照/恢复、Run 级压缩、事件流
               ▼
            终态(事实原因) + WorkCheckpoint + artifact 引用 + 事件流 ──▶ 回 Session
               │
               └──▶ 学习输入（Session 消息 + Run 终态/检查点/事件，而不是原始 transcript）
                        ▼
                  长期记忆（VoxLoom 生命周期）
                    scope: 群 = installation；个人 = person × agent
                    tier:  profile(确认) / retrieval(证据)；影响权限的内容只能人确认
                    注入: 按 Run 选择与冻结，写入 ContextManifest；记忆文本标记为数据
```

### 4.2 职责边界

| 责任方 | 负责 | 不负责 |
|---|---|---|
| **模型** | 理解目标、选工具、根据结果调整、提出完成、提出记忆候选、决定是否 recall | 决定自己有哪些工具与权限；让记忆生效 |
| **Harness（Runtime）** | 工具执行与授权执行、显式预算与熔断、基于事实的恢复（截断、协议、重复观察、provider 错误）、快照/恢复/挂起、Run 级压缩、事件流 | 按文本猜模式或是否继续；注入开发方法；决定 Session 身份 |
| **Session** | 对话连续性：消息与归属、Run 关系（父子、问答）、artifact 引用、当前话题检查点、窗口注入与 recall | 长期事实；授权；能力 |
| **Run** | 一次执行的全部状态：ContextManifest、授权、transcript、事件、终态、回流检查点 | 跨 Run 的记忆 |
| **长期记忆** | 跨会话稳定的事实/偏好/决定/经验；scope 与 tier；确认/撤回/遗忘/Dream；来源指向 Run id + 句柄 | 短期连续性；指令或权限 |
| **技能与项目指令** | 开发方法（TDD、自查、MR 规则）、领域流程、团队约定、仓库规则 | 权限边界（留在宿主） |
| **宿主（VoxLoom）** | 身份、授权、Session key、记忆治理、投递、遥测 | 替模型解释意图 |

### 4.3 两条主线的差异

| | 群线（共享身份） | DM 线（个人身份） |
|---|---|---|
| Session key | installation（必要时 + 子线程） | person × agent（channel-ledger 已有 `sessionKey`） |
| 消息归属 | 每条消息带 actor；请求者身份决定本 Run 授权 | 本人 |
| Runtime session 的历史 | 一份，全群；替代今天“按 sender 分 + VoxLoom 8 条”的双份 | 一份 |
| 记忆 scope | installation；档案确认制；retrieval 可由多成员证据成为会过期的观察 | person × agent；retrieval 层带证据自动沉淀；profile 层本人确认 |
| 永不自动生效 | 偏好、个人信息、任何授权语句 | 任何授权语句（账号、推送、“以后都允许”） |
| 注入文本 | 不可信数据，不是指令 | 同左；本人确认过的 profile 可用宿主模板表达少数祈使设置 |
| 子 Run / routine 产物 | 证据，不晋升 | 同左 |

### 4.4 分阶段顺序与完成标准

**阶段 0：观测（前置，1 周量级）**

做：
1. 遥测白名单加入 `model.retry`、`run.output.discarded`、`phase.changed`、`harness.no_progress`、`harness.evidence_grace.*`、`completion.rejected`、`model.requested{tool_count}`，字段保留 `code/scene/reason_code/reason/attempt/turn`。
2. Runtime `run.started` 回显 `interaction_mode`、`profile_id`、`requested_mode`。
3. VoxLoom 按 Run 落一份 ContextManifest：指令块（名称 + digest + 字节数）、Session 窗口消息 id、记忆注入（已有）、技能快照、能力 digest；先只记录，不改组装。
4. Runtime session 轮换记原因（`forget_epoch` / `injected_entry_*` / `capabilities` / `repository`）。

完成标准：任取一个 Run，能列出它收到的每个上下文块及大小、harness 的每次干预及原因、终态原因；能统计群 Run 里 Runtime `conversation_memory` 与 `RECENT_CONVERSATION_CONTEXT` 的重叠字节。

**阶段 1：harness 事实化（Runtime，小切片）**

做（复核 §4）：incomplete-turn 收缩为 `output_truncated` / `tool_markup_leak` / 子 Run 事实；四个文本景默认关；耗尽接受回答不降级；删闲聊折叠（或改宿主标志）；语言守卫改为尊重 Agent 指令或只记录不撤回；`AUTHORIZED_CODING_AUTONOMY` 拆边界句与方法句（VoxLoom 侧）。

完成标准：同一任务集 A/B（开关见复核 §6.3）：`run.partial{model_incomplete_turn}` 为 0；`run.output.discarded` 中“重试回答与被撤回回答高相似”占比下降到可忽略；问候类消息在可写会话里 `tool_count>0`；Agent 指令为英文时无 `model_answer_language_mismatch` 重试；目标效果（文件改动 / commit 存在）不下降。

**阶段 2：Session 身份与 Run 契约（VoxLoom + Runtime 合约）**

做：
1. 群线 Runtime session key 改为 installation 级；sender 成为消息属性与本 Run 授权输入；`hasPendingQuestion` 按 Run 绑定而非按 sender session。
2. 两份 session 历史合一：由 Runtime session 承载（它有 recall 与检查点），VoxLoom 在 admission 时提交带 actor 归属的新消息；`RECENT_CONVERSATION_CONTEXT` 退为仅覆盖 Runtime session 不含的部分（例如跨 session 轮换前的消息），或取消。
3. Session 轮换只剩两种原因：forget（擦除语义）与显式重置；能力、仓库、记忆条目变化只影响下一个 Run 的 ContextManifest。
4. ContextManifest 从“记录”升为“契约”：组装器只能从清单列出的来源取内容；`memory_injections` 并入清单。
5. Run → Session 的回流统一为 `WorkCheckpoint + artifact 引用 + 终态事实`；VoxLoom 的 `retainAssistantMessage` 记同一终态。

完成标准：群里连续三个不同成员各发一条消息，第三个 Run 的 ContextManifest 只含一份对话历史且包含前两人的消息及归属；修改一条已注入的群档案后，Runtime session 不轮换、下一 Run 的清单含新 revision；forget 后 session 轮换且旧条目不在任何后续清单里；同人跨任务（DM）的 Run 清单含上一任务的 WorkCheckpoint。

**阶段 3：Runtime 通用 Run（Runtime，中等）**

做：取消 `requested_mode` 由能力推导；新增无 Plan/Build 语义的通用 profile（工具来自能力，完成契约 = 非空候选 + 子 Run 事实）；`current_run_instructions` 的 Plan/Build 文本只对 coding 宿主路由注入；从 `coding-adapter.ts` 抽出通用循环，保留快照、steer、挂起、personal tools、压缩；`update_plan` 不作为通用工具暴露。

完成标准：VoxLoom 的 Run 元数据无 `requested_mode`、`interaction_mode` 字段或恒为通用值；`phase.changed{final_synthesis}` 只因显式预算触发；`completion.rejected{incomplete_plan_items}` 为 0；`run.started` 回显 `profile_id=general`；回放 corpus 测试对 coding 宿主不回归。

**阶段 4：记忆生命周期接到 Run 契约上（VoxLoom）**

做：
1. 学习输入改为 Session 消息 + Run 终态/检查点/事件；只学 `completed` 与用户明确接受的 `partial`；注入过的记忆文本带结构标记，capture/observer/Dream 丢弃。
2. 修两项 P2（最终注入预算、过期观察正文清理）。
3. DM 线：个人 scope（person × agent），retrieval 层带证据（Run id + 句柄 + 跨 Run 重复观察）自动沉淀，profile 层本人确认，授权语句永不自动；评估是否复用 Runtime `memoryPort` 的 capture/review 作为底层（10-08 评审切片 2）。
4. 群线：召回证据用于排序与建议确认，不改变生效规则。
5. 子 Run / routine 产物标记不可晋升。

完成标准：10-08 评审的最低验收矩阵（同人跨任务与重启连续；不同人共用 Agent 隔离；个人→群不传播；撤权；遗忘后旧 Run、Dream、重试、队列回放不能再注入或学习；预算在最终内容边界成立），加上：被撤回/partial 的候选不出现在任何记忆候选的来源里；一条档案被模型复述后不会产生第二条候选。

**阶段 5（可选）：Steer 与子 Run**

做：同一 Session 的后续消息（同请求者）以 steer 送入运行中的 Run；子 Run 状态替代正则；a2a 产物按 a2a 设计进入 Session 的 artifact 引用。

完成标准：运行中追加一句纠正，不产生第二个 Run，`run.input.accepted` 出现且最终回答反映纠正。

### 4.5 若不统一：替代顺序

如果不接受把阶段 2 作为公共契约，替代顺序是：阶段 0 → 阶段 1 → 阶段 3（Runtime 独立推进）与 10-08 评审切片 1–3（VoxLoom 独立推进）并行。代价：VoxLoom 记忆侧会继续以 session 轮换处理记忆变化，群里继续两份历史，Runtime 侧 session 仍以能力 digest 轮换；两边各自做完后仍要回头对齐 Session 身份，届时 Runtime 已为通用 profile 改过一次 session 逻辑，等于改两次。

## 5 对另外两份评审不同意的地方

### 5.1 对 Codex 的 harness 评审

- 复核 §7 列的十条维持。补充一条：Codex §7 的职责表没有 Session 一行，把“上下文连续性”并入 harness。本文认为 Session 必须是独立责任方——它由宿主定义身份、由 Runtime 承载历史，harness 只消费它的窗口。不分出来，就说不清为什么能力变化不该轮换 session。

### 5.2 对 deep-dive

1. §4 开头的“group-memory feature 尚未存在、仍在主路径”已过期：`features.ts:18` 有该 feature，默认关闭，dispatcher `:1406` 按它门控。
2. §5 对照表与 §4.7 把“没有压缩前记忆 flush”列为 VoxLoom 的缺口。按用户的记忆模型这是正确行为：短期连续性走 WorkCheckpoint 与 recall，不走长期笔记。不应补。
3. §4.7 “没有跨任务的个人长期记忆”成立，但没有说明 Runtime 内已有完整的 capture / review / scope 管线被 VoxLoom 主动关闭（`runtime-host.ts:830-831, 892`）。个人记忆的问题是接入与治理，不是从零建。
4. deep-dive 把 Runtime session 历史归为“可恢复的对话历史，不是长期记忆”（§4 开头）——同意——但没指出它按 sender 分片、与 VoxLoom 群级历史重叠（§2.1）。对群线这是最大的结构问题，而不是记忆表的任何一条。
5. §3.7 对 OpenClaw Active Memory 的描述是中性的；放到 VoxLoom 语境我明确不借鉴（§3.1）：它是文本启发式触发的阻塞子代理。
6. §6 “VoxLoom 把闸门放在人身上”对群线正确；对 DM 线，用户已允许普通事实带证据自动沉淀，deep-dive 没有区分两条线。

### 5.3 对 10-08 评审

- 方向与切片同意。顺序上不同意把“验证 Runtime `memoryPort`”放在切片 2：在 Session 身份（本文阶段 2）定下来之前接 memoryPort，会把 Runtime 的 `session/principal` scope 绑到今天按 sender 分片的 session 上，之后要改。应放到阶段 4。

## 6 需要先补的观测（汇总）

| 观测 | 位置 | 用途 |
|---|---|---|
| harness 事件白名单 | `src/telemetry/normalize.ts` | 阶段 1 的 A/B；阶段 3 的回归 |
| `run.started` 回显 profile / mode / interaction_mode | Runtime | 证明阶段 3 生效 |
| 按 Run 的 ContextManifest（块名、digest、字节） | VoxLoom 提交路径 | 阶段 2 的合一与去重；记忆来源锚点 |
| session 轮换原因计数 | runtime-host `invalidateRuntimeSession` 调用点 | 阶段 2 完成标准 |
| 群 Run 中两份历史的重叠字节、总上下文字节 | 由 ContextManifest 派生 | 阶段 2 收益度量 |
| 终态原因分布（partial / rejected 细分） | 已有 `run.*` + 新增 `completion.rejected` | 阶段 1、3 |
| 记忆候选的来源 Run 终态 | observer / Dream / capture 入口 | 阶段 4：排除 partial / 撤回来源 |
| 注入记忆被复述导致的重复候选数 | Dream 去重日志 | 阶段 4 的“召回不等于新事实” |

## 7 未核实与风险

- 群线 Session 改为 installation 级后，`hasPendingQuestion`、public-read 后缀、共享 MCP 授权的现有假设都按 sender；改动面需要在实施前逐一核对（本文未核）。
- Runtime 的 `memoryPort` scope 模型（`principal/profile/session`）能否表达 person × agent 与 installation 两种 scope，本文未验证；10-08 评审建议的合约验证仍需要做，只是顺序后移。
- 阶段 3 的通用 profile 对 KnowLoom / Aerie 等其他宿主的影响未评估；若它们依赖闲聊折叠或 Plan/Build 文本，应以宿主标志区分而非全局删除。
- OpenClaw / Hermes 的所有事实来自 deep-dive 与 Codex 文档，未对上游源码复核。
