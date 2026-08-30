# Agent 主动广播 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 CLI 与 Web Console 提供由 Agent 生成草稿、经人工确认后向多个已绑定会话可靠主动发送的能力。

**Architecture:** Registry 以不可变事件保存广播事实，并维护可重建的广播/目标投递投影；AdminService 统一草稿和命令入口；serve 内的 scheduler 通过现有 ChannelRouter 执行逐目标发送并将成功消息写回会话记忆。CLI 和 Web Console 只是同一协议的两个前端。

**Tech Stack:** TypeScript, Bun, bun:sqlite, RuntimeHost, DingTalk/Feishu ChannelAdapter, 内嵌 Web Console。

**Spec:** `docs/superpowers/specs/2026-08-31-agent-announcements-design.md`

## Global Constraints

- 默认不选择任何目标，确认前没有外部发送效果。
- 目标必须是同一 Agent 的活跃 installation，并在确认时重新校验。
- 事件是事实源；调度和列表状态必须可以从事件重建。
- 草稿生成不读取目标会话历史或代码仓库。
- 每个目标独立回执、重试和 dead-letter；成功消息只写入对应 Agent 记忆一次。
- 不泄露凭据、绝对路径、内部 Runtime 工具名或主机信息。

---

### Task 1: 广播领域模型、事件事实源与可重建投影

**Files:**
- Create: `src/announcements/model.ts`
- Create: `src/announcements/store.ts`
- Modify: `src/storage/registry.ts`
- Test: `tests/announcement-store.test.ts`

**Interfaces:**
- Produces: `AgentAnnouncement`, `AnnouncementTarget`, `AnnouncementEvent`, `AnnouncementStore.createDraft/editDraft/confirm/claimDelivery/settleDelivery/retryTarget/rebuildProjection`。

- [ ] **Step 1: Write the failing test** — 用真实临时 Registry 创建草稿、编辑、确认、分别完成/失败两个目标，删除投影后重建，并断言重建前后对象完全一致；重复 command id 不增加事件或调度记录。
- [ ] **Step 2: Run test to verify it fails** — `bun test tests/announcement-store.test.ts`，预期因模块不存在而失败。
- [ ] **Step 3: Write minimal implementation** — 增加 schema v24 的事件、广播投影和目标调度表；在同一事务中追加事件并应用纯投影 reducer；实现租约、退避和 dead-letter。
- [ ] **Step 4: Run test to verify it passes** — `bun test tests/announcement-store.test.ts`。

### Task 2: Agent 草稿服务与隔离 Runtime 生成

**Files:**
- Create: `src/announcements/draft-service.ts`
- Modify: `src/runtime/runtime-host.ts`
- Modify: `src/admin/admin-service.ts`
- Test: `tests/announcement-draft.test.ts`

**Interfaces:**
- Consumes: `AnnouncementStore.createDraft`。
- Produces: `AnnouncementDraftPort.generate(input): Promise<string>` 与 `AdminService.createAnnouncementDraft(...)`。

- [ ] **Step 1: Write the failing test** — 断言只接受同一 Agent 的活跃目标；传给 draft port 的输入包含冻结 Agent 修订和目标摘要但不含会话历史/仓库路径；空输出不写草稿。
- [ ] **Step 2: Run test to verify it fails** — `bun test tests/announcement-draft.test.ts`。
- [ ] **Step 3: Write minimal implementation** — 添加专用生成提示词和只读、无 repository root 的 Runtime 调用；AdminService 校验目标并持久化生成结果。
- [ ] **Step 4: Run test to verify it passes** — `bun test tests/announcement-draft.test.ts`。

### Task 3: 后台投递、逐目标恢复与主 Agent 记忆

**Files:**
- Create: `src/announcements/scheduler.ts`
- Modify: `src/workspaces/workspace-store.ts`
- Modify: `src/app.ts`
- Test: `tests/announcement-scheduler.test.ts`

