# VoxLoom Agent Loop 与 Harness 方向：对 Codex 评审的独立复核

日期：2026-10-18。性质：评审与讨论记录，不是实施计划。评审者：Fable 5.1。

复核基线：VoxLoom `045aa98`（`WIP R13 squashed`，Codex 读的是 `288ee0e`，两者在本文涉及的文件上无差异），本地链接的 Flyclaw Runtime `d81a8b67`（与 Codex 相同）。本文只核对 voxloom 与 `../flyclaw-runtime` 的源码；Codex 引用的 OpenClaw / Hermes 上游未重新核实。所有结论为静态代码判断，运行轨迹部分见 §6。

被复核文档：`2026-10-18-agent-loop-harness-direction-review.md`（Codex）。

## 0 结论摘要

**部分同意。** Codex 的总体方向判断成立：减法方向正确、下一步重心应在 Flyclaw Runtime 的 harness，它列的四处偏差都能在代码里找到证据。但它漏掉了一条比四处偏差中任何一条都更直接“替模型做决定”的机制（按正则把请求判为闲聊后剥离全部工具并换掉系统提示），把 5.1 的根因放在 Runtime 默认值上而没有指出 VoxLoom 自己把能力映射成了 `requested_mode=build/plan`，并且低估了 5.2 的后果（重试耗尽会把一次完整回答降级成 `run.partial`）。分歧清单见 §7。

## 1 Codex 各条证据与判断的核对

### 1.1 §4.1 默认入口绕过编程分类 — 成立

- `src/config/features.ts:23` `MAIN_LINE = []`，`coding-pipeline` 默认关闭。
- `src/dispatch/intake-router.ts:231` `const coding = featureEnabled("coding-pipeline")`，`:288-290` 关闭时直接 `return { kind: "assistant" }`。
- 文件里仍保留 `hasExplicitWriteAuthorization` 等中英文写权限词典（`:36-145`），但只在 coding 路由内使用，Codex 不把它算进默认路径是对的。

### 1.2 §4.2 工具能力来自已配置环境 — 成立，但只说了一半

- `src/accounts/personal-tools/agent-run.ts:211-212`：写能力 = 有 `read_write` 目录 ∧ 执行器已验证 ∧ 非 `readOnly`。
- `src/dispatch/dispatcher.ts:1416-1431`：会话路径同样由 `conversationRunAuthority` 与 `agentWorkspaceRunScope` 决定。

Codex 漏掉的一半：这个能力在提交 Runtime 时被映射成**编程工作流模式**：

- `src/runtime/runtime-host.ts:316-323` `runtimeRequestedMode`: 含 `write` → `"build"`，否则 `"plan"`；`:2186-2190` 随 `submit_run` 发出 `requested_mode` 与 `access_mode`。
- `:302-313` 的注释自述了一个已知过度授权：coding task 即使 `requiresWrite=false` 也以 Build 提交。

所以“模型在边界内选行动”只对工具集成立；模式（Build/Plan）不是模型选的，是宿主按能力替它选的，而模式又决定了 Runtime 侧的 admission profile、completion contract 与一段工作流提示（见 §2.1）。这是 5.1 的真正入口。

### 1.3 §4.3 宿主执行保护应保留 — 成立

`src/runtime/runtime-host.ts:2120-2135`（question reply 的会话/问题归属校验）、`:2175-2238`（`client_request_id`、`contract_version`、`submit_run`）。同意保留。

### 1.4 §5.1 通用 Agent 继承编程 Harness — 成立，且比 Codex 写的更深

Codex 的证据核对无误：

- `agent-core/src/agent-run/task-domain-registry.ts:14-16`：pin 为空时默认 `coding`。
- `agent-core/src/agent-run/harness/native-v2.ts:45-47`：只有 `task_policy.domain === "document"` 走 `agentLoopProgram`。
- `document` policy 只由 `agent-core/src/agent-run/document-run-assembly.ts:201` 注入（KnowLoom reading pack 路径），VoxLoom 永远到不了。

Codex 没写的部分：

