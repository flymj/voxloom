# Zen request profile 实施与验证

日期：2026-10-11。

后续已继续追踪全量失败并修复可复现问题，最新因果证据和重跑结果见 [全量测试根因记录](2026-10-11-full-suite-root-causes.md)。最新 VoxLoom 全量已完整结束，为 8,193 pass / 88 fail / 1 error；编译通过，但最终 compiled smoke 的启动仍受 Endpoint Security 拒绝执行阻塞，不能记为验证全绿。下文保留首次验证现场，不能替代最新结果。

## 已实现

- Runtime 新增可选 `request_profile: "standard" | "opencode-zen"`。缺省从原始 provider URL 推断；显式值优先；非法值拒绝，写入前校验。连接覆盖仍只包含地址和凭证。
- gateway、工具 aliases、无工具 stub、协议 probe 与 discovery 使用同一有效 profile。
- VoxLoom 共享配置脱敏前解析 profile，私有配置遵循所有者显式值；下发至 Executor 的 provider 元数据。共享 catalog 明确保存已知 `api_format`，迁移保留旧请求设置。
- relay 与 Console proxy 保留 Zen UA/session；代理校验当前 profile，过期共享请求和私有 grant 返回 `model_request_profile_mismatch`。
- Executor link protocol 提升为 2。Console 与 Executor 需要一起升级。Aerie 原有不传字段的配置无需修改。

## 通过的检查

| 检查 | 结果 |
| --- | --- |
| 两仓 `bun install --frozen-lockfile` | 通过，无锁文件修改 |
| Runtime typecheck；VoxLoom 干净验证快照 typecheck | 通过；VoxLoom 当前工作区的并行修改限制见下文 |
| Runtime 最终针对性测试，8 个文件 | 150 passed，648 assertions |
| Runtime Aerie contracts | 16 capabilities / 70 RPC methods，全部匹配 |
| VoxLoom 配置下发、协议、实际 Executor 私有模型测试 | 170 个相关用例通过；首次 recorder fixture 修正后对应 suite 重跑通过 |
| 最终代理、完整链与正常依赖链接的启动测试 | 35 passed，274 assertions |
| 最后独立复核私有 Executor 路由文件 | 52 passed，944 assertions |
| 独立审查 | 修正 catalog 格式迁移丢失旧请求设置的问题；复审无剩余发现 |
| 编译与 compiled smoke | 在干净临时快照通过；包含 Runtime 深度检查、重启恢复、Console 操作 |

完整链测试使用真实 Runtime、relay、Console proxy，仅替换最外层上游传输，未访问真实 Zen 模型。共享 `/p`、私有 `/u` 验证 stream、stub tools、稳定 session、凭证替换、token 刷新以及 `read` → `read_file` 工具回映射。

## 全量检查的限制

- Runtime 全量为 **8,475 passed / 5 failed**：1 个 compiled guardian 启动时序失败单独重跑通过；另外 4 个 goal-contract golden 失败已在干净 `e2113b40` 基线复现。原因是已有测试未恢复 `FLYCLAW_GOAL_CONTRACT_COMPLETION=off`，对应文件隔离重跑为 32 passed。
- VoxLoom 默认 `bun run verify` 已尝试，但全套共享状态触发已有 Runtime 单例清理连锁失败，并在已有 Workbench 取消测试清理处挂起，已终止该次验证。临时依赖副本导致的 7 个链接布局失败在恢复正常安装后全部通过。
- Workbench 取消测试的 12 个业务断言通过后，`afterEach` 挂起；已在未修改的 VoxLoom HEAD 临时快照复现。
- 原 checkout 的 Console 生成文件校验失败。保留现场文件，在临时快照重新生成 Console/IME 资源并验证二进制；没有绕过 provenance 检查。
- VoxLoom `bun test --isolate` 在记录 **3,312 passed / 5 failed** 后以 exit 137 结束，未完成全部用例。其中 1 个是已有 Console 表单用例；另 4 个是未修改的 skill catalog 测试，独立完整重跑为 38 passed / 0 failed。exit 137 的原因未确定，未将全量验证记为通过。
- 最终复核期间，另一个任务修改了 `src/knowledge/personal-knowledge.ts` 等文件。一度出现 `AccountStore.authorizationVersion` 尚不存在的类型错误，以及 KB 测试的 `personal_knowledge_unavailable`；保留这些并行改动，停止受影响的本任务测试进程，改在此前的干净验证快照复核本次改动。
- 干净快照的 9 文件联合复核为 **204 passed / 1 failed**；失败是一个私有模型用例提前返回 failed。该用例单独重跑通过（113 assertions），其完整文件独立重跑为 **52 passed / 0 failed**（944 assertions）。失败未复现，原日志缺少内部失败诊断，原因未确定；没有据此修改产品代码，也没有将首次联合运行记为通过。

## 本地证据

日志位于 `/private/tmp/voxloom-zen-profile.DZNMcf/`：`runtime-focused-final.log`、`runtime-test.log`、`runtime-supervision-recheck.log`、`runtime-golden-recheck.log`、`runtime-baseline-interference.log`、`voxloom-verify.log`、`voxloom-isolated-test.log`、`voxloom-compiled-smoke.log`、`voxloom-focused-final.log`、`voxloom-focused-isolated-final.log`、`personal-routing-review.log`。

实现已写入两个实际仓库。临时构建快照仅用于验证；截至上述验证完成，尚未在实际仓库提交、推送或部署。后续用户授权的提交与发布以 Git 记录为准。
