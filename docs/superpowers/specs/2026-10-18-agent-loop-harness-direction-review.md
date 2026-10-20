# VoxLoom Agent Loop 与 Harness 方向评审

日期：2026-10-18。性质：架构评审记录与方向建议，不是实施计划。

评审基线：VoxLoom `288ee0e`（`WIP R13`），本地链接的 Flyclaw Runtime `d81a8b67`。比较对象为当日读取的 OpenClaw 与 NousResearch Hermes Agent 上游源码和文档；上游链接指向可变的 `main`。这是静态代码判断，不代表运行效果、性能或线上部署的验证结果。

## 1 用户提出的方向

VoxLoom Agent 应建立在 agent loop 和合适的 harness 上，由模型围绕用户目标选择行动。避免不断增加专用修复函数、语义猜测和条件分支来指挥循环，因为这些干预可能使流程偏离目标。

评审采用的区分是：**条件是在维护执行边界，还是在替模型解释目标和决定下一步？** 权限、隔离、取消、预算、工具参数和重复执行保护都需要确定性逻辑；条件数量本身不能说明架构好坏。

## 2 总体判断

**VoxLoom 的近期减法方向正确，但执行基础仍混合了通用 Agent 循环、编程工作流策略和基于文本的恢复规则。下一步应重点审视 Flyclaw Runtime 的 harness。**

VoxLoom 已经有真正的模型与工具反馈循环，以及值得保留的宿主执行基础。问题在于，循环周围仍有多套机制分别解释意图、判断输出是否足够、选择修复方式和限制下一轮行动。产品层变成“通用 Agent”，还没有完全消除运行时继承的编程任务模型。

OpenClaw 和 Hermes 也包含恢复补丁，不能将它们理解为“没有条件分支的纯循环”。可借鉴的是执行职责的划分，而不是照搬它们的所有恢复规则。

## 3 与 OpenClaw 和 Hermes 的比较

| 维度 | OpenClaw | Hermes Agent | VoxLoom 当前状态 |
|---|---|---|---|
| 核心执行 | 嵌入 Agent 执行，外层处理会话与投递 | 模型调用工具，结果回到模型，直到结束 | 嵌入 Flyclaw 模型与工具循环 |
| Harness 职责 | 会话所有权、队列、上下文、工具、取消、事件与恢复 | 工具、历史、压缩、持久化、预算与提供商恢复 | 宿主权限、工具作用域、工作目录、持久执行与投递 |
| 行为干预 | 有限恢复、最终回答补全、工具循环保护 | 对空输出、仅确认、截断等插入继续提示 | 同类恢复之外，还继承编程工作流与完成判定机制 |
| 可借鉴之处 | 执行与会话生命周期的职责划分 | 以模型和工具反馈循环为中心 | 保留执行基础，减少周围替模型作判断的策略 |

OpenClaw 的执行路径区分接入、上下文准备、执行、事件流和投递；当前 orchestrator 将执行交给 prepared loop。它也有工具关闭后的回答补全等干预。

