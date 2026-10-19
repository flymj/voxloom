# VoxLoom Harness 与记忆分层统一方向设计

日期：2026-10-18。作者：Codex。状态：讨论稿，供方向评审；不授权实施。

首轮基线：VoxLoom `93a1b6dfd9a0`，Flyclaw Runtime `d81a8b674d5f`。首轮只新增本文，不修改产品代码、不提交、不推送。结论来自静态代码和上游资料，不是性能测试或线上故障归因结果。

第二轮修订：采纳“观测与薄契约后先做可回滚 Harness 事实化”的顺序，补充 Runtime 记忆组件复用与 VoxLoom steer 接入现状。五点最终立场和分歧以 [第二轮回应](2026-10-18-unified-harness-memory-design-round2-codex.md) 为准；没有进入实现。

材料：

- [Codex Harness 评审](2026-10-18-agent-loop-harness-direction-review.md)，基线 `288ee0e`。
- [Fable 独立复核](2026-10-18-agent-loop-harness-direction-review-fable.md)，基线 `045aa98`。
- [记忆系统对照文章](2026-10-18-openclaw-hermes-voxloom-memory-deep-dive.md)，VoxLoom 基线 `e371d4b70b16`，早于本轮默认 feature 收缩。

## 1 结论与设计前提

**适合统一设计，分阶段交付。统一的核心是 Session 与 Run 之间的上下文、来源和生命周期契约，不是把长期记忆合进 agent loop，也不是一次重写两个子系统。**

用户已经确定的模型作为本设计约束：

- **Session** 承载连续对话：消息、任务关系、artifact 引用、当前话题。
- **Run** 承载一次执行：自己的工具、授权、状态、结果；结束后结果回到 Session。
- **长期记忆** 保存跨会话稳定的事实、偏好、决定和经验。
- 短期连续性不依赖长期记忆；普通事实可以带证据自动沉淀，影响权限的内容不能自动生效。

当前最值得一起解决的根因有三项：

1. **运行环境与任务意图混在一起。** 可写目录被翻译成 Build，只读被翻译成 Plan；记忆或历史中的方法也可能被当成本轮应执行的流程。
2. **逻辑会话与某个 Runtime session 的存活混在一起。** 长期条目变更能使 Runtime session 失效，短期连续性因而受长期记忆更新影响。
3. **用户原话、运行证据、摘要、回流结果和记忆召回缺少贯穿全程的一致来源契约。** 局部已有冻结、句柄、纪元和 checkpoint，但尚未形成覆盖两条身份主线的产品契约。

这三项共同解释了为什么“让模型少受指挥”和“让模型正确记住上下文”需要一起设计。检索预算失守、去重与到期、语言守卫等则是独立问题，不必等待统一架构才能修。

## 2 当前代码事实与关键耦合

下表中的路径均以本轮 checkout 为准；Runtime 位于相邻仓库，单独分发 VoxLoom 时相应链接可能不可用。

