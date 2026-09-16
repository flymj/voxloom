---
title: Issue Debug 与排障手册
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - src/doctor.ts
  - src/cli.ts
  - docs/operators/aerie-coding-agent.md
  - docs/operators/dingtalk-streaming-card.md
  - docs/operators/console.md
  - skills/voxloom/SKILL.md
---

# Issue Debug 与排障手册

## 0. 第一响应命令

```bash
voxloom --data-dir DATA doctor --json          # 快速 readiness（exit 0/1）
voxloom --data-dir DATA doctor --deep --json   # 深度垂直回路（不接触真实 provider）
voxloom --data-dir DATA channel status --json
voxloom --data-dir DATA task show --task TASK_ID --json
voxloom --data-dir DATA job show --job JOB_ID --json
voxloom --data-dir DATA lease list --job JOB_ID --json
bun run coding:projection:verify -- --data-dir DATA --json
```

doctor 输出默认红化凭据、actor 身份、请求与仓库路径；只含 digest、计数、opaque IDs。

## 1. DoctorReport 字段地图（src/doctor.ts:131-157）

| 字段 | 含义 / 失败时指向 |
|---|---|
| `ok` | 总体判定；exit code 0/1 |
| `taskPack` / `runtimePack` | 内嵌 pack 就绪 |
| `duplicateClientIdCount` | >0 表示多连接复用同一 Client ID |
| `enabledConnections` | 0 表示没有启用中的 Channel |
| `workspaceSummary` | `enabledInstallations`、`readableWorkspaces`、`degradedWorkspaces`（>0 需检查 workspace identity/迁移）、`retainedMessages`、`staticBundles`、`queryTraces`、`registrySchemaVersion`、`workspaceSchemaVersions` |
| `codingTaskDiagnostics` | 无 schedule 的 attempts、authority 不匹配、completed 无 result、pending outbox intents、`deadLetterDeliveries`（IDs+计数） |
| `codingProtocolRelease` | `eventSchemaSupport`（unsupportedEventCount）、`legacySenderState`（应 `disabled_for_protocol_v3`）、`providerPresentationCapability`（应 verified）、`aerieContractCompatible` |
| `intakeRouting` | intake 路由 telemetry |
| `codingExecutor` | Aerie readiness：`status`/`modelStatus` 应 `ready`、`pathFirewall` 应 `passed` |
| `qca` | QCA 执行器 readiness |
| `runtime` | Runtime identity 或 `{unavailable:true}` |
| `voxloomSourceRevision/Dirty`、`runtimeSourceRevision/Dirty` | 构建溯源 |
| `issues[]` | 人类可读问题列表 |

deep 模式追加（全 `passed` 才就绪）：`deepVerticalLoop`、`runtimeOutputProjection`、
`messageLifecycle`，以及 `directAutoBinding`、`directIsolation`、`singleLogicalCard`、
`canonicalFinalContent`、`durableRetryReconciliation`、`isolatedStaticKnowledge`、
`messageRetention`、`exactExpiry`、`dynamicKnowledge`、`agentCapabilityDefaults`、
`runtimeAuthorityIsolation`、`codingForegroundResponsiveness`、`codingTaskIsolation`、
`codingLeaseRecovery`、`codingNotificationRecovery`、`codingForegroundRecovery`、
`codingProtocolCompatibility`、`rebindTaskContinuity`（src/doctor.ts:845-865）。
deep 还会做编译进程重启两阶段（`voxloom.doctor-process-restart.v1`）。

## 2. 症状 → 动作

