# Agent 记忆系统诊断与改进方向

日期：2026-11-04 · 状态：P0、P1 已实现；P2 已实现（P2-2 为只读适配器、未接入 RuntimeHost）（2026-11-04，见 `2026-11-04-memory-p1-p2-design.md`）· 基线：origin/main `ce69f052`
依据：对 `src/knowledge`、`src/dream`、`src/dispatch`、`src/accounts/personal-tools`、`src/runtime` 与 Runtime `agent-core/src/memory-port` 的代码阅读；前序文档 `2026-10-18-openclaw-hermes-voxloom-memory-deep-dive.md`、`2026-10-18-unified-harness-memory-design-final.md`（§5.3、§15）、`plans/2026-10-18-unified-harness-memory-implementation.md`（当前状态表）。

## 0. 一句话

记忆系统的**治理骨架**（候选 / 确认 / 撤回 / 遗忘纪元 / 冻结注入 / 墓碑 / 审计）是完整且审慎的，但在默认构建里它**几乎不产生可用的长期记忆**：个人线只有钉钉私聊里的「记住：」会进上下文，自动学到的观察默认不注入，Workbench 没有任何读写入口，Dream 默认不跑，个人库没有清理也没有遗忘；群线整体关闭。换句话说，今天用户感受到的"记忆"≈ 最近 8 条对话 + Runtime session 快照 + 知识库，而不是跨任务积累的人和事。改进的重点不是再加治理，而是**把已经建好的管道接通、换掉记忆单元、补上评估回路**。

## 1. 现状事实（默认构建：`personal-memory` 开，`group-memory` 与 `memory-observation-retrieval` 关）

### 1.1 两条线的真实可用面

| 入口 | 能写什么 | 能读到什么 | 证据 |
|---|---|---|---|
| 钉钉私聊（已绑定账号） | `记住：`→ 直接 confirmed/profile；每 5 轮或命中信号词 → 一条「问题+处理结果」候选（观察或 pending）；`沉淀一下`、`确认沉淀`、`撤销/恢复/取代记忆`、回复语言 | 档案（≤2000 字）每轮都在；检索只在"像提问"时做，且**默认排除观察**，只命中确认过的条目 | `dispatcher.ts:1060-1075,1483-1489,1919-1938`、`retriever.ts:97,103`、`memory-policy.ts:204-231` |
| Workbench / Web 私人任务 | 只有每 5 轮或信号词触发的自动候选；**没有** `记住`、没有工具、没有页面 | 同上；但档案只会来自同一 Agent 的钉钉私聊 | `service.ts:2482-2561`；plan「第二程序剩余」 |
| 钉钉群 | `group-memory` 关：observer、Dream、`group_memory` 工具、候选页、CLI、👍/👎 全部关闭 | 无记忆；只有最近 8 条 / 12k 字对话上下文 | `features.ts:27`、`app.ts:307-311,1263-1277`、`runtime-host.ts:1041` |
| Chat 房间 / 定时 / 委托 / 分身 | 不读不写 | 回复语言模板 | `dispatcher.ts:1612`、`service.ts:2428,2489` |

### 1.2 默认不动的部件

| 部件 | 状态 | 原因 |
|---|---|---|
| 自动观察注入 | 存储照常，注入关闭 | feature `memory-observation-retrieval` 默认关（设计 §0.2 待拍板） |
| 个人 Dream | 不跑 | 需要 `agent.dreamTime`（默认 null），Console 只在 `group-memory` 开时显示该字段；且只对服务过钉钉私聊的库调度（`personal-memory.ts:116-133`、`dream-scheduler.ts:157-190`） |
| 个人库清理 | 不跑 | `expireUnconfirmed` 与 outbox drain 只遍历 installation 库且要 `group-memory`（`app.ts:298-316`） |
| 个人遗忘 | 不存在 | `forget` 要 operator 角色，没有任何面向个人库的调用方（`memory-lifecycle.ts:133-137`） |
| 个人反馈 | 不存在 | 👍/👎 只接 installation 库（`app.ts:479-489`） |
| Runtime 原生记忆 | 显式关闭 | `experience:"none"`、`memoryTools:"disabled"`，不接 memoryPort（`runtime-host.ts:1019-1021`） |

## 2. 诊断

按数据流分层：写入 → 记忆单元 → 读取 → 生命周期 → 可见性 → 评估。每条给严重度（高 / 中 / 低）。

### 2.1 写入：学习信号太粗，且与"人"脱钩

