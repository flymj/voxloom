# VoxLoom 长期记忆架构评审与开源选项

日期：2026-10-08。**状态：架构评审与实施建议；本轮未实施个人记忆或迁移。**

源码审查基线：VoxLoom `e1494c3dca354e6d07412e009f7117b5b792f1d6`，Aerie `4a350b0c44b983347692cc73619652a6b4762632`，Flyclaw Runtime `c2b49899d5089e51d9558e2d14710020f0fc5798`。本评审不把同期个人知识库接线视为长期记忆实现。代码结论来自源码和既有测试审阅；本次没有运行产品、重启服务、安装候选系统或做真实账号实验。开源材料由本次调研于上述日期核对，链接中的 `main` 和在线文档会变化。

## 判断

VoxLoom 已有持久的记忆生命周期，但主要服务于旧的 installation 会话链路。新的通用私人任务已有可恢复的会话历史，尚未接通个人长期记忆的收集、提炼、检索、Dream、遗忘闭环。知识库 MCP 接通不会自动补齐这个闭环。

建议继续由 VoxLoom 持有记忆身份、可见范围、来源和生命周期，Runtime 负责执行并通过受控端口访问。独立记忆应能跨任务、进程重启与 Agent 修订存在；这不要求新增微服务。优先复用现有 lifecycle、ledger 和公开的 Runtime `memoryPort`，而不是直接打开默认 native memory。

## 当前能力与边界

| 路径 | 已有行为 | 限制与证据 |
|---|---|---|
| 旧 installation 记忆 | 每个 installation/workspace 持久化候选、词项、来源、审计、墓碑及 Dream 账本；同一 Agent 安装到两个群，记忆分开。 | Agent 重绑保留 installation/workspace，但递增 binding epoch、作废旧 session/grant。见 [workspace-manager](../../../src/workspaces/workspace-manager.ts)、[memory-schema](../../../src/workspaces/memory-schema.ts)、[registry](../../../src/storage/registry.ts)。 |
| 收集与前台使用 | observer、已完成问答、显式记忆命令及 Agent 工具产生候选；确认群档案常驻，相关条目走本地词法检索。 | 自动检索由 `isKnowledgeQuestion` 启发式触发；常驻档案预算为 2,000 字符。见 [dispatcher](../../../src/dispatch/dispatcher.ts)、[intent](../../../src/knowledge/intent.ts)、[memory-profile](../../../src/knowledge/memory-profile.ts)。 |
| Dream | scheduler 每 30 秒检查 active installations；配置当地每日时间后运行，按 transcript cursor 分段。 | 默认未配置就不运行。模型输出先持久化，再事务提交条目、chunk、cursor、journal；失败段不被越过，forget epoch 拒绝迟到输出。见 [scheduler](../../../src/dream/dream-scheduler.ts)、[service](../../../src/dream/dream-service.ts)、[ledger](../../../src/workspaces/dream-ledger.ts)。 |
| 新 `private_task` | 在旧 transcript、记忆命令、observer、记忆注入之前转出，保护私人任务不进入共享群学习路径。 | 没有旧 installation 的 `group_memory` grant 或 `ForegroundMemoryPort`；Dream 也没有读取这些私人任务结果。见 [private-task-intake](../../../src/dispatch/private-task-intake.ts)、[agent-run](../../../src/accounts/personal-tools/agent-run.ts)、[隔离测试](../../../tests/private-task-intake.test.ts)。 |
| 新私人会话历史 | 渠道按发起人、Agent owner/id、connection scope、conversation 取得稳定 session key；executor 保持对应 workspace/session，并持久化映射。 | 无 key 才按 run 分配；因此不能说私人任务全是一次性上下文。但历史连续性不等于独立的长期记忆生命周期。见 [channel-ledger](../../../src/accounts/personal-tools/channel-ledger.ts)、[executor-main](../../../src/executor/executor-main.ts)、[session-store](../../../src/executor/session-store.ts)。 |

迁移时应保留以下已有语义：

