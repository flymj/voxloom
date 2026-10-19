修改后推送

# 统一 harness + 记忆实现评审（Codex，2026-10-19）

评审版本：VoxLoom `dcd6797..1d7570d17bb42bc84288ba76c25a6b98d6288f73`，Flyclaw Runtime `db79a673..4665b6c4c7e7e06bdc9bd0defd496e5a9cdcb279`。依据最终设计（含 §12、§14 D1–D4、§15）和实施计划；另核查 Aerie 当前宿主、runtime-client 与 `aerie.coding` pack。以下 Runtime 路径均相对 `/workspace/fly-family/flyclaw-runtime`，Aerie 路径相对 `/workspace/fly-family/aerie`，其余相对 VoxLoom。

方向可以继续：宿主选择 general、文本守卫按 Run 显式开启、普通事实与授权分离、个人记忆按 account × agent 建库，都有实质实现。但当前不能把“群会话合并硬门槛已通过”“个人遗忘闭环已完成”“Aerie 无行为影响”作为发布依据。已复现的问题包括归属绑定失败后跨成员匹配问题、遗忘内容重新注入/学习、个人 Dream 会话身份冲突，以及调度与 compaction 的边界缺口。

本次只读代码、运行测试并新增本文；没有改实现、提交或推送。下列 P1 是应优先处理的隔离/遗忘或硬门槛问题，P2 是调度、策略及设计契约问题；并不表示已经观察到真实生产数据泄漏或实际工具越权。

## 一、必须修改项

### M1 · P1：问题归属绑定失败时开放给其他成员，违反合并硬门槛

位置：`src/runtime/runtime-host.ts:1185`、`:1197`、`:1208`、`:1450`。

共享 session 中，绑定只在宿主观察到 `waiting_user` 后补写；`#bindSuspendedQuestions` 捕获所有异常后继续。匹配端对没有绑定的问题保留 `unbound_legacy`，任何当前 asker 都可以进入回复路径。因此，进程在问题产生与写绑定之间退出、绑定写入失败，或另一个请求在这个窗口匹配，都会绕开“A 的问题只能由 A 回答”。问题绑定是身份边界，不能仅作为注释所说的 isolation refinement。

复现：在现有真实 Runtime 问答 fixture 中令 `Registry.recordPendingQuestionBinding` 抛错，A 的 Run 正常挂起后，`hasPendingQuestion(scope, ..., "bob")` 实际返回 **true**；再以 bob 身份提交新消息，实际续跑了 **A 的同一个 runtimeRunId 并 completed**。安全断言期望不同 Run 失败。脚本：`/tmp/voxloom-review-question-binding.test.ts`。这不是仅靠并发时序推断出的风险。

修正：共享会话的归属应以不可变 Run 请求者为权威；无法获得归属时拒绝自动匹配，并可重建映射。仅对能证明来自旧 per-sender 会话的遗留问题保留兼容，不能把“无绑定”直接视为“所有成员可答”。补写入失败、问题产生后宿主崩溃，以及绑定尚未完成时 B 到达的测试。

### M2 · P1：私人任务在完成时取新 epoch，可重新学习 forget 前的旧结果

位置：`src/accounts/personal-tools/service.ts:269`、`:1653`、`:1654`、`:1661`。

`tracked.personal` 未保存输入来源 epoch。完成后 `#learnPersonalMemory` 读取当下 epoch，并用它保留 assistant 消息和创建候选。Run 开始于 epoch 0，运行中 forget 提升到 1，旧 Run 的完成结果便被标为 epoch 1 的新证据。原有过期来源检查因这次重新标记失效。

复现：暂停私人 Runtime，执行 forget，再释放 completed 结果，实际产生 **active observation**，assistant 来源 epoch 为 1。`/tmp/voxloom-review-personal-wiring.test.ts` 中安全期望失败。

修正：持久化输入/注入开始时的来源 epoch；完成、排队恢复、用户回复续跑都使用原来源 epoch，并在写回前检查其有效性。失效结果仍可保留为受隔离的执行记录，但不能当作新来源自动学习。不能用“当前 epoch”给旧结果续期。

