# DingTalk Agent and installation operations

VoxLoom separates a reusable **Agent definition** from a conversation-specific
**installation**. One Agent can back many groups, but each group keeps a
different workspace and cannot read another group's knowledge, messages,
coding tasks, actor attribution, or notification state.

For a personal account's selected-group digital twin, see the separate
[personal digital twin guide](personal-digital-twin.md).

## 1. Create Agent definitions

There is one kind of Agent: the general Agent (instructions, model, workspace
directories, bound knowledge bases, Skills, MCP servers). Identity comes from the
requester's plugin connections. Agent limits default to unbounded; Runtime still
applies its investigation safety boundaries:

```bash
voxloom agent add \
  --name "产品助手" \
  --model MODEL_ID \
  --json
```

When `--instructions` is omitted, VoxLoom snapshots its built-in natural-answer
behavior into the new Agent. It leads with the conclusion, integrates available
knowledge without exposing retrieval provenance, and stays explicit about
uncertainty. Pass `--instructions` to customize or replace that behavior. Later
built-in changes never rewrite an existing Agent revision.

Optional limits:

Runtime tracks repeated observations across commands and batches, excluding
command echoes and other receipt metadata. Eight rounds without a new successful
observation close further tool use and request a final synthesis. A run without
an explicit model-turn limit also reaches a synthesis boundary after 128 model
turns. These counters survive compaction and recovery; changing a command or
resuming the same run does not restore the investigation budget. Reaching a
boundary does not prove the task succeeded: the completion gate still checks the
answer, and missing evidence leaves the task incomplete.

Group tasks use one live task card when the connection has a configured, verified
streaming template. Acceptance and safe progress update that card in place; a
public final answer closes the same card. Personal-data results stay private to
the initiator. Unverified connections retain the content-free acceptance receipt
and at most one safe progress notice per minute. Delivery mode is durable for
each admitted task, so an existing task finishes with its original mode.

```bash
voxloom agent add \
  --name "研发助手" \
  --model MODEL_ID \
  --instructions "完成任务并验证结果。" \
  --max-concurrent-tasks unbounded \
  --max-child-agents 8 \
  --max-task-runtime-seconds 1800 \
  --max-child-runtime-seconds 600 \
  --max-tool-calls 500 \
  --json
```

For a knowledge Agent, bind the knowledge bases with the 「知识库问答」 template;
knowledge questions are then answered directly from them (the QA lane). To make a
group or direct chat answer every sender (registered or not) without ever acting,
set that conversation's task mode to `answer_only`:

```bash
voxloom agent add --name "制度问答" --model MODEL_ID --preset kb --knowloom-kb KB_ID --json
voxloom installation task-mode --installation INSTALLATION_ID --mode answer_only --expected-revision N --json
```

An Agent has no capability packs (R11): it works inside its own workspace
directories, and a `read_write` directory is what lets a run write. An
`answer_only` conversation offers no plugin actions, mounts shared MCP servers
with a read ceiling and never creates a task; the Agent `--read-only` flag is
deprecated and ignored (it is still accepted for one release). `--capabilities` and
`--coding-execution-mode` were removed and are refused. Update, enable, and
disable operations require the current Agent revision:

```bash
voxloom agent list --json
voxloom agent show --agent AGENT_ID --json
voxloom agent update --agent AGENT_ID --expected-revision REVISION \
  --instructions "..." --json
```

## 2. Repositories

A member who asks an Agent to read or change a repository does not need any
operator setup. The Agent clones it under `projects/<host>/<org>/<repo>` in its
own workspace, works on a `voxloom/<task-id>` branch and pushes only through the
requester's own `acode` / `gh` connection. There is nothing to register or bind
(R12). See [repositories in the Agent workspace](multi-repository-tasks.md) for
the `gitHosts` and `repoCache` settings and a security follow-up. The durable
coding-task pipeline (Aerie, background coding tasks and the
`coding` / node / pool / job / lease CLI groups) exists only with the optional `coding-pipeline`
feature; see [Aerie coding executor](aerie-coding-agent.md).

## 3. Add and configure DingTalk

Never put ClientSecret in a command argument. Inject it for the single add
operation or enter it through the masked interactive prompt:

