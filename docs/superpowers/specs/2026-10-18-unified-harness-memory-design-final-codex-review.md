修改后可采纳

# 最终统一设计的 Codex 复核

日期：2026-10-18。对象：[最终统一设计](2026-10-18-unified-harness-memory-design-final.md)。对照：[Codex 第二轮立场](2026-10-18-unified-harness-memory-design-round2-codex.md)、[Fable 第二轮回应](2026-10-18-unified-harness-memory-design-round2-fable.md)。

代码基线：VoxLoom `93a1b6dfd9a0`，Flyclaw Runtime `d81a8b674d5f`。静态复核，不代表运行验证。本轮只新增本复核文档，不修改 final、产品代码，不提交、不推送。

## 1 结论摘要

总体主干忠实反映了两轮收敛：薄契约与观测先行、早期事实化、群公开与私人分支先映射再合并、规划保留而不绑完成门、记忆不授权。无需重开这些方向讨论。

但尚有八项必须修改：**暂定项被写成执行默认；文本守卫默认关闭的覆盖不完整；普通事实准入又退回展示 kind 和旧 scope 限制；终态与挂起混淆；子结果回流表述自相矛盾；合并与并行阶段缺少硬性前置验收；Observer 条件误述；压缩失败与重放验收遗漏。** 修正这些后可作为方向设计基线。

我接受 Fable 对默认嵌入 Runtime 路径的 Plan 提示判断，并撤回此前以 unbound 分支限制该路径的论据；但需明确适用路径，不能泛化到 completion-only Chat。对“假 partial 不构成必然学习污染链”的结论接受，对“所有学习入口都以 completed 为条件”的理由不接受。

## 2 用户决定落实情况

| 用户决定 | 复核 |
|---|---|
| 文本守卫一开始默认关闭，特定群按 installation 打开 | §0.1、§5.1、P1 已明确，不再要求误判率达到阈值才能关闭，方向正确。但有遗漏的措辞检查和配置可信来源，见 M2 |
| 群会话属于群，先按人映射公开/私人，验归属与隔离后再合并 installation 会话 | §5.2 的五步顺序准确；P2/P3a 也保留过渡。需将 Run 级授权与新旧 key 过渡列为合并前硬门槛，见 M6 |
| 普通事实带证据自动沉淀，权限内容不可自动生效；业务写用请求者本人身份 | §5.3 的原则准确，内部记忆持久化与业务写区分合理；但 kind 黑名单和“矩阵其余不动”过宽，见 M3 |
| 两项暂定等待用户确认 | **未准确落实。** §0.2 标题写“按此执行”，并增加上线一个月的时间安排；P3b 和场景 14 又将暂定失败策略作为交付验收。见 M1 |

## 3 必须修改项

### M1 暂定不得变成默认执行策略

位置：§0.2、§5.3、P3b、场景 14、开放问题 4–6。

用户只要求将自动观察注入方式、失败观察来源口径留待确认。请将“按此执行”改为“仅为候选方案，待用户确认”；移除未经决定的“上线一个月后”安排。P3b 可先完成来源、候选存储和隔离契约，但不得将这两项候选策略自动投入用户路径。验收写成“用户确认后，按所选策略验证”，不能先实现某策略再请用户认可。

子 Run/routine 的“先禁止后放开”不是用户指定的第三个待决项。可以保留为明确的过渡范围和离线验证安排，但不能写成永久来源禁令，也不能把它冒称为双方或用户已定规则。我的第二轮允许经父侧/宿主核对的原始工具证据支持有限观察。

### M2 默认关闭应覆盖实际措辞分支，并从受信 installation 配置传递

位置：§5.1、P0/P1、场景 13、开放问题 1。

final 关闭了四个 incomplete-turn 文本景、语言与句中起头，却把“空输出”统列为保留的事实驱动恢复，未说明 `isEmptyDelivery` 的语义分支如何处理。

