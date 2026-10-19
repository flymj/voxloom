# 统一 harness + 记忆设计：实施切片

设计：`docs/superpowers/specs/2026-10-18-unified-harness-memory-design-final.md`（§13 为实现前校正）。
工作方式：Fable 拆分、评审、提交；Sonnet 5.5 子代理实现。每个切片独立：实现 → 测试通过 → 评审 → 本地提交。不推送。

已定决定（不得偏离）：文本守卫（含 `isEmptyDelivery` 措辞分支）默认关闭，只按 installation 配置开启，开关由宿主从受信配置派生；群会话先映射、过硬门槛再合并；通用 task pack 可选，从 `voxloom.assistant` 演进；§0.2 两项暂定不实现为默认行为。

## 切片一览

| 切片 | 仓库 | 内容 | 状态 |
|---|---|---|---|
| S0.1 | voxloom | 遥测原因字段 + 产品事件撤回原因保真 + 路由/身份/session 决策 trace | 已提交 `43a4a3c` |
| S0.2 | runtime | `run.started` 回显 profile / requested_mode / interaction_mode / 工具暴露数 / conversation_memory 字节 | 已提交 runtime `b8f2eec5` |
| S1.1 | runtime | `text_guards` submit 参数 → run 记录 → metadata；守卫默认关；耗尽回完成门；`isEmptyDelivery` 拆分；闲聊折叠受宿主标志 | 已提交 runtime `aa8dffac` |
| S1.2 | voxloom | installation `textGuards` 配置（registry 75、admin API、Console）；dispatcher/routine/self-task 派生并提交；trace 开关来源；无 CLI（仓库无 reply-mode CLI 先例） | 已提交 `a7dee36` |
| S1.3 | voxloom | `AUTHORIZED_CODING_AUTONOMY` 拆边界/方法（方法进内置技能 `voxloom-coding-delivery`；coding-pipeline 任务仍注入方法） | 已提交 `2253de4` |
| S0.3 | voxloom | 按 Run 的 ContextManifest（命名指令块 digest/字节、session 窗口 id 与重叠数、记忆计数、能力 digest、守卫；trace 步 + `run_context_manifests` 表，registry 76） | 已提交 `7a15d11` |
| S2.2 | voxloom | P2 映射：问题按 Run/问题/回复主体绑定（registry 77）；有效上下文视图（session 复用时去重已在 Runtime 内的轮次）；硬门槛测试 | 见下行 `4838905` |
| S3b-1 | voxloom | 群普通事实自动 observation（单成员 Dream 事实、带人类来源的 passive 提案）；`claimed_by` / `verified`（workspace 26）；规则/偏好/权限仍确认；注入方式与失败观察不实现（待用户确认） | 已提交 `dee94ef` |
| S2.5 | runtime | 检查点写入失败 / steer 幂等 / 取消后恢复 / 压缩摘要不满足证据 的测试（无代码改动） | 已提交 runtime `06bce0f3` |
| S2.1 | voxloom | 两项 P2 缺陷：最终注入预算（retrieval 6000/1500 + recall 同限，`render_state`，workspace 25）、过期观察正文清理 | 已提交 `8f8c9a5` |
| S3a-survey | runtime | 通用 profile 分支盘点（只读） | 完成；结论：`requested_mode=general` + `profile_id=general`，workflow 仍按 access_mode 取 implement/plan，新 `completion_contract=general_answer` |
| S3a | runtime | 通用 profile 实现（`requested_mode=general`、`profile_id=general`、`general_answer`；worktree 隔离/build.isolated 子 Run 不开；session-loop 枚举不动） | 已提交 runtime `7f3d4924` |
| S2.2 | voxloom | （见上）问题绑定 + 去重 + 硬门槛测试 | 已提交 `4838905` |
| S3a-host | voxloom | 会话/个人/routine Run 以 `requested_mode=general` 提交（coding-pipeline 任务仍 Build/Plan）；`voxloom.assistant` 1.1.0 去编程残留；真实 Runtime 回归通过 | 已提交 `d6fdb20` |

