---
title: Channel 与会话（DingTalk/Feishu/pzone/workbench）
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - docs/operators/dingtalk.md
  - docs/operators/dingtalk-streaming-card.md
  - src/channels/contracts.ts
  - src/cli.ts
---

# Channel 与会话

## 适配器契约

`src/channels/contracts.ts` 定义 provider 无关的 `ChannelAdapter`：连接生命周期、
health、消息 normalize、reaction、streaming presentation、proactive send。
现有实现：`dingtalk/`、`feishu/`、`pzone/`、`workbench/`；`router.ts` 做会话路由，
`supervisor.ts` 管理连接 supervisory 循环。Agent 定义、Runtime 路由、任务存储、
知识隔离不得对 DingTalk 分支或向 Flyclaw Runtime 暴露 provider 身份
（docs/operators/dingtalk.md:266-270）。

## DingTalk 生命周期

1. `channel add`（secret 经环境变量/交互输入）→ 连接入库，revision=初始值。
2. `voxloom serve` 后群内 @ 机器人 → `conversation discovered` 可见。
3. `conversation bind` 建立 installation：独立 workspace、知识、消息历史、task ledger、
   Runtime scope。
4. 群消息仅 @ 时触发前台回答；非 @ 消息仍被保留用于被动沉淀（见 05-knowledge-dream.md）。
5. 单聊：channel 配置 default agent 后自动安装；改 default 只影响新单聊。

## Streaming card 契约

- 每个回答一个 AI card 实例；受理即建卡，原地更新到终态。
- 模板变量：public `title`(string)、public `content`(markdown)、
  public `generationMeta`(markdown)、hidden `flowStatus`(string)、completed 态
  Feedback 组件（like/dislike）、pending/writing/completed/failed 状态。
- 通用卡与 coding 卡可分模板；未配 coding 卡时回落到通用卡。
- 生命周期顺序（deep doctor 证明）：reaction → 建卡 → 移除 reaction → 终态内容。
- 终态失败：移除 reaction + 简短不敏感失败文案。
- feedback 点击在 Stream callback ACK 前持久化；同用户再点更新当前 reaction、
  保留审计事件；正向反馈可产生 pending 知识 hint。

## 通知与归因

- protocol-v3 background 任务：先一条「理解意图+拆解」回复，settlement 后一条终态结果；
  每次 delivery 有稳定 provider 幂等键，重启不产生第二条可见消息。
- 群任务：群摘要 + 发起人单聊详情（acceptance 终态后）；单聊任务：该单聊内详情。
- 组织群 API 无文档化原生 at-user 字段：文本 `@DisplayName` 归因不得宣称保证 mention
  通知；单聊是受支持的个人提醒路径。
- legacy protocol-v1 行保留旧 direct-first 通知与群回退行为；迁移不重写既有行。

## 秘密与轮换

- ClientSecret 写一次进本地 credential store，console/CLI 永不回读。
- `channel rotate-secret --connection ID --expected-revision N` 轮换。
- 诊断输出默认红化 provider 凭据、actor 身份、请求与仓库路径。

## 诊断与 live 验收

- `voxloom doctor --deep --json`：`deepVerticalLoop`、`runtimeOutputProjection`、
  `messageLifecycle` 全 `passed` 才视为本地就绪（不接触 DingTalk）。
- 真实回调/卡片/reaction/主动消息证据属独立 live gate：
  `bun run gate:coding:live -- --provider dingtalk --data-dir DATA --installation ID`，
  核对原回复关系、有意义标题/正文、无 loading 卡残留。

## Web workbench：输入法与团队

- 输入框按 Enter 发送时，与 aerie-web 一致：`isComposing`、`keyCode 229` 或处于
  `compositionstart`→`compositionend` 之间时不发送（含 Safari 在 compositionend 后紧跟的
  Enter），登录表单同样处理。
- 内置输入法（拼音 / 五笔 86）复用 aerie 的 `packages/ime-core` 与 aerie-web `lib/ime`，
  按键与文案相同：Ctrl+Shift+Space 切换方案，Shift 切换中/英。开关
  `VOXLOOM_WORKBENCH_BUILTIN_IME=on|off|pinyin|wubi86`（默认 `on`）。词库按 sha256
  从 `GET /api/workbench/v1/ime/config`、`/ime/index/<scheme>` 下发，嵌入编译产物；
  许可见 `third_party/ime-dictionaries/`。页面脚本由 `bun run workbench-ime:build`
  生成，aerie 侧 IME 源码变更后需重新生成（`workbench-ime:check` 在编译时校验）。
- 左侧会话列表按团队成树：团队节点（图标、名称、停用标记）下缩进列出成员，协调者
  在前并标「协调」。点团队打开协调者的会话，顶栏显示「团队 · 名称」，@ 候选只列本团队
  成员；点成员打开其 1:1 会话。不可打开的成员（远程、A2A、其他账号）置灰。`/session`
  响应新增 `teams[]`，`agents[]` 不变。
- 私有任务会话（slice W3）：已登录用户在会话头部打开「私有任务」开关（`POST
  /api/workbench/v1/conversations/:cid/task-mode`，在该账号 worker 的租户 registry 里做
  与 Console 路由相同的 CAS 写入；根令牌 404），之后该会话里的消息作为用户本人的个人任务
  执行。输出（结果、问题、失败、状态、审批卡片）不进 workspace 会话记录、记忆、peer 公告和
  共享聊天室，而是由 worker 的 `WorkbenchPrivateTasks` 写入租户本地表
  `workbench_private_messages`（registry schema 61），并合并进 `/messages` 与 SSE 快照，
  刷新后不丢。
  - 执行中状态：协调器 `#observe` 在任务状态或最近一步变化时按 requestId 只保留最新一条状态
    投递（`card_json = {kind:"status", requestId, state, since, step}`；step 取任务轨迹里
    宿主步骤标题，不用模型原文）。worker 发 hub `status`（`phase:"task"`）并持久化；快照带
    `task`；页面按 `since` 本地计时显示「任务执行中 · 已用 N 分 N 秒」，结果/失败/取消送达后
    清除。普通会话的「思考中」由 adapter 内存标记 `busy` 恢复，直到有输出（message、
    finalized、流结束、peer）。
  - 审批卡片：每个待审批项（DWS、自我配置）入队 `approval_needed`，去重键
    `approval:<approvalId>`；worker 发 hub `approval` 并持久化，页面把宿主数据按文本渲染。
    决定：`POST /api/workbench/v1/conversations/:cid/private-tasks/:requestId/approvals/:aid`
    → worker 校验 → IPC `private_task_decision` → 根进程按 `findIntakeByRequest` 复核后写
    账本 `decision` 表（channel ledger schema 10）→ 协调器 `#decisionPass` 复核并调用
    `decideApproval`，以固定代码结算并发 `approval_outcome` 更新卡片。审批仍在内存，
    Console 重启后卡片显示「已过期或已变化」。