Runtime [empty-delivery.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/empty-delivery.ts) 不只检查真正空白：它含 `PLACEHOLDER`、`ENGLISH_PROGRESS`、`CHINESE_PROGRESS` 正则，会把“接下来我会检索资料”等非空措辞识别为空交付。它在 [coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts) 的 `isEmptyDelivery(finalProse)` 分支中撤回输出、要求重写并关闭工具。仅关闭 incomplete-turn 不能关闭这条措辞干预。

必须区分真正空白/确定的协议缺失与“看起来像占位或进展”的文本推断。后者纳入默认关闭的 installation 策略，或逐项说明符合用户决定的处置，不能换个“完整性”名称继续默认启用。协议恢复和未知工具效果围栏保持开启。

同时写清：配置由宿主根据受信 installation 派生，模型/raw run input 不能通过 `metadata.text_guards` 自行打开；群中 self-task 跨 executor 后仍使用发起群的配置；无 installation 的 DM/Workbench 不凭模型或全局环境自动开启。已提交请求冻结配置版本，后续配置变化在安全边界生效。

补测：A 群开启、B 群和 DM 未开启，共用模型/执行器；伪造 metadata、重启/恢复、群中本人执行都不串配置。默认路径须包括“合法但像进展报告”的非空回答。无需先等 P0 的 A/B 结果才落实默认关闭。

### M3 普通事实与个人记忆不能被旧 kind 和 scope 矩阵误拦

位置：§4.3、§5.3 首行及“保留现有拒绝”“矩阵其余不动”、P3b。

最终稿把普通事实定义为 `kind ∉ {preference, convention, decision}`，并要求保留 `scope != group`、`kind=preference` 拒绝。这比我的第二轮“按命题含义、证据与范围判定”更窄，且与新增 `person × agent` 个人范围缺少兼容说明。

当前 [memory-policy.ts](../../../src/knowledge/memory-policy.ts) 头部明确 kind 用于展示，不定义激活权限；[memory-lifecycle.ts](../../../src/knowledge/memory-lifecycle.ts) 的 `create` 只在群 installation 拒绝 preference，而 `classifyRemember` 对 direct 有单独分支。现有 `scope=group` 在旧单聊里表示“此 conversation”，不是新个人长期 scope。不能把旧拒绝条件原样用到新公共准入层。

应改为：旧群治理路径保留相应拒绝；新增个人路径有单独受信 scope。是否自动记录依据事实内容、来源、披露和是否产生规范/权限，而非仅看模型给的展示标签。例如带证据的“周一会议已决定下周改到周三”可记录事实，不等于发布免审批规则；DM 中本人偏好不能被“群不收个人偏好”全局拦掉。

补测同义事实的不同 kind 标签、相同标签下普通事实与越权指令、个人偏好留在个人范围，以及群触发的私人任务不向群泄漏。

### M4 真实 partial 和 waiting 语义应全篇一致

位置：§0.1“真实预算耗尽才 partial”、§5.5 的“结束提交 waiting”、§5.1 终态表。

“真实预算耗尽才 partial”误述了我的第二轮：我同时允许必要任务未完成、真实执行限制等造成 partial/reconciliation。final 自己的终态表也给工具未结算等留了 partial，形成冲突。建议改为“文本守卫不决定终态；真实未完成按执行事实返回 partial、挂起或失败”。

waiting 是挂起而非执行结束；可记录注意状态或阶段性 outcome，但不能因此释放唯一执行归属、创建另一个主 Run 或重复学习/投递最终结果。取消可以不生成新回答；子 Run 可以只交结构化产物，不能统一强迫工具关闭后的回答轮。

补测审批拒绝/过期、输入等待、非预算能力缺失、取消无回答、仅结构化子结果，以及恢复同一个 Run 后只结算一次。

### M5 子结果回流需区分父工具结果与 Session 可见事件

位置：§3.2“结果回父 Run，不回 Session”、§4.1、§5.5、场景 7。