| 症状 | 排查路径 |
|---|---|
| 群消息无响应 | `channel status` → connection enabled？robot 被 @？installation bound？`installation pause` 过？ |
| 单聊无响应 | channel `default-agent` 是否配置；既有单聊不随 default 变更重绑 |
| 卡片不出现 | 先查已发布 template ID 与 `content` key；`doctor --deep` 的 `runtimeOutputProjection`/`messageLifecycle`；connection health |
| 无 reaction | 未配置 reaction ID 时不宣称该能力；doctor 会报缺失配置 |
| 任务卡 running | `task show` 看 attempt 时间线与 run generations；`waiting_user` 需带签名 anchor 的回复恢复（7 天过期）；容量满看 `--max-concurrent-tasks` |
| 结果没送达 | `task show` delivery 状态；`dead_letter` 用 `task retry-delivery --stage acceptance|terminal`；通知失败不重跑执行 |
| 重复消息 | 检查是否绕过幂等键手工重发；delivery 有稳定 provider 幂等键，重启不应重复 |
| coding 准入失败 | `doctor` 的 `codingExecutor.status/modelStatus/pathFirewall`；Aerie 私有 data dir 与 model catalog（enabled coding Agent 的 model ID 必须在 Aerie catalog） |
| 投影不一致/lag | `coding:projection:verify`（要求 matches:true 零 lag）→ `coding:projection:repair`；doctor 的 projection divergence 计数 |
| pending outbox 堆积 | 准入/执行/启动 reconciliation 应幂等修复；doctor 报 pending outbox intents；不要手工复制内容进 Registry |
| routine 不跑 | `job list --routine ID --state failed`；`job show` 错误；`lease list` 是否未释放（terminal job 后释放属正常）；serve/tick 是否在跑 |
| 知识检索不到 | 确认 installation 选对；bundle enabled 且 revision 正确；`knowledge search` 验证；静态 bundle 只在该 installation 内 |
| 沉淀没激活 | 候选是否 pending；`确认沉淀` 是否针对最新 pending；`knowledge candidate list` 核对 |
| console 401/打不开 | token 失效会被清并回登录屏；用启动 URL 的 fragment token 重新登录；listener 默认 127.0.0.1 |
| console 变更冲突 | revision 冲突：刷新最新状态、复核表单、带新 revision 重存 |
| 升级后打不开数据目录 | 迁移 forward-only：旧二进制无法打开新 schema；用备份恢复或升级二进制 |
| update 失败 | `voxloom update --check` 看 manifest；`--url/--set-url` 校正；family manifest 路径与权限 |
| 路径泄漏疑云 | deep doctor 的 path firewall canary；绝不把 raw Aerie 输出/绝对路径复制进 Channel 消息 |

## 3. 恢复语义速查

- `task retry`：新 attempt、新鲜权限快照；旧 attempt 不可变保留。
- `task cancel`：针对 active run，幂等。
- `task retry-delivery`：只重投 delivery，不重跑执行；stage 分 acceptance/terminal。
- `task repair-summary`：revision-checked 修复摘要文本。
- foreground 中断 → 同一主动恢复路径（群摘要+单聊详情），不产生重复完成消息。
- legacy 行（protocol-v1）保留旧通知行为；迁移不重写。

## 4. 升级/回滚检查单

1. 备份数据目录；2. `coding:projection:verify` + `doctor` 基线；3. 部署新二进制；
4. `doctor --deep` 全绿（含 `disabled_for_protocol_v3`、providerPresentation verified、
aerieContractCompatible）；5. canary Agent 观察 24h（无异常 lag/重复/stranded attempts/
dead letter）；6. 失败即恢复旧 VoxLoom+Aerie 二进制与导入前备份。
在途 Aerie attempt 仍需匹配二进制 identity；不要在可恢复任务引用旧 identity 时替换二进制。

## 5. 报告 issue 时附什么

- `doctor --json` / `doctor --deep --json` 全文（已红化）。
- 相关 `task show` / `job show` / `lease list` 的 JSON（opaque IDs 安全）。
- `coding:projection:verify` 结果。
- 版本：`voxloom version --json`、doctor 的 source revision/dirty 字段。
- 真实 provider 现象请附脱敏 receipt（live gate 产物），不要用源码测试结论替代。
