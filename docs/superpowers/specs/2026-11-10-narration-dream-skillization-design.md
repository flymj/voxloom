# 进展旁白 · 会成长的 Dream · 成功与纠正的技能化

日期：2026-11-10 · 状态：已批准实施（用户："model-paraphrased version … embed the requirement in each request turn; if model did not return the trace section, uses deterministic way instead, your order, same working mode, go ahead"） · 基线：`origin/main` `ac206d23`

三个项目按顺序实施：A 进展旁白 → B Dream 重做 → C 技能化。B 产生的"使用/纠正信号"是 C 的输入，所以 C 在 B 之后。

## 0. 用户诉求与结论

1. "trace 现在是一条条把想法丢给用户，应该更像人"——属实，但丢出去的是模型在工具轮写的旁白，不是推理。四个界面各有一套实现，没有共享的呈现层。
2. "记忆不准，要不要加一个 dream 选项让它每天进步"——Dream 已存在且默认每晚运行；它不进步的原因是具体缺陷（见 §B.1），所以是重做而不是新增开关。
3. "成功操作/纠正的技能化现状"——自建技能可用；记忆→草稿链路窄且只能拉取；纠正与成功的工具序列没有任何去处（见 §C.1）。

## A. 进展旁白（Narration）

### A.1 代码事实

| # | 事实 | 位置 |
|---|---|---|
| N1 | 工具轮正文经 `run.output.progress` 成为 `body.commit purpose:"progress"`，钉钉任务卡把它按行拆开，原样追加为最近 5 行"进展" | `run-events/projection.ts:44`、`dispatch/stream-pump.ts:67-100,902` |
| N2 | 分身卡主路径用 trace 步骤映射固定标签（`正在搜索：…`），保留最近 7 行；回退路径原样显示 progress 文本 | `digital-twin/card-projection.ts` |
| N3 | 工作台只显示最新一条 host 步骤标题 + 已用秒数，看不到工具步骤 | `channel-coordinator.ts:1820-1838` |
| N4 | 任何界面结束后都只剩答案，没有"做了什么"的痕迹 | 同上各处 |
| N5 | trace 存储里每个模型轮次有按序的 `model.text`（该轮正文）与 `model.tool.request.completed`（工具名、参数） | `trace/run-trace.ts:263-306` |
| N6 | 每次运行的宿主说明经 `commonAgentAwareness` 进入指令块，模型的每次请求都带着它 | `runtime/agent-awareness.ts`、`runtime-host.ts:2795` |

### A.2 设计

**一个契约、一个呈现器、四个界面适配。**

1. **旁白契约（由模型写，随每次请求下发）。** 在 `commonAgentAwareness`（`mode: "runtime"`）加入 `narrationRule`：凡是要调用工具的一轮，正文只写**一句**给用户看的话（第一人称、口语、≤40 字），说清"接下来做什么/刚确认了什么"；不写工具名、路径、参数、编号列表，不写答案草稿；最终回答那一轮不写旁白。Runtime 已经把"工具轮正文"与"最终答案"分开（`progress` 与 `accepted`），所以**工具轮正文就是 trace section**，不需要额外标记。
   - 否决方案：让模型输出带标记的段（如 `〔进展〕…`）。标记会漏进最终答案和直聊草稿，需要在所有输出路径上剥离；而 Runtime 的轮次边界已经给了同样的信息，零泄漏。
   - 否决方案：每隔几秒另起一次便宜模型调用改写 trace。每次运行多一类成本、延迟和失败模式；用户已选"嵌入每轮请求"。
