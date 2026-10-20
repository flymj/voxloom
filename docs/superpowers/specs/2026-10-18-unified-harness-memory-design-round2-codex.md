# Harness 与记忆统一设计第二轮回应

日期：2026-10-18。作者：Codex。性质：收敛讨论，不是实施计划。

已读 [Fable 统一设计](2026-10-18-unified-harness-memory-design-fable.md) 全文，对照 [Codex 上一版](2026-10-18-unified-harness-memory-design-codex.md) 并重新核对代码。本轮基线仍是 VoxLoom `93a1b6dfd9a0`、Flyclaw Runtime `d81a8b674d5f`；Fable 文档基线为 `045aa98`。本轮只修改设计文档，不改产品代码、不提交、不推送；以下是我的最终立场，不代表另一位评审者已确认接受。

## 1 五点最终立场

| 待决项 | 立场 | 建议收敛结果 |
|---|---|---|
| 1 顺序 | **折中，调整上一版交付顺序** | 先补观测并写清最小契约，马上开展可回滚的 Harness 事实化；不等完整 Session 投影改造完成。会话合并、通用 profile 和长期自动学习仍依赖公共契约 |
| 2 群 Session | **坚持，收窄实施范围** | 群公开对话可以以 installation/thread 为逻辑 Session；先建立公开事件与私人分支映射，再消除重复投影，不直接合并物理 Runtime histories |
| 3 群普通事实自动沉淀 | **坚持用户已定规则** | 群与 DM 都可以带证据自动沉淀普通稳定事实；不得推导授权，不得把个人事实自动公开到群；群业务写操作使用请求者本人身份 |
| 4 规划与完成门 | **坚持，澄清耗尽含义** | 保留规划，切断辅助计划与强制完成门的耦合；文本守卫耗尽不能单独制造 partial，也不能强制成功。实际预算/必要执行未完成时返回真实 partial |
| 5 失败经历长期观察 | **坚持，增加准入限制** | 可以保存有范围、时间和证据的有限观察；不把每次失败都长期保存，不从一次失败推导永久不可用或绕过权限的方法 |

共同点已经足够明确：Session 管连续性，Run 管执行与授权，长期记忆管稳定信息；工具结果和恢复事实要保留；开发方法移至适用指令/技能；不靠长期库补短期缺失。剩余争议主要是交付顺序、物理会话合并方式以及学习资格的判定粒度。

## 2 顺序的折中

Fable §2.3 的理由成立一半：错误的 partial 和撤回会使结果难以解释，因此不应拖延低风险减法。但“先事实化 Harness，否则不能设计 Session/Run 契约”不成立；契约恰恰要容纳 completed、partial、failed、cancelled、waiting 与未知效果，不能依赖上游已经完美分类。

也不要求先完成我上一版 P1/P2 的全部实现才动任何 Harness。这里接受 Fable 的交付建议，调整为：

1. **观测与薄契约**：明确逻辑 Session、Runtime generation、Run、来源消息、请求者、audience、终态与效果的区别；记录现有块来源、大小、干预原因和轮换原因。先记录，暂不重组输入。
2. **早期事实化小切片**：文本 incomplete-turn 改为记录/受限对照；语言策略与 Agent 指令对齐；拆分开发方法提示。对闲聊折叠的调整保留授权、审批、挂起和未知效果围栏，逐宿主验证。每项可独立回滚。
3. **Session 映射与实际投影契约**：建立公开/私人分支、来源去重、最终预算、checkpoint 与依赖失效，再改变会话复用和工具 profile。
4. **通用 Harness 与长期记忆分别交付**：两者消费同一契约，不打包成一次重写。普通事实自动学习在来源、audience 和失效闭环可验证后接入。

这不是先抽 4000 行通用循环再修 Session。早期切片不改 Session key、不合并 transcript、不移除完成所必需的执行校验。

代码依据：Runtime [coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts) 的 `classifyIncompleteTurn` 应用分支会在重试耗尽时直接发 `run.partial{reason:model_incomplete_turn}`，与自然停止后的正常完成判定不同；同文件的 pending snapshot、`unknown_outcome`、steer drain 和 compaction 是独立恢复责任，必须保留。VoxLoom [runtime-host.ts](../../../src/runtime/runtime-host.ts) 的 `runtimeRequestedMode` 和 submit 参数又说明，根因调整不能只改 adapter。

验收不采用 Fable 的“问候必须 tool_count>0”。正确标准是：在授权允许时不因问候正则剥离工具或改掉 Agent 的 Runtime 基础提示；模型仍可选择零次工具调用。`tool_count` 指暴露 schema 数还是实际调用次数必须分列；已有明确 tool-free 路由也不能被误判失败。

## 3 群公开 Session 与私人执行分支