```bash
export VOXLOOM_DINGTALK_CLIENT_SECRET='...'
voxloom channel add \
  --name "Company DingTalk" \
  --client-id CLIENT_ID \
  --robot-code ROBOT_CODE \
  --json
```

Configure the published general-answer card and, optionally, a dedicated code
review card. If the code card is omitted, coding work uses the answer card:

```bash
voxloom channel show --connection CONNECTION_ID --json
voxloom channel configure \
  --connection CONNECTION_ID \
  --streaming-card-template-id ANSWER_CARD_TEMPLATE_ID \
  --coding-card-template-id CODE_REVIEW_CARD_TEMPLATE_ID \
  --streaming-card-content-key content \
  --reaction-emoji '👀' \
  --expected-revision REVISION \
  --json
```

Configure the default Agent for newly discovered direct chats separately with
`voxloom channel default-agent`.

Follow [the card setup guide](dingtalk-streaming-card.md) before serving.

### Stream heartbeat and recovery

A quiet Stream connection stays connected while WebSocket pongs or other inbound
frames prove it is alive. Silence alone never triggers a reconnect. The SDK
pings every 8 seconds and normally terminates and reconnects the socket after a
missed pong. Its `TERMINATE SOCKET: Ping Pong does not transfer heartbeat within
heartbeat intervall` line signals that recovery. The SDK exposes no public
socket close/error cause event to the adapter, so VoxLoom cannot reliably label
SDK reconnects as heartbeat termination, socket close, or socket error.

The adapter watchdog is a fallback if the SDK's heartbeat recovery itself stalls.
`VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS` sets the maximum time without proof
of life (heartbeat, frame, or new connection); the default is `90000` ms, roughly
11 missed 8-second pongs. `VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS` remains a
backward-compatible name for the same heartbeat-stall threshold. When both are
set, `VOXLOOM_DINGTALK_STREAM_HEARTBEAT_STALL_MS` wins. The threshold is checked
every 10 seconds; repeated forced reconnects back off from 30 seconds to at most
5 minutes. Proof of life after a force resets the attempt count, while honoring
the current cooldown.

A forced reconnect logs `dingtalk_stream_heartbeat_stalled` at warn level with
`connectionId`, `sinceHeartbeatMs`, and `sinceFrameMs`; before the first heartbeat
or frame, its age is measured from connection establishment. Health reports
`heartbeat stalled; reconnecting`. Clients that cannot report heartbeats are
never forced to reconnect on silence: health retains an idle marker, and one
`dingtalk_stream_quiet` info line per quiet period reports `connectionId`,
`quietMs`, and `heartbeat: "unknown"`. Recovery for those clients remains with
the SDK.

## 4. Discover and bind groups

Start the service and mention the robot once in a group so the Stream adapter
can discover the conversation:

```bash
voxloom serve
voxloom conversation discovered --json
```

Bind one primary Agent. `latest` follows future Agent revisions; `pinned`
keeps an exact immutable revision:

```bash
voxloom conversation bind \
  --connection CONNECTION_ID \
  --conversation CONVERSATION_ID \
  --agent AGENT_ID \
  --revision-policy latest \
  --json
```

All group members may ask the Agent to work on a repository, unless the operator turned that account's task permission
off (see "Who may start tasks, and isolation"). Every accepted task records the source message, originating user, request, immutable
Agent/authority snapshot, Runtime parent and children, integration result, and
completion-notification status inside that installation only.

Pause and resume affect new admission. Rebinding keeps the installation workspace
and task history, but increments its binding epoch and invalidates every existing
foreground Runtime session. The next message gets a new underlying session,
including after A→B→A or unbind→bind. Old pending questions are no longer reachable
from new messages; this does not delete their Runtime records. Old foreground
host-tool authority is fenced as well. An inbox already accepted by Runtime can
still resume its original run under its frozen Agent identity after a crash,
without submitting again. Unbinding retains the workspace for later inspection:

```bash
voxloom installation pause --installation INSTALLATION_ID \
  --expected-revision REVISION --json
voxloom installation resume --installation INSTALLATION_ID \
  --expected-revision REVISION --json
voxloom installation rebind --installation INSTALLATION_ID \
  --agent AGENT_ID --revision-policy pinned --agent-revision AGENT_REVISION \
  --expected-revision REVISION --json
voxloom installation unbind --installation INSTALLATION_ID \
  --expected-revision REVISION --json
```