2. **呈现器 `src/presentation/run-narration.ts`（纯函数、无 I/O）。**
   - 输入：归一化的 `NarrationInput[]`——`note`（模型工具轮正文）、`tool`（名称、参数）、`stage`（`reply_started` 等）、`lifecycle`（接收、开始、收尾）。两个适配器：`narrationFromTrace(steps)`（N5：一个 `model.text` 之后同轮出现工具请求才算 note，否则它是答案正文，忽略）与 `narrationFromRunEvents(events)`（progress commit 是 note，`tool_batch` 是无名工具）。
   - **采纳判定 `acceptNote`**：去敏、压空白后，是 1–2 句、≤80 字、不含代码块/列表/表格/标题/URL/路径，就采纳并只取最后一句；否则视为"模型没有给旁白"。
   - **确定性回退**：该步没有被采纳的旁白时，由工具类别生成一句（搜索/读网页/读文件/改文件/执行命令/读取工具结果/其他工具），连续同类合并计数："已查阅 3 个网页，正在看 docs.nvidia.com"。类别表从 `card-projection.ts` 收拢到呈现器。
   - 输出 `NarrationView`：`headline`（当前这一句，原地改写）、`source: "model" | "derived"`、`recent`（此前最多 2 句已完成的节拍，去重）、`tally`（各类别计数）、`recap(elapsedMs)`（一行总结："查阅 4 个网页、读了 2 个文件，用时 38 秒"；不足一步工具或 <10 秒不出）。
   - 文案集中在一张 `zh`/`en` 表里，界面传 locale（当前都传 `zh`）；不再有散落的中文硬编码。
3. **界面适配（只负责排版和节流，不再各自造句）。**
   - 分身卡：`projectTwinTrace`/`projectTwinCard` 改为调用呈现器；内容 = headline + recent（小字列表）；完成时答案末尾附 recap。
   - 钉钉任务卡：`进展` 列表改为 headline（替换 `formatActivityLine` 的位置）+ recent；原生行 `progressLine1..5` 取 `[...recent, headline]`；完成时附 recap。事件日志没有工具名，回退句是计数式（"已完成 3 步，正在继续"）；若泵可拿到 trace 读取口则用 trace 适配器。
   - 工作台：状态行的 `step` 改为 headline（trace 适配器，含 runtime 步骤）；结束时把 recap 作为结果消息的尾注。
   - 机器人会话卡（`StreamDelivery`）：只显示当前轮正文，契约生效后自然就是那一句旁白；本期不改。
4. **边界。** 旁白永远不进入最终答案、记忆抽取和审计正文；recap 只是卡片/消息的展示尾注，不写入 durable 结果。失败/取消的文案不变。`projection.ts:52` 的旧约束"不从工具名编造任务描述"放宽为：回退句只描述**类别与对象**（查了哪个站点、读了哪个文件），不陈述结果或发现。

### A.3 切片

| 切片 | 内容 | 主要文件 |
|---|---|---|
| A1 | 呈现器 + 适配器 + 文案表 + `narrationRule` 进 awareness | `src/presentation/run-narration.ts`、`src/runtime/agent-awareness.ts`、`tests/run-narration.test.ts`、`tests/agent-awareness.test.ts` |
| A2 | 分身卡改用呈现器，完成附 recap | `digital-twin/card-projection.ts`、`card-runtime.ts` 及其测试 |
| A3 | 钉钉任务卡改用呈现器（正文与原生行），完成附 recap | `dispatch/stream-pump.ts`、`tests/stream-pump*.test.ts`、`tests/dingtalk-task-stream.test.ts` |
| A4 | 工作台状态行与结果尾注 | `channel-coordinator.ts`、`channels/workbench/*` 及其测试 |

## B. 会成长的 Dream

### B.1 代码事实

| # | 事实 | 后果 |
|---|---|---|
| D1 | 个人 Dream 复用群提示词，其中写着"不要提炼某位成员个人的信息" | 个人库里最该学的东西被明令不学 |
| D2 | Dream 条目写入时没有 `factType` | 永远不参与合并，也成不了技能草稿 |
| D3 | `use_count` 在每次注入时 +1，并参与排序 | 被注入得多的越排越前，与是否有用无关 |
| D4 | 检索是纯词面（Han bigram），没有相关度下限；small 模式固定注入前 3 条 | 共享一个 bigram 就能进提示词 |
| D5 | `valid_until` 只存不查；矛盾只靠 Jaccard ≥0.6 的近重复合并，每晚 3 簇 | 过期与互相矛盾的事实并存 |
| D6 | 没有手动触发、没有个人 Dream 报告、评测没有结果数字 | 无法判断是否在变好 |
| D7 | 👍/👎 只接到群记忆 | 个人记忆没有任何用户反馈入口 |
| D8 | 截断提示仍指向 `group_memory.recall` | 个人运行里是不存在的工具 |