接受 Fable 对双份历史的诊断：当前群窗口和按 sender 的 Runtime memory 重叠，会产生重复、截断差异和不同的连续性。**逻辑上统一群公开历史是目标；直接改 key 并合并两份物理历史不是安全的第一步。**

本轮核对出的限制：

- [conversation-context.ts](../../../src/dispatch/conversation-context.ts) 的群窗口是最近 8 条、总文本 12000 字符的背景投影，作者标签使用显示名，明确禁止把他人历史请求当作本轮授权。它不是完整执行记录。
- [dispatcher.ts](../../../src/dispatch/dispatcher.ts) 的 `conversationSessionScopeId` 按 sender 分区；同文件先决定 `self_task/shared_read`，本人任务在 `retainInboundMessage` 前转出。因此可供合并的 installation 历史并不包含所有私人执行上下文。
- [channel-ledger.ts](../../../src/accounts/personal-tools/channel-ledger.ts) 的 `openSession` 含 user、agent owner、agent、connection、conversation；[executor-main.ts](../../../src/executor/executor-main.ts) 用宿主 dispatch 的 session key 决定持久目录与 Runtime scope。它们提供了实质隔离，不是多余命名。
- [runtime-host.ts](../../../src/runtime/runtime-host.ts) 在同一 Runtime session 内查 pending questions：多个则报 `runtime_question_ambiguous`，一个则尝试接为回复。当前路径依赖已有会话分区；改成群 key 前，问题必须按 Run、问题 id 和可回复主体绑定。

最小映射不另建一份全量工具账本，只补：公开来源消息 id、可信 actor、逻辑 Session/分支、Run 关联、audience、结果与 artifact revision 引用。公开事件仍复用现有存储，执行证据仍在 Runtime/现有任务账本。

然后从同一来源生成一份**有效上下文视图**：已被 checkpoint 覆盖的消息不再全文重复注入；保留来源水位和未决任务。Runtime 摘要和宿主原文可以是同一事实的不同派生表示，不要求删除所有副本才能算统一。私人分支只回传获准公开的结果或引用，不合并私人 transcript、credentials、工具授权或完整 artifact 正文。

普通能力、目录和记忆更新不应重置逻辑 Session；但在尚未实现 Run 级授权隔离前，不能先移除现有物理轮换。即使目标架构完成，撤权、租户/执行边界变化或隐私删除仍可能要求更换物理 Runtime generation，并从清理后的公开视图恢复。Fable“轮换只剩 forget/显式 reset”应限于逻辑会话语义，不能作为禁止安全重建的规则。

验收除 A/B/C 三位成员连续发言，还必须有：A 的问题不会被 B 的普通消息自动回答；A 的私人任务、工具结果和 artifact 不进入 B 的上下文；记忆修改后逻辑对话继续；删除后的物理重建不复活已删内容。

## 4 群普通事实自动沉淀

**坚持允许。用户已经作了决定，不应再把“群还是 DM”当成普通事实自动生效的总开关。** Fable §3.2 的“群只能排序建议确认，DM 才能自动”与其 §4.3 允许多人 observation 也不完全一致，需要改为按内容与证据分类。

现状也不是全人工确认：[memory-policy.ts](../../../src/knowledge/memory-policy.ts) 的 `decideActivation` 允许 `dream_fact` 自动成为 active observation/retrieval；`validateDreamEntry` 用受信 handles、过期、来源身份和人数分类。这证明现有模型已有“可用观察”与“确认档案”的区别，但人数仍不能代替命题支持证据。

建议统一为：

| 信息 | 可自动发生的事 | 不能由此发生的事 |
|---|---|---|
| 有来源的群普通事实 | 保存为带证据、适用范围、时间与冲突状态的观察，可供检索 | 不升级为群强制规则，不授予访问/写入/免审批 |
| 某成员陈述或团队决定 | 准确记录“谁在何时说过/确认过什么”；有效组织规则另按受信治理处理 | 不把一句主张或多人复述当作组织认可 |
| 私人上下文中的事实 | 在个人范围保存；公开部分有明确披露依据才回群 | 不因任务从群触发就自动公开 |
| 账号、工具、写操作或审批权限 | 保存历史记录；实际变更走宿主受信操作 | 不以记忆为授权来源，不借群主/Agent owner 身份代写 |

“带来源”不是只放一个 id：来源需能定位、未失效、与事实有关。单一可信工具结果也可能足以支持普通观察，不应强制两个群成员说过才允许自动保存；独立证据不足时只能记录为陈述/未核实观察。

用户所说“群写操作用请求者本人身份”继续适用业务动作和受权写工具。自动记忆持久化是宿主按已定学习策略保存带作者归属的内部记录，不能借这一路径执行外部业务写入或冒充成员确认。若某“记忆操作”实际改变 Agent 指令、共享配置、授权或披露，它就不是普通事实自动沉淀，必须走相应受信操作。