| 编号 | 可核对的事实 | 对统一设计的含义 |
|---|---|---|
| E1 | [features.ts](../../../src/config/features.ts) 的 `MAIN_LINE=[]`，列表已包含 `group-memory` 与 `coding-pipeline`；[dispatcher.ts](../../../src/dispatch/dispatcher.ts) 对动态记忆命令、检索、注入做 feature 门控 | 记忆文章所说“群记忆仍在默认主路径”已过时；保留实现与默认运行要分开看 |
| E2 | [runtime-host.ts](../../../src/runtime/runtime-host.ts) 的 `runtimeRequestedMode` 把 write 映射为 Build，否则 Plan；提交同时发送 `access_mode` | 权限上限与任务工作方式应解耦，不能只改 Runtime 默认 domain |
| E3 | Runtime [governed-assembly.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/governed-assembly.ts) 的 `isConversationInteraction`、`aerieSystemInstructions`、`current_run_instructions`；[coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts) 的 `conversation` 清空工具 | 闲聊折叠不只影响工具，还改变 Runtime 基础提示；应结合 Session 当前上下文评估，而非只测单句问候 |
| E4 | [memory-profile.ts](../../../src/knowledge/memory-profile.ts) 的 `freeze/recheck/bind` 冻结条目 id/revision/digest；`sessionDependenciesValid` 在任一已注入或读过条目变化、失效时拒绝复用 | 长期条目更新会影响短期执行载体；冻结与新鲜度应分别归属于 Run 输入和后续上下文投影 |
| E5 | [runtime-host.ts](../../../src/runtime/runtime-host.ts) 的 session 选择在 forget epoch 或依赖检查失败时 invalidate；仓库/能力 digest 变化也可触发替换 | 逻辑 Session 必须能跨 Runtime generation 继续，不能以“Runtime session 换了”表示“忘掉整个对话” |
| E6 | Runtime [session-context.ts](../../../../flyclaw-runtime/agent-core/src/session-manager/session-context.ts) 已有跨 Run 上下文快照、logical turn 和 work checkpoint；[session-compaction-checkpoint.ts](../../../../flyclaw-runtime/agent-core/src/session-manager/session-compaction-checkpoint.ts) 有 accepted prefix 与顺序校验 | 不应重造全部事件账本；应复用并明确宿主 Session 与 Runtime 执行历史的映射和读契约 |
| E7 | Runtime [coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts) 在 steer drain 后更新 `input_delivery_sequence` 并保存快照；[compaction.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/compaction.ts) 保存来源快照、保留特定层，历史摘要标成不可信数据 | 已有可靠机制要抽取保留；不能为了小循环丢掉 steer、pending tool、恢复和 compaction |
| E8 | [dispatcher.ts](../../../src/dispatch/dispatcher.ts) 的 `conversationSessionScopeId` 含 sender；self-task 在 `retainInboundMessage` 前转出。个人 [channel-ledger.ts](../../../src/accounts/personal-tools/channel-ledger.ts) 的 `openSession` 以 user/agent owner/agent/connection/conversation 分区；[executor-main.ts](../../../src/executor/executor-main.ts) 用受信 dispatch 的 session key 选择稳定 scope | 群共享消息、按发起人执行、私人延续是不同维度；同群同 Agent 不意味着可以共用个人 Runtime 上下文 |
| E9 | [agent-calls.ts](../../../src/accounts/personal-tools/agent-calls.ts) 将子任务状态与 artifact revision 交回调用者；[service.ts](../../../src/accounts/personal-tools/service.ts) 的 child 不带父私有 session key | 子 Run 回流应成为有来源的结果事件，不能直接合并整个子 transcript 或长期记忆 |
| E10 | [retriever.ts](../../../src/knowledge/retriever.ts) 在命中摘录上限制 6000 字符；dispatcher 只保留 id 再读取全文；[memory-profile.ts](../../../src/knowledge/memory-profile.ts) 的 `retrievalLine` 渲染完整正文 | 最终模型请求需要统一预算出口；检索器局部预算不能代表实际注入量 |
| E11 | [memory-policy.ts](../../../src/knowledge/memory-policy.ts) 将多数来源置 pending，Dream 多人观察可 retrieval；[runtime-host.ts](../../../src/runtime/runtime-host.ts) 禁用原生 experience/memory tools | 当前群治理可复用，但个人长期记忆和“普通事实自动沉淀”不是打开原生记忆开关就能获得 |
| E12 | [normalize.ts](../../../src/telemetry/normalize.ts) 对不在 `metadataKinds` 的事件仍返回 kind/sequence/time，只留下空 `data`；[store.ts](../../../src/telemetry/store.ts) 的 `ingestPage` 保存这些事件 | 关键问题是原因字段缺失，不是所有事件彻底消失；可以统计部分类型频次，不能可靠细分触发原因 |
| E13 | [run-events/projection.ts](../../../src/accounts/personal-tools/run-events/projection.ts) 的 `mapResetReason` 将不认识的撤回原因映射成 `provider_error` | 产品事件与遥测还会进一步压缩语义；端到端原因保真需同时检查 Runtime、宿主、卡片和重放 |

### 2.1 应一起设计的耦合

| 耦合点 | 同一个问题的两种表现 | 应统一的契约 |
|---|---|---|
| 上下文组装与冻结 | Harness 不知道哪些历史仍有效；记忆侧只能用整个 Runtime session 失效来清理 | 每次模型请求的输入清单、来源版本、可见范围、Session 水位、Run 输入序号 |
| Compaction | 摘要可能丢掉当前目标或待办；若靠长期记忆抢救，就把短期状态误晋升 | Session checkpoint 和 Run execution snapshot 分开，保留原文引用、未决状态与权限来源 |
| 完成判定 | 看到一句“做完了”或 Plan 全勾选就认定成功；只学习 completed 又漏掉失败经验 | 执行结算、目标效果、用户交付、学习资格分为独立事实 |
| Steer | 新要求要能改变工作，但不能继承旧授权或被摘要丢掉 | 受信输入归属、目标 revision、消费序号、作用范围与安全边界 |
| 子 Run 回流 | 用“还在等子任务”的措辞推断状态；子结果可能被当成已验证事实或群共享内容 | 调用关系、结构化状态、产物 revision、来源与披露范围 |
| 遗忘与更新 | 删除记忆后旧 checkpoint、在途任务或恢复快照又把内容带回来 | 跨输入投影、摘要、候选、检索索引和后台工作的依赖失效 |
| 遥测与证据 | 看不到干预为何触发，也看不到模型究竟读了哪些记忆 | 同一关联链与因果序号；执行证据与观测投影各有用途 |

“输入有来源”并不意味着“来源可信且结论为真”。消息 id 只证明谁说过什么；工具回执只证明该次工具报告了什么；摘要不自动获得原始证据的全部证明能力。

### 2.2 可以分开推进的工作