### First contact, login and connections

A DingTalk staff member (trusted enterprise connection, corporation id present)
needs no registration: the first private message creates their account
(`dt-<corp>-<staff>`, task permission on, no password) and the robot sends one
welcome in the DM. In a group, an unregistered sender who cannot be provisioned
is parked for 30 minutes; the group only sees a short receipt naming the sender
and pointing to the private chat, and the guide itself goes to the DM. Parking and
resuming leave `onboarding.parked|resumed|expired|help_sent` events.

In a private chat a bound member can say:

- 「登录」or 「打开管理台」: a one-time link (10 minutes, single use) that signs
  them into the Console. In a group the robot asks them to message it privately.
- 「连接 a1」, 「连接 GitHub」, 「连接 DWS」: a card with a one-time link to connect that
  work account. A task that was denied because the provider is not connected is
  parked as `unconnected:<provider>` and continues once the connection exists.
- 「关联已有帐号」: a link where they enter the password of an existing Console
  account; the DingTalk identity then moves to it.

Operators control auto-provisioning (`voxloom config set --dingtalk-auto-provision
on|off`, per-corporation cap) in 平台设置 → 运行设置. a1 login completes through a
local callback: the person opens the authorization page, signs in and pastes the
`http://127.0.0.1:PORT/callback?...` address back into the Console form.

### Who a group message runs as

A message is routed by who the sender is, never by what it asks; there is no
intent classification step and no extra model call. A sender who is already
bound to an account, or is a DingTalk staff identity that can be provisioned
now (auto-provisioning is on and the per-corporation cap is not reached), gets
their own private task: the principal is that account, the requester is the
channel member. Everyone else (open subjects, staff without a corporation id,
provisioning disabled or capped) gets the read-only shared run: read
capability only, the Agent's knowledge, the bound shared repositories, web
access and the group's shared Skills and MCP tools, and an instruction to say
plainly that a write or a personal identity needs a private chat with the bot.
That run never creates a task and never sends a registration guide. Each
message records `route.decided` (`self_task` or `shared_read`, with the reason)
in the group-run trace.

When the group shares MCP tools, a member's own task also carries them: reads
run under the share source's identity (the shared tool is callable only up to
the level the sharer confirmed), and a configured account share excludes the member's personal servers. A call above the
confirmed level is refused without switching identities; write
and high-risk calls on shared tools the sharer did confirm still wait for the
initiator's `确认 CODE`, within the per-run (4 writes, 2 high-risk, 16 calls)
and per-hour (20 writes, 5 high-risk) limits. Every routed call writes a
`tool.route` step (identity, reason, principal, requester) to the run's trace.

When the group shares plugins, a member's own task reads them through the
sharer: a plugin action runs under the share
source's connection when the plugin's confirmed level covers the action (reads
always; an action that needs the caller's exact approval counts as a write, and
a write is shared only at a level the sharer confirmed), and the result comes
back to the group task, including when the sharer is the initiator. Personal
connections never take priority over the configured share; actions above its
confirmed level are explicitly refused. A write the sharer confirmed still
asks the initiator for `确认 CODE` privately first, and its result returns to the group. Delegated
calls are capped per run (16 calls, 4 writes, 2 high-risk), re-check the share
on every call (withdrawn, changed or disabled sources are refused), and each
one leaves a `plugin_action_delegated` row in the registry (`plugin_audit`:
principal = the sharer, requester = the member) and a `tool.route` step. The
operator sets the level per plugin in 「共享来源」 or with
`installation share-source set --plugin a1,dws:write`; raising a plugin to
write or high-risk waits for the sharer's confirmation like an MCP tool.

### Who may start tasks, and isolation

A bound or provisioned member may start DingTalk tasks unless an administrator
turned the permission off for that account. The permission is one switch per
account: the toggle on the 帐号 page, or
`voxloom channel users list|enable ID|disable ID`. An account without a record
is enabled. A disabled account gets "管理员已关闭你的钉钉任务权限" (reason code
`sender_not_allowed`) and can still ask knowledge questions. The old
`channelTaskAccess` and `channelTaskUsers` settings are ignored and removed;
at the next Console start every id from `channelTaskUsers` becomes an enabled
record for an account that had none.