1. **继承的不只是 harness 循环，还有 admission 链。** VoxLoom 发 `requested_mode=build|plan` + `intent_mode=fast`，Runtime 在 `intent-resolution/coding-intent-service.ts:555-575, 1205-1240` 用 `stickyHostProfile`/`hostSelectedProfileResolution` 钉成 `coding.host_selected_build|plan` 路由（`model_calls: 0`，没有第二个模型判意图——这点是好消息），capability profile 取 `build`（`completion_contract: "build_evidence"`，`capability-profiles.ts:660`）或 `plan`（`"plan_or_answer"`，`:620`）。
2. **每轮注入编程工作流提示。** `governed-assembly.ts:3648-3655`（Build：“admitted as Build … Do not submit a Plan …”）和 `:3685-3698`（Plan：“admitted as explicit Plan … persist the complete Plan with control.submit_plan and then call control.request_transition …”）。VoxLoom 所有只读会话（`readOnly` Agent、只读目录、共享群只读问答）都以 `requested_mode=plan` 提交，因此每轮都收到“提交 Plan / 请求转换”的指令。门控本身在 VoxLoom 路径不生效（见 §1.7），但提示是生效的。
3. **Build 档的 plan 完成门是真的。** `governed-assembly.ts:3826` `require_plan_completion: completion_contract === "build_evidence"`；`completion-gate.ts:94-98, 108-115`：模型若调过 `update_plan` 且有未 completed/skipped 的条目，回答被拒（`incomplete_plan_items`）。这与 Codex §6“Build 路径跳过 GoalContract”并不矛盾，但说明跳过 GoalContract 不等于没有完成门。
4. **`agentLoopProgram` 不是现成的替代品。** `harness/agent-loop-program.ts` 没有快照/恢复、steer 输入、工具审批挂起（`execution.suspension`）、compaction，且静态拒绝 personal tools（`:103-128`）。VoxLoom 依赖这些（审批、`waitingForInput`、durable resume）。“通用循环”只能从 4433 行的 `coding-adapter.ts` 里抽出来，不能切换到 document 程序。Codex 的方向建议正确，但成本比文字暗示的高。

### 1.5 §5.2 按回答措辞推断是否继续 — 成立，后果被低估

- `harness/incomplete-turn.ts:176-227`：分类顺序为 markup 泄漏 → `length/max_tokens` 截断 → 非自然 stop 则停 → 问句则停 → `AWAITING_CHILDREN` → ≥720 字停 → `progress_claim` → `announced_action` → `stage_handoff` → `trailing_promise`。
- `:28-34` 默认开启，`FLYCLAW_INCOMPLETE_TURN_CONTINUE=0` 关闭。
- `harness/coding-adapter.ts:1965-2001` 应用：撤回公开输出（`run.output.discarded`，VoxLoom 在 `runtime-host.ts:553` 接收）、把原答案与 nudge 追加进 transcript、重试。

Codex 低估的两点：

1. **耗尽后不是“算了”，是 `run.partial`。** `:1990-1999`：超过 `maxModelRetries`（默认 2，`:666`）直接 `run.partial`，reason `model_incomplete_turn`。同一句式连中三次（例如模型就是习惯写“接下来我会…”结尾），一次完整回答会以 partial 结束。
2. **累积证据。** `git log` 显示该文件 2026-08-29 创建后 6 周内 5 次提交，其中两次是修误判（`2889c052` “stop withdrawing complete answers that mention running work”、`1b75da4c` “ask for the full answer again after withdrawing it”），后者还引入了 `WITHDRAWN_ANSWER_NOTE` 来补偿撤回带来的二次问题（模型以为用户已看到答案而只回一句确认）。这正是用户担心的“修复函数叠修复函数”。

另外 `awaiting_children` 这一景并不需要文本：Runtime 自己知道有没有活着的子 Run（`completion-service` 进度里的 `live_child_runs`、`pending_child_runs`，`coding-adapter.ts:2985-2988`）。它可以改成事实驱动而不丢保护。

### 1.6 §5.3 输出修复关闭工具 — 成立，建议拆开看

- `coding-adapter.ts:1181` `if (conversation || finalSynthesis || answerRepairPending) toolSchemas = []`。
- 三个触发源：`isEmptyDelivery`（`:1903-1913`，`empty-delivery.ts`）、`answerStartsMidSentence`（`:1925-1951`，正则 `:279` 只匹配以标点/右括号/反引号+空格开头）、`answerLanguageMismatch`（`:2028-2051`，`response-language.ts`）。各自以 `maxModelRetries` 封顶；耗尽后分别为 `run.failed` / `run.partial` / 答案照用。
- 关闭工具后若模型仍调工具 → `model_tool_call_after_tools_closed`（`:1539-1572`），再耗尽 → `run.partial`。

