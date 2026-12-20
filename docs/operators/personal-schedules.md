# 个人定时任务与钉钉会话投递

个人定时任务由当前账号发起，使用当前 Agent，在独立任务中定时运行。默认结果留在「我的任务 → 任务」；「我的任务 → 定时任务」显示计划、Agent、下次运行、结果去向和最近投递状态，点击计划可查看授权时间与最近五次运行。平台模式不能读取个人计划。

## 创建与变更

在与 Agent 的对话中说明计划及结果去向，例如「每天 9 点检查构建，结果留在任务页」或在钉钉私聊中说「每天 9 点检查构建，结果发到当前对话」。Agent 通过 `agent_self.schedule_create` 创建计划：

```json
{
  "message": "检查构建并总结异常",
  "schedule": { "kind": "daily", "time": "09:00", "timezone": "Asia/Shanghai" },
  "destination": "conversation"
}
```

`destination` 可为 `task_page`（默认）或 `conversation`。会话投递只绑定当前任务经宿主验证的钉钉私聊或群聊，工具参数不能指定其他会话、连接、机器人或收件人。网页、Workbench、缺少可信会话信息的旧任务不能选择会话投递；返回 `self_destination_unsupported`，可选择任务页。定时运行本身不能再创建或变更计划，也不能借用原始钉钉身份建立新投递目标。

无法绑定会话时，`self_destination_unsupported` 的 `details.reason` 为 `no_conversation_source`（网页、Workbench 或普通 routine 来源）、`scheduled_run`（已绑定的定时运行试图再次绑定）或 `legacy_source`（旧任务未记录会话类型），并返回 `supported: ["task_page"]`。工具描述保留两个目标的静态枚举，宿主在每轮「关于你自己」中列出本次真正可用的目标及原因。`self_schedule_forbidden` 会带 `reason: "not_shared_identity_owner"`。`self_schedule_not_found` 对不存在、已删除和其他账号的计划返回相同结果，不透露外部计划是否存在。

群投递只允许当前群共享身份的所有者创建、修改（继续向群投递的修改）或恢复。其他成员不能借用群共享身份管理计划；身份归属变化后这些操作返回 `self_schedule_forbidden` / `not_shared_identity_owner`。计划发起者始终可以暂停、删除自己的计划，或把投递改回任务页——这些操作只会停止群投递；每次运行前也会重新核对共享身份，失效时回退任务页。

创建回执包含 `schedule_id`、`revision`、`next_run_at`、计划摘要和脱敏的 `destination`。Agent 应原样说明回执中的时间及修订号。通过 `schedule_list` 读取计划，通过 `schedule_update` 更新消息、时间或 `patch.destination`；更新、暂停、恢复和删除都需要当前 `expected_revision`。修订冲突应重新读取，避免覆盖其他变更。把去向改成 `conversation` 时，宿主重新绑定当前可信会话并记录新的授权时间。

最短运行间隔为 15 分钟，每个 Agent 最多保留 20 个未删除计划。停用的计划仍占用该 Agent 的名额。服务停机期间错过多次时只处理最近一次，较早记录为 `missed_while_down`，不会集中重放所有任务。

## 后台任务（run_in_background）

`agent_self.run_in_background({mission, report_to?})` 让会话中的 Agent 把长任务转入后台，前台这一轮可立即结束、释放会话通道。宿主为此创建一个 1 秒后触发的 `once` 个人计划（时区 Asia/Shanghai，`message` 即 `mission`），沿用与 `schedule_create` 相同的执行来源与 AI 卡片投递；后台运行没有当前对话上下文，`mission` 必须自包含，并按创建者当时有效的权限执行。

- 投递位置：显式 `report_to` 按 `schedule_create` 的规则绑定，不可用时返回 `self_destination_unsupported` 或 `self_schedule_forbidden`。省略时依次尝试 conversation、initiator，都不可用则回退到 Console 任务页（task_page）。
- 群投递仍受共享身份所有者限制，规则与 `schedule_create` 完全一致，不放宽。
- 可用性同定时任务操作：routine 来源（`self_scheduled_run`）和数字分身来源（`self_delegated_run`）不可用。
- 已触发完毕的一次性计划（`once`、不再有下次运行、且没有 pending 的运行或投递）离开活动列表（`schedule_list`、Console 视图）并且不再占用该 Agent 20 个计划的配额；仍可按 id 用 `schedule_get` / `schedule_history` 查看。尚未触发或仍在投递中的计划照常计数。

## 读取投递回执

Console 的 `GET /api/auth/v1/personal-schedules` 返回每个计划的 `destination` 和 `lastDeliveryOutcome`；`GET /api/auth/v1/personal-schedules/:id/runs?limit=5` 返回每次运行的 `deliveryOutcome`。`schedule_list`、`schedule_history` 的 self 工具回执使用对应的 `last_delivery_outcome`、`delivery_outcome` 字段。

会话目标只展示 `kind: "conversation"`、`provider: "dingtalk"`、`conversationKind: "direct" | "group"`、`conversationId: "…1234"` 和 `consentAt`（Unix 毫秒授权时间）。Console 显示「钉钉私聊 …1234」或「钉钉群 …1234」。原始会话 ID、连接与安装 ID、收件人身份和授权请求 ID 不进入公开回执。任务页目标仅为 `{ "kind": "task_page" }`。

| 回执 | Console 文案与处理 |
| --- | --- |
| `pending` | 等待投递；尚无运行时也使用此初始值。任务页计划不代表有钉钉发送待执行。 |
| `delivered` | 已投递；渠道已接受发送，不表示对方已读。 |
| `fallback:binding_invalid:<reason>` | 已回退任务页，说明绑定或身份失效原因，不重试。 |
| `fallback:send_rejected:<reason>` | 已回退任务页，发送被拒绝或上次发送结果不确定，不重试。 |
| `fallback:private_result` | 已回退任务页，群结果含私人资源，不向群投递，不重试。 |

`outcome` 的 `created` 仅表示任务已创建，投递是否成功应读取独立的 `deliveryOutcome`。回退后到「我的任务 → 任务」查看结果，不要通过新建计划或改变发送键重试同一次投递。已解绑的收件人、停用或改变的会话绑定、停用或改变的连接、失去当前群共享身份所有权，都会阻止发送。

暂停、删除以及变更目标会对已排队和发送中的任务重新校验，阻止失效后的后续渠道投递。暂停或删除不能撤回渠道已经接受的内容。发送结果不确定时保留任务页结果，不重复发送。

## 验证边界

测试使用临时本地存储和假的钉钉发送器。自动化回执不代表已向真实钉钉会话投递，部署验收需区分本地验证与真实渠道回执。