The operator's 隔离 setting (运行设置 tab, or
`voxloom isolation show|set --mode shared_host|dedicated_executors --local-execution allowed|disabled`)
decides how the host is shared. `shared_host` (default) runs every admitted
sender on this host. `dedicated_executors` is the multi-user shape: a task is
also refused unless local execution is disabled, the Console and the receiving
process were started isolated, and the sender has a live dedicated executor
whose boundary report is verified (reason codes `local_execution_enabled`,
`console_not_isolated`, `ingress_not_isolated`, `dedicated_executor_required`,
`dedicated_executor_unavailable`, `dedicated_executor_unverified`). Restart
serve and the Console after changing it. There is no per-installation approval
of another account's Agent: a group Agent installed by the operator runs as the
sender. Each `task.admitted` trace step records `isolation_mode` and
`task_permission` (`row` or `default`).

## 5. Passive conversation accumulation

This section applies to the optional `group-memory` feature (off by default;
add it to `VOXLOOM_FEATURES`). Without it VoxLoom retains no passive group
knowledge and runs no Dream; KnowLoom retrieval is unaffected.

For a bound installation, VoxLoom retains every message the provider actually
delivers, including non-mentioned group messages. Strong solution, decision,
suggestion, and issue signals create a pending candidate immediately. Ordinary
non-mentioned discussion is sampled in a bounded semantic window every five
messages. Observer, periodic Q&A and positive-feedback candidates require
confirmation. Reply `确认沉淀 SHORT_CODE` to activate a specific pending entry or
`先不要沉淀 SHORT_CODE` to reject it. The persistent six-character code appears in
the prompt. A bare control works only when exactly one entry is pending; with
multiple entries, VoxLoom lists their codes without changing any entry. These
controls only accept human senders, do not require @, and do not invoke the
foreground Agent.

Dream writes differently (M2, M3): Dream must cite the host's message numbers
for each entry, and entries without valid numbers are dropped. A fact from
several members becomes an active *observation* that is only retrievable
(never profile) and expires with the earliest message it cites. A fact whose
members are all one person, or a convention, waits as pending for a steward or
the operator. Decisions and conventions resting only on sent events or
assistant replies are dropped. Stewards are configured per installation with
`voxloom conversation memory-steward` (see `docs/operators/group-memory.md`).
Entries Dream activated before the upgrade are kept as `legacy_auto`, never
expire, and can be retired in bulk (see `docs/operators/group-memory.md`).
Automatic sources are dropped when their body matches an existing entry or when
it matches a tombstone (rejected, retired, superseded, edited or forgotten
content, exact or near match). A person's `沉淀一下` of a body that was rejected
or withdrawn earlier asks for `恢复记忆 CODE` instead of silently re-creating it.

The semantic observer is read-only. If it fails, strong signals still produce
a local transcript candidate; ordinary discussion remains retained without an
invented conclusion. A confirmed entry is searchable only inside the same
installation. Dream and observer runs have neither `host_skills` nor `robot_push`
authority, even if transcript text requests it and the Agent has a robot binding.

Dream journal states are `completed`, `partial`, `failed`, and `skipped_empty`.
A failed segment stops later segments. Retry preserves segment boundaries, uses a
new attempt for a model failure, and reuses saved successful output after a local
commit failure. New messages form later segments. Missing or expired source
segments are recorded as expired and skipped. Entries, committed segment state,
cursor and derived journal totals commit atomically. Inspect or rebuild with:

```bash
voxloom dream journal --installation INSTALLATION_ID --json
voxloom dream journal rebuild --installation INSTALLATION_ID --json
```

Rebuilding does not rerun the model. Historical journal rows marked `legacy` are
preserved and may coexist with a new derived row on the same day.