我的判断：

- 空交付、句中起头是**输出完整性检查**，正则窄、触发少，算执行边界，可以保留。
- 语言守卫是**产品策略被做成 harness 启发式**。它只看用户消息语言（`expectsChineseAnswer(userRequest)`，`response-language.ts:62-65`），不看 Agent 指令。VoxLoom Agent 若在 `instructions` 里要求英文回答而用户用中文提问，守卫会撤回英文答案两次再放行：每轮多两次模型调用，钉钉上还会看到内容被撤。3 天 3 次提交调阈值（`27ea6d34`→`4f5b7d2b`）同样是累积信号。
- `finalSynthesis`：触发条件是 `turn >= work_max_turns`（`governed-assembly.ts:3457`：admission `effective_limits.max_turns − 4`）或 `max_turns`；VoxLoom 不发 `max_turns`（`runtime-host.ts:703-718` 只允许 `max_effects`/`max_wall_seconds`），实际轮数来自 admission 的 profile 预算，我没有追到具体数字——需要用轨迹里的 `phase.changed{reason: work_turn_budget_exhausted}` 确认。evidence-grace 熔断对 VoxLoom 不会武装：host-selected 路由 `evidence_requirements: []`（`coding-intent-service.ts:1256`），legacy 进度里 `declaredEvidence.length === 0` 时 `completion_ready` 恒为 false（`completion-service.ts:680-689`）。Codex 把预算截止和表达修复分开判断是对的。

### 1.7 §5.4 可写会话注入 AUTHORIZED_CODING_AUTONOMY — 成立，范围更大

- `src/dispatch/dispatcher.ts:1563-1564`：只要 `agentWorkspaceScope.requestedCapabilities` 含 `write` 就注入，与本轮用户说了什么无关。
- Codex 没列的注入点：`src/automation/scheduler.ts:259`（可写 routine）、`src/coding/task-runner.ts:1177, 1206`（coding-pipeline，特性关闭时不走）。
- 文本本身（`src/coding/autonomy-policy.ts`）混合了两类内容：开发方法（强制 TDD、自查、MR 描述格式）和权限边界（绝不自动合并、核实 MR 已创建、只读任务不因流程获得写权限、历史聊天不构成授权）。应当**拆**而不是整段删：边界句留在宿主，方法句进技能/项目指令。同意 Codex 的方向建议。

### 1.8 §6 “避免误判”四条 — 基本成立，一处命名会误导

- GoalContract 关键词编译仅 legacy replay：`goal-contract.ts:1198-1208` 核实。
- 宿主选定 Build 跳过 GoalContract：`governed-assembly.ts:1425-1441, 3573-3581` 核实。注意变量名 `hostSelectedBuild` 实际是 `isHostPinnedIntentRoute`，对 host-selected **Plan** 与 trivial-chat 也为真（`host-pinned-routes.ts:7-11`），所以 VoxLoom 的所有会话 Run 都走 legacy 完成门——这对 Codex 的论点是加强，但 Build 档的 `require_plan_completion` 仍在（§1.4 第 3 点）。
- Build/Auto 不用 evidence grace：`coding-adapter.ts:2412-2419` 核实。
- Chat 为 completion-only：`src/runtime/builtin-chat.ts:2, 23-29` 与 `dispatcher.ts:1524` 核实。

## 2 Codex 漏掉的机制

### 2.1 闲聊折叠：正则判“对话”后剥光工具、换系统提示（最大遗漏）

两条独立的文本分类都能把一个 Build 会话的本轮变成无工具对话：

1. **`interaction_mode = "conversation"`**：`governed-assembly.ts:1901-1904` 调 `isConversationInteraction(profile, userText)`；`coding-intent-service.ts:174-180`：profile 为 build 时按 `isConversationPrompt` 判，后者调 `resolveCodingIntent`（`agent-run/coding-workflow.ts:231-246`），命中 `GREETING_RE`（`:81-82`：hi/hello/你好/在吗/谢谢/早/晚安…）或 `CONVERSATION_RE`（`:83-84`：你是谁/你能做什么/how are you…）即 `workflow: "conversation"`。后果：
   - 系统提示整段替换为“你是 Aerie 的对话助手。直接回答当前消息；不要检查仓库、制定任务计划、调用工具…”（`governed-assembly.ts:623-628`）；
   - harness 工具列表清空（`coding-adapter.ts:812-814, 1181`），且跳过预算延展与 finalSynthesis。