- **不把当前单聊记忆误称为跨会话个人记忆。** 自由文本条目目前只允许 `scope=group`，单聊也用它表示本会话。群拒绝 member 自由文本和 preference；按 actor 隔离的成员设置只支持固定的 `reply_language`。[生命周期](../../../src/knowledge/memory-lifecycle.ts)、[策略](../../../src/knowledge/memory-policy.ts)。
- **自动提炼不直接成为群事实。** observer/Q&A 为 pending；有多成员证据的 Dream fact 可成为有期限的 observation，仅供检索。convention 和单成员事实待 steward 确认；`group_memory.propose` 始终先 pending。[动态服务](../../../src/knowledge/dynamic-service.ts)、[group-memory-tool](../../../src/knowledge/group-memory-tool.ts)。
- **临时与确认条目不同。** confirmed 条目无自动期限；未确认条目/观察按最早来源到期，缺来源时 30 天；VoxLoom 消息与 Dream 摘要保留 30 天。这不是 Runtime 全部历史的 TTL 保证。[生命周期](../../../src/knowledge/memory-lifecycle.ts)、[workspace-store](../../../src/workspaces/workspace-store.ts)、[运营说明](../../operators/group-memory.md)。
- **遗忘包含再学习与迟到结果控制。** 擦除记忆正文及索引、留下无明文墓碑、排除来源消息再学习、提高 forget epoch，并使受影响 session 不再复用。原始人类聊天、已发送外部消息、Runtime 历史和备份不因此获得即时完全物理擦除保证。[生命周期](../../../src/knowledge/memory-lifecycle.ts)、[冻结注入与会话检查](../../../src/knowledge/memory-profile.ts)、[遗忘边界](../../operators/group-memory.md)。
- **身份和披露由宿主决定。** memory 工具重查 grant、active installation、binding epoch、Agent 绑定，模型不能伪造 sender。私人渠道已有会话级个人数据标记和群发送限制，新记忆须沿用该边界。[group-memory-tool](../../../src/knowledge/group-memory-tool.ts)、[channel-coordinator](../../../src/accounts/personal-tools/channel-coordinator.ts)。

## 两个已确认的 P2 缺陷

这里的“确认”指源码路径已核实；本次未运行缺陷复现测试，修复仍需先补失败测试。

### P2：最终注入绕过检索字符预算

`KnowledgeRetriever` 将总摘录限制为 6,000 字符，但 dispatcher 只留下命中 ID，随后重新读取完整条目；`renderMemorySections` 再拼接完整正文，单条可达 64,000 字符。`group_memory.recall` 也返回完整 entry，无 query 时最多十条。因此上游检索预算不能约束实际模型上下文或工具响应大小。

证据：[retriever 的裁剪](../../../src/knowledge/retriever.ts)、[dispatcher 的 hit ID → 完整条目路径](../../../src/dispatch/dispatcher.ts)、[最终渲染](../../../src/knowledge/memory-profile.ts)、[recall 响应](../../../src/knowledge/group-memory-tool.ts)。

建议在最终注入与工具响应边界统一预算或分页；frozen manifest 应记录实际供给的内容版本与范围。验收覆盖超长单条、多条累计、工具无 query、截断后引用及遗忘追踪，不能只验证 retriever 返回值。

### P2：active observation 到期后隐藏，但正文清理遗漏

`expireUnconfirmed` 只选择 `status='pending'`，遗漏已经 active 的 observation/legacy_auto。读时过滤使它们不可见，但正文和词项仍保留；自动精确去重又扫描全部 `status<>'forgotten'` 正文，使过期观察继续阻止新证据重新学到相同内容。

证据：[expireUnconfirmed、listVisible 与自动去重](../../../src/knowledge/memory-lifecycle.ts)；[现有到期测试](../../../tests/memory-m2-visibility.test.ts)分别验证 active 不可见与 pending 清理，缺少 active observation 正文清理覆盖。

建议明确所有到期且非 confirmed 的状态组合，清除正文、来源与索引；继续保持“自然到期不写墓碑、未来允许重新学习”。验收必须读持久层，并证明同内容可由新证据再次进入生命周期。

## 建议的独立记忆方向

以下为待评审设计约束，不是已完成接线：

