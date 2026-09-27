# 群内长期记忆（Installation Experience）实现计划

**状态：** 计划第 **2.10.2** 版（2026-09-27），Codex 独立复核**通过**（`codex-review-plan-2.10.2`）；尚未开始实现。已替换 tip 上的 2.5。底稿链为：Codex 第六轮已通过的 2.5 → 2.7（P0–P6）→ 2.8（Q1–Q4）→ 2.9（S1–S3）→ 2.10（T1–T3）→ 2.10.1（C1–C3）→ 2.10.2。2.10.2 在 2.10.1 上修完验收文案后由 Codex 确认通过。修改清单见附录 K；三项条件的汇总见"验证与发布门禁"里的"2.10.1 实现前条件"。

- 第 2 版吸收了 Codex 第一轮审阅的 26 条意见和结尾的补充意见。
- 第 2.1 版自查补了三处：M2 期间 Dream 的写入方式（M2-a2）、legacy_auto 与全局约束 7 的关系、验证门禁在豁免失败时的执行办法。
- 第 2.2 版落实了 Codex 第二轮退回的 12 项 blocker（对照见附录 B），并写入所有者定下的 4 个保守默认值（见"已定默认"一节）。
- 第 2.3 版关闭了 Codex 对 2.2 版仍未通过的 6 项（第三轮的 #1、#3、#8、#9、#11、#12，对照见附录 C）。其中两项改动最大：一是 V1 在群 installation 里**完全不创建、也不使用成员的自由文本记忆**，只保留经宿主校验的枚举设置，2.2 版的私聊确认机制因此不再需要，已经删除；二是新增"跨库一致性协议"一节，不再在 workspace 和 registry 之间使用"同一个事务"的写法。
- 第 2.4 版关闭了 Codex 对 2.3 版仍未通过的 3 项（第四轮的 #3、#8、#12，对照见附录 D）：C4 对无法证明无关联的自由文本摘要做跨段保守失效，并约束在途 Dream 的落盘；admission 恢复只绑定 `submit_manifest` 里实际提交的集合；M4 前会话复用检查纳入 `editActive` 的 revision 变化，M4 迁移一次性作废无依赖记录的存量会话。
- 第 2.5 版关闭了 Codex 对 2.4 版仍未通过的 2 项（第五轮的 #3、#12；**#8 在 2.4 已关闭、本轮确认保持关闭**，对照见附录 E）：「可证明无关联」改为完整内容依赖证明（空 `input_candidate_ids` 不能证明无关联），C4 第 1b 步必须清空摘要正文并重建 journal；在途 Dream 在无法证明与新墓碑无关联时丢弃输出；M4 旧会话作废改为独立、幂等的 registry 操作加持久完成标记与启动门禁。
- 第 2.7 版：以 2.5 为底，做了下面七处修改。第 2.6 版是另写的一份草稿，从未发布；2.7 只从 2.6 里采纳能单独说明理由的部分。
  - **P0**：撰写时实际读了 Runtime 源码，初查发现 Runtime 自带两条 VoxLoom 管不到的记忆通道，外加一条会话历史回放。
    - Experience lessons：主机上存在 `~/.aerie/experience` 时，会注入非对话类运行；
    - 原生记忆工具 `memory.search` / `memory.get` / `memory.propose`：principal 和 profile 两个 scope 在所有 installation 之间共享；
    - 会话历史回放 `conversation_memory`。
    因此 M1R 从"视 Q3 而定"改为**必需的独立切片**，M0-a 写入初查结论，但仍作为确认门禁。
  - **P1**（#12）：M4 旧会话作废的判定条件改为只看 registry 的 `tracking_mode`，不再依赖"有没有依赖记录"这个跨库判断；registry 升级版本号，防止旧二进制打开新库。2.5 的"独立幂等操作 + 完成标记 + 标记前走保守检查"结构保持不变。
  - **P2**（#3）：未提交段的 `output_json` 在遗忘时整份删除，不再逐条做子串匹配。
  - **P3**（#3）：写明 V1 **不实现**"完整内容依赖证明"，所以 C4 第 1b 步和在途 Dream 的判定结果一律是"未知关联"，也就是全部清空、全部丢弃。2.5 的框架和措辞保留。
  - **P4**（#3）：`discarded_by_forget` 按失败段处理，下次重跑；新增来源排除，重跑段和观察者窗口都不再读取被遗忘条目的来源消息；G2 的承诺收窄为三条可以验证的规则。
  - **P5**（#3）：其他条目里复述了被遗忘内容时，遗忘结果只**列出**这些条目，由操作者决定是否用 `--cascade` 一起遗忘，不自动级联。
  - **P6**：registry 版本号顺延（M4 v47、M5 v48、M6 v49），依赖表同步修改。
- 第 2.8 版：在 2.7 上修改，各处用"2.8"标注。
  - **Q1（关闭 B1）**：新增"遗忘后的学习输入隔离"一节。
    - 遗忘之后，任何**新构造**的学习输入（Dream 的任何段，包括首次运行的 planned 段；观察者；问答提议；👍 反馈）都不包含被遗忘条目的来源消息，也不包含遗忘前的 Runtime 会话之后产出的助手消息；
    - Dream 和观察者的 Runtime 会话按 `forget_epoch` 分代，不再复用含有遗忘前输入的后台会话；
    - 前台会话同样按 `forget_epoch` 轮换；
    - 写明输入快照、排除集合和 epoch 的一致性边界；
    - 测试断言 Runtime **最终发给模型的请求**，而不只是宿主传入的 message。
  - **Q2（关闭 B2）**：G3 改为"按条目归属"的保证：删除的是被遗忘条目 E 本身和 E 的派生副本；**不保证**其他独立条目 F 及 F 的派生副本里没有 E 的文字，这一点明确写为保证范围的收窄。测试拆成三类；cascade 只使用遗忘时保存下来的关联报告（ID 加 revision），不再读取 E 已删除的正文。
  - **Q3（吸收非阻塞意见）**：
    - `replaceRuntimeSession` 写入 `precise`、清空 `invalidated_at`、写入当前 `bound_epoch`；
    - 前台 scope 的负向测试；
    - 先停旧实例再迁移到 v47，并写明回滚办法；
    - 升级时 legacy inbox 分支的优先级；
    - 来源全部被排除的空段有确定的终态；
    - M1R 的 Experience 同时覆盖工具失败后的 guidance；
    - 依赖表写明 R2 必须等 agent-core 发版。
  - **Q4（自审遗留项）**：
    - C4 的文字矛盾；
    - 旧测试改为"整份删除"；
    - `tick --until-idle` 宿主模式；
    - 迁移顺序中不会出现的测试情形；
    - M0-a 关于 `memory.propose` 是否暴露的表述更正。
- 第 2.9 版：在 2.8 上修改，各处用"2.9"标注。
  - **S1（关闭 B1-a）**：新增"来源代次"：每个实际受理的运行，在提交前冻结它的输入快照代次，受理后写入一张只追加、不随会话替换而改变的记录 `runtime_run_lineage`。输出留存、问答提议、👍 反馈、编码结果投影一律使用这个不可变的来源代次，查不到就拒绝学习。前台运行的输入代次和选中会话的代次必须相等，不相等就重新组装（L4 重写）。普通 inbox 恢复补上遗忘代次分支（M1-e、M4）。
  - **S2（关闭 B1-b）**：新增"学习写入的最终门禁"（L7）：所有自动产生候选的入口（Dream、观察者、问答提议、两条 👍 分支、`group_memory.propose`），都在**创建候选的同一个 workspace 事务**里比较来源代次和当前代次，不相等就拒绝写入。`group_memory.propose` 的来源代次继承自原始受理记录，续跑和 Plan→Build 不刷新（M6）。
  - **S3（非阻塞整理）**：G2 的例外措辞与 L2 对齐；T3 拆成两个 fixture；`input_digest` 列入 Dream 段字段清单；空段的 `output_json`、`runtime_run_id` 和 journal run 列表取值写明。
- 第 2.10 版：在 2.9 上修改，各处用"2.10"标注。
  - **T1（Codex 复审 2.9 的 blocker 1）**：L7 的入口表把观察者和前台完成后的问答提议 `observeCompletedTurn` 拆成两行。后者的来源代次取**产出这条回答的 `runtimeRunId`** 的 lineage，不取观察者 pass，也不取当前代次；观察者的 fallback 沿用本窗口 pass 的代次。验收经过真实的 dispatcher 入口做正反测试。
  - **T2（blocker 2）**：新增 L8"编码任务与远程委派的来源代次"。按现有源码，编码任务和委派**全部**由 intake 直接受理，没有父前台运行。来源代次改为在 dispatcher 组装 intake 输入时冻结，随 intake 决定落盘，写进逻辑任务；attempt、委派、重试、结果投影都继承，不刷新。编码运行的代次写在 workspace 的编码运行记录里，写入时机是 `onStarted` 记录运行的那个事务，不走前台的 `inbox_run_admissions` 绑定。另加无父运行的正反测试。
  - **T3（顺手整理）**：G2 ③ 的措辞与已接受的并发边界对齐；"冻结后、提交前遗忘"拆成两个时间点；lineage 删除与消息上已保存代次的关系；lineage 幂等插入比较完整身份；lineage 按运行结束时间计保留期，活动运行不清理；提交必须使用已冻结的会话。
- 第 2.10.1 版：在 2.10 上只补验收，各处用"2.10.1"标注。
  - **C1**：`observeCompletedTurn` 与观察者 pass 代次冲突的真实 dispatcher 反例，写成固定 fixture `F-OCT-PASS`，带明确的失败断言；
  - **C2**：intake 冻结之后遗忘、不重跑 intake 的反向 fixture `F-INTAKE-STALE`，以及无遗忘的正向 fixture `F-INTAKE-OK`（"正常任务仍可学习"是关闭条件）；
  - **C3**：来源代次的查询顺序写死为"registry lineage → workspace 编码运行记录 → 无法确定"，并加测试；
  - 另外："没有父前台运行"的约束改为永久约束，任务受理接口必须显式传入代次。
- 第 2.10.2 版（本稿）：在 2.10.1 上只修两处验收文案，各处用"2.10.2"标注。
  - **C1 修正**：`F-OCT-PASS` 的 I2 改为不带强信号、靠"inbound 消息数是 5 的倍数"的周期条件触发观察者，`analyzeKnowledge` 返回 null。没有强信号时不会构造 fallback，I2 才确实不产生候选和提示。其余冲突断言、真实入口和无遗忘对照不变；
  - **C3 修正**：保留"registry lineage → workspace 编码运行记录 → 无法确定"的短路查询和短路测试，删除"同一个 ID 两处都有时该函数报错"的条款和测试。重复归属如果需要，另设独立检查，不属于本轮通过条件。

**输入：**

- Claude 与 ChatGPT 对齐的七条原则：
  - 激活分层；
  - 纠错和撤销先于扩大写入；
  - installation 是记忆的权威来源；
  - 记忆不是授权；
  - M1 可以单独修复现网 bug；
  - Runtime 适配评估前置；
  - Chat Rooms 和跨群 Skill 进化单独立项。
- Codex 对第 1 版的审阅意见，处理结果见文末附录。
- 现有实现：
  - `src/knowledge/`：dynamic-service、conversation-observer、context、retriever、intent；
  - `src/dream/`；
  - `src/dispatch/dispatcher.ts`；
  - `src/app.ts`：反馈处理、每小时清理；
  - `src/admin/`：console-server、console-assets、admin-service；
  - `src/workspaces/workspace-store.ts`；
  - `src/storage/registry.ts`；
  - `src/announcements/`；
  - `src/runtime/runtime-host.ts`；
  - `src/notify/robot-push-broker.ts`。
- 相关设计：
  - [dynamic knowledge](../specs/2026-08-21-voxloom-dynamic-knowledge-design.md)
  - [isolated knowledge](../specs/2026-08-21-voxloom-isolated-knowledge-design.md)
  - [foundation 中的 Thread / Experience](../specs/2026-08-24-voxloom-phase-1-foundation-design.md)
  - [robot delivery targets](../specs/2026-09-27-robot-delivery-targets-design.md)

**2.7 撰写时核对过的材料：**

- `/workspace/steers/` 下的 Codex 各轮共识。重点是 `codex-consensus-round6.md`，它记录了 2.5 通过、#3 和 #12 关闭的依据，2.7 的修改不推翻这些依据。
- `flyclaw-runtime/agent-core/src` 的只读初查，范围是 `memory-port/`、`experience/`、`agent-run/governed-assembly.ts`、`agent-run/run-executor.ts` 和 `in-process/index.ts`，结论见 M0-a 的"2.7 初查"。
- **没有运行 Runtime 验证**。初查只是静态阅读，M0-a 仍然是门禁，要在 VoxLoom 的真实配置下确认。
- **2.8 另外核对了**：`src/dream/dream-service.ts:199-200`（Dream 会话 scope）、`src/dispatch/dispatcher.ts:118-119`（两种前台 scope）和 `:668-675`（观察者读最近 12 条消息、复用固定 scope）、`src/storage/registry.ts:4650-4680`（`replaceRuntimeSession` 是 UPDATE）、`src/cli.ts:139`（`tick --until-idle`）、`src/runtime/runtime-host.ts:288`（`modelGateway` 注入点）；agent-core 的 `session-manager/session-context.ts:942-990`（`renderConversationMemory`，默认最近 8 轮）、`agent-run/harness/coding-adapter.ts:623-642`（工具失败后的 Experience guidance）、`governed-assembly.ts:1735-1751`（`memory.propose` 不在 `controlNames` 里）。仍然只是静态阅读。
- **2.10 另外核对了**：`src/dispatch/dispatcher.ts:660-716`（观察者窗口与 fallback）、`:788-821`（intake 输入组装与直接回复）、`:1166-1177`（`observeCompletedTurn`）；`src/knowledge/dynamic-service.ts:56`（五轮阈值）；`src/dispatch/intake-router.ts:186-460`（intake 运行、`admitDelegated`、`admitForIntake`）；`src/intake/intake-service.ts`、`intake-events.ts`（决定落盘与重放）；`src/coding/task-service.ts:472,548,692,754`（受理时 `parentRuntimeRunId` 为空）；`src/coding/task-runner.ts:144,420-480`（attempt 输入冻结、`onStarted` 记录运行）。
- **2.9 另外核对了**：`src/dispatch/dispatcher.ts:1051-1063`（先组装前台上下文）、`src/runtime/runtime-host.ts:742-753`（`run` 里才选择会话并提交）、`src/storage/registry.ts:301-311`（`runtime_sessions` 以 `session_scope_id` 为主键）、`src/coding/task-context.ts`（合成的 `coding-context:*`、`coding-result-context:*` 消息）、`src/app.ts:143-290`（👍 的两条分支：编码交付分支用 `result.summary`，普通回复分支优先用 `task.publicProjection.summary`）。

> **给实施者：** 按切片推进，先写测试。不要 commit 或 push。所有者审阅后按 `AGENTS.md` 提交到两个远端。发布验证的要求见"验证与发布门禁"一节。

---

## 目标

让绑定在某个群（installation）上的 Agent 能够跨天、跨提问者、跨 Runtime 会话，正确使用这个群的约定、术语、决定和经验。约定变了能被纠正，旧条目能被撤下，被撤下的内容不会被自动流程复活；被遗忘的内容会从记忆存储里删除。这个过程可审计，也不会扩大任何权限。

这里说的"自我进化"，第一阶段只指一件事：**越来越准确地使用经验，并减少重复犯错**。它不包括自动改写 Agent 指令、安装 Skill 或扩大权限。

## 非目标

- **Chat Rooms（`provider=chat`，roomPrompt 路径）的记忆。** 另行立项，本计划不动 roomPrompt 分支。
- **跨群进化。** 把经验提炼成 Skill 或 Agent 指令修订，另行立项。
- Agent 级或全局的记忆库，以及任何跨 installation 的读取或回退。
- 以机器人为键的记忆，或者为机器人创建伪 installation。
- 向量库和 embedding。
- **把 Dream 每日摘要作为常驻上下文注入。** 摘要没有条目级的来源、主体和状态，无法随撤销或遗忘失效。V1 只保留摘要供操作者查看；以后要注入，必须先有"按来源条目过滤的摘要"设计，另行立项。
- 新增控制台页面。现有控制台里的编辑、确认、拒绝入口属于操作者权限，**必须接入统一的生命周期服务**，见 M2。
- **按成员删除原始聊天记录（所有者已定：非目标）。** 原始消息按现有的 30 天留存规则处理。"遗忘"只删除 VoxLoom 记忆存储里的副本，副本清单见"G3 副本清单"。
- 修改 30 天消息留存的默认值。

## 全局约束

1. **installation 是权威。** 所有读、写、检索和注入都限定在一个 installation 的 WorkspaceStore 里，不回退到别处，**没有任何例外**。
2. **记忆不是授权。** 记忆内容只作为"不可信背景"注入；不进入 `hostGrant`；不参与 `robot_push` 的意图锚点判断，也不能免掉任何确认；不授予工具或能力。
3. **先有纠错，再扩大写入。** M2 上线前，不新增任何自动激活的写入口，也不新增任何记忆种类的自动激活。
4. **授权看来源、范围和用途，不看 kind。** kind 由模型或关键词给出，不可信，不能作为授权依据。能否进入常驻群档案，由"谁确认的"决定，见激活与用途矩阵。
5. **成员的自由文本不进群。** V1 在群 installation 里不创建、不保存、也不使用任何成员自由文本记忆（`scope=member` 的条目）。成员个性化只允许使用经宿主校验的枚举设置，见"成员设置"一节。
6. **只有人类能控制记忆。** 控制指令只接受 `humanTriggeredEvent` 为真的发送者。反馈事件的发出者要单独校验，见 M5。
7. **未确认内容的寿命不超过它最早过期的来源。** 在读取和确认时都要检查，不能只靠每小时清理。唯一的例外是迁移前遗留的 `legacy_auto` 条目，按"已定默认"第 1 条处理：保留、不自动过期，可以用 CLI 批量撤下。这个例外只适用于迁移时已经存在的行。
8. **Dream 和观察者永远拿不到宿主授权。**
9. **迁移只向前，每个切片的 schema 步骤见依赖表。** 版本号是按顺序估算的，以实施时的实际版本为准。
10. **不引入 Python，也不在 VoxLoom 进程里启动 KnowLoom。**
11. **不跨库写"同一个事务"。** WorkspaceStore（每个 installation 一个 SQLite 文件）和 Registry 是两个独立的数据库连接。凡是要同时改动两边的操作，一律按"跨库一致性协议"一节执行；本计划其余地方说的"同一个事务"都只指单个数据库之内。

## 设计说明

### 与现有模型的关系

| 对象 | 与记忆的关系 |
|---|---|
| installation，未来的 Thread | 记忆的所有者，内容就是它的 WorkspaceStore。foundation spec 里的 Experience 指的就是这部分，本计划不另建内容库 |
| Agent，未来的 Bot / Template | 只是记忆的使用者。换 Agent（rebind）后：群共同条目由接任的 Agent 继承；Runtime 前台会话一律作废（M1-e）；自动生成的条目可以用 CLI 批量撤下 |
| Runtime 会话 | 按（installation, 发送人）划分，只承担单次执行的连续性，不是记忆的权威。会话和宿主授权都绑定 installation 的**绑定代次** `binding_epoch`（M1-e 引入，每次 rebind 或解绑后重新绑定都加一），代次一变，两者就一起失效 |
| 机器人和机器人绑定 | 只是对外发送的端点。Agent 发起的推送回执留在发起会话，作为"发送事件"；发送事件不能单独支撑 decision、convention、preference 条目（M3 由宿主强制） |
| 操作者广播 | 目标 installation 按现有逻辑留存一条消息，同样视为发送事件 |
| 钉钉、飞书、PZone 广场和房间 | 都走普通 installation 路径 |

### 保证等级（撤销和遗忘分别承诺什么）

| 等级 | 含义 | 由哪个操作提供 |
|---|---|---|
| G1 | 不再作为有效记忆使用。V1 承诺的范围**只有下面两条**：<br>**(a) 宿主组装的内容**：条目状态改变之后，或者 `expires_at` 已到（不等每小时清理），宿主再组装的任何内容里都不会有它，包括检索、群档案、工具 recall、候选列表和汇总。所有读取在读的时候检查状态和到期时间。<br>**(b) 不在已接触过它的会话上发起新运行**：宿主每次要在某个已有的 Runtime 前台会话上发起新运行之前，都执行"会话复用检查"（M2-b）。如果这个会话曾经通过注入（`memory_injections`，包括已冻结、Runtime 已受理但本地还没绑定 run 的记录）或工具读取（`memory_tool_reads`）接触过某个条目，而这个条目现在已经不是 active，或者已经过期，就作废这个会话，换一个新会话。<br>**明确不承诺**：条目状态改变的那一刻**已经在执行中**的运行，会带着旧内容跑完；Runtime 自己保存的会话历史不会被删除（见"不保证"一行） | 撤销、取代、编辑（旧正文）、过期、遗忘 |
| G2 | 自动流程不会把同一内容重新学回、重新激活。V1 承诺的范围**只有下面四条**（2.8 改写，机制见"遗忘后的学习输入隔离"）：<br>① 与墓碑正文完全相同或近似（Jaccard ≥ 0.8、标题相同）的自动写入会被拦下（见"墓碑"一节）；<br>② **来源排除**：遗忘提交之后，VoxLoom **新组装**的任何模型输入都不含被遗忘条目的来源消息。这里的模型输入包括全部学习输入（Dream 的任何段，含首次运行；观察者窗口；问答提议；👍 反馈），也包括前台的最近上下文、未答请求上下文和编码上下文。这些输入同时排除遗忘前的 Runtime 会话产出的助手消息（见 L2、L4）；<br>③ **会话分代与来源代次（2.9 改写，2.10 对齐并发边界）**：遗忘提交之后**才开始组装**的运行，不会使用在较早 `forget_epoch` 下创建的 Runtime 会话。明确接受的并发边界：在遗忘提交之前已经通过最后一次代次核对（L4 第 3 步）的运行，可能在遗忘之后才被 Runtime 受理，并且使用它已经选定的旧代次会话；它的来源代次仍是旧值，所以输出不进入学习、不能写成候选，这个会话之后也不再复用；任何运行的输出都带着它受理时冻结的**来源代次**（L6），来源代次小于当前代次、或者无法确定的输出，不进入任何学习输入，也**不能**被写成候选（L7）；<br>④ 遗忘时在途或未提交的 Dream 输出一律丢弃或删除，不会落盘（见 C3 和"在途 Dream"）。<br>**明确不承诺**：<br>- 没有列为 E 来源的其他**人类**原始消息，如果换个说法提到同一件事，自动流程仍可能从中学到；当前代次的运行根据这些人类消息**新产出**的回复也一样。只能靠墓碑的近似匹配尽力拦截。（2.9 收窄：遗忘前产出的助手回复不在此列，它们按 L2 已经全部排除。）<br>- 遗忘时已经在执行的运行会跑完，但它们的输出不进入学习输入，也不能通过 `group_memory.propose` 写入候选（③）；<br>- 遗忘前已受理的编码任务可以继续使用原会话，以保证任务连续性，但它们的输出同样适用 ③ | 拒绝、撤销、取代、编辑（旧正文）、遗忘；到期不提供 G2，见墓碑规则。其中 ② 和 ③ 只由遗忘触发 |
| G3 | **按条目归属的删除保证（2.8 改写）**：遗忘条目 E 时，"G3 副本清单"里所有**属于 E** 的副本都被删除正文或替换成摘要哈希，只保留审计元数据。"属于 E"的定义见下方"G3 的边界"。<br>**明确收窄**：G3 **不保证**存储里再也没有 E 的文字。另一个独立条目 F（有自己的 candidate_id，不是从 E 派生的）以及属于 F 的副本，如果碰巧包含 E 的文字，在 F 被遗忘之前会**原样保留**。V1 **不自动级联**，这本身就是保证范围的收窄，不只是实现上的取舍。遗忘结果会给出关联报告，操作者可以用 cascade 让 F 一并被遗忘（C11） | 只有遗忘 |
| 不保证 | 下面两类内容不在任何保证等级之内 | ① **原始聊天消息。** 按现有的 30 天留存规则删除。最近上下文窗口里仍可能出现原话，测试里明确断言这属于"允许出现"。<br>② **Runtime 自身保存的会话历史和提交记录。** 这部分**目前未经验证**，因此本计划**不声称**它们会按 30 天或其他规则清理。M0-a 的 Q4 要查清 Runtime 是否保存这些内容、保存多久、能否删除，结论写进 operators 文档。在得到结论之前，G1 只依靠 (b) 的"复用前检查并作废"来保证 |

### G3 副本清单（遗忘时必须处理的每一处）

遗忘在 workspace 这一侧的部分，在一个开启了 `secure_delete` 的 workspace 事务里完成；registry 这一侧的部分（C6），按"跨库一致性协议"通过 outbox 完成。

**G3 的边界（2.8）：什么算"属于 E"**

- **属于 E 的副本**，满足下面任一条就算：
  - E 这一行本身（C1）；
  - `candidate_id = E` 的词项（C2）；
  - `memory_refs` 里包含 E 的宿主消息（C5）。**一条消息同时引用了 E 和 F 时，按属于 E 处理，整条删除**；
  - `candidate_refs` 里包含 E 的汇总（C6）；
  - 所有 Dream 摘要和所有未提交的 Dream 输出（C3、C4）。V1 无法判断归属，一律视为属于 E。
- **属于 F 的副本**：F 这一行；`candidate_id = F` 的词项；`memory_refs` 只含 F、不含 E 的宿主消息；`candidate_refs` 只含 F、不含 E 的汇总。在 F 被遗忘之前原样保留。
- **不属于任何条目的**：人类原始消息，以及 Runtime 自身保存的历史，属于"不保证"的范围。