2. **trivial-chat 解析**：`coding-intent-service.ts:119-120, 141-150` `isTrivialChatPrompt`（≤32 字且命中另一份问候正则）→ `trivialChatResolution` → `conversation` profile。两份正则不一致（“早”“多谢”只在 `GREETING_RE`；“在么”只在 `TRIVIAL_CHAT_PROMPT`），同一句话在两层可能得到不同结论。

影响面被正则窄度限制住了（只有问候和“你是谁”类），但它是整条链里**最纯粹的“替模型决定下一步”**：不看上下文、不看 Agent 指令、不看会话里正在进行的任务，仅凭首句形状决定模型本轮能不能用工具。它还联动其它判断：`isConversationPrompt` 同时关掉了 incomplete-turn 分类（`coding-adapter.ts:1969`）和完成服务的 `isConversationalTurn`（`completion-service.ts:1807-1816`）。目前没有 kill switch。

### 2.2 模式由宿主按能力选定（见 §1.2、§1.4）

这是 5.1 的根，不是 Runtime 默认值。Runtime 的 “task domain 默认 coding” 只是第二层；第一层是 VoxLoom 把“有可写目录”翻译成“这是 Build 编程任务”。

### 2.3 语言守卫与 Agent 级语言偏好冲突（见 §1.6）

### 2.4 其它影响循环但 Codex 未提的项（按影响降序）

| 机制 | 位置 | 性质 | 判断 |
|---|---|---|---|
| Skill-first gate `<skill_gate>`：按目标文本检索技能并以 system 层建议 | `harness/skill-gate.ts`，默认开 (`FLYCLAW_SKILL_FIRST_GATE`) | 文本检索 → 提示 | 建议性，不改权限；可观测后再定 |
| `<runtime_completion_progress>` 层 | `coding-adapter.ts:2931-3040` | 事实（证据/未读分页） | VoxLoom 路径几乎只在 `read_file` 有未读页时出现，文本是“自行决定是否需要”，可保留 |
| 自动 thinking 分级：按目标文本分 tier，不确定时额外一次模型调用 | `coding-adapter.ts:1204-1216` | 语义猜测 | 只影响推理强度，不影响行动；低优先 |
| `explicitSkillReportsMissingCapability`：正则匹配“no shell tool available”→ `run.partial` | `coding-adapter.ts:611-628, 2009-2023` | 文本 | 仅 `coding.explicit_skill:` 路由；VoxLoom 是否会落到该路由取决于 `selected_skill_id` 是否被钉，未核实 |
| Stop hooks | `coding-adapter.ts:2433-2449` | 结构 | VoxLoom 未配置 hooks，休眠 |
| 重复观察指纹、per-tool fuse、read 去重、provider 重试退避、重复输出守卫、截断续写、markup 泄漏、畸形 tool call 重生 | `coding-adapter.ts:1431-1510, 1574-1606, 1788-1835` 等 | 事实驱动 | 执行边界，保留 |

### 2.5 轨迹评估的前置缺口

VoxLoom 的遥测白名单 `src/telemetry/normalize.ts:92-96` 只收 `model.*`/`tool.*`/`run.started|completed|failed|cancelled|suspended`。**`model.retry`、`run.output.discarded`、`phase.changed`、`harness.no_progress`、`harness.evidence_grace.*`、`completion.rejected` 都被丢弃。** 也就是说今天无法从 VoxLoom 遥测里回答“这些干预触发了多少次”。任何对照实验前必须先补这一项。

## 3 哪些在替模型做决定、哪些是必要边界

### 3.1 替模型做决定（候选减法对象）

按“每轮影响面 × 误判代价 × 可观测性”排序：

1. 闲聊折叠（§2.1）：决定本轮有无工具与系统提示；误判即丢工具；无开关。
2. 宿主能力→`requested_mode`→Build/Plan admission（§1.2/§1.4）：决定 profile、完成契约、每轮工作流提示；误判表现为“只读问答被要求提交 Plan”“Build 必须把 plan 条目收尾”。
3. `classifyIncompleteTurn` 中的四个文本景（announced_action / stage_handoff / trailing_promise / progress_claim）：撤回已展示内容，耗尽转 partial；有开关。
4. 语言守卫：撤回已展示内容；无视 Agent 指令；有开关。
5. `AUTHORIZED_CODING_AUTONOMY` 的方法部分、Aerie 编程系统提示（`loadAgentPrompt`，本文未细读）、`current_run_instructions`：不分支循环，但持续把目标往“编程交付流程”上拉。
6. Skill gate、auto-thinking 分级：建议/强度级，低风险。