### B.2 设计

Dream 从"每晚摘要"改成**以证据为输入的维护循环**：白天记录信号，夜里据此升降级，早上给一份报告。

1. **修缺陷（B1）。** 个人库用独立的 `PERSONAL_DREAM_INSTRUCTION`（提炼这个人的偏好、身份、惯用做法、长期事实，输出带 `fact_type`）；`ingestDistilled` 写入 `factType`；检索与注入过滤 `valid_until < now`；检索加相关度下限（得分按查询词数归一，低于阈值不注入，宁缺毋滥）；修正 D8 文案。
2. **使用信号（B2）。** 新表 `memory_usage_signals(memory_id, run_id, signal, at)`，`signal ∈ {cited, ignored, corrected, confirmed}`：
   - `cited/ignored`：运行结束后，宿主用注入条目的关键词与最终答案/工具参数做词面重叠判定（无模型调用）；
   - `corrected`：事实抽取器新增输出 `corrects`（被本轮用户话语否定的既有记忆 id，抽取时把本轮注入的条目一并给它）；
   - `confirmed`：用户显式确认或 👍（把个人线接入现有反馈入口）。
   - 排序改用 `usefulness = (cited + 2·confirmed − 2·corrected) / (injections + k)` 取代裸 `use_count`。
3. **夜间维护（B3）。** Dream 在提炼之后跑确定性的维护步：被纠正的条目 → `superseded` 并指向新事实；多次注入从不被引用 → 降权，持续则退役；多次被引用的 observation → 提为 `confirmed` 候选（进报告，由用户一键确认，不自动越权）；同 `subject` 的事实做矛盾检查（一次模型调用内批量判定，沿用每日预算）。
4. **可见与可控（B4）。** 个人库每晚的整理结果是一份可读的报告（不另建存储，读自 `dream_journal` 与审计事件）：学到 N 条、合并 N 条、退役 N 条，待你复核的（你确认过却被后来的话否定）与建议确认的记忆，新的技能草稿，出现在“我的记忆”页顶部的“昨晚的整理”；`dream_report`（只读）与 `dream_now`（所有者触发、每个 Agent 每天限 2 次、不取消当晚的定时整理）进入控制面，Agent 级开关沿用 `dreamTime`。**趋势**是每晚一条的指标快照（审计事件 `dream.metrics`：被引用比例 `citedRate7d`、活跃条数、当日新增/退役），报告取最近 14 点画成走势。冻结评测不在每晚运行：评测夹具与跑分只存在于 `tests/`，不在发布的二进制里，夜里无法调用；被引用比例是线上的替代指标。
5. **不在本期：** 向量召回（KnowLoom 第二检索路径）单独立项；群记忆线不动。

### B.3 切片

B1 缺陷修复 → B2 信号表与排序 → B3 夜间维护 → B4 晨报、`dream_now`、评测趋势。每片一个提交；涉及 workspace schema 版本的只有 B2（+1）。

### B.4 实施状态

