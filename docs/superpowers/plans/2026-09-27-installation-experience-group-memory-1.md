# 群内长期记忆（Installation Experience）实现计划

**状态：** 计划第 2.5 版（2026-09-27），尚未开始实现。基线为 Origin `main @ 8a6322a`，workspace schema v18，registry schema v43。

- 第 2 版吸收了 Codex 第一轮审阅的 26 条意见和结尾的补充意见。
- 第 2.1 版自查补了三处：M2 期间 Dream 的写入方式（M2-a2）、legacy_auto 与全局约束 7 的关系、验证门禁在豁免失败时的执行办法。
- 第 2.2 版落实了 Codex 第二轮退回的 12 项 blocker（对照见附录 B），并写入所有者定下的 4 个保守默认值（见"已定默认"一节）。
- 第 2.3 版关闭了 Codex 对 2.2 版仍未通过的 6 项（第三轮的 #1、#3、#8、#9、#11、#12，对照见附录 C）。其中两项改动最大：一是 V1 在群 installation 里**完全不创建、也不使用成员的自由文本记忆**，只保留经宿主校验的枚举设置，2.2 版的私聊确认机制因此不再需要，已经删除；二是新增"跨库一致性协议"一节，不再在 workspace 和 registry 之间使用"同一个事务"的写法。
- 第 2.4 版关闭了 Codex 对 2.3 版仍未通过的 3 项（第四轮的 #3、#8、#12，对照见附录 D）：C4 对无法证明无关联的自由文本摘要做跨段保守失效，并约束在途 Dream 的落盘；admission 恢复只绑定 `submit_manifest` 里实际提交的集合；M4 前会话复用检查纳入 `editActive` 的 revision 变化，M4 迁移一次性作废无依赖记录的存量会话。
- 第 2.5 版关闭了 Codex 对 2.4 版仍未通过的 2 项（第五轮的 #3、#12，对照见附录 E）：
  - #3：放弃"跨段无关联"判断。一旦遗忘，本 installation 的**全部** Dream 自由文本摘要正文一律物理清空，不做关联判断，也不重新生成；未提交段的完整输出整份删除；在途段只要遇到遗忘就丢弃；其他条目正文里复述被遗忘内容的，级联遗忘；被遗忘条目的来源消息从此不再进入 Dream 和观察者的输入；G2 的承诺范围相应收窄并写明。
  - #12：M4 的存量会话作废改在 **registry 单库迁移事务**里完成，不依赖 workspace；定义启动门禁、降级拒绝和 doctor 校验。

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

**写作时未能核对的材料：** `/workspace/steers/` 下的四份合并结论，以及 `flyclaw-runtime` 的 `memory-port/`、`experience/` 源码，都因目录授权超时没有读到。与 steers 有出入时以 steers 为准，并修订本计划。Runtime 相关判断全部放进 M0-a，作为门禁。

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
| G2 | 自动流程不会把同一内容重新激活。V1 承诺的范围**只有下面三条**：<br>① 与墓碑正文完全相同或近似（Jaccard ≥ 0.8、标题相同）的自动写入会被拦下；<br>② 被遗忘条目的来源消息，从遗忘那一刻起**不再进入** Dream 和观察者的输入（`forget_source_exclusions`，见 C11）；<br>③ 遗忘时在途或未提交的 Dream 输出一律丢弃，不会落盘。<br>**明确不承诺**：其他没有列为来源的原始消息里如果另有人用不同的说法提到同一件事，自动流程仍可能从中重新学到。原始消息属于"不保证"的范围 | 拒绝、撤销、取代、编辑（旧正文）、遗忘；到期不提供 G2，见墓碑规则 |
| G3 | "G3 副本清单"里列出的每一处 VoxLoom 记忆副本，要么删除正文，要么把正文替换成摘要哈希，只保留审计元数据 | 只有遗忘 |
| 不保证 | 下面两类内容不在任何保证等级之内 | ① **原始聊天消息。** 按现有的 30 天留存规则删除。最近上下文窗口里仍可能出现原话，测试里明确断言这属于"允许出现"。<br>② **Runtime 自身保存的会话历史和提交记录。** 这部分**目前未经验证**，因此本计划**不声称**它们会按 30 天或其他规则清理。M0-a 的 Q4 要查清 Runtime 是否保存这些内容、保存多久、能否删除，结论写进 operators 文档。在得到结论之前，G1 只依靠 (b) 的"复用前检查并作废"来保证 |

### G3 副本清单（遗忘时必须处理的每一处）

遗忘在 workspace 这一侧的部分，在一个开启了 `secure_delete` 的 workspace 事务里完成；registry 这一侧的部分（C6），按"跨库一致性协议"通过 outbox 完成。

