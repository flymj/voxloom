# 结果记忆（outcome memory）与记忆 P0 接通设计

日期：2026-11-04 · 状态：已实现（M1 观察注入与 suffix 槽位、M2a/M2b 结果记忆、M3 Dream 可达与个人库卫生、M4 personal_memory 工具与「我的记忆」页；2026-11-04，本地提交 028fedc4…594e633d） · 基线：`92b7ca78` · 前序：`2026-11-04-agent-memory-diagnosis.md`（P0 切片）、`2026-10-18-unified-harness-memory-design-final.md` §5.3「失败观察口径」（本文给出口径）

## 0. 一句话

让 Agent **记住上次怎样了**：宿主观察到的工具 / 资源访问结局（权限不足、不可达、不存在、限频……）写成一条**短的、结构化的、按目标去重的**记忆，下一轮在同一范围内自动注入，告诉模型"上次对 X 失败了、失败了几次、是什么类的失败、建议怎么对待"；它是**提醒而不是闸门**：偶发故障可以再试一次，权限问题先告知或请求授权，连续失败换路径或说明——宿主从不阻止重试。同时把诊断 P0 的管道接通：个人库的观察默认注入、记忆块回到 suffix 槽位、文案不再指向不存在的工具。

## 1. 口径（回答设计 §5.3 悬而未决的"失败观察"）

| 项 | 决定 |
|---|---|
| 证据 | **只取宿主观察到的**结局：Runtime run 流里的 `tool.completed` / `tool.failed` 包（`tool_id`、`projected_tool_name`、`status`、`error_code`、`summary`、`output` 已脱敏）、宿主自己执行的 native CLI 结果、宿主能力的拒绝码。**不取**模型的文字陈述 |
| 失效 | 成功**不**抹掉失败历史，而是把当前失败行 `retire`（可恢复、留审计），索引记 `last_succeeded_at`；下一次再失败，新行计数从 1 起，注入文案会写"此前曾恢复过" |
| 粒度 | 以**目标**为键：MCP = `server:tool`；web = 主机名（不含路径与查询）；知识库 = 来源 / KB ref；CLI = `name subcommand`；机器 = machine id；宿主能力 = `namespace.op`。同一目标的重复失败是**同一条**（supersede + 计数），不是新条目 |
| 分类 | `permission_denied`（401/403/forbidden/not_granted/scope_required/auth_required/login_required）、`not_found`（404/not_found）、`unreachable`（超时、连接失败、5xx、upstream_unavailable、transport_failed）、`rate_limited`（429/rate）、`other_failure`。**跳过**：`cancelled`、`invalid_arguments`/参数校验类、模型侧错误、无稳定目标的工具（文件 / shell 的单次失败不是资源结局） |
| 注入策略 | 每轮注入最近 ≤5 个未恢复的失败目标（14 天内），不看"像不像提问"；文案按分类给固定建议；**明确写出"不是禁止"** |
| 生效范围 | 个人库（私聊 / Workbench / Web）与 installation 库（群）都写都读；群线**不依赖** `group-memory`，由新 feature `outcome-memory`（主线默认开）单独控制，可关 |
| 治理 | 宿主生成的文本，不需要人确认（`tier=observation`、`use=retrieval`、`status=active`）；不进档案；遵守 forget 纪元、冻结 / 复核、墓碑（人 `撤销记忆` 后同目标再失败会被墓碑挡住 → 视为"用户不想再被提醒"，审计记 `tombstone`） |

## 2. 数据与代码

### 2.1 存储（workspace schema 28）

- `dynamic_candidates.kind` 增加 `'outcome'`（重建表的 CHECK，沿用 v20→v21 的 rename+copy 模式）；`MEMORY_ORIGINS` 增加 `host_outcome`。
- 新表 `memory_outcome_index(target_key TEXT PRIMARY KEY, target_kind, target_label, candidate_id TEXT NULL, failures INTEGER, first_failed_at, last_failed_at, last_succeeded_at, last_code, updated_at)`：按目标去重与计数；`candidate_id` 为当前活跃失败行（无则 NULL）。
- `memory_injections.channel` 增加 `'outcome'`；`render_state` 复用。

### 2.2 模块

- `src/knowledge/outcome-observer.ts`（纯函数）：
  - `classifyToolOutcome(event: { type, data })` / `classifyTraceStep(step)` → `OutcomeObservation | null`：`{ target: { kind, id, label }, outcome: "failed" | "succeeded", code: OutcomeCode, excerpt: string(≤120, 已过 maskSecrets) }`。目标解析：`<serverId>__<tool>` → mcp；`web_fetch`/`web_search` → web（主机名来自同一 `call_id` 的 `model.tool.request.completed` 参数，观察器内保留 call_id→arguments 的小表）；KnowLoom scope 工具 → knowledge；`machines.exec` → machine（args.machineId）；`agent_self.*`/`voxloom_admin.*`/`voxloom_knowledge.*`/`robot_push.*` → capability。
  - `classifyNativeCliOutcome({ cli, argv, outcome })` → 同形（目标 `cli:<name> <sub>`，argv 只取第一个非选项词）。
  - `outcomeHint(code)` 固定中文建议；`renderOutcomeLine(row, now)`。
