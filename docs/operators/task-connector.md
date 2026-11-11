# 外部任务连接器（task-connector）

默认关闭的功能。开启后，Console 根进程按 `task-connector.json` 的实例轮询外部任务系统，
认领符合条件的任务，把每次执行作为一个普通的个人 Agent 任务（来源「外部任务连接器」，
在 Console 个人任务页可见）运行，并把进展、提问、结果按配置回写外部系统和内网会话。

## 开启

1. 构建/运行环境加入功能：`VOXLOOM_FEATURES=...,task-connector`（只在根 Console 进程生效，帐号 worker 不启动）。
2. 在数据根目录放置 `task-connector.json`。文件缺失或没有实例：不启动；文件无效：Console 打印一行
   `task-connector not started: ...` 并不启动（不会部分生效）。
3. 重启 Console。状态库在 `<数据根>/control/task-connector.sqlite`。

只读接口（需登录 cookie，仅 GET；功能关闭时 404 `feature_disabled`）：

- `/api/auth/v1/connector-tasks?state=&instance=&limit=&before=`
- `/api/auth/v1/connector-tasks/<taskId>` 与 `/<taskId>/events?after=&limit=`（按游标重复请求即长轮询）
- `/api/auth/v1/connector-instances`

可见性：帐号只能看到自己担任 `router.userId`、`run.userId` 或 `feedback.userId` 的实例及其任务，其余一律 404。

## 配置字段（`task-connector.json`）

顶层：`schemaVersion`（1）、`allowLocalTasks`（默认 false：没有外部链接的任务不执行）、`instances`（最多 16 个）。

每个实例：

| 字段 | 含义 |
|---|---|
| `id` | 实例 ID（小写字母开头，字母数字和 `-`） |
| `connector` | 连接器实现：声明了 `taskConnector` 的插件 ID，或内置 `reference` |
| `enabled` | 是否轮询，默认 true |
| `observeOnly` | 只报告将要接的任务，不认领、不执行，默认 true |
| `settings` | 对宿主不透明，交给连接器（项目空间、过滤条件等） |
| `router.userId` | 路由器使用哪个 VoxLoom 帐号已连接的外部帐号读写；`dedicatedAccount` 表示该外部帐号只被路由器使用 |
| `run.userId` / `run.agentId` | 谁来执行：一个 VoxLoom 帐号及其一个 Agent（必须存在且启用） |
| `statusMap` | 外部原始状态到执行状态；未列出的状态为 `unknown`，永不执行 |
| `statuses` | 路由器写回的原始状态：`inProgress`（必填）、`waitingInput`、`done`、`released` |
| `dispatchers` | 谁能派单：`mode`（`allowlist`/`any`）、`actors`、`role`（creator/assignee/updatedBy） |
| `continueMarker` | 已结束或运行中任务上，允许的人写下这段文字表示要求继续 |
| `cancelOnExternalClose` | 外部任务关闭时取消 Run，默认 true |
| `maxConcurrent` / `pollIntervalSeconds` | 并发上限、轮询间隔（10-3600 秒） |
| `writeback` | 回写策略：`progress`（none/summary）、`content`（notice 仅固定句子 / truncated / full）、`maxChars`、`redact`（正则，命中替换）、`progressIntervalSeconds` |
| `feedback` | 内网反馈：`channel`（`none`/`dingtalk`/`workbench`）、`userId`、`agentId` |
| `create` | 是否允许普通 Agent 运行（非分身）通过该实例创建外部任务：`enabled`（默认关）、`initialStatus`、`users`（除 router/run 账号外还允许哪些账号）、`claimOwn`（本 router 是否接自己建的单，默认否）。`writeback.content = notice` 时拒绝建单 |

反馈通道：`dingtalk` 通过 `feedback.userId` 的钉钉绑定身份发私聊，需要该人至少给机器人发过一次消息（作为投递锚点），
否则投递失败并记录日志；`none` 不发送；`workbench` 目前不支持（返回失败并记录日志）。

## 示例：内置 `reference` 连接器

`reference` 是文件支撑的演练用任务板，不对应任何真实系统，用于在接入真实系统前走通整条链路：
手工编辑 JSON 文件，观察路由器接单。

