---
title: VoxLoom 特性列表
generated_from_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
last_verified_commit: 2aedf256898c41e7cb382c23008a543735dc29bb
sources:
  - src/cli.ts
  - README.md
  - docs/operators/dingtalk.md
  - docs/operators/console.md
  - docs/operators/aerie-coding-agent.md
  - docs/operators/static-knowledge.md
  - docs/operators/dingtalk-streaming-card.md
  - skills/voxloom/SKILL.md
---

# VoxLoom 特性列表

## 1. Agent 定义与修订

- 可复用 Agent 定义：name、model、instructions、capabilities、coding execution mode、
  KnowLoom KB 绑定、dream-time、limits、enabled、revision（`voxloom agent add|list|show|update|enable|disable`）。
- 缺省 instructions 会快照内置自然回答行为；后续内置模板变化不会改写既有 revision，
  重置只能显式 update（console 提供「恢复内置模板」）。
- capabilities：`assistant`（默认，无 coding 工具）与 `coding`（durable coding tasks、
  仓库工具、有界 child-agent fan-out）。
- limits：`--max-concurrent-tasks`、`--max-child-agents`、`--max-task-runtime-seconds`、
  `--max-child-runtime-seconds`、`--max-tool-calls`；留空使用 Runtime 默认。
- 所有修订类操作带 optimistic-concurrency revision 守卫。

## 2. 会话隔离与绑定

- discovered conversation（群/单聊）→ installation（隔离实例）。
- `conversation bind` 指定 Agent、revision policy（`latest` 跟随未来修订 /
  `pinned` 固定不可变修订）、可选 coding workspace。
- `installation pause|resume|rebind|unbind`：pause/resume 影响新准入；rebind 保留
  workspace 与任务历史但更换前台 Runtime scope；unbind 保留 workspace 供检查。
- 单聊可在 channel 配置 default agent 后自动安装；改 default 不会静默重绑既有 installation。

## 3. Channel 与消息呈现

- provider 适配器：dingtalk、feishu、pzone、workbench（`src/channels/`），
  统一 `ChannelAdapter` 契约（连接生命周期、health、normalize、reaction、streaming、proactive send）。
- DingTalk Stream 回调发现会话；群内需 @ 机器人，单聊按 default agent 准入。
-  streaming AI card：受理即建卡、原地更新、终态写入 canonical answer；完成卡带模型、
  耗时、生成速度、完成时间与 👍/ feedback footer。
- 通用答案卡与代码评审卡可分模板（`--streaming-card-template-id` /
  `--coding-card-template-id` / `--streaming-card-content-key`）。
- reaction（如 👀）在处理期间标记、首帧文本后移除；未配置 reaction ID 时不宣称该能力。
- feedback 点击先持久化再 ACK；同用户再次点击更新当前 reaction 且不删除审计事件。
- 秘密管理：ClientSecret 只经环境变量注入或掩码交互输入；`channel rotate-secret`；
  CLI 拒绝 `--client-secret` / `--access-token` 作为参数。
- `channel smoke` 向指定 conversation/user 主动发送探测消息。

## 4. Durable coding tasks 与委派执行

- 所有仓库感知问题与修改都成为 durable CodingTask；只读仓库问题也是 CodingTask
  （读权限），知识性问题保持前台即时回答。
- 执行模式（Agent 属性）：`background`（确认意图+拆解后释放会话，完成主动通知）与
  `foreground`（同源会话流式等待，只占该会话 lane）；容量满或无法流式时显式降级为
  background 恢复。
- 每次 run 是不可变 attempt：新鲜权限快照 + 冻结 TaskSpec；retry 产生新 attempt，
  失败/取消的 attempt 不可变。
- `waiting_user` 是唯一可恢复态；只有带有效签名 anchor 的回复恢复同一 attempt，
  anchor 7 天过期后取消。
- 结果质量：completion-gate 拒绝但有有用输出 = `completed` + `with_gaps`；无用输出 =
  `failed`；不存在 `partial` 持久状态。
- 通知与执行解耦：delivery 独立重试、稳定幂等键、`dead_letter` 不影响已完成结果；
  群任务终态后发群摘要 + 发起人单聊详情，单聊任务只发单聊。
- 委派执行器：Aerie（默认，`VOXLOOM_CODING_EXECUTOR=aerie`）与 QCA；私有 data identity、
  path firewall、readiness（`doctor` 的 codingExecutor.status / modelStatus / pathFirewall）。
- 主 Agent 只读 bounded public projection：follow-up 可解析最新任务而不复制 Aerie
  transcript 或仓库路径。