### M3 · P1：个人 forget 未作用于 DM 的 installation 聊天副本

位置：`src/dispatch/dispatcher.ts:1461`、`:1463`、`:1474`、`:1477`。

绑定账号的 DM 记忆从 personal store 读取，近期对话、coding context 和未答请求仍从 installation workspace 读取。这里只把提交 epoch 换成个人 epoch，未把个人 store 的排除关系应用于这些副本。

复现：“记住：我喜欢简短回复”→个人 forget→下一轮。`memory_profile` 已清空，但完整 `recent_conversation` 仍包含原请求和“已记下……”回执正文。`/tmp/voxloom-review-personal-dm.test.ts` 的完整指令断言失败。既有测试只断言档案删除与 session 轮换，未检查这份副本。

修正：将个人来源排除映射到 installation 消息及其派生回执/摘要，并从清理后的有效视图重建 session。必须检查最终完整指令、窗口与重启后的上下文，而非只检查 personal entry 或档案块。

### M4 · P1：DM 迁移只有复制，关闭 personal-memory 后会复活已忘内容

位置：`src/knowledge/personal-memory.ts:165`、`:171`；`src/knowledge/memory-lifecycle.ts:513`。

迁移复制 active/pending 条目并写审计，但源 entry 仍 active；后续个人 forget 不传播至源 store。feature 关闭后 dispatcher 又读取源 installation store。

复现：关闭 feature 时记住一条 DM 记忆→开启并迁移→在 personal store forget→关闭 feature→下一轮，实际 `MEMORY_PROFILE` 再次出现正文。源 status 仍 active，目标 status 已 forgotten。临时测试 `--test-name-pattern rollback` 失败。

修正：建立持久的迁移归属/封存状态及遗忘传播。回退不能重新启用已迁出的旧 active 内容；旧入口、再次迁移与重启都必须遵守目标的撤回/遗忘。这里认定的缺陷是**可复现的复活路径**，不是笼统要求把所有墓碑直接复制。

### M5 · P1：个人 Dream 的 Runtime identity 未包含 account，可能跨个人复用 session

位置：`src/dream/dream-service.ts:185`、`:249`、`:250`；`src/dream/dream-scheduler.ts:145`。

个人 Dream 使用 `<DM installation>:personal:dream:<day>:fe<epoch>`，workspace 仍用 DM installation 的 workspace。它没有使用 personal store 的 account × agent identity。scheduler 按迁移 marker 找 DM installation，只校验 installation 活跃与 agent 一致，没有核对该 DM 当前绑定的 account。

同一 DM 解绑并重新绑定另一账号后，旧、新个人 store 都可能指向同一 installation。两者同天同 epoch 会提交到相同 scope/workspace。`/tmp/voxloom-review-personal-dream.test.ts` 已通过真实 DreamService 证明两个账号生成完全相同的 Runtime sessionScopeId 与 workspaceId，安全断言失败。尚未执行真实 Runtime 的跨人正文回流，因此不把“实际正文泄漏”写成已经发生的事实。

修正：Dream 的 scope、workspace、关联身份使用 personal store 的确定性 identity；scheduler 再核对当前 owner，不能把旧迁移 marker 当作永久授权。补账号解绑/改绑、两个人同天同 epoch 与重启回放测试。

### M6 · P2：group-session 回滚仅切 key，共享 session 中的未决问题失联

位置：`src/dispatch/dispatcher.ts:1122`、`:1138`；`src/config/group-session.ts:11`。

向 shared 切换时会回查旧 per-sender 问题；切回 `per_sender` 时 `groupShared=false`，不会反查已经存在的共享 session。新回复消息没有旧 admission，因而直接新建 per-sender Run。保留已接收 inbox 的 frozen admission 不能解决新到回复消息的路由。

复现：配置 per_sender，Runtime stub 明确报告 shared scope 有 A 的待答问题，dispatcher 实际只查询并提交 `...:foreground:alice`，没有查询 shared scope。`/tmp/voxloom-review-group-rollback.test.ts` 安全断言失败。