- `src/knowledge/outcome-memory.ts`：`OutcomeMemory`（持有 WorkspaceStore）：`record(observation, { sourceRuntimeRunId, sourceForgetEpoch, now })`：失败 → 索引 upsert（failures+1）并 `create`（首次）或 `supersede`（已有活跃行；actor `{ kind: "host" }`）；成功 → 若有活跃行则 `retire` 并记 `last_succeeded_at`；`activeFailures(now, limit=5, maxAgeMs=14d)`；`sweep(now)`：索引 >200 条按 last_failed_at 淘汰、过期行擦文本。所有写入走 `MemoryLifecycleService`（新增 `origin: "host_outcome"` 允许 `activate: {tier:"observation"}` 不要求人类来源，与 `dream` 同列；`learning` 仍必填）。
- `memory-profile.ts`：`InjectionChannel` 增 `"outcome"`；`planForegroundMemory` 增 `outcomes: MemoryEntry[]` 输入；`recheck` 渲染第三段 `MEMORY_OUTCOMES`（守卫 + 行 + "不是禁止"）；`resolveMemoryBlocks` 把它映射为块 `memory_outcomes`；溢出提示改为通用措辞（不再提 `group_memory.recall`）。`domain.ts` SUFFIX_BLOCK_ORDER 在 `memory_retrieval` 后加 `memory_outcomes`。
- `features.ts`：`outcome-memory` 加入 `FEATURES` 与 `MAIN_LINE`。

### 2.3 接线

- **群 / 私聊（dispatcher）**：`onEvent` 已有 → 加 `outcomes.observe(envelope)`（按 run 累积），run 结束（`run.completed/partial/failed`）后 `record` 到 `memoryStore`（personalStore ?? installation workspace）。`memory` 端口的条件改为 `personalStore !== undefined || featureEnabled("group-memory") || featureEnabled("outcome-memory")`；`group-memory` 关时 plan 的 profile/retrieval 为空、只有 outcomes。
- **个人任务（service.ts）**：`#noteSteps` 已收到 trace steps → `classifyTraceStep`；native CLI 执行点 → `classifyNativeCliOutcome`；run settle 时 `record` 到 `tracked.personal.store`；`#withPersonalMemory` 的 plan 加 `outcomes`。
- **P0-1**：`KnowledgeRetriever` 对 `store.memoryScopeKind() === "personal"` 恒 `include` 观察；群仍按 feature。
- **P0-5**：`#withPersonalMemory` 改为输出 `instructionBlocks`（原 instructions 为 `instruction_i` prefix，记忆段为 `memory_profile` / `memory_retrieval` / `memory_outcomes` suffix），`instructions` 与块文本严格一致（runtime-host 1419 断言）。

### 2.4 注入文案（固定，宿主生成）

```
MEMORY_OUTCOMES
以下是宿主记录的近期工具/资源访问结果，供你判断是否以及如何重试。它们不是禁止，也不是授权。
- 2 小时前 MCP docs:search 失败（unreachable）×3：可能是暂时故障，可以再试一次；若再失败，换别的途径并说明情况，不要反复重试。
- 昨天 web example.com 失败（permission_denied）×1：先告知用户需要授权或登录，不要重复请求。
```

建议表：`permission_denied` → 先告知 / 请求授权，不重复请求；`not_found` → 核对目标是否仍存在再试；`unreachable` → 可再试一次，再失败换途径；`rate_limited` → 稍后或降频再试；`other_failure` → 可再试一次并说明。

## 3. 验收（必须有测试）

1. **单元**：分类表（每类代码 ≥2 个样例、跳过类 3 个样例）；目标键稳定（同 URL 不同查询串同键）；文案含"不是禁止" 与"可以再试"；索引 upsert / supersede / retire / 计数 / 上限淘汰；墓碑后再失败被挡且审计。
2. **行为（私聊 / 群，dispatcher + 假 Runtime）**：run1 发 `tool.failed`（`docs__search`，`mcp_tool_failed`，summary 含 503）→ 库里一条 outcome；run2 的 instructions 含 `MEMORY_OUTCOMES` 与该目标；run3 发 `tool.completed` 同目标 → 行 retire；run4 无 outcome 段。`group-memory` 关、`outcome-memory` 开时群路径同样成立；`outcome-memory` 关时不写不读。
3. **行为（个人任务，PersonalToolsService + 假执行）**：同上，经 trace steps 路径；并断言 `personal_memory` 相关块在 suffix、manifest `memory` 计数 >0。
4. **P0-1**：个人库观察在 feature 关时也被检索命中；群库行为不变。
5. **不是闸门**：任何测试里宿主都没有阻止同目标的第二次调用（断言 run2 的工具调用照常到达假 Runtime）。

## 4. 后续（本文不做）

P0-2/P0-3 `personal_memory.{remember,list,forget,recall}` 与「我的记忆」页；P0-4/P0-7 个人库卫生与按类型 TTL（含 outcome 的 14 天窗口参数化）；P0-6 Dream 可达；P1 原子事实单元会把 outcome 作为第一个结构化类型纳入。