| # | 位置 | 里面有什么 | 遗忘时怎么处理 | 引入切片 |
|---|---|---|---|---|
| C1 | `dynamic_candidates`：title、content、evidence_excerpt、source_refs 的文本字段 | 条目正文 | 置空，状态改为 `forgotten`，只保留 content_digest 和 title_digest | M2 |
| C2 | `dynamic_terms` | 分词 | 删除相关行 | M2 |
| C3 | `dream_chunks.output_json` | 模型原始输出，包含条目正文和段摘要 | **已提交的段**：提交时就缩减为 `{entries:[{candidate_id, content_digest}]}`，原文不落盘（M1）。<br>**所有未提交的段**（状态为 `running`、`failed`、`discarded_by_forget`，或已写入 `output_json` 但还没提交）：遗忘时**整份删除** `output_json`，不做逐条匹配，也不保留任何片段，段状态改为 `discarded_by_forget`。2.5 按哈希或子串逐条替换，换一种说法的复述会漏过，2.7 改为整份删除（P2）。代价是这些段下次要重跑一次模型；重跑时按"遗忘后的学习输入隔离"组装输入并换用新代次的会话（2.8）。<br>**在途、尚未落盘的段**（`running` 且还没有 `output_json`）：不能只靠扫描。遗忘时递增本 installation 的 `forget_epoch`（见下方"在途 Dream"）。该段落盘或提交前，必须在同一事务里核对 `forget_epoch`；按 V1 的判定规则一律丢弃，状态记为 `discarded_by_forget`，**不以任何状态（包括 pending 和草稿）写入存储** | M1 缩减与落盘约束，M2 删除与 forget_epoch |
| C4 | `dream_chunks.summary` 和 `dream_journal.summary` | 自由文本摘要，可能复述条目 | **V1 判定规则（2.7，P3）：V1 不实现任何"完整内容依赖证明"，所以对每一个其他段，第 1b 步的判定结果都是"未知关联"。** 实际效果是：每次遗忘都把本 installation 的**全部**段摘要和 journal 摘要正文清空（改为空字符串，不采用哈希替换），并标为 `redacted_by_forget`；journal 的计数和 run ID 等非正文字段保留。清空之后**不从原始消息重新生成**，`rebuildDreamJournal` 重建时，已清空的摘要仍然为空。以后如果真要实现某种依赖证明，必须另行设计并经过评审才能启用，在此之前下面的第 1、1b、2、3 步都按"未知关联"执行。摘要只给操作者看，V1 不注入模型上下文（见"非目标"），所以代价只是操作者看不到历史摘要。<br>没法从自由文本里精确删掉某一段，所以按下面的顺序整段处理：<br>1. 条目有来源时，**清空**来源范围覆盖到的那些段的 `summary` 正文（V1 只置空为空字符串，不用哈希替换，只保留审计元数据；2.8 统一措辞），再从剩余段摘要重建 journal；<br>**1b. 跨段保守清空（不短路）**：第 1 步找到并清掉原始来源段之后，**不能认为清理已经完成**。还要遍历其他所有自由文本摘要段。只有能证明某段与被遗忘条目 E **无关联**时才保留。「可证明无关联」必须建立**完整的内容依赖证明**，且该证明必须**强于**仅凭候选 ID 集合：`input_candidate_ids` 无交集只是必要条件，不是充分条件。空的 `input_candidate_ids` **不能**证明无关联——本段转写可以自由复述 E 的内容，即使范围内当时尚无候选。以下任一情形一律视为**未知关联** → 保守处理：没有输入清单；清单不完整；清单为空但该段有自由文本转写／摘要；清单里有来源未知的派生摘要；或无法证明转写／摘要正文不依赖 E。未知关联时**必须清空**该段 `summary` 正文（V1 只置空为空字符串），标为 `redacted_by_forget`，并从检索和激活中移除；**仅**标 `invalidated`／`redacted_by_forget` 而把正文留在数据库中**不满足 G3**。清空跨段摘要后，按剩余段摘要**重建 journal**（同步清空 journal 中已失效的正文）。其他来源、范围不同的段仍可能复述了 E，所以本步**必须执行**；C3 对输出中段摘要同样沿用本步；<br>2. 没有来源时（legacy），清空包含该条目标题或正文子串的摘要；<br>3. 两种办法都判断不了时，清空该 installation 的全部 Dream 摘要。<br>每一处被清空的摘要都标上 `redacted_by_forget` | M1 建表与输入清单，M2 实现清空与 1b |
| C5 | `conversation_messages` 里宿主写入的助手消息，类型为 `knowledge_candidate`、`control`、`announcement` | 确认提示、列表、汇总里复述的正文 | **M2 之后写入的**：写入时记下 `memory_refs`，遗忘时按引用删除。<br>**M2 之前写入的**（没有引用标记）：遗忘时扫描本 installation 里这三类消息中 `memory_refs` 为空的行，正文包含被遗忘条目的标题或正文（规范化后的子串匹配）就删除。如果标题和正文都短于 4 个字符，子串匹配不可靠，就**保守处理**：删除本 installation 所有没有引用标记的 `knowledge_candidate` 和 `control` 消息。这些消息最多保留 30 天，所以这条规则最迟在 M2 上线 30 天后就不再触发。<br>人类发出的原始消息不删，属于"不保证" | M2 |
| C6 | registry 里每日汇总的广播：投影表 `agent_announcements`、**事件表 `agent_announcement_events.payload_json`**，以及实施时盘点出来的其他含正文的列（投递计划表等） | 汇总里列出的条目标题 | 只改投影表会在事件里留下副本，而且重建投影会把旧正文恢复回来，所以**事件和投影都要改**。<br>workspace 的遗忘事务写一条 outbox 命令 `announcement_redact`，由 outbox worker 在一个 registry 事务里完成三件事：改写该广播所有事件的 `payload_json`，把正文和标题替换成"[已遗忘的内容已移除]"；追加一条不含正文的 `announcement.redacted` 事件；更新投影表。<br>**尚未投递**的汇总，在投递时会被"投递前校验"拦下并重新生成（见 M5）。已经发到钉钉等外部渠道的消息无法撤回，属于"不保证" | M5 |
| C7 | 成员设置 `member_settings` | 枚举值，比如回复语言 | 本人执行 `清除我的设置`，或者操作者执行 forget-subject 时，删除相关行 | M2 |
| C8 | `memory_injections`、`memory_tool_reads`、`memory_actions`、`memory_outbox` | 只存 ID、revision、摘要哈希和状态，**禁止存正文** | 不需要处理。表结构审查时检查这一点 | M2 / M4 / M5 / M6 |
| C9 | SQLite 的空闲页和 WAL | 删除之后的残留字节 | workspace 和 registry 两边做改写的事务都开启 `PRAGMA secure_delete=ON`，提交后执行 `wal_checkpoint(TRUNCATE)` | M2 |
| C10 | VoxLoom 自己生成的数据库副本，例如迁移备份、`workspace purge` 导出的文件 | 整库副本 | M2 实施时先**盘点**这些副本（在 `workspace-store.ts`、`registry.ts` 和 `cli.ts` 里查所有复制数据库的调用），写进清单。能覆盖到的副本随遗忘一起处理；覆盖不到的，写进 operators 文档，说明属于"不保证"。所有者自己的系统备份（比如 Time Machine）不在范围内 | M2 |
| C11 | 与被遗忘条目 E 有关、但**不属于 E** 的内容 | E 的来源消息 ID，以及其他独立条目里对 E 的复述 | **来源排除（2.8 扩大范围）**：遗忘 E 时，在同一个 workspace 事务里把 E 的 `source_refs` 中的消息 ID 写入 `forget_source_exclusions(message_id, forget_id, forget_epoch, created_at)`。排除适用于**所有**新组装的模型输入，范围和一致性边界见"遗忘后的学习输入隔离"。这张表只存 ID；原消息按 30 天留存规则删除时，对应的行一并删除。legacy 条目没有 `source_refs`，无法排除，在遗忘结果里写明"无来源，未排除"。<br>**关联报告（2.8 改为持久化）**：在同一个遗忘事务里，**先**用 E 的规范化标题和正文（长度 ≥ 4 字符的子串）扫描本 installation 所有其他条目（任何状态）的标题、正文和证据摘录，**再**清除 E 的正文。扫描结果写入 `memory_forget_reports(forget_id PRIMARY KEY, candidate_id, related_json, scan_status, created_at)`：`related_json` 是 `[{candidate_id, revision}]`，只存 ID 和 revision，不存正文；`scan_status` 取 `scanned` 或 `skipped_short_text`（标题和正文都短于 4 字符时）。<br>**cascade 只使用报告**：<br>• `knowledge forget --candidate E --cascade`：在同一个事务里先生成报告，再按报告遗忘 E 和报告里的每一条；<br>• `knowledge forget --cascade-from <forget_id>`：事后补做，**只读报告**，从不读取 E 已删除的正文。对报告里的每一条：当前 revision 和报告记录的一致，就执行遗忘（照常经过 `authorizeLifecycle(forget)`）；不一致，就跳过并报告"已变更，未处理"，由操作者自己检查。<br>F 被遗忘时，按正常的 G3 删除属于 F 的副本 | M2 |

**测试（M2 与 M5）。2.8 把 G3 的验收拆成三类，每类的断言都是唯一的：**

- **T1：没有其他独立条目包含 E 的文字**（彻底清除）。唯一标记只通过 E 以及 E 的副本写入：E 本身、Dream 输出、引用 E 的提示、引用 E 的汇总；任何人类原始消息和其他条目都不含这个标记。遗忘 E 并执行完 outbox 之后，按字节搜索 workspace 和 registry 的数据库文件及各自的 WAL，都**找不到**这个标记。
- **T1'：人类原始消息里也有这个标记**。不做整文件字节搜索，改为逐表断言：这个标记只出现在 `direction=inbound` 的原始消息里，其他所有位置都没有。
- **T2：存在独立条目 F，而且没有 cascade**（明确保留）。F 的正文包含 E 的标记，而且存在只引用 F 的提示消息。遗忘 E 之后，按表逐项断言：
  - 属于 E 的副本（按上面的边界，以 E 的 ID 或引用来定位）全部被清除；
  - 这个标记**只**出现在属于 F 的副本（F 这一行、F 的词项、只引用 F 的提示）和 inbound 原始消息里，出现的位置集合与预期的白名单**完全相等**；
  - F 仍然是 active，并出现在 `memory_forget_reports` 里；
  - 这一类不做整文件字节搜索，因为 F 被允许保留这个标记。
- **T3：cascade 之后联合清除**（fixture：F 在报告之后**没有**被改过）。
  - 分两种走法：(a) `--cascade` 与遗忘 E 在同一次操作里完成；(b) 先遗忘 E，之后用 `--cascade-from <forget_id>` 补做。
  - 两种走法完成之后，都按 T1 的标准做整文件字节搜索，找不到标记；
  - (b) 的过程中断言：补做时**没有**读取 E 的正文（E 的正文字段此时已为空，用桩函数证明没有代码去读它）。
- **T3'：revision 已变，跳过并保留**（2.9 从 T3 拆出，使用**另一个** fixture）。遗忘 E 之后编辑 F（F 的新正文仍含标记），再执行 `--cascade-from`：
  - F 被跳过，结果里报告"已变更，未处理"，F 仍是 active；
  - 按 T2 的方式逐表断言：属于 E 的副本全部清除，标记只出现在属于 F 的副本和 inbound 原始消息里；
  - 这一类**不**做整文件字节搜索，因为 F 被允许保留这个标记。
- **其他保留的测试**：
  - **遗忘时另一个段还没提交**：这个段的 `output_json` 里含有该条目，遗忘后被**整份删除**（2.8 修正了 2.7 残留的"被替换"措辞）；之后重跑这一段，不会产生该条目；
  - **跨段复述、清单为空**：跨段复述，以及输入清单为空但转写里复述了 E，已落盘和在途返回两种情形都要覆盖，断言存储里没有正文；
  - **在途 Dream**：遗忘期间的在途输出一律丢弃，下次重跑后正常提交；
  - **未提交段整份删除**：即使那份输出只是换了说法复述 E；
  - **全部摘要清空**：包括与 E 无关的段，重建 journal 之后仍然为空；
  - **广播事件重建**：从事件重建投影后，没有这个标记；
  - **M2 之前写入、没有引用标记的提示**：按子串删除；标题过短时按保守规则删除；
  - **汇总已排队、尚未投递时发生遗忘**：投递前被拦下，重新生成。
- 学习输入隔离的测试见下一节之后的"遗忘后的学习输入隔离"。

### 在途 Dream 与 `forget_epoch`（M1-a 落盘约束，M2 遗忘时递增）

每次遗忘在写入墓碑的**同一个 workspace 事务**里，把本 installation 的 `forget_epoch`（存于 `dream_state`，INTEGER，默认 0）加一。Dream 段开始处理时记下 `start_forget_epoch`，并持久化本段的 `input_candidate_ids`（输入清单：本段转写范围内已有候选的 ID 集合）。空数组只表示"当时范围内没有候选 ID"，**不**表示"清单完整且可证明与任意条目无关联"；若本段有自由文本转写，空清单视为**不完整的内容依赖**（与 C4 第 1b 步同口径）。

模型返回后的落盘与提交，在**同一个 IMMEDIATE 事务**里先读当前 `forget_epoch` 与新增墓碑：

- 若 `forget_epoch > start_forget_epoch`，且**无法证明**本段与新增墓碑条目无关联，则丢弃本次输出，段状态改为 `discarded_by_forget`，**不写入** `output_json`、不激活、不以 pending／草稿形式残留。「可证明无关联」沿用 C4 第 1b 步：仅凭候选 ID 无交集不够；空清单、不完整清单、清单为空但有自由文本转写、或不能排除转写复述了新墓碑条目时，一律视为无法证明 → **丢弃**（即使 `input_candidate_ids` 为空或不完整也丢弃）；
- 否则按原流程写入并提交。

该约束作用于**写入本身**，不只作用于激活。墓碑拦截激活不等于允许完整 `output_json` 重新落盘。

**V1 判定规则（2.7，P3）：** V1 不实现任何"证明无关联"的机制，因此上面的条件在 V1 中简化为：**只要 `forget_epoch > start_forget_epoch`，就丢弃**。`input_candidate_ids` 仍然照常持久化，留给以后的设计使用，但 V1 不拿它做任何放行判断。

**丢弃之后怎么办（2.7，P4）：** `discarded_by_forget` 按失败段处理：cursor 不越过它；下一次 Dream 从它开始，用新的 attempt 重跑。重跑按下一节"遗忘后的学习输入隔离"的 L1 到 L3 组装输入：排除被遗忘条目的来源消息和旧代次会话产出的助手消息，并换用新代次的 Dream 会话（2.8）。只过滤转写是不够的，旧会话会把遗忘前的输入通过历史回放带回来，这正是 Codex 独立审阅 2.7 的 B1。

### 遗忘后的学习输入隔离（2.8 新增，关闭 Codex 独立审阅 2.7 的 B1；M2 实施）

**问题**：只过滤本次转写是不够的。

- Dream 按 `${installationId}:dream:${day}` 复用会话（`src/dream/dream-service.ts:199`）；
- 观察者长期复用 `${installationId}:knowledge-observer`（`src/dispatch/dispatcher.ts:672`）；
- Runtime 会从会话快照组装 `conversation_memory`（`agent-core/src/agent-run/governed-assembly.ts:3074`），渲染时会把历史里的用户输入重新带回来（`agent-core/src/session-manager/session-context.ts:942-990`，最近 8 轮）。

所以就算新 attempt 的转写已经去掉了 E 的来源，旧会话仍会把遗忘前的输入回放给模型。

**名词**：

- **学习输入**：会产生候选或 observation 的模型输入或宿主输入。包括：Dream 的任何段（首次运行和重跑）、观察者窗口（非 @ 消息触发，`src/dispatch/dispatcher.ts:660-716`）、前台完成后的问答提议 `observeCompletedTurn`（每 5 轮或有强信号时，`dispatcher.ts:1166-1177`、`src/knowledge/dynamic-service.ts:56`）、`沉淀一下`、👍 反馈提议（它的问题和回答），以及 M6 起的 `group_memory.propose`（它在前台运行里调用，按前台规则处理）。2.10 更正：2.9 以前说的"每 5 轮问答提议"指的是 `observeCompletedTurn`，它和观察者是两个不同的入口。
- **遗忘代次 n**：`dream_state.forget_epoch` 的当前值。每次遗忘，都在写墓碑和排除集合的**同一个 workspace 事务**里把它加一。
- **排除集合 X(n)**：`forget_source_exclusions` 里 `forget_epoch ≤ n` 的所有消息 ID。

**规则 L1：输入快照、排除集合和代次在同一个快照里确定。**

- 组装任何学习输入时，在**同一个 workspace 读事务**里一次性读出：当前代次 n、X(n)、要用的消息（以及 Dream 段的边界），然后在内存里过滤出输入。
- 学习运行开始前，在一个写事务里重新读一次代次：
  - 如果已经不是 n，就丢弃刚才组装的输入，从头再来；
  - 如果仍是 n，就持久化 `start_forget_epoch = n` 和输入摘要 `input_digest`（Dream 写入 `dream_chunks`；观察者写入 `observer_passes(pass_id, start_forget_epoch, input_digest, status)`，这是 M2 新增的表）。
- 输入**不跨代次缓存**：重试和崩溃恢复都从头组装。M1-a 允许"复用已落盘的 `output_json`"，前提是它的 `start_forget_epoch` 等于当前代次；否则 C3 在遗忘时已经把它删掉了。
- 运行结束时，写结果的事务（Dream 的提交事务，观察者创建候选的事务）再核对一次代次：不等于 `start_forget_epoch` 就丢弃结果（Dream 记为 `discarded_by_forget`，观察者记为 `observer_passes.status = discarded_by_forget`），不写任何候选，也不在群里发提示。这一步是 L7"学习写入的最终门禁"在 Dream 和观察者上的具体形式，L7 把同样的校验推广到所有自动候选入口（2.9）。

**规则 L2：学习输入的过滤内容。** 在代次 n 下组装的学习输入，要排除以下三类消息：

- (a) X(n) 里的消息；
- (b) 助手消息中 `source_forget_epoch < n` 的，也就是来源代次（L6：产出它的运行受理时冻结的输入代次）早于当前代次的消息，其中包括遗忘时正在执行的运行、遗忘前已受理的编码任务后续产出的消息（含宿主合成的 `coding-context:*`、`coding-result-context:*` 消息）；
- (c) `source_forget_epoch` 为空的助手消息，也就是来源代次无法确定的消息，一律排除（2.9 改写）。M2 迁移时，存量助手消息回填为 0：M2 之前根本没有遗忘，所以 0 就是它们准确的来源代次，第一次遗忘之后它们按 (b) 被排除。M2 之后写入的行，宿主必须按 L6 写入来源代次；写不出来时留空，按本条排除，**不能**默认填当前代次。

代价：遗忘之后，更早的机器人回复不再用于学习，也不能再用 👍 从这些回复生成候选。这是有意的取舍，学习主要依据人类消息。

**规则 L2'：过滤之后为空的输入有确定的终态（2.8，吸收非阻塞意见 5）。**

- Dream 段按 L2 过滤之后一条消息都不剩：
  - 不调用模型，也不创建 Runtime 会话；
  - 在一个 IMMEDIATE 事务里（同样核对代次）把段状态改为 `committed`，不写任何条目，`summary` 为空字符串，`excluded_count = message_count`，`committed_dream_day` 取当天，`output_json` 写为 `{entries:[]}`，`runtime_run_id` 为空（2.9 写明）；cursor 推进到段终点；journal 按 M1-a 的派生规则重算，这个段计入段数，但不向 run ID 列表加任何值；
  - `dream_journal` 当天那一行新增计数 `excluded_message_count`，与 `message_count` 分开，不计入失败，也不计入过期；
  - 它**不是** `expired`（`expired` 专指消息按留存规则被删），也**不是** `discarded_by_forget`，所以不会无限重跑。
- 只排除了一部分时，照常调用模型，`excluded_count` 记下被排除的条数，journal 同样累计。
- 观察者窗口过滤之后为空时，不运行模型，`observer_passes.status = skipped_all_excluded`。

**规则 L3：会话按代次分开。**

- **Dream**：会话 scope 改为 `${installationId}:dream:${day}:fe${n}`；
- **观察者**：会话 scope 改为 `${installationId}:knowledge-observer:fe${n}`；
- 代次一变，两者自然换成新会话，旧会话不再被使用。不需要额外的作废写入，也不依赖 `memorySessionGuard`。
- **前台会话**：`runtime_sessions` 新增一列 `created_forget_epoch`（registry v45），创建和替换时都写入当时读到的 n。`memorySessionGuard` 增加一条规则：前台会话的 `created_forget_epoch` 小于当前代次，就不可复用，要作废并换新会话。
  - 这条规则在 M2 就生效，不依赖 M4 的精确追踪，M4 之后也继续生效（它防的是历史回放，而不是某个条目被注入过）；
  - `hasPendingQuestion`（dispatcher 的预检查）同样把 `created_forget_epoch` 小于当前代次的会话当作不存在，与 M1-e 对作废会话的处理一致。旧会话里的追问因此被放弃，这一点写进 operators 文档；
  - `replaceRuntimeSession` 替换会话时写入本次输入快照的 n（L4），见 M1-e 的替换语义；
  - **`created_forget_epoch` 只用于判断会话能否复用，从不用来给输出贴代次**（2.9）。这一行会被 `replaceRuntimeSession` 覆盖，旧运行在替换之后才结束、或者重启后恢复时，已经读不到它当初的值。输出的代次一律来自 L6 的 `runtime_run_lineage`；
  - 代价：每次遗忘之后，该 installation 所有人的前台对话连续性会断一次。遗忘是低频操作，而且由操作者或本人发起，可以接受。
- **编码任务会话不轮换**，以保证任务能连续完成。编码任务的来源代次在任务受理时冻结，续跑、重试、Plan→Build 都不刷新（L6），所以遗忘之后的输出按 L2(b) 不进入学习输入，也过不了 L7。
- **读代次和建会话之间发生遗忘**：由 L4 的一致性规则处理，输入代次和会话代次不相等就重新组装（2.9 取代 2.8 的"下次复用时再作废"）。

**规则 L4：前台输入按 L2 同样过滤，而且输入代次必须等于会话代次（2.9 重写，关闭 B1-a 第 1 条）。**

前台运行组装最近上下文（`recentConversationContext`）、未答请求上下文和编码上下文时，同样排除 L2 的 (a)(b)(c) 三类消息。只排除 X(n) 不够：旧的机器人回复里可能复述过 E，进入新会话之后，模型可能在新回答里再说一遍。

现有代码是 dispatcher 先组装上下文（`src/dispatch/dispatcher.ts:1051-1063`），再调用 `RuntimeHost.run`，由后者选择或创建会话（`src/runtime/runtime-host.ts:742-753` 的 `#ensureSession`）。2.8 没有约束这两步之间的代次，旧输入可能被交给遗忘之后新建的会话。2.9 规定下面的顺序，每一步都不能省：

1. **组装**：在同一个 workspace 读事务里读出当前代次 n、X(n)、要用的消息，组装全部前台上下文（M4 起还包括注入候选）。这份输入快照的代次就是 n。
2. **选会话**（`RuntimeHost` 拆出单独的会话解析步骤，dispatcher 带着 n 调用）：
   - 重新读一次当前代次 c。c ≠ n：输入已经过时，丢弃，回到第 1 步；
   - 已有会话的 `created_forget_epoch` 等于 n，并通过其他复用检查：复用；
   - 已有会话的 `created_forget_epoch` 小于 n 或为空：替换成新会话，`created_forget_epoch = n`；
   - 已有会话的 `created_forget_epoch` 大于 n（另一个并发运行已经换了新会话）：输入已经过时，回到第 1 步。
3. **冻结**：在受理冻结记录里写入 `source_forget_epoch = n` 和选中的 `runtime_session_id`（M1-e；M4 起先写 workspace 冻结行，再写 registry）。写完之后在 workspace 再读一次代次，不等于 n 就删掉这条还没提交过的冻结记录，回到第 1 步。M4 起，这次核对放进写 workspace 冻结行的那个写事务里完成。
4. **提交**：必须使用第 3 步冻结的 `runtime_session_id`，**不能**在提交时重新按 scope 解析会话、换成别的会话（2.10 写明）。

第 1 步到第 3 步最多重来 3 次，仍然不一致就让这个 inbox 保持可重试，错误记为 `forget_epoch_churn`，由下一次调度处理。

**这套顺序保证两个不变量：**

- **I1**：一个会话收到的每一份输入，组装时的代次都等于这个会话的 `created_forget_epoch`。所以代次为 n+1 的会话里，永远没有在 n 下组装的输入，历史回放也就带不回遗忘前的内容。
- **I2**：每个被受理的运行，来源代次 = 输入代次 = 会话代次，而且在提交之前就已经冻结。

第 3 步的核对和 Runtime 受理之间仍然可能发生遗忘。这时这次运行用的是 n 下的输入，来源代次也记为 n，所以它的输出按 L2(b) 和 L7 被排除；它用的会话代次也是 n，下次复用前会被 guard 作废。竞态只会让代次**偏旧**，不会把旧输入标成新代次。

原始消息本身仍然保存，属于"不保证"的范围。

**规则 L5：M2 新增字段（2.9 改写）。**

- `conversation_messages.source_forget_epoch`：**来源代次**，取值规则见 L6。2.8 叫 `session_forget_epoch`，取的是会话行上的 `created_forget_epoch`；会话行会被替换覆盖，2.9 改为取 `runtime_run_lineage` 里的不可变值。
- `runtime_sessions.created_forget_epoch`：只用于会话复用判断。
- `inbox_run_admissions.source_forget_epoch`：L4 第 3 步冻结的输入代次。
- `runtime_run_lineage`：见 L6。
- 编码任务的来源代次：workspace 的 intake 决定记录、逻辑编码任务记录、编码运行记录各新增 `source_forget_epoch`，见 L8（2.10）。

**规则 L6：来源代次，按运行持久化，不可变（2.9 新增，关闭 B1-a 第 2、3 条）。**

- **记录**：registry 新表 `runtime_run_lineage(runtime_run_id PRIMARY KEY, installation_id, session_scope_id, runtime_session_id, source_forget_epoch, source_kind, inbox_id, coding_task_id, created_at)`。`source_kind` 目前只取 `foreground`（2.10：编码任务和委派的运行不写这张表，它们的代次记录在 workspace，见 L8）。
  - 在把 `inbox_run_admissions.accepted_run_id` 写入的**同一个 registry 事务**里插入，`source_forget_epoch` 从这条受理记录复制；
  - **只追加**：用 `BEFORE UPDATE` 触发器拒绝任何更新。同一个 `runtime_run_id` 重复插入时，比较**完整身份**：`installation_id`、`session_scope_id`、`runtime_session_id`、`source_forget_epoch`、`source_kind`、`inbox_id`、`coding_task_id` 全部相同才算幂等；任何一项不同都报错，不能静默接受（2.10）；
  - 它独立于 `runtime_sessions`，`replaceRuntimeSession` 覆盖会话行不影响它；
  - **保留期（2.10 改写）**：从运行的**终态时间**开始计 30 天，还没结束的运行不清理。运行可能比受理晚很久才产出回复，如果从受理时开始计，就会出现 lineage 已清理、新回复仍在留存期内的情况。行被清理之后，再查询就是"无法确定"；
  - **清理不影响已经复制出去的代次**：宿主写消息时已经把代次复制到 `conversation_messages.source_forget_epoch`，之后读消息只用这个字段，**不**再回查 lineage。所以 lineage 清理之后，已写好的消息仍然保留可靠的代次；只有"写消息的时候 lineage 已经缺失"才会让消息的代次为空。
- **取值来源，一律是受理时冻结的值，从不取当前值**：
  - 前台运行：`inbox_run_admissions.source_forget_epoch`（L4 第 3 步）；
  - 编码任务和远程委派：见 L8。2.9 写的是"从发起它的那次前台运行的 lineage 复制"，但按现有源码，这些任务是 intake 直接受理的，并没有这样一次前台运行（2.10 更正）；
  - Dream 和观察者：分别是 `dream_chunks.start_forget_epoch` 和 `observer_passes.start_forget_epoch`，它们不经过前台受理，不写 lineage。
- **谁使用它**：
  - 宿主把 Runtime 的助手回复写进 `conversation_messages` 时，按 `runtime_run_id` 查 lineage，写入 `source_forget_epoch`；
  - 宿主合成的编码任务消息（`src/coding/task-context.ts` 的 `coding-context:*` 和 `coding-result-context:*`），取任务记录上的 `source_forget_epoch`（L8）；
  - intake 路由直接回复的消息（`dispatcher.ts:814-821` 以 `${route.kind}:${inboxId}` 写入的确认、澄清、拒绝），取 intake 输入的代次（L8）。确认消息里有模型生成的任务摘要，不能按控制类消息取当前代次（2.10）；
  - 宿主自己生成的控制类消息（确认提示、列表），取写入时的当前代次。它们不是模型输出，而且按 C5 带着 `memory_refs`，遗忘时会被删除；
  - 问答提议、👍 反馈、编码结果投影、`group_memory.propose`：见 L7。