```json
{
  "schemaVersion": 1,
  "instances": [
    {
      "id": "rehearsal",
      "connector": "reference",
      "enabled": true,
      "observeOnly": true,
      "settings": { "file": "/var/lib/voxloom/reference-board.json" },
      "router": { "userId": "11111111-1111-4111-8111-111111111111", "dedicatedAccount": true },
      "run": { "userId": "11111111-1111-4111-8111-111111111111", "agentId": "helper" },
      "statusMap": { "todo": "claimable", "doing": "in_progress", "blocked": "waiting_input", "done": "closed" },
      "statuses": { "inProgress": "doing", "waitingInput": "blocked", "done": "done", "released": "todo" },
      "dispatchers": { "mode": "allowlist", "actors": ["alice"], "role": "creator" },
      "cancelOnExternalClose": true,
      "maxConcurrent": 1,
      "pollIntervalSeconds": 60,
      "writeback": { "progress": "summary", "content": "truncated", "maxChars": 2000 },
      "feedback": { "channel": "dingtalk", "userId": "11111111-1111-4111-8111-111111111111" }
    }
  ]
}
```

（`statusMap` 的右侧取值以 `src/plugins/task-connector-contract.ts` 中的 `TASK_EXECUTION_STATES` 为准。）

## 上线顺序

1. 先 `observeOnly: true`：在 `connector-instances` 看 `health`，在 `connector-tasks` 看哪些任务被记录为 `observed` 及原因（`note`）。
2. 确认派单人白名单、状态映射、回写内容策略（先用 `notice`）符合预期后，再改 `observeOnly: false` 并重启。
3. 先 `maxConcurrent: 1`，观察一轮完整的认领、执行、回写后再放开。

## 未验证项

- 与任何真实外部系统的联调（本文档只覆盖 `reference`）。
- `feedback.channel = "workbench"` 未实现。
- 钉钉反馈需要锚点会话，未在真实钉钉连接上验证投递。
- Run 结果文本在 Console 重启后依赖持久的运行事件日志（`finalBody`）；日志过期后结果文本可能为空。
- Agent 创建外部任务（`task_connector.create_task`，实例 `create.enabled`）已接线，但没有经过真实执行进程的端到端测试。
- `admitConnectorTask`（Run 落到个人任务）只有带桩的单元测试，没有真实执行进程的端到端测试。

## Aone 适配器

插件 ID `a1`（`plugins/a1/task-connector/adapter.ts`，经原生 `a1` CLI）。实例里写 `"connector": "a1"`，
`router.userId` 必须已在「我的账号」连接 A1 账号。宿主以该账号发起 CLI（不经过模型）。

**整体未在真实 Aone 上验证。** 仓库里只有 `project workitem get <id> -f json` 一条命令有文档依据，
其余命令形状和输出字段都是推测；因此适配器的全部能力都声明为 `verified: false`，
可在 `/api/auth/v1/connector-instances` 的 `capabilities` 里看到。

`settings`：

| 字段 | 含义 |
|---|---|
| `projectSpaceId` | 必填，轮询和建单的项目空间 |
| `assignee` / `labels` / `statuses` | 可选的列表过滤条件 |
| `pageSize` | 每页条数，1-100，默认 20 |
| `commands` | 覆盖任意一条命令模板（`whoami`、`list`、`get`、`comments`、`addComment`、`setStatus`、`create`），值为 argv 数组，可用 `{project}` `{id}` `{body}` `{status}` 等占位符。真实 CLI 与推测不符时在这里改，不需要改代码 |
| `capabilities` | 只能降级为 `"none"`，例如 `{ "claim": "none" }` 让实例只观察不接单 |

降级路径（相对评审里的强保证）：

- 接单是**检测型**，不是原子的：先读、写状态、留带操作标记的评论、再读回确认。能发现冲突，关不掉人和 router 同时改状态的窗口。
- 活动 ID 在 CLI 输出没有原生 ID 时由作者、时间和正文推导；评论被编辑后会被当作新活动。
- 不支持编辑评论，进展按间隔追加新评论。
- 正文经 argv 传递（宿主发起的启动路径不支持 stdin），单条上限约 7000 字节，超出截断，操作标记保留。
- 写操作是否需要 CLI 交互确认未知；如果需要，写入会失败并在出站操作里留下错误。

接真实 Aone 前请先做评审第 5 节的能力探测，按结果修正 `commands`，并保持 `observeOnly: true` 跑一段时间。
