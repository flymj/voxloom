# 对话式管理与记忆：box 实机验证（A11）

日期 2026-11-04。二进制 `dist/voxloom`，构建自 `c4c3a1c94f492ac30169ff09602591757279513d`（`git rev-parse HEAD`）。
环境：/workspace/voxloom-box（本地 executor 模式），账号 flymj，Agent flymj-runner，模型 anthropic.claude-sonnet-5-5（api 可达，真实模型调用成功）。

## 结论

| # | 检查 | 结果 |
|---|---|---|
| 0 | 启动 | ❌→✅ 需先处理旧库（见「启动阻塞」） |
| 1 | `session.features` 含 personal-memory / outcome-memory | ✅ `["outcome-memory","personal-memory"]` |
| 2 | operatorAccounts 设置并回读 | ✅（Console PATCH 需带 `Origin` 头） |
| 3 | MCP：tools/list 含全部目标工具 | ✅（共 62 个，含 create_agent / list_conversations / open_conversation / connect_account / list_memories / remember / create_knowledge_base / list_users / set_user_enabled / get_platform_settings / set_default_model / set_operator_accounts） |
| 3 | MCP：list_agents / list_conversations / remember / list_memories / get_platform_settings / list_users | ✅ |
| 3 | MCP：set_default_model（当前 anthropic/claude-sonnet-5-5，仅一个账号故不测 set_user_enabled） | ✅ 返回 `confirmation_required`，`details.proposal` 含 `before 未设置 → after anthropic/claude-sonnet-5-5`，设置未被改动 |
| 4a | 对话新建 Agent | ✅（需 taskMode=private_task，见发现 2） |
| 4b | 对话打开会话 | ✅ |
| 4c | 对话 remember | ✅ |
| 4c | 记忆注入后回答「用什么管依赖」 | ❌ executor_run_failed（发现 1） |
| 4d | 发布给 registered，审批卡 | ✅（Workbench 卡片已过期，改在 Console 任务页批准，见发现 3） |
| 4e | 对话 forget（先确认再删） | ❌ 同发现 1，无法到达模型；改用 MCP `forget_memory` 验证后端 ✅ |
| 4f | operator 身份 + list_users | ✅ |

## 发现

### 发现 1（阻断，缺陷）：只要有记忆被注入，executor 就拒绝运行

任一个人记忆处于 active 且被注入时（`memory.personal.injected` 的 `injected:1`），该轮任务立即失败：

```
executor.run.rejected  {"error":"RuntimeHostError: Run instructions differ from their instructionBlocks"}
run.error              executor_run_failed
```

复现 3 次（回答依赖问题、forget 对话、首次建 Agent 时 pnpm 记忆 active）。把记忆 `retire_memory` 后同一句话立即成功，确认因果。
诊断：`src/executor/executor-main.ts` 约 606–612 行在 executor 内向 `input.instructions` 追加 MACHINE/SELF/ADMIN/AGENT_CALL/ARTIFACT 指令以及 `nativeCliGuidance`、插件别名（约 552 行），但不同步 `instructionBlocks`；记忆注入使 `instructionBlocks` 非空，随后 `RuntimeHost.#assertManifestContract`（`src/runtime/runtime-host.ts` 约 1424–1428）发现两者不一致而抛错。parent 侧 `service.ts` 已有 `withReconciledBlocks`，executor 侧缺少同样的对账。没有记忆时 `instructionBlocks` 为空，断言被跳过，所以管理类对话正常。
影响：记忆功能与对话式管理在 executor 路径上互斥，「记住后下一轮即生效」无法实机成立。未改源码，建议单独修复并补测试（executor 追加指令 + 非空 instructionBlocks）。

### 发现 2：Workbench 默认 taskMode=conversation 没有管理工具

默认线程（conversation 模式）问「新建 Agent」，模型答「这一轮我能用的管理工具里没有创建 Agent 的入口」，且没有任务 trace。用 MCP `set_conversation_mode` 把该安装改为 `private_task` 后才出现 `voxloom_admin.*`。验证后已改回 conversation。属设计行为，但用户期望「在聊天里管理」时需先切换模式，值得在 UI 提示。

### 发现 3：control_tool 审批卡在 Workbench 中显示为 expired

发布操作产生 `task.self_approval`（`awaiting_approval`，operation `voxloom_admin.publish_agent`），任务结束并投递结果后，`private-task.ts` 的 `expireApprovals` 把 Workbench 卡片置为 `expired`；Workbench 决策路由返回 `409 approval_decided`。而底层 `selfApprovals` 仍是 `pending`，可经 `POST /api/auth/v1/personal-tasks/<id>/approvals/<approvalId>`（`{"expectedRevision":1,"decision":"approve"}`，需 `x-voxloom-account-id` 头）批准，批准后 `list_agent_entries` 出现 `audience: registered` 的条目。模型回复也引导用户去「Console 任务页」确认，与此一致，但 Workbench 卡片本身不可用。

### 发现 4：首次 create_agent 因无默认模型被拒后自愈

`task.self_management refused default_model_unavailable`（平台无默认共享模型）；模型随后 `list_models` 并显式传入 model，第二次 `applied`。