The 30-day retention rule applies to VoxLoom's retained conversation messages.
Since M2 an unconfirmed entry expires with its earliest source message (or 30
days after creation without sources), and a Dream observation expires the same
way. Expiry is checked on every read, before the hourly cleanup runs; the
cleanup then marks expired unconfirmed entries forgotten and removes their text,
and clears Dream journal summaries older than 30 days. The cleanup covers paused
and `unbound_retained` installations too. Confirmed entries do not expire.
Personal stores (feature `personal-memory`) follow their own rules. Each store
(account x Agent, including Workbench-only ones with no DM installation) gets a
Dream every day at the Agent's dream time, or at 03:30 server-local time when the
Agent has none (the Console shows the dream-time field whenever `personal-memory`
or `group-memory` is on). A Dream runs at most 6 model chunks per store per day;
the rest wait for the next day and the journal day shows `partial` with a
"daily chunk cap" note. A Dream resolves `platform:default` to the owner's current
default model like a dispatch does. A personal observation lives 90 days and every
injection or tool read renews it; pending entries keep 30 days and confirmed
entries never expire. The hourly cleanup also covers personal stores: expired
entries, the outcome index bound, the memory outbox, and a cap of 2,000 active
entries (the oldest observations are retired first, never confirmed ones).

Runtime session/submission history has no VoxLoom lifetime. Rebinding
invalidates reuse; it is not physical deletion of Runtime history.

VoxLoom requires agent-core 0.1.8's host memory isolation options. It disables
Runtime-native `memory.*` tools and Experience startup lessons, failed-tool
guidance, hit records and terminal queue writes. Startup refuses a Runtime that
does not acknowledge either option. Installation-owned dynamic knowledge and
ordinary session history continue to work; existing Runtime memory and Experience
files are not deleted. An old paused run whose pinned tool catalog includes the
removed memory tools may fail closed when resumed; its catalog is not silently
rewritten.

`voxloom doctor --json` reports what Runtime's own memory store still holds as
`runtimeNativeMemory`: `status` (`absent`, `present` or `unreadable`), the total
`records`, counts `byScopeKind` and `byStatus`, and any legacy JSON file names.
It never prints record content, record IDs or scope identities, and it never
deletes anything. VoxLoom no longer reads these rows. Deleting them is an owner
decision; to do so, stop every VoxLoom instance (service, CLI and `tick`), back
up the data directory, then remove `<data-dir>/runtime/memory/` (the
`memory.sqlite3` file with its `-wal`/`-shm` companions and any legacy JSON
files). This does not touch installation dynamic knowledge, which lives in each
installation's workspace database. Experience lessons under `$AERIE_HOME` (by
default `~/.aerie/experience`) belong to that user's Aerie, not to VoxLoom;
VoxLoom ignores them and does not delete them.

Two Runtime context paths are intentionally left on. Reusing a Runtime session
replays that session's earlier turns (`conversation_memory`); rebinding
invalidates the installation's foreground sessions, so a newly bound Agent never
inherits the previous Agent's history. Before reusing a foreground session
VoxLoom also checks memory (see `docs/operators/group-memory.md`). Since M4 the
check is precise: the session is fenced and replaced when an entry it was
given (or read) stopped being active, expired, or changed, or when a forget
has happened since. Sessions from before the M4 upgrade are never reused. `transcript.recall` reads only the
current run's own transcript and is not a cross-session channel.

This behavior applies only to messages DingTalk delivers to the application.
The robot Stream callback does not by itself prove that an organization sends
all ordinary, non-mentioned group traffic. Verify that provider capability in
the live tenant; otherwise use the required enterprise event subscription or
explicitly address the robot.

## 6. Inspect and control coding tasks

This section applies to the optional `coding-pipeline` feature. Without it,
repository work is an ordinary Agent run (see section 2) and appears in the run
records, not as a coding task.

An unscoped list intentionally shows only aggregate states:

```bash
voxloom task list --json
voxloom task list --state running --json
```

An installation-scoped list exposes task IDs and non-content metadata. One
exact task query exposes attribution, the original request, Runtime child
receipts, integration events, and notification state:

```bash
voxloom task list --installation INSTALLATION_ID --json
voxloom task show --task TASK_ID --json
```

Cancel or retry with the task's current task and attempt revisions. A failed
or cancelled attempt is immutable; retry creates a new attempt with a fresh
permission snapshot. Only an anchored reply to an active `waiting_user` card
resumes that same attempt:

```bash
voxloom task cancel --task TASK_ID --expected-revision REVISION --json
voxloom task retry --task TASK_ID --expected-revision REVISION --json
```

## 7. Completion notification behavior

Terminal and attention notifications are independent from Aerie execution and
code integration. Protocol-v3 background tasks send one concise reply to the
original question with the understood intention and task breakdown, then one
finalized result reply after settlement. Each delivery has a stable provider
idempotency key, so restart after a provider call cannot create a second visible
message. Direct-originated work remains in that chat; group work remains
attributed to the original sender.