| # | 位置 | 里面有什么 | 遗忘时怎么处理 | 引入切片 |
|---|---|---|---|---|
| C1 | `dynamic_candidates`：title、content、evidence_excerpt、source_refs 的文本字段 | 条目正文 | 置空，状态改为 `forgotten`，只保留 content_digest 和 title_digest | M2 |
| C2 | `dynamic_terms` | 分词 | 删除相关行 | M2 |
| C3 | `dream_chunks.output_json` | 模型原始输出，包含条目正文和段摘要 | **已提交的段**：提交时就缩减为 `{entries:[{candidate_id, content_digest}]}`，原文不落盘（M1）。<br>**所有未提交的段**（状态为 `running`、`failed`、`discarded_by_forget`，或已写入 `output_json` 但还没提交）：遗忘时**整份删除** `output_json`，不做逐条匹配，也不保留任何片段；段状态改为 `discarded_by_forget`，按失败段处理，下次 Dream 用新的 attempt 重跑，重跑时按 C11 排除被遗忘条目的来源消息。<br>**在途、尚未落盘的段**：见"在途 Dream 与 `forget_epoch`"，只要遇到遗忘就丢弃，没有例外 | M1 缩减与落盘约束，M2 删除与 forget_epoch |
| C4 | `dream_chunks.summary`、`dream_journal.summary`，以及未提交段 `output_json` 里的段摘要 | 自由文本摘要，可能复述条目 | **不做"有没有关联"的判断。** 自由文本摘要是从原始消息写出来的，不是从条目 ID 写出来的，所以任何按条目 ID 或输入清单判断"无关联"的办法都不可靠。因此每次遗忘，都在同一个 workspace 事务里：<br>1. 把本 installation **全部**段摘要和 journal 摘要的正文**物理清空**（改成空字符串，不是只加标记），并标为 `redacted_by_forget`；journal 的计数和 run ID 等非正文字段保留；<br>2. 未提交段的摘要随 C3 整份删除；<br>3. **不从原始消息重新生成**这些摘要，因为原始消息里仍可能有被遗忘的内容；遗忘之后新提交的段照常生成摘要。<br>代价：摘要只供操作者查看，V1 不注入模型上下文（见"非目标"），所以全部清空的影响只是操作者看不到历史摘要。`rebuildDreamJournal` 重建时，已清空的摘要保持为空，不会恢复 | M1 建表，M2 实现清空 |
| C5 | `conversation_messages` 里宿主写入的助手消息，类型为 `knowledge_candidate`、`control`、`announcement` | 确认提示、列表、汇总里复述的正文 | **M2 之后写入的**：写入时记下 `memory_refs`，遗忘时按引用删除。<br>**M2 之前写入的**（没有引用标记）：遗忘时扫描本 installation 里这三类消息中 `memory_refs` 为空的行，正文包含被遗忘条目的标题或正文（规范化后的子串匹配）就删除。如果标题和正文都短于 4 个字符，子串匹配不可靠，就**保守处理**：删除本 installation 所有没有引用标记的 `knowledge_candidate` 和 `control` 消息。这些消息最多保留 30 天，所以这条规则最迟在 M2 上线 30 天后就不再触发。<br>人类发出的原始消息不删，属于"不保证" | M2 |
| C6 | registry 里每日汇总的广播：投影表 `agent_announcements`、**事件表 `agent_announcement_events.payload_json`**，以及实施时盘点出来的其他含正文的列（投递计划表等） | 汇总里列出的条目标题 | 只改投影表会在事件里留下副本，而且重建投影会把旧正文恢复回来，所以**事件和投影都要改**。<br>workspace 的遗忘事务写一条 outbox 命令 `announcement_redact`，由 outbox worker 在一个 registry 事务里完成三件事：改写该广播所有事件的 `payload_json`，把正文和标题替换成"[已遗忘的内容已移除]"；追加一条不含正文的 `announcement.redacted` 事件；更新投影表。<br>**尚未投递**的汇总，在投递时会被"投递前校验"拦下并重新生成（见 M5）。已经发到钉钉等外部渠道的消息无法撤回，属于"不保证" | M5 |
| C7 | 成员设置 `member_settings` | 枚举值，比如回复语言 | 本人执行 `清除我的设置`，或者操作者执行 forget-subject 时，删除相关行 | M2 |
| C8 | `memory_injections`、`memory_tool_reads`、`memory_actions`、`memory_outbox` | 只存 ID、revision、摘要哈希和状态，**禁止存正文** | 不需要处理。表结构审查时检查这一点 | M2 / M4 / M5 / M6 |
| C9 | SQLite 的空闲页和 WAL | 删除之后的残留字节 | workspace 和 registry 两边做改写的事务都开启 `PRAGMA secure_delete=ON`，提交后执行 `wal_checkpoint(TRUNCATE)` | M2 |
| C10 | VoxLoom 自己生成的数据库副本，例如迁移备份、`workspace purge` 导出的文件 | 整库副本 | M2 实施时先**盘点**这些副本（在 `workspace-store.ts`、`registry.ts` 和 `cli.ts` 里查所有复制数据库的调用），写进清单。能覆盖到的副本随遗忘一起处理；覆盖不到的，写进 operators 文档，说明属于"不保证"。所有者自己的系统备份（比如 Time Machine）不在范围内 | M2 |
| C11 | 其他条目的正文里复述了被遗忘的内容（`dynamic_candidates` 中任何状态的其他行） | 其他条目正文 | **级联遗忘**：遗忘条目 E 时，扫描本 installation 所有其他条目的标题、正文和证据摘录，只要包含 E 的规范化标题或正文（长度 ≥ 4 个字符的子串），就对该条目同样执行 C1、C2，原因记为 `forget_cascade`，审计里列出被级联的条目 ID 和数量。E 的标题和正文都短于 4 个字符时，无法可靠匹配，只遗忘 E 本身，并在审计里记下"未做级联"。同时把 E 的 `source_refs` 里的消息 ID 写入 `forget_source_exclusions(message_id, forget_id, created_at)`；Dream 转写和观察者窗口在组装输入时跳过这些消息。这张表只存 ID，消息按 30 天留存删除后，对应行一并删除 | M2 |
| C12 | 进程内存里的 Dream 模型调用 | 在途的模型输出 | 不落盘就不属于持久副本；落盘前按 forget_epoch 核对后丢弃（见下一节） | M1 |

