# 统一设计第二轮：对 Codex 统一设计的回应与收敛

日期：2026-10-18。性质：讨论与设计收敛，不改代码。评审者：Fable 5.1。

对方文档：`2026-10-18-unified-harness-memory-design-codex.md`（基线 VoxLoom `93a1b6d`）。我的上一版：`2026-10-18-unified-harness-memory-design-fable.md`（基线 `045aa98`）。两基线之间只有文档、生成文件与两处测试差异（`git diff --stat 045aa98 93a1b6d`），本文引用的代码行在两者一致。Runtime 基线同为 `d81a8b67`。

## 0 五点最终立场一览

| # | 分歧 | 立场 | 一句话 |
|---|---|---|---|
| 1 | 顺序 | **折中** | 主线接受 Codex：观测 → Session/Run 契约 → 投影 → 通用 harness。但有 kill switch 的文本守卫（incomplete-turn 文本景、语言守卫）不依赖契约，P0 对照数据支持后即可翻默认；`requested_mode` 解耦与循环抽取必须在契约之后 |
| 2 | 群线 Session | **折中，偏向 Codex** | 先定逻辑 Session（VoxLoom 持有、事件带 audience）与物理 Runtime 上下文的映射；私人分支已经存在，不是新东西。但共享身份分支的物理 session 应从 per-sender 并为 per-installation，作为映射的一个可验证子项 |
| 3 | 群普通事实自动沉淀 | **改变** | 按用户决定：群内普通稳定事实带来源自动成为会过期的 `observation`（retrieval 层），不再要求多成员；规则/约定/偏好/权限仍需确认。记忆永不授权；“写操作需本人身份”是 Run 授权问题 |
| 4 | update_plan / 完成门 | **改变** | 保留规划；通用 profile 的完成契约不含 plan 完成；文本守卫耗尽 → 回正常完成门（不自动接受、不自动 partial）；真实预算耗尽 → 真实 partial + checkpoint 回 Session |
| 5 | 失败经历 | **折中** | 允许形成有限的“环境观察”：scope 为执行环境、带工具回执来源、有过期、被后续成功取代；不能成为 profile、规则或“工具不可用”；harness 撤回的候选与 nudge 不是来源 |

## 1 对方指出的我的错误

对应 Codex §6.1 的八条。

