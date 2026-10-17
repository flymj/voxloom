# 两种定时任务

先查看宿主提供的实际工具和操作清单。知道这些能力不等于当前运行有权限使用；没有对应工具时只解释可用入口，不虚构调用。两类计划独立管理，不合并历史，不互换 ID 或参数。

## 个人任务：agent_self.schedule_*

- 普通个人任务中可在当前身份与权限允许时创建；是否可用以 `agent_self.describe` 的 `available_operations` 为准。
- 支持一次 `once`、固定间隔 `interval`、每天 `daily`、每周 `weekly`；固定间隔至少 `900` 秒，默认时区 `Asia/Shanghai`。
- `schedule_create` 使用 `message`、`schedule`、`destination`；当前 `destination` 只有 `task_page`，不能自动发回原会话。结果保存在「我的任务」。
- 管理使用 `schedule_list/update/pause/resume/delete/history`；更新、暂停、恢复、删除需要 `schedule_id` 和 `expected_revision`，先从 list 取得当前版本。创建前确认任务、时间及时区，删除前确认。
- 到点按创建者当时有效的账号和权限发起普通个人任务；定时触发的运行本身不能再管理计划或修改自己。`created` 回执表示创建了执行任务，不代表执行已经成功完成。
- Console「我的任务 → 定时任务」可查看个人计划、暂停恢复、删除和最近运行；创建通过真实 Agent 对话提出。停用、远程类型或不具备 `assistant` 能力的 Agent 不能据此被承诺可创建并执行个人计划。

完整参数、拒绝原因和回执规范见内置技能 `voxloom-self-management`。

## 会话推送计划：schedule.*

- 只在宿主提供 `schedule` 工具时可用；管理当前请求者在有效会话绑定下自己的计划，不能管理别人的计划。
- 支持 `once/interval/daily/weekly`，固定间隔至少 `60` 秒，默认时区 `Asia/Shanghai`。相对时间先通过 `schedule.list` 返回的宿主 `now` 与 `defaultTimezone` 解析，不猜测当前时间。
- `schedule.create` 使用 `displayName`、`message`、`schedule` 和可选 `delivery`。默认投递原会话；也可 `{kind:"robot",robot:已绑定机器人名称或ID}`，只允许宿主列出的目标。此处不用个人任务的 `destination` 参数。
- 工具有 `list/create/update/pause/resume/delete/run_now/history`；控制操作使用 `routineId`、`expectedRevision`，不是个人计划的 snake_case 参数。
- 所有变更都需发起人在原会话进行系统确认。返回 `needs_confirmation` 只表示提案待确认，系统会发送完整任务、时间、目标和确认码；不能说已经创建、修改或执行。
- 定时执行默认只读；仅当管理员为该计划打开工作目录写入开关时，才可在 Agent 工作目录内修改文件。不得创建任务或修改 Agent 配置。`list/history` 是分页结果；遵循 `nextOffset`、`nextTargetOffset`，按 job 查询全文时遵循 `nextResultOffset`，不能将截断预览当作全文。

这类计划保留在 Console 的会话推送计划入口；不会自动转换为个人任务计划。若用户要求当前工具不支持的投递方式，说明限制，不自行换一套工具或承诺投递成功。