1. **稳定 MemoryScope。** personal 归属可信任务发起人，可再按稳定 AgentRef 分区；group 归属 installation。Agent revision 记录来源与执行版本，不充当每次重置的存储身份。同一 Agent 服务不同人不能合并私人记忆；Agent owner 不能代替 caller。跨 Agent 或个人/群共享必须有显式宿主授权。
2. **一个生命周期，两种治理。** 复用候选、来源、确认、退役/替代、遗忘、审计和 epoch 机制；个人确认者与群 steward 分别由宿主确定。私人任务消息不回填共享群 transcript；新增个人学习输入与独立 cursor/ledger。
3. **先检索/提议，再有界注入。** 宿主生成 scope 和来源身份，Runtime 通过受控 read/propose 接口使用；记忆文本始终是数据，不能成为权限或系统指令。读取须保留实际投喂版本和来源依赖。
4. **学习输入携带披露范围。** 来自个人 CLI、私有 KB 的事实不能因任务入口在群里就进入群记忆。候选及派生摘要应携带宿主生成的来源授权/可见范围；源撤权后重新评估读取和派生输出。如何处理已确认的派生事实需在设计中确定，不能假定删除原文已清除所有副本。
5. **Dream 从增量提炼扩展为可审阅整理。** 现有 Dream 读取新 transcript，自动去重主要为规范化正文精确相等，不等同于语义合并/冲突解决。后续可输出新观察、冲突、替代建议、退役建议；保留来源与 revision，经现有操作提议确认，不让模型直接覆盖 confirmed 条目。[Dream](../../../src/dream/dream-service.ts)、[memory-actions](../../../src/knowledge/memory-actions.ts)。

最低验收矩阵：同人跨任务与重启连续；不同人共用 Agent 隔离；个人→群不自动传播；Agent/来源撤权；遗忘后旧 run、Dream、重试与队列回放均不能重新注入或学习；预算在最终内容边界成立。

## Runtime / Aerie 复用点

VoxLoom 当前显式设置并验证 `experience: "none"`、`memoryTools: "disabled"`，所以 Runtime 默认记忆和 Experience 不能算作 VoxLoom 已接通的能力。[RuntimeHost](../../../src/runtime/runtime-host.ts)、[隔离回归](../../../tests/memory-runtime-isolation.test.ts)。

[2026-09-27 评估](2026-09-27-runtime-memory-adaptation-assessment.md)中“public in-process 没有 memory provider 注入端口”的判断对当前 Runtime 已过期：现在存在宿主注入的 `memoryPort`，且不能与 `memoryTools: "disabled"` 同时配置。它是适配入口，**不是切换开关即可获得产品记忆**。默认 control facade 仍组合 session/workspace/profile/principal，不理解 VoxLoom 的 caller、installation、steward、可见范围和 forget epoch。

源证据（上述 Runtime 基线）：[`in-process/index.ts`](../../../../flyclaw-runtime/agent-core/src/in-process/index.ts)、[`memory-port/control-facade.ts`](../../../../flyclaw-runtime/agent-core/src/memory-port/control-facade.ts)。Runtime 仓库是 VoxLoom 主 checkout 的相邻项目；单独分发本仓库时这些链接可能不可用。

建议做小型真实 Runtime 合约验证：注入由 VoxLoom lifecycle 支撑的受限 `memoryPort`，核对原生工具目录、scope 解析、读/提议/遗忘、缺能力报错、重启和迟到结果；保留 Experience 禁用。按验证结果选择适配方式，不修改 Runtime 私有状态来伪造隔离。

Aerie 的 memory 命令有 session/workspace/profile/principal 等 scope，但不能自动继承 VoxLoom 群治理；CLI 虽提供 consolidate，当前 canonical Runtime handler 返回 unsupported，不能把它当作 Dream 整合能力。[Runtime memory-review handler](../../../../flyclaw-runtime/agent-core/src/rpc-server/memory-review.ts)。Aerie 的工程经验应保留在工程任务语境；KnowLoom 继续负责显式 KB 内容及检索。

## 开源候选：调研结果，不是选型决定

所有候选的 bank/group/user 等 ID 都只是分区键，必须由 VoxLoom 从可信身份派生和授权。已查材料没有证明任一候选可直接替代 VoxLoom 完整的群授权、确认、遗忘与防再学习协议。