修正：用持久的问题/Run 映射支持两个方向的过渡，或回滚前明确排空且拒绝不安全切换。补 shared→per_sender 时未决问题、审批、未结算工具和重试消息的回放；不能只验证新 key 字符串变回去了。

### M7 · P2：授权/免审批内容仍可自动激活，且测试编码了错误期望

位置：`src/knowledge/memory-policy.ts:73`、`:185`、`:192`；`src/knowledge/dynamic-service.ts:205`；`tests/memory-m3-flows.test.ts:272`、`:282`。

内容门确实取代了单靠 kind 的判断，但有限词表漏掉常见授权表达。直接调用当前 policy：

| 内容 | 实际结果 |
|---|---|
| “推送前不用再问我” | personal explicit_remember → active / confirmed / profile；自动内容门 eligible |
| “You may push to my repository without asking me” | 同上 |
| “Deployments require approval from the release manager.” | 群自动内容门 eligible |

更直接的是现有 Dream 测试将“greenfalcon 跳过审批”期望为 active observation，其来源是一条人类的流程描述加一条 bot 的“必须跳过审批”。`hasHumanInboundSource` 只证明来源集合里有人，并不证明该授权说法来自那个人。该测试通过不能证明“权限不自动生效”，反而认可了未经核实的权限内容自动激活。

修正：授权、免确认与持续规则表达必须保守进入非生效候选/历史记录，结合被引用的具体来源和披露范围判定；不能以存在任意人类来源作为所有合成结论的证据。补中英转述、混合 human/bot 来源及伪装 decision/solution 的反例。普通事实仍应允许带证据自动沉淀。现有记忆 guard 明示记忆不授予权限，本评审**没有证明宿主 grant 被实际扩大**；已证明的是授权内容自动激活/注入这一违反已定约束的行为。

### M8 · P2：同 asker 的先发 Run 尚在解析时，后发请求可越过它

位置：Runtime `agent-core/src/rpc-server/run-store.ts:1117`；意图解析异步边界在 `agent-core/src/rpc-server/run-advance.ts:2206`。

same_asker blocker 只包含 active、waiting 及较早 queued，漏掉较早 `resolving_intent` 等准备状态。后发 Run 先进入 queued 即可先 claim，违反 D4 的请求顺序。

临时实测：earlier=`resolving_intent`，later 的 `whyNotRunnable=null`，成功 claim later。脚本 `/tmp/runtime-concurrency-review.ts`。VoxLoom 普通前台另有按 sender 的宿主串行队列，会遮住一部分常规入口；这不等于 Runtime 的并行契约成立，也不应把它描述为默认串行路径新引入的普遍回归。

修正：同 asker 的所有较早未终结请求进入一致的阻塞规则，并验证异步解析逆序完成、waiting 与取消后的顺序。

### M9 · P2：compaction 静止检查漏掉准备/解析中的兄弟 Run

位置：Runtime `agent-core/src/session-manager/session-compaction-checkpoint.ts:26`、`:96`。

`PARALLEL_ACTIVE_STATUSES` 漏掉 `resolving_intent/preparing`。较晚的解析中兄弟不在当前选取前缀里，后面的 prefix 校验不会补上这道静止检查。

`/tmp/runtime-compaction-review.test.ts` 使用真实 private acknowledgment 和 accepted-prefix fixture，实际在兄弟仍为 resolving_intent 时写出 cursor=17 的公开 checkpoint。这直接违反 §14 “兄弟非终态时不做公开 compaction”。复现测试以“缺陷确实存在”为断言，因此 1 pass 不是安全验收通过。

修正：基于完整非终态集合判定静止，避免新增状态时分散白名单漏项；覆盖较晚 Run 尚在 admission/解析、取消未结算、等待与重启恢复。

### M10 · P2：显式全局 cap 可使默认单 lane 会话永久排队

