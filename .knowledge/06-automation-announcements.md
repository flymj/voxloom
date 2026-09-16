---
title: 自动化（Node/Pool/Routine/Job/Lease）与主动广播
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - src/cli.ts
  - src/automation/scheduler.ts
  - src/automation/tick-host.ts
  - src/announcements/draft-service.ts
  - skills/voxloom/SKILL.md
---

# 自动化与主动广播

## 资源层级

- **Execution node**：`init` 创建一个 local node；`node list|show|configure|enable|disable`。
- **Workspace Pool**：授权根目录之下的自动分配容器；`workspace-pool add|list|show|
  configure|enable|disable`（`--max-concurrent-leases`、`--labels`）。自动分配必须位于
  enabled pool 之下；绝不扫描机器寻找可写目录。
- **Routine**：周期调度的只读 `assistant` Agent job；`routine add --name --agent
  --message --every-seconds [--workspace-pool ID|--auto-workspace] [--first-run-at MS]`、
  `update|enable|disable|run-now`。`--workspace-pool` 与 `--auto-workspace` 互斥。
  Routine 不是 coding 或外部副作用权限。
- **Job**：routine 的一次运行；状态 `queued|running|completed|failed|cancelled`；
  `job list [--routine ID] [--state S]|show|plan [--node ID]|cancel|retry`
  （cancel/retry 带 `--expected-revision`）。
- **Lease**：job 对 workspace 的租约；`lease list [--job ID]`；terminal job 后释放属正常。

## 宿主模式

- `voxloom serve`：always-on Channel + scheduler 循环。
- `voxloom tick [--until-idle] [--max-jobs N]`：cron/systemd timer/手动唤醒的有界模式。
- 两者消费同一 durable Routine/Job/Lease 状态。
- 调度失败或停滞：先看 `job show` 与 `lease list`。

## 主动广播（Announcements）

- 独立外部效果资源：创建/编辑隔离 draft 不等于授权发送。
- `announcement targets --agent ID`：仅该 Agent 当前 active installations；默认不选任何目标。
- `announcement draft --agent ID --installations ID,ID --prompt TEXT [--command-id ID]`：
  Agent 仅用 intent 与 audience labels 生成隔离 Markdown 草稿；不检查目标聊天历史或
  coding workspace。
- `announcement list|show|edit|confirm|retry-target`：confirm 才排队；serve 进程独立
  投递各 target；页面/CLI 展示 per-target receipt 与 retry 状态；一个 target 失败不回滚、
  不重发已成功会话；仅 `dead_letter` target 暴露定向 retry。
- 成功广播在该 installation 的 Agent 会话记忆保留一次，供后续消息引用，不泄露到其他
  installation。

## 安全契约（摘自 skills/voxloom/SKILL.md）

- revision 是 optimistic-concurrency 守卫：变更前先读当前对象。
- 模型 API key 与 DingTalk secret 不进输出、文件、聊天；只经受控凭据输入。
- 配置变更后跑 `doctor --deep`；真实 DingTalk receipt 是独立验收 gate。
- 迁移 forward-only：升级演练前备份数据目录，不用旧二进制打开已迁移 store。