“不回 Session”不是我的第二轮立场，也与用户“Session 承载任务关系和 artifact 引用”及 final 场景 7 的“父与 Session 获得真实状态”矛盾。

改为：子结果先作为父 Run 的工具结果接纳；子任务关系、可披露状态及 artifact refs 以有来源事件归入相关 Session。不能直接合并子 transcript、自动晋升结论或披露私人结果。父 Run 已结束时，迟到结果仍可作为关联事件归档，但不自动唤醒旧执行或重复投递。

补测父结束后子完成、重复回流、父 Session 已重建、私人 artifact 仅回不含正文的获准引用。现有 [agent-calls.ts](../../../src/accounts/personal-tools/agent-calls.ts) 的调用关系、状态与 artifact grants 是复用基础。

### M6 阶段门槛必须覆盖 Run 授权隔离与迁移重放

位置：§5.2、P2、P3a/P3b、开放问题 8。

顺序主干正确，但不能把“Run 级授权隔离落地前怎么办”只留作开放问题，同时又将 installation 物理合并列入 P3a。至少明确合并前必须通过：新 Run 冻结真实请求者和有效 grants；历史与上轮 Run 不扩大权限；共享只读与本人写身份正确切换；问题回复按 Run/问题/主体校验；撤权阻止后续工具调用。

现有 [runtime-host.ts](../../../src/runtime/runtime-host.ts) 的能力/仓库 digest 轮换和按 session 查问题仍承担保护；[channel-ledger.ts](../../../src/accounts/personal-tools/channel-ledger.ts) 的私人 session 分区、[executor-main.ts](../../../src/executor/executor-main.ts) 的受信 session key 也不能在新边界验证前直接去掉。

增加旧 key 下未决问题、未结算工具、重试消息与新 key 迁移/回滚的验收：消息不会两边执行、旧问题不会失联、私人上下文不迁入公开会话、旧版本恢复不复活被删除内容。P3a 与 P3b 分别回滚时，仍能消费共同契约，不能隐式要求同时上线。

P2 的“只含一份历史”应明确为一份有效投影，不提前要求物理合并完成；P3a 才验共享 Runtime 的 installation 承载。这避免为了通过 P2 反而跳过用户要求的验证顺序。

### M7 更正学习入口的代码事实并限定 Plan 裁定范围

位置：F17、§5.3“capture 与 observer 都以 completed 为条件”、§9 对应两行。详见下一节的代码裁定。

必须把 `observeCompletedTurn` 与窗口 Observer/Dream 分开。前者 gated by completed，不代表所有学习入口如此。保留“不是必然污染链”的结论，但修正其理由。

Plan 裁定应写成“经 `#ensureSession`、`requested_mode=plan` 提交并进入受治理 assembly 的嵌入 Runtime 路径”，而非所有 VoxLoom 只读会话。F4 的 bound 证据成立；F5 的“无条件追加”须改为“metadata 非空时追加，与 interaction_mode 本身无关”。

### M8 补回必要 checkpoint 写入失败与重放的验收

位置：§5.6、P2、场景 5/6/8/11。

上一版已区分“异步长期提取失败不阻断压缩”和“必要执行 checkpoint 不能丢”。final 只保留前者和成功压缩场景，缺少后者的失败行为。

明确：必要快照/水位无法安全持久化时，放弃该次重写或以明确限制停止，不能丢掉输入后继续假装历史完整。加入在输入消费、pending tool、压缩提交前后中断，以及快照写入失败、源引用不可读的场景；恢复后不漏输入、不重做副作用、不把摘要中的“准备做”当成已完成效果。

复用 Runtime [coding-adapter.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts) 的消费序号与安全快照、[compaction.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/compaction.ts) 的来源保存、[session-compaction-checkpoint.ts](../../../../flyclaw-runtime/agent-core/src/session-manager/session-compaction-checkpoint.ts) 的顺序验证。P0 可在 Runtime 合约层测 steer，P1/P2 必须区分这类验证与 P4 才接通的 VoxLoom 端到端 steer，不能提前声称能力已交付。

