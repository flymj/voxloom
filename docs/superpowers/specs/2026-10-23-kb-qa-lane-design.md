# 知识库问答通道（QA lane）设计 · 修订版

日期：2026-10-23　状态：讨论稿，未实施
前置：`2026-10-18-general-agent-only.md`（R11–R14）、memory `kb-qa-quality-analysis`、PR #4（`cursor/gate-product-kb-briefs-8b6c`，分类器已修）

## 0. 一句话

「纯回答」从 Agent 属性搬到会话（接入 / 群）属性；绑定了知识库的 Agent 在任何群里都走一条宿主直答的问答通道，需要干活时在同一轮升级到 general Run。Agent 不再被钉成只读角色，绑 KB 和能写代码不互斥。

## 1. 问题回顾（来自代码核查）

1. **双轨检索互相矛盾。** dispatcher 用账号级端点做宿主预检索（`search` topK 6，原始片段）注入 `knowledge` 块；runtime-host 又挂作用域 KnowLoom MCP 工具并注入 `knowloom` 块。宿主检索失败（端点不可达，或 Agent 只绑 `p:`/`u:` 作用域引用，账号级端点认不出）时注入「背景事实暂不可用，请告诉用户不能确认」，与工具块的「去检索」冲突。`tests/dispatcher.test.ts`「retrieval failure is explicit and fail-soft」把这个注入锁成预期。
2. **general 模式的考官门。** Runtime `termination-gate.ts` 对 `requested_mode=general` 的每个最终答案调一次独立 examiner（最多审 2 次、驳 2 次），「资料里没有」这类忠实回答容易被判「未交付目标」而被迫重写。10-18 之前的 plan 模式直接放行。
3. **提示词与工具稀释。** 对话 Run 带十几个宿主块和 plan 档整套工具（agent_task / control / lsp / memory / skill / resource / web / agent_self）+ 5 个 KnowLoom 工具；PR #4 只收掉了 awareness 一块。

访客路径 `channel-guest.ts`（KnowLoom `query mode:"answer"` + 一次纯 completion）是现存最接近「以前好用」的形态。

## 2. 用户反馈带来的修正

| 原方向 | 反馈 | 修正 |
|---|---|---|
| 给 `readOnly` / 绑 KB 的 Agent 开专用通道 | 「只答不干」是群侧约束，不是 Agent 身份 | 通道按**消息 + 会话配置**选择；Agent 侧不再有只读角色 |
| `readOnly` Agent 一律 shared_read | 同一个 Agent 要在群里既改代码提 PR 又管 KB | `readOnly` 下沉为接入级 `taskMode: "answer_only"`；Agent 保留全部能力 |
| 「知识库问答」预设 = readOnly + KB | 不要把绑 KB 和能写拆成两种 Agent | 预设只负责「绑 KB + 指令模板」；是否仅问答在接入上选 |

设计不变量：**通道选择只改变执行形态（直答 vs agent loop），从不改变权限。** QA 通道能产出的任何结果，general Run 同样能产出；R6-2「按发送者而非内容决定身份路由」继续成立，lane 决策发生在 `route.decided` 之后、`authority.resolved` 之内。

## 3. 概念落点

### 3.1 接入级 `taskMode` 增加第三个值

现有 `Installation.taskMode: "conversation" | "private_task"` 只管「open 发送者」走哪条路。扩为：

| taskMode | 已注册/可建号发送者 | open / 访客发送者 | 说明 |
|---|---|---|---|
| `conversation`（默认） | self_task，按消息选通道（§4） | shared_read，按消息选通道 | 今天的默认行为 + QA 通道 |
| `private_task` | self_task | 由 intake 处理（静默 / 拒绝） | 不变 |
| `answer_only`（新） | shared_read，**只走 QA 通道**，不升级 | 同左 | 等价于今天 `agent_read_only` 路由，但按会话配置；不建号、不暂停、不发登录链接 |