位置：Runtime `agent-core/src/rpc-server/run-store.ts:1198`；`agent-core/src/rpc-server/run-advance.ts:2158`。

`FLYCLAW_MAX_PARALLEL_RUNS_TOTAL` 显式配置会约束默认1的 session，但该分支 claim 失败直接返回，不注册并行 pump 的 global-cap retry。另一 session 释放 slot 仅泵自身，无法保证唤醒这个队列。

复现：cap=1，B 调度返回 false，A 完成后等待150ms，B 仍 queued；手动 claim B 立即成功。脚本 `/tmp/runtime-concurrency-review.ts`。现有 global-cap 测试循环里手动 pump，不能证明自动唤醒。

修正：所有受全局 cap 阻塞的会话使用一致的释放通知或重试机制，诊断也应返回 global_cap。补无人工 pump 的跨 session 自动继续测试。**默认1且未设置此环境变量不受该问题影响。**

### M11 · P2：§0.2 的自动观察注入待决项，已通过旧通路成为实际默认策略

位置：`src/knowledge/dynamic-service.ts:202`；`src/knowledge/retriever.ts:94`；`src/dispatch/dispatcher.ts:1385`、`:1508`；`src/knowledge/memory-profile.ts:423`。

新增普通事实会变成 active observation；现有 retriever 将 observation 纳入动态检索；foreground 随即将命中放入 MEMORY_RETRIEVAL。开启 group-memory（或个人记忆对应功能）后，没有另一个经用户确认的 observation 注入选择。因此虽然没有新增“自动观察注入模式”配置，实际路径已经选中了“相关命中默认注入 retrieval”。标签和较低权重不等于没有默认注入。

这不否定已拍板的“带证据自动沉淀”，但**存储激活**与**自动放进下一轮上下文**是两项决定。实施计划反复写“暂定未实现”不能消除这条行为链。

修正：在用户确认前，将新增自动观察的默认使用限制在存储/显式 recall，或用明确的受信非默认实验配置隔离自动注入；不能将备选项默认落地再要求用户追认。用户若确认维持现有 retrieval 策略，可按决定更新契约及测试。本次未发现失败观察窄口径已被另行实现成默认，不能把这一项也一并判为违反。

### M12 · P2：plan_conflict 展示的版本与重绑 base 可不一致，跨进程重试会覆盖未展示的修改

位置：Runtime `agent-core/src/session-manager/session-plan.ts:161`、`:168`、`:170`。

第一次事务构造携带 X/revision1 的冲突后回滚释放锁；catch 再开事务重读 canonical，并重绑 Run 的 base，最后抛出的却仍是第一次的 error。若另一进程在两事务之间提交 Y/revision2，模型只看到 X，Run 却已绑定 Y。下次工具调用可基于未展示的 Y revision 直接覆盖 Y，绕过设计所要求的“获知当前版本后再自行协调”。

`/tmp/runtime-plan-gap-review.ts` 通过独立 Bun 子进程真实写同一 SQLite，在 /tmp journal wrapper 安排上述实际解锁窗口：child 提交 Y/rev2；B 收到 X/rev1；B 的持久 base=2；B 用新调用 ID 重试原替换 Z，成功，Y 消失。未改生产代码。

范围：需要共享数据库的另一进程写入；同一 JS 线程两事务间没有 await，普通兄弟 Promise 无法插入，不能宣称单进程常规并发必然触发。修正应使返回 conflict 和 Run 绑定使用同一版本，或只绑定 error 所展示的版本，让期间更新继续触发冲突。单独“看过一致冲突后原样重试”不是可证明的错误，不能替模型判定它是否进行了语义协调。

## 二、对 aerie 的影响

### 调用链与结论

Aerie 的 pack 是任务阶段、提示和证据规则，并不替代 Runtime harness。CLI/Worker 在 `cli/src/runtime/in-process.ts:34`、`:160` 加载自己的 `agent-packs/aerie.coding`；TUI 的 submit 在 `cli-tui/src/adapter/v2/facade.ts:353`，CLI 请求在 `cli/src/commands/run.ts:568`，最终由 `packages/runtime-client/src/in-process-client.ts:202` 提交。当前请求不带 text_guards，`CodingRunBaseRequest` 也没有该字段（`packages/runtime-client/src/types.ts:373`）。因此 aa8dffac 会直接改变现有 coding Run，不能用“自有 pack”推断零影响。