## 4 Fable 用代码裁定的争议

### 4.1 Plan 提示的核心判断接受 我修正此前论据

F4 对 VoxLoom 默认嵌入路径的指正成立。`#ensureSession` 的只读路径创建 `runtime-root`，注册 repository 后用 `repository_id` 调 `create_session`；Runtime [workspace-context.ts](../../../../flyclaw-runtime/agent-core/src/rpc-server/workspace-context.ts) 因而得到 bound。之前我拿 Runtime 存在 unbound 分支限制 VoxLoom 默认路径，论据不充分，这里撤回。

还需补完整 admission 链：[coding-intent-service.ts](../../../../flyclaw-runtime/agent-core/src/intent-resolution/coding-intent-service.ts) 的 `explicitProfileMinimum` 将显式 `requested_mode=plan` 设为 Plan floor；[intent-admission.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/intent-admission.ts) 的 `boundedProfile` 保证不低于该 floor。不能仅看到 trivial-chat resolution 就推断最终 profile 一定是 conversation。随后 [governed-assembly.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/governed-assembly.ts) 的 bound + Plan + requested Plan 分支确实写入 explicit Plan 文本。

限定范围仍有必要：[runtime-host.ts](../../../src/runtime/runtime-host.ts) 在 `chatIsolation===true` 时提前走 `#runIsolatedChat`，不创建这种 Runtime session 或经过该 Plan assembly；dispatcher 的可选 Chat 普通回复会设置它。故“所有只读会话”作为全产品表述不准确，但不削弱默认路径 Plan 策略过重的发现。

[transcript.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/harness/transcript.ts) 的 systemLayers 确实包含 current_run，却对空值 `continue`。应按此修正 F5，而不是声称有空 metadata 也无条件追加。

### 4.2 假 partial 非必然污染链接受 但 Observer 门控的理由不接受

已核对的入口如下：

| 入口 | 代码事实 |
|---|---|
| Runtime 自动 capture | [memory-capture.ts](../../../../flyclaw-runtime/agent-core/src/rpc-server/memory-capture.ts) 的 `captureRunMemory` 跳过非 completed，输入仅 intent/accepted steers/result；VoxLoom 还禁用了该原生记忆面 |
| VoxLoom `observeCompletedTurn` | [dispatcher.ts](../../../src/dispatch/dispatcher.ts) 的约 1663 行有 completed 条件；它是特定问答积累入口 |
| 窗口 Observer `#observeWindow` | 同文件约 998–1011 行在 blockedNonMention、真人消息、signal/周期窗口条件下调用，不要求当前主 Run completed；约 2380 行读 learningSnapshot |
| Dream 输入 | [dream-service.ts](../../../src/dream/dream-service.ts) 的 `dream` 从 cursor 取 conversation messages；`eligible` 按消息类型和非空筛选，未检查各来源 Run 的 completed |
| 助手历史 | dispatcher 保存 `outboundBody(run)`，它委托 `publicReplyText`；不是逐条保存每个被撤回候选，也不是保证 partial 的任何可见内容都不会进入历史 |

Dream 中 `result.status !== completed` 的判断是“Dream 自己的提取 Run 是否成功”，不是“被读取的所有来源 Run 是否 completed”。两者不能混用。

因此，不能推导“假 partial 必然被学习”，也不能反向推导“非 completed 已被所有入口排除”。`work_checkpoint.completion_feedback` 是否实际进入某个学习输入，还需要入口级来源链证明，不能仅凭存在该字段宣称已发生污染。

### 4.3 其余主要裁定接受

接受 F18 的遥测原因字段缺失及产品侧二次折叠；接受耗尽回正常完成检查而非强制成功/partial；接受规划解耦；接受 document `agentLoopProgram` 不可直接切换；接受原生记忆只是可复用组件；接受 ContextManifest 不合并全部冻结存储。

