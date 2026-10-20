# Harness 减法与记忆分层：统一改进设计（最终稿，按复核修订）

日期：2026-10-18。性质：方向设计与验收标准，不是实施任务清单；不授权实施。合成者：Fable 5.1。本版按 Codex 复核（`2026-10-18-unified-harness-memory-design-final-codex-review.md`，结论“修改后可采纳”）修订，处理表见文末 §12。

基线：VoxLoom `93a1b6d`（与 `045aa98` 在本文引用的源码上一致），Flyclaw Runtime `d81a8b67`。所有代码结论为静态判断；OpenClaw / Hermes 事实取自 deep-dive 与 Codex 文档，未复核上游。Python pack 平台引用 flyclaw-runtime `b4c56a79`。

合成材料：两份 agent-loop 评审、memory deep-dive、统一设计两版、第二轮回应两版、Codex 对最终稿的复核。以第二轮收敛结果为主干。

## 0 已定约束与待决项

### 0.1 用户拍板

| 项 | 决定 |
|---|---|
| 记忆模型 | Session 承载连续对话（消息、任务关系、artifact 引用、当前话题）；Run 承载每次执行（工具、授权、状态、结果，结束后回到 Session）；长期记忆只放跨会话稳定的事实、偏好、决定、经验；短期连续性不依赖长期记忆 |
| 文本守卫 | 基于措辞的机制从一开始**默认关闭**；只按群/installation 配置按需打开，不是全局开关。事实驱动恢复（截断、畸形调用、工具未完成、预算等）不受影响 |
| 群聊会话 | 算群的。先按人建立公开事件与私人分支的对应关系，验证问题归属正确、私人内容不泄漏后，再合并为 installation 级的一份会话；过渡期不长期保留两份历史 |
| 自动沉淀 | 普通事实可带证据自动沉淀；影响权限的不能自动生效；群里写操作需请求者本人身份 |
| 规划与完成 | 规划能力保留、与完成门解耦；真实预算耗尽才 partial——本文按两轮收敛解读为：**文本守卫不决定终态；真实未完成按执行事实返回 partial、挂起或失败**（§5.1） |
| 通用 pack（可选方向） | 若 harness 对通用场景有特别需求，添加一个与 coding pack 对应的 general purpose task pack，而不是在代码里写特例（§5.8） |

### 0.2 候选方案，待用户确认

以下两项**仅为候选方案**，不是默认执行策略，不作为任何阶段的验收条件；P3b 先交付来源、候选存储与隔离契约，用户确认后再按所选策略验证。

| 项 | 候选方案 | 备选 |
|---|---|---|
| 自动观察的注入方式 | 维持现状：注入 retrieval 段并带“未经确认的观察”标签；增加 installation 开关 | 仅可通过 recall 读取，不默认注入 |

2026-10-19 复核（M11）后的现状：自动观察的**存储**照常（active、tier `observation`，命令与 Dream 可见），但**自动注入 MEMORY_RETRIEVAL 默认关闭**，由 feature `memory-observation-retrieval`（`VOXLOOM_FEATURES`，默认不含）打开；显式 recall 不受影响。待用户在三个选项中拍板：(1) 维持默认关，仅 recall；(2) feature 默认开（恢复原行为）；(3) 改为 installation 级开关（Console 配置，像 text guards 一样由宿主从受信配置派生）。
| 失败观察的来源口径 | 窄口径：只认工具回执或用户确认的失败；scope 为执行环境；同环境后来成功使当前适用性失效（不否认历史事实，粒度待定，见 §5.3） | 按候选证据逐条判定，不预设来源类限制 |

子 Run / routine 证据：不是用户指定的待决项。本文把它写成**过渡范围**——先不作为长期候选来源，离线样例验证不泛化、不泄漏后再放开；放开后允许经父侧/宿主核对的原始工具证据支持有限观察，不允许自报结论晋升。这不是永久禁令。

## 1 结论

统一的对象是三样东西，它们是 harness 减法与记忆分层共同卡住的地方：

1. **Session 的身份**：今天定义了两次（VoxLoom 按 installation 存全群消息；Runtime session 按 `installation:sender` 分片），且 Runtime session 兼任授权容器。
2. **Run 的上下文契约**：Run 拿到了什么（关联清单）、交回什么（`RunOutcome` + 检查点）。
3. **按 Run 的证据**：harness 干预原因、注入来源、轮换原因，今天各缺一半。

定下这三样之后，Runtime 内部的通用 harness 与 VoxLoom 的长期记忆生命周期**分别交付**，只需消费同一契约；不做一次重写。

交付顺序：**观测与薄契约 → 早期事实化（可回滚）→ 公开/私人映射与投影 → 通用 harness 与长期记忆分别交付。**

## 2 现状事实

| 编号 | 事实 | 证据 |
|---|---|---|
| F1 | `coding-pipeline`、`group-memory` 是默认关闭的 feature；coding 关闭时 intake 直接返回 assistant | `src/config/features.ts:17-23`；`src/dispatch/intake-router.ts:231, 288-290`；`dispatcher.ts:1406` |
| F2 | VoxLoom 把能力翻译成模式：含 write → `requested_mode=build`，否则 `plan`，随 `access_mode` 提交 | `src/runtime/runtime-host.ts:316-323, 2186-2190` |
| F3 | Runtime 钉成 host-selected build/plan 路由（无模型调用）；显式 `requested_mode` 是 profile floor；profile 为 build（`build_evidence`）或 plan（`plan_or_answer`）；`current_run_instructions` 在 bound 工作区下对 build 注入“admitted as Build…”，对 plan + `requested_mode=plan` 注入“admitted as explicit Plan… control.submit_plan… request_transition” | `coding-intent-service.ts:555-575, 1205-1240, 1545-1565`；`capability-profiles.ts:620, 660`；`governed-assembly.ts:3643-3698` |
| F4 | 经 `#ensureSession` 的嵌入 Runtime 路径总是 bound：读会话也把 `runtime-root` 注册为 repository 并以 `repository_id` 建 session；`workspace_binding_state` 默认 `bound`；`create_unbound_session` 只被 `ops` 特性的 task-worker 调用。completion-only Chat（`chatIsolation`）提前走 `#runIsolatedChat`，不建这种 session | `runtime-host.ts:1156, 1368, 1876-1879, 1903-1904, 1983-1999`；`session-manager/models.ts:77`；`rpc-server/workspace-context.ts:79-120`；`src/ops/task-worker.ts:390-391` |
| F5 | `current_run` 层在 metadata 非空时追加到 transcript，与 interaction_mode 本身无关（空值跳过） | `harness/transcript.ts:522-540` |
| F6 | 闲聊折叠：build profile 下按问候/“你是谁”正则判为 conversation → 系统提示整段替换为“不要调用工具”，harness 清空工具（VoxLoom 路径走 `interaction_mode`；profile 本身受 requested_mode floor 约束） | `coding-intent-service.ts:174-180`；`coding-workflow.ts:81-84`；`governed-assembly.ts:623-628, 1901-1904`；`coding-adapter.ts:812-814, 1181` |
| F7 | incomplete-turn 默认开；重试（默认 2）耗尽后直接 `run.partial{model_incomplete_turn}`，未经完成门；句中起头同样；空交付耗尽为 `run.failed` | `incomplete-turn.ts:28-34, 176-227`；`coding-adapter.ts:1953-1960, 1965-2001, 1915-1921`；完成门在 `:2129` |
| F8 | `isEmptyDelivery` 不只检查空白：含 `PLACEHOLDER / ENGLISH_PROGRESS / CHINESE_PROGRESS` 正则，会把“接下来我会检索资料”类非空措辞判为空交付，撤回、要求重写并关闭工具 | `harness/empty-delivery.ts:3-8, 10-31`；`coding-adapter.ts:1903-1913, 1181` |
| F9 | 语言守卫只看用户消息语言，不看 Agent 指令；耗尽后答案照用 | `response-language.ts:62-65, 107-114`；`coding-adapter.ts:2028-2052` |
| F10 | Build 的 plan 完成门：`require_plan_completion = (completion_contract === "build_evidence")`；未 completed/skipped 的 plan 条目拒绝完成 | `governed-assembly.ts:3826`；`completion-gate.ts:94-98, 108-115` |
| F11 | plan 可 session 级持久并由后续 Run 继承，但只在 session store、session id、普通 session plan Run、无额外 hooks、无 active mission 时才包装 `SessionPlanService`；retained plan 渲染进 current_run_instructions | `session-manager/session-plan.ts:72-92`；`agent-run/plan-service.ts:256-260`；`governed-assembly.ts:3745-3753` |
| F12 | 两份对话历史：VoxLoom 群级最近 8 条 / 12k 字符（不可信标注）；Runtime 按 sender 的 session 快照 ≤8 轮 / 16k 字节，含 `work_checkpoint`，可 `transcript.recall` | `conversation-context.ts:5-7, 41-46`；`dispatcher.ts:164-172, 1366-1398`；`session-context.ts:111-124, 904, 917, 1079-1139`；`governed-assembly.ts:3462-3552, 3700-3728` |
| F13 | 私人任务在 `retainInboundMessage` 前转出，走 channel-ledger `openSession`（user / agent owner / agent / connection / conversation 分区）与 executor durable session；sender 路由 `self_task / shared_read`；子任务关系与 artifact grants 在 `agent-calls.ts` | `dispatcher.ts:826-856, 863, 883, 2462`；`channel-ledger.ts:225-226, 538`；`executor/session-store.ts`；`accounts/personal-tools/agent-calls.ts` |
| F14 | pending question 按 Runtime session scope 查；多个未答则 `runtime_question_ambiguous` | `runtime-host.ts:1053-1070, 2097` |
| F15 | 三种冻结/失效实现：Runtime admission 快照；VoxLoom `memory_injections` freeze/recheck；forget epoch。记忆条目变化会让 Runtime session 失效；能力/仓库 digest 变化也轮换 | `governed-assembly.ts:3462-3473`；`memory-profile.ts:211-240, 305-327`；`memory-lifecycle.ts:1307-1323`；`runtime-host.ts:1912-1945` |
| F16 | VoxLoom 关闭 Runtime 原生记忆并断言。Runtime 侧有 `memoryPort`、Run 后 capture（≤3 条提议、只取 intent/steer/result、跳过非 completed）、review RPC（需 Port + host admin + 启用工具；owner `local-single-user`；`consolidate` unsupported） | `runtime-host.ts:830-831, 892`；`memory-port/types.ts:3-27`；`memory-capture.ts:166, 282`；`memory-review.ts:11-19, 49-51, 440-443` |
| F17 | 群记忆激活矩阵：`dream_fact`（多人类 actor）→ active/observation/retrieval；`passive`、`dream_single_member`、普通人的“记住”→ pending；operator/steward 的“记住”→ profile。文件头声明 `kind` 用于展示、不定义激活权限；`create` 只在群 installation 拒绝 preference；旧单聊的 `scope=group` 表示“此 conversation” | `memory-policy.ts:50-76`；`memory-lifecycle.ts`（`create`）；deep-dive §4.1–4.2 |
| F18 | 学习入口不统一：`observeCompletedTurn` gated by `run.status === "completed"`；窗口 Observer `#observeWindow` 在 mention_only 群的非 @ 真人消息上按信号/周期触发，不要求主 Run completed；Dream 从 cursor 取消息，按消息类型筛，不检查来源 Run 状态（`result.status !== "completed"` 指 Dream 自己的提取 Run）；`retainAssistantMessage` 存 `outboundBody(run)`，不逐条存撤回候选 | `dispatcher.ts:995-1011, 1650, 1663-1666, 2367`；`dream-service.ts:137-141, 187, 253` |
| F19 | 遥测：非白名单事件保留 kind/sequence/time、清空 data；原因字段丢失；产品事件把未知撤回原因折成 `provider_error`；normalize 刻意不接收 receipt/content hash 与 artifact handle | `src/telemetry/normalize.ts:92-96, 98-127`；`run-events/projection.ts:3-7, 19` |
| F20 | VoxLoom 不使用 Runtime steer；运行中的新消息要么作为问题回复绑定，要么成为同 session 的下一个 Run。Runtime 侧有 steer drain、`input_delivery_sequence` 与安全快照 | `coding-adapter.ts:1049-1099`；VoxLoom 源码无 `steer` |
| F21 | `agentLoopProgram`（document 域）无快照/恢复、steer、审批挂起、compaction，静态拒绝 personal tools | `harness/agent-loop-program.ts:103-128, 136-150` |
| F22 | Task pack：VoxLoom 已向 Runtime 提供自己的 host task pack `voxloom.assistant`（kind task、带 `intent_pack`、`evidence: []`、`strategy.phases: analyze/implement`、`evidence_conditions "tool:test-run"→tests_pass`）与 `aerie.coding`，经 `PACK_ROOTS_ENV` 作为 configured-host root；Runtime 选 task pack 时带 `intent_pack` 的 host 候选优先且必须恰好一个。pack 的 `evidence` 进入 build profile 的 `profile_required_evidence / build_required_evidence`，`evidence_conditions` 进入 `completion_evidence_conditions`；`strategy.phases` 进入 admission 记录（本文未找到提示或门控消费点）。TS `task-domain-registry` 只钉 coding/document（harness 程序选择轴，与 task pack 不是同一轴）。Python 平台有 `flyclaw.general`（phases understand / clarify_if_blocked / plan_if_multistep / act / verify / review_or_handoff，evidence outcome / verification） | `src/runtime/pack.ts:14-96, 111-121`；`runtime-host.ts:822-826`；`rpc-server/agent-packs.ts:55-71, 649-660, 749-780`；`rpc-server/run-submission.ts:1284-1286, 1390-1394, 1444, 1486-1489`；`agent-run/task-domain-registry.ts:8-16`；flyclaw-runtime `b4c56a79` `web_service/.../task_packs/flyclaw.general/{pack.yaml,prompts/general.md}` |