| 切片 | 已落地 | 未做 / 偏离 |
|---|---|---|
| B1 缺陷修复 | 个人 Dream 提示词、`factType` 入库、`valid_until` 过滤、相关度下限、截断提示改正（提交 5a245d1d） | 无 |
| B2 信号与排序 | `memory_usage_signals`（workspace schema 31）、词面 cited/ignored、`corrects`、confirmed、usefulness 排序（提交 e414af2a） | 无 |
| B3 夜间维护 | `src/knowledge/memory-maintenance.ts`：纠正→取代（仅未确认观察，已确认的进 `review`）、无替代的两次纠正→可恢复退役、过期未被引用→退役（每晚 ≤20，仅 fact/decision/episode）、被引用≥3 次→建议确认（≤5）、按 `subject` 的矛盾检查（每天 ≤2 组，占共享的每日模型预算，在合并与技能润色之后）；结果写审计事件 `dream.maintenance`；每条规则只看上次动作之后的新证据，连跑两次第二次无变化 | 没有“降权”这一档：设计原文的“降权，持续则退役”只做了退役一档（排序本来就已用 usefulness）；矛盾检查对已判过的同一组不再重问 |
| B4 可见与可控 | `dream.metrics` 每晚快照；`MemoryService.dreamReport`；REST `GET …/dream-report`、`POST …/dream-now`；工具 `dream_report`、`dream_now`；“我的记忆”页“昨晚的整理”块；`voxloom-self-management` 技能补全记忆工具清单 | 冻结评测不每晚运行（见上，用被引用比例趋势代替）；`dream_now` 立即返回、后台运行，结果靠报告查看；`dream_now` 只在 Console 进程提供（该进程有进程内 Runtime），夜间定时 Dream 仍在 `serve` 进程，两者以存储里的租约（审计事件 `dream.lease`）防止同时整理同一个库 |

## C. 成功与纠正的技能化

### C.1 代码事实

- 自建技能端到端可用（`host_skills.install` + `enable: true`，由 `selfSkillRule` 提示触发，无审批）。
- 记忆→草稿：只吃 `procedure` 事实，需要 3 条相似事实，而同一晚的合并会先把相似的两条并掉，草稿很难出现；用户不会被告知有草稿。
- 纠正没有专门去处；成功的工具序列不产生任何东西；没有按纠正修补既有技能的机制。

### C.2 设计

1. **草稿来源扩成三种**：(a) 既有的 procedure 簇（阈值改为"合并后的事实 `use/merge` 计数 ≥3"，不再与合并互斥）；(b) **成功运行**——运行以 `completed` 结束、工具步 ≥3、且用户随后没有纠正时，宿主把该次的工具类别序列 + 旁白节拍（A 的产物）记为 `procedure` 证据，同类任务重复出现 ≥2 次即成簇；(c) **纠正**——B2 的 `corrected` 信号若命中某个已装技能在该次运行中被加载，生成"技能修订草稿"（原 SKILL.md + 建议改动），而不是新技能。
2. **主动告知**：有新草稿时，下一次该用户的对话结尾附一句"我把这类做法整理成了技能草稿，要启用吗？"，并进入 Dream 晨报；采纳走既有 `promote_skill_candidate`，新增 dismiss 工具与宿主确认卡。
3. **修订有版本**：技能修订保留上一版，可回退；修订采纳前不改动已装技能。

### C.3 切片

C1 草稿阈值与合并不互斥、dismiss 工具、告知 → C2 成功运行证据 → C3 纠正驱动的技能修订草稿。

### C.4 实施状态

