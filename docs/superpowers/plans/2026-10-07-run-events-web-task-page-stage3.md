# Run Events 网页任务页 Stage 3 计划（E4）

日期：2026-10-07
前置：stage 1 `docs/superpowers/plans/2026-10-06-agent-run-event-stream.md`（Task 1-15 已提交，含 T7 分页读取契约）、
stage 2 `docs/superpowers/plans/2026-10-07-run-events-gray-rollout-stage2.md`（S2-T1..T3 已提交）、
spec `docs/superpowers/specs/2026-10-06-agent-run-event-stream-evaluation.md:156`（E4 切片）。
stage 1 计划附录 B 将"网页任务页流式（E4）"列为后置项，本计划即该后置片。

## 背景与实证现状

- 读取契约已存在：`GET /api/auth/v1/personal-tasks/:id/events?after=&limit=`
  （`src/accounts/personal-tools/http.ts:110,144,284-307`），返回 `{ events, next }`；
  `events` 为 `LoggedEvent[]`（`readSeq/source/event/at`，事件种类见
  `src/accounts/personal-tools/run-events/model.ts:13-21`：status / stage / body.start /
  body.delta / body.reset / body.commit / question / terminal）。
  403 `events_forbidden`（非 owner 或授权失效）；410 `events_expired`（页被淘汰；
  空日志且非终态且 after=0 时 200 空页）。读取只查 owner 与 approvalActive，
  不查灰度开关与投递模式，故 flag off / legacy 投递下网页仍可读事件流。
- Console 客户端已有 follow 面板先例：`features/personal-tasks/trace.ts` 的
  `TraceLoader` / `loadTrace`（cursor 续读、页上限 12）与 `tracePanel`
  （alive 守卫、followMs 轮询、终态步停止）；客户端测试位于 `tests/console-client/`。
- 缺口：详情页 `features/personal-tasks/detail.ts` 的 running/queued 卡片只有静态文案，
  无流式阶段与正文；E4 的"分页拉取驱动的流式正文与阶段；断线按序号续上"未实现。

## 任务

### S3-T1 事件流 fold 与 follow 纯核心

- 新模块 `src/admin/console/client/features/personal-tasks/event-stream.ts`，客户端自有视图类型（不 import 服务端模块，仿 trace.ts）：
  - `EventLoader = (after: number) => Promise<{ events: LoggedEventView[]; next: number | null }>`；
    `LoggedEventView = { readSeq: number; event: UserRunEventView; at: number }`，事件视图为服务端 kinds 的结构子集。
  - `StreamViewState { status: string | null; stageText: string | null; committed: string[]; candidate: string | null; question: string | null; terminal: { code: string; resultText: string | null } | null; cursor: number }`。
  - `foldEvent(state, logged)` 纯函数：status→status；stage→stageText（客户端本地文案表，与 `STAGE_TEXT` 同文案）；
    body.start 开新候选、body.delta 追加同 outputId 候选、body.reset 清候选、body.commit 追加 committed 段落并清同 outputId 候选；
    question→question；terminal→terminal，`resultText` 取 `resultOutputId` 对应 committed 文本（无则 null）；
    cursor 取 max(readSeq)，readSeq <= cursor 的重复/乱序事件跳过。
  - `foldPage(state, events)` 顺序 fold。
  - `followEventStream(load, options { state?, alive(), onState(s), followMs?, onPageError?(kind) })`：
    自 cursor 循环拉页（单次 refresh 页上限 12，仿 loadTrace）；遇 terminal 事件停止 follow；
    loader 以 403/410 拒绝 → `onPageError("forbidden"|"expired")` 并停止；其他拒绝 → `onPageError("failed")` 并停止；
    成功且无 terminal 且 alive 时按 followMs（默认 2500）调度下一次；返回 `{ stop() }`。
    断线续读 = cursor 保存在 state，重试/重建面板自 cursor 继续，不从头重拉。
- 测试 `tests/console-client/personal-task-event-stream.test.ts`：
  八种事件 fold、reset 后候选清空、terminal resultText 取值、重复/乱序 readSeq 跳过、
  多页续读（next 与 cursor）、terminal 停止、410/403/瞬态错误三类 onPageError 且停止、alive false 不调度。
- 验收：`bun test tests/console-client/personal-task-event-stream.test.ts` 与 `bun run typecheck` 通过。

### S3-T2 详情页流式面板接线

- 新文件 `src/admin/console/client/features/personal-tasks/stream-view.ts` 导出
  `streamPanel(load, options { live, alive(), followMs?, onTerminal?() })`：
  节点仿 trace panel（`section.process-section stream-panel`）：状态行（尚未读取/跟随中/读取失败/已过期文案）、
  阶段行、committed 段落（`p.stream-committed`）、候选段（`p.stream-candidate`，aria-live=polite）、question 提示、终态行。
- `detail.ts`：live 状态（queued/running/waiting_*）挂载 streamPanel 取代现有静态 running 卡片文案区；
  loader 仿 `TraceLoader` 接线处经 `core/api.ts` 认证 fetch 调 events 路由；
  响应经本任务新增的 `eventPage(value)` 严格解析器（仿 `trace.ts` 的 `tracePage`）校验形状后再交给 fold，接线不直信响应；
  terminal 到达经 `onTerminal` 回调触发详情一次重读（复用现有重读机制）。
- 测试 `tests/console-client/personal-task-stream-panel.test.ts`：脚本 loader 吐页，
  断言阶段行更新、候选追加、reset 后 committed 渲染、terminal 冻结面板与终态行、410 显示淘汰文案、非 live 任务不挂面板。
- 验收：上述测试与 `bun run typecheck` 通过。

### S3-T3 契约与 runbook 文档

- `docs/superpowers/handoffs/2026-10-06/run-events-rollout.md` 增"Console 接口契约（E4）"节：
  路由与 query 规范形、页形状、403/410 语义、客户端 follow 规则（cursor 续读、页上限、terminal 停止、重试入口）、
  面板文案清单；注明事件读取不依赖灰度开关与投递模式。
- 文档任务直接提交。

## 评审约定

沿用 stage 1/2：每个代码任务实现后派只读评审子代理，request changes 项修复复验后提交；文档任务直接提交。
若当前 run 权限不允许派子代理，由 host 按同一检查单直接评审，verdict 记入任务板。

## 验收汇总

- 新增测试全绿；`bun run typecheck` 绿；全量套件相对既存失败基线无回归。