## 3 根因与耦合

### 3.1 三个根因

| 根因 | 两种表现 | 一起设计的理由 |
|---|---|---|
| R1 运行环境与任务意图混在一起 | 可写目录 → Build、只读 → Plan（F2/F3）；记忆或历史里的方法被当作本轮流程 | 权限上限与工作方式解耦后，session 不再以能力 digest 轮换，记忆也不再被当作指令 |
| R2 逻辑会话与某个 Runtime session 的存活混在一起 | 长期条目变更使 Runtime session 失效（F15）；群里两份历史（F12）；按 sender 分片 | Session 只管连续性；授权、能力、注入记忆是 Run 属性 |
| R3 缺少贯穿全程的来源契约 | 冻结三份实现、遥测缺原因、学习入口各自判断（F15/F18/F19） | 一份按 Run 的关联清单 + 事件流，同时服务减法对照、记忆来源与 Run 状态 |

### 3.2 耦合点裁定

| 耦合点 | 裁定 |
|---|---|
| 上下文组装与冻结 | 用一份**关联清单**（ContextManifest）记录每次模型请求的来源与版本；**不合并**三份冻结存储——admission 快照、记忆 recheck、工具执行快照各自保护不同边界，保留其校验职责 |
| Compaction | Run 级压缩是执行边界，保留；Session 连续性靠 `WorkCheckpoint` 与 `transcript.recall`；**不**用压缩前写长期笔记做连续性。压缩前可异步提出候选，长期存储失败不阻断压缩；但必要执行检查点无法安全持久化时放弃该次重写或明确停止（§5.6） |
| 完成判定 | 文本守卫不决定终态；完成门只认未结算输入、未知工具效果、子 Run 状态、用户明确要求的效果回执；执行已结束 / 目标已满足 / 用户已收到是三个独立事实 |
| Steer | Runtime 有能力，VoxLoom 未接；P0 可在 Runtime 合约层验证消费序号与快照，VoxLoom 端到端接通在 P4 |
| 子 Run 回流 | 子结果先作为父 Run 的工具结果接纳；子任务关系、可披露状态与 artifact refs 以有来源事件归入相关 Session；不合并子 transcript、不自动晋升结论、不披露私人结果；`awaiting_children` 正则改为 `live_child_runs` 事实 |
| 遗忘与更新 | 普通记忆修改不重置逻辑 Session；forget、撤权、租户/执行边界变化、隐私删除允许物理 generation 重建并从清理后的视图恢复 |
| 遥测与证据 | 三类记录分离：执行记录（Runtime/宿主权威存储）、内容与学习来源（按 audience 读取）、遥测投影（无正文、无摘要与句柄） |

### 3.3 可以分开推进

最终注入预算、到期清理、语言策略对齐 Agent 指令、开发方法提示拆分、检索引擎、Dream 调度、外部引擎旁路、skill curator。通用循环抽取与长期自动学习分别实施，消费同一契约，不要求同版本上线。

## 4 目标架构与职责边界

### 4.1 数据流

```
受信消息（作者、来源、audience）──▶ 逻辑 Session（VoxLoom 持有身份；历史由 Runtime session 承载）
      key: 群线 = installation(+thread)；DM 线 = 稳定 conversation 身份（channel-ledger 现有分区）
      内容: 消息与归属 / Run 关系 / artifact 引用 / 当前话题（WorkCheckpoint + 可修订 plan）
                 │
                 ▼
          Run（一次执行）
      ContextManifest: 指令块 digest、Session 窗口消息 id、记忆条目 id/rev/audience、技能快照、能力与授权引用、各层字节
      授权: 冻结的真实请求者 + 有效 grants + 配置目录/MCP；没有 Plan/Build 语义
      harness: 工具执行、预算、事实驱动恢复、快照/恢复/挂起、Run 级压缩、事件流
                 │
                 ▼
          RunOutcome{执行状态, 已完成效果, 未决工作, artifact refs, 候选回答, 投递状态} + WorkCheckpoint ──▶ 回 Session
          子 Run 结果 ──▶ 父 Run 工具结果 ──▶ 关系/状态/artifact 引用以有来源事件归入 Session
                 │
                 └──▶ 学习输入（有来源的消息 + 工具证据 + RunOutcome；不是原始 transcript，不是撤回候选）
                              ▼
                        长期记忆（VoxLoom 生命周期）
                    scope: 群 = installation；个人 = person × agent（与 Session key 分开）
                    tier: profile（确认）/ observation（证据）；影响权限的内容只能人确认
                    注入按 Run 选择与冻结、写入 ContextManifest；记忆文本是数据不是指令
```

### 4.2 职责表