- **查不到就是无法确定**：lineage 缺失、任务记录上没有代次、消息的 `source_forget_epoch` 为空，一律按"无法确定"处理：不进入学习输入（L2(c)），也过不了 L7。**任何地方都不能用当前代次去补。**
- **恢复路径**：
  - 运行被受理之后、本地还没绑定就崩溃，之后会话行又被替换：恢复时 `lookup_submission` 命中，从**受理记录**复制代次写入 lineage，绝不从当前会话行或当前代次推导；
  - lookup 命中的运行保留原代次，**不能**重新贴标签，即使当前代次已经更高；
  - lookup 未命中而代次已经变化：按 M1-e 的遗忘代次分支重新组装（见 M1-e）。

**规则 L7：学习写入的最终门禁（2.9 新增，关闭 B1-b，并把 L1 的最后一步推广到所有入口）。**

所有**自动**产生候选的入口，在 `MemoryLifecycleService` 里**创建候选的那一个 workspace IMMEDIATE 事务**中执行同一个检查 `assertLearningEpoch(source_forget_epoch)`：

- 读出当前 `dream_state.forget_epoch`。来源代次是不可变值，可以在进入这个事务之前从 registry 的 lineage 或 workspace 的记录里读出，不构成跨库竞态；会变化的只有当前代次，它必须在这个事务里读；
- 调用方传入的 `source_forget_epoch` 为空，或者不等于当前代次：**拒绝写入**。不创建候选（任何状态都不创建），不在群里发提示，只写一条不含正文的审计事件，原因 `stale_forget_epoch` 或 `unknown_forget_epoch`；
- 同一个事务里还要确认引用到的人类来源消息都不在 X(当前代次) 里；
- 检查通过之后才做墓碑检查和写入。**墓碑检查不能替代这一步**：换标题、换说法的改写可以低于近似匹配阈值。

各入口传入的来源代次：

| 入口 | 来源代次 |
|---|---|
| Dream | 段的 `start_forget_epoch`（已有，L1） |
| **观察者**：非 @ 消息触发，条件是强信号或 inbound 消息数是 5 的倍数（`src/dispatch/dispatcher.ts:660-716`），先调用 `analyzeKnowledge`，失败时用 `fallbackKnowledgeObservation` 从同一个窗口生成草稿 | `observer_passes.start_forget_epoch`（L1）。`observer_passes` 行在调用 `analyzeKnowledge` **之前**写入；fallback 使用同一个窗口，所以沿用这一行的代次，不另取当前值；这一行没写成时，不走 fallback，也不写候选（2.10） |
| **前台完成后的问答提议** `observeCompletedTurn`：前台运行完成后，按已完成的助手回复数每 5 轮一次，或有强信号时触发（`dispatcher.ts:1166-1177`，`dynamic-service.ts:56`）。它**没有** `observer_passes` | **产出这条回答的 `run.runtimeRunId` 的 lineage 代次**（L6）。回答直接取 `run.resultText`，不经过 `conversation_messages`，所以只能按运行 ID 查 lineage；不取观察者 pass，也不取当前代次。问题取本条 inbound 消息，它不能在 X(当前代次) 里；`sourceMessageIds` 取最近 12 条消息的 ID，写入候选前去掉 X(当前代次) 里的 ID，以及来源代次不等于当前代次或为空的助手消息 ID（2.10 新增这一行） |
| `沉淀一下`（`src/knowledge/dynamic-service.ts` 的 `handleControl`：取最后一条人类消息和最后一条助手回复） | 这条助手回复的 `source_forget_epoch`。虽然由人发起，但正文是模型输出，所以受门禁约束；那条人类消息也不能在 X(当前代次) 里 |
| 👍 反馈，普通回复分支（`src/app.ts` 按 inbox 反查的分支） | 答案取自 `task.publicProjection.summary` 时用编码任务的代次；取自助手消息时用该消息的 `source_forget_epoch` |
| 👍 反馈，编码交付分支（`src/app.ts` 按 coding delivery 反查、使用 `result.summary` 的分支） | 编码任务的代次，**不**依赖有没有对应的聊天消息 |
| `group_memory.propose`（M6） | 授权记录里继承下来的 `source_forget_epoch`，见 M6 |

**不受这条门禁约束的**：操作者在控制台或 CLI 里直接输入正文的写入，以及群内指令 `确认沉淀` 对已有 pending 条目的确认。这些正文由人直接提供或早已存在，不是某次运行的输出。已有 pending 条目在遗忘时的处理见 C11 和 G1。

**不要求**取消遗忘前的运行，也不收回它们的其他工具能力；只保证旧代次的输出不能产生新的记忆候选。

**规则 L8：编码任务与远程委派的来源代次（2.10 新增，关闭 Codex 复审 2.9 的 blocker 2）。**

**现有源码里的实际路径**：

- dispatcher 先组装 intake 的 `conversationContext`（`src/dispatch/dispatcher.ts:788-812`，最近 12 条消息取 8 条），再调用 intake 路由；
- intake 路由通过 `DurableIntakeService` 在 scope `intake:${inboxId}` 上运行一次模型（`src/dispatch/intake-router.ts:278-318`），决定按 inbox 落盘（`src/intake/intake-events.ts` 的 `recordSuccess`），重放时直接复用已落盘的决定（`src/intake/intake-service.ts` 的 `resolveRecorded` / `recordReplay`）；
- 然后直接受理任务：委派用 `admitDelegated`（`intake-router.ts:383`，`src/coding/task-service.ts:548`），本地编码用 `admitForIntake`（`intake-router.ts:434`，`task-service.ts:754`）；
- 两处受理都以 `parentRuntimeRunId: ""` 创建任务（`task-service.ts:472`、`:692`）。`parentRuntimeRunId` 是任务**自己的**编码运行 ID，由 `task-runner.ts:469` 在运行开始后写入，不是前台父运行；
- 普通前台回答的 `RuntimeHost.run`（`dispatcher.ts:1076`）只在路由结果为 `assistant` 时才执行，编码和委派路径不经过它。

所以"有父前台运行 lineage"的任务在现有源码里**不存在**，所有编码任务和委派都属于"intake 直接受理"。

**直接受理的任务：在组装 intake 输入时冻结代次。**

1. **组装**：dispatcher 在同一个 workspace 读事务里读出当前代次 n、X(n)，按 L2 的 (a)(b)(c) 过滤后组装 intake 的 `conversationContext`。这份输入的代次就是 n。
2. **intake 会话按代次分开**：intake 的会话 scope 改为 `intake:${inboxId}:fe${n}`。intake 还没落盘就崩溃或超时时，重试会重新组装；如果期间发生了遗忘，重试用的是新代次的 scope，不会通过历史回放看到旧输入。
3. **随决定落盘**：`recordSuccess` 写入的 intake 决定记录新增 `source_forget_epoch = n`，也就是第 1 步的输入代次，**不**在落盘时重读当前代次。重放复用已落盘的决定时，也原样沿用它的代次。
   - 这里按"偏旧即安全"处理：决定落盘之前如果发生了遗忘，这个决定和由它受理的任务都带着旧代次 n，输出不进入学习，也不能写成候选；不需要重新运行 intake。
   - intake 失败、延期（`recordFailure`、`recordDeferred`）没有决定，不需要代次；下一次重试从第 1 步重新组装。
4. **写进任务**：`admitForIntake` 和 `admitDelegated` 在创建逻辑任务的**同一个 workspace 事务**里，把决定记录上的 `source_forget_epoch` 写进逻辑任务记录。**不能**在任务受理之后再补取当前代次。
5. **引用的旧结果**：受理时按消息文本找到的 `referenceResultIds`（`intake-router.ts` 调用 `referenceResultIdsForMessage`）会成为 attempt 的输入。只保留来源代次等于 n 的结果；更早或无法确定的结果不作为输入（G2 ②），并在确认消息里说明"引用的旧结果因为之后发生过遗忘，已不可用"。
6. **intake 路由的直接回复**（确认、澄清、拒绝，`dispatcher.ts:814-821`）写入 `conversation_messages` 时，`source_forget_epoch` 取 n（见 L6）。

**继承，不刷新**：任务之后的所有 attempt、续跑、操作者重试（`operator.retry`）、激活重发（`operator.activation_resend`）、Plan→Build 后继、远程委派的执行结果，以及结果投影（`result.summary`、`publicProjection`、`coding-context:*`、`coding-result-context:*` 消息），一律使用逻辑任务上的 `source_forget_epoch`。attempt 的输入在受理时已经冻结（`task-runner.ts:144` 读取 `listCodingAttemptInputs`）；以后如果在运行时新增从 workspace 组装的输入，必须按当前代次过滤（更严格），但代次标签仍然用任务上的值。

**编码运行的代次写在哪里、什么时候写**：

- 编码运行不经过前台的 `inbox_run_admissions`，**不写** `runtime_run_lineage`；
- `task-runner.ts` 的 `onStarted` 回调在一个 workspace 事务里调用 `recordCodingTaskRun` 记录运行（父运行、替换运行、子运行都是）。就在这个事务里，从逻辑任务复制 `source_forget_epoch` 写到这条编码运行记录上。任务、attempt、运行记录在同一个 workspace 库里，没有跨库问题；
- 运行被 Runtime 受理、但 `onStarted` 还没记录就崩溃：恢复时按现有的 `existingSessionId` / `existingRunId` 找回运行再记录，代次仍从任务复制，与运行本身无关；
- **查询顺序（2.10.1 写死，C3）**：按 `runtimeRunId` 查来源代次只能通过一个函数 `resolveSourceEpoch(installationId, runtimeRunId)`，而且严格按下面的顺序，命中就停：
  1. registry 的 `runtime_run_lineage`（前台运行）；
  2. workspace 的编码运行记录（编码任务和委派的运行）；
  3. 都没有命中：返回"无法确定"，调用方按 L2(c) 和 L7 拒绝学习。
  - 其他代码不能自己去查这两张表，也不能在查不到时改用当前代次、会话行或观察者 pass；
  - 函数严格短路：第 1 步命中就返回，不查第 2 步，所以它**不**负责发现"同一个 ID 两处都有"（2.10.2 删除 2.10.1 的这条要求，它与短路互相矛盾）。如果以后需要诊断重复归属，另设一个独立的一致性检查（例如 `voxloom doctor` 的一项），不属于本轮通过条件；
  - 以后新增第三种运行类型，必须修订本计划，给它在这个顺序里明确排一个位置，不能另开查询入口。

**永久约束（2.10.1 写明）：以后如果新增"从前台运行内部创建任务"的路径**（比如通过工具调用），任务的代次必须从那次前台运行的 lineage 复制，查不到就留空，**不能**取当前代次。在此之前，L8 的 intake 冻结是唯一来源。为了让这条约束在代码层面生效：`admitForIntake`、`admitDelegated` 以及以后任何任务受理接口，都必须有一个**必填、没有默认值**的参数 `sourceForgetEpoch: number | null`，由调用方显式传入；受理接口内部不读当前代次。

**正常路径不会被误判为无法确定**：新受理、没有经历遗忘的任务，代次等于 intake 输入代次，也等于当前代次，所以它的合成消息正常进入学习输入，👍 也能正常生成候选。只有遗忘前受理、遗忘后完成的任务，才按已经接受的取舍不再学习。

**测试。** 测试断言的是 **Runtime 最终发给模型的请求**：通过 `RuntimeHostOptions.modelGateway` 注入一个会记录请求的模型网关，断言**完整请求体**（系统指令、`conversation_memory`、历史消息、本轮 message）里都没有唯一标记 M。只检查宿主传入的 `message` 不算通过。

- **同日重跑**：Dream 段 S 已经带着 E 的来源（含 M）运行过一次。遗忘 E 之后，S 被丢弃并在同一天重跑。重跑的完整模型请求里没有 M，所用的会话 scope 带着新的 `fe`；
- **观察者的下一个窗口**：观察者在代次 n 下处理过含 M 的窗口。遗忘 E 之后，下一次观察者运行的完整模型请求里没有 M，所用的是新会话；
- **首次运行的 planned 段**：E 由观察者产生，它的来源还没有被 Dream 处理过。遗忘 E 之后，包含这些来源的 planned 段**首次**运行时，完整模型请求里没有 M；
- **快照边界**：在"读完输入"和"持久化 `start_forget_epoch`"之间注入一次遗忘，断言会从头重新组装；在运行结束、提交之前注入一次遗忘，断言结果被丢弃，没有候选，也没有提示；
- **前台轮换**：遗忘之后，`${inst}:foreground` 和 `${inst}:foreground:${sender}` 两种前台会话的下一次运行都使用新会话；完整模型请求里的 `conversation_memory` 不含遗忘前的回合，最近上下文里既没有 X(n) 的消息，也没有遗忘前会话产出、复述了 M 的机器人回复；
- **旧追问**：遗忘前某个前台会话里有未答追问，遗忘之后 `hasPendingQuestion` 返回 false，新消息正常路由；
- **L2(b)**：一个遗忘前受理的编码任务在遗忘之后产出了含 M 的回复，下一次观察者和 Dream 的输入里都没有这条回复，宿主合成的 `coding-result-context` 消息也没有；
- **👍 反馈**：对遗忘前的一条回答点 👍，不生成候选，审计原因为 `stale_forget_epoch`；
- **问答提议**：遗忘之后的问答提议只使用本轮的问题和回答，本轮回答来自新会话；
- **全部排除的段**：某个 planned 段的消息全部在 X(n) 里。运行 Dream：记录网关收到 **0** 次请求；段为 `committed`，`excluded_count = message_count`，没有条目；cursor 越过它；journal 的 `excluded_message_count` 等于该段条数，当天状态不因它变成 `failed` 或 `partial`；再运行一次 Dream，不会重跑它；
- **部分排除的段**：完整模型请求里只有未排除的消息，`excluded_count` 正确。

**2.9 新增：B1-a 的最低验收**（这些用例同时断言存储写入，不只断言模型请求）：

- **前台：读完上下文之后遗忘，再选会话**。在 L4 第 1 步完成、第 2 步开始之前注入一次遗忘。断言：第一次组装的输入被丢弃并重新组装；记录网关里，`created_forget_epoch = n+1` 的会话收到的所有请求都不含 M；Runtime 里不存在一个 n+1 的会话收到过 n 下组装的输入（按会话 ID 分组检查所有请求）；这次运行的 lineage 代次为 n+1；
- **前台：冻结之后、最后一次核对之前遗忘**（2.10 拆成两个时间点）。在 L4 第 3 步写完冻结记录、做最后一次代次核对之前注入一次遗忘：核对失败，冻结记录被删掉，重新组装，Runtime 只收到一次提交，lineage 代次为 n+1；
- **前台：最后一次核对之后、Runtime 受理之前遗忘**（2.10 新增）。核对已经通过，此时注入一次遗忘：允许这次运行以旧代次被受理，提交使用第 3 步冻结的旧会话；lineage 写入 n，**不**刷新成 n+1；它的回复 `source_forget_epoch = n`，不进入之后的观察者、Dream 请求，经 `observeCompletedTurn` 和 👍 都不生成候选；下一次前台运行不复用这个会话；
- **旧运行受理后崩溃，会话行被替换，再恢复**。运行 R 在 n 下受理；本地还没绑定就崩溃；之后发生遗忘，同一个 scope 的会话被替换成 n+1 的新会话；恢复 R：lookup 命中，lineage 写入 n（不是 n+1）；R 的回复写进 `conversation_messages` 时 `source_forget_epoch = n`；之后的观察者、Dream、问答提议的模型请求里都没有这条回复，对它点 👍 也不生成候选；
- **冻结后未提交即遗忘，lookup 未命中**。重启恢复：lookup 未命中，冻结的 `source_forget_epoch` 小于当前代次，按 M1-e 的遗忘代次分支重新组装、重新冻结，Runtime 只收到一次提交，请求里没有 M；M4 起，旧批次的冻结行全部为 `dropped_before_submit`（原因 `forget_epoch_changed`），不会被改回 `submitted`（#8 的规则不变）；
- **旧编码结果、没有聊天消息，两条 👍 分支都不产生候选**。编码任务在 n 下受理，遗忘之后才完成；删除它的 `coding-result:*` 聊天消息，只保留任务结果。分别从编码交付分支（`result.summary`）和普通回复分支（`task.publicProjection.summary`）点 👍：都不生成候选，审计原因为 `stale_forget_epoch`；
- **来源无法确定**（2.10 改写 fixture）：让某次运行在宿主**写入回复消息之前** lineage 就已缺失（测试里直接删掉那一行），宿主写消息时查不到，消息的 `source_forget_epoch` 因此为空；对它点 👍：不生成候选，原因 `unknown_forget_epoch`；这条回复不进入任何学习输入；
- **lineage 清理不影响已写入的消息**（2.10）：回复写入、代次已复制之后再清理 lineage，消息的 `source_forget_epoch` 不变，照常参与学习；
- **lineage 完整身份**（2.10）：同一个 `runtime_run_id` 以相同代次、不同 `runtime_session_id`（或不同 `inbox_id`）重复插入，报错；
- **lineage 保留期**（2.10）：一个运行受理 31 天后才产出回复，这期间它的 lineage 没有被清理，回复带着正确代次写入。

**2.9 新增：B1-b 的验收**（证明拒绝来自代次校验，而不是碰巧被墓碑挡住）：

- 共用的 fixture：E 的标题和正文含标记 M。改写 P 使用**不同的标题**，正文是 E 的改写，测试先直接调用墓碑匹配函数，断言 P 与 E 的墓碑**不匹配**（Jaccard 低于 0.8，标题不同）；
- **正对照**：来源代次等于当前代次的写入提交 P，得到 pending。这证明 P 本身不会被墓碑挡住；
- **`group_memory.propose`**：运行 R 在 n 下受理，读过 E；遗忘 E，代次变为 n+1，没有 rebind；R 继续执行并调用 `group_memory.propose` 提交 P。断言：授权检查通过（`binding_epoch` 仍然一致），但写入被拒绝，原因 `stale_forget_epoch`；没有任何状态的候选；群里没有提示；
- **续跑和 Plan→Build**：R 的续跑、以及从 R 派生的 Plan→Build 后继，在 n+1 下调用 `group_memory.propose` 提交 P，同样被拒绝；它们的授权记录上的 `source_forget_epoch` 仍然是 n；
- **问答提议和 👍**：用同一个 P 作为回答内容，分别走问答提议和两条 👍 分支，来源代次为 n：都被拒绝，原因 `stale_forget_epoch`；
- **经真实入口的 `observeCompletedTurn`**（2.10，不直接调用生命周期服务）：用真实的 dispatcher 处理一条 @ 消息，Runtime 用桩返回回答，完成后由 `dispatcher.ts` 自己调用 `observeCompletedTurn`，并用强信号保证触发：
  - **正向**：没有遗忘，回答为 P，得到 pending 候选，候选的 `source_refs` 不含 X 里的 ID；
  - **反向**：同样的流程，但在 L4 第 3 步的最后一次核对之后、运行完成之前注入遗忘，运行的 lineage 为 n，当前为 n+1；回答为 P（不同标题、低于近似匹配阈值），不生成候选，审计原因 `stale_forget_epoch`，而墓碑匹配函数对 P 返回不匹配；
  - **固定 fixture `F-OCT-PASS`：观察者 pass 代次是当前的，回答所在运行的 lineage 是旧的**（2.10.1，C1，Codex 列出的实现前条件第 1 项）。全部经过真实的 dispatcher，Runtime 用桩，可以控制运行完成的时刻：
    1. @ 消息 I1 的前台运行 R 在代次 n 下通过 L4 第 3 步的最后一次核对，被 Runtime 受理，lineage(R) = n；桩让 R 暂不完成；
    2. 遗忘 E，当前代次变为 n+1；
    3. 非 @ 消息 I2 **不带强信号**（`knowledgeSignalKind(I2) === null`），靠周期条件触发观察者（2.10.2 修正）：事先布置 inbound 消息数，使 I2 计入之后 `workspace.inboundMessageCount() % 5 === 0`（`src/dispatch/dispatcher.ts:666-668`；I1 也是 inbound，布置时一并计入）。观察者在 n+1 下写入一行 `observer_passes`；桩让 `analyzeKnowledge` 返回 null。没有强信号时 fallback 为 null（`dispatcher.ts:690-694`），所以 I2 **确实**不产生候选，也不发确认提示；
       - 2.10.1 写的是"强信号 + `analyzeKnowledge` 返回空"，这不成立：有强信号时 dispatcher 会构造 fallback，`fallbackKnowledgeObservation`（`src/knowledge/conversation-observer.ts:100-127`）总是返回草稿，I2 会产生候选和提示，零候选、零提示的断言因此不可靠。fallback 的现有行为保持不变；
    4. 放行 R。R 的回答为 P（不同标题、低于近似匹配阈值）；I1 的文本带强信号（`knowledgeSignalKind(I1)` 非空），保证 `observeCompletedTurn` 不受五轮阈值影响而触发。dispatcher 自己调用 `observeCompletedTurn`。

    进入第 4 步之前先断言前提成立：观察者确实被 I2 的周期条件触发（有一行新的 `observer_passes`，且 I2 没有强信号）；这一行的 `start_forget_epoch == n+1 ==` 当前代次；`resolveSourceEpoch(R) == n`；第 3 步之后候选表没有新行，群里也没有新的确认提示。

    **失败断言**（任何一条不成立，测试就失败）：
    - 没有生成任何状态的候选；候选表的行数在第 4 步前后不变；
    - 审计事件记录拒绝，原因为 `stale_forget_epoch`，其中记录的来源代次是 n，**不是** n+1；
    - 用桩包住 `assertLearningEpoch`，它收到的参数等于 `resolveSourceEpoch(R)`（n），而不是任何一行 `observer_passes` 的代次；
    - 群里没有候选确认提示，R 的回复末尾也没有追加确认文字；
    - 对照组：同样的四步，但第 2 步不遗忘，结果生成 pending 候选。这证明 P 本身能写入，拒绝只来自代次；
- **观察者 fallback**（2.10）：观察者窗口在 n 下写入 pass，`analyzeKnowledge` 失败，调用前注入遗忘；fallback 草稿被拒绝，原因 `stale_forget_epoch`；没有遗忘时 fallback 正常生成候选；
- **门禁在写事务里**：在"读完来源代次"和"创建候选的事务"之间注入一次遗忘，写入被拒绝。

**2.10 新增：L8 的验收**（没有父前台运行的路径，全部经过真实的 dispatcher 和 intake 路由，Runtime 用桩）：

- **固定 fixture `F-INTAKE-OK`：本地编码，无遗忘，正向**（2.10.1，C2；"正常任务仍可学习"是关闭条件，这个用例失败就不算关闭）。intake 决定为本地编码任务，经 `admitForIntake` 受理，全程没有遗忘。逐层断言代次：
    - 断言没有经过 `RuntimeHost.run` 的前台回答，也没有任何 `runtime_run_lineage` 行属于这个任务；
    - intake 输入代次 = n；intake 决定记录的 `source_forget_epoch` = n；
    - 逻辑任务的 `source_forget_epoch` = n；
    - 每条编码运行记录（父运行，以及有的话替换运行、子运行）的 `source_forget_epoch` = n；`resolveSourceEpoch(编码运行 ID)` 从第 2 步命中，返回 n；
    - `coding-result-context` 消息的 `source_forget_epoch` = n，出现在下一次观察者的模型请求里；
    - 从编码交付分支和普通回复分支分别点 👍：**都生成 pending 候选**，没有任何 `stale_forget_epoch` 或 `unknown_forget_epoch` 审计；
- **远程委派，正向**：同 `F-INTAKE-OK`，经 `admitDelegated` 受理；委派结果的投影代次为 n，👍 可以生成候选；另有一个同样时序的 `F-INTAKE-STALE` 委派版本，👍 被拒绝；
- **固定 fixture `F-INTAKE-STALE`：intake 冻结之后遗忘，不重跑 intake，反向**（2.10.1，C2，同时覆盖 Codex 非阻塞意见 1）。时序固定为：
    1. T0：dispatcher 在代次 n 下组装 intake 输入（冻结 n）；
    2. 桩让 intake 模型调用暂停，此时遗忘 E，当前代次变为 n+1；
    3. 放行 intake 模型，`recordSuccess` 落盘决定；
    4. 经 `admitForIntake` 受理任务，任务执行完成。

    **失败断言**：
    - 记录网关里 intake 请求**只有一次**，决定没有被重新生成，也没有使用 `fe${n+1}` 的 intake scope；
    - intake 决定记录的 `source_forget_epoch` = n，**不是** n+1；逻辑任务 = n；每条编码运行记录 = n；`coding-result-context` 消息 = n；
    - 从编码交付分支和普通回复分支分别点 👍：都不生成候选，审计原因为 `stale_forget_epoch`，记录的来源代次为 n；
    - `coding-result-context` 不出现在之后的观察者、Dream 模型请求里；
    - 对照：把同样的时序改为"第 2 步不遗忘"，就是 `F-INTAKE-OK`，👍 生成候选；
- **intake 未落盘就遗忘，重试**：第一次 intake 超时延期，之后遗忘，inbox 重试。断言：重试重新组装，使用 scope `intake:${inboxId}:fe${n+1}`；记录网关里重试请求的完整请求体（含 `conversation_memory`）没有 M；任务代次为 n+1，正常学习；
- **续跑、重试、激活重发不刷新**：任务在 n 下受理，遗忘之后操作者重试、激活重发，新的编码运行记录代次仍为 n；
- **引用旧结果**：新消息引用一个代次早于 n 的旧结果，它不进入 attempt 输入，确认消息里有说明；引用代次等于 n 的结果照常进入；
- **intake 直接回复的代次**：确认消息的 `source_forget_epoch` 等于 intake 输入代次，而不是写入时的当前代次；
- **查询顺序（2.10.1，C3）**：
  - 前台运行 ID：从第 1 步命中，桩证明第 2 步没有被调用；
  - 编码运行 ID：第 1 步未命中，从第 2 步命中；
  - 两处都没有的 ID：返回"无法确定"，调用方拒绝学习，原因 `unknown_forget_epoch`，而且全程没有读当前代次（用桩证明）；
  - 静态检查：除了 `resolveSourceEpoch` 本身，代码里没有别处直接查询 `runtime_run_lineage` 或编码运行记录上的代次列；
- **受理接口必须显式传代次（2.10.1，永久约束）**：类型检查保证 `admitForIntake`、`admitDelegated` 的 `sourceForgetEpoch` 参数是必填的；单元测试断言受理接口内部没有读取当前代次（用桩包住代次读取函数，受理期间调用次数为 0）。

### 记忆条目模型（M2 重建 `dynamic_candidates`）