- **D1（高）学习触发是轮数和正则，不是显著性。** 个人线唯一的自动学习是 `observeCompletedTurn`：每第 5 个完成回答，或问题命中 solution/decision/suggestion/issue 词表（`dynamic-service.ts:113-121`、`conversation-observer.ts:47-68`）。用户在第 1–4 轮说的"我在上海，偏好中文回复，项目用 Bun"不会被学到；第 5 轮的寒暄反而会被学。LLM observer 只对群里未 @ 的消息运行，个人线没有任何模型参与的抽取。
- **D2（高）Workbench 没有显式写入口。** 设计 §15.3 规定本人 `记住` 直接进档案，但命令只在钉钉私聊解析；Workbench / Web 任务既无命令、无 `personal_memory.propose` 工具、无页面（plan「第二程序剩余」）。用户在 Workbench 说"记住我们用 pnpm"，什么都不会发生。
- **D3（中）密钥防线只有关键词。** 写入侧只有 `PERMISSION_CONTENT` 等词表（`memory-policy.ts:85-96`）；Runtime memory-port 有形状级 secret scan（`sk-`、JWT、私钥等）但未接入。一段含 token 的回答作为「处理结果」被存进候选是可能的。
- **D4（低）群 shared_read / answer_only 会话仍写候选、仍注入记忆**，但没有测试覆盖（`dispatcher.ts:1615,1919`）。

### 2.2 记忆单元：存的是转写块，不是事实

- **D5（高）记忆单元是「问题 + 最多 4000 字的回答」。** 候选正文形如 `问题：Q\n\n处理结果：A`（`dynamic-service.ts:145-155`）。这是情景记录，不是可复用事实：同一事实换一种问法就是第二条；精确去重（`memory-lifecycle.ts:853-860`）对它无效；检索命中后注入 1500 字截断的块，模型要在块里再找事实。Hermes / OpenClaw 都以短事实为长期单元（deep-dive §5）。
- **D6（中）没有整合（consolidation）。** Dream 不改写已确认条目、不做语义合并；`取代记忆` 是人工命令。矛盾事实（"用 npm"→"改用 pnpm"）会并存，各自 ×IDF 竞争。
- **D7（中）类型没有被使用。** `kind` 只是展示标签；偏好、事实、过程、情景没有不同的存活与注入策略（设计 §5.3 已指出 kind 不定义准入，但也没有定义别的结构）。`claimed_by/verified` 列存在但不进渲染。

### 2.3 读取：门槛高、召回弱、放错位置

- **D8（高）观察默认不进上下文。** 自动学到的条目是 `tier=observation`，`retriever.ts:97` 在 feature 关时直接排除。于是"学到了但永远用不上"，除非用户在钉钉手动 `确认沉淀`。这是设计 §0.2 悬而未决的直接后果。
- **D9（高）检索只在"像提问"时做。** `isKnowledgeQuestion`（疑问词 / 问号 / 知识动词）不命中就只注入档案（`intent.ts:14-19`）。"帮我把昨天那个脚本再跑一遍""继续上次的方案"都是陈述句，拿不到检索记忆。
- **D10（中）词法检索无时间与使用权重。** 分数 = Σ IDF × 权重（`retriever.ts:99-109`），没有 recency、没有 `use_count` 加权、没有向量；中文按单字 + 二元组切分，长候选块天然占优。`useCount()` 无调用方（`memory-profile.ts:343`）。
- **D11（中）个人任务把记忆放进稳定前缀。** `service.ts:2521` 以普通 instruction 追加 `personal_memory`，在 `runtime-host.ts:2609-2612` 变成 `instruction_N`、稳定性 prefix：记忆一变，前缀摘要就变（违背 S5a "记忆变化不换 session" 的意图），且 manifest 里 `memory` 计数为 0。钉钉私聊走的是正确的 suffix 槽位。
- **D12（低）溢出提示指向不存在的工具。** 渲染溢出时让模型用 `group_memory.recall`（`memory-profile.ts:26,181`），默认构建没有这个工具，个人库永远没有。

### 2.4 生命周期：会无限增长，也会悄悄全忘