| 切片 | 已落地 | 未做 / 偏离 |
|---|---|---|
| C1 草稿与告知 | 草稿按证据权重成簇（活跃成员各计 `1 + 经合并吸收的 procedure 事实数 + 引用过它的不同运行数`，≥3；吸收关系读自审计事件 `supersede`，reason=`dream_consolidated`，传递闭包），单条事实也可成簇；步骤含仍可读的被吸收事实，来源行只列活跃成员；去重同时比对 slug 名与"已起草来源 id（含被取代的祖先）"；`dismiss_skill_candidate` 工具（`voxloom_knowledge` 23/32，桥接契约 JSON 已重生成）；`MEMORY_SKILL_DRAFTS` 后缀块（≤2 条、仅在运行具备 voxloom_admin 资格时渲染、运行绑定时写 `skill_candidate.offered`）；真实执行器 e2e 用例；自管理技能补充 dismiss | Aerie 侧契约副本未同步（本次不改 Aerie）；"绑定"发生在运行返回之后（与注入标记 used 同一时刻），运行中途异常则不标记，下次会再提一次 |
| C2 成功运行证据 | `src/knowledge/procedure-outline.ts`（过去时 zh 行，≤12 行，≥3 个工具步，脱敏）；`extractFacts` 可选 `outline`，无 outline 时提示词逐字节不变，多允许 1 条 procedure；个人工具后处理钩子读取任务轨迹（最近 400 个相关步骤，出错则无 outline） | 展示层没有导出过去时文案，行文由本模块自带 zh 表；dispatcher（钉钉安装线）路径没有轨迹读取器，未接 outline |
| C3 纠正驱动的技能修订草稿 | 工作区 schema 32：`memory_skill_candidates` 增加 `kind`（new/revision，既有行为 new）、`target_skill`、`reason`、`previous_markdown`，状态新增 `reverted`（旧表的状态 CHECK 无法原地放宽，v30/v31 表迁移时重建一次，行原样保留；控制库 schema 不变）。`propose_skill_revision`（skill / reason≤300 / body≤8000 不含 frontmatter）只存一份待审草稿、不安装；宿主沿用**当前** SKILL.md 的 frontmatter 原文（名称、描述、访问级别、其他键不变），所以不能改名或提级，并额外拒绝正文新增写类/发送类工具引用；同一技能最多一份待审修订（新的替换旧的），沿用待审上限 10；返回草稿 id 与加/删行数；提出时即记为"已告知"，下一轮提示块不重复。可修订 = 技能在调用者**自己账号**技能库里（`SkillLibrary` 的账号根，该目录的所有写入者都是该账号，Console 本就能覆盖）且名称不与内置技能重名；平台、插件、群共享来源与他人账号的技能在别的根目录，找不到即 `not_found`。采纳（`promote_skill_candidate`，原有路径）对 revision 行：重新校验（目标仍在、密钥扫描、与现状有差异、不提级），把当前 SKILL.md 存入 `previous_markdown`，用库的 `replaceMarkdown`（暂存当前快照包 + 替换 SKILL.md + `install force`）替换，包内其他文件、记录的来源和用户的访问级别覆盖都保留，旧包仍在内容寻址的快照里。`revert_skill_revision`（工具 + REST `…/skill-candidates/<id>/revert`）：仅当目标存在且当前 SKILL.md 仍等于该修订时重装 `previous_markdown` 并标 `reverted`，否则拒绝并说明原因。`skillRevisionRule`（"技能修订："）经 `skillRevisionTool` 运行输入标记渲染，判定与 C1 提示块同一处（voxloom_admin 资格）；提示块与 Dream 晨报以 `修订 <skill>：<reason>` 单列修订草稿；Console「我的记忆」显示种类/目标/理由/行级 diff（宿主计算）与采纳/忽略/回退；`voxloom_knowledge` 25/32，桥接契约 JSON 已重生成；真实执行器 e2e 用例 | 回退的"未被改动"判定只比较 SKILL.md 文本（包内其他文件被改而 SKILL.md 未变时仍可回退，并保留那些文件）；访问级别比较用不带 MCP 工具级别表的静态检测，引用 MCP 工具的技能可能被保守拒绝；`host_skills.install` 装进 Agent 自己库的自建技能不在账号库里，不可修订（该路径仍是模型直接覆盖）；Aerie 侧契约副本未同步（不改 Aerie）；已冻结技能快照的运行继续用旧版，不热更新 |

## 验证

每片：受影响测试文件单独 `bun test`，`bun run typecheck`；影响运行输入形状的（A1 的 awareness、B2 的抽取器输入）加一条真实执行器 e2e 用例。全部完成后 `bun run verify` 与 box 实机检查（钉钉卡片的真实渲染仍需在真实租户验收）。