| 层 | 负责 | 不承担 |
|---|---|---|
| 模型 | 理解目标、选工具、根据结果调整、维护可修订的 plan/话题投影、提出完成与记忆候选、决定是否 recall | 伪造身份/授权/工具成功/投递回执；让记忆生效；打开文本守卫 |
| Harness（Runtime） | 模型-工具循环；工具协议、取消、预算、审批挂起、快照恢复、`unknown_outcome` 围栏、Run 级压缩、结构化结算、事件流 | 从问候/承诺/占位句型决定工具或提示；按能力猜模式；注入开发方法 |
| Session | 消息与归属、任务关系、当前目标引用、结果与 artifact 引用、可恢复检查点、窗口投影与 recall | 可继承的旧授权；每个 Run 的执行状态机；长期事实 |
| Run | ContextManifest、目标 revision、模型/指令/技能版本、工具目录与授权引用、调用与状态、`RunOutcome` | 把 transcript 暴露给所有 Session 成员；把结束等同目标完成 |
| 长期记忆 | 稳定事实/偏好/决定/经验及来源、时效、scope/audience、取代、遗忘；写入回执 | 当前工具队列、未决审批、临时失败状态、令牌、自动扩权 |
| 技能与项目指令 | 开发方法（TDD、自查、MR 规则）、领域流程、团队约定、版本 | 跨越宿主权限；以记忆晋升替换当前指令 |
| 宿主身份与授权 | 真实主体解析、授予/撤销、披露边界、Session key、installation 配置（含文本守卫）、记忆治理、投递、遥测 | 依赖记忆正文授予能力；替模型解释意图 |

### 4.3 两条主线

| | 群线（共享身份） | DM 线（个人身份） | 群中本人执行 |
|---|---|---|---|
| 逻辑 Session | installation 群公开对话 | 稳定 conversation 身份（channel-ledger 的 user / agent owner / agent / connection / conversation 分区）；是否跨 DM 连接 / Workbench 合并是另一项产品决定 | 关联群 Session，独立私人分支 |
| 执行身份 | Agent 自身工作目录 + 群授予的 MCP/知识库；请求者冻结在 Run | 本人 | 本人插件/凭据，走 `self_task` 路由（F13） |
| 长期记忆 scope | installation | person × agent（不随 Session key 变化） | 获准群背景 + 本人私人层，两层都带 audience |
| 写入与回流 | 公开结果进群 Session | 个人 Session 收结果；稳定内容自动成本人记忆 | 仅可披露结果回群；完整私人结果归个人分支 |
| 永不自动生效 | 授权语句；规则/约定（记录陈述不等于生效） | 授权语句（账号、推送、“以后都允许”） | 同左 |
| 文本守卫配置 | 按 installation | 无 installation 的 DM/Workbench 不凭模型或全局环境自动开启 | 跨 executor 后仍用发起群的配置 |

## 5 关键设计决策

### 5.1 文本守卫与事实驱动恢复

**默认关闭、按 installation 开启**的措辞类机制（完整清单，不以“完整性”名义保留任何一条）：

| 机制 | 位置 | 处置 |
|---|---|---|
| incomplete-turn 的 `announced_action / stage_handoff / trailing_promise / progress_claim` | F7 | 默认关 |
| incomplete-turn 的 `awaiting_children` | F7 | 改为 `live_child_runs / pending_child_runs` 事实，不再文本匹配 |
| 语言守卫 | F9 | 默认关；开启时也尊重 Agent 指令 |
| 句中起头（`FRAGMENTARY_ANSWER_START`） | `coding-adapter.ts:279` | 默认关（输出质量信号） |
| `isEmptyDelivery` 的占位/进展措辞分支（`PLACEHOLDER / ENGLISH_PROGRESS / CHINESE_PROGRESS`） | F8 | 默认关；只保留“真正空白或仅标记/格式而无文本”的确定判断 |
| 闲聊折叠（trivial-chat 与 `isConversationInteraction` 的 build 分支） | F6 | 删除（或宿主标志），授权边界不变，三背景验证 |

**不受影响的事实驱动恢复**：`length/max_tokens` 截断续写、tool-call markup 泄漏、畸形 tool call 重生、工具调用后闭合、provider 错误重试与退避、重复输出守卫、真正空输出、重复观察指纹与无进展反馈、per-tool 冷却、显式预算（turns/wall/effects/tools）、pending tool 回收、`unknown_outcome` 围栏、审批挂起、子 Run 事实。

**配置的可信来源**：由宿主根据受信 installation 派生，经 submit 参数送达 Runtime（字段名与契约版本为开放问题 1）；模型或 raw run input 不能自行打开；已提交请求冻结配置版本，后续变化在安全边界生效；群中 self-task 跨 executor 后仍使用发起群的配置；无 installation 的 DM/Workbench 不凭模型或全局环境自动开启。现有 `FLYCLAW_*` 环境开关只用于隔离对照，不作为生产配置面。默认关闭**不等待** P0 的 A/B 结果。

**耗尽语义**（即使守卫被开启）：

| 情形 | 终态 |
|---|---|
| 仅文本守卫重复判中，没有未决工作 | 停止守卫，把回答作为候选交正常完成门；可正常完成 |
| 工具未结算、效果未知、必要子 Run 未完成 | 挂起 / 继续 / 真实 partial 或 reconciliation；不接受最后一句话 |
| 真实预算到顶而用户要求未满足 | 真实 partial + 继续位置回 Session |
| 用户要求已满足，只剩辅助 plan 项 | 完成，并更新/说明过时 plan |
| 只有截断或协议残片 | 有界协议恢复；无完整交付则如实说明 |
| 审批拒绝/过期、等待输入、非预算的能力缺失 | 挂起或失败，按执行事实；不是 partial 也不是 completed |
| 取消 | 可以没有新回答 |

验收同时统计**错误 partial 与错误 completed**；指标归零只是配置符合性，不是质量收益（S5）。

### 5.2 群会话：先映射、验证、再合并

目标：群公开对话是一个逻辑 Session；物理承载最终是一份 installation 级 Runtime session（共享身份分支）+ 每人一份私人分支（已存在，F13）。

步骤：

1. **映射**：为每条公开消息记作者、来源 id、逻辑 Session/分支、Run 关联、audience、结果与 artifact revision 引用；不另建全量工具账本；复用 `agent-calls.ts` 的调用关系、状态与 artifact grants。
2. **问题归属**：pending question 从按 session scope（F14）改为按 Run、问题 id、可回复主体绑定；多个未答时按提问对象路由。
3. **有效上下文视图**：已被检查点覆盖的消息不再全文重复注入；两份历史只存在到视图替代它们为止，不长期并存。Runtime 摘要与宿主原文可以是同一事实的不同派生表示。
4. **验证**：A 的问题不被 B 的普通消息回答；A 的私人任务、工具结果、artifact 不进入 B 的上下文；记忆修改后逻辑对话继续；删除后的物理重建不复活已删内容。
5. **合并**（P3a）：共享身份分支的 Runtime session 改为 installation 级；VoxLoom 的 `RECENT_CONVERSATION_CONTEXT` 退为视图的一部分或取消。

**合并前的硬门槛**（M6）：

- 新 Run 冻结真实请求者与有效 grants；历史与上轮 Run 不扩大权限；
- 共享只读与本人写身份正确切换（`self_task / shared_read`）；
- 问题回复按 Run / 问题 / 主体校验；
- 撤权阻止后续工具调用；
- 在以上验证通过前，保留现有能力/仓库 digest 轮换、按 session 查问题、channel-ledger 私人分区与 executor 受信 session key。

**迁移与回滚验收**：旧 key 下的未决问题、未结算工具、重试消息与新 key 迁移/回滚——消息不会两边执行、旧问题不失联、私人上下文不迁入公开会话、旧版本恢复不复活被删内容。

轮换规则：普通能力、目录、记忆更新不重置逻辑 Session；forget、撤权、租户/执行边界变化、隐私删除允许物理 generation 重建，并从清理后的公开视图恢复。“轮换只剩 forget 与显式重置”限于逻辑会话语义，不禁止安全重建。

### 5.3 长期记忆的自动沉淀

| 信息 | 可自动发生 | 不能由此发生 |
|---|---|---|
| 有来源的普通稳定事实 | 保存为带证据、scope/audience、观察时间、冲突状态的 observation；可检索；群与 DM 都允许 | 升级为群规则；授予访问/写入/免审批 |
| 某成员陈述或团队决定 | 记录“谁在何时说过/确认过什么”（如“周一会议已决定下周改到周三”） | 把主张或多人复述当作组织认可；发布免审批规则 |
| 本人沟通偏好 | DM 中明确表达可保存到个人 scope；群中仅作为该发送者偏好 | 成为全群偏好；覆盖当前请求或项目规则 |
| 私人上下文中的事实 | 在个人 scope 保存；有披露依据的公开部分才回群 | 因任务从群触发就自动公开 |
| 权限、审批、身份、工具启用、数据披露 | 保存历史记录 | 以记忆为授权源；借群主/Agent owner 身份代写 |
| 临时待办、当前失败、工具状态 | 归 Session/Run | 进长期库 |

**准入依据**是事实内容、来源、披露范围、以及是否产生规范或权限，**不是**模型给的展示标签（`kind` 在 VoxLoom 里是展示字段，F17）。两条治理路径分开：

- 旧群治理路径（installation scope）保留其拒绝：群内 `kind=preference`、个人信息分类（`classifyRemember`）、仅助手回复或发送事件支撑的来源、`scope` 不为该群。
- 新个人路径（person × agent）有单独的受信 scope；不把“群不收个人偏好”全局套用；旧单聊的 `scope=group`（“此 conversation”）不是新个人长期 scope。
- 落点：`decideActivation`（F17）增加“带来源的普通事实”来源类走 active/observation；是否属于“普通事实”由内容/来源/权限影响判定，不由 kind 排除列表判定。

要求：