**测试（M2 与 M5）：**

- **标记只出现在记忆副本里**：唯一标记只通过记忆写入（操作者写入的条目、Dream 输出、汇总），没有任何人类原始消息包含它。遗忘并把 outbox 执行完之后，按字节搜索 workspace 数据库、registry 数据库和各自的 WAL 文件，都找不到这个标记。
- **标记也出现在人类原始消息里**：不做整文件的字节搜索，改为逐表断言：除了 `direction=inbound` 的原始消息，其他所有位置都没有这个标记；原始消息仍然存在，因为它按规则属于"允许保留"。
- **遗忘时另一个段还没提交**：这个段的 `output_json` 里含有该条目，遗忘后被替换；之后重试这一段，不会产生该条目。
- **跨段复述、输入清单里不含 E（第五轮的反例）**：段 S1 产出条目 E；段 S2 的输入清单里没有 E 的 ID，但 S2 的原始消息里有人复述了 E，S2 的摘要写进了 E 的内容。遗忘 E 之后，S1 和 S2 的摘要正文都是空字符串，journal 摘要也是空的，按字节搜索找不到 E 的标记；执行 `rebuildDreamJournal` 之后仍然为空；
- **未提交段整份删除**：遗忘时有一个 `failed` 段的 `output_json` 里没有 E 的任何标记，这份输出也被整份删除，状态为 `discarded_by_forget`，下次 Dream 重跑它；
- **级联遗忘**：条目 F 的正文包含 E 的标题，遗忘 E 时 F 也被遗忘，原因为 `forget_cascade`；E 的标题短于 4 个字符时不级联，审计里记下"未做级联"；
- **来源排除**：遗忘 E 之后重跑 Dream，转写里没有 E 的来源消息；观察者窗口里也没有；
- **遗忘完成后在途输出才返回**：Dream 在 `forget_epoch=n` 时启动并处于 `running`；此时遗忘任意条目（**包括与这一段看起来无关的条目**），`forget_epoch` 变为 n+1；遗忘完成之后 Dream 才返回。断言提交被拒，存储中没有该输出，段状态为 `discarded_by_forget`；下一次 Dream 用新的 attempt 重跑这一段，正常提交。
- **广播事件重建**：遗忘并执行完 outbox 之后，从事件重建广播投影，结果里没有这个标记。
- **M2 之前写入、没有引用标记的提示**：按子串被删除；标题过短时，按保守规则删除。
- 遗忘发生在汇总"已排队、尚未投递"时，这条汇总在投递前被拦下，重新生成的汇总里没有这个条目。

### 在途 Dream 与 `forget_epoch`（M1-a 落盘约束，M2 遗忘时递增）

每次遗忘在写入墓碑的**同一个 workspace 事务**里，把本 installation 的 `forget_epoch`（存于 `dream_state`，INTEGER，默认 0）加一。Dream 段开始调用模型之前，记下 `start_forget_epoch`。

模型返回后的落盘与提交，在**同一个 IMMEDIATE 事务**里先读当前的 `forget_epoch`：

- 只要 `forget_epoch > start_forget_epoch`，就**无条件**丢弃本次输出：不写入 `output_json`，不激活，也不以 pending 或草稿的形式留存；段状态改为 `discarded_by_forget`，按失败段处理，下次 Dream 用新的 attempt 重跑，重跑时按 C11 排除被遗忘条目的来源消息；
- 否则按原流程写入并提交。

2.4 版里"输入清单与墓碑没有交集就允许提交"的例外**删除**，`input_candidate_ids_json` 列也随之删除，因为自由文本输出可能复述不在输入清单里的内容。代价是遗忘期间在途的段要多跑一次模型，遗忘很少发生，这个代价可以接受。

该约束作用于**写入本身**，不只作用于激活。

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
- [ ] **决策规则：**

  | 情形 | 做法 |
  |---|---|
  | 存储可由宿主注入，而且 scope 可以由宿主定义 | M4 和 M6 实现为 VoxLoom 为 Runtime 提供的记忆接口，数据仍放在 WorkspaceStore |
  | 否则 | 群记忆不用它，只借鉴注入格式 |