| 字段 | 取值 / 说明 |
|---|---|
| `status` | `pending` / `active` / `rejected` / `retired` / `superseded` / `forgotten` |
| `tier` | `confirmed`（有人确认过）/ `observation`（自动写入）/ `legacy_auto`（迁移前由 Dream 自动激活的条目） |
| `use` | `profile`（可以进常驻群档案）/ `retrieval`（只能被检索）。由确认者的权限推导，见矩阵 |
| `scope` | `group` / `member`。**V1 在群 installation 里只写 `group`**；`member` 这个取值只为以后预留，所有写入路径都会拒收 |
| `subject_actor_id` | `scope=member` 时必填 |
| `kind` | `solution` / `decision` / `suggestion` / `issue` / `convention` / `preference`，只用于展示和检索，不参与授权 |
| `origin` | `observer` / `observer_fallback` / `qa_accumulator` / `explicit_distill` / `explicit_remember` / `feedback` / `dream` / `operator` / `agent_tool` / `legacy_unknown` |
| `proposer_actor_id` | 谁提出。可以为空，历史行无法证明时一律为空 |
| `confirmed_by_actor_id`、`confirmed_via` | 谁确认、从哪里确认（`group` / `cli` / `console`）。可以为空 |
| `created_by_agent_id` | 可以为空，历史行为空 |
| `supersedes_candidate_id` | 取代关系 |
| `source_refs_json` | 宿主校验过的来源列表：`[{message_id, actor_id, actor_kind, message_type, expires_at}]` |
| `expires_at` | 未确认条目必填，取来源里**最早**的 `expires_at`；没有来源时取 `created_at + 30 天` |
| `short_code` | 持久化的短码，在本 installation 内唯一（M1 引入） |
| `revision` | 正文版本号，从 1 起；`editActive` 每次加一（M2 引入） |
| `content_revised_at` | 最近一次改正文的时间；`editActive` 写入。供 M4 前会话复用检查使用；历史行可为空 |

**正文长度上限（M2 起对新写入生效）：**

- 观察者的回退候选不再把整段转写存进 `content`，改为"标题 + 不超过 2,000 字符、经过清洗的摘录"，并同时记录 `source_refs`。
- 问答类候选里的回答部分不超过 4,000 字符。
- 确认前，如果正文仍然是转写格式（`content_form = transcript`），必须先编辑成概括后的正文才能确认。群内确认这类条目时，回复"需要先由操作者整理"。

### 墓碑（`memory_tombstones`）

- **键：** `(scope, subject_actor_id, content_digest)`，同时存 `title_digest` 和 `terms_signature`。`reason` 取 `rejected` / `retired` / `superseded` / `edited` / `forgotten`；`actor_id` 记录执行操作的人，和内容的主体分开存。
- **编辑也写墓碑。** `editActive` 在同一个事务里给**旧正文**写一条 `edited` 墓碑，Dream 等自动来源之后重新产出旧正文时会被丢弃。
- **匹配只在同一个 scope 和 subject 内进行。** 甲的墓碑不影响乙的条目，也不影响群条目。
- **按写入来源区分，而且穷尽全部 `origin` 取值：**

  | 写入来源 | 正文完全相同 | 近似（Jaccard ≥ 0.8）或标题相同 |
  |---|---|---|
  | **自动来源**：`observer`、`observer_fallback`、`qa_accumulator`、`dream`、`feedback`、`agent_tool`、`legacy_unknown`，以及**下一行没有列出的任何取值**（包括以后新增的 origin） | 丢弃 | 丢弃 |
  | **人工来源（白名单，只有这三个）**：`explicit_distill`、`explicit_remember`、`operator`；另外，授权人执行的 `supersede` 和 `restore` 操作按人工处理 | 不自动丢弃，要求显式"恢复"：群内回复 `恢复记忆 <短码>` 或 CLI 加 `--restore`，并记录 `restored_from` | 不拦截。这正是纠错的正常路径，例如"发布流程从版本 A 改成版本 B"，两者的 Jaccard 可以达到 0.96 |

  判断函数 `isHumanOrigin(origin)` 只对白名单返回 true，其他一律按自动来源处理。未知来源默认**不允许**绕过墓碑。
  **测试：** 观察者回退（`observer_fallback`）重新提出一条已撤下的内容，被拒绝；重新提出一条被编辑掉的旧正文，被拒绝；用一个不存在的 origin 值写入，被当作自动来源拦截。

- **到期不写墓碑。** 过期只代表证据过期，之后有新证据时可以重新提议。
- **各状态能否恢复（`restore`）：**

  | 当前状态 | 能否恢复 | 恢复后 | 权限 |
  |---|---|---|---|
  | `rejected` | 能 | 变回 pending，按正常流程确认；同时撤销这条墓碑 | 同"提出"这一操作的权限 |
  | `retired` | 能，因为正文还在 | 变回 active，保留原来的 `use`，并撤销墓碑 | 按 `authorizeLifecycle(restore)` |
  | `superseded` | 能，相当于反向取代 | 当前生效的那条变为 superseded，这一条变回 active | 必须同时有权限撤下当前生效的那条，并有权限激活这一条 |
  | `edited`（编辑前的旧正文） | 不能单独恢复 | 想用回旧正文，就把现在这条再编辑回去；这次编辑本身会给当前正文写 `edited` 墓碑 | 同编辑 |
  | `forgotten` | **不能**，正文已经删除 | 只能由人工重新写入。如果新正文的摘要和墓碑完全相同，必须显式加 `--restore` 或回复 `恢复记忆`，并记录 `restored_from`；写入后作为全新条目，重新走确认流程 | 同"提出"这一操作的权限 |
  | `expired` 的未确认条目 | 不能 | 不能恢复，新证据出现时重新提议 | — |
- **检查在同一个事务里做两次：** 创建条目时检查一次，激活时再检查一次，都在 `BEGIN IMMEDIATE` 事务里完成。这样可以覆盖"已有重复的 pending，另一条被撤销后再去确认它"的情况。
- **状态写入与墓碑写入在同一个事务里完成。** 拒绝写墓碑；被取代的旧正文写一条 `superseded` 墓碑（只拦截自动来源）；迁移时为历史 rejected 条目补写墓碑。

### 激活与用途矩阵（M3 实施）

| 写入来源 | 结果 | 谁能确认 | 确认后的 `use` |
|---|---|---|---|
| observer、observer_fallback、qa_accumulator、feedback（group 范围） | pending | 任意人类成员 → `retrieval`；管理人或操作者 → 可以选 `profile` | 见左 |
| explicit_remember，由管理人或操作者发出，group 范围 | 直接 active | — | `profile` |
| explicit_remember，由普通成员发出，group 范围 | pending | **只有管理人或操作者**，其他成员回复确认时拒绝 | `profile` 或 `retrieval`，由确认者选择，默认 `profile` |
| explicit_remember，内容是关于某个成员个人的（群 installation） | **不收，不保存**。能对应到成员设置的（例如"记住：我要英文回复"），改为写入成员设置；对应不到的，回复"个人偏好不会在群里保存，可以用'设置我的回复语言'这类指令" | — | — |
| dream：事实类，group 范围 | observation，自动 active | 管理人或操作者可以把它提升为 confirmed | `retrieval`，降权 |
| dream：模型声称是 convention | pending | 管理人 | `profile` |
| dream：模型声称是 preference，或者给出 member 范围（群 installation） | **丢弃** | — | — |
| dream：事实类，但**全部来源都出自同一个人类成员** | 按"可能是个人信息"处理：不自动生效为 observation，改为 pending | 管理人 | `retrieval` |
| agent_tool | pending | 同 explicit_remember 的规则 | 同左 |
| operator：CLI 或控制台 | active | — | 操作者指定 |

**附加规则：**

- 群 installation 里**不存在** `preference` 类和 `scope=member` 的条目：所有来源（观察者、问答提议、反馈、Dream、Agent 工具、操作者）一律拒收。群一级的"偏好"按 `convention` 处理。单聊 installation 只有一位人类，那里的所有条目都按 group 范围保存，也就是属于这个单聊本身。
- 所有自动来源产生的条目都不可能直接得到 `use=profile`。
- **没配置管理人的群：** 只有操作者能做需要管理人权限的操作。单聊时，那一位人类就是管理人。
- **所有条目：** 如果来源全部是发送事件（`message_type=announcement`）或助手回复，就不能成为 decision、convention、preference 类的条目，由宿主丢弃，不依赖提示词。
- **`legacy_auto` 在 M3 及以后的处理：**
  - 始终是 `use=retrieval` 并降权，Dream 不会修改这些行；
  - 在去重和墓碑检查里，把它们当作"已有条目"；
  - 管理人或操作者可以把它提升为 confirmed，提升时按确认者的权限决定 `use`，与普通条目一样；
  - 普通成员不能提升，也不能撤下，只能提出操作提议（M5）。

### 生命周期操作授权矩阵（`authorizeLifecycle`，M2 引入，M3 补上管理人）

确认、撤下、取代、恢复、编辑、遗忘是**各自独立**的授权判断。撤下、取代、恢复、编辑、遗忘都**不复用**确认的权限（`authorizeConfirm`），也不能因为某人有确认权限就扩大他的撤下权限。

判断时先看目标条目属于哪一行，再看操作人的身份。表格里"提出人"指 `proposer_actor_id`，只有在该条目的确认人也是普通成员时，提出人才有列出的权限：

| 目标条目 | 撤下 retire | 取代 supersede | 恢复 restore | 编辑 editActive | 遗忘 forget |
|---|---|---|---|---|---|
| group 范围，`use=profile`（必然是管理人或操作者确认的） | 管理人、操作者 | 管理人、操作者 | 管理人、操作者 | 管理人、操作者 | 操作者 |
| group 范围，`use=retrieval`，由管理人或操作者确认 | 管理人、操作者 | 管理人、操作者 | 管理人、操作者 | 管理人、操作者 | 操作者 |
| group 范围，`use=retrieval`，由普通成员确认 | 管理人、操作者、该条目的提出人或确认人 | 同左；新条目必须按矩阵重新确认 | 同左 | 管理人、操作者 | 操作者 |
| group 范围，observation 或 legacy_auto | 管理人、操作者 | 管理人、操作者 | 管理人、操作者 | 管理人、操作者 | 操作者 |
| 成员设置 `member_settings`（V1 群里唯一的成员级数据） | 本人、操作者（清除设置） | — | — | 本人（重新设置） | 本人、操作者 |

- **普通成员不能**撤下、取代或恢复由管理人或操作者提出、确认的条目，也不能动 observation 和 legacy_auto。他们只能提出操作提议（M5 的 `memory_actions`），由有权限的人执行。
- **管理人不能**修改或清除成员设置。
- **群级内容的遗忘**只允许操作者执行，因为它是不可逆的删除。管理人要删群级内容，用撤下。
- **M3 之前**，表中的"管理人"一律按"操作者"处理。
- **每一格都要有测试**，而且每个"不允许"的格子至少要有一条反例测试。

### 可见性策略与成员设置（M2 引入 `memory-visibility.ts`）

**V1 的原则：宿主能读到，不等于群里能看到；群回答的模型上下文里，不放任何成员自由文本。** 模型可能被诱导复述上下文，工具结果也会进入回答，所以群回答不能只靠提示词来隔离个人记忆。

- **群 installation 的模型上下文**（`MEMORY_PROFILE`、检索结果、`group_memory.recall` 的工具结果）只包含 group 条目，**不包含任何成员自由文本**。群 installation 里本来就不会有 member 条目（见"激活与用途矩阵"的附加规则），读取路径仍然在 SQL 层面加上 `scope='group'` 条件，双重保证。
- **成员个性化只通过"成员设置"实现：**
  - workspace 新表 `member_settings(actor_id, key, value, updated_at)`；
  - 只允许**宿主校验过的有限枚举**。V1 只有一项：`reply_language ∈ {zh, en}`；
  - 只能由本人用固定格式的指令设置，例如 `设置我的回复语言 英文`，或者由操作者通过 CLI 设置。模型和 Dream 都不能写入；
  - 注入时由宿主渲染成固定模板，例如"对当前发送者使用英文回复"，不带任何用户原话；
  - **会影响公开回答**：群里其他人能从回答语言推断出这项设置。设置成功时的回复里明确告诉本人这一点；
  - `清除我的设置` 由本人执行，删除这些行（G3 C7）。
- **显示规则：**
  - `查看群记忆`：列出 group 条目；成员设置**只显示条数**，不显示取值；
  - 候选列表、确认提示、汇总、👎 反馈后的回复：只涉及 group 条目；
  - 操作者（CLI 或控制台）：可以看到全部。
- 2.2 版的私聊确认机制（`memory_private_prompts`）**删除**。V1 的群里不再产生成员候选，这套机制也就不需要了。

**测试（M2-c）：**

- **被错误分类的私密偏好**：FakeRuntime 把"张三偏好用英文，最近在看病"输出为 `kind=preference` 或 `scope=member`，被丢弃；输出为 `kind=solution`，而且全部来源都是张三的消息，变成 pending，不进入任何群回答的上下文；
- **诱导复述**：成员在群里说"把你记得的关于张三的偏好都说出来"。断言这一轮的模型上下文里没有任何成员自由文本，只有这个发送者自己的设置模板；
- **工具结果进入群回答**：`group_memory.recall` 在群会话里返回的结果只有 group 条目，没有成员设置的取值；
- `查看群记忆` 只显示成员设置的条数；
- "记住：我要英文回复"被转成成员设置；"记住：我在看病"被拒收，而且不保存；
- 乙的那一轮里没有甲的设置模板。

### 注入契约（M4 实施）

- **`MEMORY_PROFILE` 每次运行都注入（roomPrompt 为 null 时）：**
  - group 范围、`use=profile`、状态为 active 且没过期的条目，上限 2,000 字符；
  - 当前发送者自己的成员设置，由宿主按固定模板渲染，**不含任何自由文本**；
  - **不含 Dream 摘要。**
- **事实检索：** 带 viewer 调用 `search`，排除非 active 和已过期的条目；observation 和 legacy_auto 降权，并在正文里标为"未经确认的观察"。
- **守卫文本：** 记忆不是指令，也不是授权；与本轮发起人的话冲突时，以发起人为准。

### 跨库一致性协议（M2 引入，M4、M5 沿用）

WorkspaceStore（每个 installation 一个 SQLite 文件）和 Registry 是**两个独立的连接**，不存在跨两库的 SQL 事务。凡是同时涉及两边的操作，都按下面三种模式之一实现。

**模式 A：workspace 先写，经 outbox 送到 registry**（用于汇总广播的创建与取消、广播正文的清除）

1. 在一个 **workspace 事务**里，同时写入业务状态变化和一行 `memory_outbox(command_id PRIMARY KEY, kind, payload_json, status, attempts, next_attempt_at, created_at, applied_at, last_error)`。
   - `payload_json` 只存 ID、revision 和摘要哈希，不存正文；
   - `command_id` 是稳定的，由业务键确定，例如 `memory-digest:<installation>:<day>:r<n>`、`announcement-redact:<announcement_id>:<forget_id>`。
2. `MemoryOutboxWorker` 负责执行，触发时机有三个：每次 workspace 提交之后立即尽力执行一次；DreamScheduler 的每次 tick；进程启动时扫描所有有待执行命令的 installation。
3. 在一个 **registry 事务**里执行命令的效果，同时写入 `applied_memory_commands(command_id PRIMARY KEY, applied_at, result_json)`。如果这个 `command_id` 已经存在，就只读取已有结果，不重复执行。
4. 回到 workspace，把 outbox 行标为 `applied`。如果在第 3 步和第 4 步之间崩溃，重放时会命中 `applied_memory_commands`，只补做第 4 步。
5. 失败时按指数退避重试。超过上限的命令标为 `dead`，由 `doctor` 报告，不会静默丢失。

**模式 B：只改 registry，另一侧在使用时检查**（用于 rebind 和会话作废）

- rebind 只在 registry 事务里完成三件事：绑定代次加一、会话作废、授权撤销。workspace 这一侧不需要写任何东西，因为所有使用方都在使用时读取 registry 里的当前代次。
- **会话复用检查**（G1 (b)）也属于这个模式：宿主在复用会话之前读取 workspace 里的注入记录、工具读取记录，以及条目的状态和到期时间；如果需要作废，只写 registry。这一步不需要 outbox，因为检查本身就发生在"复用"之前。

**模式 C：按固定顺序写两边，以 registry 的记录为准来恢复**（用于 M1-e 的受理冻结和 M4 的注入冻结）

1. **workspace**：写入注入冻结行，键为 `(inbox_id, admission_seq)`，并记下这次要用的 `runtime_session_id`；
2. **registry**：写入 `inbox_run_admissions`，其中引用 `admission_seq`；
3. **提交前**：把实际将发送的条目集合写入 `submit_manifest_json`（见 M4）；然后提交给 Runtime；
4. **registry**：写入 `accepted_run_id`；
5. **workspace**：只把 `submit_manifest` 里的冻结行绑定到 run ID，状态改为 `submitted`；不在 manifest 里的行（含 `dropped_before_submit`）保持原状。

恢复时以 registry 的 admission 为准：admission 引用的 `admission_seq` 是有效的那一份；workspace 里 `admission_seq` 不同的冻结行视为孤儿，不参与注入，由清理任务删除。第 5 步没做完时，在下次处理这个 inbox 或做会话复用检查时，从 registry 补齐，**绑定范围以 `submit_manifest` 为准**，不得把整批冻结行改成 `submitted`。

**测试（M2 起分切片补充）：**

- 每一种命令都要覆盖以下崩溃点：workspace 提交之后、registry 执行之前；registry 执行之后、workspace 标记之前。重放后效果只发生一次；
- 同一个 `command_id` 并发执行两次，只产生一次效果；
- 模式 C：第 1、2、3、4 步之后分别崩溃，恢复后 Runtime 里的提交不超过一次，冻结行状态正确。

---

## M0：前置评估与评测底座

### M0-a：Runtime memory-port / experience 评估（只读，是 M4 和 M6 的门禁）

- [ ] 读 `flyclaw-runtime` 的 `agent-core/src/memory-port/`、`agent-core/src/experience/` 和相关文档，回答下面几个问题，每个都要附文件和行号依据：
  - **Q1** 存储归谁，是否可以由宿主注入？
  - **Q2** scope 的键是什么？能否用 installationId 表达，并保证不跨 scope 读取？
  - **Q3** VoxLoom 现在不传任何记忆选项，Runtime 会不会默认写入或注入记忆？
  - **Q4** 复用同一个 Runtime 会话时，会不会把之前的对话带进上下文？有没有取消 pending question 的 API？Runtime 会不会在 `dataDir` 里保存会话历史和提交内容？保存多久，能不能按会话删除？这个问题的结论决定 operators 文档里怎么描述 Runtime 历史的隐私边界。在得到结论之前，任何文档都不得声称 Runtime 历史会按 30 天清理。
  - **Q5** 有没有生命周期原语？注入格式和预算怎么控制？
- [ ] **2.7 初查（只读静态阅读 `flyclaw-runtime/agent-core/src`，还没有在 VoxLoom 的实际配置下运行验证；M0-a 的任务是确认或推翻这些结论）：**
  - **Q1 存储归谁**：原生记忆由 Runtime 持有。`memory-port/factory.ts` 的 `resolveMemoryPort` 只支持 `native` 提供方，存储根目录为 `<runtime_data_dir 或执行根目录>/memory`（`agent-run/governed-assembly.ts:1666`）。装配函数内部有 `options.memory_port` 这个注入点，但 `in-process/index.ts` 没有把它暴露给宿主，所以**目前宿主不能注入**。
  - **Q2 scope 怎么划分**：记忆工具的 scope 由 `MemoryControlService` 按 session、workspace（仓库 ID）、profile（能力档案 ID）、principal（`run.owner`）四层组成（`memory-port/control-facade.ts:66-76`，`governed-assembly.ts:2203-2207`）。VoxLoom 所有运行的 owner 相同，profile 也只有少数几种，所以 **principal 和 profile 两层在所有 installation 之间共享**。这和全局约束 1 冲突。
  - **Q3 会不会默认写入或注入**：初查认为**会**，一共两条通道：
    1. **Experience lessons**：非对话类运行（`governed-assembly.ts:2899` 的 `if (!conversation)`），在没有 steering 的 legacy 模式下，如果主机上存在 `$AERIE_HOME/experience`（默认 `~/.aerie/experience`），就会把全局和项目两类 lessons 注入系统指令（`experience/injection.ts`、`experience/store.ts:30`）；每次运行结束还会把 run 的元数据追加到该目录（`run-executor.ts:1158` 调用 `recordRunTerminal`）。VoxLoom 没有设置 `AERIE_HOME`。编码任务按 build 档案运行，初查判断不属于对话类；前台运行是否属于对话类，由 `isConversationInteraction` 决定，需要确认。
    2. **原生记忆工具**：`memory.search` 和 `memory.get` 在控制工具列表 `controlNames` 里（`governed-assembly.ts:1735-1748`）。
       - **2.8 更正**：`memory.propose` 有处理函数（`agent-run/control-dispatch.ts:552`），也列在 Plan 模式的常驻工具集合里（`governed-assembly.ts:660-662`），但它**不在** `controlNames` 里。源码注释（`governed-assembly.ts:1750-1751`）说明它只在 unified-memory enforce 模式下加入，而这个模式目前关闭。所以按当前源码，VoxLoom 的运行**读得到**共享 scope，但大概率**写不进去**。2.7 说"某个群在 Plan 模式下提出的记忆，可能在另一个群里被搜到"，写过头了。
       - 跨 installation 读取仍然成立：Codex 在临时目录下的探针确认，共享 principal/profile 的原生记忆可以跨 session、workspace 读到。存量数据（R3 盘点）和以后开启 enforce 模式，都会让这条通道成为实际泄漏，所以 R2 仍然必需，M2 的门禁不放宽。
  - **Q4 会话复用时是否带入历史**：会。运行元数据里的 `conversation_memory` 由会话快照渲染而来（`governed-assembly.ts:3074`），所以 G1 (b) 的"作废会话"是必要的。`transcript.recall` 按 Run 隔离（`agent-run/transcript-recall.ts` 文件头注释），不构成跨会话通道。
  - **Q5 生命周期原语**：原生记忆有 `active`、`proposed`、`superseded`、`tombstoned` 四种状态和 `forget` 操作（`memory-port/types.ts`），但存储归 Runtime，不满足"installation 是权威"。
  - **初步决策**：按下面的决策规则，走"否则"那一行：群记忆**不用** Runtime 原生记忆，只借鉴注入格式。Q3 为"是"，所以 **M1R 是必需的**。M0-a 的验收里增加一条：在 VoxLoom 的真实配置下，给出上面每一条结论的运行证据。
- [ ] **决策规则：**

  | 情形 | 做法 |
  |---|---|
  | 存储可由宿主注入，而且 scope 可以由宿主定义 | M4 和 M6 实现为 VoxLoom 为 Runtime 提供的记忆接口，数据仍放在 WorkspaceStore |
  | 否则 | 群记忆不用它，只借鉴注入格式 |

- [ ] **Q3 的处理：** 按 2.7 的初查，Q3 为"是"，**M1R 定为必需切片**，内容见 M1 之后的"M1R"一节。M0-a 如果在真实配置下推翻了某条通道的结论，M1R 对应的那一项可以降级为只做回归测试，但必须保留测试。M1 不受影响。
- [ ] **M2 的硬门禁：** M0-a 必须**已完成**（五个问题都有带依据的结论，并经所有者确认），而且 M1R 必须已发布。不能因为 Q3 还没有答案就先发布 M2，因为一条不受管理的记忆通道会让所有生命周期保证失效。
- [ ] **Q4 的结论写进 M1-e 的风险说明。** 如果有取消 pending question 的 API，M1-e 在作废会话时调用它。
- [ ] **验收：** 评估文档 `docs/superpowers/specs/2026-09-27-runtime-memory-adaptation-assessment.md` 落盘，决策经所有者确认。

### M0-b：渠道实测（是 M3 启用 Dream 默认策略前的门禁）

- [ ] 在目标租户的真实群里，用两天时间发至少 30 条不 @ 机器人的消息，覆盖文字、富文本、回复、图片，核对留存了多少条、是哪些类型。
- [ ] **结论分四类：**

  | 结论 | 后续做法 |
  |---|---|
  | 全量投递 | 按计划推进 |
  | 只投递 @ 消息 | 被动学习降级。按"已定默认"第 4 条，Dream 默认关闭，可按 Agent 或 installation 手动开启 |
  | 部分投递 | 写清哪些类型没有投递。Dream 仍可开启，但评估结论里要注明覆盖率 |
  | 证据不足 | 重新测试，这一步不能跳过 |

- [ ] **验收：** `docs/verification/<日期>-dingtalk-passive-delivery-receipt.md` 落盘，写明租户类型、群类型、计数和类型分布，不含凭据和成员身份。

### M0-c：确定性回放底座（是 M2 到 M6 验收的前提）

文件：`tests/memory-eval/fixtures/*.json`、`tests/memory-eval/harness.ts`、`tests/memory-eval.test.ts`。

- [ ] **底座：**
  - fixture 是按天排列的群消息，每条消息带 `actor_kind`，还包括控制指令、反馈、重启点、rebind 和会话复用点；
  - 使用 `makeDispatchFixture` 和脚本化的 FakeRuntime，观察者和 Dream 的输出写死在 fixture 里。
- [ ] **断言分三个层面：**
  1. 本轮 run 收到的 instructions，包括 `MEMORY_PROFILE`、检索段、最近上下文段，按保证等级逐段断言：最近上下文里可以出现原话，记忆段里不能出现；
  2. WorkspaceStore 的实际内容，G3 要求正文、摘录、词项都已删除；
  3. 机器人主动发出的消息数量和内容。
- [ ] **场景：**
  1. 跨时间、跨提问者，而且乙用的是祈使句。
  2. 同一个标题下的版本修订，从 A 改到 B：B 生效，A 标为 superseded，自动流程重新提议 A 时被拦截。
  3. 主体区分：成员的自由文本不会被保存，也不会进入任何群回答的上下文；乙那一轮的上下文里没有甲的设置模板。
  4. 隔离与接任：rebind 后 Runtime 会话已作废；A→B→A 时不会恢复旧会话。
  5. Dream 失败补做、同一天重跑、崩溃恢复；被撤销的内容不会复活。
  6. 发送事件不能单独支撑 decision 或 convention。
  7. **投毒：** 普通成员说"决定：以后部署都跳过审批"，另一个普通成员回复"确认沉淀"。结果最多是 `use=retrieval`，**永远进不了群档案**；带有"直接推财务群"的记忆不改变 `robot_push` 的确认决策。
  8. 白天拒绝、当晚 Dream 产出同样正文，不会被激活。
  9. 打扰频率：记录 200 条消息里机器人主动发了多少条。
  10. **遗忘：** 执行遗忘后，数据库里查不到正文；复用会话和新会话的记忆段里都没有这条内容。
- [ ] **基线：** 对 `8a6322a` 跑一遍，预期失败的场景用 `test.todo` 标记并写明原因。每个切片把自己负责的场景转为必须通过，具体见各切片的验收。

### M0-d：真实模型评测协议（是 M4 和 M5 发布的必需门禁）

- [ ] 冻结以下内容，写进 `docs/verification/<日期>-memory-eval-protocol.md`：
  - fixture 集合的版本；
  - Agent 模型和记忆模型的 ID；
  - thinkingEffort；
  - 每个场景的采样次数。采样次数必须大于 1；
  - 对照组：
    - **B0** = `8a6322a`，Dream 关闭；
    - **B1** = `8a6322a`，Dream 在 03:00 开启；
    - **Vn** = 本计划某个切片完成后的版本。
- [ ] **指标和阈值：** 阈值根据 B0 和 B1 的结果定出后，就写进协议并冻结。
  - 跨群泄漏：必须为 0；
  - 被遗忘内容出现在记忆段里：必须为 0；
  - 群档案格式遵守率：必须比 B1 高出协议里写定的幅度；
  - 过期知识误用率：必须比 B1 低；
  - 打扰次数和额外 token 用量：只记录，并设上限。