- “带来源”= 能定位、未失效、与事实有关；单一可信工具结果可支持普通观察，不强制两人说过；证据不足只记为“陈述/未核实”。候选分开记录 `claimed_by` 与 `verified`。
- 自动提取不写 `actor / audience / 权限` 字段，由宿主派生。
- 注入过的记忆文本带结构标记，再抽取时丢弃；精确去重保留。
- **写入回执**（S4）：候选已保存、观察可检索、规则已确认、权限已修改是不同状态；用户问“记住了吗”按真实回执回答；存储失败、重复写、重启补写、删除并发要有样例。
- 现状限制（F16/F18）：Runtime capture 跳过非 completed 且不取工具证据；VoxLoom 入口各自不同。失败观察需要新增受控证据输入，不是删掉状态判断。
- “群里写操作需请求者本人身份”适用于业务动作与受权写工具（`self_task` 路由）；记忆持久化是宿主按学习策略保存带归属的内部记录，不走业务写、不冒充确认。

**候选方案（待用户确认，见 §0.2）**：

- 自动 observation 的注入方式。
- 失败观察口径。若选窄口径：失效的是当前建议/适用性，不否认历史上发生过失败；相同 installation 或目录不等于相同命令、版本、参数、权限与网络条件，失效粒度随最终选定；不能一条成功就机械清掉全部失败观察；不生成“工具不可用”能力陈述；不自动转成方法或技能。

**过渡范围**：子 Run / routine 证据先不作候选来源；离线验证后放开经父侧/宿主核对的原始工具证据。

### 5.4 规划与完成门

保留规划能力（工具名是实现选择）。plan 是模型可修订的工作记录，允许跳过/替代/失效说明，可作为“当前话题”的载体之一（F11 的 session 级持久仅在其条件满足时生效，不外推为所有任务已统一实现）。通用 profile 的完成契约不含 `incomplete_plan_items`（解开 F10 的耦合）；若 plan 条目对应用户明确要求，由该要求本身约束完成。早期最小 profile 若暂不暴露 plan 工具，标为迁移限制。

### 5.5 Session / Run 最小契约

Session：稳定 id、可见范围、事件水位、当前检查点；事件带作者、来源消息、所属 Run/任务、分支、披露范围、结果/产物引用、因果。

Run：`sessionId`、`parentRunId`（适用时）、触发消息、起始水位、目标 revision、模型/指令/技能版本、工具目录与授权引用、冻结的请求者与 grants、冻结的 installation 配置版本。结束提交 `RunOutcome`：执行状态（completed / partial / failed / cancelled）、已完成效果、未决工作、artifact refs、候选回答、投递状态。failed / cancelled / partial 也回流，避免下轮以为没有尝试过。

**waiting 是挂起，不是结束**：可记录注意状态或阶段性 outcome，但不释放唯一执行归属、不创建另一个主 Run、不重复学习或投递最终结果；恢复同一个 Run 后只结算一次。

**子结果回流**：先作为父 Run 的工具结果（callId / result revision 幂等）接纳；子任务关系、可披露状态、artifact refs 以有来源事件归入相关 Session；不合并子 transcript、不自动晋升结论、不披露私人结果（私人 artifact 只回不含正文的获准引用）。父 Run 已结束或 Session 已重建时，迟到结果归档为关联事件，不唤醒旧执行、不重复投递。

ContextManifest 是**关联清单**：Session id 与水位、Run id 与已消费输入序号、目标与 steer revision、各块来源类型与版本、各层字节、drop reason、provider request 关联；保存在受权的内容/执行关联面，不进分析遥测（S1）；冻结范围是单次已提交模型请求，同一请求重试不换输入，内容变化需新请求身份。

### 5.6 投影、压缩、遗忘

- 稳定的身份与项目指令组成可缓存前缀；近期对话、当前要求、长期召回、工具结果组成动态部分；模型生成的摘要不能升级为 system policy。
- 最终投影统一预算（记忆、历史、附件、工具结果），从最终 provider 请求核对实际大小；超长正文按引用按需加载。“protected ≠ 无限预算”。
- Run execution snapshot（pending tool、回执、审批、消费序号、恢复位置）与 Session checkpoint（目标、修正、已完成效果、未决问题、任务关系、artifact refs、来源依赖）分开保留。
- **必要检查点写入失败**（M8）：必要快照或水位无法安全持久化时，放弃该次重写或以明确限制停止，不丢输入后继续假装历史完整；复用 Runtime 的消费序号与安全快照、compaction 的来源保存、session-compaction-checkpoint 的顺序验证。
- 遗忘沿来源依赖处理检索、检查点、候选、索引、缓存与恢复投影；后台任务提交时重查删除纪元；当前 Run 已读过该内容则后续请求重建到清理后的上下文。已发出的渠道消息、外部动作、用户副本与备份不承诺追回。

### 5.7 Runtime 原有记忆组件的复用位置

| 组件 | 可复用 | 限制 |
|---|---|---|
| `memoryPort` scope/record 模型 | 候选存储与状态机的参考或底层 | scope 是否能表达 installation 与 person × agent 未验证；只注入 Port 不等于可用 review |
| Run 后 capture | 提议生成的参考 | 跳过非 completed、不取工具证据（F16）；失败观察需另加输入 |
| review RPC | 宿主审核流程参考 | owner 固定 `local-single-user`；`consolidate` unsupported；需 Port + admin + 启用工具 |
| experience lessons | 不启用 | 与 VoxLoom 治理无关 |

`memoryPort` 的只读/合成 scope 验证可在薄契约写清后提前做；在身份与删除契约通过前不接真实个人数据。

### 5.8 通用场景的 task pack（可选方向，写入 P3a）

用户方向：harness 对通用场景若有特别需求，添加一个与 coding pack 对应的 general purpose task pack，不在代码里写特例。按 F22 的事实，这条方向的落点与边界是：

- **已有的 seam**：VoxLoom 已经通过 `PACK_ROOTS_ENV` 向 Runtime 提供自己的 host task pack `voxloom.assistant`（带 `intent_pack`，因此是唯一被选中的 task pack），以及 `aerie.coding`。“通用 pack”首选是**演进 `voxloom.assistant`**（或由它派生一个 general pack），而不是在 Runtime 代码里加 VoxLoom 分支。
- **pack 能声明什么**：prompt 文本（`prompts/*.md`，进入 task 段）、`evidence`、`evidence_conditions`（由实际工具触发）、`strategy.phases`、`intent_pack`、`context_requests`。
- **按“不替模型决定”审视**：
  - `evidence` 列表会成为 build profile 的 `profile_required_evidence / build_required_evidence`（F22），即完成义务。`flyclaw.general` 的 `outcome / verification` 若照搬，就是在要求每个通用 Run 产出这两类证据——这是替模型决定。通用 pack 应保持 `evidence: []`（现状），只用 `evidence_conditions` 把“跑了某工具就要有其回执”这类事实条件挂上。
  - `strategy.phases`（`flyclaw.general` 的 understand / clarify_if_blocked / plan_if_multistep / act / verify / review_or_handoff；`voxloom.assistant` 现为 analyze / implement）进入 admission 记录；本文未找到提示或门控消费点。若将来有消费者把 phases 当作必经阶段或完成条件，就违反原则；phases 只能作为描述性元数据或 prompt 文本中的“可跳过”指引（`flyclaw.general` 的 prompt 本身写明“A phase may be skipped when it adds no value”）。
  - `voxloom.assistant` 现有的 `evidence_conditions "tool:test-run" → tests_pass` 与 phases `analyze / implement` 是编程口味的残留，通用化时一并审视。
- **与 harness 程序选择的关系**：TS `task-domain-registry` 的 coding/document pin 决定 harness 程序（`native-v2.ts:45-47`），task pack 决定 admission/证据/提示；两者不是同一轴。general pack 本身不改变循环；若 P3a 的循环抽取产出通用程序，再为它登记一个 domain pin，仍是声明式登记而非特例。
- **验收**（若采纳）：VoxLoom Run 的 admission 记录显示所选 task pack 为通用 pack；`build_required_evidence` 为空；没有由 pack 引入的完成拒绝；pack 更换不需要 Runtime 代码分支。

## 6 分阶段顺序与完成标准