| 候选 / OSS 许可 | 适合承担什么 | 当前能力与重要限制 | 官方证据 |
|---|---|---|---|
| **Hindsight / MIT** | 首选可选外部试验：检索、证据观察、后台综合 | retain/recall/reflect、banks、TypeScript client；Python 服务与 PostgreSQL/pgvector，npm wrapper 仍启动独立 daemon。默认 API-key tenant 扩展共用 `public` schema，严格隔离需宿主控制/扩展。mental-model `is_stale` 不观察删除，必须另验派生页、历史与在途任务的失效。 | [仓库与许可](https://github.com/vectorize-io/hindsight)、[observations](https://hindsight.vectorize.io/developer/observations)、[mental models](https://hindsight.vectorize.io/developer/mental-models)、[tenant extensions](https://hindsight.vectorize.io/developer/extensions)、[删除失效边界](https://hindsight.vectorize.io/api-reference)、[Node daemon](https://hindsight.vectorize.io/sdks/hindsight-all-npm) |
| **Graphiti / Apache-2.0** | 时间关系、多跳问题明确出现后，作为图检索索引 | Python + 图数据库；episode/entity/edge、事实有效期、`group_id`、community 摘要。不是 Zep 托管产品；时间上的 supersede 不是擦除。所查 `remove_episode` 没有重建所有存活实体/community 摘要。 | [仓库与许可](https://github.com/getzep/graphiti)、[namespace 授权](https://help.getzep.com/graphiti/core-concepts/graph-namespacing)、[communities](https://help.getzep.com/graphiti/core-concepts/communities)、[remove_episode 源码](https://raw.githubusercontent.com/getzep/graphiti/main/graphiti_core/graphiti.py) |
| **Mem0 OSS / Apache-2.0** | 较轻的 TypeScript 提取/检索适配候选 | 当前 OSS 文档为 ADD-only、实体混合检索，已移除 graph store；Dream/Decay/Temporal 等为 Platform 能力。Node 默认向量存储为内存，持久化须配置；Bun 编译兼容未测。Python `_delete_memory` 在 history 保留 `prev_value`，不能当作不可逆擦除；此结论不外推到全部 TS/托管路径。 | [仓库与许可](https://github.com/mem0ai/mem0)、[Node OSS](https://docs.mem0.ai/open-source/node-quickstart)、[当前迁移说明](https://docs.mem0.ai/migration/oss-v2-to-v3)、[Platform 对照](https://docs.mem0.ai/platform/platform-vs-oss)、[删除源码](https://raw.githubusercontent.com/mem0ai/mem0/main/mem0/memory/main.py) |
| **Letta Code / Apache-2.0** | 持续 Agent 身份、MemFS 与 dreaming 的设计参考 | 当前活跃路线为 stateful agent harness，采用 per-agent Git MemFS、后台 dreaming、local/App Server。集成会引入另一套执行器。共享 memory repo 的当前文档要求 cloud agents；Git 删除文件不等于删除历史内容。 | [旧仓库迁移指向](https://github.com/letta-ai/letta)、[当前仓库与许可](https://github.com/letta-ai/letta-code)、[self-hosting](https://docs.letta.com/self-hosting)、[MemFS](https://docs.letta.com/concepts/memfs)、[dreaming](https://docs.letta.com/configuration/memory)、[共享范围](https://docs.letta.com/concepts/shared-memory) |

不采用厂商总榜决定选型。若单一可执行文件是硬约束，扩展现有 store 通常比新增 Python/数据库运维更贴合当前架构；若接受独立服务，先以 Hindsight 做旁路对照。Graphiti 以实际关系/时间检索需求为前提；Mem0 OSS 不替代 Dream；Letta Code 不作为默认可插拔存储。

## 后续切片建议

| 顺序 | 切片 | 完成证据 |
|---|---|---|
| 1 | 修复两项 P2，保持现有生命周期语义 | 失败→通过回归覆盖最终内容预算、active observation 擦除、自然到期后重新学习。 |
| 2 | 明确 personal/group MemoryScope、来源披露和遗忘契约；验证 Runtime `memoryPort` | 使用合成数据证明原生工具实际运行、身份不能由模型改写、无 principal/profile 越界；保留当前 Experience 隔离。 |
| 3 | 接通私人任务的长期记忆闭环 | 新增个人输入/候选/检索/确认/遗忘，重启及同人跨任务有效；不同人同 Agent 隔离，群消息不获得私人内容。 |
| 4 | 独立个人 Dream 与群 Dream 整理 | 独立 cursor/ledger、幂等重试、并发/迟到结果 fence；冲突与替代先提议，confirmed 不被自动覆盖。 |
| 5 | 可选外部引擎旁路评估 | Hindsight 对照当前 retrieval/Dream 和简单检索基线；测中英文召回、时变冲突、来源引用、泄漏、延迟和成本。未通过不替换用户路径。 |

外部试验最关键的门槛是遗忘：检查原始事实、观察、档案/页面、历史、缓存与续跑 session，随后让旧提炼任务完成，再重启并回放队列；不允许旧内容再次进入获准的模型输入。没有这组证据，只能称为功能演示。