- **D13（高）个人库既不清理也不设上限。** 没有行数 / 字节上限，去重是全表扫描（`memory-lifecycle.ts:853-860`），过期行只在读时被过滤、正文永不擦除，消息、`forget_source_exclusions`、`observer_passes` 不清。一个活跃的 Workbench 用户一年会积累上万条 pending / expired 行。
- **D14（高）未确认内容 30 天全部过期。** 非 confirmed 条目随最早来源消息过期（30 天）或 `created+30d`（`memory-lifecycle.ts:886,896`）。结合 D8：自动学到的东西在 30 天内若无人确认就消失。"长期"记忆只对手动 `记住` 成立。
- **D15（中）个人 Dream 事实上不可达。** 需要 `dreamTime`，Console 在默认构建隐藏该字段；仅服务过钉钉私聊的库被调度；只用 Workbench 的用户没有 Dream。另有一个 bug：Dream 直接传 `agent.memoryModelId ?? agent.modelId`，`platform:default` 哨兵未经 `resolveAgentRuntimeModel`（`dream-service.ts:262`），observer 路径有解析而 Dream 没有，无测试覆盖。
- **D16（中）Dream 没有日成本上限。** 每 24k 字一个 Runtime run，没有每日 chunk 上限；一段失败后面全停。M0-d 评估协议的"模型调用预算上限"仍是空白。
- **D17（高）用户不能忘记自己的记忆。** 个人线没有 `忘记` 命令、没有页面、`forget` 只认 operator。这与「以本人账号管理一切」的产品方向直接冲突，也是隐私合规的硬缺口。

### 2.5 可见性与评估：看不见，也量不了

- **D18（高）没有"我的记忆"界面。** Console 的记忆面板只在 installation 详情且要 `group-memory`；个人任务页没有记忆视图；Workbench 没有。用户唯一能看的是钉钉里 `查看个人记忆` 的短码列表。
- **D19（高）没有任何质量指标。** 只有 trace 步骤（`memory.personal.injected` 等）和 manifest 里的注入计数；没有 命中率 / 被引用率 / 候选日产量 / 过期量 / 反馈 的聚合；`memory-eval` 的 MEM-02/03/05/10 仍是 `test.todo`；评估协议"草案未冻结"。没有度量就无法判断任何改动是好是坏。
- **D20（中）Runtime 现成能力未复用。** memory-port 有 secret scan、promotion/decay（按读取与结果晋升 / 衰减）、`memory.search/get/propose/confirm` 工具、post-run capture（≤3 条提议）；S5c 合约测试证明 scope 可表达 installation 与 person×agent。VoxLoom 自建了一套更弱的等价物，只为了把"谁能生效"留在宿主。

## 3. 根因

1. **威胁模型压过了效用模型。** 整套设计（2026-10-08 评审 → 10-18 统一设计）围绕"群里一句话不能变成所有人看见的档案"展开，写入资格、纪元、冻结、墓碑都很完备；而"一个人跨任务被记住"是后补的 §15，复用了群的 schema、命令与 steward 概念，读侧开关按"安全 = 关"取默认，于是管道建好了却没有水。
2. **记忆单元从未被定义。** 候选 = 转写块，是 observer 时代的遗留；没有"原子事实 + 类型 + 证据 + 有效期"的结构，后面的去重、合并、检索、注入预算都只能在文本块上做。
3. **没有评估回路。** 指标、评估集、反馈都停在草案，改动没有压力也没有依据。
4. **宿主与 Runtime 的分工没收口。** 决定关掉 Runtime 原生记忆是对的（治理在宿主），但没有把 Runtime 的"机械部分"（扫描、衰减、检索）拿回来用。

## 4. 改进方向

按"先接通、再换单元、再闭环、最后收口架构"分四级。每项给目标、做法、验收。

### P0 让个人记忆真正可用（接通已有管道；低风险，1–2 周）

| # | 改进 | 做法 | 验收 |
|---|---|---|---|
| P0-1 | 个人库的观察默认注入 | `memory-observation-retrieval` 在 `governance=personal` 时恒为开；群仍按 feature / installation 开关（回答设计 §0.2：个人开、群按 installation） | Workbench 第 6 轮能用上第 5 轮学到的事实；群行为不变 |
| P0-2 | Workbench / Web 的显式读写 | 以 `voxloom_admin` 同一套宿主能力增加 `personal_memory.{remember, list, forget, recall}`（本人是自己库的 steward，与 §15.3 一致）；钉钉私聊命令改为调用同一服务 | 用户说"记住我们用 pnpm"→ 回执含 revision；"忘掉关于 X 的记忆"→ 纪元 +1、session 轮换 |
| P0-3 | 我的记忆页面 | Console 个人区新增「我的记忆」：按 Agent 列出 active / pending / 过期，编辑、确认、撤销、遗忘；Workbench 侧栏入口 | 与钉钉命令同一后端；遗忘后回执与列表不再披露（复用 ws27 机制） |
| P0-4 | 个人库卫生 | 每小时 sweep（过期擦正文、清消息与排除表）、outbox drain；上限（如 active ≤ 2000 条 / 库 ≤ 8 MiB），超限按 `use_count` 与时间淘汰观察；去重改为 content digest 索引列 | 长跑测试：10k 轮后库大小有界、单次写入 O(log n) |
| P0-5 | 修正位置与文案 | 个人任务的记忆走 `instructionBlocks` 的 `memory_profile/memory_retrieval` suffix 槽位；manifest 计数正确；溢出提示改为"用 personal_memory.recall" | manifest `memory` 计数 > 0；记忆变化不改 prefixDigest |
| P0-6 | Dream 可达 | Dream 按库调度（不再要求服务过钉钉私聊）；默认时间（如本地 03:00）而不是 null；每日 chunk 上限（如 6）；修 `platform:default` 解析；Console 默认构建显示 dreamTime | 只用 Workbench 的账号第二天有 journal；哨兵模型不再直达 Runtime |
| P0-7 | 30 天过期改为按类型 | 观察默认 90 天，被读取过（`memory_tool_reads` / 注入提交）则续期；pending 仍 30 天 | 被用过的记忆不会因为没人点确认而消失 |

