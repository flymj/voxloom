---
title: Durable Coding Tasks 与委派执行（Aerie/QCA）
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - docs/operators/aerie-coding-agent.md
  - docs/operators/dingtalk.md
  - src/coding/task-service.ts
  - src/aerie/aerie-coding-runtime.ts
  - src/qca/qca-task-executor.ts
---

# Durable Coding Tasks 与委派执行

## 职责边界

- VoxLoom 拥有 Channel、task admission、主 Agent 会话与持久会话记忆。
- Aerie 是 task-local 编码执行器：只可为一个 CodingTask 检查/修改 operator 授权的仓库；
  不发 Channel 消息；raw transcript 永不进入主 Agent 记忆。
- 主 Agent 通过 bounded public projection 读取 acceptance、attention、terminal 结果；
  follow-up（如「这是为什么 fail 啊？」）可解析最新任务而不复制 transcript/路径。

## 准入与分类

- 仓库感知的问题与修改（含只读阅读、解释、评审、诊断、规划、实现）→ CodingTask。
- 纯知识问题 → 前台即时回答；绑定 coding workspace 不改变该分类。
- 只读任务授予 read-only authority；实现任务走 Aerie controlled-write 工作流。
- 准入时快照：源消息、发起用户、请求、不可变 Agent/authority 快照、Runtime 父子、
  集成结果、通知状态（仅该 installation 内）。

## 执行模式

- `background`（默认）：回复「理解意图+初始拆解」后释放会话；attention/完成时主动通知。
- `foreground`：同一 durable 任务但保持源卡片开启直至完成或 attention；只占该会话 lane；
  容量满或 Channel 无法流式时显式降级 background 恢复。

## Attempt 模型

- 每个 logical task 的每次 run 是不可变 attempt：新鲜权限快照 + 冻结 TaskSpec；
  Aerie 只拿 TaskSpec + 有界结果引用，不拿 raw 会话。
- retry/continue 才在同一 logical task 上新建 attempt；普通 follow-up 新建 logical task，
  可用「基于刚才的结果」类显式短语引用最新 completed 结果；主题相似不产生引用。
- `waiting_user` 唯一可恢复：仅带 active 签名 waiting anchor 的回复恢复同一 attempt；
  anchor 7 天过期后取消 attempt。
- 结果质量：completion-gate 拒绝但输出有用 → `completed` + `with_gaps`；无用 → `failed`；
  无 `partial` 持久状态（workspace schema 14 / registry schema 23 已确定性迁移 legacy 行）。
- 取消针对 active Aerie run，幂等。

## Delivery 与反馈

- delivery 独立于执行重试；direct 结果卡带自己的 delivery response id；
  feedback 链接到精确 attempt/result；可进入 `dead_letter` 而不改变已完成结果。
- 成功 foreground stream 不产生重复完成消息；被中断的 foreground 走同一主动恢复路径；
  通知失败不重跑、不回滚已完成 coding 工作。

## 执行器配置

```bash
export VOXLOOM_CODING_EXECUTOR=aerie
export VOXLOOM_AERIE_BINARY=/path/to/aerie
export VOXLOOM_AERIE_DATA_DIR=/path/to/private-aerie-data
export VIBE_CODING_RUNTIME_DATA_DIR="$VOXLOOM_AERIE_DATA_DIR"
printf '%s' "$MODEL_API_KEY" | aerie config provider PROVIDER_ID \
  --base-url URL --api-key-stdin --json
aerie config model MODEL_ID --provider PROVIDER_ID --upstream-model UPSTREAM --json
voxloom doctor --json   # codingExecutor.status=ready, modelStatus=ready, pathFirewall=passed
```

- 私有 data identity 不与无关部署共享；首版每个 data identity 一个 active Aerie 进程。
- 仓库根以子进程 cwd 传递，不作命令参数或公开 prompt。
- 每个 attempt 快照 executor kind 与 binary identity；切换
  `VOXLOOM_CODING_EXECUTOR=runtime` 只回滚新准入，在途 Aerie attempt 仍需匹配二进制；
  不要在可恢复任务仍引用旧 identity 时替换 Aerie 二进制。
- QCA 为备选执行器（`src/qca/qca-task-executor.ts`），live gate：`bun run gate:qca:live`。

## 运维与恢复

```bash
voxloom task list [--installation ID] [--state STATE] --json
voxloom task show --task TASK_ID --json          # attempt 时间线、run generations、结果质量、waiting prompt、delivery 状态
voxloom task cancel|retry --task ID --expected-revision N --attempt ID --expected-attempt-revision N --json
voxloom task retry-delivery --task ID --attempt ID --stage acceptance|terminal --expected-delivery-revision N --json
voxloom task repair-summary --task ID --expected-revision N --summary TEXT --json
bun run coding:projection:verify -- --data-dir DATA --json   # matches:true 且零 lag
bun run coding:projection:repair -- --data-dir DATA --json
```

- pending workspace outbox 在准入、执行、启动 reconciliation 期间幂等修复；
  不要把请求/结果内容复制进全局 Registry 来「修」。
- doctor 报告无 schedule 的 attempts、authority 不匹配、completed 无 result、
  pending outbox intents、dead-letter deliveries 的 opaque IDs 与计数。

## 上线/回滚（摘要）

1. 安装并哈希 Aerie；2. 私有目录配置 provider/model；3. 备份数据目录、幂等 legacy 事件
导入（`legacy-import:<taskId>`、确定性 ID）、对比 live projection 与 zero-position replay；
4. 暂停 coding 准入部署 VoxLoom 并 doctor；5. readiness 全绿后仅一个 canary Agent 启用
protocol v3；6. 演练只读/受控写/waiting-resume/取消/重启恢复/路径泄漏 canary；
7. 收集 `voxloom.coding-protocol-live.v1` receipt，观察 24h 无异常 lag、重复、 stranded
attempts、dead letter 再 staged rollout。mandatory gate 失败则恢复旧二进制与导入前备份。