## 当前状态（2026-10-19 收敛；取代上面各切片的旧"未完成"结论）

| 项 | 代码已提交 | 离线测试 | 硬门槛 | 待用户决定 |
|---|---|---|---|---|
| 文本守卫默认关、installation 配置 | 是 | 是 | — | Aerie 走路线 (a)（见第三程序） |
| `general` 模式 / 通用 pack | 是 | 是 | — | — |
| 同 session 多 Run 并行（D1–D4） | 是（含 M8–M10、M12 修正） | 是 | 顺序/静止/cap 测试通过 | D3 的"进程 8"按设计 §14.4 缩窄范围执行 |
| 群会话合并（shared key、回滚开关） | 是（含 M1、M6 修正） | 是 | 问题归属以 Run asker 为准，绑定失败/重启/无 asker 均验证 | — |
| ContextManifest 组装契约、记忆变化不换 session | 是（含 S1 拆 sender_identity） | 是 | 真实 dispatcher 两成员前缀 digest 一致 | provider request 关联、entry id/revision 等为已知边界 |
| 个人记忆 scope + 私人任务/DM 接线 | 是（含 M2–M5 修正，feature 默认关） | 是 | forget 复活/再学习/跨账号 Dream 均有负向测试 | 是否默认开启 `personal-memory` |
| 自动沉淀内容门控 | 是（含 M7 词表） | 是 | — | — |
| §0.2 自动观察注入 | 存储照常；注入 MEMORY_RETRIEVAL 由 feature `memory-observation-retrieval` 控制，默认关（M11） | 是 | — | **是**：维持默认关 / feature 默认开 / installation 开关（设计 §0.2） |
| §0.2 失败观察口径 | 未实现 | — | — | 是 |
| Runtime `general` 的 worktree 隔离 / `build.isolated` 子 Run / session-loop 枚举 | 未开 | — | — | — |
| `run_lane_released` 事件、steer/client-input 跨 Run 绑定专门测试 | 未做 | — | — | — |

真实模型下的 Aerie pack 质量回归未跑（Codex 评审第二节）；Aerie 走路线 (a) 后仍存在 awaiting_children regex、耗尽终态、事实场景 env 语义三项差异，需 Aerie 侧验收。

## 规则（给子代理）

- 不提交、不推送；只改切片列出的文件范围；不要碰 `docs/superpowers/specs/*` 和他人正在改的文件。
- 测试：voxloom 用 `bun test <files>`；runtime 用 `cd agent-core && bun test <files>`；typecheck 分别为 `bun run typecheck:server`（忽略 agent-core 的两个 TS2307）/`bun run typecheck:console` 与 `cd agent-core && bun run typecheck`。
- 日志/trace 要够排查：身份、路由决策、开关来源、回执；不记 token。
- 遥测与 trace 不记正文、不记摘要/句柄。

## 第二程序（2026-10-18 晚）：同 session 多 Run 并行 → 群会话合并 → 契约/个人记忆