### P1 记忆质量（换单元 + 闭环；2–4 周）

| # | 改进 | 做法 |
|---|---|---|
| P1-1 | **记忆单元 = 原子事实** | 新结构：`statement`（≤200 字）、`type`（fact / preference / procedure / episode / decision）、`subject`、`evidence_handles`、`valid_from / valid_until`、`confidence`、`claimed_by / verified`。个人线的学习改为**每次完成后的抽取**（便宜模型，≤3 条，参考 Runtime memory-capture 的形态），替代"每 5 轮存一个转写块"；转写块降级为 episode 并只做情景检索 |
| P1-2 | 整合 | Dream 增加 consolidation：同主题事实按词法 + 时间合并、矛盾时以新代旧并记 `superseded`；`取代记忆` 成为 Dream 的自动产物之一（人仍可撤销） |
| P1-3 | 检索 | 每轮都做一次小预算检索（如 3 条 / 1500 字），提问时放大到现有 6 条 / 6000 字；评分加入 recency 与 `use_count`；中文切分补常用词表；可选 KnowLoom 向量作为第二路召回（KnowLoom 已有 FTS/向量能力，走 scope MCP） |
| P1-4 | 评估回路 | 冻结 M0-d 协议：指标（候选/日、active 数、注入数、**被引用率**——用模型结构化回报 `used_memory_ids` 或答案与条目的词法重叠近似、👍/👎）；补齐 MEM-02/03/05/10 与个人线 10 个夹具；指标进 telemetry 聚合与 Console「我的记忆」顶部 |
| P1-5 | 密钥与敏感 | 接入 Runtime 的 secret-scan（纯函数，可直接复用）作为写入前置；个人线的 sensitive 分支改为"存但标记 `sensitive=true`、只在本人私聊注入" |

### P2 架构收口（4 周以上，需决策）

| # | 方向 | 说明 |
|---|---|---|
| P2-1 | 记忆服务化 | 抽出 `MemoryService`（scope：installation / person×agent / person）统一两条线的写入、治理、检索、遗忘，命令、工具、页面、控制面都调它；群线特有的 steward 矩阵成为 scope 策略而非另一套代码 |
| P2-2 | 复用 Runtime 机械件 | 经 memoryPort facade 接入 promotion/decay 与 search，宿主只保留准入与可见性（S5c 合约已通过；仍需身份与删除契约验收） |
| P2-3 | 跨 Agent 的个人层 | 增加 `person` scope（与 Agent 无关的偏好、身份事实），按 §15.1 以显式策略共享到各 Agent；默认仍 person×agent |
| P2-4 | 过程记忆 → 技能 | 重复出现的 `procedure` 事实在 Dream 中生成 skill 候选（Hermes 模式），经本人确认进入账号技能库 |
| P2-5 | 群记忆产品决策 | 要么以最小形态默认开（档案 + `记住` + observer 关 + Dream 关），要么保持关并把 Console / CLI 的群记忆面收进 feature 文档；今天的"全套但默认关"是最差组合 |

### 建议切片顺序

P0-1 → P0-5 → P0-2/P0-3 → P0-4/P0-7 → P0-6 → P1-4（先有尺子）→ P1-1 → P1-3 → P1-2 → P1-5 → P2。

## 5. 需要拍板的决策