### 3.2 必要执行边界（保留）

- 权限与作用域：目录访问模式、`readOnly`、执行器验证、`access_mode`、personal tool 披露/挂起、会话与问题归属校验。
- 预算与熔断：取消、`max_wall_seconds`、`max_effects`、显式 `max_turns`、`max_repeated_failures`、重复观察指纹（比较工具+参数+结果，不看措辞）、per-tool 冷却、工具后闭合的最终综合（一个 Run 必须以回答结束）。
- 协议完整性：provider 错误重试、`length` 截断续写、markup 泄漏、畸形 tool call、重复输出、空输出、句中起头、空交付。
- 持久化：快照/恢复、pending tool 回收、`unknown_outcome` 围栏、steer 投递、compaction。
- 完成候选协议本身（不带工具调用的回复 = 候选）与对明确外部效果（commit/push/MR 存在）的核实。

区分标准与 Codex §1 一致：**输入是结构化事实（stop_reason、工具结果、子 Run 状态、文件变更）→ 边界；输入是回答或请求的自然语言形状 → 在替模型做决定。** 边界的数量不是问题，第二类的数量才是。

## 4 最值得先动的两处

### 4.1 incomplete-turn：收缩为事实驱动子集，耗尽不降级

- 保留 `output_truncated`（stop_reason）、`tool_markup_leak`（协议）；`awaiting_children` 改用 `live_child_runs`/`pending_child_runs` 事实而非正则。
- 四个文本景默认关闭（或改为宿主 opt-in 的 `metadata` 标志，VoxLoom 不设）。
- 重试耗尽时接受最后一次回答而不是 `run.partial`：模型两次坚持同一回答本身就是它的判断。

理由：默认开启、每个有工具的轮次都跑、跨中英文正则、6 周两次误判修复、误判会撤回钉钉上已发的文字并可能终止 Run；而且有现成 kill switch，对照实验成本最低（§6）。它不是影响面最大的，却是收益/风险比最好的第一刀。

### 4.2 删除闲聊折叠（`isConversationInteraction` 对 Build 返回 false；trivial-chat 不再降 profile）

理由：这是最纯粹的语义猜测直接指挥循环；代码改动极小（两个判断点）；它存在的原因——“问候别被 Build 的证据门卡住循环”（`coding-intent-service.ts:541-548` 注释）——在 VoxLoom 路径不成立，因为 VoxLoom 走 legacy 门且 host-selected 路由不声明证据。需要同时确认 KnowLoom/Aerie 其它宿主是否依赖它；若依赖，改为宿主标志而非全局删除。模型面对“你好”会自己不调工具；若它调了，也只是多一次读取，不是偏离目标。

### 4.3 不建议先动但必须进入计划的根因

`requested_mode` 的来源（§2.2）和 `coding-adapter.ts` 里“通用循环 vs 编程策略”的拆分（§1.4 第 4 点）。这是一个 Runtime 设计项（例如 host 声明的 task domain / 一个没有 Plan/Build 语义的通用 profile），不是一两处修改；先把 4.1/4.2 做完并用轨迹验证，再立项。`AUTHORIZED_CODING_AUTONOMY` 的边界/方法拆分可以与之并行，纯 VoxLoom 侧、低风险，但效果难以度量，所以不列为“先动”。

## 5 对 Codex 保留项的看法

- 宿主执行保护（§4.3）、Build/Auto 无 evidence grace、GoalContract 仅 legacy 编译：同意保留，且核实无误。
- Codex 隐含保留了空交付/句中起头修复——同意；但语言守卫不应与它们并列保留，至少应改为尊重 Agent 指令的语言声明，或退为“只记录不撤回”。
- Codex 对“完成校验”只写了外部效果核实；Build 档的 plan 条目完成门没有被讨论，应纳入“是否保留”的清单（我的倾向：plan 工具若保留，门可以保留，因为条目是模型自己写的；但更干净的做法是通用 Agent 不暴露 `update_plan`）。