`waiting_user` is an attention state. A useful executor partial is already a
terminal `completed · with gaps` result; empty output is `failed`. Channel
messages and main-Agent memory read only the public result projection. Raw
execution output, errors, worktree receipts, and absolute repository paths
remain private operator detail.

Finalized result cards use the title area for a meaningful state such as
“代码分析完成” or “代码修改完成”, the body for the result, and only 👍/👎 actions
in the footer. Reactions and optional bounded comments are immutable feedback
events linked to the delivery, attempt, and result. Positive result feedback
may become a pending knowledge hint; it does not silently change the answer.

Legacy protocol-v1 rows keep their previous direct-first notification and
group fallback behavior. Migrations are forward-only and do not rewrite those
existing task rows.

The current organization-group API request has no documented native at-user
field. The fallback therefore includes textual `@DisplayName` attribution but
must not be described as a guaranteed DingTalk mention notification until a
documented provider mechanism is implemented and live-tested. The direct
message is the supported individual reminder path.

## 8. Diagnose and extend Channels

```bash
voxloom doctor --deep --json
```

Deep diagnostics verify capability defaults, assistant/coding authority
separation, foreground responsiveness during a coding task, per-installation
task isolation, expired task/notification lease recovery, and rebind
continuity. They also report the Aerie executable digest, CLI/Runtime contract,
model readiness, data-identity lease policy, resumable task count, and path
firewall canary without printing executable or data locations. Provider credentials, actor identities, requests, and repository
paths are not printed by default diagnostics.

Future Feishu or other adapters implement the provider-neutral
`ChannelAdapter` contract: connection lifecycle, health, normalization,
reaction, streaming presentation, and proactive send. Agent definitions,
Runtime routing, task storage, and knowledge isolation must not branch on
DingTalk or expose provider identities to Flyclaw Runtime.

The local and compiled gates do not prove the provider behavior above. Keep
real DingTalk callback, card, reaction, acceptance, group summary, and direct
detail evidence as a separate redacted live acceptance receipt. Run
`bun run gate:coding:live -- --provider dingtalk --data-dir DATA --installation ID`
and verify the original-reply relationship, meaningful title/body, and absence
of a loading card.

## 9. 排查一条消息

每条钉钉消息从收到起带一个 correlation id（即 inbox id），它写进收件账、任务、
trace 的每一行、出站投递行和 MCP 审计行。拿到钉钉的 message id、intake id、
correlation id 或 delivery id 中的任意一个：

```bash
voxloom channel inspect MESSAGE_OR_CORRELATION_ID          # 一条时间线
voxloom channel inspect MESSAGE_OR_CORRELATION_ID --json
voxloom personal trace --correlation CORRELATION_ID        # 这条消息的全部 trace 文件
```

`channel inspect` 依次给出：收件 → intake（`parked_at`、原因 `unregistered` 或
`unconnected:<provider>`、过期时间、续跑次数）→ 身份（`authority.resolved`：主体与
请求人）→ 路由（`route.decided`：`self_task` 或 `shared_read`）→ 任务 →
工具路由（`tool.route`）→ 投递（每次尝试的 HTTP 状态与钉钉错误码，例如
`dingtalk_oto_not_allowed` 表示这位用户没有收过机器人的私信，需要他先私聊机器人）。

两种 trace 布局，都是每个 correlation 一个 jsonl 文件，写入失败会计入
`trace.append_failed`（每进程计数，`voxloom doctor` 的 `traceAppendFailed` 显示）：

- 个人任务：`<data root>/traces/personal/<userId>/<taskId>.jsonl`，个人私聊或群里以本人身份运行的任务都在这里。
- 群里的共享只读运行：`<data root>/traces/installations/<installationId>/<correlationId>.jsonl`；
  运营者也可在 `GET /api/admin/v1/installations/:id/traces[/:correlationId]` 读取。

审计在注册表里：`mcp_audit` 记录每次 MCP 调用（所有级别与结果，含 `principal_account_id`
和 `requester_subject_id`），`plugin_audit` 记录共享插件的代发调用（主体为共享人，请求人为成员）；
共享的申请、确认、撤回和确认失效写入帐号审计（`share.requested|confirmed|declined|withdrawn|confirmation_invalidated`）。
Trace 与审计只有标识符和摘要，不含凭据；一次性登录链接的令牌在日志和 trace 中已脱敏。

