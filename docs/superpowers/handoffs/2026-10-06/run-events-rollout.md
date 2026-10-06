# Run Events 灰度上线手记（Task 15）

## 开关

- 名称：`personalRunEventStreaming`
- 位置：`settings.json` 字段，schema 与写入见 `src/config/settings.ts`（`settingsSchema` / `writeSettings`），默认 `false`。
- 读取落点：
  - `src/accounts/personal-tools/channel-coordinator.ts` 的 `#modeFor`：读取器返回 `false` 时新任务的投递模式直接短路为 `legacy`，不写流记录；开启条件 = 开关 on 且 Task 10 的 `chooseDeliveryMode` 判定通过（verdict、连接模板、producer 三者齐备）。
  - `src/app.ts` 的 `StreamDeliveryPump` 装配处：开关 off 时不创建流式泵与缓存同步端口，流式版本不会发往钉钉卡片。
- 开关在进程启动时读取一次，改开关后需重启生效。

## E0 verdict

- 灰度准入 verdict 文件：`docs/superpowers/handoffs/2026-10-06/e0-dingtalk-task-card-verdict.json`（`src/app.ts` 启动时读取，`src/accounts/personal-tools/run-events/e0-verdict.ts` 解析；缺失时 `chooseDeliveryMode` 恒为 `legacy`）。
- 该文件按 Task 1 约定保持未跟踪：本地由 `scripts/e0-dingtalk-task-card-gate.ts` 离线产出 stub（能力全 false，等价默认拒绝）；人工按 gate 脚本联网验证通过后，改写同一路径再灰度。

## 当前限制

- `src/admin/console-server.ts` 构造 `ChannelTaskCoordinator` 尚未传入 streaming 端口与 `personalRunEventStreaming` 读取器：flag on 时生产仍不会进入 streaming（flag off 的 legacy 短路不受影响）。该装配属下一 stage 工作，灰度步骤在其完成前不可执行。

## 灰度步骤

1. 单连接开启：仅在一个钉钉连接的部署上把 `personalRunEventStreaming` 置 `true` 并重启。
2. 观察轨迹：任务 trace 中应出现 `channel.stream_mode_pending`（仅异常时）、`channel.delivery_queued` 且 `detail.mode = "streaming"`、`read_seq_from/read_seq_to` 区间连续；流式泵侧观察 `channel.stream_*` 轨迹步与卡片更新频率（受 verdict 的 `minUpdateIntervalMs` 节流）。
3. 全量：单连接观察一个完整工作日无回退事件后，其余部署逐一开启。

## 回退

- 关开关（`personalRunEventStreaming = false`）并重启即回 legacy：新任务走现有 outbox 投递；已在流式模式下的在途任务重启后按 legacy 出口补发终态消息。
- 流记录（ledger stream record）与事件日志保留不删，仅停止写入新版本，便于事后核对 readSeq 区间。