Session plan 的持久化有现成依据，但不是所有 Run 都无条件使用 `SessionPlanService`：[plan-service.ts](../../../../flyclaw-runtime/agent-core/src/agent-run/plan-service.ts) 在 session store、session id、普通 session plan Run、无额外 hooks/active mission 等条件满足时才包装该 service。F10 可作为复用依据，不应外推为所有任务的当前话题已经统一实现。

## 5 对第二轮立场的忠实度

| 第二轮立场 | final 的反映 |
|---|---|
| 观测/薄契约后即可早期事实化，不等完整 Session 工程 | 忠实；用户进一步决定默认关闭，不能再加误判率门槛 |
| 群公开逻辑 Session，先映射再验证合并 | 忠实；M6 补合并前置及迁移验收 |
| 群普通事实可自动，事实记录不等于组织认可/权限 | 原则忠实，M3 的 kind/scope 条件需改 |
| 保留规划；文本守卫耗尽回正常检查；真实未完成才 partial/挂起/失败 | 主表忠实；“预算耗尽才 partial”和 waiting 结束化是误述，见 M4 |
| 失败可作有限环境观察，不按终态整类禁学 | 方向保留；窄来源、scope 粒度、后来成功即失效是 Fable 的候选策略，不是我已接受的最终规则，见 M1 |
| 核对子结果证据可支持有限观察；子关系/结果引用回 Session | §3.2“不回 Session”误述；对子来源的过渡安排需标明未永久否决，见 M1/M5 |
| 保留快照/挂起/消费序号，不把一个 manifest 当一次存储合并 | 忠实；失败验收缺口见 M8 |
| 暂定策略与正式约束分开 | 尚未落实，见 M1 |

## 6 建议修改项

### S1 明确 manifest 存放面 不把内容摘要直接放分析遥测

P0 同时提到 telemetry 与 block digest，需说明受权 ContextManifest 保存在内容/执行关联面，分析遥测只用宿主分配的关联 id、类型和数量。`src/telemetry/normalize.ts` 当前刻意不接收 receipt/content hash 和 artifact handles；“不存正文”不等于摘要与句柄可以公开进入诊断库。

### S2 暂定失败策略区分历史事实与当前适用性

若用户后来选择“同环境成功即失效”，仍应明确失效的是当前建议/适用性，而非否认历史上发生过失败。相同 installation 或目录不等于相同命令、版本、参数、权限与网络条件。场景 14 应按最终选定粒度检查，不能一条成功就机械清掉全部失败观察。

### S3 DM 的逻辑 Session key 与个人记忆 scope 不要混为一谈

个人记忆可按 person × agent；Session 是否跨多个 DM 连接/Workbench 对话合并是另一项产品决定。现有 `channel-ledger.openSession` 还含 connection/conversation。建议保留稳定 conversation 身份或明确跨渠道续接规则，不在实现中因简化架构图而顺手合并所有个人对话。

### S4 补记忆写入回执及 outage 的用户行为

保留“记忆失败不吃掉正常回复”，但用户明确问“记住了吗”时应按真实写入回执回答。候选已保存、观察可检索、组织规则已确认、权限已修改是不同状态。加存储失败、重复写、重启补写和删除并发样例。

### S5 指标归零不能独立证明目标更好

默认关闭后文本 retry 归零是配置符合性，不是目标质量收益。保留错误 completed、错误 partial、效果证据和人工判读；记录测试模型/配置与重复次数。禁止泄漏、越权、重复副作用可以作硬门槛，开放式回答质量则按预先固定的需求清单评估，不把一次随机输出当作稳定能力。

## 7 可采纳条件

修正 M1–M8 后，我接受该文档作为下一轮实施规划的方向基线；不是授权改代码。自动观察注入方式和失败来源口径仍由用户确认，不能因本次复核通过而自动生效。

本复核不要求重写 final 的总体架构。关键是把用户已经决定的默认关闭与先映射后合并变成可验边界，把尚未决定的策略真正留在待决区，并使终态、学习入口和子结果回流的表述不再互相矛盾。
