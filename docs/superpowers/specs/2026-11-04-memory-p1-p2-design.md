# 记忆 P1 / P2 实现设计

日期：2026-11-04 · 状态：已实现（P2-2 为只读适配器，未接入 RuntimeHost；2026-11-04） · 基线：`8d9f8b15`（Origin main），Runtime `9eb1726e` · 前序：`2026-11-04-agent-memory-diagnosis.md`（P1/P2 表、§5 决策）、`2026-11-04-outcome-memory-and-memory-p0-design.md`

## 0. 已拍板（steer `/workspace/steers/2026-11-04-voxloom-memory-p1-p2.md`）

1. 自动观察注入：个人恒开，群按 installation / feature。
2. 存活：观察 90 天 + 注入 / 读取续期；pending 30 天。
3. 原子事实单元只改个人线；群线本轮不换结构。
4. person scope 要做：默认仍 person×agent；跨 Agent 只允许 `preference` 与身份类 `fact`。
5. 群记忆默认最小形态 = 档案 + `记住`；observer、Dream 关；收掉"全套但默认关"的半吊子面。
6. 向量召回本轮不做：词法 + recency + use_count；KnowLoom 向量只留接口注释。
7. 失败类记忆只做软策略（提醒 / 降级 / 换路径），绝不硬阻断重试（P0 已落地，本轮不得退化）。

## 1. Runtime 复用（`9eb1726e`，深导入 `node_modules/@aerie/agent-core/src/...`，与 `src/main.ts` 同模式）

| 用途 | Runtime 纯函数 |
|---|---|
| 写入前密钥扫描（P1-5） | `memory-port/secret-scan.ts` `scanForSecrets` |
| 中文 / 拉丁分词与停用（P1-3） | `lexical-search.ts` `lexicalIndexTokens`、`lexicalQueryTokens`、`hanBigrams`、`HAN_STOP_TOKENS`、`SEARCH_STOP_WORDS` |
| 打分形状（P1-3） | `memory-port/memory-fts.ts` `ftsScore` 的权重思想（recency `exp(-age/90d)`、confidence）；VoxLoom 词项索引不换 FTS5（避免 workspace 库迁移风险），在 IDF 和上叠加 recency 与 use_count |
| 近重复聚类与合并（P1-2） | `memory-port/consolidation.ts` `clusterLiveRecords`、`memory-port/duplicates.ts` `contentSimilarity`、`rpc-server/memory-consolidate.ts` `consolidationMessages` / `parseConsolidationAnswer` |
| memoryPort 接口（P2-2） | `memory-port/types.ts` `MemoryPort`、`./memory-port/conformance`（包导出） |

不改 Runtime 仓。agent-core 自带的 capture / consolidation / review 在 `memoryTools:"disabled"` 下关闭，且注入端口没有 admin；启用会给 Run 按 Runtime 身份键的原生记忆工具，绕开 VoxLoom 的 owner×agent 治理——本轮不启用（§7 P2-2）。

## 2. P1-4 · 先立尺子

- `docs/verification/2026-09-28-memory-eval-protocol.md` 冻结：填上模型（Agent / memory 模型 = 平台默认共享模型）、thinkingEffort `auto`、样本 3、调用预算、Δ₁ / Δ₂、打断上限（每任务 ≤1 次确认提示）、额外 token 上限（≤15%），状态"已冻结（2026-11-04）"；离线判定以夹具断言为准，真实模型跑分留作人工复核项。
- `tests/memory-eval.test.ts`：MEM-02/03/05/10 从 todo 变成实测（M2 已在主线），MEM-09 用冻结后的打断上限；新增个人线夹具 `tests/memory-eval/fixtures/personal-*.json`（≥10：偏好、身份、过程、失败结果、矛盾更新、遗忘、跨 Agent 偏好、群来源不泄漏、敏感只本人、密钥拒收），由同一 runner 驱动。
- 指标 `src/knowledge/memory-metrics.ts`：按库计算（不新增遥测管线）：active / pending / observation / outcome 数、近 7 天新增、近 7 天注入次数与被注入的不同条目数、`use_count` 前 5、过期 / 淘汰数、👍/👎（群）；REST `GET /api/auth/v1/personal-memory/:agentId/metrics`、控制工具 `memory_metrics`；「我的记忆」页顶部一行指标。trace 步骤 `memory.personal.injected` 已有，补 `memory.extract.*`。

## 3. P1-1 · 原子事实（个人线）

- workspace schema 29：`dynamic_candidates` 增 `fact_type`（`fact|preference|procedure|episode|decision`，NULL=旧行）、`subject`、`valid_from`、`valid_until`、`confidence`（0..1）、`sensitive`（0/1）、`use_count`、`last_used_at`、`statement_digest`。旧行不迁移。
- 抽取：每次个人运行**完成**后，宿主用便宜模型（`memoryModelId ?? Agent 模型`，经控制台进程的 `completePrompt`，无工具、无会话）对「本轮用户消息 + 最终回答」抽取 ≤3 条 `{type, statement(≤200 字), subject, valid_until?, confidence}`；JSON schema 校验；宿主再过内容门（权限 / 规则 / 密钥），通过的以 `origin: "extractor"`、`tier: observation` 写入；同 statement 的规范化摘要已存在则续期并 `use_count` 不变（不重复）。
- 失败结果仍由 P0 结果记忆负责（host 观察），抽取器不写失败事实。
- 旧"问题 + 回答"转写块降级为 `fact_type: episode`：只在抽取不可用（无模型 / 超时 / 解析失败）时作为兜底写入，且不进每轮小预算检索（只在提问放大检索里出现）。
- 群线、群 observer 不变。