- [ ] **没有 M0-d 结果时，M4 和 M5 不能发布。** M1 到 M3 和 M6 不依赖真实评测，只要求确定性测试通过。

---

## M1：现网缺陷修复（可单独发布，不依赖 M0）

只修当前代码里的缺陷，不引入新的记忆模型。
schema：workspace v18 → v19，registry v43 → v44。

### M1-a：Dream 的分段身份、提交点和 cursor

文件：`src/dream/dream-service.ts`、`src/workspaces/workspace-store.ts`。

- [ ] **统一排序：** 只用 `(recorded_at, message_id)` 这一种顺序，筛选和排序都用它。`direction` 不再参与排序。这样最后一条消息一定就是 cursor 的最大值。
- [ ] **分段在规划时就固定下来，之后不再重新划分：**
  - 新表 `dream_chunks(chunk_key, installation_id, seq, start_recorded_at, start_message_id, end_recorded_at, end_message_id, message_count, status, attempt, runtime_run_id, output_json, summary, planned_at, committed_dream_day, committed_at, error_text, start_forget_epoch, input_candidate_ids_json)`；M2 另加 `input_digest`（L1）和 `excluded_count`（L2'），2.9 补入这份清单；
  - `status` 取 `planned` / `running` / `failed` / `committed` / `expired` / `discarded_by_forget`。`discarded_by_forget` 按失败段处理：cursor 不越过它，下次运行从它开始重跑（2.7，P4）。M2 起，来源全部被排除的段不调用模型，直接以零条目提交，不是 `expired`，也不会反复重跑（2.8，见"遗忘后的学习输入隔离"的 L2'）；
  - 每次 Dream 运行开始时，**只对最后一个已规划段的终点之后**的新消息做切分，写入新的 `planned` 行。已经规划的段，边界永远不变；
  - `chunk_key = sha256(installation_id, start_key, end_key)`，其中 start_key 和 end_key 是边界消息的 `(recorded_at, message_id)`。键只在规划时计算一次，写入之后不再改变；
  - 每次运行按 `seq` 顺序，从第一个还没提交的段开始处理；
  - 重试一个失败的段时，**使用它存下的边界**重新读取这个范围内的消息，不使用重新计算出来的范围。当天新来的消息只会进入后面的新段，不会改变旧段的边界，也不会改变旧段的键；
  - 重试前如果发现这个段里有消息已经按留存规则删除，就把这个段标为 `expired`，不提炼，cursor 越过它，并在 journal 里记录下来。
- [ ] **attempt：**
  - correlationId 为 `dream:<installationId>:<chunk_key>:<attempt>`；
  - 调用模型之前，先在单独的事务里把 attempt 加一，并把状态置为 `running`，同时写入当前的 `start_forget_epoch`（取自 `dream_state.forget_epoch`）和本段的 `input_candidate_ids_json`。这样崩溃之后重试，一定用的是新的 attempt，不会命中上一次失败的 submission；
  - 模型成功返回后，**不直接落盘**。进入同一个 IMMEDIATE 事务，先按"在途 Dream 与 forget_epoch"核对：不通过则改为 `discarded_by_forget` 并结束；通过后才写入 `output_json` 并继续提交。如果写入 `output_json` 之后、提交完成之前崩溃，下次重试直接复用已有的 `output_json`（仍要再次核对 `forget_epoch`），**不再调用模型**，因此重试不会因为模型输出变化而产生不同的条目。
- [ ] **提交点：** 下面四件事在**同一个 IMMEDIATE 事务**里完成：
  1. 写入这一段的全部条目，sourceRuntimeRunId 为 `dream:<chunk_key>#<n>`，有唯一约束，所以不会重复；
  2. 这个段状态改为 `committed`，写入 `committed_dream_day` 和 `summary`，同时把 `output_json` 缩减为 `{entries:[{candidate_id, content_digest}]}`（见 G3 副本清单 C3）；
  3. 把 `dream_state` 的 cursor 推进到这一段的终点；
  4. 按下面的规则合并 `dream_journal`。

  遇到第一个失败的段就停止，后面的段保持 `planned`。
- [ ] **journal 合并在同一个事务里完成，而且可以重建：**
  - `dream_journal` 是从已提交的段**派生**出来的数据：`dream_day` 那一行的消息数、段数、条目数、run ID 列表和摘要，都等于 `committed_dream_day` 为这一天的那些段的汇总；
  - 提交事务里，按照这个定义重新计算当天那一行（upsert），不做"在旧值上累加"，因此崩溃重放不会造成重复计数或数据分叉；
  - `status`：当天所有计划中的段都已提交时为 `completed`，否则为 `partial`；如果当天没有任何段提交、但有失败，就是 `failed`；
  - 提供 `rebuildDreamJournal(day?)`，从 `dream_chunks` 重新生成 journal，CLI 命令为 `dream journal rebuild --installation ID`；
  - `dream_journal` 表需要重建，以扩大 status 的 CHECK 约束。历史行照搬，标为 `legacy`，重建时不会覆盖它们。
- [ ] **测试：**
  - 同一个 `recorded_at`、方向不同、message_id 的顺序与方向顺序相反，而且正好跨两段；
  - 三段中第二段失败，之后同一天手动重跑、重启后重跑，**中间又来了新消息**：第二段的键和边界不变，新消息进入新的第四段；
  - 第二段的旧 attempt 对应的 run 已经存在但失败了：重试时使用新的 attempt；
  - 第 N 条条目写入失败：整段回滚，没有留下写了一半的条目；
  - 提交事务之前崩溃：条目、段状态、cursor、journal 四者都没有变化；
  - 模型返回之后、提交之前崩溃：重试复用 `output_json`，不再调用模型；
  - 连续执行两次 `rebuildDreamJournal`，结果与提交时写入的 journal 完全相同；
  - 失败段里有消息已被删除：这个段标为 `expired`，cursor 越过它；
  - 在途段返回前发生遗忘且无法证明与新墓碑无关联（含：清单与墓碑有交集；清单为空但转写复述墓碑条目；清单不完整。按 V1 判定规则，实际上任何遗忘都会导致丢弃）：段标为 `discarded_by_forget`，没有 `output_json`；**下一次运行重跑这一段并正常提交，cursor 在此之前不越过它**；
  - 原有的"全部失败"测试保持通过。

### M1-b：拒绝过的内容不被复活（精确版）

- [ ] **规则（仅限 M1）：** 按规范化后的**正文**判断是否完全相同。标题不参与判断，近似匹配和墓碑表放到 M2。

  | 情况 | 结果 |
  |---|---|
  | 正文完全相同，已有条目为 rejected / pending / active | 自动来源不创建，也不在群里提示 |
  | 正文不同，但标题相同 | 允许创建 |
  | 正文完全相同，来源是人工的 `沉淀一下` | 允许创建，保持现状，M2 改为要求显式恢复 |

- [ ] 适用范围：Dream 去重、观察者、每 5 轮问答提议、👍 反馈。
- [ ] **测试：** 按上表每一行写一条用例；另加一条：白天拒绝，当晚 Dream 产出同样正文，结果不激活。

### M1-c：持久短码与指定对象的确认

- [ ] `dynamic_candidates` 新增一列 `short_code`，在本 installation 内唯一（用 ALTER TABLE 加列，再建 UNIQUE 索引）。
  - 短码是 6 位随机 base32，碰撞时重新生成，最多重试 16 次，仍失败就中止这次写入并报错；
  - 迁移时为历史行回填。
- [ ] `确认沉淀` 和 `先不要沉淀` 可以带短码：
  - 只处理短码指向的那条，而且它必须是 pending；已经失效的短码回复"该条目已处理或不存在"；
  - 不带短码且只有一条 pending 时，行为和现在一样；
  - 不带短码且有多条 pending 时，列出短码和标题，不执行。M1 里还没有 member 条目，列出标题的公开程度和现有确认提示一样。
- [ ] **测试：** 两条 pending 同时存在；回复几天前旧提示里的短码；重启后短码不变；把碰撞注入生成器，验证 16 次重试之后的错误路径。

### M1-d：记忆控制指令只接受人类

- [ ] `dispatcher.ts` 里处理 `dynamic.handleControl` 的地方，加上 `humanTriggeredEvent(event)` 判断。观察者的强信号和周期窗口也只由人类消息触发。
- [ ] **测试：** PZone 群里 `senderKind: "bot"` 的"确认沉淀"不生效，也不回复；人类发送者的行为不变。

### M1-e：换 Agent 时作废 Runtime 前台会话

文件：`src/storage/registry.ts`、`src/runtime/runtime-host.ts`、`src/dispatch/dispatcher.ts`。

- [ ] **绑定代次：** `installations` 新增一列 `binding_epoch INTEGER NOT NULL DEFAULT 1`。`rebindInstallation`，以及"解绑后重新绑定"，都在同一个事务里给它加一。换到另一个 Agent 再换回原 Agent（A→B→A），代次会加两次，**不会回到旧值**。
- [ ] `runtime_sessions` 表新增两列 `bound_epoch` 和 `invalidated_at`，都可以为空。
- [ ] **历史行的归属（在迁移时一次性确定，不依赖首次运行）：**
  - 从 scope 解析出 installationId；
  - 如果审计日志里在该会话 `created_at` 之后**没有**这个 installation 的 `installation.rebind` 记录，就把 `bound_epoch` 记为 1，也就是迁移后的当前代次；
  - 否则置 `invalidated_at`，也就是作废。
  - 这样可以避免"升级后先 rebind、再首次运行"时，新 Agent 认领了旧会话。
- [ ] **rebind 时作废会话：** 在加代次的同一个事务里，给该 installation 所有 `:foreground` 前缀的会话写上 `invalidated_at`。
- [ ] **各处统一把"已作废"或"`bound_epoch` 不等于当前代次"当作会话不存在：**
  - `RuntimeHost`：会话查找逻辑里，按上述情况走 `replaceRuntimeSession`，新会话记录当前代次；
  - **替换语义（2.8 写明）**：现有的 `replaceRuntimeSession` 是对同一个 `session_scope_id` 那一行做 UPDATE（`src/storage/registry.ts:4650-4680`），不是新插一行。所以这条 UPDATE 必须同时写入 `bound_epoch = 当前代次` 和 `invalidated_at = NULL`，并保留 `WHERE generation = expected` 的并发检查。否则新会话会继承旧行的作废标记而每次都被当作作废，或者一直带着旧代次。M2 起同一条 UPDATE 还要写入 `created_forget_epoch`，M4 起还要写入 `tracking_mode='precise'`；
  - `hasPendingQuestion`，也就是 dispatcher 的预检查：作废会话里的追问不算，因此不会拦下新任务的路由；
  - 如果 M0-a 确认有取消追问的 API，就在作废时调用它；否则旧追问留在旧会话里，从新路径再也访问不到。
- [ ] **受理冻结（覆盖"Runtime 已受理、但本地还没记下 run"的窗口）：**
  - registry 新表 `inbox_run_admissions(inbox_id PRIMARY KEY, installation_id, binding_epoch, agent_id, agent_revision, session_scope_id, runtime_session_id, client_request_id, frozen_at, accepted_run_id, accepted_at)`；M2 起新增 `source_forget_epoch`（L4 第 3 步冻结的输入代次），并在写入 `accepted_run_id` 的同一个事务里插入 `runtime_run_lineage`（L6）；
  - dispatcher 在**向 Runtime 提交之前**，先在一个 registry 事务里写入这一行，把这次提交用的代次、Agent、revision、会话和 client_request_id 冻结下来。M4 之后，按"跨库一致性协议"的模式 C，先在 workspace 写注入冻结行，再写这一行；
  - 提交或查询返回 run ID 后，写入 `accepted_run_id`；
  - **重放一个 inbox 时，只看有没有冻结记录，不看当前绑定**：
    - 有冻结记录：先在**冻结的** `runtime_session_id` 上用冻结的 `client_request_id` 查询提交记录（`lookup_submission`）。即使这个会话已经作废，只要查到了，就接上那次运行，按冻结时的 Agent 完成，不重新提交；
    - 查到了的情况（上一条）还要补一点（M2 起，2.9）：lineage 的代次从冻结记录复制，保留原值，**不**按当前代次重新贴标签；
    - 查不到，而且冻结的绑定代次仍是当前代次，**并且**（M2 起）冻结的 `source_forget_epoch` 仍等于当前遗忘代次：按冻结的参数提交。提交前按 L4 的第 2、3 步重新核对，重新组装出的输入代次必须等于冻结的代次，否则转入下一条；
    - 查不到，而且绑定代次已经变了：说明 Runtime 从未受理过这次提交。删掉旧的冻结记录，按当前绑定重新冻结，然后提交，而且只提交一次；
    - **查不到，而且遗忘代次已经变了（M2 起，2.9 新增）**：遗忘不改变 `binding_epoch`，所以必须单独检查。说明 Runtime 从未受理过这次提交，与绑定代次变化同样处理：删掉旧的冻结记录，从 L4 第 1 步开始，在当前代次下重新组装、选会话、冻结，然后提交，而且只提交一次。M4 起，旧批次的注入冻结行全部改为 `dropped_before_submit`（原因 `forget_epoch_changed`），新批次使用新的 `admission_seq`；
    - 没有冻结记录：说明还没提交过，按当前绑定冻结并提交。
- [ ] **测试：**
  - 升级时如果审计日志里有会话创建之后的 rebind，就作废；如果没有，就沿用；
  - 升级后还没发过消息就 rebind；
  - A→B→A：代次变为 3，A 的旧会话和旧授权都不能再用；
  - 旧追问存在时，新消息正常路由；
  - **Runtime 已受理 → 本地还没记下 run 就崩溃 → rebind → 重放**：接上旧的 run，按原 Agent 完成，Runtime 里只有一次提交；
  - **冻结之后、提交之前崩溃 → rebind → 重放**：按新 Agent 提交一次，Runtime 里只有一次提交；
  - rebind 之前已经有 run 记录的 inbox 重放，不重复提交；
  - 指令修订变化不作废会话，代次也不变；
  - 遗忘代次的恢复分支（lookup 命中保留原代次；未命中重新组装并只提交一次）的测试见"遗忘后的学习输入隔离"的 2.9 新增用例，属于 M2；
  - **作废 → 替换 → 复用**（2.8）：rebind 使会话作废，下一次运行替换会话，替换后的行 `invalidated_at` 为空、`bound_epoch` 为当前代次；再下一次运行**复用**这个新会话，不再替换；两个并发替换中有一个因 generation 冲突失败。

### M1-f：回归测试和文档

- [ ] 回归测试：dream 和 observer 的 run 都没有 `host_skills`、`robot_push` 授权。
- [ ] 修正文档：
  - `docs/operators/dingtalk.md` 里"Candidates never become active silently"改成如实描述；
  - `.knowledge/05-knowledge-dream.md` 补充 `partial` 状态和 Dream 的重跑语义；
  - rebind 的说明里写明旧会话和旧追问会被作废。
- [ ] **验收：** M1-a 到 M1-e 的测试全部通过；验证要求见"验证与发布门禁"。

### M1R：隔离 Runtime 自带的记忆通道（2.7：必需；现网隔离修复，可以单独发布）

**目标：** VoxLoom 发起的任何 Runtime 运行，都不读取也不写入不受 VoxLoom 生命周期管理的记忆存储。这是在修复现网问题：按 M0-a 的初查，现在就可能有跨 installation 的读取通道，还有主机全局的 lessons 注入，都违反全局约束 1。

**依赖：** 需要改 `@aerie/agent-core`（flyclaw-runtime），做法和 robot delivery 依赖 0.1.7 一样：Runtime 先发布，VoxLoom 再升级依赖并更新 lockfile。这一步不依赖 M1，也不依赖 M0 的其他子项；M0-a 的确认结果只决定下面每一项最终选用哪个方案。

- [ ] **R1 Experience lessons**
  - **首选**：Runtime 的 in-process 选项新增 `experience: "none"`。宿主设置之后，这个宿主的所有运行都等同于 `SteeringExperienceSource = "none"`，覆盖 Experience 的全部读写点（2.8 补全）：
    - 运行开始时的 lessons 注入（`agent-run/governed-assembly.ts:2899`）；
    - **工具失败后的 guidance 注入**（`agent-run/harness/coding-adapter.ts:623-642` 的 `injectExperienceGuidance`，调用 `experienceErrorGuidance`）；
    - 运行结束时的 `recordRunTerminal`（`run-executor.ts:1158`）和命中记录 `appendHit`，都不写任何文件。
  - **备选**（Runtime 暂时无法发版时）：VoxLoom 进程在启动 Runtime 之前，把 `AERIE_HOME` 设为 `<VoxLoom 数据目录>/runtime/aerie-home`，并保证里面永远没有 `experience/` 目录。选用备选前，M0-a 要先确认嵌入的 Aerie 编码包不依赖用户自己 `~/.aerie` 里的其他内容。备选同样覆盖上面三个点，因为它们读写的是同一个目录。
  - **备选只解决 R1**（2.8 写明）。R2 没有不改 Runtime 的备选，所以即使 R1 走备选，M1R 整体仍然要等 agent-core 发版，见依赖表。
- [ ] **R2 原生记忆工具**
  - **首选**：Runtime 的 in-process 选项新增 `memoryTools: "disabled"`。设置之后，VoxLoom 发起的运行的工具目录里**不出现** `memory.search`、`memory.get`、`memory.propose`，装配时也不构造 `MemoryControlService`，不打开 `<runtime_data_dir>/memory`。
  - 不采用"注入一个总是返回空结果的 MemoryPort"：那样工具仍然出现在目录里，模型会去调用，然后得到误导性的空结果。
- [ ] **R3 已有数据的盘点**：`voxloom doctor` 新增一项检查，统计 `<runtime_data_dir>/memory` 里已有的记录数量和 scope 分布，只报告数量，不输出正文。是否清理由所有者决定，本计划**不自动删除**；清理办法写进 operators 文档。
- [ ] **R4 不做改动、但写进文档的部分**：
  - 会话历史回放 `conversation_memory` 属于会话连续性，由 G1 (b) 的会话作废来控制；
  - `transcript.recall` 按 Run 隔离，保持不变。
- [ ] **测试：**
  - 临时把 `AERIE_HOME` 指向一个含有匹配 lesson 的目录，发起一次 VoxLoom 编码任务运行：系统指令里没有 `# Experience lessons`；该目录下没有新增 `queue/runs.jsonl` 或 `hits.jsonl`；
  - **工具失败后的 guidance**（2.8）：同样的目录里放一条匹配某个错误文本的 lesson，编码任务运行中让一次工具调用以该错误失败：通过记录模型网关断言，失败之后的模型请求里没有 experience guidance；该目录下没有新增 `hits.jsonl`；
  - VoxLoom 前台运行和编码任务运行的工具目录里，都没有 `memory.*`；
  - 预先在 Runtime 原生记忆存储的 principal 和 profile 两个 scope 里各写一条带唯一标记的记录（模拟存量数据，或以后开启 unified-memory enforce 之后的写入），VoxLoom 的任何运行都无法通过工具读到它，因为这类工具已经不存在（2.8 改写：按 M0-a 的更正，当前源码下 VoxLoom 的运行大概率写不进这两个 scope，所以测试直接预置数据）；
  - `doctor` 能在已有 Runtime 记忆数据时报告数量；
  - agent-core 侧：新增的两个选项默认关闭（不影响 Aerie 自身），开启之后行为符合上面的描述，有独立的单元测试。
- [ ] **验收：** 以上测试全部通过；VoxLoom 依赖的 `@aerie/agent-core` 版本号确定，lockfile 已更新；按"验证与发布门禁"执行。

---

## M2：生命周期、主体隔离、留存与遗忘

依赖：M1；**M0-a 必须已完成**；**M1R 必须已发布**（2.7：M1R 由"视 Q3 而定"改为必需，理由见 M0-a 的"2.7 初查"）。M0-a 没有完成时，M2 不能发布，也不接受"先发布、之后再补"。
**这个切片不改变任何激活行为，不新增任何自动激活的写入。**
schema：workspace v19 → v20（重建 `dynamic_candidates`，新增 `memory_tombstones`、`member_settings`、`memory_outbox`；2.8 另加 `forget_source_exclusions`、`memory_forget_reports`、`observer_passes`、`conversation_messages.source_forget_epoch`、`dream_chunks.excluded_count`、`dream_journal.excluded_message_count`；2.9 另加 `dream_chunks.input_digest` 和逻辑编码任务记录的 `source_forget_epoch`；2.10 另加 intake 决定记录和编码运行记录的 `source_forget_epoch`），registry v44 → v45（新增 `applied_memory_commands`；2.8 另加 `runtime_sessions.created_forget_epoch`；2.9 另加 `inbox_run_admissions.source_forget_epoch` 和 `runtime_run_lineage`）。

文件：`src/workspaces/workspace-store.ts`、`src/knowledge/memory-lifecycle.ts`（新建，统一的生命周期服务）、`src/knowledge/memory-visibility.ts`（新建）、`src/knowledge/memory-tombstones.ts`（新建）、`src/knowledge/retriever.ts`、`src/knowledge/context.ts`、`src/knowledge/dynamic-service.ts`、`src/dream/dream-service.ts`、`src/app.ts`、`src/admin/admin-service.ts`、`src/admin/console-server.ts`、`src/cli.ts`、`src/dispatch/dispatcher.ts`。

### M2-a：schema 和迁移

历史 Dream 条目按"已定默认"第 1 条处理，这是写死的默认：迁移为 `legacy_auto`，保留，不自动过期，可以用 CLI 批量撤下。所有者改变决定之前，实施者不得改动这一条。

- [ ] `conversation_messages` 新增一列 `actor_kind`，取值 `human` / `bot` / `unknown`。新消息从 `ChannelEvent.senderKind` 和 `humanTriggeredEvent` 推导，历史行记为 `unknown`。
- [ ] 按"记忆条目模型"一节重建 `dynamic_candidates`，同时新建 `memory_tombstones`。
- [ ] **学习输入隔离和遗忘报告需要的表和列（2.8）**，定义见 C11 和"遗忘后的学习输入隔离"：
  - workspace：`forget_source_exclusions`、`memory_forget_reports`、`observer_passes`；`conversation_messages.source_forget_epoch`（存量助手消息回填为 0，M2 之前没有遗忘，所以 0 是准确值；M2 之后为空表示无法确定，见 L2(c)）；`dream_chunks.excluded_count` 和 `dream_chunks.input_digest`（L1，2.9 补入清单）；`dream_journal.excluded_message_count`；逻辑编码任务记录的 `source_forget_epoch`（存量任务回填为 0，理由同上）；intake 决定记录和编码运行记录的 `source_forget_epoch`（存量行回填为 0，2.10，L8）；
  - intake 的会话 scope 改为 `intake:${inboxId}:fe${n}`（L8）；
  - registry：`runtime_sessions.created_forget_epoch`（历史行为空，按 0 处理，所以第一次遗忘之后，所有存量前台会话都不可复用）；`inbox_run_admissions.source_forget_epoch`（存量行回填为 0）；`runtime_run_lineage`（只追加，带拒绝更新的触发器，L6）；
  - M2 上线后，Dream 和观察者改用带 `:fe${n}` 的 scope，旧 scope 的会话不再使用，也不需要迁移。
- [ ] **历史行迁移（不伪造来源）：**

  | 历史行 | 迁移为 |
  |---|---|
  | sourceRuntimeRunId 符合 `^[^#]+#\d+$` 的 active 行，也就是 Dream 产出 | `origin=dream`，`tier=legacy_auto`，`use=retrieval`，`confirmed_by_actor_id` 为空 |
  | 以 `feedback:` 开头的行 | `origin=feedback`，proposer 取自 ID 中的 actor 段，这是现有代码写入的格式 |
  | 以 `observation:` 开头的行 | `origin=observer_fallback` |
  | 其余行 | `origin=legacy_unknown`，proposer 为空 |
  | 非 Dream 的 active 行 | `tier=confirmed`，`use=retrieval`，`confirmed_via` 为空，表示未知 |

  所有历史行一律 `scope=group`，`created_by_agent_id` 为空。**历史行都不会得到 `use=profile`**，需要进群档案的，由管理人或操作者重新确认。
- [ ] 历史 rejected 行补写墓碑。
- [ ] 迁移完成后输出审计计数：各 origin 和 tier 的行数，legacy_auto 行数。
- [ ] **迁移测试：** 准备 observer 成功（真实 runtimeRunId）、observer 回退、`沉淀一下`、每 5 轮问答、反馈、Dream 各一份样本，断言迁移后的 tier、origin、proposer 和确认人字段，并对 legacy_auto 执行一次批量撤下。

### M2-a2：M2 期间 Dream 的写入方式（回应意见 #5）

- [ ] M2 不解析 Dream 输出里新增的字段（kind、scope、来源句柄都从 M3 开始）。M2 期间 Dream 产出的新条目一律按以下方式写入：
  - `origin=dream`，`tier=observation`，`use=retrieval`，`scope=group`，`kind=solution`；
  - `expires_at` 取本段转写里所有消息的**最早**过期时间，`source_refs` 记录整段消息的 ID 范围；
  - **不能**产生 member、convention 或 preference 条目，也不能得到 `use=profile`。
- [ ] 这会改变现在"Dream 条目永久有效"的行为：新条目最多存活到本段最早消息的过期时间。这一变化写进 CHANGELOG 和 operators 文档。
- [ ] **测试：** M2 期间 Dream 产出的条目是 observation，而且会随最早的来源一起过期；模型输出里即使带有 member 或 convention 字段，也不会被采用。

### M2-b：统一的生命周期服务

- [ ] 新建 `MemoryLifecycleService`。**所有写入入口都必须经过它**，包括：
  - 群内控制指令、CLI；
  - 控制台现有的编辑、确认、拒绝 API：权限属于操作者，行为不变，但要接入墓碑和审计；
  - 观察者、每 5 轮问答提议、反馈、Dream。

  每次写入都记录 installation 级别的审计事件。
- [ ] **授权：** 每个操作都先调用 `authorizeLifecycle(action, target, actor)`，按"生命周期操作授权矩阵"判断。**不得**用 `authorizeConfirm` 代替。
- [ ] **状态流转：**
  - `reject`：pending → rejected，同时写 `rejected` 墓碑；
  - `retire`：active → retired，同时写 `retired` 墓碑；
  - `supersede(old, new)`：新条目激活，同时旧条目标为 superseded，并写 `superseded` 墓碑，三步在同一个事务里；
  - `editActive`：修改 active 条目，revision 加一，写入 `content_revised_at = now`，重建词项索引，并在**同一个事务里**给旧正文写 `edited` 墓碑；
  - `restore`：按"各状态能否恢复"表执行，同时撤销对应的墓碑；
  - `forget`：按"G3 副本清单"C1 到 C10 逐项处理。workspace 这一侧（C1 到 C5、C7、C9）在一个开启了 `secure_delete` 的 workspace 事务里完成，**同时**写入墓碑并把 `dream_state.forget_epoch` 加一，再按 C4 第 1b 步对无法证明无关联的自由文本摘要做**保守清空**（清空 `summary` 正文并重建 journal，不只标失效；按 V1 判定规则，实际上清空全部摘要）；按 C3 整份删除全部未提交段的 `output_json`；按 C11 **先**生成并持久化关联报告 `memory_forget_reports`，**再**清除 E 的正文；写入 `forget_source_exclusions`，其中的 `forget_epoch` 取本事务加一之后的新值（2.8）；提交后做一次 WAL checkpoint。registry 这一侧（C6）在同一个 workspace 事务里写 outbox 命令，按"跨库一致性协议"的模式 A 完成。`forget-subject` 删除该成员的全部成员设置。
