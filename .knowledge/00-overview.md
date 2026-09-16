---
title: VoxLoom 总览
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - README.md
  - package.json
  - src/main.ts
  - src/cli.ts
  - src/app.ts
  - skills/voxloom/SKILL.md
---

# VoxLoom 总览

VoxLoom 是一个单一 TypeScript 可执行文件（`package.json` 的 `bin.voxloom` 指向
`src/main.ts`），用于在隔离会话中运行可复用的 Agent 定义。一个 DingTalk 连接可以
服务多个群聊与单聊；每个被绑定的会话拥有独立的 installation workspace、知识、
消息历史、coding-task ledger 与 Runtime scope。

## 定位与边界

- 进程内嵌 Flyclaw Runtime（`@aerie/agent-core`，file 依赖 `../flyclaw-runtime/agent-core`），
  负责普通对话、意图路由、知识与主 Agent 的持久记忆。
- 仓库感知工作委派给独立的统一 Aerie 可执行文件；Aerie 是 task-local 的编码执行器，
  永远不拥有会话记忆（README.md:14-17）。
- VoxLoom 不启动 KnowLoom。KnowLoom release 只能作为不可变静态知识导入；
  会话衍生知识保留在产生它的 installation 内（README.md:18-20）。
- 已交付的群会话窗口可产生 typed pending 候选（solution/decision/suggestion/issue）；
  只有显式确认才会激活（README.md:20-22）。

## 运行形态

| 形态 | 命令 | 用途 |
|---|---|---|
| 常驻服务 | `voxloom serve` | Channel 与 scheduler 循环一起运行 |
| 有界唤醒 | `voxloom tick --until-idle` | cron / systemd timer 的唤醒模式 |
| 本地控制台 | `voxloom console` | loopback Web 控制台（URL fragment 带 token） |
| 本地应用 | `voxloom app` | standalone PWA 形态的 workbench |

两者（serve / tick）消费同一套 durable Routine、Job、Lease 状态
（skills/voxloom/SKILL.md:48-50）。

## 子系统地图

| 目录 | 职责 |
|---|---|
| `src/channels/{dingtalk,feishu,pzone,workbench}` | provider 适配器；`router.ts`、`supervisor.ts` 管理连接生命周期 |
| `src/dispatch/`、`src/intake/` | 消息分发、intake 路由、stream delivery、task admission |
| `src/runtime/` | RuntimeHost：进程内 Flyclaw Runtime 的启动与配置 |
| `src/coding/` | durable coding task 流水线：task-service、coordinator、projection、attempts、outbox reconciler |
| `src/aerie/`、`src/qca/` | 委派执行器适配（Aerie 为主，QCA 备选）与 readiness |
| `src/knowledge/` | 静态 KnowLoom 导入、动态沉淀、conversation observer、KnowLoom bridge/scope server |
| `src/automation/` | execution node、workspace pool、routine、job、lease、tick-host |
| `src/announcements/` | 主动广播 draft/confirm/delivery |
| `src/admin/` | AdminService 与内嵌 console server |
| `src/storage/`、`src/workspaces/`、`src/events/` | 全局 Registry（SQLite）、per-installation workspace、事件存储与投影 |
| `src/release/`、`scripts/` | 编译、本地安装、family OTA 发布、compiled smoke、live gates |
| `src/dream/` | dream journal（Agent 记忆整理记录） |

## 隔离模型

- Agent 定义可复用；installation 是「一个 discovered conversation 的隔离运行实例」。
- 一个 Agent 可绑定多个 installation；消息、静态知识、动态沉淀、任务归因、
  Runtime receipts、coding 状态彼此隔离（docs/operators/console.md:62-64）。
- 聊天消息不能选择主机路径；只有 operator 授权的 coding workspace 根目录可被绑定
  （docs/operators/dingtalk.md:76-79）。

## 验收边界

- 自动化源码、编译二进制、隔离、Runtime 权限、任务恢复、通知恢复检查均已具备；
  真实 DingTalk 验收是独立 gate，在未记录脱敏 provider receipt 前保持 `NOT RUN`
  （README.md:133-137）。
- Registry 与 workspace 迁移 forward-only：升级验证需备份数据目录，旧二进制无法
  打开新 schema（README.md:138-140）。