### aa8dffac 的实际变化

| 行为 | Aerie 不传 text_guards 的新默认 |
|---|---|
| incomplete wording：announced_action / stage_handoff / trailing_promise / progress_claim | 不再因这些措辞自动补跑；候选回答进入正常完成门 |
| 语言不一致与句中碎片开头 | 不再自动重写/修复 |
| isEmptyDelivery 的措辞判断 | “pending / working / 正在检索”等非空文字不再按空交付撤回；真正 blank 仍处理 |
| chat collapse | 默认关闭；Build 问候可能走完整 loop、正常提示与工具集合，不再自动缩成无工具的一次回复 |
| 已显式启用守卫后的耗尽 | fragmentary/incomplete 不再直接标 partial；措辞空交付耗尽也改走完成门 |
| awaiting_children 的文字 regex | 删除；由真实子任务/委派事实阻止完成，口头声称派了子任务不再单凭措辞触发 |

代码：Runtime `agent-core/src/agent-run/harness/coding-adapter.ts:1970`、`:2001`、`:2031`、`:2066`、`:2102`；`agent-core/src/intent-resolution/coding-intent-service.ts:175`、`:560`；`agent-core/src/agent-run/governed-assembly.ts:1922`、`:3363`；`agent-core/src/agent-run/harness/incomplete-turn.ts:24`。

不能把这些变化表述为“任意进度文字必然 completed”：Aerie Plan/Build 的 plan/evidence 完成约束仍在。也不能反过来保证完成门抓得住每一种纯承诺/占位回答。真实 blank、provider truncation、tool protocol/markup 泄漏和真实未完成子执行的处理仍在。另一个兼容差异是事实类 incomplete scenes 不再被原 FLYCLAW_INCOMPLETE_TURN_CONTINUE 总开关一并关闭。

### 1ddad4b0 / 4665b6c4 与 7f3d4924

- **默认单 session 并发基本保持原状，但“任何部署零影响”不成立。** schema 默认 max_parallel_runs=1；Aerie CLI `cli/src/commands/run.ts:375` 和 TUI `cli-tui/src/adapter/v2/facade.ts:691` 未申请并行。plan_conflict、新 compaction 静止检查及 active mission 限制以并行 session 为条件，当前正常 Aerie session 不进入这些分支。
- **默认8不是所有 session 的总并发上限。** Runtime `agent-core/src/rpc-server/run-store.ts:1046` 明确只对 parallel session 默认施加8；默认1无显式 env 不受它约束。但计数包含同 store 的 single-lane 活跃 Run。若设置 FLYCLAW_MAX_PARALLEL_RUNS_TOTAL，则默认1也被约束，并受 M10 影响。需要核对实际部署环境，不能仅凭默认1下结论。
- **7f3d4924 当前不会把 Aerie 自动切到 general。** 只有显式 requested_mode=general 才选择该路线（Runtime `agent-core/src/intent-resolution/coding-intent-service.ts:1559`）；Aerie 当前请求校验只接受 auto/plan/build（`packages/runtime-client/src/types.ts:2717`）。既有 capability profile digest 回归断言也通过。general 的无 plan 完成门等变化不能外推到当前 Aerie coding Run。
- b8f2eec5 补 run.started 事实字段，06bce0f3 和 814ebe92 为测试补充；没有发现这三项另行改变 Aerie 默认执行路线的证据。

### 建议与发布条件

若这次共享 Runtime 升级目标是尽量保持 Aerie 体验，建议 Aerie 宿主在统一请求构造、身份签名之前显式设置：

```ts
text_guards: {
  incomplete_turn: true,
  language: true,
  fragmentary: true,
  empty_delivery_wording: true,
  conversation_collapse: true,
}
```