- [ ] **Q3 为"是"的处理：** 新增切片 **M1R**（关闭 Runtime 的默认记忆，或把它纳入管理）。M1 不受影响。
- [ ] **M2 的硬门禁：** M0-a 必须**已完成**（五个问题都有带依据的结论，并经所有者确认）；如果 Q3 为"是"，M1R 也必须已发布。不能因为 Q3 还没有答案就先发布 M2，因为一条不受管理的记忆通道会让所有生命周期保证失效。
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
  - 新表 `dream_chunks(chunk_key, installation_id, seq, start_recorded_at, start_message_id, end_recorded_at, end_message_id, message_count, status, attempt, runtime_run_id, output_json, summary, planned_at, committed_dream_day, committed_at, error_text, start_forget_epoch)`；
  - `status` 取 `planned` / `running` / `failed` / `committed` / `expired` / `discarded_by_forget`。`discarded_by_forget` 按失败段处理：下次运行从它开始重跑，cursor 不越过它；
  - 每次 Dream 运行开始时，**只对最后一个已规划段的终点之后**的新消息做切分，写入新的 `planned` 行。已经规划的段，边界永远不变；
  - `chunk_key = sha256(installation_id, start_key, end_key)`，其中 start_key 和 end_key 是边界消息的 `(recorded_at, message_id)`。键只在规划时计算一次，写入之后不再改变；
  - 每次运行按 `seq` 顺序，从第一个还没提交的段开始处理；
  - 重试一个失败的段时，**使用它存下的边界**重新读取这个范围内的消息，不使用重新计算出来的范围。当天新来的消息只会进入后面的新段，不会改变旧段的边界，也不会改变旧段的键；
  - 重试前如果发现这个段里有消息已经按留存规则删除，就把这个段标为 `expired`，不提炼，cursor 越过它，并在 journal 里记录下来。
- [ ] **attempt：**
  - correlationId 为 `dream:<installationId>:<chunk_key>:<attempt>`；
  - 调用模型之前，先在单独的事务里把 attempt 加一，并把状态置为 `running`，同时写入当前的 `start_forget_epoch`（取自 `dream_state.forget_epoch`）。这样崩溃之后重试，一定用的是新的 attempt，不会命中上一次失败的 submission；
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
  - 在途段返回前发生任何一次遗忘：段标为 `discarded_by_forget`，没有 `output_json`；下一次运行重跑这一段并正常提交；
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
  - `hasPendingQuestion`，也就是 dispatcher 的预检查：作废会话里的追问不算，因此不会拦下新任务的路由；
  - 如果 M0-a 确认有取消追问的 API，就在作废时调用它；否则旧追问留在旧会话里，从新路径再也访问不到。
- [ ] **受理冻结（覆盖"Runtime 已受理、但本地还没记下 run"的窗口）：**
  - registry 新表 `inbox_run_admissions(inbox_id PRIMARY KEY, installation_id, binding_epoch, agent_id, agent_revision, session_scope_id, runtime_session_id, client_request_id, frozen_at, accepted_run_id, accepted_at)`；
  - dispatcher 在**向 Runtime 提交之前**，先在一个 registry 事务里写入这一行，把这次提交用的代次、Agent、revision、会话和 client_request_id 冻结下来。M4 之后，按"跨库一致性协议"的模式 C，先在 workspace 写注入冻结行，再写这一行；
  - 提交或查询返回 run ID 后，写入 `accepted_run_id`；
  - **重放一个 inbox 时，只看有没有冻结记录，不看当前绑定**：
    - 有冻结记录：先在**冻结的** `runtime_session_id` 上用冻结的 `client_request_id` 查询提交记录（`lookup_submission`）。即使这个会话已经作废，只要查到了，就接上那次运行，按冻结时的 Agent 完成，不重新提交；
    - 查不到，而且冻结的代次仍是当前代次：按冻结的参数提交；
    - 查不到，而且代次已经变了：说明 Runtime 从未受理过这次提交。删掉旧的冻结记录，按当前绑定重新冻结，然后提交，而且只提交一次；
    - 没有冻结记录：说明还没提交过，按当前绑定冻结并提交。
- [ ] **测试：**
  - 升级时如果审计日志里有会话创建之后的 rebind，就作废；如果没有，就沿用；
  - 升级后还没发过消息就 rebind；
  - A→B→A：代次变为 3，A 的旧会话和旧授权都不能再用；
  - 旧追问存在时，新消息正常路由；
  - **Runtime 已受理 → 本地还没记下 run 就崩溃 → rebind → 重放**：接上旧的 run，按原 Agent 完成，Runtime 里只有一次提交；
  - **冻结之后、提交之前崩溃 → rebind → 重放**：按新 Agent 提交一次，Runtime 里只有一次提交；
  - rebind 之前已经有 run 记录的 inbox 重放，不重复提交；
  - 指令修订变化不作废会话，代次也不变。

### M1-f：回归测试和文档

- [ ] 回归测试：dream 和 observer 的 run 都没有 `host_skills`、`robot_push` 授权。
- [ ] 修正文档：
  - `docs/operators/dingtalk.md` 里"Candidates never become active silently"改成如实描述；
  - `.knowledge/05-knowledge-dream.md` 补充 `partial` 状态和 Dream 的重跑语义；
  - rebind 的说明里写明旧会话和旧追问会被作废。
- [ ] **验收：** M1-a 到 M1-e 的测试全部通过；验证要求见"验证与发布门禁"。

---

## M2：生命周期、主体隔离、留存与遗忘