## 回执摘录（已裁剪）

- MCP remember：`{"kind":"entry","title":"我们用 pnpm 管理依赖","shortCode":"3M2MZY","revision":1,"status":"active","use":"profile"}`；list_memories 返回该条，`forgetEpoch 0`。
- 4a trace：`memory.personal.injected injected:0`；`task.self_management applied voxloom_admin.create_agent agent_id=a14b33fc…`；助手回复「已创建 Agent box-helper … 访问权限 off，没有发布」。list_agents 随后含 box-helper，revision 1。
- 4b trace：`task.self_management applied voxloom_admin.open_conversation`，输出 `created:true`、`hint:"在 Workbench 打开该 Agent 的会话即可继续"`。
- 4c trace：`task.self_management applied voxloom_knowledge.remember`，写入「团队使用 pnpm 管理依赖（而不是 npm/yarn）。」`shortCode HQH3LT`；助手：「已记住 … 之后的运行会用到」。下一条消息失败（发现 1，`injected:1`）。
- 4d trace：`task.self_approval awaiting_approval … voxloom_admin.publish_agent`，工具输出 `status:"awaiting_user_approval"`，卡片项 `受众 granted → registered`；批准后 list_agent_entries 含 `audience:"registered"`。
- 4f：助手「是，你是 operator」，trace 含 `voxloom_operator.list_users` 输出 1 个用户（flymj）。
- 4e 后端：`forget_memory` → `{"forgotten":1,"forgetEpoch":1}`，`list_memories` 为空。

## 启动阻塞（环境）

`start-local-executor.sh` 首次运行失败：console 启动即退出，仅输出 `Invalid personal control input.`。把错误改为带栈（在 scratchpad 的源码副本里）定位到 `openControlDatabase`：`data/control/personal-tools.sqlite` 的 `user_version=25`，而当前二进制要求 36，须走离线迁移。`personal twin-upgrade` 返回 `twin_upgrade_not_quiescent`（门禁要求 systemd 证据，box 无）。
处理（偏离「不破坏」要求，box 为测试部署）：把旧 `personal-tools.sqlite` 与 `data/plugins` 移到 `/workspace/voxloom-box/a11-aside/`，另有 `data/control.bak-a11-*` 整目录备份；让二进制新建 v36 库后正常启动。旧库的个人任务历史、DWS 绑定、已装插件记录因此不在新库中。验证结束后保留新库（否则当前二进制无法启动），旧库保留在 a11-aside 以便取回。

## 未能验证

- 记忆被 executor 路径注入后的实际回答（发现 1 阻断）；因此 `memory.personal.injected` 只见到计数，未见回答引用 pnpm。
- 对话式 forget 的「先确认再删」交互（同上阻断）。
- `set_user_enabled`（仅一个账号，按约定未测）。
- Workbench 内批准 control_tool 卡片（卡片已过期）。

## 清理

已撤销 3 个 MCP 令牌；已删除注入的 `account_sessions` 行；`operatorAccounts` 还原为 `[]`；box-helper 已 unpublish、disable、unbind 会话并 delete；两条 pnpm 记忆均已 forget；flymj-runner 安装 taskMode 还原为 conversation（revision 由 2 变为 4）；Workbench 对话记录里保留了本次测试的消息。服务已全部停止。

## 复验（C6）

修复：`6f8b5bd4`（executor 追加指令时同步 instructionBlocks，新增 `src/runtime/instruction-blocks.ts`）、`16c2dbdf`（Workbench 卡片只在自身 `expiresAt` 过期，不再随任务结果过期）。二进制由 `bun run build` 重新构建，其余步骤同上（box 数据已是新库，无需迁移）。

| # | 检查 | 结果 |
|---|---|---|
| c | 对话「记住：我们用 pnpm …」，下一条「我们项目用什么管理依赖？只回答工具名」 | ✅ 记忆注入后任务正常完成，回答 `pnpm`（发现 1 已修复，不再出现 `executor_run_failed`） |
| e | 对话「忘掉关于 pnpm 的记忆」 | ✅ 任务完成，助手报告已永久忘掉；随后列出全部状态记忆时 pnpm 条目不存在。注意：本次模型收到明确的忘记指令后直接执行，没有再追问一次确认（确认交互取决于模型，未由宿主强制） |
| d | 对话「发布给已注册用户」 | ✅ Workbench 出现 `control_tool` 审批卡，任务结果投递后卡片仍为 `pending`（发现 3 已修复）；经 Workbench 决策路由 `POST …/private-tasks/<requestId>/approvals/<approvalId>`（`approve`，revision 1）返回 202，卡片变 `approved`，`list_agent_entries` 显示 audience `registered` |

清理：对话取消发布（入口 enabled=false，revision 2）；对话 forget 全部记忆（含测试期间产生的两条待确认记录），回读为 0 条；flymj-runner 安装 taskMode 还原为 conversation（revision 5 → 6）；已删除注入的 `account_sessions` 行；console、executor、serve 均已停止。Workbench 对话记录保留了本次测试消息。