## 4. P1-3 · 检索

- 每轮都检索：小预算（≤3 条、≤1200 字）；`isKnowledgeQuestion` 命中时放大到 6 条 / 6000 字。
- 打分：`IDF 和 × tier 权重 + 0.5·exp(-age/90d) + 0.3·ln(1+use_count) + 0.3·confidence`；episode 在小预算里排除。
- 分词：查询与索引改用 Runtime `lexicalIndexTokens` / `lexicalQueryTokens`（Han bigram + 停用）并保留现有标识符切分；附带一个小的中文常用词表（`src/knowledge/zh-lexicon.ts`，≤2k 词，用于整词命中加权）。索引变化需要一次性重建 `dynamic_terms`（schema 29 迁移里执行）。
- 注入 bind 时 `use_count += 1`、`last_used_at = now`（与 P0-7 续期同一处）。
- `// TODO(vector)`：KnowLoom 向量第二路的接口位置注释，不接线。

## 5. P1-2 · Dream 整合

- 个人 Dream 在抽取阶段后加整合段：对 active 原子事实用 `clusterLiveRecords`（Jaccard ≥0.6）聚类，每次最多 3 簇，每簇调用一次模型（`consolidationMessages` / `parseConsolidationAnswer`），结果为合并事实时：创建合并条目（`origin: dream`、继承最高 confidence、`use_count` 求和），旧条目 `superseded`；矛盾时新条目胜出、旧条目 superseded 并记 `valid_until`。人确认过的 profile 条目不被自动合并（只提示）。
- 日上限沿用 6 chunk；整合段另计 ≤3 次模型调用。

## 6. P1-5 · 密钥与敏感

- `MemoryLifecycleService.create` / `supersede` / edit：`scanForSecrets(title+content)` 命中 → 拒收（`secret_detected`，审计不含原文）；人工 `记住` 收到"内容像密钥，未保存"的回复；抽取器结果直接丢弃。
- 敏感：个人治理下原 `SENSITIVE` 词表命中 → 存但 `sensitive=1`；注入只在**本人私聊或 Workbench 本人运行**（个人记忆本来只在这里注入）；跨 Agent 的 person 层从不收敏感条目；MCP 发布入口 / 委托 / 群来源运行不注入（已有）；「我的记忆」页标注。

## 7. P2

- **P2-1 MemoryService**：`src/memory/memory-service.ts` 统一 scope（`installation` / `personal`（account×agent）/ `person`（account））：`open(scope)`、`plan(scopes, query, budget)`、`remember / retire / restore / forget / list / metrics`；个人记忆服务、个人任务注入、dispatcher DM 注入改用它。群矩阵仍在 lifecycle 内（scope 策略），本轮不重写群路径。
- **P2-2 memoryPort**：`src/memory/voxloom-memory-port.ts` 实现 Runtime `MemoryPort`（只读 search / get；write / forget 返回 unsupported），scope 映射 `profile{principalId: accountId, profileId: agentId}` → personal、`principal{principalId}` → person；用 `./memory-port/conformance` 跑合约测试。**不接入 RuntimeHost**（理由 §1）；接线留作 Runtime 侧支持宿主治理后的后续。
- **P2-3 person scope**：每账号一个 person 库（`personal-memory/<account>/_person/`）；只收 `fact_type ∈ {preference}` 或身份类 `fact`（subject = 本人、受词表约束的身份属性：称呼、语言、时区、角色、所在团队），非敏感；抽取与 `remember` 按类型路由；注入时合并 person 层与 agent 层（agent 层优先，person 层预算 ≤600 字）；遗忘按条目所在层。
- **P2-4 过程→技能**：Dream 发现 ≥3 条聚类后的 `procedure` 事实 → 生成 skill 候选（SKILL.md 草稿，宿主模板 + 模型润色，审计）存 `memory_skill_candidates`；「我的记忆」页 / 控制工具 `promote_procedure_skill` 由本人确认后装入账号技能库（`SkillLibrary.install`），不自动启用到任何 Agent。
- **P2-5 群记忆最小默认**：新主线 feature `group-memory-basic`：installation 档案注入 + `记住` / `查看群记忆` / `撤销` 命令 + Console 群档案只读视图；`group-memory`（observer、Dream、`group_memory` 工具、候选、👍/👎、CLI 全套）仍为可选；文档与 Console 不再展示关闭态的全套入口。

## 8. 切片

S1 P1-4 ‖ S2 P1-1+P1-5 → S3a P1-3 ‖ S3b P1-2 → S4 P2-1+P2-3 → S5 P2-2+P2-4 ‖ S6 P2-5 → 收口（诊断文档状态、真实执行器 e2e、编译）。每片一个提交，本地 `main`，不推送。