依赖：M1；**M0-a 必须已完成**；如果 Q3 为"是"，M1R 也必须已发布。M0-a 没有完成时，M2 不能发布，也不接受"先发布、之后再补"。
**这个切片不改变任何激活行为，不新增任何自动激活的写入。**
schema：workspace v19 → v20（重建 `dynamic_candidates`，新增 `memory_tombstones`、`member_settings`、`memory_outbox`），registry v44 → v45（新增 `applied_memory_commands`）。

文件：`src/workspaces/workspace-store.ts`、`src/knowledge/memory-lifecycle.ts`（新建，统一的生命周期服务）、`src/knowledge/memory-visibility.ts`（新建）、`src/knowledge/memory-tombstones.ts`（新建）、`src/knowledge/retriever.ts`、`src/knowledge/context.ts`、`src/knowledge/dynamic-service.ts`、`src/dream/dream-service.ts`、`src/app.ts`、`src/admin/admin-service.ts`、`src/admin/console-server.ts`、`src/cli.ts`、`src/dispatch/dispatcher.ts`。

### M2-a：schema 和迁移

历史 Dream 条目按"已定默认"第 1 条处理，这是写死的默认：迁移为 `legacy_auto`，保留，不自动过期，可以用 CLI 批量撤下。所有者改变决定之前，实施者不得改动这一条。

- [ ] `conversation_messages` 新增一列 `actor_kind`，取值 `human` / `bot` / `unknown`。新消息从 `ChannelEvent.senderKind` 和 `humanTriggeredEvent` 推导，历史行记为 `unknown`。
- [ ] 按"记忆条目模型"一节重建 `dynamic_candidates`，同时新建 `memory_tombstones`。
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
  - `forget`：按"G3 副本清单"C1 到 C10 逐项处理。workspace 这一侧（C1 到 C5、C7、C9）在一个开启了 `secure_delete` 的 workspace 事务里完成，**同时**写入墓碑并把 `dream_state.forget_epoch` 加一，再按 C3、C4 清空全部 Dream 摘要正文、删除全部未提交段的输出，按 C11 做级联遗忘并写入来源排除；提交后做一次 WAL checkpoint。registry 这一侧（C6）在同一个 workspace 事务里写 outbox 命令，按"跨库一致性协议"的模式 A 完成。`forget-subject` 删除该成员的全部成员设置。
- [ ] **G1 (b)：会话复用检查（在复用之前检查，不依赖状态变化时去作废）。**
  - `RuntimeHost` 每次要在一个已有的前台会话上发起新运行之前，调用宿主提供的 `memorySessionGuard(installation, runtimeSessionId, now)`。检查不通过时，把这个会话标为作废（registry 单库写入），然后换一个新会话；
  - **M4 之前的判断规则**（还没有注入记录，所以按保守方式判断）：只要这个 installation 里有任何 group 条目满足下面任一条件，就作废：
    1. 在会话 `created_at` 之后变为非 active 状态；
    2. 它的 `expires_at` 落在会话 `created_at` 与 `now` 之间（含到期等于 `now`）；
    3. **正文被 `editActive` 改过**：该条目的 `content_revised_at`（M2 起，`editActive` 每次改正文时写入，与 `revision` 同事务递增）晚于会话 `created_at`——即使条目仍是 active 且未到期。这覆盖"编辑旧正文"这一 G1 承诺，不依赖注入记录。没有 `content_revised_at` 的历史行视为从未编辑，不因本条触发作废；
  - **M4 起的判断规则**（精确判断）：这个会话在 `memory_injections` 里的全部行，包括状态为 `frozen`、Runtime 已受理但本地还没绑定 run 的行，按冻结时记下的 `runtime_session_id` 匹配；以及 M6 起 `memory_tool_reads` 里的全部行。只要其中任何一个条目现在不是 active、revision 或摘要已经变化，或者 `expires_at <= now`，就作废；
  - **M4 升级边界（registry 单库原子切换）**：
    - **判定不需要读 workspace**：M4 之前根本不存在 `memory_injections` 和 `memory_tool_reads` 表，所以"M4 之前创建的前台会话"就等于"没有任何精确依赖记录的会话"。M4 的 **registry 迁移步骤**（v46 → v47）在**同一个 registry 事务**里完成三件事：
      1. 给所有 `invalidated_at IS NULL` 的前台会话（scope 含 `:foreground`）写上 `invalidated_at`，审计原因为 `invalidated_by_m4_migration`；
      2. `runtime_sessions` 新增一列 `tracking_mode`，取 `precise` 或 `legacy`，存量行一律写为 `legacy`；此后新建的会话都写为 `precise`；
      3. 写入 registry 元数据 `memory_session_cutover = {schema: 47, at}`。
    - 这三件事要么全部生效，要么全部回滚；迁移中途崩溃，下次启动会从 v46 重新迁移。**不存在**"部分会话已作废、部分还没作废"的中间状态，也不依赖任何 workspace 的迁移进度。
    - **启动门禁**：
      - registry 迁移在 `Registry` 打开时同步执行，完成之前 `serve` 不会启动 Channel、Dispatcher 或任何调度器，所以不会有请求在迁移完成前被处理；
      - `RuntimeHost` 启动时断言 `memory_session_cutover` 存在；不存在就拒绝启动（fail closed），并提示运行 `voxloom doctor`；
      - `memorySessionGuard` 对 `tracking_mode='legacy'` 或已作废的会话一律返回"不可复用"，这是第二道保险；
      - workspace 的 M4 迁移（新建 `memory_injections`）仍在 `WorkspaceManager.open` 里按需执行。复用检查必须先打开 workspace，所以检查时看到的一定是迁移后的结构。两边的迁移没有先后依赖。
    - **降级拒绝**：registry 已有的 schema 版本检查会让旧版二进制拒绝打开 v47 的 registry。计划要求补一条测试，证明 M3 的二进制打开 M4 迁移后的 registry 时会失败退出，而不是在那里新建 `tracking_mode` 为空的会话。
    - **升级时在途的 inbox**：升级前已写入 `inbox_run_admissions` 但还没有 workspace 冻结行的 inbox，恢复时照常先调用 `lookup_submission`。查到了就只绑定 run，这个会话在迁移中已经作废，不会再被复用；没查到，就按 M4 的流程重新冻结，在新会话里提交。
    - **doctor 校验**：`voxloom doctor` 新增一项检查，确认不存在 `tracking_mode` 为空、或者 `tracking_mode='legacy'` 但没有 `invalidated_at` 的前台会话。
    - **代价**：升级时所有人的前台对话连续性会断一次。这一点写进 CHANGELOG 和升级说明。
  - 到期是在检查时用 `now` 实时判断，**不等**每小时的清理任务；
  - 只检查前台对话会话。V1 的编码任务运行不注入记忆，编码任务的会话不在检查范围内，这一点写进注释和文档。