进程日志是 `<data root>/logs/voxloom.log`（`serve`、`console`、`app` 都会写），JSON 行带
`component` 与 `correlation_id`；帐号工作进程的输出由根进程回收并带上 `account_id`。
`VOXLOOM_LOG_LEVEL=debug|info|warn|error`（默认 `info`）控制阈值；重复的警告会限频。

排查顺序：先看 `channel inspect` 里消息停在哪一步；停在 intake 且有 `parked_at` 说明在等
注册或连接工作帐号（等待窗口 30 分钟）；有任务但没有投递行说明运行本身失败，看任务 trace；
有投递行但状态失败，看错误码。


### 群共享身份的执行边界

群配置帐号作为共享来源后，所有成员（包括共享人本人）都优先使用该共享来源。
插件和 MCP 工具只按本群确认的范围执行；未共享、权限不足、来源失效或已撤回时明确拒绝，
不会自动改用发起人的个人帐号。共享任务结果回群，写操作的确认仍在私聊进行。

共享任务使用独立会话上下文，不自动挂载发起人的个人知识库、个人 MCP、原生命令包或机器。
子 Agent 调用以及个人配置、定时任务和 MCP 发现入口在此范围内不可用，避免间接带入个人资源。
完整身份共享（插件的 `confirmedLevel=high`）会将共享帐号已安装插件的命令和文档接入执行器。
命令由共享帐号的快照、凭据代次与宿主执行通道运行，Agent 可以自行查看帮助、选择命令；不需要逐条加入固定动作目录。
这包括 a1 的 `repo mr view`、`repo mr diff`，也包括目录中未枚举的其他插件功能。
既有只读共享不会自动扩大；完整授权由共享帐号本人一次确认。撤回授权会中止在途调用并阻止输出继续交付。
普通 Bash、本地文件处理、构建和测试不需要帐号身份，保持可用；需要登录的插件调用使用群共享身份。

失败卡使用 Console 中的实际任务编号；没有生成结果时只提示失败与执行轨迹，不提示存在私聊结果。

### Personal action availability and diagnostics

The production fixed `personal_tools` adapter implements only the DWS actions.
A1/Code legacy action descriptors are retained for history, validation and test
adapters, but are omitted from production executable catalogs and run policies;
readiness and authorization return `personal_provider_unavailable` for them.
Use the installed plugin's general CLI under the configured shared identity.
An empty per-run services/plugins view means no entry point was granted in that
run; it does not establish that the source account is disconnected.

Personal result bodies remain private. The Runtime preserves only the literal
operational categories `personal_provider_unavailable`,
`personal_shared_scope_required`, `personal_authority_changed`, and
`personal_executor_unavailable`. Unknown provider codes and all free-form details
remain redacted. `personal_call_redacted` is not evidence of expired credentials.

### One group card with a bounded progress window

Shared-identity group sessions, and the initiator's direct card, show settled
public progress in the existing stream card. The window holds at most ten
lines, one trace per line, each at most 120 characters. A progress entry that
contains newlines counts as one visible line per line. When more than ten
lines are visible, the oldest lines scroll off and the newest stay. The
durable Console event log retains the original text in full. Model reasoning
and raw tool arguments are never used as progress text. Each line is a host
trace of a confirmed fact — which step finished, and what it returned or how
it failed — without an extra model summarization call and without a fixed
「正在核对…」 sentence. The live card does not fall back to a canned stage
line while the run is active. User-facing replies are instructed to be Chinese
unless the host has set a reply language for that sender.

The current answer replaces the progress window while streaming. On completion
the card retains the final answer and a link to the complete Console history.
The current DingTalk markdown template has no verified native collapse control,
so history is hidden on the card rather than represented as a truncated fold.
Legacy/private group sessions retain final-only disclosure; shared session
proof, taint, request revocation and epoch checks still gate all live bodies.

个人记忆（`personal-memory`）只注入单聊与工作台任务；群内任务不注入发起成员的个人记忆，因此群里仅用本群授权知识库的提问结果可直接回群，而任何个人上下文（非群授权知识、个人 MCP 数据、已放行的个人操作）仍会使结果转为私聊交付。
