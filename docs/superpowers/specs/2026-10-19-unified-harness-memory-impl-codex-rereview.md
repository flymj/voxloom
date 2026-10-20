**修改后推送。**

复审范围仅限指定的三个提交区间。原问题多数已有实质修正，但仍有个人数据回群、forget 后重新注入、迁移窗口复活，以及 waiter 生命周期等缺口，当前不能直接放行。

全程只读仓库，未修改仓库文件、未提交、未推送；补充脚本及基线快照仅写入 `/tmp`。

**必须修的剩余项**

1. **P1：群 KB 豁免可能让同时使用的个人记忆随答案回群。**

   `groupAuthorized` 对本次 KB 访问的判定基本正确，但没有覆盖其他私人来源。[service.ts:1606](/workspace/fly-family/voxloom/src/accounts/personal-tools/service.ts:1606) 会把个人记忆注入群 self-task，而 [service.ts:1373](/workspace/fly-family/voxloom/src/accounts/personal-tools/service.ts:1373) 的 `usedPersonalData` 只统计已释放的个人工具操作。此时 [channel-coordinator.ts:1323](/workspace/fly-family/voxloom/src/accounts/personal-tools/channel-coordinator.ts:1323) 豁免 KB fence，个人记忆也没有独立的隐私标记。

   真实 Service、RuntimeHost、Coordinator、ledger 的边界复现结果：

   ```text
   secretInProvider=true
   usedPersonalData=false
   result target=conversation audience=conversation
   body=PRIVATE-MEMORY-SECRET-123
   ```

   同一场景使用旧保护调用，完整结果转给发起人，群内仅显示安全状态。测试为 **1 pass / 1 fail**：[复现脚本](/tmp/voxloom-review-group-personal-leak.test.ts:132)。脚本手动调用 KB 保护回调，未完成真实 KB 上游调用全链路。

   必须在个人记忆等私人上下文进入模型前独立、持久化标记；群 KB 豁免只能豁免该 KB 来源。

2. **P1，M3：查看个人记忆生成的另一条回执，forget 后仍进入上下文。**

   流程为：`记住：我喜欢简短回复` → `查看个人记忆` → forget → 下一轮。个人 profile 已空，但 `recent_conversation` 仍包含“你目前有 1 条个人记忆……我喜欢简短回复”。

   [memory-lifecycle.ts:1203](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:1203) 删除个人侧引用回执，却未持久化它的跨 store 排除关联；[memory-lifecycle.ts:423](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:423) 又只能从尚存消息反查 inbox/run，所以 installation 副本留下。

   [补充复现](/tmp/voxloom-review-personal-dm-extra.test.ts:189)：**0 pass / 1 fail**。必须覆盖全部派生回执，保留删除后仍可使用的关联排除记录。

3. **P1，M4：迁移尚不具备跨两库的中断、并发 forget 安全性。**

   [personal-memory.ts:184](/workspace/fly-family/voxloom/src/knowledge/personal-memory.ts:184) 依次导出、导入目标、封存源，存在两个已复现窗口：

   - 目标导入提交后、源封存前异常；随后目标 forget。传播因源尚无封存标记而被 [memory-lifecycle.ts:638](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:638) 跳过。重开源库仍为 `active`，回滚可见。
   - 源行导出后，独立 Bun 子进程正常 forget 源；迁移继续，把导出的旧行导入目标。最终 `source=forgotten / target=active`。

   [迁移复现](/tmp/voxloom-review-personal-migration-extra.test.ts:10)：**0 pass / 2 fail**。没有直接篡改数据库；分别通过边界异常和真实跨进程 forget 安排窗口。

   另外，传播失败重放测试显式再次调用迁移，但生产 [dispatcher.ts:2735](/workspace/fly-family/voxloom/src/dispatch/dispatcher.ts:2735) 在 marker 已存在时跳过迁移，不能视为已具备自动重放保证。

4. **M1：绑定表仍能覆盖 Run 权威，也能放行无 asker 的共享 Run。**

   [runtime-host.ts:1199](/workspace/fly-family/voxloom/src/runtime/runtime-host.ts:1199) 实际使用：

   ```ts
   binding?.askerSubjectId ?? runAsker
   ```

   这与本轮声明的“Run 为权威、绑定仅索引”相反。冲突绑定可使其他 asker 匹配；无 asker 的 shared Run 只要有旧绑定，也会返回 `bound_to_sender`。

   [补充复现](/tmp/voxloom-review-binding-authority.test.ts:75)：**0 pass / 2 fail**。其中绑定由测试构造，尚未找到当前正常宿主自行生成冲突绑定的路径，因此不宣称普通新请求已经发生跨人成员续跑。但这两种数据形状仍违反本轮明确契约，必须修正。