`answer_only` 下：Runtime `["read"]`、共享层只挂 read 级 MCP 工具、不挂插件、`webAccess: inherit` 解析为 off（沿用 R13 的 `agent_read_only` 解析，source 改名 `installation_answer_only`）。私聊接入也是接入，同样可设。

备选：放进 `runPolicy.answerMode`。不推荐：`runPolicy` 是「本接入附加指令 / 技能过滤」的提示词层，而 answer_only 影响路由与授权形态，与 `taskMode` 同层。

### 3.2 `AgentDefinition.readOnly` 的处置

- **废弃**，不再作为路由依据。迁移：registry 升一版，对每个当前绑定了 `readOnly` Agent 的接入写 `taskMode = "answer_only"`；Agent 的 `workspaceDirectories` 保持 read_only（目录访问级别本来就在目录上）。
- API / CLI 一个版本内继续接受 `readOnly` 入参但忽略并返回弃用提示；Console 编辑器去掉开关，列表去掉「只读」徽标（或改显示「接入 N 个仅问答」）。
- 「Agent 永远不能写」这个安全上限不需要 `readOnly`：目录 `access`、MCP `tools.levels`、publicRead 时不挂插件三者已覆盖。唯一丢失的是「新接入默认不联网」，由 `answer_only` 接入承担。
- `--preset kb` / 创建抽屉「知识库问答」保留，含义改为：绑 KB 多选 + 指令模板「只根据已绑定的知识库回答…」+ 创建后提示「在接入设置里选择仅问答」。

## 4. 通道选择（`conversation` 接入内，逐条消息）

```
route.decided（身份，不变）
  └─ lane.decided
       QA 通道，当且仅当：
         Agent 绑定了 ≥1 个 KB
         && isKnowledgeQuestion(text)              （已有，src/knowledge/intent.ts）
         && !isVoxloomProductTurn(text)             （PR #4）
         && 没有待处理的 Runtime 提问（pending question 归属本发送者时交回 Runtime）
         && 本条没有文件附件（图片允许）
         && installation.runPolicy.qaLane !== "never"
       否则 general Run（今天的路径 + §6 止血）
```

QA 通道内置**升级出口**：completion 的系统提示声明「若请求需要执行操作、改文件、调用工具或读取知识库以外的资料，只输出 `{"voxloom_escalate":"<一句原因>"}`」。宿主收到即在同一轮改走 general Run（相同 authority、相同 inbox，trace `lane.escalated`）。误判成本 = 一次短 completion。方向相反的误判（本该直答却进了 agent loop）只是回到今天的质量，不丢功能。

`runPolicy.qaLane: "auto" | "never"`（默认 auto）给个别群关闭通道的开关；不提供 "always"，因为 `taskMode: answer_only` 已经是它。

## 5. QA 通道的执行形态

复用 `runtime-host` 的 chat-isolation 路径（`#runIsolatedChat` / `completeBuiltinChat`）与 `channel-guest.ts` 的作用域检索，新增输入标志 `answerLane: true`：