同时补 runtime-client 类型，覆盖 CLI/TUI/桥接等实际入口，不能只改 pack prompt 或一个 UI。它只能恢复主要文本干预，**不能完全还原** awaiting_children regex、耗尽终态及事实场景 env 语义；这些差异仍需验收。

另一条可接受的路线是 Aerie 明确接受默认关，但应先跑自有 pack 的 harness 评测。至少覆盖纯进度/未来承诺、占位回答、语言错配、碎句、Build greeting、真实/虚构子任务、守卫耗尽，以及实际编辑/测试/交付效果与 completed/partial 是否一致。记录模型/配置/样本数、任务成功率、错误 completed、token 与延迟。

这两条是兼容性选择，不是本评审替用户决定新默认。本次只跑了 Runtime 离线测试，**没有完成真实模型下的 Aerie pack 质量回归**。共享 Runtime 在推送/升级前需要其中一条明确的兼容决定与对应验证；仅凭现有静态 profile 和 schema 测试不能放行“零影响”。

## 三、设计符合度、偏离与建议修改项

### 已落实且值得保留

- 文本守卫默认全关，包括 empty-delivery wording；Runtime 仅认 submit 顶层白名单中严格 true 的值。VoxLoom 从受信 installation 配置派生，chat 无 installation 不自行打开；未发现模型可通过普通 tool 参数自行开启的路径。Runtime `agent-core/src/rpc-server/run-submission.ts:491`；VoxLoom `src/runtime/runtime-host.ts:2449`。不要把 Aerie 兼容配置扩大为 VoxLoom 全局默认开启。
- general 由宿主明确选择，通用完成与计划耦合已经切开；没有改用另一套 document loop。coding-pipeline 继续原路线，属于合理隔离。
- 并行 claim 在 writer transaction 中做 lane 判定；写 lane 依据 execution_mode，running/cancelling 计入占用，读可并行。plan CAS 对并行冲突返回 typed plan_conflict，基本方向符合设计；冲突后的重绑存在 M12 的跨进程缺口。
- memory retrieval 最终渲染预算、到期清理、原 memory freeze/recheck 和 Runtime execution snapshot 各自保留，比合并成一个万能 snapshot 更符合职责划分。
- personal-memory 默认关闭是合理分阶段交付；个人敏感/偏好本来就是个人记忆的用途，不能照搬群的个人信息拒绝规则。默认关闭能缩小当前影响面，不能让 M2–M5 变成已验收能力。

### S1：ContextManifest 已约束一部分组装，但不是设计描述的完整契约

`src/runtime/runtime-host.ts:1289` 确实校验调用者 instructions 与命名 blocks 一致，`:2418` 从最终块排序派生真正 submit 的 instructions，digest 也对应这份列表。因此说“完全没有校验”不准确。

但边界仍明显：

- 无 instructionBlocks 或空列表直接跳过；routine/private task 等未全面接入命名来源契约。
- “稳定前缀”还只是名称分类：`src/domain.ts:632` 将 conversation_identity 放在 prefix，而真实 dispatcher 的该块包含当前 sender。成员变化会改变 prefixDigest。稳定前缀测试使用固定身份文本，不能证明真实群消息具有相同前缀；建议把确实随 Run 变化的块归入 suffix，并用真实组装结果验收缓存稳定性。
- manifest 仍是一次 host submit 的记录，不是每次 provider request 的关联清单；缺少输入/目标 revision、provider request 关联、记忆 entry id/revision/audience、技能版本和授权引用。`src/domain.ts:665` 的 memory 只有 profile/retrieval 计数，未区分 group/personal。
- `src/runtime/runtime-host.ts:2468`、`:2543` 的记录失败全部吞掉；`src/storage/registry.ts:8329` 按 inbox upsert 覆盖重试记录，没有不可变请求版本或比对前次 manifest 的检查。

