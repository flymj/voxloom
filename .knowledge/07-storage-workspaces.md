---
title: 存储、Workspace 与事件投影
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - src/storage/registry.ts
  - src/workspaces/workspace-store.ts
  - src/workspaces/coding-task-v2-schema.ts
  - src/events/sqlite-event-store.ts
  - src/coding/coding-projection.ts
  - README.md
---

# 存储、Workspace 与事件投影

## 三层持久化

1. **全局 Registry**（`src/storage/registry.ts`，SQLite）：Agent、Channel connection、
   discovered conversation、installation 绑定、coding workspace、node/pool/routine/job、
   announcement、credential 引用、console token、schema version。
2. **Per-installation workspace**（`src/workspaces/workspace-store.ts`）：消息历史、
   知识 bundle、动态沉淀、coding-task v2 ledger（attempts/results/deliveries/feedback）、
   outbox、query traces。workspace identity 不匹配 fail closed。
3. **事件存储与投影**（`src/events/sqlite-event-store.ts` +
   `src/coding/coding-projection.ts`）：coding 事件流 → live projection；
   `coding:projection:verify` 对比 live 与 zero-position replay，要求 `matches: true`
   且零 lag；`coding:projection:repair` 修复。

## 迁移策略

- Registry 与 workspace 迁移 **forward-only**：旧二进制无法打开新 schema；
  升级验证前备份数据目录（README.md:138-140）。
- 历史确定性迁移示例：workspace schema 14 将 legacy `partial` 行转换为
  `completed/with_gaps`（有用输出）或 `failed`（空输出），旧证据保留可审计；
  registry schema 23 转换 legacy schedule 投影并从 CHECK 约束移除 `partial`。
- legacy 事件导入幂等：`legacy-import:<taskId>` 键、确定性 attempt/result/delivery ID，
  保留 legacy 行与 provider receipts。

## 保留与清理

- 归一化入站消息与 canonical 助手回复精确 30 天过期；启动时与每小时有界 purge。
- `workspace status --installation ID` 查看计数/摘要；`workspace purge --installation ID`
  清理单个；`workspace purge-all` 清理全部（unbind 后 workspace 仍保留供检查，purge 才删）。
- unbind 保留 workspace；pause/resume 只影响新准入；rebind 保留 workspace 与任务历史。

## 并发与一致性

- 所有可变对象带 revision；console 与 CLI 走同一 revision-checked AdminService，
  无进程私有配置副本。
- console 冲突处理：显示冲突、刷新最新状态、保留表单、要求显式复核后再保存。
- console 在本地 API 不可用时保留最后一次只读状态、标记 stale、禁用变更、有界退避重试；
  绝不直接编辑 SQLite 或凭据文件。
- pending workspace outbox 在准入/执行/启动 reconciliation 幂等修复。

## 凭据

- CredentialStore 存 DingTalk/Feishu/pzone 秘密；CLI 只写不读；doctor 只报
  `credentialFileMode` 与红化计数。
- console token 存数据目录、跨重启复用；URL fragment 传递、浏览器 local storage 记忆。