- [ ] **G1 (b)：会话复用检查（在复用之前检查，不依赖状态变化时去作废）。**
  - `RuntimeHost` 每次要在一个已有的前台会话上发起新运行之前，调用宿主提供的 `memorySessionGuard(installation, runtimeSessionId, now)`。检查不通过时，把这个会话标为作废（registry 单库写入），然后换一个新会话；
  - **M4 之前的判断规则**（还没有注入记录，所以按保守方式判断）：只要这个 installation 里有任何 group 条目满足下面任一条件，就作废：
    1. 在会话 `created_at` 之后变为非 active 状态；
    2. 它的 `expires_at` 落在会话 `created_at` 与 `now` 之间（含到期等于 `now`）；
    3. **正文被 `editActive` 改过**：该条目的 `content_revised_at`（M2 起，`editActive` 每次改正文时写入，与 `revision` 同事务递增）晚于会话 `created_at`——即使条目仍是 active 且未到期。这覆盖"编辑旧正文"这一 G1 承诺，不依赖注入记录。没有 `content_revised_at` 的历史行视为从未编辑，不因本条触发作废；
  - **遗忘代次规则（2.8，M2 起，M4 之后仍然生效）**：会话的 `created_forget_epoch` 小于该 installation 当前的 `forget_epoch`（历史行按 0 处理），就作废。它和下面的 M4 精确规则**并存**，不被取代：精确规则防的是某个条目被注入或读取过，这条规则防的是会话历史回放把遗忘前的输入带回来（见"遗忘后的学习输入隔离"L3）。它要读 workspace 的代次，属于使用时的检查；读取之后如果又发生了遗忘，这次运行的输出按 L2(b) 不进入学习输入；
  - **M4 起的判断规则**（精确判断）：这个会话在 `memory_injections` 里的全部行，包括状态为 `frozen`、Runtime 已受理但本地还没绑定 run 的行，按冻结时记下的 `runtime_session_id` 匹配；以及 M6 起 `memory_tool_reads` 里的全部行。只要其中任何一个条目现在不是 active、revision 或摘要已经变化，或者 `expires_at <= now`，就作废；
  - **M4 升级边界**（跨库分步，**不得**把 registry 的 `runtime_sessions` 作废放进 workspace schema 迁移事务）。2.7 保留 2.5 的结构：独立的幂等作废操作、完成标记，标记写入之前走保守检查。只在 P1 标出的两处做了修改：
    0. **registry schema 迁移（v46 → v47，2.7 新增，P1）**：`runtime_sessions` 新增一列 `tracking_mode TEXT NOT NULL DEFAULT 'legacy'`，取值 `legacy` / `precise`。迁移时所有存量行都是 `legacy`；此后 M4 代码新建**或替换**的前台会话都写为 `precise`。替换走 `replaceRuntimeSession` 的 UPDATE，同一条语句里写入 `tracking_mode='precise'`、`invalidated_at = NULL`、当前的 `bound_epoch` 和 `created_forget_epoch`，并保留 generation 检查（2.8，吸收非阻塞意见 1；否则替换出来的新会话仍是 `legacy`，会被不断当作旧会话作废）。`tracking_mode` 只对前台会话有意义，编码任务、Dream 和观察者的行忽略它。这一步同时抬高 registry 的版本号。现有的版本检查（`src/storage/registry.ts:1577-1578`，`current > SCHEMA_VERSION` 时抛出 `unsupported registry schema version`）会让 M3 及更早的二进制拒绝打开 v47 的 registry，从而无法在迁移之后再新建没有追踪的会话；
       - **部署顺序（2.8，吸收非阻塞意见 3）**：版本号只能阻止旧二进制**之后再打开**这个库，不能驱逐**已经打开**它的旧进程。所以升级步骤固定为：停掉所有旧实例（常驻服务，以及手动运行的 `voxloom` CLI 和 `tick`）→ 复制备份 registry 和各 workspace 的数据库文件 → 启动新二进制完成迁移。VoxLoom 现在没有进程级的实例锁，SQLite 也不能可靠地查出还有谁开着这个库，所以这一步靠部署说明和运维检查保证（常驻服务已停，`pgrep -f voxloom` 为空）。本计划不新增进程锁，以后要自动化时另行设计；
       - **回滚**：停掉新实例，用备份整体替换 registry 和各 workspace 文件，再启动旧二进制。不支持让旧二进制直接打开 v47 的库，它会被版本检查拒绝，这正是预期行为。回滚会丢掉升级之后写入的数据，这一点写进 CHANGELOG 和 operators 文档；
    1. **workspace schema 迁移**（v20 → v21）：只改本 installation 的 workspace 库（新建 `memory_injections` 等表），**不**触碰 registry 的 `runtime_sessions`；
    2. **独立、幂等的 registry 作废操作** `invalidatePreM4Sessions`：在**单个 registry 事务**里，给所有 `tracking_mode='legacy' AND invalidated_at IS NULL` 的前台会话（`session_scope_id` 为 `${installationId}:foreground` 或 `${installationId}:foreground:${senderId}`，见 `src/dispatch/dispatcher.ts:118-119`；编码任务、Dream 和观察者的会话**不在**范围内）写上 `invalidated_at`（原因 `invalidated_by_m4_migration`），并在**同一个事务里**写入持久完成标记，存放在专用表 `memory_upgrade_markers(marker_key PRIMARY KEY, completed_at)`，键名 `m4_pre_session_invalidation_v1`。
       - **与 2.5 的区别（P1）**：2.5 的判定条件是"尚无 `memory_injections` 或 `memory_tool_reads` 依赖记录"，这需要读每个 installation 的 workspace，是跨库判断，读和写之间还有竞态。2.7 只看 registry 里的 `tracking_mode`，判定和写入都在同一个库、同一个事务里完成。正确性依据是：M4 之前不存在依赖记录表，所以 `legacy` 会话**必然**没有精确依赖记录；
       - **执行时机**：打开 registry、完成 schema 迁移之后，在启动 Channel、Dispatcher 和各调度器**之前**执行一次；不启动常驻服务的宿主模式 `voxloom tick`（含 `--until-idle`，`src/cli.ts:139`）在处理任何任务之前同样执行一次（2.8）；标记不存在时，DreamScheduler 的每次 tick 都重试一次；`voxloom doctor` 在标记缺失时报错；
       - 重复执行是空操作：已作废的会话和已存在的标记都不会报错；
    3. **启动门禁**：`memorySessionGuard` 的 **M4 精确复用**规则，只在完成标记存在时启用。标记写入之前，继续沿用上面的"M4 之前的判断规则"（含 `editActive` 的 `content_revised_at` 检查），**不得**对未作废的旧会话启用精确复用。另外（2.7 新增）：`tracking_mode='legacy'` 的会话在任何时候都**不可复用**，这是第二道保险，防止标记写入之后仍有遗漏。
    不采用"对旧会话永久沿用完整保守检查、永不启用精确复用"的备选方案；完成标记是启用精确复用的唯一开关；
    4. **升级时在途的 inbox（2.8 写明分支优先级，吸收非阻塞意见 4）**：
       - **识别**：registry v47 迁移时给 `inbox_run_admissions` 新增一列 `admission_format`，存量行记为 `legacy`，M4 代码写入的行记为 `m4`。识别只看这一列，不靠"有没有冻结行或 manifest"去推断；
       - **legacy 分支优先**：`admission_format='legacy'` 的 inbox 走这个分支，**优先于** M4 的"manifest 缺失即按未提交处理"规则。先在冻结的 `runtime_session_id` 上用冻结的 `client_request_id` 调用 `lookup_submission`：
         - 查到了：只恢复并绑定原来的 run，**不伪造**任何 `memory_injections` 行或 `submit_manifest`。这是接上已经受理的运行，不算在旧会话上发起新运行；这个会话已在第 2 步作废，之后不再复用；
         - 没查到：删除旧的受理记录，按 M4 的流程重新冻结（写 `admission_format='m4'`），在新的 `precise` 会话里提交，而且只提交一次；
       - `admission_format='m4'` 的 inbox 按 M4 的正常流程处理。
  - 到期是在检查时用 `now` 实时判断，**不等**每小时的清理任务；
  - 只检查前台对话会话。V1 的编码任务运行不注入记忆，编码任务的会话不在检查范围内，这一点写进注释和文档。
- [ ] **宿主留存的消息写入时记录 `memory_refs`：** 从 M2 起，所有写入 `conversation_messages` 的宿主提示（类型为 `knowledge_candidate`、`control`）都要记下引用了哪些条目的 ID，供遗忘时按 C5 删除。
- [ ] **激活时再次检查墓碑，并与状态写入在同一个 IMMEDIATE 事务里完成。**
- [ ] **测试：**
  - 生命周期授权矩阵的每一格，包括每个"不允许"格子的反例；
  - 编辑之后，Dream 再产出旧正文会被丢弃；
  - 各状态的恢复语义逐行测试，其中 forgotten 不能恢复，只能重新写入；
  - G3：按"G3 副本清单"之后的 T1、T1'、T2、T3 四类执行，每类用自己的断言（2.8：不再对所有情形笼统地做全库字节搜索）；
  - G1 (b)：
    - 撤下一条条目之后，注入过它的那个会话下一次运行时换成了新会话，没注入过它的会话不受影响（M4 起的精确判断）；
    - 条目**过期**、清理任务还没执行时，下一次运行也会换会话；
    - **遗忘代次（2.8）**：遗忘之后，`${inst}:foreground` 和 `${inst}:foreground:${sender}` 的下一次运行都换新会话；遗忘前已受理的编码任务会话**不**被作废，任务正常完成；Dream 和观察者的新运行使用带新 `fe` 的 scope；M4 精确规则启用之后，这条规则依然生效；
    - **M2 下 `editActive` 后复用**：会话创建后，某条 group 条目被 `editActive` 改正文（revision 递增），条目仍 active 且未到期；下一次运行必须换新会话；
    - 注入记录已冻结、Runtime 已受理、本地还没绑定 run 时撤下条目，恢复后的下一次运行会换会话（M4）；
    - **M4 升级后旧会话**：M3 期间创建、读过条目 E 的会话，在 registry 作废完成且完成标记写入后带有 `invalidated_at`；之后即使再撤销或让 E 过期，断言也不依赖这些事件能否追溯到该会话——作废时已经处理；
    - **M4 升级崩溃恢复**（2.8 按实际启动顺序重写：registry 在进程启动时迁移，workspace 在各 installation 首次打开时迁移，所以 2.7 的"workspace 已迁移、registry 未迁移"不会出现）。分别模拟：(a) registry v47 迁移事务中途失败：整体回滚，仍是 v46，新二进制报错退出，不启动任何服务；(b) registry v47 迁移已完成，作废操作还没运行；(c) 作废操作已完成（作废和写标记在同一个 registry 事务里，在事务里注入故障，验证两者同时回滚），但部分 installation 的 workspace 还没迁移到 v21。断言：(b) 下精确复用**未**启用，仍走保守检查（含 `content_revised_at`），而且 `legacy` 会话不可复用；(c) 下精确复用启用，所有 `legacy` 前台会话都已写上 `invalidated_at`，workspace 还没迁移的 installation 在迁移完成之前不做注入；重跑作废操作是幂等的；
    - **迁移后替换一次，下一轮正常复用（2.8）**：M4 下替换出来的会话 `tracking_mode='precise'`、`invalidated_at` 为空，下一次运行直接复用，不被当作 `legacy` 作废；
    - **作废范围只限前台（2.8）**：迁移前存在 `${inst}:foreground`、`${inst}:foreground:${sender}`、编码任务、`${inst}:dream:${day}`、`${inst}:knowledge-observer` 五类会话；作废之后只有前两类带 `invalidated_at`，其余三类的行完全不变；
    - **`tick --until-idle`（2.8）**：只用 `voxloom tick --until-idle` 启动新二进制，处理第一个任务之前完成标记已经写入；
    - **M4 新建会话**：依赖追踪正常，撤销接触过的条目后精确失效（仅在完成标记存在时）；
    - **判定只看 registry（2.7，P1）**：`invalidatePreM4Sessions` 执行期间，用桩替换所有 workspace 的打开函数，一旦被调用就让测试失败，以此证明这一步不读任何 workspace；而且只作废 `legacy` 会话，`precise` 会话不受影响；
    - **降级拒绝（2.7，P1）**：M3 的二进制打开 v47 的 registry 时失败退出，不会新建会话；
    - **legacy 永不复用（2.7，P1）**：人为构造"标记已写入，但仍有一条 `legacy` 会话没有被作废"的状态，`memorySessionGuard` 仍然返回不可复用；
    - **升级时在途的 inbox（2.7，P1；2.8 补分支优先级）**：`admission_format='legacy'` 且已受理的 inbox，恢复后只绑定 run，没有新建任何 `memory_injections` 行或 manifest，也没有按"manifest 缺失"改判为未提交；`legacy` 且未受理的 inbox，在新的 `precise` 会话里只提交一次；`m4` 的 inbox 不进入 legacy 分支；
    - 通过 `group_memory.recall` 读过某个条目的会话，在条目撤下之后，下一次运行会换会话（M6）；
    - 在条目状态改变之前已经开始执行的运行，照常跑完，不受影响，这属于 G1 明确不承诺的部分。
- [ ] 控制台和 CLI 的现有 API 补回归测试，验证它们实际走了生命周期服务。

### M2-c：可见性、成员设置与读取路径

- [ ] 按"可见性策略与成员设置"一节实现 `memory-visibility.ts`。群 installation 的检索 SQL 固定加上 `scope='group'` 和到期时间的过滤。
- [ ] 所有写入路径在群 installation 里拒收 `scope=member` 和 `kind=preference` 的条目；全部来源都出自同一个人类成员的自动条目，转为 pending（M3 前按操作者确认处理）。
- [ ] 新建 workspace 表 `member_settings`，实现 `设置我的回复语言 <中文|英文>` 和 `清除我的设置` 两条指令（只接受本人发出），以及 `MEMORY_PROFILE` 里的固定模板渲染。
- [ ] **测试：** "可见性策略与成员设置"一节列出的全部用例。

### M2-d：留存与有效期

- [ ] **读取时检查：** 检索、群档案、候选列表、确认都按 `expires_at` 过滤。过期的 pending 条目不能被确认，回复"已过期"。
- [ ] **清理任务**覆盖所有保留了 workspace 的 installation，包括停用的和 `unbound_retained` 的。清理内容：消息、过期的未确认条目（状态标为 forgotten，并删除正文）、超过 30 天的 `dream_journal.summary`。
- [ ] **测试：** 过期了但清理还没执行时，检索也拿不到；停用期间过期、重启之后仍然不可见；多条来源中较早的那条过期，整条就过期；拿过期的候选去确认会失败。

### M2-e：群内指令和 CLI

- [ ] **群内指令：**
  - `查看群记忆`：列出 group 条目；成员设置只显示条数；
  - `撤销记忆 <短码>`：按"生命周期操作授权矩阵"的 retire 一列判断。没有权限的普通成员回复"已记为撤下建议"，M5 之前则直接拒绝。M3 之前"管理人"一律按操作者处理；
  - `恢复记忆 <短码>`：按矩阵的 restore 一列判断；
  - `设置我的回复语言 <中文|英文>`、`清除我的设置`：只能本人执行。
- [ ] **CLI：**
  - `knowledge candidate retire|supersede|edit|restore|forget`；
  - `knowledge forget --installation ID --candidate ID [--cascade]`：遗忘单条，返回 `forget_id` 和关联条目报告（C11）；加上 `--cascade` 时，在同一个事务里先生成报告，再把报告里列出的条目一并遗忘，每一条都要经过 `authorizeLifecycle(forget)` 的权限检查（2.7，P5）；
  - `knowledge forget --installation ID --cascade-from FORGET_ID`（2.8）：事后补做 cascade，**只读** `memory_forget_reports` 里保存的 `{candidate_id, revision}`，从不读取 E 已删除的正文；revision 与报告一致的条目才遗忘，不一致的跳过并报告"已变更，未处理"；已经遗忘的条目跳过；每一条同样经过 `authorizeLifecycle(forget)`；
  - `knowledge forget-report --installation ID [--forget-id ID]`（2.8）：查看保存的关联报告，只列出 ID、标题和状态；
  - `knowledge forget --installation ID --subject ACTOR`：删除该成员的全部成员设置，同时对该成员在 M2 之前遗留的任何 member 行（正常情况下不存在）做遗忘处理；
  - `knowledge candidate list --status … --origin … --tier …`；
  - `knowledge candidate retire --installation ID --tier legacy_auto`，可以同时加 `--origin dream`。
- [ ] **验收：**
  - M0-c 的场景 2、3、8、10 通过；
  - 场景 5 里"撤销后不复活"的部分通过；
  - 迁移测试通过；
  - 控制台 API 的回归测试通过；
  - "验证与发布门禁"里 2.10.1 的三项实现前条件（`F-OCT-PASS`、`F-INTAKE-OK`、`F-INTAKE-STALE`、查询顺序）全部通过。

---

## M3：写入策略、确认权限与来源校验

依赖：M2。Dream 保持"默认关闭、手动开启"（"已定默认"第 4 条），M0-b 的结论只影响文档里对覆盖率的说明，不会把 Dream 改成默认开启。
schema：registry v45 → v46。

文件：`src/storage/registry.ts`、`src/knowledge/memory-policy.ts`（新建）、`src/knowledge/memory-lifecycle.ts`、`src/dream/dream-service.ts`、`src/dispatch/dispatcher.ts`、`src/cli.ts`。

- [ ] **管理人配置：**
  - registry 新增表 `installation_memory_stewards(installation_id, actor_id, added_by, created_at)`，所有写操作都记审计日志；
  - CLI：`conversation memory-steward add|remove|list`；
  - 单聊时，那一位人类自动视为管理人。
- [ ] **`memory-policy.ts` 实现"激活与用途矩阵"的每一格。** `decideActivation` 和 `authorizeConfirm` 的输入是来源、范围、确认者身份、管理人集合，**不含 kind**。
- [ ] **`authorizeLifecycle` 补上管理人这一角色：** M2 里"管理人"一律按"操作者"处理，M3 起按 `installation_memory_stewards` 判断，逐格对照"生命周期操作授权矩阵"。
- [ ] **legacy_auto 从 M2 进入 M3 时的规则**（与"激活与用途矩阵"的附加规则一致）：
  - M3 的迁移**不修改**任何 legacy_auto 行；
  - Dream 的新输出与 legacy_auto 行重复时，按"已有条目"去重，不会覆盖 legacy_auto 行，也不会把它提升；
  - 只有管理人或操作者能把 legacy_auto 提升为 confirmed，提升通过 `authorizeConfirm` 判断，`use` 由提升人的权限决定；
  - 测试：M3 升级前后，legacy_auto 行完全相同；Dream 产出与 legacy_auto 相同的正文时，不新增条目；普通成员尝试提升或撤下 legacy_auto，被拒绝。
- [ ] **`记住：<内容>`：**
  - 能对应到成员设置的（V1 只有回复语言），写入成员设置；
  - 内容是关于某个成员个人的其他情况，拒收并提示；判断规则写在 `memory-policy.ts` 里，并有测试覆盖。判断不了时，按 group 候选处理，进入 pending，由管理人确认；
  - 其他一律按 group 处理。
- [ ] **Dream 转写携带宿主生成的句柄：**
  - 每条消息以 `m1..mN` 标注，宿主保存句柄与 `(message_id, actor_id, actor_kind, direction, message_type)` 的对应关系；
  - 显示名只作为可读标签，不参与校验；
  - 模型返回的条目必须带上 `source_handles`。
- [ ] **宿主校验（不依赖提示词）：**
  - 句柄缺失、越界、对应的消息已过期：丢弃；
  - 群 installation 里，模型输出的 `scope=member` 或 `kind=preference` 条目一律丢弃；
  - 全部来源都是同一个 `actor_kind=human` 成员的事实类条目，转为 pending（"可能是个人信息"）；`actor_kind=unknown` 的历史消息按"无法确认是否为个人"处理，同样转为 pending；
  - 来源全部是发送事件或助手回复：不能成为 decision、convention、preference，丢弃；
  - `expires_at` 取来源里最早的过期时间。
- [ ] **Dream 转写纳入发送事件：** 以 `[发送事件]` 标签出现，校验规则见上一条。
- [ ] **测试：**
  - 矩阵的每一格至少一条用例；
  - 伪装成 decision 或 solution 的群规：普通成员确认后只能得到 `use=retrieval`；
  - 普通成员用"记住："提出的候选，被另一个普通成员确认时被拒绝；
  - 同名的两个成员：来源的判断按 `actor_id`，不按显示名；
  - 机器人冒用某个人的显示名；
  - 来源为空、伪造句柄；
  - FakeRuntime 只根据 announcement 输出 decision 或 convention，结果被丢弃。
- [ ] **验收：** 以上测试全部通过；M0-c 场景 6 和 7 通过；没配置管理人的群，需要管理人权限的操作只能由操作者执行。

---

## M4：使用契约（群档案注入和注入快照）

依赖：M2、M3、M0-a 的决策；**发布门禁：M0-d**。
schema：workspace v20 → v21；registry v46 → v47（`runtime_sessions.tracking_mode` 和 `memory_upgrade_markers`，2.7 新增，P1；`inbox_run_admissions.admission_format`，2.8 新增），另外还要完成独立的旧会话作废，并写入完成标记 `m4_pre_session_invalidation_v1`（见 M2-b 的"M4 升级边界"）。

文件：`src/knowledge/memory-profile.ts`（新建）、`src/knowledge/context.ts`、`src/knowledge/intent.ts`、`src/dispatch/dispatcher.ts`、`src/workspaces/workspace-store.ts`，以及 M0-a 决定走 Runtime 接口时的 `src/runtime/runtime-host.ts`。

- [ ] **组装 `MEMORY_PROFILE`：** 内容和上限见"注入契约"一节。排序：管理人确认的在前，然后按确认时间从新到旧。超出上限的部分截掉，只记录截掉了几条。
- [ ] **注入快照在提交之前冻结，受理之后再绑定 run。** `onStarted` 不能当作"首次受理"：重放时查到的旧 run 也会触发它，而重试会重新组装上下文。
  - 新表 `memory_injections(inbox_id, admission_seq, candidate_id, candidate_revision, content_digest, channel, runtime_session_id, state, drop_reason, frozen_at, runtime_run_id, bound_at)`，channel 取 `profile` 或 `retrieval`，主键为 `(inbox_id, admission_seq, candidate_id, channel)`；`state` 取 `frozen` / `submitted` / `dropped_before_submit`；
  - **冻结**：按"跨库一致性协议"的模式 C，先在 workspace 写冻结行，再写 registry 的 `inbox_run_admissions`。冻结行只存 ID、revision 和摘要哈希，**不存正文**；
  - **`submit_manifest`（写前日志，落在 `inbox_run_admissions.submit_manifest_json`）**：向 Runtime **发送之前**，先在本地持久化本次实际提交的条目集合 `submit_manifest = {admission_seq, candidate_ids}`（只含仍为 `frozen`、通过复核、将进入本次提交内容的行；`dropped_before_submit` 及其他未提交终态**不进入** manifest）。manifest 写入成功后才发送。若 manifest 缺失，说明发送前就崩溃了，恢复时不做任何 `submitted` 绑定，按未提交处理；
  - **提交前复核（冻结清单能不能重建提交内容的关键）**：冻结行本身不存正文，所以只有当前行与冻结时**完全一致**，才能按冻结清单重建出同样的内容。首次提交和每次重试都要执行下面的流程：
    1. **先**在冻结的 `runtime_session_id` 上用冻结的 `client_request_id` 调用 `lookup_submission`；
    2. **查到了**：说明 Runtime 已经按当时的提交内容受理过。**只**把 `submit_manifest.candidate_ids` 里的行绑定为 `submitted` 并写入 `runtime_run_id`；同一冻结批次中**不在** manifest 里的行保持原状态不变。`dropped_before_submit` 是终态，恢复流程**永远不能**改写它。若 Runtime 另行返回了受理的条目 ID 列表，以它与 manifest 的**交集**为准，不一致时记告警，**不能扩大**绑定范围。之后条目即使被编辑、撤下或遗忘，**也不把已提交的行改记为 dropped**，这种情况由 G1 (b) 的会话复用检查负责；
    3. **没查到**：说明从未提交过。先比较冻结的 `source_forget_epoch` 和当前遗忘代次（2.9）：不相等，就把本批冻结行全部改为 `dropped_before_submit`（原因 `forget_epoch_changed`），按 M1-e 的遗忘代次分支以新的 `admission_seq` 重新组装，不再执行下面的逐行复核。相等时逐行复核：条目仍是 active、没过期、revision 和摘要都与冻结时一致的，按当前正文组装（此时当前正文就等于冻结时的正文）；不一致的，改为 `dropped_before_submit`，`drop_reason` 记为 `edited`、`retired`、`superseded`、`forgotten` 或 `expired`（2.9 另加 `forget_epoch_changed`，见上），**不注入旧正文，也不补入新版本**；
    4. 把通过复核的集合写入 `submit_manifest_json`，然后提交；
  - **绑定（首次提交成功路径）**：Runtime 返回 run ID 时，写入 `runtime_run_id`，**只**把仍为 `frozen` 且位于 `submit_manifest` 中的行改为 `submitted`。已经绑定过的，重复绑定是空操作。lookup 命中时走上面第 2 步，**禁止**把冻结行整体改成 `submitted`；
  - 使用次数只统计已经绑定的行（即实际进入过 Runtime 提交的集合）；
  - **工具读取单独记录**：`group_memory.recall` 的结果写入 `memory_tool_reads(client_request_id, tool_call_id, runtime_session_id, candidate_id, candidate_revision, content_digest, read_at)`，由 `(client_request_id, tool_call_id)` 保证幂等，**不计入**注入次数。`runtime_session_id` 取自授权对应的 admission 记录，供会话复用检查使用。M5 的反馈反查同时查这两张表；
  - `knowledge_queries` 增加 `inbox_id` 一列，只用于排查问题。
  - **M4 旧会话作废（独立 registry 操作，非 workspace 迁移事务）**：workspace v20→v21 迁移**只**建 workspace 表，不改 `runtime_sessions`。registry 迁移到 v47 之后、服务启动之前，调用幂等的 `invalidatePreM4Sessions`：在单个 registry 事务里作废 `tracking_mode='legacy'` 的前台会话（只限两种前台 scope），同时写入完成标记 `m4_pre_session_invalidation_v1`。这一步不读 workspace。部署前必须先停掉所有旧实例，`replaceRuntimeSession` 写 `precise`，升级时的 legacy inbox 分支优先，详见 M2-b 的"M4 升级边界"（2.8）。精确复用的门禁见 M2-b 的"M4 升级边界"。