来源：[Agent loop 文档](https://github.com/openclaw/openclaw/blob/main/docs/concepts/agent-loop.md)、[运行编排源码](https://github.com/openclaw/openclaw/blob/main/src/agents/embedded-agent-runner/run-orchestrator.ts)。

Hermes 的基本循环直接围绕模型输出与工具结果展开，历史、压缩和预算在循环周围提供支持。源码同样有针对仅推理、仅确认、截断和退化回答的继续提示，因此也存在恢复规则积累。

来源：[循环说明](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/developer-guide/agent-loop.md)、[循环源码](https://github.com/NousResearch/hermes-agent/blob/main/agent/conversation_loop.py)。

OpenClaw 对连续相同工具错误的保护是执行结果驱动的例子：比较工具、参数和错误，而不是从回答措辞推断工作有没有完成。它也包含其他循环检测规则，不能据此认为其整体没有启发式策略。

来源：[工具循环检测](https://github.com/openclaw/openclaw/blob/main/docs/tools/loop-detection.md)。

## 4 已经符合方向的部分

### 4.1 默认入口绕过独立的编程任务分类

`coding-pipeline` 默认关闭。关闭时，`IntakeRouter.route` 直接返回 `assistant`，不走后续独立 intake 分类。旧路由仍然存在于可选功能中，不应将它算作默认请求的必经路径。

证据：[features.ts](../../../src/config/features.ts)、[intake-router.ts](../../../src/dispatch/intake-router.ts)，检索 `if (!coding)`。

### 4.2 工具能力更多来自已配置的环境

个人任务的写能力取决于可写工作目录、执行器验证和 `readOnly` 标记；工作目录作用域生成每个目录的访问上限。模型在给定边界内选择行动，这符合通用 Agent 的方向。

证据：[agent-run.ts](../../../src/accounts/personal-tools/agent-run.ts)，检索 `hasWritableDirectory`；[agent-workspaces.ts](../../../src/workspaces/agent-workspaces.ts)，检索 `agentWorkspaceRunScope`。

### 4.3 宿主执行保护应保留

Runtime 提交携带 skills、MCP、仓库作用域、模型设置和稳定请求标识。会话归属、问题回复归属、重放与提交一致性校验解决的是执行正确性，不宜因“减少条件”而删除。

证据：[runtime-host.ts](../../../src/runtime/runtime-host.ts)，检索 `runtime.coding.submit_run`、`client_request_id`、`reply_question`。

## 5 主要架构偏差

### 5.1 通用 Agent 仍继承编程 Harness

Runtime 未提供 task domain 时默认选择 `coding`。`NativeV2HarnessProvider` 仅在 document domain 选择 `agentLoopProgram`，其他路径使用继承的 `CodingHarnessAdapter.program`。

因此，通用 Agent 的执行仍承载 Plan/Build、编程证据、验证预留、最终综合与完成修复等概念。问题不在类名，而在这些策略仍然参与工具暴露和运行结束。

方向建议：以通用模型与工具循环作为基础；编程流程通过适用的技能、项目指令和显式契约组合。

证据：Runtime 的 [task-domain-registry.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/task-domain-registry.ts)、[native-v2.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/native-v2.ts)、[coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts)。

### 5.2 根据回答措辞推断是否继续

`classifyIncompleteTurn` 匹配“Let me…”与工具动词、步骤开头、继续承诺、待办声明、等待子任务等模式。`FLYCLAW_INCOMPLETE_TURN_CONTINUE` 未设置时默认启用。

匹配后，adapter 可以撤回回答，追加固定恢复提示，再进入下一轮。这有助于处理模型只说要做却不行动的问题，但也让自然语言模式承担执行状态判断。不同语言、模型和任务表达可能不断要求新增例外。

这是与用户担忧最直接对应的机制。静态代码证明它会干预流程；误判频率及实际目标偏移程度仍需运行轨迹评估。

证据：Runtime 的 [incomplete-turn.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/incomplete-turn.ts)、[coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts)，检索 `classifyIncompleteTurn`。

### 5.3 输出修复会改变下一轮可用行动

adapter 对片段式开头、语言不匹配等情况要求重写；在 `answerRepairPending` 时关闭工具。达到配置的工作轮次边界时，也关闭工具并要求综合回答。

预算截止需要确定性处理；值得审视的是，推断出的表达问题也可能使下一轮只能回答，无法继续调查。这里既有资源边界，也有行为策略，应分别判断。

证据：Runtime 的 [coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts)，检索 `finalSynthesis`、`answerRepairPending`、`answerStartsMidSentence`；[response-language.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/response-language.ts)。

### 5.4 可写会话注入固定编程流程

会话执行路径对可写工作目录注入 `AUTHORIZED_CODING_AUTONOMY`，其中包含强制 TDD、自查和交付顺序。这是宿主提示策略，不等同于硬编码状态机，但仍将一种开发方法绑定在通用可写会话上。

方向建议：将此类方法优先放入适用的项目指令或技能；宿主保留权限、效果真实性和明确的用户要求。

证据：[dispatcher.ts](../../../src/dispatch/dispatcher.ts)，检索 `AUTHORIZED_CODING_AUTONOMY`；[autonomy-policy.ts](../../../src/coding/autonomy-policy.ts)。

## 6 避免误判现状的限制

以下机制不能一概算作默认阻碍：

- **关键词 GoalContract 编译仅用于特定遗留重放。** `compileGoalContract` 只有在 `legacyReplay && !modelAuthoredResolution` 时执行 `detectSentinels`；新契约使用模型生成的语义解析。
- **普通宿主选定 Build 路径跳过 GoalContract。** 绑定 mission 或已有精确文件契约等情况会保留相应约束，不能推论所有请求都受同一完成门控制。
- **Build/Auto 不使用基于 advisory evidence 的 grace deadline。** 显式预算、取消、重复观察限制和适用的完成检查仍然存在。
- **可选 Chat 是 completion-only 路径。** 它有受限的内置文档读取协议，不能将它与具备工具的通用 Agent 执行混为一谈。

证据：Runtime 的 [goal-contract.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/goal-contract.ts)，检索 `legacyReplay`；[governed-assembly.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/governed-assembly.ts)，检索 `missionGoalContractRoutePolicy`；[coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts)，检索 `evidenceGraceArmedTurn`；VoxLoom 的 [builtin-chat.ts](../../../src/runtime/builtin-chat.ts)。

## 7 建议的职责边界

| 责任方 | 应负责的内容 |
|---|---|
| 模型 | 理解任务、规划、选择工具、根据结果调整、提出完成 |
| Harness | 权限、工具执行、真实结果、上下文连续性、取消、显式预算与可恢复状态 |
| 技能与项目指令 | 开发方法、领域流程、团队约定 |
| 完成校验 | 明确用户要求及可验证效果，例如实际创建 PR、提交或推送成功 |

恢复优先依据结构化事实：参数不合法、提供商明确截断、工具仍在执行、结果未知等。基于回答措辞的恢复应有明确适用范围、有限次数、可观察原因和可验证收益。

减少干预不意味着把“模型停止”视为“用户目标已完成”。对于用户明确要求的外部效果，仍应核对真实执行结果；不应由额外推断的流程要求制造新的目标。

后续评估可以对照同一组任务的运行轨迹，比较目标完成、误中断、无效重试、重复工具调用、延迟与 token 消耗。重点包括只读审查、长任务、用户中途纠正、工具失败以及多语言输出；通过移除或缩小某项策略的对照，判断它是否真正帮助目标完成。

本次记录保留上述方向判断，尚未定义代码修改范围或授权实施重构。