1. **§0.2 自动观察注入**：建议"个人恒开、群按 installation 开关"。
2. **个人记忆的默认存活**：观察 90 天 + 使用续期（P0-7），还是无限期直到淘汰。
3. **记忆单元改造的范围**：只改个人线（建议），还是群线同步。
4. **跨 Agent 的 person scope**（P2-3）：要不要，以及哪些类型可跨。
5. **群记忆默认形态**（P2-5）。
6. **向量召回是否引入**（P1-3 可选项；依赖 KnowLoom 或新组件）。

## 6. 已确认的缺陷清单（可直接开工单）

| 编号 | 缺陷 | 位置 |
|---|---|---|
| B1 | Dream 把 `platform:default` 哨兵直接传给 Runtime | `src/dream/dream-service.ts:262` |
| B2 | 个人任务记忆块进 prefix、manifest 计数为 0 | `src/accounts/personal-tools/service.ts:2521`、`src/runtime/runtime-host.ts:2609-2612` |
| B3 | 溢出提示引用默认构建不存在的 `group_memory.recall` | `src/knowledge/memory-profile.ts:26,181` |
| B4 | 个人库无 sweep / drain / 上限；去重全表扫描 | `src/app.ts:298-316`、`src/knowledge/memory-lifecycle.ts:853-860` |
| B5 | 个人库无遗忘入口 | `src/knowledge/memory-lifecycle.ts:133-137` |
| B6 | 仅 Workbench 使用的个人库永不 Dream | `src/knowledge/personal-memory.ts:116-133` |
| B7 | public-read / answer_only 群会话的记忆注入与候选写入无测试 | `src/dispatch/dispatcher.ts:1615,1919` |
| B8 | `memory-eval` MEM-02/03/05/10 仍为 todo；M0-d 协议未冻结 | `tests/memory-eval.test.ts:198-202`、`docs/verification/2026-09-28-memory-eval-protocol.md` |


## 7. 实现状态（2026-11-04）

| 项 | 状态 | 提交 / 说明 |
|---|---|---|
| P0 全部 | 已实现 | 见 `2026-11-04-outcome-memory-and-memory-p0-design.md` |
| P1-4 尺子 | 已实现 | 协议冻结；MEM-02/03/05/10、MEM-09 上限、14 个个人线夹具（无 todo）；`memory_metrics` 与「我的记忆」顶部指标 |
| P1-1 原子事实 | 已实现（个人线） | schema 29；完成后便宜模型抽取 ≤3 条；转写块降级为 episode 兜底 |
| P1-3 检索 | 已实现 | 每轮小预算 + 提问放大；Han bigram + 词表；recency / use_count / confidence；向量仅留 TODO |
| P1-2 整合 | 已实现 | Dream 用 Runtime `clusterLiveRecords` + 合并解析；profile 行不被合并 |
| P1-5 密钥 / 敏感 | 已实现 | Runtime `scanForSecrets` 写入前置；`sensitive` 仅本人私聊 / Workbench 注入 |
| P2-1 MemoryService | 已实现 | `src/memory/memory-service.ts`；个人 / person 路径走它；群路径为 installation scope 策略，未重写 |
| P2-2 memoryPort | 部分实现 | 只读 `createVoxloomMemoryPort`（Runtime 接口）；**未接入 RuntimeHost**：启用 Runtime 记忆工具会按 Runtime 身份键记忆、绕开 owner×agent 治理；Runtime 合约套件需写入，只跑了只读子集 |
| P2-3 person scope | 已实现 | 每账号 `_person` 库；非敏感本人偏好 + 身份类事实跨 Agent |
| P2-4 过程→技能 | 已实现 | Dream 生成 SKILL.md 草稿（schema 30），本人采纳进账号技能库，不自动启用 |
| P2-5 群记忆默认 | 已实现 | `group-memory-basic` 主线默认开（档案 + 记住）；observer / Dream / 工具 / 候选在 `group-memory` |

未做：KnowLoom 向量召回（按决策本轮不做）；群线原子事实（按决策只改个人线）；memoryPort 接入 RuntimeHost（需 Runtime 支持宿主治理的只读端口）。

---

2026-11-21 补记：本文 §1 的各表写于 P0–P2 之前，不反映现状，也不反映 2026-11-21 一轮的改动（Agent 侧记忆操作、个人模式的记忆维护、入站 A2A 隔离、Runtime 已批准记忆索引等）。
当前状态与“Aerie 与 VoxLoom 不统一存储、不把 Runtime 记忆工具接进 VoxLoom”的决定见 [2026-11-21-agent-memory-unification-design.md](2026-11-21-agent-memory-unification-design.md)。