| # | Codex 的指摘 | 我的回应 | 证据 |
|---|---|---|---|
| 1 | “耗尽就接受最后答案”不能作统一结算规则 | **认可，改措辞。** 我要表达的是“文本守卫不决定终态”，写成“接受”是错的。正确表述：守卫重试耗尽后，把回答作为候选交给正常完成门，由门检查未结算输入、未知工具结果、子 Run 与显式效果回执。今天的问题恰是耗尽时**没有**走门 | `coding-adapter.ts:1990-1999`（incomplete-turn 耗尽直接 `return` `run.partial`）、`:1953-1960`（句中起头同样）——都在 `evaluateCompletion`（`:2129`）之前返回 |
| 2 | 不赞成删 `update_plan` | **认可，改立场。** 耦合点是 `require_plan_completion = (completion_contract === "build_evidence")`，通用 profile 不用 `build_evidence` 即自动解耦，无需删工具。而且 plan 是 session 级持久、后续 Run 继承的工作记录，正是 Session “当前话题 / 未决工作”的现成载体 | `governed-assembly.ts:3826`；`session-manager/session-plan.ts:72-92`（`SessionPlanService` 从 journal 读 canonical plan 并绑定到每个 Run）；`governed-assembly.ts:3745-3753`（retained plan 注入 current_run_instructions） |
| 3 | “句中起头是执行边界”证据不足 | **部分认可。** 正则很窄（只匹配以 `，。；：！？,;:)]】》}`、“` ”或“等）”开头），误触发概率低，这点我维持；但它耗尽后也直接 `run.partial`，与 incomplete-turn 同病。收敛为：输出质量信号 + 有界重试，不决定终态，不与 provider 截断同级 | `coding-adapter.ts:279`（`FRAGMENTARY_ANSWER_START`）、`:1953-1960` |
| 4 | 结构化输入不自动等于合理边界 | **认可为“必要非充分”。** 结构化事实是必要条件（否则在猜），还要看约束的定义权（用户要求、宿主授权）以及是否对应本轮目标。plan 条目就是反例：结构化、但由模型自定，不应门控 | 同上 |
| 5 | “遥测全部丢弃”说得过重 | **认可，修正。** `sanitizeRuntimeEvent` 对所有事件保留 `kind/sequence/occurredAt`，只对 `metadataKinds` 填 `data`；所以 `model.retry` 可计频次，但 `code/scene/reason_code` 丢失。产品侧再把 `incomplete_turn / wrong_language / empty_output / …` 折成 `provider_error`。改口为“原因字段缺失，并在产品事件层二次折叠”；采纳 Codex 的端到端字段覆盖核查 | `src/telemetry/normalize.ts:98-127`；`src/accounts/personal-tools/run-events/projection.ts:3-7, 19` |
| 6 | “重试后高相似且无新工具 = 误判”只能筛样本 | **认可。** 相似度用于选样，判定回到目标、输入是否完整、执行事实与人工判读 | — |
| 7 | “问候即使调工具也只是多一次读取”不成立 | **认可，修正。** Build profile 暴露 `write_file / run_command / apply_patch`；删除闲聊折叠时授权边界不变，但必须在“进行中任务 / 等待问题 / 无任务”三种背景下测，不以“模型会自己处理”代替验证 | `capability-profiles.ts` `BUILD_RESIDENT_TOOL_IDS`（`write_file`、`apply_patch`、`run_command`） |
| 8 | “所有只读会话都被要求 Plan”需限定（unbound 分支在前） | **不认可，给证据。** Runtime 的 unbound 分支对 VoxLoom 会话路径不可达：读会话也会把 `runtime-root` 注册为 repository 并以 `repository_id` 创建 session，`resolveSessionWorkspaceContext` 有 `repository_id` 即 bound；`create_unbound_session` 只被 `ops` 特性的 task-worker 调用。所以所有以 `requested_mode=plan` 提交的 VoxLoom 会话 Run 都落入 Plan 分支。唯一例外是闲聊折叠（那是另一层，系统提示整段替换） | `runtime-host.ts:1876-1879, 1903-1904, 1983-1999`；`rpc-server/workspace-context.ts:79-120`；`src/ops/task-worker.ts:390-391` |

## 2 五个分歧逐条

### 2.1 顺序：先 harness 事实化，还是先 Session/Run 契约

Codex 的论证：两处减法完成不等于根因消除；主路线先保证连续性与可观测契约；开关对照可以在 P0 做。

**最终立场：折中。** 按依赖关系而不是按标签排：

- **不依赖契约、有开关、可回滚**：incomplete-turn 的四个文本景、语言守卫。它们的影响点只在 `coding-adapter.ts:1965-2001, 2028-2052`，不碰 session、授权或记忆。P0 的开关对照拿到数据后就可以翻默认，不必等 P1/P2。
- **依赖授权测试**：闲聊折叠删除（Codex 第 7 条成立）。放 P1 并行，用三种背景场景验。
- **依赖契约**：`requested_mode` 由能力推导的解耦、通用 profile、循环抽取。它们碰 session 以能力 digest 轮换（`runtime-host.ts:1932-1945`）和 `current_run_instructions` 的注入条件，必须在 Session/Run 契约之后。
- **维持的一点**：事实化终态是 P4 自动沉淀的前置（假 partial、撤回候选不能当学习输入）。Codex 的 P3 在 P4 前，已满足。

收敛后的顺序见 §6。

### 2.2 群线 Session：直接并为 installation 级，还是先建映射

Codex 的论证（E8/E9、§3.3）：群共享消息、按发起人执行、私人延续是三个维度；私人任务有独立分支与本人 Runtime 上下文；删除 sender 分区不等于实现共享 Session。

**最终立场：折中，偏向 Codex。** 核对代码后确认：私人分支早已存在——私人任务在 `retainInboundMessage` 之前就被 `#handlePrivateTaskInbox` 转出（`dispatcher.ts:863, 883, 2462`），走 channel-ledger 的 `sessionKey = digest(scopeKey:epoch)`（`channel-ledger.ts:225-226, 538`）与 executor 的 durable session，根本不用 `installation:foreground:sender`。所以“把群 session 并为 installation 级”不会把私人上下文混进去；我上一版没把这条边界说清，Codex 的担心有依据。