5. **P2，M10：单 lane 新注册的 retry 会在关闭、重开后访问旧 SQLite。**

   [run-advance.ts:2145](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts:2145) 的 timer 捕获旧 `deps.store`，quiesce 未取消 timer 或清除对应 waiter。重新开放同一 dataDir 后，旧 callback 访问已关闭数据库，产生未处理 `RangeError`。

   同一[最小脚本](/tmp/runtime-closed-waiter-review.ts)：

   ```text
   4665b6c4：exit 0
   445b1f87：exit 1，Cannot use a closed database
   ```

   旧 timer 原已存在，本轮新增的单 lane 注册路径使该场景成为新增回归。必须清理 waiter/timer，并防止旧实例在 reopen 后继续调度。

6. **P2，M11：开关同时改变了显式 recall。**

   [retriever.ts:97](/workspace/fly-family/voxloom/src/knowledge/retriever.ts:97) 的过滤作用于所有 retriever 使用者。[group-memory-tool.ts:187](/workspace/fly-family/voxloom/src/knowledge/group-memory-tool.ts:187) 的显式 `recall(query)` 没有指定 `unconfirmed: "include"`。

   关闭自动观察检索时，同一 active observation：无 query 的 recall 返回一条，带 query 返回空。[复现脚本](/tmp/re-review-m11-recall.test.ts:5)：**0 pass / 1 fail**。应将自动注入策略与显式查询策略分开。

7. **P2，M7：扩展词表会新增误拒普通个人记忆。**

   普通事实：

   ```text
   You can find the incident report in the public wiki.
   ```

   在基线 personal `explicit_remember` 中为 `active/confirmed`，当前因新增 `you can` 被直接 `reject/permission`。对应 [memory-policy.ts:80](/workspace/fly-family/voxloom/src/knowledge/memory-policy.ts:80)、[memory-policy.ts:203](/workspace/fly-family/voxloom/src/knowledge/memory-policy.ts:203)。

   因而“误判只需人工确认”的注释不准确，个人显式记忆会直接被拒绝。应保留授权反例的拦截，同时避免将普通资料导航表述等同授权。

8. **S4：投影器已修改，真实事件链路尚未补齐。**

   - 真正的 [coding-adapter.ts:809](/workspace/fly-family/flyclaw-runtime/agent-core/src/agent-run/harness/coding-adapter.ts:809) 尚未在 `run.started` 发出 `domain/execution_mode/access_mode/text_guards`；新增测试手工提供了这些字段。
   - `run_queued` 仍由 [run-advance.ts:2411](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts:2411) 发向内部 monitor。该 sink [默认为空](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts:540)，不是 VoxLoom 跟随的 public journal。给 sanitizer 增加 allowlist 尚不能让真实排队事件进入分析遥测。

   必须补生产事件来源及采集接线，再用真实事件验证。

**逐项核对**

“是”仅表示本轮对应修正成立，不代表原评审全部验收矩阵均已完成。