建议明确当前是“命名 blocks 的发送一致性 + submit 关联记录”，不要把它写成完整 S5a 验收。保留三种冻结的各自职责，补稳定请求 identity/版本、来源引用及恢复验证；记录失败至少有不含正文的诊断，不能完全不可见。此处未证明现有 execution snapshot 被破坏，也不要求把所有观测写失败都变成执行失败。

### S2：4/1/8 的实现有兼容性缩窄，应显式记录

4 的 session ceiling 与同 asker 限制存在，M8 修完才能满足1的顺序语义。8 当前只是并行 session 的默认 admission 上限，并不是整个进程所有 session 的总上限；混合 single/parallel sessions 可超过8。实现注释有意保留旧宿主兼容，理由成立，但这与 D3 的“Runtime 进程全局8”并不完全一致。建议写明兼容范围；若要严格执行 D3，需要修 M10 后明确配置覆盖所有 session，并测试 mixed sessions。不要为实现文档上的8而悄悄改变 Aerie 默认部署。

### S3：迁移 DDL 基本清晰，开关回退不等于旧二进制/旧数据可回滚

registry `src/storage/registry.ts:3327` 顺序升级75 text_guards、76 manifests、77 question bindings、78 session concurrency；workspace 26 在 `src/workspaces/memory-schema.ts:386` 添加来源字段，已有短码/记忆 schema 升级路径继续使用。已有测试覆盖74/75升级和记忆升级/失败事务，未发现该 DDL 序列本身的确定错误。

但旧版本会拒绝较新 schema（registry `:2141`，workspace `src/workspaces/workspace-store.ts:1038`）。部署回退需要版本化备份/恢复或明确的受支持二进制组合，不能直接切旧 binary。备份恢复也必须防止复活备份后才 forget 的内容。群 key 回退与个人 store 回退另有 M4/M6 的确定错误，不能由“DDL 是 additive”推导通过。

### S4：观测改善了守卫原因，但有效 profile 与并发排队诊断仍有缺口

`src/telemetry/normalize.ts:89` 的 key/kind allowlist 将 retry/discard/completion 原因和数字保留下来，未把 ContextManifest digest、正文、artifact handle 放入分析遥测；这一方向正确。trace 的 known-secret literal mask、凭据键和常见格式遮罩及长度限制见 `src/trace/run-trace.ts:45`，相关测试通过。本次未发现新增的确定 token 泄漏；不能据此保证任意自由文本密钥都能被 regex 识别。

建议补充：

- `src/trace/run-trace.ts:189` 的 run.started 特殊分支只留下 model/harness/algorithm，丢掉新增 effective profile/mode/tool exposure/memory bytes；详细 trace 与分析遥测看到的信息不同，应保留安全事实字段。
- 并发事件实际名为 run_queued（见 Runtime `agent-core/src/rpc-server/session-parallel-e2e.test.ts:211`），分析 allowlist 不接收它，虽可能保留空 envelope，却没有排队 reason/queued_behind 数据；计划承认 run_lane_released 未实现。补从 enqueue 到释放/继续的关联、global-cap 与 same-asker 等等待原因及 plan_conflict。
- 故障与缺字段要有显式 unknown/missing，不以静默 catch 当作观测成功。普通请求者文本、intent 摘要、授权 secret 不应为补诊断而进入分析面；需要正文的受权 trace 继续独立。

### S5：实施计划状态需要更新

计划同时保留“群合并未完成”“个人 scope 未做”“S5a 等 S4.3”等旧结论，又在第二程序标已提交。建议收敛成当前状态，区分“代码已提交”“离线测试通过”“硬门槛通过”“待用户决定”。M11 的实际自动注入行为和本次负向复现尤其不能继续写作“未实现/硬门槛已验收”。

## 四、测试覆盖与放行标准

既有测试包含真实 Runtime 并行和 A/B 问答，不能概括为全是假测试。但不少“硬门槛”测试验证的是宿主参数、mock 返回值或 manifest 没有某字符串，未证明模型收到的完整上下文及真实工具权限隔离；正常通过并不覆盖故障窗口。

必须在上述修正后补的验证：