但我维持一个子结论：**共享身份分支**的物理 Runtime session（`conversationSessionScopeId`，`dispatcher.ts:164-172`，仅 3 处调用）只承载共享身份的 Run（Agent 自己的工作目录、群授予的 MCP、群知识库），按 sender 分片没有隐私收益，只造成与 VoxLoom 群级历史的双份（`conversation-context.ts:5-7` 8 条 / 12k 对 `session-context.ts:904, 1093` 8 轮 / 16k）。合并它是 P1 映射里的一个可验证子项，不是替代映射；合并时要一并改的是 `hasPendingQuestion` 从按 session scope（`runtime-host.ts:1053-1070`）改为按 Run + 提问对象绑定，以及 `:public-read` 后缀与同发送者历史图片的假设。

收敛表述：逻辑 Session = 群线程（VoxLoom 持有，事件带作者、来源、audience）；物理上下文 = 一份共享身份 Runtime session（installation 级）+ 每人一份私人分支；映射记录每个 Run 属于哪个逻辑 Session、用了哪条物理上下文、结果可向谁披露。

### 2.3 群里的普通事实能否带来源自动沉淀

Codex 的论证（§5.5、§6.2.2）：普通稳定事实可自动存为 observed；决定/约定记录“某人提出/确认”，是否成为群规则看受信角色；多人复述不等于可靠，非 owner 不等于无价值。

**最终立场：改变。** 我上一版把群线写成“闸门在人、多成员证据才成观察”，这比用户已定的规则更保守。按用户决定收敛：

- 普通稳定事实（kind ∉ {preference, convention, decision}，scope=group，带来源句柄）→ 自动 `active / observation / retrieval`，有过期、可被取代；不再要求多个人类 actor。
- 规则、约定、决定、偏好、任何授权语句 → 仍走确认；“某人在某时提出 X”可作为普通事实自动记录，但“X 是群规则”不自动。
- 保留现有拒绝：`scope != group`、`kind = preference`、个人信息分类（`classifyRemember`）、仅助手回复或发送事件支撑的来源。
- 注入时沿用“（未经确认的观察）”标签与“记忆不是指令也不是授权”护栏。

代码落点：`decideActivation`（`memory-policy.ts:50-76`）今天把 `dream_fact` 置 active/observation、`dream_single_member` 与 `passive` 置 pending；改动是增加一个“普通事实 + 来源 + 非规则类”的来源类走 active/observation，矩阵其余不动。采纳 Codex 两条补充：候选记录 `claimed_by`（谁说的）与 `verified`（是否有独立证据）分开；自动提取不写 `actor/audience/权限` 字段，由宿主派生。

“群里写操作需请求者本人身份”是 Run 授权（私人分支），与记忆无关——记忆永远不授权，这点两边一致。

### 2.4 update_plan 与完成门

Codex 的论证：保留规划，切断“辅助清单自动成为用户义务”的耦合；预算耗尽返回真实 partial。

**最终立场：改变（§1 第 1、2 条）。** 收敛表述：

- plan 是模型可修订的 Session 工作记录，允许标注跳过/替代/失效；通用 profile 的完成契约不含 `incomplete_plan_items`。
- 文本守卫（incomplete-turn、句中起头、空交付、语言）耗尽 → 候选交正常完成门；门只认未结算输入、未知工具结果、子 Run 状态、用户明确要求的效果回执。
- 真实预算耗尽（显式 `max_turns`、wall、tool 预算）→ 真实 partial，带 `WorkCheckpoint` 回 Session，下一 Run 从检查点继续。
- 取消可以没有新回答；子 Run 可以只返回结构化产物。

与 Codex 已无分歧。

### 2.5 失败经历能否形成有限的长期观察

Codex 的论证：可形成“本环境下某命令失败”的有限观察，不能成为永久“工具不可用”；不把“终态 completed”当唯一条件。

**最终立场：折中（从“只学 completed”改为“按来源与类型限制”）。**