**Interfaces:**
- Consumes: `AnnouncementStore.claimDelivery/settleDelivery` 与 `ChannelAdapter.send`。
- Produces: `AnnouncementScheduler.start/stop/tick` 和幂等 `WorkspaceStore.retainAnnouncementMessage(...)`。

- [ ] **Step 1: Write the failing test** — 两个真实 workspace 目标中一个成功、一个临时失败后重试成功；断言每个目标独立状态、回执和一次性记忆；永久失败进入 dead-letter；过期租约可恢复。
- [ ] **Step 2: Run test to verify it fails** — `bun test tests/announcement-scheduler.test.ts`。
- [ ] **Step 3: Write minimal implementation** — 从最近入站事件构建 MessageTarget，使用 ChannelRouter 发送 Markdown，按错误分类结算并在成功后幂等写记忆；接入 AppHost 生命周期。
- [ ] **Step 4: Run test to verify it passes** — `bun test tests/announcement-scheduler.test.ts`。

### Task 4: CLI 与 Admin HTTP API

**Files:**
- Modify: `src/cli.ts`
- Modify: `src/admin/console-server.ts`
- Test: `tests/cli.test.ts`
- Test: `tests/console-server.test.ts`

**Interfaces:**
- Consumes: AdminService 广播方法。
- Produces: `announcement targets|draft|list|show|edit|confirm|retry-target` 命令与 `/api/admin/v1/announcements` 路由。

- [ ] **Step 1: Write the failing tests** — CLI 需显式目标和 `--yes`；API 拒绝未知字段、跨 Agent 目标、陈旧 revision 和无确认发送；JSON 输出包含逐目标状态与回执但不含 prompt 之外的内部信息。
- [ ] **Step 2: Run tests to verify they fail** — `bun test tests/cli.test.ts tests/console-server.test.ts`。
- [ ] **Step 3: Write minimal implementation** — 增加参数解析、Runtime 草稿端口装配、zod schema 和 AdminService 路由。
- [ ] **Step 4: Run tests to verify they pass** — `bun test tests/cli.test.ts tests/console-server.test.ts`。

### Task 5: Web Console 主动广播工作台

**Files:**
- Modify: `src/admin/console-assets.ts`
- Test: `tests/console-server.test.ts`

**Interfaces:**
- Consumes: Task 4 HTTP API。
- Produces: Agent/目标多选、意图输入、草稿预览编辑、确认和逐目标状态 UI。

- [ ] **Step 1: Write the failing test** — 加载真实 Console 页面并断言广播入口可导航、默认没有选中目标、确认按钮带二次确认、状态刷新使用受保护 API。
- [ ] **Step 2: Run test to verify it fails** — `bun test tests/console-server.test.ts`。
- [ ] **Step 3: Write minimal implementation** — 在现有 CSP 内嵌工作台中增加广播页面和交互，不引入前端依赖。
- [ ] **Step 4: Run test to verify it passes** — `bun test tests/console-server.test.ts`。

### Task 6: 完整验证、提交、推送与远端部署

**Files:**
- Modify only if verification finds a feature regression.

**Interfaces:**
- Consumes: 全部实现。
- Produces: 可发布二进制和远端在线验证结果。

- [ ] **Step 1: Run focused tests** — `bun test tests/announcement-store.test.ts tests/announcement-draft.test.ts tests/announcement-scheduler.test.ts tests/cli.test.ts tests/console-server.test.ts`。
- [ ] **Step 2: Run release verification** — `bun run verify`，必须全部通过。
- [ ] **Step 3: Review diff and commit** — 只暂存本计划相关文件，提交信息为 `feat: add durable agent announcements`。
- [ ] **Step 4: Push** — fetch 并确认 `master` 未分叉后推送 `origin/master`，禁止 force push。
- [ ] **Step 5: Deploy and verify** — 使用仓库部署脚本更新远端，确认服务 active、doctor 通过，并以 dry-run/列表接口验证新广播协议；没有操作者确认不得在真实群发送测试消息。