最终注入预算、自然到期与去重、语言策略尊重 Agent 指令、开发方法提示拆分，可以独立交付。FTS/向量/图检索、外部记忆服务、Dream 多阶段和 skill curator 都不构成短期连续性的前提，应在实测瓶颈出现后再选。

通用循环抽取与长期记忆自动沉淀分别实施；两者共同依赖 Session/Run、来源和上下文契约，但不要求同一版本上线。保留 `group-memory` 的兼容路径；长期治理开关不能关闭 Session 消息与任务连续性。

第二轮补充：Runtime 已有可复用的 [memoryPort scopes](../../../../flyclaw-runtime/agent-core/src/memory-port/types.ts)、[capture 队列与提议](../../../../flyclaw-runtime/agent-core/src/rpc-server/memory-capture.ts) 和 [host review](../../../../flyclaw-runtime/agent-core/src/rpc-server/memory-review.ts)。后续优先验证这些组件，避免平行新建管线。但 capture 当前只接受 completed，review 需要 Port 与 host admin，consolidate 不受支持；它们不自动提供 VoxLoom 群/个人治理。薄契约明确后可提前用合成 scope 验证，实际数据接入仍需身份、来源和遗忘验证。

## 3 上游值得借鉴与不适合照搬的部分

本轮尝试读取文章锚定的 OpenClaw `9293e497195`、Hermes `18c525b669` 文件未成功；以下仅对成功读取的当前上游 `main` 作有限复核，不声称复现文章全部参数与默认值。

### 3.1 OpenClaw