当前 [dispatcher.ts](../../../src/dispatch/dispatcher.ts) 的 sender-based routing 已把已验证/可配置身份的请求送 `self_task`，其余走共享只读；新设计应保持这条边界，不能用共享 Session 将本人执行又折回宿主账户。

## 5 规划与完成判定

这里实际有两个独立问题，不能将它们绑定为“删工具并接受最后答案”。

### 5.1 保留规划，解除辅助计划的强制约束

坚持保留规划能力。可以保留或提供通用的计划工具；具体是否沿用 `update_plan` 名称是实现选择，不应成为方向争议。模型的辅助清单可修订、跳过、替换，不能自动增加用户要求。

Runtime [completion-gate.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/completion-gate.ts) 在 `require_plan_completion` 下将未 completed/skipped 的项目列为 `incomplete_plan_items` 并拒绝；[governed-assembly.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/governed-assembly.ts) 将 Build evidence contract 与该开关联动。这才是应解开的耦合。

若计划中的条目对应用户明确要求而未满足，仍应据该要求判断未完成；若只是过时的实现思路，不必为了清掉清单再做无关工作。删除工具虽能让 `incomplete_plan_items=0`，却不能证明 Agent 的规划或目标完成能力变好。

### 5.2 区分文本守卫与真实执行预算耗尽

| 原因 | 最终立场 |
|---|---|
| 正文句式被 incomplete-turn 重复判中，除此没有未决工作 | 停止该文本守卫，回到普通候选检查；可以正常完成，不因守卫重试次数制造 partial |
| 工具仍未结算、效果未知、必要子 Run 未完成 | 如实挂起、继续或 partial/reconciliation；不能接受最后一句话就标成功 |
| 实际预算到顶而用户要求未满足 | 返回已有结果、真实 partial 与继续位置，回到 Session |
| 用户要求已满足，只剩多余辅助计划项 | 可完成，并更新/解释过时计划；不要求继续做无关步骤 |
| 当前只有截断输出或工具协议残片 | 有界协议恢复；没有完整交付时如实说明，不能声称目标已完成 |

所以可以接受 Fable“文本守卫不应把完整答案降级”的意图，不接受“模型两次坚持同一句就是完成证据”。Runtime 已经对恢复快照中的 `unknown_outcome` 设置围栏；不能因删文本守卫而绕过它。

验收同时统计**错误 partial 与错误 completed**。仅让 `model_incomplete_turn` 变为零不足以通过；效果缺失、未知工具状态不能被掩盖。

## 6 失败经历能否形成有限观察

**坚持可以，但按候选证据判定，不按 Run 终态一刀切。** Fable 阶段 4 的“只学 completed 与用户接受的 partial”，会排除有用失败证据，也不能保证成功 Run 的每个结论都可靠。

例如，工具回执能支持“在环境 E、版本 V、时间 T，命令 C 返回错误 X”。它不自动支持“工具 C 永远不可用”，更不支持“以后绕过审批”。如果该信息缺少跨会话用途，只留 Session/Run；若对未来相同环境有明确价值，可成为有限观察，在环境/版本变化、反例或到期后复核或失效。

最低准入：

1. 引用真实工具结果或受信用户更正，保留环境、时间与所观察的结果；不把模型猜测当失败原因。
2. 说明未来适用范围，区分“已观察到错误”与“已证明根因/可靠解决法”。
3. 不是秘密、内部恢复提示、召回材料复述或被撤回的虚假成功声明；受原始 audience 和删除约束。
4. 不自动转成永久方法或新技能。失败后验证过的解决法可以另形成可复用经验。

本轮核对了实现限制：Runtime [memory-capture.ts](../../../../flyclaw-runtime/agent-core/src/rpc-server/memory-capture.ts) 的 `captureRunMemory` 当前直接跳过非 completed；`memoryCaptureInput` 只取 intent、已接纳 steer 和 result，不直接取工具证据。VoxLoom [dispatcher.ts](../../../src/dispatch/dispatcher.ts) 的 `observeCompletedTurn` 同样 gated by completed。这是现状约束，不是失败经历永远不能学习的设计理由；目标实现需要为失败观察增加受控证据输入，不能简单删掉状态判断就算完成。

子 Run 和 routine 也不应被整类永远排除：它们不能直接把自报结论晋升为 owner 确认事实；经父侧/宿主核对的原始工具证据可以支持有限观察。这样保留自动化工作产生知识的价值，同时避免自我复述放大。

## 7 对方指出的问题与本轮修正

### 7.1 认可并落实