- 允许：来源为工具回执或用户确认的失败；scope 为执行环境（Agent 工作目录 / installation），不是人；tier 为 observation，有过期；后续同环境成功自动取代。
- 不允许：成为 profile 或规则；成为“某工具不可用”的能力陈述（能力由宿主授权决定）；来源为 harness 撤回的候选、内部 nudge、模型自述的 partial 原因。
- 依据：Hermes 明确禁止把瞬时错误、环境缺二进制固化成持久规则（deep-dive §2.7）；Runtime capture 的输入包含失败结果（`memory-capture.ts` 头注释），管线上可行；VoxLoom 的 observation 已有过期与取代机制。

与 Codex 的差别只剩措辞：我把“失败观察”限定得更窄（只认工具回执来源）。

## 3 Codex 有而我没有的点，是否采纳

| Codex 的点 | 采纳 | 说明 |
|---|---|---|
| `RunOutcome` 三个独立事实：执行已结束 / 目标已满足 / 用户已收到 | 采纳 | 比我“终态 + 检查点”更准确；完成门只决定第一项 |
| failed / cancelled / partial 也回流 Session | 采纳 | 否则下一 Run 以为没试过 |
| 三类记录分离：执行记录 / 内容与学习来源 / 遥测投影；遥测不进正文 | 采纳 | 我的 ContextManifest 写在提交路径，应只存块名、digest、字节，不存正文 |
| Steer：目标 revision、消费序号、“缩小即时生效、扩大需新授权” | 采纳 | 进 P5 的 steer 设计 |
| 迟到子结果归档为关联结果，不唤醒旧执行、不重复投递 | 采纳 | — |
| “用户提到” 与 “已独立验证” 分开；自动提取不写 actor/audience | 采纳 | 见 §2.3 |
| “记住了吗”按写入回执回答 | 采纳 | — |
| P1 验收：关 `group-memory`、模拟记忆服务不可用，三个 Run 仍连续 | 采纳 | 直接证明“短期连续性不依赖长期记忆” |
| 跨阶段 12 个必测场景 | 采纳 | 与我的阶段完成标准合并 |
| 模型维护的话题投影，不先建主题分类器 | 采纳 | 与 plan 作为 Session 工作记录一致 |
| “protected ≠ 无限预算” | 采纳 | 受保护层也要计量 |
| E12/E13 端到端字段覆盖核查 | 采纳 | 见 §1 第 5 条 |
| 压缩前异步提出候选、失败不阻断、不作连续性 | 采纳 | 与我“不借鉴 flush”不矛盾：差别在它只是候选来源，不是连续性手段 |

## 4 对 Codex 文档我仍不同意或需修正的点

1. **§6.1 第 8 条**：见 §1 第 8 行。VoxLoom 会话路径不存在 unbound session，Plan 文本对所有只读提交生效（闲聊折叠除外）。
2. **§8 把 incomplete-turn 收缩放在 P3**：见 §2.1。有开关的守卫应在 P0 数据支持后就翻默认；放到 P3 等于让已知误判多跑两个阶段。
3. **§6.2.6 “不把陈述句/祈使句当安全边界”**：同意它不是安全边界；但作为记忆注入文本的默认句式仍有价值（降低被模型当作指令的概率），应保留为风格约定，与结构隔离并存，而不是因为“不是安全机制”就不要。
4. **§2 E3 “闲聊折叠应结合 Session 上下文评估”**：同意测试方法，不改变结论——结论仍是删除（或改宿主标志），测试用来证明删除后授权边界不变。
5. **§3.1 对 OpenClaw 个人文件选择的描述**与 deep-dive §3.3 其实一致（按 session owner/creator 选读、按请求者写）；我上一版 §3.1 写“按请求者选择”不准确，已在本文改为“按真实执行主体选择私人 overlay”。这条是修正我自己，不是不同意 Codex。

## 5 仍未收敛的点与建议的取舍