| 切片 | 仓库 | 内容 | 状态 |
|---|---|---|---|
| S3b-2 | voxloom | 自动沉淀按内容门控（`classifyAutoSediment`：权限/规则/个人/敏感 → 待确认），kind 退为次要过滤 | 已提交 `44f35bb` |
| S4-design | docs | 设计 §14 同 session 多 Run 并行；D1–D4 已按推荐拍板 | 完成 |
| S4.1 | runtime | 并发策略 session 属性 + 可运行判定（写车道、同 asker、全局 cap）+ 并行 pump + 事件 | 已提交 runtime `1ddad4b0` |
| S4.2 | runtime | 快照顺序测试、compaction 静止、plan CAS、mission 互斥、`concurrent_runs` 层、隔离不变量、e2e/回放 | 已提交 runtime `4665b6c4` |
| S4.3 | voxloom | 群会话 installation 级合并（`VOXLOOM_GROUP_SESSION_MODE` 回滚开关、session 并发 4、asker 提交、旧 key 问题回退、registry 78）+ 硬门槛验收 | 已提交 `560ec97` |
| S5a | voxloom | ContextManifest → 组装契约：稳定前缀/动态后缀（prefixDigest/suffixDigest，宿主按块组装并校验）；记忆编辑/撤回/过期不再换 session（仅 forget、遗忘条目、绑定纪元、授权 digest） | 已提交 `1f2bdf8` |
| S5c | runtime | memoryPort 合约验证（群 workspace scope / 个人 profile scope；原生 port 不扫密钥不去重，需经 facade） | 已提交 runtime `814ebe92` |
| S5b-1 | voxloom | 个人记忆 store（account × agent）+ 个人治理 + DM 迁移助手（设计 §15） | 已提交 `1590b69` |
| S5b-2a | voxloom | 个人记忆接线（私人任务 / Workbench）：feature `personal-memory` 默认关；仅本人请求与完成结果入库；注入 `personal_memory` 块 | 已提交 `05912ec` |
| S5b-2b | voxloom | 个人记忆接线（DM 会话：绑定账号走个人 store、`记住` 归本人、一次性迁移、Dream 覆盖；普通 Agent 的绑定发送者走私人任务路径） | 已提交 `1d7570d` |

## 第三程序（2026-10-19）：Codex 实现评审修正

评审：`docs/superpowers/specs/2026-10-19-unified-harness-memory-impl-codex-review.md`。全部本地提交，未推送。

| 项 | 仓库 | 处理 | 提交 |
|---|---|---|---|
| M1 / M6 | voxloom | 问题归属 = Run 的 `asker_subject_id`（绑定表只做索引；无 asker 仅旧 per-sender scope 可匹配）；群消息按 primary/alternate 两 key 只读查询未决问题 | `ad5bb7c` |
| M7 | voxloom | 权限/义务词表扩展，Dream 混合来源 → pending；greenfalcon 期望改 pending；后撤回 `先…再` 模式 | `91b500b`、`a484600` |
| M2 | voxloom | 私人任务准入时记录 epoch，完成时 epoch 变化则不学习 | `ef91c3e` |
| M4 / M5 | voxloom | 迁移封存源行 + forget 传播；个人 Dream identity = account × agent + 当前 owner 校验 | `f1af362` |
| M3 | voxloom | 个人 forget 排除应用到 DM 的 installation 副本（inbox id / runtime run id 关联） | `116cfe5` |
| M8–M10 / M12 | runtime | 单一非终态集合；显式 cap 下单 lane 唤醒；plan_conflict 展示即绑定 | `702e3429` |
| M11 | voxloom | feature `memory-observation-retrieval` 默认关 | `db0fada` |
| S1 / S4 | voxloom | `sender_identity` 进后缀；manifest 记录失败 trace；run.started 保留 profile 字段；`run_queued` 进遥测 | `561e724` |
| S2 / S3 / S5 | docs | 设计 §14.4、§0.2 补记；本计划状态收敛 | — |
| aerie (a) | runtime / aerie | `lifecycle_capabilities.text_guards`；Aerie runtime-client 在能力广播时注入五项守卫 | runtime `445b1f87`、aerie `6ce60be2` |
| 基线 | voxloom | `run-events-projection.test.ts` TS2769 | `a484600`、`32e77ba` |
| 知识库群体感（用户追加硬要求） | voxloom | 群绑定知识库的读取不再把答案转私聊（`protectKnowledge{groupAuthorized}`，仅群会话、仅 Agent 绑定的 KB、无法归属则按私有处理）；67→68 迁移 `web_access_enabled=0 → 'off'`，registry 79 修复可证明的 68 前行；只读 Agent 群访客/成员同一只读路径、只用绑定 KB、inherit 联网解析为关、答案回群（`tests/kb-group-experience.test.ts`）。无需新实现 R13 预设（已落地 `7a65fb1`） | `3be99cc` |