- **早期事实化不应等整个投影工程完成。** 已在上一版阶段表新增早期切片，并修订最后的顺序建议；本轮 §2 给出不触碰隔离和恢复的边界。
- **必须显式盘点 Runtime 原有记忆组件。** 上一版只强调“不能开个开关就获得个人产品记忆”，没有清楚列出 capture/review/scope 的复用位置；已补充。优先验证现有 port，避免平行新建提取队列。
- **现有消息窗口和 Runtime memory 的重叠值得先测。** 采纳“先记录块清单、不改组装”和轮换原因计数；增加 source id 覆盖/重复量，不能只用字符串相似度证明重复。
- **Steer 要分清 Runtime 能力和 VoxLoom 接入。** Runtime 已有输入消费与恢复机制；本轮检查的 VoxLoom 主执行路径未找到运行中 steer 提交接线，问题回复也不是任意 steer。上一版明确补充这个现状，设计中的 steer 不再容易被误读为已有端到端能力。

Fable 针对最初 Harness 评审的闲聊折叠、requested_mode、plan 完成门、partial 耗尽以及 document loop 不可直接切换等补充，上一版统一设计已经接受，不作为本轮仍有分歧的内容。上一版 §4.2 已单列 Session 职责；“没有 Session 一行”适用于更早的评审，不适用于被比较的统一稿。

### 7.2 不认可或需要收窄的推论

**Harness 假 partial 会经 Runtime capture 直接污染长期记忆，当前证据不支持这条必然链。** Capture 当前跳过非 completed 且 VoxLoom 主动禁用该原生记忆面。VoxLoom `retainAssistantMessage` 保存的是 `outboundBody(run)`，并不直接保存每个被撤回候选；`observeCompletedTurn` 又有 completed 条件。Observer/Dream 可读历史窗口，仍有上下文污染风险，但不能据此宣称所有撤回候选、completion feedback 已经被 capture 全部学习。应分别验证输入入口，再决定来源筛选。

**“Runtime 已有完整个人记忆管线”需要限定。** 有可复用组件，不等于 VoxLoom 多主体治理已经完成。Runtime [memory-review.ts](../../../../flyclaw-runtime/agent-core/src/rpc-server/memory-review.ts) 的 `unifiedMemoryMode` 要求 Port、host admin 与启用的工具；仅注入 Port 不等于可用完整 review。其 review scope 使用 `local-single-user`，`consolidate` 明确返回 unsupported。个人/群范围、遗忘与后台提交仍需合约验证。

**“相关遥测事件全部丢弃”仍需更正。** [normalize.ts](../../../src/telemetry/normalize.ts) 为非白名单事件保留类型、序号、时间而清空 data，[store.ts](../../../src/telemetry/store.ts) 保存该记录；因此部分频次仍可统计，scene/reason 无法可靠细分。还需核对 [run-events/projection.ts](../../../src/accounts/personal-tools/run-events/projection.ts) 的未知撤回原因折叠，不能只加一处白名单就声称完整。

**一个 ContextManifest 不等于合并所有冻结存储。** Run admission 快照、长期条目 recheck、工具执行快照分别保护不同边界。采用统一关联与来源清单，保留它们的验证职责；不为了“一份实现”删除跨库提交和恢复所需的 fence。

这些修正不削弱 Fable 关于观察不足与治理未接通的方向判断，只使实施前提更准确。

## 8 采纳的新点与剩余取舍

除上文已采纳的先记录 manifest、历史重叠与轮换原因，还采纳：

- 按 Run 回显 **effective profile/mode/interaction/tool exposure**，用于证明通用路径真正生效；这些是观测结果，不是允许宿主继续按能力猜任务。
- 在受控记忆工具响应里显示实际注入/存储预算和超限原因，帮助模型选择摘录或按需读取。不把整个群档案的自动合并权一并交给模型。
- 将 `memoryPort` 早期只读/合成 scope 验证与后续生产接入分开：薄契约写清后可提前做适配能力验证；在身份与删除契约未通过前不接真实个人数据。

建议用户直接采用的收敛方案是：**观测与薄契约 → 可回滚事实化 → 公开/私人映射与投影 → 通用 Harness 和长期学习分别交付。** 不必在“整个 Harness 先做完”和“整个 Session 先做完”之间二选一。

仍需另一位评审者确认的实质点：

1. 是否同意先映射而非直接改 installation 物理 key。建议用户选择先映射；后续可在证明无私人内容/问答归属问题的公开只读范围内统一物理承载，不永久保留重复历史。
2. 是否同意保留规划、按真实执行事实决定终态。建议选择保留规划；若早期最小 profile 暂不暴露特定计划工具，应标为迁移限制，而非通用 Agent 永久禁止规划。
3. 是否同意按候选证据允许失败与经核对子任务观察，而非按终态/执行种类整类禁止。建议允许有限观察，并先用离线样例验证不泛化和不泄漏。

第 3 项群普通事实自动沉淀已经由用户决定，不应再次请求批准或退回“所有群事实先人工确认”。方案细化只剩证据强度、范围、冲突与有效期的验收，不涉及放宽授权。