| 点 | 两边立场 | 建议用户如何取舍 |
|---|---|---|
| A. 有开关守卫的默认翻转时机 | 我：P0 数据支持后立即；Codex：P3 | 设一个数据门槛由 P0 决定，例如：撤回样本中人工判读误判占比 > 30%，或出现任何 `run.partial{model_incomplete_turn}` 的完整回答，即翻默认。若 Runtime 在契约前不发版，则按 Codex 顺序 |
| B. 共享身份 Runtime session 的粒度 | 我：并为 installation 级；Codex：先映射，不“改名” | 按产品语义定：群里 Agent 对对话的记忆是“群的”还是“每个人与它的私聊”。前者 → installation 级 + pending question 按 Run 绑定；后者 → 保留 per-sender，但必须删掉 VoxLoom 的群级 `RECENT_CONVERSATION_CONTEXT`，两份历史只能留一份 |
| C. 自动 observation 是否默认注入 | 我：默认注入 retrieval 段并带标签（现状）；Codex 未明说 | 保持现状并给 installation 一个开关；P4 上线一个月后按误用样本定 |
| D. 失败观察的过期时长、取代规则 | 都未定 | 实施期定；建议初值：与现有 observation 同样的最早来源到期，同环境成功即取代 |

## 6 收敛后的阶段顺序

| 阶段 | 内容 | 完成标准（合并两版） |
|---|---|---|
| P0 观测与基线 | 遥测补 `code/scene/reason_code` 等原因字段并消除产品侧折叠；`run.started` 回显 profile / mode / interaction_mode；按 Run 的 ContextManifest（块名、digest、字节，无正文）；session 轮换原因；开关对照（`FLYCLAW_INCOMPLETE_TURN_CONTINUE`、`FLYCLAW_RESPONSE_LANGUAGE_GUARD`、`FLYCLAW_SKILL_FIRST_GATE`、`FLYCLAW_COMPLETION_PROGRESS_STYLE`） | 构造 retry / discard / partial / plan reject / steer / compaction / child / forget 样例，逐个证明字段从 producer 到诊断可见；正文与凭据不进遥测；群 Run 两份历史的重叠字节可统计 |
| 并行（P0 后即可） | 最终注入预算、到期清理两项 P2；`AUTHORIZED_CODING_AUTONOMY` 拆边界/方法；有开关守卫按门槛翻默认 | 各自的回归测试；翻默认后 `run.partial{model_incomplete_turn}` 为 0 且目标效果不降 |
| P1 Session/Run 契约与映射 | 逻辑 Session（事件带作者/来源/audience）；Run 固定 sessionId / parentRunId / 起始水位 / 目标 revision / 版本引用；`RunOutcome` 三事实回流；共享身份 session 并为 installation 级（子项）；pending question 按 Run 绑定；闲聊折叠删除（含三背景授权测试） | 关 `group-memory`、记忆服务不可用，三个 Run 仍连续；重启 / generation 替换后成立；三成员连续发言第三个 Run 只含一份历史且含前两人归属；私人分支结果不进共享上下文 |
| P2 统一投影与 checkpoint | ContextManifest 成为契约；最终预算出口；Session checkpoint 与 Run execution snapshot 分离；来源依赖失效；轮换只剩 forget 与显式重置 | 强制压缩 + 重启后保留目标、未决工具/问题、消费序号、artifact refs；64000 字符候选不突破预算；修改已注入条目不轮换 session、下一 Run 清单含新 revision；forget 后旧内容不在任何后续清单 |
| P3 通用 harness | `requested_mode` 与能力解耦；通用 profile（完成契约不含 plan）；文本守卫耗尽回完成门；循环抽取保留 snapshot / steer / 挂起 / unknown_outcome / 子 Run | 只读问答无 Plan 文本；`completion.rejected{incomplete_plan_items}` 为 0；`final_synthesis` 只因显式预算；Aerie / KnowLoom 宿主回放不回归 |
| P4 长期事实与个人闭环 | 群普通事实自动 observation；DM 个人 scope；失败环境观察；claim/verified 分离；学习输入只用有来源的消息、工具证据与 `RunOutcome` | 10-08 评审验收矩阵 + Codex §8 P4 标准 + “撤回候选与 nudge 不出现在任何候选来源” |
| P5 | steer（目标 revision / 消费序号）、子 Run 事实化、skill 提议版本化、按实测决定检索增强 | Codex §8 P5 标准 |

跨阶段必测场景采用 Codex §8.1 的十二条，加一条：Agent 指令要求英文、用户中文提问，不产生语言撤回。