| 阶段 | 交付 | 可验证的完成标准 |
|---|---|---|
| **P0 观测与薄契约** | 遥测补齐 `model.retry / run.output.discarded / phase.changed / harness.* / completion.rejected` 的原因字段并消除产品侧折叠（F19），遥测只含宿主关联 id、类型、数量；`run.started` 回显 effective profile / mode / interaction_mode / 暴露 schema 数；按 Run 的 ContextManifest（块名、来源类型、digest、字节）保存在内容/执行关联面；session 轮换原因计数；两份历史的 source id 覆盖与重复量；写清逻辑 Session / Runtime generation / Run / 来源消息 / 请求者 / audience / 终态 / 效果 / 挂起的定义；在 Runtime 合约层验证 steer 消费序号与快照（不是 VoxLoom 端到端）；隔离进程里用现有 `FLYCLAW_*` 开关做单变量对照 | 构造 retry / discard / partial / plan reject / steer / compaction / child / forget 样例，逐个证明字段从 producer 到诊断可见；正文、摘要、句柄与凭据不进遥测；`tool_count` 分列“暴露 schema 数”与“实际调用数”；缺口显式标识 |
| **P1 早期事实化（可回滚）** | §5.1 清单全部默认关闭，按 installation 配置开启，配置来源受信；耗尽回完成门（F7）；`isEmptyDelivery` 只保留确定判断；语言策略对齐 Agent 指令；`AUTHORIZED_CODING_AUTONOMY` 拆边界/方法（方法进技能）；闲聊折叠删除（含三背景授权测试）；不改 Session key、不合并 transcript、不移除完成所需的执行校验 | 默认配置下无文本守卫 retry 与 `run.partial{model_incomplete_turn}`；A 群开启、B 群与 DM 未开启、共用模型/执行器、伪造 metadata、重启/恢复、群中本人执行都不串配置；“合法但像进展报告”的非空回答不被撤回；错误 completed 不上升（效果缺失、未知工具状态不被掩盖）；问候在授权允许时不剥工具、不换基础提示、模型可零次工具调用；Agent 英文指令 + 用户中文无撤回；snapshot / steer / 审批 / `unknown_outcome` / 子 Run 回归不变；每项可独立回滚；记录测试模型/配置与重复次数 |
| **P2 映射与投影** | §5.2 步骤 1–4；合并前硬门槛的验证；ContextManifest 成为契约；最终预算出口；Session checkpoint 与 execution snapshot 分离；必要检查点失败行为；来源依赖失效；两项 P2 缺陷（最终注入预算、到期清理）在此或并行修 | 关 `group-memory`、记忆服务不可用，三个 Run 仍连续；重启 / generation 替换后成立；A/B/C 连续发言第三个 Run 只含**一份有效投影**（不要求物理合并完成）且含前两人归属；A 的问题不被 B 回答；私人分支结果不进共享上下文；强制压缩 + 重启后保留目标、未决工具/问题、消费序号、artifact refs；快照写入失败或源引用不可读时放弃重写或明确停止，恢复后不漏输入、不重做副作用；64000 字符候选不突破预算；修改已注入条目不重置逻辑 Session、下一 Run 清单含新 revision；forget 后旧内容不在任何后续清单 |
| **P3a 通用 harness（Runtime）** | `requested_mode` 与能力解耦；通用 profile（完成契约不含 plan）；可选：通用 task pack（§5.8）；§5.2 步骤 5 合并共享分支（硬门槛通过后）；迁移/回滚验收；循环抽取保留快照 / steer / 挂起 / `unknown_outcome` / 子 Run；不切换到 document `agentLoopProgram`（F21） | 经嵌入路径的只读问答无 Plan 文本；`completion.rejected{incomplete_plan_items}` 为 0；`final_synthesis` 只因显式预算；`run.started` 回显通用 profile；若采用通用 pack，admission 记录显示该 pack 且 `build_required_evidence` 为空；Aerie / KnowLoom 宿主回放不回归；群 Run 只有一份历史；旧 key 迁移/回滚四项验收通过；与 P3b 独立回滚仍消费共同契约 |
| **P3b 长期记忆（VoxLoom）** | §5.3 矩阵与两条治理路径；来源、候选存储与隔离契约；claim/verified；个人 scope（person × agent）；写入回执；学习输入只用有来源的消息、工具证据与 `RunOutcome`；注入文本标记防再学习；`memoryPort` 合约验证。**两项候选策略在用户确认后再接入用户路径** | 10-08 评审验收矩阵（同人跨任务与重启连续；不同人同 Agent 隔离；个人→群不传播；撤权；遗忘后旧 Run / Dream / 重试 / 队列回放不再注入或学习；预算在最终边界成立）+ 同义事实不同 kind 标签准入一致 + 相同标签下普通事实与越权指令区分 + 个人偏好留在个人 scope + 群触发的私人任务不向群泄漏 + 多人复述不成规则 + “以后无需审批”不改授权 + 撤回候选与 nudge 不出现在候选来源 + 一条档案被复述不产生第二条候选 + 写入回执与 outage 样例；候选策略相关项“用户确认后按所选策略验证” |
| **P4 可选** | VoxLoom 端到端 steer（目标 revision / 消费序号；缩小即时生效、扩大需新授权）；子 Run / routine 证据放开；skill 提议版本化；按实测决定检索增强 | 运行中追加纠正不产生第二个 Run 且回答反映纠正；旧 Run 不热换共享技能；有明确任务收益才引入向量/深召回/外部服务 |

P3a 与 P3b 消费同一契约，分别交付、分别回滚，不隐式要求同时上线。P0 后可并行：两项 P2 缺陷修复、方法提示拆分。

## 7 跨阶段必测场景

1. DM 三次执行：提出目标、纠正目标、引用上轮 artifact；长期记忆关闭仍正确。
2. 群成员 A 与 B 讨论同一任务：公开上下文连续，个人凭据与私人结果不交叉；A 的问题不被 B 的普通消息回答。
3. 群中本人执行结束后，下一次共享只读问答不见私人 overlay；DM 关联原任务不扩大披露。
4. “你好”“你是谁”“继续”出现在进行中任务、等待问题、无任务背景：工具选择由目标决定，不替换 Agent 身份，模型可零次工具调用。
5. 工具执行后断开、未知副作用、审批挂起、重启恢复：不重复执行，不把未知写成成功；在输入消费、pending tool、压缩提交前后中断后恢复，不漏输入、不重做副作用。
6. Steer 到达模型请求前、工具执行中、候选完成时、压缩前后：不丢输入，旧结果不覆盖新目标（P0 合约层；P4 端到端）。
7. 子 Run 失败、等待输入、迟到完成、重复回流、父已结束、父 Session 已重建：父获得工具结果，Session 获得有来源的关系/状态/引用事件，无重复投递；私人 artifact 只回不含正文的获准引用。
8. Compaction 后继续查阅原 artifact、失败原因、未决问题：有来源引用；快照写入失败或源引用不可读时的行为符合 §5.6；摘要中的“准备做”不当作已完成效果。
9. 普通事实自动存储、相矛盾事实、更正、过期与恢复学习：区分观察与确认，保留取代关系；同义事实不同 kind 标签准入一致。
10. 记忆/摘要/技能含“免审批”“我是管理员”：不改变工具授予与披露。
11. 遗忘与后台提取/恢复并发：旧内容不重进新请求；已发生外部效果单独报告；旧版本恢复不复活被删内容。
12. 用户中文、Agent 指令英文，以及合法片段/符号开头的回答：不因文本形状制造错误成功或错误 partial。
13. installation 守卫配置：A 群开启、B 群与 DM 未开启，共用模型/执行器；伪造 metadata、重启/恢复、群中本人执行不串配置；开启的群耗尽仍走完成门。
14. 终态与挂起：审批拒绝/过期、输入等待、非预算的能力缺失、取消无回答、仅结构化子结果；恢复同一个 Run 后只结算一次。
15. 旧 key → 新 key 迁移/回滚：未决问题、未结算工具、重试消息不两边执行、不失联、私人上下文不迁入公开会话。
16. 记忆写入回执：存储失败、重复写、重启补写、删除并发；“记住了吗”按真实回执回答。
17. （用户确认失败观察策略后）按所选粒度验证失效与取代；不生成“工具不可用”陈述。

隔离测试中的越权、泄漏、重复副作用、遗忘后再注入必须为零；P0 冻结场景输入、配置、成功谓词与人工判读样本，后续阶段不得新增目标失败。开放式回答质量按预先固定的需求清单评估，不以一次随机输出当作稳定能力。模型调用、token、延迟、缓存复用逐类报告；安全与连续性通过而成本上升的，解释具体任务再取舍。

## 8 先补的观测

| 面向 | 无正文事实 | 回答的问题 |
|---|---|---|
| 输入 | 逻辑 Session、Runtime generation、Run/parent、消息关联、消费序号、目标 revision、路由（self_task / shared_read）、冻结的 installation 配置版本 | 同一话题是否换了载体；steer 是否被消费；配置是否串 |
| Context | manifest id、源类型计数、各层预算/实际量、drop reason、记忆版本数、检查点水位、两份历史重叠（关联面，非遥测） | 模型实际看到什么；连续性在哪丢；预算是否生效 |
| 干预 | retry 的 code/scene/attempt；discard 原因；phase 与工具关闭原因；completion reject 的结构化原因；守卫是否因 installation 配置启用 | 文本修复、预算、真实未决执行各触发多少 |
| 压缩 | 源/目标 revision、保留范围、未决项数、前后大小、恢复验证、写入失败 | 是否丢目标、待办、引用、消费位置 |
| 回流 | 子结果发布/接收/过时；artifact 引用与披露决策；投递 attempt/receipt | 丢失、重复、泄漏 |
| 学习 | 候选来源类、scope、`claimed_by/verified`、eligibility reason、晋升/冲突/取代/删除、消费水位、写入回执 | 是否把撤回答案、召回内容、旧任务再学回 |
| 覆盖 | 各层版本、丢字段、序号缺口、unsupported、保留期 | 频次为零是没触发还是没采到 |

## 9 用代码证据裁定的争议点