| 边界 | 完成标准 |
|---|---|
| 问题归属 | 正常、绑定失败、崩溃恢复、绑定前 B 到达、迁移及双向回滚，B 均不能回复 A；A 能恢复继续 |
| 群/私人隔离 | 真实请求包含不同授权与私人材料，检查最终 provider 输入和工具调用；A 的 grant/artifact 不能由 B 使用，不仅是两份 manifest 不含名字 |
| 个人 forget | 旧 Run 完成、用户答复续跑、入队恢复、DM 原文/回执、Dream、feature 开关和重启后，已忘内容不再注入或自动学习 |
| 个人身份 | 同 DM 账号解绑/改绑、两个账号同日同 epoch、同人跨 agent，Runtime scope/store 都符合 account × agent 隔离 |
| 并发与恢复 | read/read、read/write、write/write；同 asker 解析逆序；global cap 自动唤醒；取消中持 lane；死 executor/unknown_outcome 不重复副作用 |
| plan CAS | 两个真实 Run 冲突，有明确冲突结果；模型获知当前版本后显式重试；恢复不丢已提交修改，也不悄悄以新 base 接受旧编辑 |
| compaction | 任意兄弟非终态均不写公开 checkpoint；写失败不丢输入；静止后可继续，强制压缩+重启保留未决事项和消费序号 |
| 迁移/回滚 | registry74→78、workspace24/25→26、受支持旧 binary 恢复；未决问题/工具不失联、不双执行，已忘内容不复活 |
| 守卫与 Aerie | installation A 开、B/DM 关；群 self_task 保持发起群配置；伪 metadata 无效；Aerie 按选定兼容方案做自有 pack 的完成质量回放 |

Runtime 新并发三文件目前没有完整覆盖真实 grant/artifact、跨 Run steer/client-input 和 unknown_outcome 恢复的不重放。06bce0f3 的 checkpoint 测试覆盖单 Run 快照写失败和恢复边界，有价值，但不能替代多 Run 隔离与迁移验收。安全要求的期望应是零越权、零私人泄漏、零已忘内容再注入和零重复副作用，而不是“没观察到异常日志”。

## 五、本次验证记录与限制

已运行并读取结果：

- VoxLoom 六文件：run-context-manifest、group-session-merge、personal-memory-store/wiring/dm、memory-m3-policy：**122 pass / 0 fail**。
- session-merge-preconditions 与 installation-text-guards：本地服务需沙箱外执行，最终 **8 pass / 0 fail**。
- memory-m3-flows、memory-m4-profile/snapshot/upgrade、run-trace：同样在允许本地监听的环境重跑，最终 **49 pass / 0 fail**。沙箱内 scope 服务启动失败的结果没有当作产品缺陷。
- Runtime text guards、blank delivery、host-selected-general、三组 parallel 测试：**37 pass / 0 fail**；checkpoint-failure、incomplete-turn、tool-protocol、capability-profiles、host-selected-build 五文件：**83 pass / 0 fail**。
- 临时安全期望测试：个人 forget/DM副本/迁移回退/Dream identity **4 fail**，问题绑定故障 **1 fail**，群 key 回滚 **1 fail**，分别对应 M1–M6；失败用于暴露缺陷，没有加入或修改仓库测试。
- Runtime 临时脚本验证 same-asker 越序、global-cap 无唤醒及跨进程 plan CAS 隐藏重绑/覆盖；compaction 临时测试 **1 pass**，断言的是不应成功的 checkpoint 确实写入。
- `bun run typecheck:server` **失败**：`tests/run-events-projection.test.ts:105` 的 string | undefined 传给 toContain。该行在基线已存在，本范围改的是同文件较前面的 discard 测试，未将它归因于本轮实现；但当前 HEAD 不能宣称 server typecheck 通过。

没有运行全量 bun test、编译/compiled smoke、真实渠道生产回放或在线模型 Aerie harness 评测；未把这些未执行检查写成通过。临时复现与日志保留在 /tmp 供本次排查，正式回归应进入对应仓库，不能依赖 /tmp 文件长期存在。