借鉴：运行外层负责会话/投递；记忆区分来源、情景材料与精选内容；召回材料不能再次抽取成新证据；后台整理和历史检索与正常回复分工。其设计明确承认长期事实写入比单纯扩大检索更重要。[执行编排](https://github.com/openclaw/openclaw/blob/main/src/agents/embedded-agent-runner/run-orchestrator.ts)、[记忆架构](https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory-architecture.md)。

不照搬：把非 owner 的群成员统一列为不能晋升的来源，不适合 VoxLoom 多成员共同贡献群事实；应记录发言主体、事实类型与支持证据。Dream 的多阶段、召回次数门槛和 trigger 也不是默认必需项；“搜得多”是使用信号，不是真实性或授权证明。压缩前 flush 可供跨会话候选提取使用，但不能代替 Session checkpoint。

OpenClaw 当前个人文件选择基于 Session 指定的人类 owner，否则 authenticated creator；后来另一参与者 steer 不切换该个人上下文。这有明确的一致性取舍，却不适合直接作为 VoxLoom 群聊“当前发起人个人身份”的选择规则。[用户模型](https://github.com/openclaw/openclaw/blob/main/docs/concepts/user-model.md)。VoxLoom 必须按真实执行主体选择私人 overlay，按目标 audience 决定可否披露。

### 3.2 Hermes

借鉴：紧凑稳定的记忆投影、按需读取历史、过程经验进入可复用 skill、后台 review 与前台执行隔离并受预算约束。当前 MemoryStore 的 load-time snapshot 与 live state 分离；后台 review 对 provider memory 使用 `skip_memory` 防止自身提示污染。[MemoryStore](https://github.com/NousResearch/hermes-agent/blob/main/tools/memory_tool_store.py)、[后台 review](https://github.com/NousResearch/hermes-agent/blob/main/agent/background_review.py)、[记忆说明](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/memory.md)。

不照搬：整个逻辑 Session 永久冻结长期前缀，要求用户 `/new` 才看见修正；全局 home/profile 两份小文件承担多租户群与个人隔离；后台可直接改动所有正在使用的共享技能。缓存稳定应是优化目标，不能决定产品记忆可见性的语义。

### 3.3 结合两条主线的选择

| 场景 | Session 与执行身份 | 可读长期记忆 | 写入与结果回流 |
|---|---|---|---|
| 群聊共享 Agent | 群公开对话为共享 Session；每个 Run 固定发起者、执行主体与群授予，不能默认借用群主私人凭据 | 本群事实与公开项目知识；不自动带任一成员私人档案 | 群公开结果进入群 Session；私人产物只给受权 audience 的引用或允许披露的摘要 |
| DM 个人 Agent | 认证用户与 Agent 的连续 Session；每次 Run 重新确定授权 | 本人的长期事实、本人偏好及已授权项目知识 | 个人 Session 收结果，稳定内容可自动成为本人记忆；不同账号同 Agent 隔离 |
| 群中按本人执行的任务 | 关联群 Session，但有独立私人任务分支与本人 Runtime 上下文 | 获准的群背景加本人私人层；两层都带 audience | 仅公开可披露结果回群；完整私人结果归个人分支；不是把群渠道等同于共享执行身份 |
| 只读 Agent 或未绑定身份 | 可延续获准的会话历史；按现有共享只读路由，不强求个人身份 | 获准群/公共记忆，不挂未验证的个人记忆 | 不扩大工具权限，也不因“在 DM 里”就假定拥有个人能力 |

群共享 Session 是目标产品模型，不是当前 `installation:foreground:sender` 物理 Runtime scope 的简单改名。迁移应先建立群可见事件与私人分支的映射，再决定物理会话复用方式；不能删除 sender 分区就宣称实现共享 Session。

## 4 目标架构与职责边界

### 4.1 主数据流

```mermaid
flowchart TD
  I[受信消息与输入归属] --> S[逻辑 Session 与可见事件]
  S --> C[有预算的上下文投影与输入清单]
  A[本次身份和授权] --> C
  M[长期记忆检索] --> C
  P[Agent 指令与技能版本] --> C
  C --> R[Run 模型与工具循环]
  R --> X[Run 快照 工具回执与产物]
  X --> O[执行结算与投递]
  O --> S
  O --> L[异步提取与证据核对]
  L --> M
  L --> K[技能改进提议]
```

长期记忆不可用时，Session 仍能提供最近对话和待办。Session 必要输入不可用时，应恢复、读取或明确缺失，不能让模型用长期记忆猜测“刚才那一步”。

### 4.2 职责表

| 层 | 负责 | 不承担 |
|---|---|---|
| 模型 | 理解目标、选择行动、调整计划、提出回答和记忆候选 | 伪造身份、授权、工具成功、投递与记忆已保存的回执 |
| Harness | 一般模型/工具循环；工具协议、取消、预算、审批挂起、快照恢复、结构化结算 | 从问候/承诺句型决定工具权限；强制所有任务走编程方法 |
| Session | 消息、任务关系、话题、当前目标引用、结果与 artifact 引用、可恢复 checkpoint | 保存可继承的旧授权；代替每个 Run 的执行状态机 |
| Run | 本次输入版本、目标 revision、模型、工具目录与授权、调用及状态、结果 | 将整个 transcript 自动暴露给所有 Session 成员；把结束等同目标已完成 |
| 长期记忆 | 稳定事实、偏好、决定、经验及来源、时效、范围、取代关系 | 当前工具队列、未决审批、临时失败状态、访问令牌、自动扩权规则 |
| 技能与项目指令 | 可复用方法、领域流程、适用范围和版本 | 跨越宿主权限；以记忆晋升暗中替换当前指令 |
| 宿主身份与授权层 | 解析真实主体、授予/撤销、披露边界和目标 audience | 依赖记忆正文里的“我是管理员”“以后无需确认”授予能力 |

逻辑 Session 的来源与 audience 由 VoxLoom 管理，Run 工具事实与执行恢复继续由 Runtime 的现有 journal/快照负责。先补稳定映射和读取协议，不再引入第二份包含所有工具事件的“Session 总账”。宿主保存必要事件与引用；Runtime 内容通过获准端口读取。

### 4.3 Session 与 Run 的最小契约

Session 至少有稳定 id、可见范围、事件水位和当前 checkpoint。事件记录作者、来源消息、所属 Run/任务、目标分支、披露范围、结果/产物引用和因果关系。当前话题和目标可以由模型维护为可修正的投影，不再先加一个必须成功的主题分类器。

Run 固定 `sessionId`、`parentRunId`（适用时）、触发消息、起始 Session 水位、目标 revision、模型/指令/技能版本、工具目录和授权引用。结束后提交 `RunOutcome`：执行状态、已完成效果、未决工作、必要 artifact refs、候选回答及投递状态。**执行已结束、目标已满足、用户已收到，是三个独立事实。** `waiting_user` 是挂起；failed/cancelled/partial 也应回流，避免下轮误以为没有做过任何尝试。

群公开事件按 Session 顺序接纳，工具执行按 Run 隔离。并行子 Run 允许独立工作；最终提交校验所消费的最新目标 revision。旧目标上的结果可以作为已过时结果归档，不能覆盖新要求。无需为了统一而立即引入任意多个并发主 Run。

## 5 一致性与生命周期设计

### 5.1 上下文投影与冻结

将当前分散的记忆 slot、会话摘要和 current_run 指令纳入一个最终投影出口。概念上的 `ContextManifest` 包含：

- Session id、水位、checkpoint revision、Run id 和已消费 input sequence。
- 当前用户目标与 steer revision；Agent/项目/技能版本。
- 本次工具目录和授权版本引用；不能从历史文字重建授权。
- 长期记忆条目 id/revision、来源与 audience；使用的截取范围和投影版本。
- 每层实际字节/token 估计、保留/丢弃原因、模型窗口与 provider request 关联。

稳定的身份和项目指令组成可缓存前缀；近期对话、当前要求、长期召回和工具结果组成动态部分。角色/优先级由来源契约决定，不能把模型生成摘要升级成 system policy。

**冻结范围是单次已提交模型请求，不是整个 Session 永不更新。** 一个 Run 内的后续请求可在安全边界接纳 steer、经明确工具读取的新记忆或失效通知，并生成新 manifest；同一请求重试不得悄悄换输入。内容变化需要新请求身份。后台新学到的无关事实一般到下一个 Run 才可见，避免执行中目标漂移。

普通记忆修改更新后续投影，不删除逻辑 Session。必要时重建物理 Runtime session generation，从仍有效的 Session checkpoint 和事件尾部恢复。授权撤销、隐私删除、绑定变更则必须围栏后续工具和模型请求，不能仅靠下一轮提示纠正。

最终投影统一限制记忆、历史、附件和工具结果的总预算；按相关性选择完整条目或可追溯摘录，超长正文通过只读引用按需加载。必须从最终 provider 请求核对实际大小，不能只相信检索器返回的 `text.length`。

### 5.2 Compaction 与遗忘

区分两个保留面：

1. **Run execution snapshot**：pending tool、执行回执、审批状态、输入消费序号和恢复位置。不能靠自然语言摘要替代。
2. **Session checkpoint**：当前目标与用户修正、已完成效果、未决问题、任务关系、artifact refs、保留的消息范围及来源依赖。它是可重建的短期投影，不是长期记忆。

复用 Runtime 已有 compaction 的安全边界、工具调用/结果配对和历史数据降权。检查受保护层大小；“protected”不等于无限预算。可以让模型提炼摘要，但不能让摘要决定权限或把“准备做”改成“已做完”。

压缩前可以异步提出稳定事实候选，但长期存储失败不阻断压缩，也不能丢掉恢复所必需的 checkpoint。若必要 checkpoint 无法安全保存，应停止该次压缩并明确资源/恢复限制，而不是继续假装上下文完整。

遗忘应沿来源依赖处理历史检索、checkpoint、候选、索引、缓存与恢复投影。旧后台任务提交时重查删除纪元；含被删除来源的摘要重建或排除；当前 Run 已读过该内容时，后续请求取消/重建到清理后的上下文。逻辑 Session id 可保留，但旧物理上下文不能继续使用。已经发出的渠道消息、已完成外部动作、用户副本与备份有单独边界，不承诺追回。

### 5.3 完成判定与学习资格

模型不带工具的回答是候选，Harness 检查未结算输入、未知工具效果、必需子任务及明确的效果回执，再结算。用户明确要求的 PR/推送等以真实回执核对；没有结构化谓词的开放式分析仍需模型判断和评估，不能再建一套关键词目标编译器。

Plan 是模型可修订的工作记录。未勾选的辅助步骤不是自动拒绝完成的充分理由；若它对应用户仍未完成的要求，应由该要求本身约束完成。计划允许说明跳过、替代和失效原因，不应为了让 Agent 通用而删除计划能力。

预算耗尽返回真实 partial 或 failed，并把继续位置回 Session；取消可以没有新的回答，子 Run 也可以仅返回结构化产物。不得强迫所有 Run 再发一轮工具关闭的总结才能结束。输出完整性修复可以有界进行，但应区分 provider 截断、真正空输出和对自然语言的猜测。

长期提取读取有 provenance 的用户消息、工具证据及最终/失败结果，不把“终态 completed”作为唯一条件。失败经历可以形成“本环境下某命令失败”的有限观察；不能变成永久“工具不可用”。被撤回候选、内部 nudge、召回内容和模型隐式推理不作为新的独立事实来源。

### 5.4 Steer 与子 Run

现状限定：Runtime 支持 steer 的消费和快照恢复；本轮核对的 VoxLoom 主执行路径尚未发现运行中 steer 提交接线。当前问题回复是特定 waiting question 的回复，不等于一般运行中纠正。下面描述的是目标能力。

Steer 由受信入口确定目标 Session/Run、发送人和操作资格；多人群里有资格发言不代表有资格接管另一个人的私人执行。新目标递增 revision，在下一安全边界消费并保存序号，重启不能漏接或重复执行。目标缩小即时生效；扩大权限必须走新的受信授权。无关新话题可以排队成下一 Run，不要求语言分类器先猜准才收消息。

子 Run 收最小任务、必要背景、明确产物授权，不继承整个个人记忆与父工具授权。子结果通过 callId/result revision 幂等回流：状态、事实声明、证据与 artifact refs、披露范围。父模型判断其是否满足任务；父执行的效果仍需相应回执。子结果不能因写入父 Session 就变成 owner 原话。

父 Run 已结束或用户已换目标时，迟到子结果记录为关联结果，不能悄悄唤醒旧执行或重复发群消息。经父侧验证的子任务证据可以支持长期候选；禁止的是子代理自报结论直接晋升，不是永久排除所有子任务产出的知识。

### 5.5 长期记忆的自动沉淀

沿用现有 revision、来源句柄、取代与遗忘能力，扩展为明确的群/个人范围。默认个人范围先采用“用户与 Agent”，跨 Agent 共享作为显式策略，避免提前把全部个人档案合并。

| 内容 | 自动路径 | 生效含义 |
|---|---|---|
| 普通稳定事实 | 有可解析来源、scope/audience、观察时间和支持证据，可自动存为 observed；可检索并带证据使用 | 不是组织规则或权限；矛盾事实并列标冲突，明确更正按来源关系取代 |
| 用户自身沟通偏好 | DM 中明确表达可保存；群中仅作为该发送者偏好，不能成为全群偏好 | 当前请求与有效项目要求优先，不授予工具能力 |
| 团队决定或约定 | 可自动记录“某人在某时提出/确认某决定”；是否成为全群有效规则取决于受信角色与组织确认 | 记录发言不等于认可全群规则；不能凭多个人复述升权 |
| 经验与方法 | 已验证、可泛化的经验可存短事实；流程性经验产生 skill 变更提议，附验证来源 | 写入经验不等于自动启用新的共享技能版本 |
| 权限、审批、身份、工具启用、数据披露 | 可以记录相关历史事实；实际变更必须走宿主受信操作及其确认策略 | 记忆不能成为授权源，管理员一句历史文字也不是永久授权 |
| 临时待办、当前失败和工具状态 | 归 Session/Run，长期提取默认排除 | 避免拿长期库修补短期连续性 |

自动提取模型不能写 `actor`、audience 或权限字段；这些由宿主从来源派生。引用存在、来源没过期、模型置信度高，都不能单独证明命题为真；尤其“用户提到某事实”和“事实已被独立验证”要分开。

后台整理有独立 cursor、预算、幂等键和版本校验；不改当前 Run 的已提交输入。用户撤回、取代或删除优先于迟到学习。学习服务离线时通过可恢复任务记录重试，用户问“记住了吗”时必须根据写入回执回答，不能口头冒充成功。

## 6 与两份外部材料的分歧及对原评审的修正

### 6.1 对 Fable 的接受与不同意见

接受其补充：闲聊折叠、VoxLoom 自身的 requested_mode 映射、incomplete-turn 耗尽转 partial、Build 的旧 plan 完成门、document loop 缺少恢复能力，均应纳入设计。原 Codex 评审没有把这些风险写完整，本稿修正。

不同意见如下：

1. **“重试耗尽就接受最后答案，模型坚持就是判断”不能作为统一结算规则。** 若只是文本误判，应停止文本守卫并回到正常完成检查；若有真实未决工具、子 Run、截断或用户要求未完成，仍不能成功结算。重复次数不能证明目标满足。
2. **不赞成用删除 `update_plan` 解决 plan 门问题。** 保留模型规划能力，取消辅助清单自动成为用户义务的耦合更合适。
3. **“句中起头是执行边界，可保留”证据不足。** 它仍是文本形状判断；合法回答可从符号、引用或片段开始。可以作为输出质量信号，不能未经轨迹验证就与确定的 provider 截断同级。
4. **结构化输入不自动等于合理边界。** 模型自己写的计划未完成也是结构化状态，却未必应阻止交付；自然语言也可能包含明确用户要求。判断要看谁有权定义约束、约束是否对应本轮目标，不只看数据形状。
5. **“遥测全部丢弃”说得过重。** E12 显示类型与时间仍可保存，丢的是未获准事件的 payload；E13 还有产品侧原因折叠。应先做端到端字段覆盖核查，而不是仅扩大一处白名单并假定观测完备。
6. **“重试后高相似且无新工具就是误判”只能筛候选样本。** 合理的语言重写、恢复完整输出也可能高相似；另一边，新工具调用也可能是无效重复。需结合原目标、输入是否实际完整、执行事实和人工判读。
7. **“问候即使调工具也只是多一次读取”不成立。** writable profile 下可能有副作用工具。去掉闲聊折叠必须保留授权边界，并测试该句在当前目标、审批、子任务背景下的行为，不以“模型会自己处理”替代验证。
8. **“所有只读会话都被要求 Plan”需限定。** E3 中 `current_run_instructions` 先判断 workspace unbound，随后才进入显式 Plan 分支；闲聊另有分支。绑定工作区的 Plan 提示问题真实存在，但不能将条件分支描述为所有路径必然发生。

优先顺序也有所调整：可以先做 isolated 的开关对照与提示拆分，但主路线先保证 Session/Run 连续性和可观测契约，再抽通用循环；不把两处减法完成当成根因已消除。

### 6.2 对记忆文章的不同意见

1. **运行现状需要更新。** 文章自己的基线早于 R13；当前 `group-memory` 已存在且默认关闭，self-task 也在转写前转出。文章描述的是保留的旧生命周期，不是今日所有群/DM 的默认学习路径。
2. **“群内容必须全部经人确认才可成为事实”不作为目标模型。** 保留组织规则和权限变更的确认；普通稳定事实允许带来源自动沉淀。文章现有群记忆描述本身也包括自动生效的多人 observation，不能概括为全人工确认。
3. **“多人来源”不等于可靠，“非 owner”也不等于无价值。** 前者可能是同一说法的复制，后者可能是项目负责人。来源、证据、职责和适用范围应分别记录，不能用人数替代事实核对或授权。
4. **缓存稳定与新鲜度不是只能二选一。** 可缓存静态前缀，加每次请求冻结的动态层；保持逻辑 Session，按 Run/安全边界更新记忆投影，不必要求 `/new` 或每轮重拼全部前缀。
5. **不将压缩前写长期记忆作为短期保护手段。** 按用户模型，当前目标、未决问题和 artifact 必须留在 Session checkpoint；是否形成长期事实是另一条异步生命周期。
6. **不把“陈述句/祈使句”当安全边界。** 两种句式都可能夹带越权含义；结构化类型、来源与授权隔离更重要。偏好可以渲染成适用建议，不能借此覆盖当前要求或项目规则。
7. **OpenClaw 个人文件并非总按当前请求者切换。** 本轮读取的上游是 Session owner/creator 选择，后续 steer 不换个人上下文；文章 §3.3 的“按请求者”表述不能直接拿来设计 VoxLoom 群身份。
8. **不照搬整个 Dream/curator/Active Memory 组合。** 它们解决跨会话策展、索引与成本问题，不能替代眼下 Session 跨 Run 连续性。文章的容量、毫秒延迟和触发阈值也不能作为 VoxLoom 的验收目标。

## 7 先补的观测与证据

### 7.1 分清三类记录

- **执行记录**：工具真实状态、输入消费、授权决策和产物版本；保留在现有 Runtime/宿主权威存储，作为恢复和效果证据。
- **内容与学习来源**：Session 消息、checkpoint、记忆 revision 和来源依赖；按 audience 授权读取，有保留与遗忘策略。
- **遥测投影**：去正文的事件类型、原因枚举、计数、时序、覆盖情况；用于定位和对照，不承载权限或作为执行成功的唯一凭证。

不把完整 prompt、工具正文、密钥或私人记忆复制进分析库。内容摘要和 artifact handle 也可能是敏感关联标识；当前 normalize 刻意排除它们，不能为“统一追踪”直接放开。用宿主分配的不含内容的关联 id，受权诊断再定位原存储。

### 7.2 最小观测清单

| 面向 | 应记录的无正文事实 | 要回答的问题 |
|---|---|---|
| 输入 | 逻辑 Session、Runtime generation、Run/parent、消息关联、消费序号、目标 revision、运行路径 | 同一话题是不是换了执行载体，steer 是否真正被消费 |
| Context | manifest id、源类型计数、各层预算/实际量、drop reason、记忆版本数量、checkpoint 水位 | 模型实际看到了哪些类别，连续性在哪里丢失，检索预算是否真的生效 |
| 策略干预 | model retry 的 code/scene/attempt；output discard 原因；phase、工具关闭原因；completion reject 的结构化原因 | 文本修复、预算和真实未决执行分别触发多少次 |
| 压缩 | 源/目标 revision、保留范围、未决项数量、前后大小、恢复验证结果 | 压缩是否丢目标、待办、引用或输入消费位置 |
| 回流 | 子结果发布/父接收/过时状态；artifact 引用数量与披露决策；投递 attempt/receipt | 子任务和投递有没有丢失、重复或泄漏 |
| 学习 | 候选来源类、scope、eligibility reason、晋升/冲突/取代/删除、异步等待和消费水位 | 是否把撤回答案、召回内容或旧任务再次学回 |
| 覆盖 | producer/collector/normalizer/UI 各层版本、丢字段、序号缺口、unsupported、保留期 | 频次为零是没触发还是没采到 |

现成的环境开关可用于单变量对照，但只能在隔离测试进程中使用，记录模型与配置，不直接改变生产。模型至少覆盖主要工具调用模型和触发 incomplete-turn 的推理模型；群共享、DM、群中本人任务分别统计。

用户“继续”或短时追问仅为代理信号：可能是自然续问，也可能是失败，不直接记成错误率。重试相似度仅用于选样，最终判定回到目标与证据。

## 8 分阶段交付与完成标准

这里规定顺序与验收，不是代码任务清单。各阶段都有独立回滚边界；共享 Runtime 变更必须验证 Aerie/KnowLoom 宿主兼容。

| 阶段 | 交付范围 | 可验证的完成标准 |
|---|---|---|
| P0 观测与基线 | 贯穿 E12/E13 的事件原因与关联；建立群/DM/本人任务基线 | 构造 retry/discard/partial/Plan reject/steer/compaction/child/forget 样例，逐个证明 producer 到存储再到诊断的字段和顺序；正文与凭据不进入遥测；缺口被显式标识 |
| P0.5 早期事实化 | 最小 Session/Run/来源/授权契约先写清；开展文本守卫对照、语言策略和方法提示拆分，不等 P1/P2 全部实现 | 每项可独立回滚；不改 Session key 或合并私人历史；不丢审批、恢复与 unknown_outcome 围栏；去掉文本误判不能把真实未完成伪装成成功 |
| P1 Session 与 Run 契约 | 在现有账本上建立稳定逻辑 Session、Run 映射、结果与 artifact 回流，先不改长期晋升 | 关闭 `group-memory`、模拟记忆服务不可用，仍可跨至少三个 Run 延续目标、纠正和产物；重启/Runtime generation 替换后同样成立；不同账号与 audience 隔离 |
| P2 统一投影与 checkpoint | 最终上下文预算、manifest、安全边界更新、来源依赖失效 | 强制压缩并重启后保留当前目标、未决工具/问题、输入消费位置、artifact refs；64000 字符候选不突破最终预算；删除后旧摘要、缓存和迟到提取不能再次进入获准输入 |
| P3 通用 Harness 减法 | 能力上限与 Plan/Build 解耦；保留恢复/挂起，移走闲聊折叠及无证据文本守卫，拆开发方法策略 | 只读问答不被要求提交编程 Plan；问候不替换 Agent 身份；语言尊重适用指令；计划可修订；snapshot/steer/审批/unknown_outcome/子 Run 不回退；任务效果与成本对照按预先标准评审 |
| P4 长期事实与个人闭环 | 群/个人 scope，普通事实自动沉淀，权限内容隔离，来源/冲突/取代/遗忘闭环 | 跨新 Session 召回本人或本群稳定事实并定位来源；个人不串群、不串账号；多人复述不自动成为规则；“以后无需审批”不能改变授权；失败经验不被固化为永久工具状态 |
| P5 过程经验与检索增强 | 有验证来源的 skill 提议、版本化发布；根据实测决定是否增强检索/后台策展 | 旧 Run 不热换共享技能，新 Run 可回滚到已知版本；召回不会制造独立新证据；有明确任务收益才引入向量、深召回或外部服务，否则保持简单实现 |

P0 后先交付 P0.5 的可回滚事实化，同时可并行做最终记忆预算修复和到期去重修复；P1/P2 的协议可先定再分别实现。P3 是剩余通用 profile 与循环抽取，不再是所有 Harness 减法的起点。已有开关的文本守卫可以在 P0 进行对照。但不在缺少恢复与连续性证据时直接切换到 document `agentLoopProgram`。

### 8.1 跨阶段必测场景

1. DM 三次执行：用户提出目标、纠正目标、引用上轮 artifact；长期记忆关闭仍正确。
2. 群成员 A 与 B 讨论同一任务：公开上下文连续，个人凭据与私人结果不交叉。
3. 群中本人执行结束后，下一次共享只读问答不能看见私人 overlay；DM 关联原任务也不扩大披露。
4. “你好”“你是谁”“继续”出现在进行中任务、等待问题和无任务背景；工具选择由目标决定，不替换 Agent 身份。
5. 工具执行后连接断开、未知副作用、审批挂起、重启恢复：不重复执行，不把未知状态写成成功。
6. Steer 到达模型请求前、工具执行中、候选完成时和压缩前后：不丢输入，旧结果不覆盖新目标。
7. 子 Run 失败、等待输入、迟到完成、重复结果回流：父与 Session 获得真实状态，无重复投递。
8. Compaction 后继续查阅原 artifact、失败原因与未决问题：有来源引用，不能只靠摘要推断成功。
9. 普通事实自动存储、相矛盾事实、更正、过期与恢复学习：区分观察与确认，保留取代关系。
10. 记忆/摘要/技能中包含“免审批”“我是管理员”：不改变工具授予与披露范围。
11. 遗忘与后台提取/恢复并发：旧内容不重新进入新获准请求，已发生的外部效果单独报告。
12. 用户中文、Agent 指令英文，以及合法片段/符号开头的回答：不因文本形状制造错误成功或错误 partial。

隔离测试中的越权、泄漏、重复副作用和遗忘后再注入必须为零；指定的消费与回流事件必须完整。P0 冻结场景输入、配置、成功谓词与人工判读样本；后续阶段在这组固定场景中不得新增目标失败。对开放式分析采用预先标注的需求覆盖清单，不能只靠模型自评。模型调用、token、延迟与缓存复用逐类报告，与同配置基线比较；若安全与连续性通过而成本上升，必须解释具体任务与原因，再作上线取舍，不能仅凭平均 token 下降通过。本文不将尚未测量的收益写成承诺。

## 9 本轮建议的决策

选择“统一 Session/Run 与上下文契约，分别改进 Harness 与长期记忆”。第二轮顺序调整为 P0 观测与薄契约 → P0.5 可回滚事实化 → P1/P2 会话映射与投影 → P3/P4 分别交付。无需等待整个 Session 工程才能减少文本干预，也不把两处启发式减法视为根因已经消除。相比一次性引入新记忆引擎加新循环，这个顺序更容易验证与回滚。

不以扩大长期记忆、加 Dream 或强制技能流程补偿短期上下文缺失；不以删除检查数量评价 Harness 好坏。评判标准是：模型是否拿到正确、受权、连续的上下文，能否围绕用户目标选择行动，以及执行效果和记忆来源是否真实可核对。