- [ ] **宿主留存的消息写入时记录 `memory_refs`：** 从 M2 起，所有写入 `conversation_messages` 的宿主提示（类型为 `knowledge_candidate`、`control`）都要记下引用了哪些条目的 ID，供遗忘时按 C5 删除。
- [ ] **激活时再次检查墓碑，并与状态写入在同一个 IMMEDIATE 事务里完成。**
- [ ] **测试：**
  - 生命周期授权矩阵的每一格，包括每个"不允许"格子的反例；
  - 编辑之后，Dream 再产出旧正文会被丢弃；
  - 各状态的恢复语义逐行测试，其中 forgotten 不能恢复，只能重新写入；
  - G3：执行遗忘之后，按字节搜索数据库和 WAL，找不到唯一标记；`dream_chunks`、`dream_journal`、留存消息里都没有；
  - G1 (b)：
    - 撤下一条条目之后，注入过它的那个会话下一次运行时换成了新会话，没注入过它的会话不受影响（M4 起的精确判断）；
    - 条目**过期**、清理任务还没执行时，下一次运行也会换会话；
    - **M2 下 `editActive` 后复用**：会话创建后，某条 group 条目被 `editActive` 改正文（revision 递增），条目仍 active 且未到期；下一次运行必须换新会话；
    - 注入记录已冻结、Runtime 已受理、本地还没绑定 run 时撤下条目，恢复后的下一次运行会换会话（M4）；
    - **M4 升级后旧会话**：M3 期间创建、读过条目 E 的会话，升级到 M4 后被迁移作废；之后即使再撤销或让 E 过期，断言也不依赖这些事件能否追溯到该会话——迁移时已经作废；
    - **M4 新建会话**：依赖追踪正常，撤销接触过的条目后精确失效；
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
  - `knowledge forget --installation ID --subject ACTOR`：删除该成员的全部成员设置，同时对该成员在 M2 之前遗留的任何 member 行（正常情况下不存在）做遗忘处理；
  - `knowledge candidate list --status … --origin … --tier …`；
  - `knowledge candidate retire --installation ID --tier legacy_auto`，可以同时加 `--origin dream`。
- [ ] **验收：**
  - M0-c 的场景 2、3、8、10 通过；
  - 场景 5 里"撤销后不复活"的部分通过；
  - 迁移测试通过；
  - 控制台 API 的回归测试通过。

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
schema：workspace v20 → v21（新增 `memory_injections`），registry v46 → v47（存量会话作废、`tracking_mode`、`memory_session_cutover`，见 M2-b 的"M4 升级边界"）。

文件：`src/knowledge/memory-profile.ts`（新建）、`src/knowledge/context.ts`、`src/knowledge/intent.ts`、`src/dispatch/dispatcher.ts`、`src/workspaces/workspace-store.ts`，以及 M0-a 决定走 Runtime 接口时的 `src/runtime/runtime-host.ts`。