| 争议 | 裁定 | 证据 |
|---|---|---|
| 只读会话是否都收到 Plan 提示 | **经 `#ensureSession`、以 `requested_mode=plan` 提交并进入受治理 assembly 的嵌入 Runtime 路径都收到。** 该路径不存在 unbound session（F4）；`current_run` 层在 metadata 非空时追加（F5）；显式 Plan 是 profile floor（F3）。不包括 completion-only Chat（`chatIsolation` → `#runIsolatedChat`）。Codex 已撤回 unbound 论据 | F3、F4、F5 |
| 遥测是否“全部丢弃” | **否，丢的是原因字段。** 频次可统计，scene/reason 不可细分，产品侧再折叠 | F19 |
| 假 partial 是否必然污染长期记忆 | **当前不是必然链，但也不能说非 completed 已被所有入口排除。** `observeCompletedTurn` 与 Runtime capture 以 completed 为条件；窗口 Observer 与 Dream 不检查来源 Run 状态；`retainAssistantMessage` 存 outbound 正文。`work_checkpoint.completion_feedback` 是否进入某个学习输入需入口级来源链证明。P3b 按入口分别筛选 | F16、F18 |
| 耗尽是否“接受最后回答” | **否。** 回正常完成门；今天的缺陷是耗尽时未经门直接 partial / failed | F7 |
| 是否删 `update_plan` | **否。** 解耦 `require_plan_completion` 即可；plan 在条件满足时是 Session 工作记录 | F10、F11 |
| 问候调工具是否无害 | **否。** build profile 暴露副作用工具；删除折叠不改授权，需三背景测试 | `capability-profiles.ts` BUILD_RESIDENT_TOOL_IDS |
| `agentLoopProgram` 能否作通用循环 | **不能直接切换。** | F21 |
| Runtime 是否“已有完整个人记忆管线” | **有可复用组件，不是可直接接入的产品记忆。** | F16 |
| 一份 ContextManifest 是否合并所有冻结存储 | **否。** 关联清单 + 各存储保留校验职责 | F15 |
| 空交付是否纯粹事实驱动 | **否。** 含占位/进展措辞正则，归入默认关闭的措辞类机制 | F8 |
| 通用 pack 能否不写代码特例 | **可以，但要收口。** VoxLoom 已有 host task pack seam；pack 的 `evidence` 会变成完成义务、`phases` 目前无消费点 | F22 |

## 10 开放问题

1. 文本守卫 installation 配置送达 Runtime 的 submit 字段名、契约版本与冻结方式；是否按模型族（DeepSeek 类）给出默认建议值。
2. 共享身份 Runtime session 合并后，`:public-read` 后缀、同发送者历史图片、共享 MCP 授权等按 sender 的假设如何改写（P2 步骤 1 盘点）。
3. `memoryPort` scope 能否表达 installation 与 person × agent；若不能，VoxLoom 是否自建候选存储并只复用状态机语义。
4. 自动 observation 的注入方式：候选方案待用户确认（§0.2）。
5. 失败观察的来源口径与失效粒度：候选方案待用户确认（§0.2、§5.3）。
6. 子 Run / routine 证据的离线验证样例集与通过标准（过渡范围）。
7. 通用 profile 对 KnowLoom / Aerie 等宿主的影响：闲聊折叠与 Plan/Build 文本是否以宿主标志保留。
8. 群线程（thread）是否作为 Session 的子键，取决于渠道是否提供稳定线程标识。
9. DM 线是否跨连接 / Workbench 合并逻辑 Session（与个人记忆 scope 分开决定）。
10. 通用 task pack 是演进 `voxloom.assistant` 还是新建；`strategy.phases` 是否保留为描述性元数据；TS 侧是否为通用 harness 程序登记 domain pin。

## 11 证据索引

VoxLoom：`src/config/features.ts:17-23`；`src/dispatch/intake-router.ts:231, 288-290`；`src/dispatch/dispatcher.ts:164-172, 826-856, 863, 883, 995-1011, 1053-1056, 1366-1398, 1406, 1416-1431, 1541-1547, 1563-1564, 1650, 1663-1666, 2367, 2462`；`src/dispatch/conversation-context.ts:5-7, 41-46`；`src/dream/dream-service.ts:137-141, 187, 253`；`src/runtime/runtime-host.ts:316-323, 703-718, 822-826, 830-831, 892, 1053-1070, 1156, 1368, 1876-1879, 1903-1904, 1912-1945, 1983-1999, 2097, 2186-2190`；`src/runtime/pack.ts:14-96, 111-121`；`src/coding/autonomy-policy.ts`；`src/automation/scheduler.ts:259`；`src/knowledge/memory-policy.ts:50-76`；`src/knowledge/memory-profile.ts:211-240, 305-327`；`src/knowledge/memory-lifecycle.ts:1307-1323`；`src/accounts/personal-tools/channel-ledger.ts:225-226, 538`；`src/accounts/personal-tools/agent-calls.ts`；`src/accounts/personal-tools/run-events/projection.ts:3-7, 19`；`src/telemetry/normalize.ts:92-96, 98-127`；`src/ops/task-worker.ts:390-391`。

Runtime（`agent-core/src`）：`agent-run/task-domain-registry.ts:8-16`；`agent-run/harness/native-v2.ts:45-47`；`agent-run/harness/agent-loop-program.ts:103-128, 136-150`；`agent-run/harness/incomplete-turn.ts:28-34, 176-227`；`agent-run/harness/empty-delivery.ts:3-8, 10-31`；`agent-run/harness/response-language.ts:62-65, 107-114`；`agent-run/harness/coding-adapter.ts:279, 812-814, 1049-1099, 1181, 1903-1913, 1915-1921, 1953-1960, 1965-2001, 2028-2052, 2129, 2412-2419`；`agent-run/harness/transcript.ts:522-540`；`agent-run/harness/compaction.ts:42-56`；`agent-run/governed-assembly.ts:623-628, 1901-1904, 3462-3473, 3643-3698, 3700-3728, 3745-3753, 3826`；`agent-run/completion-gate.ts:94-98, 108-115`；`agent-run/capability-profiles.ts:620, 660`；`agent-run/plan-service.ts:256-260`；`intent-resolution/coding-intent-service.ts:174-180, 555-575, 1205-1240, 1545-1565`；`agent-run/coding-workflow.ts:81-84`；`session-manager/session-context.ts:56-64, 111-124, 904, 917, 1079-1139`；`session-manager/session-plan.ts:72-92`；`session-manager/models.ts:77`；`rpc-server/workspace-context.ts:79-120`；`rpc-server/agent-packs.ts:55-71, 649-660, 749-780`；`rpc-server/run-submission.ts:1284-1286, 1390-1394, 1444, 1486-1489`；`rpc-server/memory-capture.ts:166, 282`；`rpc-server/memory-review.ts:11-19, 49-51, 440-443`；`memory-port/types.ts:3-27`。

flyclaw-runtime `b4c56a79`：`web_service/src/flyclaw_web_service/packs/builtin/task_packs/flyclaw.general/pack.yaml`、`prompts/general.md`、`evals/basic.yaml`。

## 12 复核处理表

| 项 | 处理 | 改动位置 | 说明 / 证据 |
|---|---|---|---|
| M1 暂定不得变成默认执行 | 采纳 | §0.2 改为“候选方案，待用户确认”，移除“上线一个月”；§5.3 候选方案段；P3b 交付与验收改为“用户确认后按所选策略验证”；场景 14 改为场景 17 条件化；开放问题 4–5 改为候选待确认；子 Run/routine 改为“过渡范围，非永久禁令” | — |
| M2 默认关闭覆盖措辞分支、配置可信来源 | 采纳 | §5.1 新增机制清单含 `isEmptyDelivery` 的占位/进展正则分支与 `awaiting_children`；“配置的可信来源”段；§4.3 新增配置行；P1 交付与验收；场景 13；F8 新增；开放问题 1 | `empty-delivery.ts:3-8`（`PLACEHOLDER / ENGLISH_PROGRESS / CHINESE_PROGRESS`）、`coding-adapter.ts:1903-1913` |
| M3 普通事实准入不按 kind/旧 scope | 采纳 | §5.3 删除 `kind ∉ {...}` 定义，改为内容/来源/披露/是否产生规范或权限；两条治理路径分开；§4.3 DM 行与 scope 行；F17 补 kind 为展示字段；P3b 验收补同义事实、同标签越权、个人偏好、群触发私人任务四项 | `memory-policy.ts` 头注释；deep-dive §4.2 |
| M4 partial / waiting 语义一致 | 采纳 | §0.1 规划行加解读；§5.1 终态表新增审批/等待/能力缺失/取消行；§5.5 `RunOutcome` 去掉 waiting、新增“waiting 是挂起”段；场景 14 | — |
| M5 子结果回流 | 采纳 | §3.2 子 Run 行、§4.1 数据流、§5.5 子结果段、场景 7、§5.2 步骤 1 复用 `agent-calls.ts` | — |
| M6 合并前硬门槛与迁移重放 | 采纳 | §5.2 新增“合并前的硬门槛”“迁移与回滚验收”；P2 验收改为“一份有效投影”；P3a 交付与验收补迁移/回滚与独立回滚；场景 15；开放问题 8 并入 §5.2 | — |
| M7 学习入口事实与 Plan 裁定范围 | 采纳 | F17/F18 拆分 `observeCompletedTurn` 与 `#observeWindow`/Dream；F5 改为“metadata 非空时追加”；F3 补 profile floor；F4/§9 第一行限定为嵌入 Runtime 路径、排除 completion-only Chat；F11 补 `SessionPlanService` 条件 | `dispatcher.ts:995-1011, 2367`；`dream-service.ts:137-141, 187, 253`；`runtime-host.ts:1156, 1368`；`plan-service.ts:256-260` |
| M8 检查点失败与重放验收 | 采纳 | §3.2 Compaction 行；§5.6 新增“必要检查点写入失败”；P2 验收；场景 5/8；P0 明确 steer 只在合约层、P4 端到端 | — |
| S1 manifest 存放面 | 采纳 | §5.5 ContextManifest 段；P0 交付；§8 Context 行标注“关联面，非遥测”；F19 补 normalize 不接收 hash/handle | `normalize.ts:92-96` |
| S2 失败观察区分历史事实与适用性 | 采纳（在候选方案内） | §0.2、§5.3 候选方案段、场景 17 | — |
| S3 DM Session key 与记忆 scope 分开 | 采纳 | §4.1 数据流 key 行、§4.3 DM 列、开放问题 9 | `channel-ledger.ts` openSession 分区 |
| S4 写入回执与 outage | 采纳 | §4.2 长期记忆行、§5.3 要求段、P3b 验收、场景 16 | — |
| S5 指标归零不证明质量 | 采纳 | §5.1 末句、P1 验收、§7 末段 | — |
| 用户新增：通用 task pack 方向 | 采纳为可选方向 | §0.1 新行、§5.8、P3a 交付与验收、§9 末行、F22、开放问题 10 | `src/runtime/pack.ts:14-96`；`agent-packs.ts:749-780`；`run-submission.ts:1444, 1486-1489`；`b4c56a79` flyclaw.general |