### Codex 复审（2026-10-19 午后）剩余项的处理

复审结论「修改后推送」，8 个必修项（全文见 `docs/superpowers/specs/2026-10-19-unified-harness-memory-impl-codex-rereview.md`）：

| # | 项 | 处理 | 提交 |
|---|---|---|---|
| 1 | 群 KB 豁免让个人记忆随答案回群 | 群来源任务不读不写个人记忆（DM/Workbench 照旧）；任务来源记录 conversationKind，旧任务缺 kind 按群处理 | `f9be0ff` |
| 2 | 「查看个人记忆」回执 forget 后仍入上下文 | workspace 27：`memory_disclosures` + `forget_disclosure_exclusions`，个人行删除后排除仍有效 | `44a9dcc` |
| 3 | 迁移跨库中断 / 并发 forget | 先封存（封存行即日志）→ 导入 → 双向对账 forget；DM 每次打开都修复未完成迁移 | `44a9dcc` |
| 4 | M1 绑定覆盖 Run 权威 | owner = Run asker；绑定冲突记 `binding_conflict`；无 asker 只认旧 per-sender key | `48c1d7e` |
| 5 | M10 waiter/timer 关闭后访问旧库 | quiesce 清理 timer/waiter，回调校验当前实例 | runtime `cc9ec9db` |
| 6 | M11 显式 recall 跟着开关 | 显式 recall 与运维搜索 `unconfirmed: "include"`，只有自动注入跟开关 | `835b316` |
| 7 | M7 `you can` 误拒 | 去掉裸情态词，保留"动作授权"模式 | `835b316` |
| 8 | S4 真实事件链路 | Runtime `run.started` 带 domain/execution_mode/approval_mode/text_guards，`run_queued` 进公共 run stream；VoxLoom 真实 Runtime 测试验证 | runtime `cc9ec9db`、`48c1d7e` |

第二次 Codex 复审（`docs/superpowers/specs/2026-10-19-unified-harness-memory-impl-codex-rereview2.md`）：1、3、4、5、6、8 成立；剩余项已处理——升级前（workspace 26）回执在 forget 擦除前转存排除、`PersonalMemoryManager.close` 注销转发 hook；M7 改为 fail-closed（`you can/may`、`你可以` 除非紧跟查找/查看/联系类导航动词，一律视为授权）；设计 §14.4 / §15.1 同步（群来源任务不读不写个人记忆、workspace 27）。

第三次 Codex 复审（`…-codex-rereview3.md`）：P1 升级前回执、hook 注销、S5 成立；M7 中文导航例外漏判已收紧（地点须以 里/中/上/内 结尾、不含动作或断句，整句不得再出现动作动词；英文同理），用户决定不再启动复审。

### 第二程序剩余 / 偏离
- 个人记忆：`personal-memory` feature 默认关；DM 路径只覆盖只读 Agent（普通 Agent 的绑定发送者走私人任务，已有个人记忆）；DM 的 installation 副本按个人 store 的排除过滤（`116cfe5`，派生回执见第三程序复审项）；`dynamic-service.ts` 的“群档案”措辞未改；`personal_memory.propose` 工具未加；私人任务里的 `记住` 无命令入口。
- 并行 Run：worktree 隔离 / `build.isolated` 子 Run / session-loop 枚举未开；`run_lane_released` 事件未加；steer/client-input 跨 Run 绑定与 artifact 句柄按 run 的隔离未写专门测试（S4.2 E 部分）。
- §0.2：自动观察注入已由 feature `memory-observation-retrieval` 默认关（M11，待用户拍板三选一）；失败观察口径仍未实现。