- [ ] **组装 `MEMORY_PROFILE`：** 内容和上限见"注入契约"一节。排序：管理人确认的在前，然后按确认时间从新到旧。超出上限的部分截掉，只记录截掉了几条。
- [ ] **注入快照在提交之前冻结，受理之后再绑定 run。** `onStarted` 不能当作"首次受理"：重放时查到的旧 run 也会触发它，而重试会重新组装上下文。
  - 新表 `memory_injections(inbox_id, admission_seq, candidate_id, candidate_revision, content_digest, channel, runtime_session_id, state, drop_reason, frozen_at, runtime_run_id, bound_at)`，channel 取 `profile` 或 `retrieval`，主键为 `(inbox_id, admission_seq, candidate_id, channel)`；`state` 取 `frozen` / `submitted` / `dropped_before_submit`；
  - **冻结**：按"跨库一致性协议"的模式 C，先在 workspace 写冻结行，再写 registry 的 `inbox_run_admissions`。冻结行只存 ID、revision 和摘要哈希，**不存正文**；
  - **`submit_manifest`（写前日志，落在 `inbox_run_admissions.submit_manifest_json`）**：向 Runtime **发送之前**，先在本地持久化本次实际提交的条目集合 `submit_manifest = {admission_seq, candidate_ids}`（只含仍为 `frozen`、通过复核、将进入本次提交内容的行；`dropped_before_submit` 及其他未提交终态**不进入** manifest）。manifest 写入成功后才发送。若 manifest 缺失，说明发送前就崩溃了，恢复时不做任何 `submitted` 绑定，按未提交处理；
  - **提交前复核（冻结清单能不能重建提交内容的关键）**：冻结行本身不存正文，所以只有当前行与冻结时**完全一致**，才能按冻结清单重建出同样的内容。首次提交和每次重试都要执行下面的流程：
    1. **先**在冻结的 `runtime_session_id` 上用冻结的 `client_request_id` 调用 `lookup_submission`；
    2. **查到了**：说明 Runtime 已经按当时的提交内容受理过。**只**把 `submit_manifest.candidate_ids` 里的行绑定为 `submitted` 并写入 `runtime_run_id`；同一冻结批次中**不在** manifest 里的行保持原状态不变。`dropped_before_submit` 是终态，恢复流程**永远不能**改写它。若 Runtime 另行返回了受理的条目 ID 列表，以它与 manifest 的**交集**为准，不一致时记告警，**不能扩大**绑定范围。之后条目即使被编辑、撤下或遗忘，**也不把已提交的行改记为 dropped**，这种情况由 G1 (b) 的会话复用检查负责；
    3. **没查到**：说明从未提交过。逐行复核：条目仍是 active、没过期、revision 和摘要都与冻结时一致的，按当前正文组装（此时当前正文就等于冻结时的正文）；不一致的，改为 `dropped_before_submit`，`drop_reason` 记为 `edited`、`retired`、`superseded`、`forgotten` 或 `expired`，**不注入旧正文，也不补入新版本**；
    4. 把通过复核的集合写入 `submit_manifest_json`，然后提交；
  - **绑定（首次提交成功路径）**：Runtime 返回 run ID 时，写入 `runtime_run_id`，**只**把仍为 `frozen` 且位于 `submit_manifest` 中的行改为 `submitted`。已经绑定过的，重复绑定是空操作。lookup 命中时走上面第 2 步，**禁止**把冻结行整体改成 `submitted`；
  - 使用次数只统计已经绑定的行（即实际进入过 Runtime 提交的集合）；
  - **工具读取单独记录**：`group_memory.recall` 的结果写入 `memory_tool_reads(client_request_id, tool_call_id, runtime_session_id, candidate_id, candidate_revision, content_digest, read_at)`，由 `(client_request_id, tool_call_id)` 保证幂等，**不计入**注入次数。`runtime_session_id` 取自授权对应的 admission 记录，供会话复用检查使用。M5 的反馈反查同时查这两张表；
  - `knowledge_queries` 增加 `inbox_id` 一列，只用于排查问题。
  - **M4 registry 迁移**：按 M2-b 的"M4 升级边界"执行，这一步只在 registry 单库事务里完成，不读 workspace。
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
    - **M4 迁移作废**：升级前创建的前台会话，迁移后带有 `invalidated_at` 且 `tracking_mode='legacy'`，不可复用；
    - **迁移原子性**：在 registry 迁移事务里注入故障（写完一半会话后抛错），重启后所有会话要么都没变、要么都已作废，不会只作废一部分；`memory_session_cutover` 与作废结果同时存在或同时不存在；
    - **启动门禁**：人为删掉 `memory_session_cutover` 后，`RuntimeHost` 拒绝启动；
    - **降级拒绝**：M3 的二进制打开 v47 的 registry 时失败退出；
    - **升级时在途的 inbox**：升级前已受理的 inbox，升级后恢复只绑定 run、不在旧会话上发起新运行；升级前没受理的，在新会话里只提交一次；
    - **workspace 尚未迁移**：某个 installation 的 workspace 在升级后第一次打开时才迁移；在此之前它的会话已经被 registry 迁移作废，第一次运行时新建 `precise` 会话；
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
  - 新表 `host_capability_grants(client_request_id, capability, agent_id, installation_id, binding_epoch, sender_id, source, created_at, revoked_at)`；
  - 所有人类触发的 run 都会得到这项授权，与是否绑定了机器人无关；
  - 续跑和 Plan→Build 后继通过 `origin_client_request_id` 继承授权，**`binding_epoch` 也一并继承**，不刷新成新值。
- [ ] **授权随 rebind 失效：** `rebindInstallation` 在加代次的同一个事务里，给这个 installation 所有未撤销的授权写上 `revoked_at`。
- [ ] **每次调用都要重新校验，只比较 Agent ID 是不够的：**
  - installation 存在，状态为 active，而且已启用；
  - 授权的 `binding_epoch` 等于 installation 当前的 `binding_epoch`，而且 `revoked_at` 为空。在 A→B→A 的情况下，A 当初拿到的授权代次是 1，现在的代次是 3，Agent ID 虽然又相同了，调用仍然被拒绝；
  - installation 当前绑定的 Agent 等于授权记录里的 agent_id；
  - 调用者身份一律取授权记录里的 sender，模型的参数不能指定。