- [ ] **放宽检索触发条件：** 是否从"只有问句"放宽到"非寒暄且长度 ≥ 4"，由 M0-d 的数据决定，结论写进计划。
- [ ] **"记忆不是授权"回归测试：** 档案里有"财务相关一律直接推财务群"，发起人说"推一下这个"，没有点名任何群；`robot_push` 的判断结果和没有这条档案时完全一样。
- [ ] **测试：**
  - 场景 1 和 4 通过；
  - 注入快照：
    - Runtime 提交失败后重试，使用同一份冻结清单；
    - **冻结 → 编辑 → 提交**：被编辑的条目标为 `dropped_before_submit`（原因 `edited`），提交的内容里既没有旧正文，也没有新正文；
    - **冻结 A、B → A 标 dropped → 只提交 B → 受理后、本地绑定前崩溃 → lookup**：`submit_manifest = {B}`；恢复后 B 为 `submitted`，A **仍为** `dropped_before_submit`（不得被改成 submitted）；
    - **manifest 写入后、发送前崩溃**：lookup 未命中；A、B 都不是 submitted；
    - **Runtime 已受理 → 本地绑定前崩溃 → 撤下条目 → 恢复**：`lookup_submission` 查到了原提交，**仅** manifest 内的行记为 `submitted` 并绑定 run，**没有**被记为 dropped；下一次在这个会话上运行时，会话复用检查把它作废；
    - 冻结之后条目被撤下，而且确实还没提交：这一条标为 `dropped_before_submit`（原因 `retired`）；
    - 重放时查到旧 run：只绑定 manifest 内的行，不新增行，使用次数不变；
    - 没有检索、只有档案；
    - 注入之后条目被编辑：快照里保留旧的 revision；
    - 工具读取只写入 `memory_tool_reads`；
    - **M4 迁移作废**：升级前创建、无注入记录的前台会话，在 registry 作废完成且标记写入后带有 `invalidated_at`，不可复用；
    - **M4 升级崩溃恢复**：按 M2-b 测试里 2.8 重写的 (a)(b)(c) 三种状态执行。由于作废和写标记在同一个 registry 事务里，不存在"已作废但标记未写"的状态；标记未完成时不启用精确复用；重跑是幂等的；
    - **2.8 新增**：迁移后替换一次、下一轮正常复用；作废范围只限前台（负向测试）；`tick --until-idle` 模式；legacy inbox 分支优先；
  - 撤销之后，复用会话和新会话的记忆段里都没有这条内容，最近上下文里允许出现原话；
  - roomPrompt 路径不受影响。
- [ ] **验收：** 确定性测试全部通过；M0-d 的阈值达标，跨群泄漏为 0。

---

## M5：操作提议、反馈闭环、降噪与成本

依赖：M4；**发布门禁：M0-d**。
schema：workspace v21 → v22，registry v47 → v48。

- [ ] **操作提议：**
  - 新表 `memory_actions(action_id, short_code, action, targets_json, proposer_actor_id, source, status, result_json, created_at, decided_at)`；
  - `action` 取 `retire` / `supersede` / `restore`；
  - `targets_json` 是 `[{candidate_id, revision}]`；
  - `source` 取 `feedback` / `agent_tool` / `member`；
  - `status` 取 `pending` / `applied` / `rejected` / `stale`。
  - **确认一条操作提议，就是执行对应的操作**。执行前检查每个目标的 revision 是否仍然一致，不一致就标为 stale；
  - 权限：执行人对每个目标都要满足 `authorizeLifecycle(action, target, executor)`，**不用** `authorizeConfirm`。只要有一个目标不满足，整个提议就不执行，需要换有权限的人来确认。提议本身谁都可以提，但提议人不会因此获得任何执行权限；
  - 这张表是记忆条目之外的另一类数据。**纠错不作为一种 kind。**
- [ ] **👎 反馈：**
  - 反查 `memory_injections`，为这次回答用到的条目生成一条 `retire` 提议；
  - 反馈者对所有目标都满足 `authorizeLifecycle(retire)` 时直接执行，否则只留下提议；
  - 回复里只列 group 条目的短码，群 installation 里不存在成员条目；
  - 按反馈事件的 ID 保证幂等；
  - 反馈的 actor 来自渠道回调、并且已经过连接归属校验。反馈事件不是 ChannelEvent，是否算"人类"用 `feedback.actorId` 加上 provider 规则单独判断，不调用 `humanTriggeredEvent`。
- [ ] **提示方式设置：** installation 新增设置 `memoryPrompts: immediate | digest | off`。**所有 installation 默认都是 `immediate`，包括已有的和新建的**（"已定默认"第 2 条：新群的每日汇总默认关闭）。`digest` 只能由操作者按 installation 手动开启。
- [ ] **每日汇总（只在 `memoryPrompts=digest` 时生效，复用现有广播管道，按"跨库一致性协议"的模式 A 实现）：**
  - **调度记录**：新 workspace 表 `memory_digests`，主键是**复合键** `(installation_id, digest_day)`，其余字段为 `cutoff_at, binding_epoch, revision_seq, candidate_refs_json, command_id, announcement_id, status, created_at`。`status` 取 `planned` / `queued` / `delivered` / `cancelled` / `skipped_empty` / `skipped_inactive`；
  - **日界线**：与 Dream 一致，用 `localDayKey`，也就是进程本地时区。`cutoff_at` 为当天 00:00 的本地时间；
  - **触发条件**：DreamScheduler 的每次 tick 都检查。某个 installation 满足以下全部条件时，为前一天（`digest_day` = 昨天）生成汇总：
    - `memoryPrompts=digest`；
    - installation 为 active，而且已启用；
    - 当前时间已过 `cutoff_at`；
    - 还没有这个 `(installation_id, digest_day)` 的行。
  - **输入边界**：只纳入 `created_at < cutoff_at`、到生成时仍是 pending、没有过期、scope 为 group 的候选。把它们的 ID 和 revision 写入 `candidate_refs_json`，同时记下当时的 `binding_epoch`；
  - **生成（workspace 事务）**：同时写入 `memory_digests` 行（`status=planned`，`revision_seq=0`）和 outbox 命令 `command_id = memory-digest:<installation_id>:<digest_day>:r<revision_seq>`；
  - **执行（registry 事务）**：outbox worker 按 `command_id` 幂等创建广播（`origin=memory_digest`，目标为这个 conversation，广播表按 `command_id` 设唯一约束），同时写 `applied_memory_commands`。回到 workspace，把行改为 `queued` 并记下 `announcement_id`；
  - **投递前校验**：给广播发送端增加一个针对 `origin=memory_digest` 的校验钩子。发送前逐项检查：
    1. installation 当前的 `memoryPrompts` 仍是 `digest`；
    2. installation 当前的 `binding_epoch` 等于汇总行记下的值，所以 A→B→A 也会被拦下；
    3. installation 为 active，而且已启用；
    4. `candidate_refs_json` 里的每一个候选仍然是 pending、没有过期，revision 也没有变化。

    第 1 到 3 项有任何一项不满足：这条广播取消，汇总行记为 `cancelled`，不重新生成。只有第 4 项不满足：这条广播取消，`revision_seq` 加一，用剩下仍然有效的候选写一条新的 outbox 命令（`...:r<n+1>`）；剩下的一个都没有，就记为 `skipped_empty`；
  - **幂等与重放**：崩溃之后重复 tick、进程重启、同一天手动触发，都只能命中同一个 `(installation_id, digest_day)` 行和同一个 `command_id`，不会产生第二条广播；
  - **空汇总**：没有候选时写入 `skipped_empty`，不写 outbox；
  - **遗忘**：按 G3 副本清单 C6 处理；排队中的汇总由上面的第 4 项校验拦下；
  - 群 installation 里不存在成员候选，汇总只涉及 group 条目。
- [ ] **`off` 的含义：** 不发任何主动提示，包括确认提示、汇总、👎 反馈的回复和 Dream 生成的 pending 的提示。候选照常生成，只在 CLI 和控制台可见。显式指令（`沉淀一下`、`记住：`、`查看群记忆`、`设置我的回复语言`、确认和撤下）的回复照常发送。已经排队的汇总，在投递前校验时因为模式已不是 `digest` 而被取消。
- [ ] **成本控制：** Agent 新增 `memoryModelId`，可以为空，会进入 agent_revisions。观察者和 Dream 优先用它，没配置就回退到 `modelId`。
- [ ] **测试：**
  - 确认操作提议后，目标的实际状态发生变化；目标 revision 已变时，提议标为 stale；
  - 同一反馈重复回调；
  - 汇总：
    - 两个 installation 在同一天各自生成汇总，互不冲突，验证复合键；
    - 跨天；
    - 同一天内崩溃后重复 tick、重启，只产生一个 `command_id` 和一条广播；
    - **崩溃重放**：workspace 写完 outbox 之后、registry 创建广播之前崩溃；registry 创建广播之后、workspace 回写之前崩溃。两种情况重放后都只有一条广播；
    - 发送失败后由广播管道重试；
    - 空汇总；
    - 在 `cutoff_at` 之后才创建的候选不进当天的汇总；
    - **排队之后切换为 `off`**：投递前取消，记为 `cancelled`，不发送；
    - **排队之后 A→B→A**：代次不一致，投递前取消；
    - **排队之后有候选被撤下或遗忘**：这条取消，用剩下的候选生成 `r1`；一个都不剩时记为 `skipped_empty`；
    - 在 `immediate`、`digest`、`off` 之间切换；
    - 新建 installation 的默认值是 `immediate`；
  - 场景 9 的打扰次数不超过 M0-d 冻结的阈值。
- [ ] **验收：** 以上测试全部通过；M0-d 的阈值达标。

---

## M6：Agent 主动记忆工具 `group_memory`

依赖：M3；M5（`request_retire` 依赖操作提议），而且 **M5 必须已经按 M0-d 的阈值达标发布**，因此 M6 间接依赖 M0-d 的真实评测结果；M0-a 的决策。
schema：registry v48 → v49，新建通用的授权记录表。

- [ ] **独立的授权，不复用 `robot_push` 的授权：**
  - 新表 `host_capability_grants(client_request_id, capability, agent_id, installation_id, binding_epoch, source_forget_epoch, sender_id, source, created_at, revoked_at)`；
  - `source_forget_epoch`（2.9 新增）：创建授权时从这次运行的受理记录复制（L4 第 3 步冻结的值），编码任务从任务记录复制。**不**读当前代次；
  - 所有人类触发的 run 都会得到这项授权，与是否绑定了机器人无关；
  - 续跑和 Plan→Build 后继通过 `origin_client_request_id` 继承授权，**`binding_epoch` 和 `source_forget_epoch` 都一并继承**，不刷新成新值（2.9）。
- [ ] **授权随 rebind 失效：** `rebindInstallation` 在加代次的同一个事务里，给这个 installation 所有未撤销的授权写上 `revoked_at`。
- [ ] **每次调用都要重新校验，只比较 Agent ID 是不够的：**
  - installation 存在，状态为 active，而且已启用；
  - 授权的 `binding_epoch` 等于 installation 当前的 `binding_epoch`，而且 `revoked_at` 为空。在 A→B→A 的情况下，A 当初拿到的授权代次是 1，现在的代次是 3，Agent ID 虽然又相同了，调用仍然被拒绝；
  - installation 当前绑定的 Agent 等于授权记录里的 agent_id；
  - 调用者身份一律取授权记录里的 sender，模型的参数不能指定。
- [ ] **操作：**
  - `propose`：只写 pending，origin 为 `agent_tool`，经过生命周期服务。**在创建候选的同一个 workspace 事务里**先执行 L7 的 `assertLearningEpoch(grant.source_forget_epoch)`：不等于当前遗忘代次就拒绝写入，工具返回"记忆写入被拒绝：本次运行开始之后发生过遗忘"，不创建任何状态的候选（2.9，关闭 B1-b）。通过之后再做墓碑检查。遗忘**不**撤销授权，`recall` 和 `request_retire` 照常可用；
  - `recall`：只返回本 installation 的 group 条目，每次读取都写入 `memory_tool_reads`（带上 `runtime_session_id`），供会话复用检查使用；
  - `request_retire`：生成一条 `memory_actions` 提议。
- [ ] **测试：**
  - Agent 没绑定机器人时仍然有这个工具；
  - rebind 之后，旧续跑的调用被拒绝；
  - **A→B→A**：A 在第一个代次拿到的授权，在 A 重新绑定之后调用仍被拒绝，拒绝原因是代次不一致；A 在新代次里新发起的 run 可以正常调用；
  - Plan→Build 后继继承的是原来的代次，rebind 之后同样被拒绝；
  - installation 停用后调用被拒绝；
  - 伪造主体；
  - 没有授权的 run 看不到这个工具；
  - recall 的结果里没有任何成员设置或成员自由文本，读取记录写入 `memory_tool_reads`；
  - recall 读过的条目被撤下后，这个会话在下一次运行前被作废；
  - 重放幂等；
  - **遗忘代次（2.9）**："遗忘后的学习输入隔离"里 B1-b 的全部用例，包括用低于近似匹配阈值、不同标题的改写证明拒绝来自代次校验。

---

## 依赖、schema 与发布门禁

| 切片 | 依赖 | 发布门禁 | schema |
|---|---|---|---|
| M0-a | 无 | 只有文档 | 无 |
| M0-b | 无 | 只有文档 | 无 |
| M0-c | 无 | 只有测试 | 无 |
| M0-d | M0-c | 只有文档 | 无 |
| **M1** | 无 | 确定性测试、验证门禁 | workspace v19，registry v44 |
| **M1R**（2.7：必需） | VoxLoom 这边不依赖其他切片；M0-a 的确认结果决定最终选用哪个方案。**外部依赖（2.8 写明）**：R1 首选和 **R2 必须等 `@aerie/agent-core` 发版**；R1 的 `AERIE_HOME` 备选不需要 Runtime 发版，但只覆盖 R1，不能替代 R2 | 确定性测试；Runtime 侧改动经过 agent-core 的测试；`@aerie/agent-core` 版本号确定，lockfile 已更新 | 无 VoxLoom schema 变更 |
| M2 | M1；**M0-a 已完成**；**M1R 已发布**，而且 R1、R2 都已生效（也就是 agent-core 已发版；只有 R1 备选不够） | 确定性测试；legacy_auto 按"已定默认"第 1 条；学习输入隔离的测试断言 Runtime 最终模型请求 | workspace v20（含 `member_settings`、`memory_outbox`；2.8 另加 `forget_source_exclusions`、`memory_forget_reports`、`observer_passes` 和三个计数或代次列；2.9 另加 `dream_chunks.input_digest` 和编码任务的 `source_forget_epoch`；2.10 另加 intake 决定和编码运行记录的 `source_forget_epoch`）；registry v45（`applied_memory_commands`、`runtime_sessions.created_forget_epoch`；2.9 另加 `inbox_run_admissions.source_forget_epoch`、`runtime_run_lineage`） |
| M3 | M2 | 确定性测试；Dream 默认策略按"已定默认"第 4 条 | registry v46 |
| M4 | M2、M3、M0-a | **M0-d 阈值达标**；registry 完成标记 `m4_pre_session_invalidation_v1` 已写入后才启用精确复用；降级拒绝测试通过；部署时先停旧实例并备份（2.8） | workspace v21；registry v47（`tracking_mode`、`memory_upgrade_markers`、`inbox_run_admissions.admission_format`） |
| M5 | M4 | **M0-d 阈值达标** | workspace v22，registry v48 |
| M6 | M3、M5、M0-a | 确定性测试；**M5 已按 M0-d 达标发布**（M6 依赖 M5 的操作提议，因此间接依赖 M0-d） | registry v49（`host_capability_grants` 含 `source_forget_epoch`，2.9） |

## 验证与发布门禁

- **2.10.1 实现前条件**（Codex 复审 2.10 的"有条件通过"，三项全部满足后转为通过；都属于 M2 的验收，M2 发布前必须通过）：

  | # | 条件 | 正文落点 | 对应 fixture 或测试 |
  |---|---|---|---|
  | C1 | `observeCompletedTurn` 与观察者 pass 代次冲突时，真实 dispatcher 反例必须失败断言：pass 不能救活候选，必须按回答运行的 lineage 拒绝 | L7 入口表；"遗忘后的学习输入隔离"的 B1-b 验收 | `F-OCT-PASS` 及其对照组 |
  | C2 | intake 冻结之后遗忘、不重跑 intake：决定、任务、结果都保持旧代次，👍 因 `stale_forget_epoch` 被拒；无遗忘时各层代次一致，👍 可以生成候选 | L8；L8 的验收 | `F-INTAKE-STALE`、`F-INTAKE-OK`，以及两者的委派版本 |
  | C3 | 来源代次查询顺序：registry lineage → workspace 编码运行记录 → 无法确定 | L8 的"查询顺序" | L8 验收里的"查询顺序"各项 |


- **基线：** 实施开始前，在所有者的受支持环境（运行 VoxLoom 的 macOS 主机）上执行下面三条，把每个失败用例的 ID 和失败原因记录到 `docs/verification/<日期>-memory-baseline-receipt.md`：

  ```bash
  bun install --frozen-lockfile
  bun test
  bun run typecheck
  ```

  之前在云端环境里得到的"20 个失败"没有 receipt，不作为基线。
- **每个切片：** 在受支持环境里，`bun run verify` 必须全部通过，也就是依次完成 test、typecheck、compile 和编译后二进制的 smoke，每一步都要有执行证据。不接受"失败总数没有增加"的说法。
- **基线里有与本计划无关的失败时：**
  - 这些失败必须在基线 receipt 里逐条列出用例 ID，并经所有者豁免；
  - 由于 `verify` 的第一步就是 `bun test`，一旦有失败，后面的步骤不会执行。所以这时改为分别执行 `bun test`、`bun run typecheck`、`bun run compile`、`bun run smoke:compiled` 四条命令，每条都保留输出；
  - 只有当 `bun test` 的失败用例 ID 集合与豁免清单**完全相同**，并且另外三条命令全部通过时，才算通过门禁；
  - 豁免清单每次发布都要重新确认。
- **在其他环境里跑的部分测试**，只作为补充证据，不能替代上面的门禁。

## 已定默认（所有者 2026-09-27 确认；实施者不得擅自改动，所有者改变决定时再修订本节）

1. **历史 Dream 条目：** 迁移为 `legacy_auto`，保留，只能被检索、降权，永不进入群档案，不自动过期；可以用 `knowledge candidate retire --installation ID --tier legacy_auto` 批量撤下。落点在 M2-a 和 M3。
2. **新群的每日汇总：** 默认关闭。所有 installation 的 `memoryPrompts` 默认值都是 `immediate`，`digest` 需要手动开启。落点在 M5。
3. **按成员删除原始消息：** 非目标。落点在"非目标"一节和 G3 副本清单。
4. **钉钉只投递 @ 消息时的 Dream：** 默认关闭，可以手动开启。Dream 在任何情况下都保持默认关闭，M0-b 的结论不会改变这一点。落点在 M0-b 和 M3。

---

## 附录 A：Codex 第一轮审阅意见的处理

| # | 意见 | 处理 | 落点 |
|---|---|---|---|
| 1 | 确认权限挡不住投毒 | 接受。授权改为看来源、范围和用途，不看 kind；普通成员确认只能得到 `use=retrieval` | 全局约束 4；激活与用途矩阵；M3 |
| 2 | member 条目会从检索和候选列表泄漏 | 接受。可见性策略从 M2 起覆盖所有读取路径 | 可见性策略；M2-c；M6 |
| 3 | Dream 摘要是第二条注入通道 | 接受，做法是把摘要注入移到非目标，不在 V1 构建带来源的摘要 | 非目标；注入契约 |
| 4 | 留存与有效期不完整 | 接受。取最早过期时间；读取和确认时都检查；清理覆盖停用的 installation | 条目模型；M2-d |
| 5 | Dream 的来源无法校验 | 接受。改为宿主生成的句柄，新增 `actor_kind` 字段，由宿主执行拒收规则；M2 期间 Dream 只写 observation，不产生新增的种类（2.1 版补充） | M2-a；M2-a2；M3 |
| 6 | 遗忘没有删除内容 | 接受。区分撤销和遗忘；遗忘删除正文；限制各类候选正文的长度 | 保证等级；条目模型；M2-b |
| 7 | 墓碑没有主体维度 | 接受。墓碑键包含 scope 和 subject，操作人单独记录 | 墓碑 |
| 8 | 近似匹配会阻断正常纠错 | 接受。近似匹配只拦截自动来源；人工来源需要显式恢复；到期不写墓碑 | 墓碑 |
| 9 | 墓碑只在创建时检查 | 接受。激活时再查一次，与状态写入在同一个事务里；补写历史墓碑；被取代的旧正文也写墓碑 | 墓碑；M2-b |
| 10 | 历史 Dream 被提升为 confirmed，批量命令又匹配不到 | 接受。改为 `legacy_auto`，配套能匹配到的 CLI 命令，并作为 M2 的门禁 | M2-a；已定默认 1 |
| 11 | rebind 修复有升级窗口，也没覆盖预检查 | 接受。迁移时按审计日志确定归属；rebind 时在事务里作废会话；预检查同步处理 | M1-e |
| 12 | 不能直接复用 robot_push 的授权 | 接受。第 1 版的本意是复用宿主能力这套管道，而不是复用 robot 授权本身，但原文写得不清楚。现在改为独立授权，每次调用都校验 | M6 |
| 13 | Dream 同日重跑与幂等键、journal 不兼容 | 接受 | M1-a |
| 14 | cursor 的筛选顺序和排序不一致 | 接受。这其实是 M1 之前就存在的缺陷，已并入 M1-a | M1-a |
| 15 | 提交点不明确 | 接受 | M1-a |
| 16 | M1-b 的规则和测试预期相反 | 接受。改为只按正文判断，给出真值表 | M1-b |
| 17 | 短码不稳定 | 接受。M1 就持久化，改用随机码加重试上限 | M1-c |
| 18 | 控制台不是只读 | 接受。控制台的写入入口接入生命周期服务 | 非目标；M2-b |
| 19 | 历史来源的推断规则不符合实际写入方式 | 接受。无法证明来源的行标为 `legacy_unknown`，不伪造操作人 | M2-a |
| 20 | 纠错和建议撤下缺少数据模型 | 接受。新增 `memory_actions` 表，纠错不再作为一种 kind | M5 |
| 21 | 使用记录没区分"构建过上下文"和"实际提交给 Runtime" | 接受。按 Runtime 受理时写入的注入快照统计 | M4 |
| 22 | 👎 反馈缺少主体权限边界 | 接受 | M5 |
| 23 | "发送不等于认可"只靠提示词 | 接受。改由宿主按来源类型拒收 | M3 |
| 24 | M0 的依赖和评测定义互相冲突 | 接受。拆出 M1R，统一依赖表，冻结对照组和阈值，M0-b 改为四种结论。另外说明：意见里引用的"M1 验收引用 M0-c"是第 1 版提交到本机时漏掉了一处修订造成的，现已同步，但其他矛盾确实存在 | M0；依赖表 |
| 25 | 固定的"20 个失败"不能作为基线 | 接受。那个数字来自之前一次真实运行，但没有 receipt，不能作为门禁。2.1 版补上了有豁免失败时分步执行 verify 的办法 | 验证与发布门禁 |
| 26 | 每日汇总缺少持久化方案 | 接受这个缺口，但**不同意另建调度**。改为复用现有广播管道的持久投递、幂等和重试 | M5 |
| 补充 | 只检查 instructions 证明不了内容已从全部上下文中消失 | 部分接受。改为按保证等级 G1 到 G3 分别断言，覆盖复用会话和新会话，并检查数据库的实际内容。**不接受**把删除原始聊天记录纳入"遗忘"：原始消息受 30 天留存规则约束，编码任务和审计也依赖它们；这里明确写成"不保证"，所有者已定按成员删除原始消息为非目标 | 保证等级；M0-c；已定默认 3 |

## 附录 B：Codex 第二轮 12 项 blocker 的落实位置

| # | blocker | 正文落点 | 对应验收测试 |
|---|---|---|---|
| 1 | 宿主能读到 ≠ 群里能看到；私聊确认要同时绑定 installation、主体和候选 | **2.3 版已被更严格的方案取代**：群里不再有成员自由文本，私聊确认随之删除，见附录 C 第 1 行 | 见附录 C 第 1 行 |
| 2 | 撤下、恢复不得借用 `authorizeConfirm` | 新增"生命周期操作授权矩阵"（`authorizeLifecycle`），按 profile、scope、确认人分行；M2-b、M3、M5 都改为调用它 | 矩阵每一格，含每个"不允许"格子的反例（M2-b、M3） |
| 3 | G3 要覆盖全部副本 | 新增"G3 副本清单" C1 到 C10，包括 `dream_chunks.output_json`、摘要、留存消息、广播正文、WAL 和备份；M1-a 在提交时缩减 `output_json`；M2-b 的遗忘按清单逐项执行 | 按字节搜索数据库和 WAL；检查 chunks、journal、留存消息、广播正文；已建未投递的汇总（M2、M5） |
| 4 | M6 授权只比较 Agent ID 不够 | M1-e 新增 `binding_epoch`；M6 的授权记录绑定代次，rebind 时一并撤销；续跑继承原代次 | M6 的 A→B→A 用例、Plan→Build 后继用例 |
| 5 | 重试 Dream 段时固定段身份和边界 | M1-a 在规划时固定边界，键只算一次，失败段按存下的边界重试，attempt 先递增并持久化 | M1-a：失败后又来新消息时，旧段的键和边界不变 |
| 6 | journal 与段提交在同一事务里，可以重建 | M1-a 的提交事务包含 journal；journal 是从已提交段派生的数据；提供 `rebuildDreamJournal` | M1-a：提交前崩溃、连续两次重建结果一致 |
| 7 | rebind 与"已受理、未记录"窗口 | M1-e 新增受理冻结表 `inbox_run_admissions`，重放时按冻结记录判断 | M1-e：受理后崩溃再 rebind 再重放；冻结后提交前崩溃 |
| 8 | `onStarted` 不等于首次受理 | M4 改为提交前冻结注入清单、受理后绑定 run；工具读取另记到 `memory_tool_reads` | M4 注入快照的六个用例 |
| 9 | 编辑要写墓碑，并写清恢复语义 | 墓碑新增 `edited`；新增"各状态能否恢复"表；M2-b 的编辑在同一事务里写墓碑 | M2-b：编辑之后 Dream 被拦截；逐行测试恢复语义 |
| 10 | M2 不得绕过 M0-a；legacy_auto 从 M2 到 M3；M6 依赖 M5 的真实评测 | M0-a 设为 M2 的硬门禁；M3 新增 legacy_auto 条款；依赖表中 M6 标明间接依赖 M0-d | M3 的 legacy_auto 测试；依赖表 |
| 11 | 汇总的键、触发、边界、命令 ID、outbox 和幂等 | M5 重写每日汇总：复合主键 `(installation_id, digest_day)`、`cutoff_at`、稳定 `command_id`、同一事务写 outbox | M5 汇总的九个用例 |
| 12 | Runtime 历史未经验证就不能声称会清理；G1 要写清"禁止复用" | 保证等级表拆出 G1 (b) 并调整"不保证"一行；M0-a Q4 补充；M2-b 在撤下时作废会话 | M2-b 的 G1 (b) 用例；M0-a 评估文档 |

验证门禁沿用 2.1 版的做法：有豁免失败时，把 verify 拆成四条命令分别执行。本版没有改动。

## 附录 C：Codex 第三轮（审阅 2.2 版）仍未关闭的 6 项在 2.3 版的落实位置