| 项 | 判定 | 代码与测试覆盖 |
|---|---|---|
| M1 | **否** | 原绑定写失败漏洞已修；[正式测试:143](/workspace/fly-family/voxloom/tests/group-session-merge-runtime.test.ts:143) 覆盖失败，`:171` 覆盖缺绑定和重启，`:200` 覆盖无绑定、无 asker。未覆盖上述绑定优先及无 asker 带旧绑定缺口。 |
| M2 | **是** | [service.ts:1612](/workspace/fly-family/voxloom/src/accounts/personal-tools/service.ts:1612) 冻结 epoch，`:1656` 比较后以未知 epoch 保留迟到答案、跳过学习。正式 wiring 测试及原 `/tmp` 复现通过。 |
| M3 | **否** | [dispatcher.ts:1467](/workspace/fly-family/voxloom/src/dispatch/dispatcher.ts:1467) 已对 recent/coding/unanswered 应用跨库排除；原复现通过。但“查看记忆”的另一 inbox 回执仍残留。 |
| M4 | **否** | [memory-lifecycle.ts:601](/workspace/fly-family/voxloom/src/knowledge/memory-lifecycle.ts:601) 正常封存、`:1126` 拒绝 restore 均成立；[测试:235](/workspace/fly-family/voxloom/tests/personal-memory-store.test.ts:235) 覆盖正常封存、传播、再次迁移重放。未覆盖两库中断及并发 forget 窗口。 |
| M5 | **是** | [dream-service.ts:189](/workspace/fly-family/voxloom/src/dream/dream-service.ts:189) 使用 account×agent identity；[scheduler:159](/workspace/fly-family/voxloom/src/dream/dream-scheduler.ts:159) 校验当前 owner。原真实 Dream identity 复现通过；改绑测试使用 resolver stub，未等同真实账号解绑全链路。 |
| M6 | **是** | [dispatcher.ts:1138](/workspace/fly-family/voxloom/src/dispatch/dispatcher.ts:1138) 对称查询 alternate key，命中后回原 session；原 rollback 脚本和正式测试通过。未证明审批、未结算工具跨 key 的完整回放。 |
| M7 | **否，未完整关闭** | 原中英授权反例、mixed sources 已修；[policy:156](/workspace/fly-family/voxloom/src/knowledge/memory-policy.ts:156) 禁止混合来源自动激活，“先…再”已删除。但新增 `you can` 误拒普通个人显式记忆。 |
| M8 | **是** | [run-store.ts:1117](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-store.ts:1117) 阻塞较早任意非终态；[run-advance.ts:2442](/workspace/fly-family/flyclaw-runtime/agent-core/src/rpc-server/run-advance.ts:2442) 解析后重新 pump。原脚本正确阻塞；正式逆序测试主要通过改状态和 pump 模拟。 |
| M9 | **是** | [checkpoint:95](/workspace/fly-family/flyclaw-runtime/agent-core/src/session-manager/session-compaction-checkpoint.ts:95) 使用统一非终态判定。原缺陷断言现在被正确拒绝，安全期望副本通过；未新增兄弟非终态与重启组合。 |
| M10 | **否** | 原单 lane cap 无唤醒场景已修；FIFO、同库不同 handle、取消占 slot、执行异常释放均有通过测试。但新增关闭生命周期错误阻塞放行。 |
| M11 | **否** | 自动注入默认关闭成立，[profile 测试:131](/workspace/fly-family/voxloom/tests/memory-m4-profile.test.ts:131) 验证开关。但显式 recall(query) 同时改变，不符合保留显式使用路径的边界。 |
| M12 | **是** | [session-plan.ts:161](/workspace/fly-family/flyclaw-runtime/agent-core/src/session-manager/session-plan.ts:161) 重读绑定版本，`:174` 构造对应 conflict。原跨进程脚本现在返回 Y/rev2，持久 base 同为2，原隐藏重绑问题已消除。 |
| S1 | **是，本轮范围内** | [domain.ts:638](/workspace/fly-family/voxloom/src/domain.ts:638) 将 sender 放到首个 suffix；[真实 dispatcher 组装测试:163](/workspace/fly-family/voxloom/tests/conversation-identity.test.ts:163) 两成员 prefix 相同。写失败在 [host:2564](/workspace/fly-family/voxloom/src/runtime/runtime-host.ts:2564) warn 并回调 trace。provider request 关联等仍属已知边界。 |
| S2 | **是，文档内容** | [设计 §14.4:467](/workspace/fly-family/voxloom/docs/superpowers/specs/2026-10-18-unified-harness-memory-design-final.md:467) 已明确默认8仅约束 parallel session、显式 env 约束全部 session。 |
| S3 | **是，文档内容** | [设计:470](/workspace/fly-family/voxloom/docs/superpowers/specs/2026-10-18-unified-harness-memory-design-final.md:470) 已说明旧 binary/schema 回滚与备份 forget 风险；但 M4 不能据此认定通过。 |
| S4 | **否** | [trace:187](/workspace/fly-family/voxloom/src/trace/run-trace.ts:187)、[normalize:132](/workspace/fly-family/voxloom/src/telemetry/normalize.ts:132) 的投影正确，真实 producer/采集链路未补齐。 |
| S5 | **否，尚有残留矛盾** | 当前状态表已改善，但[计划:66](/workspace/fly-family/voxloom/docs/superpowers/plans/2026-10-18-unified-harness-memory-implementation.md:66) 仍写“等 S4.3”，`:88` 仍保留旧 DM 排除描述，`:90` 仍笼统称两项暂定未实现。硬门槛状态也需依据本次失败更新。 |
| Aerie | **是，路线(a)接线成立** | [types.ts:393](/workspace/fly-family/aerie/packages/runtime-client/src/types.ts:393) 定义五守卫，`:414` 尊重显式覆盖，`:423` 统一组装，HTTP/in-process/client-input 均接入。真实模型 pack 质量及已列三项语义差异仍未验收。 |
| TS2769 基线 | **是** | [projection test:104](/workspace/fly-family/voxloom/tests/run-events-projection.test.ts:104) 元组类型已修；本次 `bun run typecheck:server` 通过。 |
| 知识库群体感 | **否，整体未通过** | readOnly Agent 的访客/成员路由测试成立；但新增个人记忆回群组合失败。通用 Agent 的注册成员仍为 self_task，不能外推成所有 KB Agent 均走同一 shared_read。 |