- [ ] **操作：**
  - `propose`：只写 pending，origin 为 `agent_tool`，经过生命周期服务和墓碑检查；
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
  - 重放幂等。

---

## 依赖、schema 与发布门禁

| 切片 | 依赖 | 发布门禁 | schema |
|---|---|---|---|
| M0-a | 无 | 只有文档 | 无 |
| M0-b | 无 | 只有文档 | 无 |
| M0-c | 无 | 只有测试 | 无 |
| M0-d | M0-c | 只有文档 | 无 |
| **M1** | 无 | 确定性测试、验证门禁 | workspace v19，registry v44 |
| M1R（只在 Q3 为"是"时存在） | M0-a | 确定性测试 | 视情况 |
| M2 | M1；**M0-a 已完成**；M1R（如果 Q3 为"是"） | 确定性测试；legacy_auto 按"已定默认"第 1 条 | workspace v20（含 `member_settings`、`memory_outbox`）；registry v45（`applied_memory_commands`） |
| M3 | M2 | 确定性测试；Dream 默认策略按"已定默认"第 4 条 | registry v46 |
| M4 | M2、M3、M0-a | **M0-d 阈值达标**；registry 迁移原子性、启动门禁和降级拒绝的测试通过 | workspace v21，registry v47 |
| M5 | M4 | **M0-d 阈值达标** | workspace v22，registry v48 |
| M6 | M3、M5、M0-a | 确定性测试；**M5 已按 M0-d 达标发布**（M6 依赖 M5 的操作提议，因此间接依赖 M0-d） | registry v49 |

## 验证与发布门禁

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
| 3 | G3 清理规则要覆盖其他段里的副本；在途 Dream 落盘须受遗忘约束 | **2.5 版已被取代，见附录 E 第 3 行。** 原落点：G3 副本清单 C3（在途段 + `discarded_by_forget`）；C4 新增第 1b 步「跨段保守失效（不短路）」；「在途 Dream 与 forget_epoch」一节；M1-a 段表增加 `start_forget_epoch`、`input_candidate_ids_json`，落盘前核对；M2-b 的 `forget` 递增 `forget_epoch` 并执行 C4 第 1b 步 | G3：其他来源段复述；遗忘完成后在途输出才返回；在途 Dream 回归。M1-a：在途段返回前发生遗忘 |
| 8 | 恢复分支会把提交前已丢弃的条目记成 submitted | M4：新增 `submit_manifest`（`inbox_run_admissions.submit_manifest_json`）；lookup 命中时**只**绑定 manifest 内的行；`dropped_before_submit` 为终态，恢复不得改写；跨库一致性协议模式 C 第 3、5 步与恢复规则同步 | M4：冻结 A、B → A dropped → 只提交 B → 受理后本地绑定前崩溃 → lookup；manifest 写入后、发送前崩溃 |
| 12 | 会话复用在 M4 前及升级边界有缺口 | M2-b G1 (b)：M4 前保守检查新增第 3 条（`editActive` 导致的 revision／`content_digest` 变化）；新增「M4 升级边界」一次性作废无依赖记录的存量会话；M4 schema 迁移落实作废 | M2-b：M2 下 `editActive` 后复用；M4 升级后旧会话；M4 新建会话精确失效。M4：迁移作废用例 |

## 附录 E：Codex 第五轮（审阅 2.4 版）仍未关闭的 2 项在 2.5 版的落实位置

| # | 问题 | 正文落点 | 对应验收测试 |
|---|---|---|---|
| 3 | 跨段"无关联"的判据不成立；正文清除不充分 | 保证等级表：G2 收窄为三条，并写明不承诺的部分；G3 副本清单：C3 未提交段整份删除输出；C4 删除"无关联"判断，每次遗忘都物理清空全部 Dream 摘要正文，而且不重新生成；新增 C11（级联遗忘与来源排除 `forget_source_exclusions`）和 C12；"在途 Dream"一节改为只要遇到遗忘就无条件丢弃，删除 `input_candidate_ids_json`；M1-a；M2-b 的 forget | G3 测试：跨段复述且输入清单不含 E（第五轮的反例）、未提交段整份删除、级联遗忘、来源排除、在途输出无条件丢弃并在下次重跑。M1-a：在途段遇到任何一次遗忘 |
| 12 | M4 升级时跨库迁移的原子性和启动门禁没有定义 | M2-b 的"M4 升级边界"改为 registry 单库原子切换：同一个 registry 事务里完成存量会话作废、写入 `tracking_mode` 和 `memory_session_cutover`；定义启动门禁（迁移完成前不启动服务，`RuntimeHost` 缺少切换标记时拒绝启动）、复用检查的第二道保险、降级拒绝、升级时在途 inbox 的处理和 doctor 校验；M4 的 schema 行和依赖表补上 registry v47，M5、M6 依次顺延 | M4 测试：迁移原子性（故障注入）、启动门禁、降级拒绝、升级时在途的 inbox、workspace 尚未迁移 |