## 6 需要运行轨迹才能定的事与做法

### 6.1 先补采集

把 `model.retry`、`run.output.discarded`、`phase.changed`、`harness.no_progress`、`harness.evidence_grace.*`、`completion.rejected`、`model.requested`（含 `tool_count`）加进 `src/telemetry/normalize.ts` 的 `metadataKinds`，字段保留 `code`、`scene`、`reason_code`、`reason`、`attempt`、`turn`、`tool_count`。

### 6.2 指标（按 Run 聚合）

- 干预计数：`model.retry` 按 `code`/`scene`；`run.output.discarded` 按 `reason_code`；`phase.changed{final_synthesis}` 按 `reason`；`interaction_mode=conversation` 的 Run 数；`tool_count=0` 轮次占比。
- 终态：`run.partial` 按 reason（重点 `model_incomplete_turn`、`repeated_tool_call_after_tools_closed`、`forced_final_synthesis_missing_evidence`）；`completion.rejected` 按 reason（重点 `incomplete_plan_items`）。
- 误判判定（离线可算）：撤回后重试的回答与被撤回答案的相似度——高相似且无新工具调用 = 误判；重试产生工具调用或实质不同回答 = 有效。
- 用户侧代理指标：同一会话 2 分钟内的追问（“继续”“没回完”“怎么变英文了”）、同一消息被重复发送。
- 成本：每轮模型调用次数、token、墙钟时间。
- 目标效果：用户明确要求的外部效果（文件改动、commit/push、MR 存在）是否出现，用工具回执而非回答文本判定。

### 6.3 对照设计

- 对照组用现有 kill switch 即可，不改代码：`FLYCLAW_INCOMPLETE_TURN_CONTINUE=0`、`FLYCLAW_RESPONSE_LANGUAGE_GUARD=0`、`FLYCLAW_SKILL_FIRST_GATE=0`、`FLYCLAW_COMPLETION_PROGRESS_STYLE=off`，每次只关一个。闲聊折叠没有开关，需要先加一个宿主/环境标志。
- 任务集至少覆盖：只读审查（`requested_mode=plan`）、长多工具任务、中途 steer 纠正、工具失败、Agent 指令要求英文而用户用中文、可写会话里的问候/“你是谁”、“继续”类续接。
- 模型至少两种：一个 DeepSeek 类推理模型（incomplete-turn 的设计对象）和一个主流 tool-use 模型，分别看关掉后的差异——如果只有前者受益，就把它做成按模型族的宿主配置而非全局默认。

## 7 分歧清单（相对 Codex）

1. 遗漏闲聊折叠（§2.1）——我认为这是最直接的“替模型决定”机制，应排在四处偏差之前。
2. 5.1 的根因在 VoxLoom 侧的 `requestedCapabilities → requested_mode` 映射（§1.2/§2.2），不只是 Runtime 默认 coding；只读会话每轮收到 Plan 工作流提示，Codex 未提。
3. 5.2 的后果被低估：重试耗尽转 `run.partial`；`awaiting_children` 可事实化；提交历史已显示误判修补累积。
4. 5.3 应拆分：空交付/句中起头是边界，语言守卫是策略且与 Agent 指令冲突。
5. 5.4 注入点不止 dispatcher（routines、coding task runner）；文本应拆边界/方法而非整段移除。
6. §6“跳过 GoalContract”成立，但 Build 档 `require_plan_completion` 门仍在，且 `hostSelectedBuild` 实际覆盖 Plan 路由。
7. `agentLoopProgram` 不可直接作为 VoxLoom 的通用循环（缺快照/steer/挂起/personal tools），抽取成本高于 Codex 文字暗示。
8. 轨迹评估前提：VoxLoom 遥测当前丢弃全部相关事件；三项机制已有开关，对照成本低。
9. 优先级：Codex 没有给“先动哪处”；我的选择是 incomplete-turn 收缩 + 删除闲聊折叠，根因拆分列为后续立项。
10. 未复核项：Codex 的 OpenClaw/Hermes 比较；`loadAgentPrompt` 系统提示正文；coding task pack manifest 的 `evidence` 列表（若非空，legacy 门会要求它，影响 §1.6 对 finalSynthesis/evidence 的判断）；VoxLoom 是否会落到 `coding.explicit_skill:` 路由。
