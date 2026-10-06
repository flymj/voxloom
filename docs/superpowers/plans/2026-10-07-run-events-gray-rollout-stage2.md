# Run Events 灰度就绪 Stage 2 计划

日期：2026-10-07
前置：`docs/superpowers/plans/2026-10-06-agent-run-event-stream.md`（Task 1-15 已全部提交）与
`docs/superpowers/handoffs/2026-10-06/run-events-rollout.md`。

## 背景与实证现状

- 流式泵装配已存在：`src/app.ts` 在 `personalRunEventStreaming` 开启时构造
  `StreamDeliveryPump` 与缓存同步端口（app.ts:976-1010），失败路径有 trace
  （`channel.stream_fallback_*`）、ledger settle（errorCode）、quarantine 与 legacy 回退。
- 缺口实证：`src/admin/console-server.ts:619-630` 构造 `ChannelTaskCoordinator` 未传
  `streaming` 端口与 `personalRunEventStreaming` 读取器，故生产环境 `#modeFor`
  （channel-coordinator.ts:269-281）恒落 legacy，flag on 也不进入 streaming。
- `channel-cli` 的 intake 报告不含 stream 记录状态，灰度观察缺少运维入口。

## 任务

### S2-T1 coordinator streaming 端口生产接线

- `src/accounts/personal-tools/service.ts` 新增只读访问器：
  - `taskEventSink(taskId)`：当前 run round 的 `ParentEventSink`，无则 null；
  - `taskProducerDrained(taskId)`：round producer 无未确认批次（无 round 视为 true）；
  - `producesRunEvents`：执行接线存在（`#execution !== null`）。
- 新模块 `src/admin/channel-streaming-ports.ts` 导出 `createChannelStreamingPorts`：
  - `modeInput`：verdict 用 `loadTaskCardVerdict(verdictPath)`；`connectionTemplateConfigured`
    用 `registry.getConnection(intake.connectionId)` + `effectiveCodingCardTemplateId`；
    `producerSupported` 用 `service.producesRunEvents`。
  - `sink` / `readPage` / `producerDrained` 委托 service 与 `service.runEventLog`。
- `console-server.ts` coordinator 构造处传入 `personalRunEventStreaming` 读取器
  （`readSettings(options.paths).personalRunEventStreaming`）与上述端口。
- 测试 `tests/channel-streaming-ports.test.ts`：verdict 缺失 / 模板缺失 / 无执行接线
  三者各自落 legacy；齐备时 streaming；sink/readPage/producerDrained 委托正确。
- 验收：`bun test tests/channel-streaming-ports.test.ts tests/run-events-mode.test.ts`
  与 `bun run typecheck`（若存在）通过。

### S2-T2 channel-cli stream 观察行

- intake 报告每条 delivery 之外追加 stream 行：mode、createState、target/acked/terminal 版本与
  degraded（stream_record 不存失败码，失败码见 trace 的 `channel.stream_*` 步）。
- 测试覆盖有/无 stream 记录两种输出。

### S2-T3 灰度 runbook 收敛

- 更新 `docs/superpowers/handoffs/2026-10-06/run-events-rollout.md`：
  - 观察清单加入 `voxloom channel` CLI stream 行与 trace kind 列表；
  - verdict 改写步骤（人工联网 gate → 改写同路径文件 → 重启）；
  - 回退步骤维持 flag off，补充"在途 streaming 任务重启后按 legacy 补终态"的核对点。

### S2-T4（人工，仓库外）

- 按 `scripts/e0-dingtalk-task-card-gate.ts` 联网验证并改写 verdict；单连接开 flag 观察
  一个工作日。本计划不含代码工作，仅在 runbook 留检查单。

## 评审约定

沿用 stage 1：每个代码任务实现后派只读评审子代理，request changes 项修复复验后提交；
文档任务直接提交。