**指定回归风险的判断**

- **M1 无 asker 拒绝：** fail closed 的方向正确，会使部分旧共享 Run 无法自动答复；这是兼容代价，应提供明确诊断或受控恢复。当前带旧绑定时又会放行，策略尚不一致。
- **M4 retired：** 正常完成迁移后，封存确实不可 restore、不可再次迁移；关闭 feature 会隐藏这些源记忆。主要危险是封存前窗口及传播重试缺失，不能仅靠 retired 状态解决。
- **M7 词表：** 群自动沉淀误判通常降为 pending；个人显式记忆却可能直接 reject。上面的 `you can` 是已核实的新增退化；`token/only` 等部分宽泛匹配基线已有，不全部归因本轮。
- **M10 进程 waiter：** FIFO 唤醒有通过证据，但 waiter 生命周期未收口。不同数据库仍分别统计 cap，是既有范围限制，不能描述成跨数据库进程总 cap。
- **S1 缓存前缀：** 拆块解决了当前 sender 引起的前缀变化；测试证明组装文本稳定，没有测得实际 provider 缓存命中率，也不保证其他配置变化后仍相同。
- **registry 79：** [67→68:3278](/workspace/fly-family/voxloom/src/storage/registry.ts:3278) 的 `0→off` 修正成立；[79:3351](/workspace/fly-family/voxloom/src/storage/registry.ts:3351) 的 cutoff＋审计条件未发现正常 API 下误改明确 inherit 的确定路径。但 commit 时间不是部署时间：cutoff 后仍运行旧67并创建的 off 行，经过错误68迁移后会漏修。当前测试覆盖修旧 off、保留显式 inherit、新建 inherit，未消除这个歧义。
- **文档发布：** 设计最终稿和实施计划当前均为未跟踪文件 `??`。内容存在于工作区，不代表会随现有提交推送；应整理残留状态并纳入拟发布提交。

**本次验证记录**

| 验证 | 结果 |
|---|---|
| VoxLoom manifest、trace、telemetry、projection、身份、features、M11 profile，共9文件 | **85 pass / 0 fail** |
| VoxLoom dynamic knowledge、group-memory tool、snapshot、upgrade，共4文件 | **42 pass / 0 fail** |
| 个人记忆、DM、Dream，共6文件 | **47 pass / 0 fail** |
| 群归属、policy/flows、KB scope、web access及两个旧复现副本，共11文件 | **301 pass / 0 fail** |
| 真实群 Runtime 归属测试 | **5 pass / 0 fail** |
| 原个人记忆 `/tmp` 复现筛选 | **4 pass / 0 fail** |
| Runtime ordering/e2e/quiescence/plan-window/capabilities，共5文件 | **31 pass / 0 fail** |
| Runtime 补充 waiter 边界 | **3 pass / 0 fail** |
| Runtime 原 compaction 安全期望副本 | **1 pass / 0 fail** |
| Aerie runtime-client 全套 | **367 pass / 0 fail** |
| VoxLoom server typecheck、Runtime typecheck、verify:contracts | **通过；契约16 capabilities / 70 RPC** |

Runtime 另一个六文件组合当前为 **53 pass / 0 fail / 1 unhandled error，exit1**；同命令基线为 **60 pass / 0 fail**。旧 timer 在文件切换时触发关闭数据库异常，打断了其余7项，不能记作组合通过。日志：[当前](/tmp/runtime-rereview-related-exact.log)、[基线](/tmp/runtime-rereview-baseline-related.log)。

另一个含 personal-executor-routing 的批次有49项 deployment dependency `cli (invalid)` 环境错误，未计为通过，也未归因本轮。原 compaction 脚本断言“缺陷存在”，当前失败原因是正确拒绝；已运行反向安全断言确认修复。

未运行全量三仓测试、编译发布验证、真实渠道生产回放或在线 Aerie 模型质量评测；未将用户列出的已知环境失败算作本轮新增缺陷。以上必须项修复并补入正式回归后，再判断是否可以推送。