1. **检索**：通过作用域代理（`knowledge-scope` `startup().prepare()`，天然支持 `self` / `p:` / `u:`）对每个绑定 KB 调 `query mode:"answer"`，并行，单库超时沿用 deep-query 对齐值；合成文本经现有 GUARD / PERMISSIVE_GUARD 投影（`context.ts` 的 `internalFacts` / `permissiveFacts`），总预算 48 KB（与访客路径一致）。全部失败时注入 UNAVAILABLE，而不是让模型猜。
2. **提示词**：Agent 指令 → 接入附加指令（`runPolicyInstruction`）→ 语言与宿主边界两条 baseline 规则（`agent-awareness.ts` 的 `baselineRules`，不带 awareness 其余部分）→ KB 简介（PR #4 `renderKnowloomKbBriefs`）→ 事实块 → 最近对话窗口（现有 `recent_conversation`，去重标记照旧）→ 会话 / 发送者身份行 → 升级协议。没有 awareness 工具段、没有 git 规则、没有 memory 槽位以外的记忆（记忆检索继续走 `MEMORY_RETRIEVAL`，与 group-memory feature 一致）。
3. **完成**：一次流式 completion，走现有 StreamDelivery；不经 Runtime examiner，不建 Runtime Run；记录 `run_context_manifests`（lane 字段）与 `lane.decided` trace，便于对比两条通道的回答。
4. **会话连续性**：QA 回答与 general Run 一样写入 inbox / 消息表；下一轮无论走哪条通道，`recent_conversation` 都包含它。Runtime session 的转录不含 QA 轮次，`recentConversation.deduped` 的去重只对 Runtime 持有的轮次生效，QA 轮次按「宿主注入」处理（20c8d66a 的逻辑已区分）。

## 6. 止血项（与通道无关，建议先做）

1. **Runtime 已挂 KnowLoom 工具时不再注入宿主 `knowledge` 块**；改为只注入 KB 简介（PR #4）。宿主预检索只在无 Runtime 工具的路径（访客、chat 隔离）保留。更新 `tests/dispatcher.test.ts` 对应断言。
   - 备选：让宿主搜索器走作用域代理支持 `p:`/`u:`。工作量更大，且双轨矛盾依旧，不推荐。
2. **合入 PR #4**（分类器已修，240/240）。
3. Runtime 侧 examiner 对问答的误伤在方案中靠「QA 通道不进 Runtime」规避；不要求 Runtime 改动。

## 7. 常用形态校验：一个 Agent 在群里既改代码又管 KB

Agent 绑 KB + 可写工作目录；群 `taskMode: conversation`，能力共享到群。

| 群里的消息 | 通道 | 结果 |
|---|---|---|
| 「这个库的发布流程是什么」 | QA | 作用域代理 answer 检索 + 直答，秒级，忠实于资料 |
| 「按手册把发布脚本改一下并提 PR」 | general Run | 可写目录 + KnowLoom 工具 + KB 简介；不再有矛盾的 `knowledge` 块 |
| 「帮我设个每天早上的提醒」 | general Run（产品轮） | awareness 产品段 + 内置技能照常 |
| 「发布流程里提到的审批人是谁」（追问） | QA | 最近对话窗口带上一轮；若模型判断需要查代码则 escalate |
| 「把这段写进知识库」 | general Run | 今天的 KnowLoom 作用域工具只有读；KB 写入是独立议题，不在本设计内 |

同一个 Agent 装到另一个 `answer_only` 的群：所有人只拿到 QA 直答，没有任务、没有建号。

## 8. 取舍与风险

- **lane 误判**：靠升级协议兜底；反向误判无损。需要在 `lane.decided` trace 里记原因码，上线后用 manifest 对比两条通道的回答抽样。
- **身份路由不变**：QA 通道在 self_task 和 shared_read 下都可用，区别只在共享层挂什么、是否可升级（answer_only 不升级）。
- **多 KB**：`query answer` 只支持单库，多库并行各查一次再拼接；库数多时预算按库均分。KnowLoom answer 模式耗时数秒，比 agent loop 仍快。
- **记忆与人格**：QA 通道不带 awareness 大块，Agent 指令里的角色设定仍在；若有群依赖 awareness 里的某条规则，先以 `runPolicy.extraPrompt` 补。
- **迁移**：`readOnly → taskMode answer_only` 一次性；没有接入的 readOnly Agent 迁移后无处可写，仅记日志。
- **Runtime 不改**：代价是 general Run 里的 KB 任务仍经过 examiner；若后续仍有误伤，再考虑 Runtime 增加宿主可选的 `completion_contract: direct_answer`（方案乙，本文不展开）。

## 9. 实施切片（待点头后开始）