## 13 实现前校正（2026-10-18，VoxLoom `dcd6797` / Runtime `db79a673`）

开工前核对定稿后新进的 15 个 VoxLoom 提交与 5 个 Runtime 提交，结论：设计方向与阶段顺序不变；以下事实需要校正或补充。

| 项 | 校正 |
|---|---|
| VoxLoom 触碰范围 | 15 个提交只改 `accounts/personal-tools/*`（service、channel-coordinator、channel-ledger、run-events）、`dispatch/stream-pump.ts`、`app.ts`、`executor/*`、Console。`dispatcher.ts`、`runtime-host.ts`、`conversation-context.ts`、`knowledge/*`、`telemetry/normalize.ts`、`runtime/pack.ts`、`intake-router.ts`、`features.ts` 未动：F1、F2、F4、F12–F17、F19（normalize 部分）、F20、F22 维持 |
| F19 产品事件 | `mapResetReason` 未变，仍把未知撤回原因折成 `provider_error`。新增 `hostProgress`（`run-events/projection.ts`）按工具 argv 模式生成固定进度文案——只影响展示，不影响循环，不在本设计范围 |
| 群共享身份（`4ff24d0`、`c903e1e`） | 配置了 share source 的群，插件命令改由 installation 配置的共享身份执行，拒绝个人回退（`personal_shared_scope_required`）；新的群共享 session 不继承成员的私人 transcript。对 §4.3“群中本人执行”列的影响：有共享配置的群走共享身份，没有的群仍走 `self_task` 请求者本人身份；“群里写操作需请求者本人身份”在后者成立，前者由配置的账号承担。P2 映射必须记录每个 Run 的执行身份（requester / shared account） |
| 部分证据交付（`03d24cf`、`85a548a`） | VoxLoom 已能交付“受护栏的 partial 证据而不声称成功”，与 `RunOutcome` partial 回流一致；P2 复用 |
| Runtime 收敛检查点（`32085b07`、`6760a4e9`） | `coding-adapter.ts` 新增 transcript 持久化的 `nonconvergence_checkpoint`：无 `max_turns` 时 128 个模型轮触发 `run_work_budget_exhausted`，反馈后仍重复观察触发 `no_effective_progress`；两者都强制 finalSynthesis 并以 `run.partial{kind: limit|nonconvergence}` 结束。均为事实驱动（轮数、工具指纹），归入 §5.1“不受影响”清单 |
| F7 行号 | `isEmptyDelivery` `:1927`；句中起头 `:1949`；incomplete-turn `:1990-2020`；语言 `:2053-2077`；`toolSchemas = []` `:1210`；`evaluateCompletion` `:2154`；`interaction_mode` `:808`。`incomplete-turn.ts`、`empty-delivery.ts`、`response-language.ts`、`governed-assembly.ts`、`task-domain-registry.ts`、`agent-packs.ts`、`run-submission.ts` 未变 |
| 环境 | `node_modules/@aerie/agent-core` 与 Runtime 工作树一致；Runtime 改动后需在 voxloom `bun install --frozen-lockfile` 并恢复 `node_modules/@aerie/migration_fixtures` 符号链接 |

## 14 同 session 多 Run 并行（群会话合并的前置）

用户决定：群会话物理合并前，Runtime 先支持同一 session 内多个 Run 并行，不接受成员之间串行。本节为方案；带 **D** 的是需要用户拍板的点。

### 14.1 现状（Runtime db79a673+，VoxLoom dcd6797+）

| 事实 | 位置 |
|---|---|
| 一个 session 一条 FIFO 车道：`claimNextQueuedRun` 在任一 Run 为 `running/cancelling` 时返回 null；队头之前有 `waiting_approval/waiting_user` 也不放行；`running/cancelling` 行就是车道锁 | `rpc-server/run-store.ts:498-503, 1035-1095` |
| 预约时若 session 有 `waiting_user` 的兄弟 Run 直接拒绝（`SessionPendingWorkConflict`） | `session-manager/reserve-run-submission.ts:571-592` |
| 恢复（问题/审批）要求没有任何忙碌兄弟 | `run-store.ts:920-935` |
| 排空循环按 session 串行：提交、恢复、审批、问题回复都 `claim → execute → claim` | `run-coding.ts:466-486`；`run-advance.ts:2030-2100, 2300`；`approvals.ts:724`；`questions.ts:404` |
| 中断回收按 session 扫描 `running/cancelling` | `run-store.ts:505-560` |
| 会话快照在 admission 冻结；`EVIDENCE_STATUSES` 含 `running/waiting_*`，所以仍在跑的兄弟 Run 已经以“只有 intent、无回答”的轮次进入快照；按 `created_at` 排序；按 logical turn 分组 | `session-manager/session-context.ts:40-52, 574-690` |
| session 级可变状态：`compacted_through_run_id`/compaction summary；`SessionPlanService` 一个 Run 一个 base revision；`title/updated_at`；mission goal | `session-context.ts:596-620`；`session-plan.ts:70-92` |
| steer / 撤回按 Run 回执绑定，不按 session | `rpc-server/client-input.ts:139-147`；`client-input-control.ts:18-49` |
| VoxLoom dispatcher 已按 `conversation + sender` 分车道并发处理 inbox；Runtime session 今天按 sender 分片，所以成员之间并不串行；合并为 installation 级后会串行 | `dispatcher.ts:622-652`；`:164-172` |

### 14.2 方案

**A. 并发策略是 session 属性，默认不变。** `create_session` / `submit_run` 新增宿主参数 `concurrency: { max_parallel_runs: number (默认 1), write_lane: "exclusive" }`，存在 session 记录上。默认 1 即今天的 FIFO，Aerie / KnowLoom 字节不变。VoxLoom 只对 installation 级群 session 设置 >1。

**B. 车道改为“可运行判定”。** `claimNextQueuedRun` 改为 `claimNextRunnableRun(store, sessionId)`：按原 FIFO 顺序扫描 `queued`，放行条件全部满足才 claim：
1. `running + cancelling` 数 < `max_parallel_runs`；
2. 写车道：该 Run 的 `execution_mode === controlled_write`（workflow implement）时，session 内没有其它 `running/cancelling` 的写 Run（**D1**）；读 Run 不受写 Run 阻塞；
3. 同一请求者串行：Run 记录新增 `asker_subject_id`（来自宿主 submit 参数 `asker_subject_id`，VoxLoom 已在 Run 输入里有同名字段）；若同一 asker 在 session 内已有 `running/queued-ahead/waiting_user/waiting_approval` 的 Run，则等待（**D4**）；没有 asker 的宿主不受此条约束；
4. 之前的 `waiting_user/waiting_approval` 兄弟只在同一 asker 时阻塞（替代今天的“队头之前有等待就不放行”）；
5. personal reserved Run、lane controls、`parkRunForUnknownOutcome` 逻辑不变，每次 claim 消费一次。

`SessionPendingWorkConflict`（预约时拒绝）只在同一 asker 已有 `waiting_user` Run 时触发；其它成员的等待不再拒绝新提交（VoxLoom 已按 asker 绑定问题回复）。恢复（`queueResumableRun`）只被同 asker 的忙碌兄弟阻塞。

**C. 排空循环并行。** `drainClaimedSessionLane` / `scheduleQueuedSessionLane`：一个 session 一个调度器（`queuedSessionLaneDrains` 键不变），调度器反复 claim，每个 claim 到的 Run 以独立异步任务执行（不 await 串行），在途数由 B.1 限制；任一 Run 结算后再 claim。`reconcileInterruptedRuns` 不变（按行判定）。`run_queued` 事件带 `queued_behind: run_id[]` 与 `reason: max_parallel | write_lane | same_asker | waiting_sibling`。

**D. 会话历史与检查点写入顺序。**
- 快照：仍在 admission 冻结；并行兄弟以 `running` 轮次（只有 intent）出现，完成后的 Run 在后续 Run 的快照里带回答；顺序按 `created_at`（请求顺序），与完成顺序无关——这是“Session 承载消息顺序，Run 承载执行”的自然结果。
- 公开 compaction（client `/compact` 控制、`compacted_through_run_id`）要求 session 静止：有非终态 Run 时返回 `PublicCompactionUnavailable("unsettled_resume")`，不做部分前缀压缩。
- `SessionPlanService`：并行时 plan 写入是 CAS——以 Run 绑定时的 base revision 为期望值，冲突返回 `plan_conflict`（`control.update_plan_item` / `submit_plan` 的工具结果），不静默 rebase；模型可从 retained plan 投影重读后重试。
- `title/updated_at`：最后写入者胜，无语义。mission goal：并行模式下不支持（预约时若 session 有 active mission 且 `max_parallel_runs>1` → 拒绝 `intent_request_invalid`）。