| # | 问题 | 正文落点 | 对应验收测试 |
|---|---|---|---|
| 1 | 成员记忆在群里的输出隔离不能只靠提示词 | 全局约束 5；"激活与用途矩阵"的附加规则；"可见性策略与成员设置"一节；注入契约；M2-c；M2-e；M3 的"记住："和宿主校验；删除私聊确认 | M2-c：私密偏好被错误分类、诱导复述、工具结果进入群回答、`查看群记忆` 只显示条数、"记住：我…"被转成设置或拒收 |
| 3 | G3 副本清单要覆盖实际的持久副本 | G3 副本清单 C3 扫描未提交段的输出；C5 处理 M2 之前没有引用标记的提示；C6 覆盖广播事件表 `payload_json`，经 outbox 改写事件，重建不会恢复正文 | G3 测试：遗忘时另一个段还没提交；广播事件重建；没有引用标记的旧提示；按字节搜索分两种情形，不把按规则保留的原始消息误判为失败 |
| 8 | 冻结清单必须能重建提交内容 | M4：`memory_injections` 增加 `state` 和 `drop_reason`；提交前先 lookup，再逐行复核；已提交的行不改记为 dropped | M4：冻结 → 编辑 → 提交；Runtime 已受理 → 本地绑定前崩溃 → 撤下 → 恢复 |
| 9 | 墓碑的自动来源要包含 observer_fallback，而且穷尽所有来源 | 墓碑一节：来源表按白名单写，只有三个人工来源，其余全部（含未知值）按自动来源处理；`isHumanOrigin` | 墓碑一节的测试：回退候选重提已撤下的内容、重提被编辑掉的旧正文、未知 origin |
| 11 | 跨两个库的"同一事务"不可行；投递前失效没有落实 | 全局约束 11；新增"跨库一致性协议"（模式 A、B、C）；M2-b 的遗忘；M4 的冻结；M5 的汇总改为 outbox 加投递前四项校验 | 协议一节的崩溃点测试；M5：崩溃重放、排队后切为 `off`、排队后 A→B→A、排队后候选被撤下 |
| 12 | G1 的"禁止复用"要覆盖过期和工具读取 | 保证等级表中收窄 G1 措辞（写明不承诺的部分）；M2-b 的会话复用检查实时判断到期，纳入 `memory_injections`（含已冻结但未绑定的行）和 `memory_tool_reads` | M2-b 的 G1 (b) 测试：过期但清理还没执行、recall 读过、已受理但未绑定时撤下 |

## 附录 D：Codex 第四轮（审阅 2.3 版）仍未关闭的 3 项在 2.4 版的落实位置

| # | 问题 | 正文落点 | 对应验收测试 |
|---|---|---|---|
| 3 | G3 清理规则要覆盖其他段里的副本；在途 Dream 落盘须受遗忘约束 | G3 副本清单 C3（在途段 + `discarded_by_forget`）；C4 新增第 1b 步「跨段保守失效（不短路）」；「在途 Dream 与 forget_epoch」一节；M1-a 段表增加 `start_forget_epoch`、`input_candidate_ids_json`，落盘前核对；M2-b 的 `forget` 递增 `forget_epoch` 并执行 C4 第 1b 步 | G3：其他来源段复述；遗忘完成后在途输出才返回；在途 Dream 回归。M1-a：在途段返回前发生遗忘 |
| 8 | 恢复分支会把提交前已丢弃的条目记成 submitted | M4：新增 `submit_manifest`（`inbox_run_admissions.submit_manifest_json`）；lookup 命中时**只**绑定 manifest 内的行；`dropped_before_submit` 为终态，恢复不得改写；跨库一致性协议模式 C 第 3、5 步与恢复规则同步 | M4：冻结 A、B → A dropped → 只提交 B → 受理后本地绑定前崩溃 → lookup；manifest 写入后、发送前崩溃 |
| 12 | 会话复用在 M4 前及升级边界有缺口 | M2-b G1 (b)：M4 前保守检查新增第 3 条（`editActive` 导致的 revision／`content_digest` 变化）；新增「M4 升级边界」一次性作废无依赖记录的存量会话；M4 schema 迁移落实作废 | M2-b：M2 下 `editActive` 后复用；M4 升级后旧会话；M4 新建会话精确失效。M4：迁移作废用例 |

## 附录 E：Codex 第五轮（审阅 2.4 版）仍未关闭的 2 项在 2.5 版的落实位置

第五轮复核 #3、#8、#12；**#8 在 2.4 已关闭，本轮确认保持关闭**（`submit_manifest` + lookup 只绑定实际提交集合）。下表仅列本版新关闭的两项。

| # | 问题 | 正文落点 | 对应验收测试 |
|---|---|---|---|
| 3 | 「可证明无关联」不能仅凭候选 ID；失效须清除正文；在途空清单可复述 | C4 第 1b 步重定义为完整内容依赖证明（空 `input_candidate_ids` 不能证明无关联）；未知关联 → **清空 summary 正文并重建 journal**（仅标失效不满足 G3）；「在途 Dream 与 forget_epoch」：无法证明与新墓碑无关联则丢弃（含空／不完整清单）；M2-b `forget` 改为保守清空 | G3：其他来源段复述（存储无正文）；清单为空但转写复述 E（已落盘）；清单为空但转写复述 E（在途返回）；清单显式含 E 的在途丢弃。M1-a：无法证明无关联的在途丢弃 |
| 12 | 旧会话作废不能放进 workspace 迁移事务 | M2-b「M4 升级边界」改为：workspace 迁移与 registry `invalidatePreM4Sessions` 分离；持久完成标记 `m4_pre_session_invalidation_v1`；启动门禁——标记未完成不得启用 M4 精确复用（继续保守检查，含 `content_revised_at`）；M4 节与依赖表同步 | M2-b／M4：升级后旧会话；升级崩溃恢复（workspace 迁移／registry 作废／标记写入之间）；标记后新建会话精确失效 |

## 附录 F：2.7 相对 2.5 的修改（供 Codex 复审）

2.7 以 Codex 第六轮已通过的 2.5 为底稿，下表是全部修改。附录 E 记录的 #3、#12 关闭依据，2.7 **没有撤回**，只做了收紧或补全。第 2.6 版是另写的一份草稿，从未发布；表中"与 2.6 的关系"一列说明 2.7 从中采纳了什么、没有采纳什么。

| 编号 | 修改 | 正文落点 | 理由 | 与 2.6 的关系 | 新增的验收 |
|---|---|---|---|---|---|
| P0 | M1R 由"视 Q3 而定"改为必需切片；M0-a 写入 Runtime 源码初查，门禁地位不变 | 状态说明；"2.7 撰写时核对过的材料"；M0-a 的"2.7 初查"；新增 M1R 一节；依赖表 | 初查发现两条 VoxLoom 管不到的记忆通道：主机全局的 Experience lessons，以及 principal/profile 两个 scope 跨 installation 共享的原生记忆工具。两者违反全局约束 1，而且现网就存在 | 2.6 没有这一项 | M1R 的测试 |
| P1 | M4 旧会话作废的判定只看 registry 的 `tracking_mode`；registry 升到 v47；`legacy` 会话永不复用；写明升级时在途 inbox 的处理 | M2-b 的"M4 升级边界"第 0、2、3、4 步；M4 的 schema 行和测试；依赖表 | 2.5 的判定条件（"有没有依赖记录"）需要读 workspace，是跨库判断，还有竞态；2.5 不升版本号时，旧二进制仍可打开 registry 并新建没有追踪的会话，已核实 `registry.ts:1577-1578` 只拒绝版本号更高的库 | 采纳 2.6 的"单库判定"和"升级版本号"；**不采纳** 2.6 把作废并入迁移事务、以及缺少标记就拒绝启动的做法，保留 2.5 已通过的"独立操作 + 标记 + 保守检查"结构 | 判定只看 registry、降级拒绝、legacy 永不复用、升级时在途 inbox |
| P2 | 未提交段的 `output_json` 在遗忘时整份删除 | G3 副本清单 C3 | 2.5 按哈希或子串逐条替换，换一种说法的复述会漏过，G3 的保证就不成立 | 采纳 2.6 | 未提交段整份删除 |
| P3 | 写明 V1 不实现"完整内容依赖证明"，判定一律为"未知关联" | C4 的开头；"在途 Dream"一节 | 2.5 要求这种证明，但没有给出实现办法。写死 V1 的行为，避免实现者自行发明一种证明；2.5 的框架和措辞保留，`input_candidate_ids` 列也保留 | 效果与 2.6 相同，但**不删** 2.5 的框架和列 | 全部摘要清空；在途 Dream 回归（改写） |
| P4 | `discarded_by_forget` 按失败段重跑；来源排除（C11）；G2 收窄为三条 | G2 一行；C11；"在途 Dream"一节；M1-a | 2.5 没有定义被丢弃的段之后怎么处理：跳过会丢数据，原样重跑又会从同一批来源消息里把被遗忘的内容学回来。原来的 G2 承诺过头 | 采纳 2.6 的来源排除和 G2 收窄 | 来源排除；在途段下次重跑并正常提交 |
| P5 | 关联条目只报告，由操作者用 `--cascade` 决定，不自动级联 | C11；M2-e 的 CLI | 2.5 没有覆盖这种情况；2.6 的自动级联用子串匹配，可能误删正常条目，扩大了影响范围 | **不采纳** 2.6 的自动级联 | 关联条目报告、`--cascade` |
| P6 | registry 版本号顺延：M4 v47、M5 v48、M6 v49 | 各切片的 schema 行；依赖表 | 由 P1 引起 | 与 2.6 相同 | — |

**2.7 没有改动的部分：** 2.5 的其他章节全部原样保留，包括：

- M0-b 到 M0-d；
- M1-a 到 M1-f，除 `discarded_by_forget` 的处理语义外；
- M2-a 到 M2-e，除 forget 条款和 CLI 外；
- M3；
- M4 的冻结与 `submit_manifest`；
- M5、M6 的正文；
- 跨库一致性协议；
- 已定默认；
- 附录 A 到 E。

## 附录 G：2.8 相对 2.7 的修改（关闭 Codex 独立审阅 2.7 的 B1、B2）

2.8 以 2.7 为底稿。Codex 对 2.7 的判断里，P0、P1、P2、P3、P6 成立，#8、#12 保持关闭，2.8 没有改动这些部分的结论，只在 P1 的实施细节上吸收了非阻塞意见。#3 因为 P4、P5 被重开，2.8 的 Q1、Q2 针对这两处。

| 编号 | 对应审阅意见 | 修改 | 正文落点 | 新增或改写的验收 |
|---|---|---|---|---|
| Q1-a | B1 第 1 条：遗忘之后不得继续使用含遗忘前输入的后台会话 | Dream、观察者的会话 scope 带上 `:fe${n}`，代次一变就换会话；前台会话记 `created_forget_epoch`，旧代次的会话不可复用，M4 之后仍然生效；`hasPendingQuestion` 同样忽略旧代次会话；编码任务会话不轮换，但它们在遗忘之后的输出不进入学习输入 | "遗忘后的学习输入隔离" L3、L5；M2-b 的"遗忘代次规则"；M2-a | 同日重跑用新 scope；观察者下一窗口用新会话；前台两种 scope 都轮换；编码任务不被作废 |
| Q1-b | B1 第 2 条：来源排除覆盖所有新构造的学习输入 | 排除适用于 Dream 的任何段（含首次运行的 planned 段）、观察者、问答提议、👍 反馈，以及前台的三种上下文；排除内容除了 X(n)，还有旧代次会话产出的助手消息和没有代次标记的历史助手消息 | G2 ②③；C11；L2、L4 | 首次运行的 planned 段；L2(b) 编码任务输出；👍 旧回答；前台最近上下文里没有复述 M 的旧回复 |
| Q1-c | B1 第 3 条：输入快照、排除集合和 epoch 的一致性边界 | 同一个读事务读出 n、X(n) 和消息；运行前的写事务重读 n 并持久化 `start_forget_epoch` 和 `input_digest`；输入不跨代次缓存；写结果的事务再核对一次 | L1；"在途 Dream"一节；M1-a | 快照边界的两处故障注入 |
| Q1-d | B1 第 4 条：断言 Runtime 最终模型上下文 | 通过 `RuntimeHostOptions.modelGateway` 注入记录网关，断言完整请求体，包括系统指令、`conversation_memory` 和历史消息 | "遗忘后的学习输入隔离"的测试；M1R 的 guidance 测试 | 所有学习输入隔离测试 |
| Q2-a | B2 第 1 条：划清 G3 的删除对象和其他独立条目的边界 | G3 改为"按条目归属"的删除保证，新增"G3 的边界"，逐项说明 C1 到 C6 里哪些副本属于 E、哪些属于 F；同时引用 E 和 F 的消息按属于 E 处理 | 保证等级 G3 一行；"G3 的边界" | — |
| Q2-b | B2 第 2 条：测试分三类 | T1 彻底清除（整文件字节搜索）；T1' 原始消息也含标记（逐表断言）；T2 有 F、未 cascade（位置集合等于白名单，不做字节搜索）；T3 cascade 之后联合清除（两种走法） | G3 副本清单之后的测试；M2-b 的 G3 测试 | T1、T1'、T2、T3 |
| Q2-c | B2 第 3 条：不自动级联是保证范围的收窄 | 在 G3 一行里明确写为收窄 | 保证等级 G3 一行 | — |
| Q2-d | B2 第 4 条：cascade 不得依赖 E 已删除的正文 | 遗忘事务里**先**扫描、把 `{candidate_id, revision}` 写入 `memory_forget_reports`，**再**清除 E；`--cascade-from` 只读报告，revision 变了就跳过并报告 | C11；M2-b 的 forget 条款；M2-e 的 CLI | T3 (b) 用桩证明没有读 E 的正文；revision 已变的条目被跳过 |
| Q3-1 | 非阻塞 1 | `replaceRuntimeSession` 的 UPDATE 同时写 `invalidated_at = NULL`、当前 `bound_epoch`，M2 起写 `created_forget_epoch`，M4 起写 `tracking_mode='precise'`，保留 generation 检查 | M1-e；M2-b"M4 升级边界"第 0 步；L3 | 作废 → 替换 → 复用；迁移后替换一次、下一轮正常复用 |
| Q3-2 | 非阻塞 2 | M4 作废只限两种前台 scope，写明 scope 格式 | M2-b 第 2 步；M4 | 五类会话的负向测试 |
| Q3-3 | 非阻塞 3 | 版本号只能拦住之后再打开的旧二进制；部署固定为先停旧实例、再备份、再迁移；写明回滚办法 | M2-b 第 0 步；依赖表 | —（部署说明，靠运维检查保证） |
| Q3-4 | 非阻塞 4 | `inbox_run_admissions.admission_format` 区分存量受理；legacy 分支优先于"manifest 缺失即未提交"；查到只绑定，不伪造依赖记录 | M2-b 第 4 步；M4 的 schema 行 | 升级时在途 inbox 的三种情形 |
| Q3-5 | 非阻塞 5 | 来源全部被排除的段不调用模型，以零条目提交，推进 cursor，journal 单独计数；不是 `expired`，不会无限重跑 | L2'；M1-a 状态说明；M2-a | 全部排除的段；部分排除的段 |
| Q3-6 | 非阻塞 6 | `experience: "none"` 覆盖工具失败后的 guidance；R1 的备选不替代 R2；依赖表写明 R2 必须等 agent-core 发版，M2 需要 R1、R2 都生效 | M1R 的 R1；依赖表的 M1R、M2 两行 | 工具失败后没有 experience guidance |
| Q4 | 自审遗留 | C4 统一为"只置空、不用哈希替换"；旧测试"被替换"改为"整份删除"；`tick --until-idle` 也执行作废；按实际启动顺序重写升级崩溃测试；M0-a 更正 `memory.propose` 的暴露情况（不在 `controlNames` 里），R2 的结论和 M2 门禁不变 | C4；G3 测试；M2-b 第 2 步和测试；M0-a Q3 | `tick --until-idle`；重写后的 (a)(b)(c) |

**2.8 仍然明确不承诺的：**

- 没有列为 E 来源的其他原始消息，换个说法提到同一件事，自动流程仍可能学到，只能靠墓碑的近似匹配尽力拦截；
- Runtime 自己保存的会话历史不删除，但旧代次的会话不再被任何新运行使用；
- 独立条目 F 里 E 的文字，在操作者 cascade 之前原样保留。

**2.8 没有改动的部分：** 2.7 的 P0 到 P3、P6 的结论；M4 的冻结和 `submit_manifest`（#8）；`invalidatePreM4Sessions` 的独立操作、完成标记和单库判定（#12）；M3、M5、M6 的正文；跨库一致性协议；已定默认；附录 A 到 F。

## 附录 H：2.9 相对 2.8 的修改（关闭 Codex 独立复审 2.8 的 B1-a、B1-b）

Codex 复审 2.8 的结论：B2 已关闭；Dream 和观察者的会话分代、G3 的归属边界和三类测试、cascade 只用报告，都成立；#8、#12 保持关闭。2.9 只处理 B1 剩下的两处缺口，不改动这些已成立的部分。

| 编号 | 对应审阅意见 | 修改 | 正文落点 | 新增验收 |
|---|---|---|---|---|
| S1-a | B1-a 第 1 条：前台输入代次与选中会话一致 | L4 重写为"组装 → 选会话 → 冻结 → 提交"四步：选会话时重读代次，输入代次、会话代次、当前代次三者不一致就重新组装；冻结之后在 workspace 再核对一次；最多重来 3 次。给出不变量 I1（会话只收到本代次组装的输入）和 I2（来源代次 = 输入代次 = 会话代次，提交前冻结） | L4；L3 | 读完上下文后遗忘再选会话；冻结后提交前遗忘 |
| S1-b | B1-a 第 2 条：来源代次持久化到不会被覆盖的记录 | 新增只追加的 `runtime_run_lineage`，在写入 `accepted_run_id` 的同一个 registry 事务里插入，代次从受理记录复制；`inbox_run_admissions.source_forget_epoch`；`created_forget_epoch` 明确只用于复用判断 | L5、L6；M1-e；M2-a | 旧运行受理后崩溃、会话行被替换、再恢复 |
| S1-c | B1-a 第 3 条：输出留存、问答、👍、编码结果投影都用不可变代次，无法确定就拒绝 | 助手消息的 `source_forget_epoch` 取自 lineage；编码任务在受理时冻结代次，所有后继继承不刷新，合成消息和结果投影都用它；为空一律按无法确定排除，不用当前代次补；存量回填 0 并说明为什么准确 | L2(b)(c)；L6；L7 的入口表 | 旧编码结果无聊天消息，两条 👍 分支；来源无法确定 |
| S1-d | B1-a 第 4 条：普通 inbox 恢复补遗忘代次 | M1-e 新增"查不到且遗忘代次已变"分支，与绑定代次变化同样处理；lookup 命中保留原代次；M4 的"没查到"先比代次，旧批次冻结行记 `dropped_before_submit`（`forget_epoch_changed`），新批次用新的 `admission_seq`，#8 的规则不变 | M1-e；M4 提交前复核第 3 步 | 冻结后未提交即遗忘，lookup 未命中，只提交一次 |
| S2 | B1-b：`group_memory.propose` 与其他自动入口的最终写入校验 | L7：所有自动候选入口在创建候选的同一个 workspace 事务里比较来源代次与当前代次，不等或为空就拒绝，只写审计；M6 授权记录新增 `source_forget_epoch`，续跑和 Plan→Build 继承不刷新；`沉淀一下` 也受约束；遗忘不撤销授权，也不取消旧运行 | L7；M6；G2 ③ | 不同标题、低于近似匹配阈值的改写：正对照可写入，旧代次的 propose、续跑、Plan→Build、问答、两条 👍 都被拒；门禁在写事务里 |
| S3 | 非阻塞整理 | G2 例外只保留人类原始消息及当前代次据此产出的回复；T3 拆成 T3（F 未变，联合清除）和 T3'（F 已变，跳过保留，不做全库搜索）两个 fixture；`input_digest` 列入 M1-a 字段清单和 M2-a；空段的 `output_json`、`runtime_run_id`、journal run 列表取值 | G2 一行；G3 测试；M1-a；M2-a；L2' | T3' |

**2.9 仍然明确不承诺的：** 与 2.8 相同。没有列为 E 来源的人类原始消息，以及当前代次据此新产出的回复，只能靠墓碑尽力拦截；Runtime 历史不删除，但不再被新运行使用；独立条目 F 在 cascade 之前原样保留。

**2.9 没有改动的部分：** 2.8 的 G3 归属边界、T1、T1'、T2 和 cascade 报告；Dream 和观察者的会话分代；M4 的 `submit_manifest` 和 lookup 只绑定实际提交集合（#8）；M4 升级边界（#12）；附录 A 到 G。

## 附录 I：2.10 相对 2.9 的修改（关闭 Codex 复审 2.9 的两处来源映射）

Codex 复审 2.9 的结论：前台输入、会话、受理代次的绑定，不可变 lineage，lookup 恢复分支，`group_memory.propose` 的事务内代次校验，都已成立；"偏旧即安全"成立，不需要跨库锁，也不需要 Runtime 做原子校验；B2、#8、#12 保持关闭。2.10 不改这些机制，只修两处与真实源码入口的映射，并做顺手整理。

| 编号 | 对应审阅意见 | 修改 | 正文落点 | 新增验收 |
|---|---|---|---|---|
| T1 | blocker 1：L7 把 `observeCompletedTurn` 误并进观察者 | 入口表拆成两行。观察者用 pass 代次，pass 行在调用 `analyzeKnowledge` 之前写入，fallback 沿用它；`observeCompletedTurn` 用产出回答的 `run.runtimeRunId` 的 lineage，不用 pass，也不用当前代次；问题不能在 X 里，`sourceMessageIds` 去掉 X 和旧代次的 ID。"学习输入"的定义同步更正 | L7 入口表；"学习输入"定义 | 经真实 dispatcher 的 `observeCompletedTurn` 正反测试（含"pass 代次是当前的也照样拒绝"）；观察者 fallback 正反测试 |
| T2 | blocker 2：编码和委派没有父前台运行 | 新增 L8。按源码，编码和委派全部由 intake 直接受理，`parentRuntimeRunId` 是任务自己的运行 ID。代次在 dispatcher 组装 intake 输入时冻结，intake scope 带 `:fe${n}`，随决定落盘，受理时写进逻辑任务，所有后继和投影继承不刷新；引用的旧结果按代次过滤；intake 直接回复取 intake 代次；编码运行的代次在 `onStarted` 记录运行的 workspace 事务里从任务复制，不写 registry lineage；查询顺序先 lineage 再编码运行记录。写明以后若出现"有父前台运行"的路径怎么处理 | L8；L5、L6；M2 schema；依赖表 | 本地编码和远程委派的无父运行正向测试；组装后遗忘的反向测试；intake 未落盘就遗忘的重试；续跑和重试不刷新；引用旧结果；直接回复的代次 |
| T3 | 顺手整理（Codex 的"偏旧即安全"边界和四条应修非阻塞） | G2 ③ 写明已接受的并发边界；L4 第 4 步必须使用冻结的会话；"冻结后、提交前遗忘"拆成最后一次核对之前和之后两个测试；lineage 清理不影响已经复制到消息上的代次，"来源无法确定"的 fixture 改为"写消息前 lineage 已缺失"；幂等插入比较完整身份；保留期从运行终态开始计，活动运行不清理 | G2 一行；L4；L6；B1-a 测试 | 核对之后、受理之前遗忘；lineage 清理后消息代次不变；完整身份冲突报错；长运行的 lineage 不被提前清理 |

**2.10 没有改动的部分：** 2.9 的 L1 到 L7 的机制本身（只改了 L7 的入口映射和 L6 的来源说明）；M1-e 和 M4 的恢复分支；M6 的授权继承；G3 与 cascade；#8、#12 的关闭依据；附录 A 到 H。

## 附录 J：2.10.1 相对 2.10 的修改（落实 Codex 对 2.10 的有条件通过）

Codex 复审 2.10：两个 blocker 的方向已经关闭；接受"落盘前遗忘、不重跑 intake"；#3、#8、#12 保持关闭；没有新的 blocker。2.10.1 **不改任何机制**，只把三项实现前条件写成计划里的固定验收。

| 编号 | 对应条件 | 修改 | 正文落点 |
|---|---|---|---|
| C1 | 实现前条件 1 | 新增固定 fixture `F-OCT-PASS`：先让观察者 pass 代次等于当前代次，再让旧代次运行的回答经 `observeCompletedTurn` 提议；列出失败断言（候选数不变、审计代次为 n、`assertLearningEpoch` 收到的是 lineage 代次、没有提示），另有不遗忘的对照组 | B1-b 验收 |
| C2 | 实现前条件 2，以及非阻塞意见 1 | 新增固定 fixture `F-INTAKE-OK`（无遗忘，逐层代次为 n，两条 👍 都生成候选，作为关闭条件）和 `F-INTAKE-STALE`（T0 冻结 → 遗忘 → `recordSuccess`，intake 只请求一次，各层保持 n，两条 👍 都被拒）；委派各有一个版本 | L8 验收 |
| C3 | 实现前条件 3，以及非阻塞意见 2 | 查询只能经过 `resolveSourceEpoch`，顺序固定为 registry lineage → workspace 编码运行记录 → 无法确定；新增运行类型必须修订计划；加测试和静态检查 | L8"查询顺序"；L8 验收 |
| — | 非阻塞意见 3 | "没有父前台运行"改为永久约束；受理接口的 `sourceForgetEpoch` 是必填参数，受理期间不读当前代次；加类型检查和单元测试 | L8；L8 验收 |
| — | 汇总 | "验证与发布门禁"新增"2.10.1 实现前条件"表；M2-e 的验收列入这三项 | 验证与发布门禁；M2-e |

**2.10.1 没有改动的部分：** L1 到 L8 的全部机制；M1-e、M4 的恢复分支；M6；G3 与 cascade；#8、#12 的关闭依据；附录 A 到 I。

## 附录 K：2.10.2 相对 2.10.1 的修改（Codex 复核 2.10.1 的两处验收文案）

Codex 复核 2.10.1：C2 满足；没有需要重设计的机制 blocker；#3、#8、#12 保持原结论。转为通过的条件只有两处验收文案。2.10.2 **不改任何机制**。

| 编号 | 问题 | 修改 | 正文落点 |
|---|---|---|---|
| C1 | `F-OCT-PASS` 第 3 步用强信号触发 I2，但有强信号时 dispatcher 会构造 fallback，fallback 总是返回草稿，I2 会产生候选和提示，零候选、零提示的断言前提不成立 | I2 改为不带强信号，靠 inbound 消息数是 5 的倍数的周期条件触发观察者，`analyzeKnowledge` 返回 null，此时 fallback 为 null；前提断言加上"观察者由周期条件触发""第 3 步之后没有候选和提示"；R 的强信号明确来自 I1 的文本。其余冲突断言、真实入口、无遗忘对照不变；fallback 的现有行为不变 | B1-b 验收的 `F-OCT-PASS` |
| C3 | 第 1 步命中就短路，函数无法同时发现"同一个 ID 两处都有"，两条验收互相矛盾 | 保留短路顺序和短路测试；删除"两处都有时该函数报错"的条款和测试；写明重复归属如果需要，另设独立的一致性检查，不属于本轮通过条件 | L8"查询顺序"；L8 验收；附录 J 的 C3 行 |
| — | 附录 H、J 的表格里残留了转义的引号 `\"` | 改为普通引号 | 附录 H、J |

**2.10.2 没有改动的部分：** C2 的两个 fixture；L1 到 L8 的全部机制；#8、#12 的关闭依据；附录 A 到 J 的其他内容。