| 切片 | 内容 | 大小 |
|---|---|---|
| S1 止血 | §6.1：挂了 KnowLoom 工具就不注入宿主 `knowledge` 块；测试更新；合 PR #4 | 小 |
| S2 会话属性 | `taskMode: answer_only` + registry 迁移（readOnly → answer_only）+ Console 接入设置 / CLI `channel ... --task-mode answer_only` + 路由 reason 改名 | 中 |
| S3 QA 通道 | `lane.decided`、作用域代理 answer 检索、`answerLane` completion、升级协议与 `lane.escalated`、manifest / trace | 中大 |
| S4 收口 | 废弃 `Agent.readOnly`（接受但忽略）、预设重定位、`runPolicy.qaLane`、docs / CHANGELOG / 截图 | 中 |

每个切片独立可发布；S1 可以先于其余三项单独合入。

## 10. 需要拍板的点

1. `answer_only` 放在 `taskMode` 第三值（推荐）还是 `runPolicy` 新字段？
2. `conversation` 接入里 QA 通道默认开启（推荐），还是逐群 opt-in？
3. 升级到 general Run 是否无需用户确认（推荐：是，权限检查相同）？
4. `Agent.readOnly`：接受并忽略一个版本（推荐）还是直接拒绝入参？

## 11. 实施状态（2026-10-23）

| 切片 | 提交 | 落地内容 | 偏差 |
|---|---|---|---|
| S1 | `0b04f22b`（origin/main，含 PR #4 三个提交） | Runtime run 不再注入宿主 `knowledge` 块（本地知识包仍搜索；Chat 隔离路径仍由宿主搜 KnowLoom）；PR #4 分类器修复 | — |
| S2 | `e041a2c7`（分支 `kb-qa-lane`） | `Installation.taskMode: answer_only`、registry v82 迁移、路由 reason `installation_answer_only` / trace `answerOnly` / `run.prepared.answer_only`、coordinator `answer_only` 拒绝、Console 任务模式与房间列表、`voxloom installation task-mode`、Workbench 接受 | 未新增 `channel` 级 CLI，使用已有的 `installation` 命令组 |
| S3 | `6b5a4272` | `decideAnswerLane` / `answerLaneInput`、`lane.decided` / `lane.escalated`、`src/knowledge/kb-answers.ts`（各来源 answer 模式）、`renderKnowloomAnswerFacts`、RuntimeHost `answerLane` 分支（`qa-run:` id、延后 `started`）、`builtin-chat` 保留键 `voxloom_escalate` 与 `escalate` 钩子 | QA 通道暂不带 MEMORY 片段（与 Chat 隔离路径一致）；未写 `run_context_manifests`，以 trace 记录 |
| S4 | `a1e6f09c` | `Agent.readOnly` 弃用（schema 读回恒为 false，registry v83 清零；API/CLI 接受并忽略，CLI 打印弃用提示）；Console 去掉只读开关与徽标；预设「知识库问答」= 绑 KB + 指令模板；`runPolicy.qaLane: auto|never`（Console 问答通道开关、`lane.decided` reason `lane_disabled`）；docs / CHANGELOG | 弃用字段保留一个版本后删除 |

| S5 | 本提交 | QA 通道接入 memory：`answerLaneInput` 保留 `memory` 与 `memory_sections_slot`，RuntimeHost 在 completion 前 freeze → recheck → 填入片段，答案接受后 bind 到 `qa-run`，升级时 dropBatch；检索问题携带最近两轮对话（`recentTurnsForRetrieval` → `retrievalQuestionWithContext`），解决追问指代 | 未写 submit manifest（QA 通道没有 Runtime admission 记录） |

既有环境性失败（基线 origin/main 同样失败，与本程序无关）：`tests/run-authority-invariants.test.ts` R6-2 (e) 与 `tests/e2e-shared-plugin-read.test.ts` 的 `capabilitySource in row` 断言。