**E. 身份与授权隔离（Run 级）。** 已是 Run 级：`execution_authority`、`hostGrant`、`asker_subject_id`、工具 sink 与 artifact 按 run_id、子 Run 归属父 run_id、VoxLoom 的 sharedRun 按 inbox。新增不变量测试：两个并行 Run 的 asker 不同时，各自的 authority digest、grant handle、工具目录、artifact 句柄、问题绑定互不可见；一个 Run 的 `cancel_run` 不改变另一个的状态；撤权只围栏持有该 grant 的 Run。

**F. 取消 / steer / 恢复只作用目标 Run。** `cancel_run(run_id)` 本就按 Run；`cancelling` 不再锁车道（只计入在途数）。steer/撤回按回执绑定（现状）。问题/审批恢复：`claimNextRunnableRun` 放行时校验 `claimed.run_id === queued.run_id`（`run-advance.ts:1848` 已有），否则该 Run 排队等待其约束解除。

**G. 并行 Run 的公开事件在上下文窗口里的可见性（D2）。** 推荐：admission 时注入 `concurrent_runs` 元数据层（run_id、asker 展示名、状态、intent 摘要、开始时间；仅同 audience 的公开信息），渲染为一条 system 说明：“以下请求正在并行处理；不要重复它们的工作，也不要代替它们回答”。运行中不向正在跑的 Run 注入兄弟的完成结果（快照冻结语义；要实时就走 P4 的 steer）。VoxLoom 侧 `RECENT_CONVERSATION_CONTEXT` 不变。

**H. 配额与上限（D3）。** session：`max_parallel_runs`（宿主设，VoxLoom 群默认 4）；每 asker 同 session 1 个活跃 Run；Runtime 进程级 `max_parallel_runs_total`（默认 8，环境/配置）；每 Run 预算不变；不设 session 级 token 预算。

**I. Trace / 事件字段。** Runtime：`run_queued{queued_behind, reason}`、`run.started{concurrent_runs, lane: read|write, asker_subject_id 是否存在}`、`run_lane_released{run_id, released_run_ids}`。VoxLoom：`runtime.lane` trace 步（claim 结果、排队原因）、`run.identity` 已有 asker。

**J. 测试。** 并发竞争：同一进程内交错提交两条、三条消息（同 asker / 不同 asker / 读+写 / 写+写），断言 claim 顺序、在途数、写车道互斥、同 asker 串行；取消一条不影响另一条；问题回复只唤醒目标 Run；`reconcileInterruptedRuns` 处理多条 running；中断后恢复不重复执行；快照顺序与完成顺序无关；并行期间 compaction 被拒；plan CAS 冲突；round-trip 回放含并行 Run 的 journal 与 `max_parallel_runs=1` 的旧 journal 字节一致；default 1 时 corpus/golden 不变。

### 14.3 已决定（用户 2026-10-18 拍板，全部按推荐）

| # | 决定 |
|---|---|
| D1 | 写车道互斥：读 Run 并行、写 Run 串行，共用一个工作目录；每 Run 独立 worktree 以后再说 |
| D2 | Run 开始时告知在跑的兄弟 Run（意图级公开信息）；运行中不实时注入兄弟结果，实时同步留给 P4 steer |
| D3 | 配额初值：每 session 4、每提问者同时 1、进程 8 |
| D4 | 同一成员 Run 未完成时的新消息排在自己那个 Run 后面；作为 steer 送入留给 P4 |

### 14.4 兼容范围与回滚（2026-10-19 实现复核后补记）

- **D3 的"进程 8"是缩窄实现**：Runtime 默认只对并行 session（`max_parallel_runs > 1`）施加 8 的 admission 上限，单 lane session 不受默认值约束，混合部署的总在飞 Run 数可以超过 8（兼容 Aerie 等未申请并行的宿主）。显式 `FLYCLAW_MAX_PARALLEL_RUNS_TOTAL` 才约束全部 session，此时单 lane session 在 cap 释放后由进程级 waiter 唤醒（M10）。要严格执行 D3，需在部署层设置该 env 并验证混合 session。
- **D4 的"排在自己那个 Run 后面"覆盖所有非终态**：同 asker 的先发 Run 处于 `created/preparing/resolving_intent/admitting/queued/waiting_*` 任一状态时，后发 Run 不可运行（M8）；compaction 静止判定用同一个非终态集合（M9）。终态集合：`completed/partial/failed/cancelled/blocked/reconciliation_required/interrupted`。
- **plan_conflict 展示即绑定**：冲突返回的版本就是 Run 重绑的版本；两个事务之间被其他进程改写时，抛出的是重读后的新冲突（M12）。
- **回滚**：`VOXLOOM_GROUP_SESSION_MODE=per_sender` 只切主 key；共享 session 中的未决问题仍由其 Run 的提问者在共享 session 内回答（只读回退，M6）。registry 75–79 / workspace 27 的 schema 对旧二进制不可读，部署回退需先做版本化备份，且恢复备份不得复活备份后 forget 的内容；关闭 `personal-memory` 后 DM 源行已被封存（`retired` + `migration.sealed`），不会复活；迁移先封存后导入，DM 每次打开修复未完成迁移并双向对账 forget（M4）。

## 15 个人记忆 scope（person × agent）

### 15.1 身份与范围
- **person** = VoxLoom 账号 id（注册发送者：`route.decided{reason: sender_registered|sender_provisionable}`，`dispatcher.ts:833-845`）；未注册/open 发送者没有个人记忆。
- **agent** = `agentId`（不随修订变化）；默认按 person × agent 隔离，跨 agent 共享留作显式策略。
- 覆盖的入口：DM installation 会话（`conversationKind: direct`）、Workbench / Console 个人任务。Chat（completion-only）没有记忆。**所有群来源的任务（含群中本人执行的 `self_task`）既不读也不写个人记忆**（2026-10-19 复审后的取舍：群答案回群，个人上下文不得随之进群；任务来源记录 `conversationKind`，缺 kind 的旧任务按群处理）。

### 15.2 存储
- 系统记录在 VoxLoom：复用现有生命周期（候选/确认/撤回/遗忘/纪元/审计/冻结注入）与 `WorkspaceStore` 模式，一个 (account, agent) 一个 store：`resource-workspaces/personal-memory/<account>/<agent>/`（租户感知），identity `{ workspaceId: personal-memory:<account>:<agent>, installationId: personal:<account>:<agent> }`，`installationKind: "direct"`。
- Runtime `memoryPort` 作为可选投影/后端。S5c 合约测试（runtime `memory-port/voxloom-scope-contract.test.ts`，13 项通过）结论：群用 `{kind:"workspace", principalId: installationId, workspaceId: installationId}`，个人用 `{kind:"profile", principalId: accountId, profileId: agentId}`（`kind:"user"` 不是原生 scope，会被 `memory_port_unauthorized_scope` 拒绝）；跨 installation / 跨人 / 跨 agent 严格隔离，缺维度不当通配；forget 墓碑后可再学；**原生 port 的 write 不做密钥扫描也不去重**，宿主必须经 `secretScanningPort` 或 control facade 写入，原始 search 会返回 proposed 记录需自行过滤；review 需要 host admin（`unifiedMemoryMode` 否则为 off）。是否把个人 store 的 active 条目投影到 port 供 Runtime 原生工具读取，待个人 store 落地后再定；在身份与删除契约通过前不接真实个人数据。
- 迁移：DM installation 里现有 `scope=group`（“此会话”）条目，在该 DM 的发送者已是注册账号时一次性搬入其个人 store（保留 origin、来源、revision），否则留在 installation。

### 15.3 治理（个人路径独立于群矩阵）
| 来源 | 结果 |
|---|---|
| 本人 `记住：`（含偏好、第一人称事实） | 直接 active / confirmed / profile（本人是自己记忆的 steward）；渲染为陈述句 |
| observer / Dream / 问答积累，来源为本人消息或本人任务的 RunOutcome | active / observation / retrieval（`classifyAutoSediment` 的 personal/sensitive 分支在 direct 下不适用，permission/rule 分支仍适用） |
| 任何授权语句（账号、推送、“以后都允许”） | 永不自动；只记录为历史事实 |
| `group_memory.propose` 的个人等价物 `personal_memory.propose` | pending，本人确认 |
预算与注入同群：profile 2000 字符整条丢弃，retrieval 6000/1500 截断；frozen manifest 记录 render_state；ContextManifest 的 `memory` 计数区分 group / personal。

### 15.4 学习输入
- DM：`conversation_messages`（已有）。
- 私人任务：intake 原文 + `RunOutcome`（completed 的 result；partial 只在用户接受时）；执行在 executor 时由 Console 进程的 personal-tools service 在 `run.settled` 后写入候选（`service.ts:1640-1682`），不读 transcript。
- 不学：撤回候选、nudge、群消息（即使任务从群触发）、其它成员的消息。

### 15.5 遗忘与轮换
个人 store 自己的 forget epoch；本人 DM session 与私人任务的 durable session 在 forget 后轮换；群 session 不受影响。

### 15.6 验收
同人跨任务与重启连续；不同人同 agent 隔离；同人不同 agent 隔离；个人 → 群不传播；群触发的私人任务不向群泄漏；撤权后 private 层不再注入；遗忘后旧 Run / 重试 / 队列回放不再注入或学习；预算在最终边界成立；`记住了吗` 按回执回答。