- 运维命令：`task list|show|cancel|retry|retry-delivery|repair-summary`、
  `coding projection verify`、`coding:projection:verify|repair` 脚本。

## 5. 知识体系

- 静态知识：导入 unpacked、不可变 KnowLoom release-v2 目录；校验 manifest、payload
  inventory、全部 SHA-256、Runtime build identity、segment bounds、复制字节；拒绝符号链接；
  私有 staging 后原子发布；同 label+digest 重导幂等。
- 检索：内置 TypeScript 词法索引；绝不回落到其他会话、全局库或在线 KnowLoom。
- 前台答案不带 KB ID、build 路径或内部引用标记；可按 Agent 配置引用文档名和行号。
- 代码路径披露只放行本轮静态或联邦知识正文中的精确路径；系统和动态记忆路径仍隐藏。
- 动态沉淀：强信号立即产生 pending 候选；普通非 @ 群消息每 5 条做一次有界语义窗口
  只读观察；模型失败回退为可读 transcript 候选。
- 确认控制：群内回复 `确认沉淀` / `先不要沉淀`（无需 @，不触发前台 Agent）；
  或 CLI `knowledge candidate list|show|edit|confirm|reject`。
- Agent 级 KnowLoom KB 绑定（`agent add --knowloom-kb`）与 `config set --knowloom-mcp-url`
  的 KnowLoom bridge；scope server 提供受控检索。
- dream journal：`dream journal --installation ID` 查看记忆整理记录；Agent 可配
  `--dream-time HH:mm|none`。
- 正向结果反馈可成为 pending 知识 hint；失败卡反馈保留但永不提升为 solution。

## 6. 自动化（Routine / Job / Lease）

- `init` 创建一个 local execution node 与 managed default Workspace Pool。
- Workspace Pool：授权根目录之下的自动分配容器；`workspace-pool add|list|show|configure|enable|disable`。
- Routine：周期性只读 `assistant` Agent job（`routine add|list|show|update|enable|disable|run-now`），
  不是 coding 或外部副作用权限。
- Job：`job list|show|plan|cancel|retry`；状态 queued/running/completed/failed/cancelled。
- Lease：`lease list [--job ID]`；terminal job 后释放 lease 属正常。
- `serve` 与 `tick --until-idle` 消费同一 durable 状态。

## 7. 主动广播（Announcements）

- `announcement targets --agent ID` 只列该 Agent 当前 active installations。
- `announcement draft` 用隔离 draft port 生成 Markdown 草稿；创建/编辑不发送。
- `announcement list|show|edit|confirm|retry-target`：confirm 才排队外部效果；
  只有 `dead_letter` target 可定向 retry，已成功会话不重发。
- 成功广播在该 installation 的 Agent 会话记忆保留一次。

## 8. 管理面

- 内嵌 console：loopback 监听、URL fragment token、浏览器 local storage 记忆 token、
  401 时清 token 回登录屏；可与 serve 同数据目录并行。
- `app`：standalone PWA workbench，重连 live transcript 时重载历史。
- provider/model 目录：`provider list|upsert|delete|discover|import`、
  `model list|upsert|delete|test`；`connect` 一步配置 provider/model 并可绑定 agent。
- `skill-root list|add|sync|refresh` 管理 Agent 可用 skill 根。
- `config show|set`：`--knowloom-mcp-url`、`--max-concurrent-inbox`。

## 9. 存储、保留与迁移

- 全局 Registry（SQLite）+ per-installation workspace + 事件存储/投影。
- 归一化入站消息与 canonical 助手回复精确 30 天过期；启动与每小时有界 purge；
  `workspace status|purge|purge-all`。
- workspace identity 不匹配 fail closed，绝不跨 workspace 查找。
- 迁移 forward-only（Registry schema 23、workspace schema 14 等历史迁移确定性转换
  legacy `partial` 行）。

## 10. 发布、更新与验证

- `bun run compile` 产出自包含单二进制（目标机无需 Bun）；`VOXLOOM_BUILD_TARGET` 交叉编译。
- `install:local` 安装到 `~/.local/bin/voxloom` 并写 family manifest；`publish:family` OTA。
- 客户端：`voxloom version`、`voxloom update --check|--yes|--url|--set-url`。
- `smoke:compiled`：无源码目录启动编译产物、deep doctor、两阶段编译进程恢复、
  console 加载、revision-checked Agent 变更、进程树采样（无 Python/sidecar）。
- live gates：`gate:coding:live`、`gate:qca:live`、`gate:dingtalk:legacy`。
- `doctor` / `doctor --deep`：见 09-troubleshooting.md。
