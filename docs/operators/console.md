# VoxLoom local console guide

The local console is the normal visual surface for setting up and operating
VoxLoom. It is embedded in the same compiled TypeScript executable as the
message service. It does not start Python, a frontend server, a Runtime
sidecar, or a cloud control plane.

## Start and stop

For a1 login, open the authorization page, finish signing in, then copy the
complete `http://127.0.0.1:PORT/callback?...` URL from the browser address bar
back into the login form and submit it. A browser connection error on that
callback page does not prevent copying its address.

The data directory may be beneath a shared mount such as `/mnt/ssd` whose
ancestor is group/world writable. The data root itself must remain owned by
the service user and not group/world writable; control and auth directories
and credential files retain their private permissions.

A DingTalk staff member (an enterprise identity on a trusted connection) who
messages the robot gets an account automatically: no username or password step.
The robot sends one welcome in the private chat and the request runs. Console
registration stays available, and the account page offers an optional password
for such accounts. `voxloom config set --dingtalk-auto-provision on|off
[--max-auto-accounts-per-corp N|none]` (or Settings, run settings) turns this
off or caps auto-created accounts per corporation; non-enterprise (`open`)
senders are never given an account. The same corporation and staff id on a
second connection joins the existing account. Accounts show their origin on the
operator account page.

New accounts registered in Console or Workbench are enabled and automatically
receive DingTalk task permission. Operators can still revoke that permission.
To attach an existing password account to a DingTalk identity, the person
messages the robot privately and sends **关联已有帐号**. The robot replies with a
one-time link (10 minutes); they sign in once with that account's password, and
the identity moves to it. An auto-created account that has no data yet is merged
away (its empty tenant directory is removed); otherwise it stays and the person is
told to ask the operator. The robot confirms with a private notice naming the
account. On the account page, 钉钉身份 lists the bound identities (自动 or
已关联); linked ones can be released with 解除, but the last identity of a
DingTalk-created account cannot be (it would be unreachable). The old
generate-a-code binding flow is gone.

Build VoxLoom, then start the console against the same data directory used by
the message service:

```bash
bun run compile
./dist/voxloom --data-dir /path/to/voxloom-data console
```

The process prints one local URL. Open the complete URL, including its
`#token=...` fragment, in a browser on the same computer.

- The listener defaults to `127.0.0.1`. Pass `console --host 0.0.0.0` to
  expose it to the local network; anyone who can reach the port still needs
  the token, so only do this on a trusted network.
- The token exists only in the console process and the current browser page.
- The browser removes the fragment from the address bar and saves the token in
  the browser's local storage, so a refresh or a later visit reopens the
  console without pasting the token again.
- If no token is stored, the console shows a sign-in screen; paste the token
  from the startup URL there.
- If the API rejects the stored token (HTTP 401), the console clears it and
  returns to the sign-in screen.
- Do not share the startup URL or copy it into tickets, chat, screenshots, or
  logs. Anyone with access to the same browser profile can read the stored
  token, so only use this on a trusted machine.
- The console token is stored in the data directory and reused across restarts.
  After the first successful sign-in, the browser keeps it in local storage, so
  later visits do not ask again unless the token file is deleted.
- Stop the console with `Ctrl-C`.

An alternate local port can be selected with `console --port 47822`. The
console can run while `voxloom serve` is active. Both use the same durable,
revision-checked operations; neither process owns a private configuration
copy.

Long DingTalk group answers carry a signed "打开完整报告" link to the console's
`/reports/<taskId>` page. To make that link openable from a phone or any external
client, start the console with `console --public-origin https://…` — the public
HTTPS origin clients actually use. The console publishes that origin into the
data directory and `voxloom serve` discovers it automatically when it signs
links; no environment variable is needed, and the console may start before or
after serve. Only a public origin is published: the default loopback address is
not, so phones never get a dead link. Without `--public-origin`, long answers
fall back to in-card truncation plus continuation messages and no report link is
generated.

## Navigation: two shells

The console shows one of two shells, chosen by who signed in. The principle is
that the operator configures groups and the platform, and a person configures
only themselves.

**Participant shell** (a signed-in account): 首页 · 我的任务 (tabs 任务 / 定时任务)
· Agents · 个人资源 (工作帐号 / MCP / Skill / 知识库) · 会话 · 共享给群. The
account menu at the bottom of the sidebar holds 我的账号 (DingTalk identities,
optional password), 设置 and 退出登录. 设置 shows only 模型与供应商, 网页搜索
(Exa / Brave keys) and 帐号与密码 (a link to 我的账号). 会话 is a read-only view
of the direct chats and groups you are in: which Agent answers, the reply mode,
the effective 网页访问 value and what is shared. Binding, pausing and unbinding
a session are operator actions. A personal Agent is a local Agent; QCA and A2A
options, chat-access scope, code-path disclosure and the
service profile are not shown.

Personal accounts can select **分享 A2A** on an enabled Agent in the Agents list
to publish it and generate a Flybots invite with a QR code and a copyable
connection. The key is scoped to that Agent and can be revoked in
**我的账号 → 访问 Key**. Flybots can import the connection as a Remote A2A Agent.

For a multi-account Console, set `VOXLOOM_CONSOLE_A2A_SHARED=1` and configure
`VOXLOOM_PERSONAL_A2A_ORIGIN` (the reachable HTTPS origin with an explicit port),
`VOXLOOM_PERSONAL_A2A_CERT`, and `VOXLOOM_PERSONAL_A2A_KEY` (PEM files).
This listener serves A2A; the Console stays on its configured origin. On a
single-owner Console, use the existing `VOXLOOM_PERSONAL_A2A_OWNER` setting
instead of shared mode.


**Operator shell** (the console token): 用户与授权 (帐号 / 用户组 / 平台 Agent /
协作团队) · 供给 (平台供给 / 知识库 / MCP 服务 / Skill 库 / 执行机器)
· 群接入 (会话管理 / 帐号接入概览 / 入站连接 / 推送机器人) · 运行与健康 (需要处理 /
任务看板 / 运行记录 / 诊断 / 定时任务 / 主动广播) · 平台设置. 平台设置 holds the
platform model catalog and 运行设置: 群聊并发数, 编程简报超时与结算余量, 无沙箱写入,
钉钉自动建号, 隔离, 代码仓库主机 (`gitHosts`, the hosts a run's shell may clone from or push to) with the checkout cache limits (`repoCache`), 知识服务地址 and the QCA executor; 网页访问 is its own tab. The Skill
source hosts and discovery directories (`skillSourceHosts`, `skillRoots`) are under
供给 → Skill 库. The session editor keeps 回复方式 and 网页访问 at the top and puts
the revision policy and (with `group-memory`) the dream time in a collapsed 高级
fold. Old participant links to a moved page open the same page in the operator
shell, or the nearest personal page for a participant; the CLI and HTTP API are
unchanged.

## Understand the objects

The console deliberately separates a reusable Agent from a running instance:

- **Agent** is a reusable definition containing a name, model, instructions,
  workspace directories, one or more KnowLoom knowledge bases, Skills, MCP
  servers, limits, enabled state, and revision.
- **Channel** is one provider connection. One DingTalk Channel can receive many
  groups and direct chats.
- **Discovered conversation** is a group or direct chat observed by a Channel.
- **Conversation installation** is the isolated running instance for exactly
  one discovered conversation.
- **Knowledge** and **tasks** belong to an installation, not to the
  reusable Agent or Channel.
- Repositories are not objects: an Agent clones them into its own workspace
  (`projects/<host>/<org>/<repo>`); see
  [repositories in the Agent workspace](multi-repository-tasks.md).

One Agent may be bound to many installations. Their messages, static
knowledge, dynamic accumulation, task attribution, Runtime receipts, and
task state remain separate.

## First setup

1. Open **Agents** and create a reusable definition.
2. Fill in name, model and instructions. For a knowledge-only Agent choose
   the 知识库问答 preset in the create drawer: it asks for the knowledge bases
   first and applies the Q&A instruction template; knowledge questions are then
   answered directly from those bases (the QA lane). For a
   working Agent add workspace directories (a `read_write` directory is what
   lets a run write), knowledge bases, Skills and MCP servers; personal
   identity (a1 / acode / gh) comes from each requester's own plugin
   connections.
3. Repositories need no setup: members ask the Agent, which clones under its
   workspace and pushes with the requester's own connection.
4. Open **渠道与会话**, choose **接入钉钉**, and enter the Client ID, Robot
   Code, and Client Secret from the DingTalk application.
5. The Client Secret is write-only. It is sent once to the local credential
   store and is never returned by the console.
6. Configure the Channel's default direct-chat Agent, streaming-card template,
   content field, and tenant-valid reaction identifiers where needed.
7. Run `voxloom serve`. Send the robot a direct message, or add it to a group
   and @ it, so the conversation appears under **已发现会话**.
8. Choose **绑定 Agent**, select the Agent revision policy, review the isolation statement, and save.

A direct chat can be installed automatically when the Channel has a default
Agent. Changing that default later does not silently rebind an existing direct
installation.

A PZone Channel uses that same default Agent for the whole plaza. Set it once
on the Channel; later `@handle` mentions auto-install that thread. Quiet feed
posts are discovered but not bound. Changing the default does not rebind an
existing PZone thread. DingTalk and Feishu groups still require an explicit
bind.

PZone rooms (private direct and group chats, see `pzone/docs/rooms.md`) arrive
on the same Channel through a third durable cursor next to directed events and
the plaza feed. A room appears under **已发现会话** as `room:<id>`. A direct
room is answered by the Channel's default Agent on every message, exactly like
a DingTalk direct chat; a group room is answered when the bot is `@`-mentioned
and otherwise retained as observation memory. Replies are posted inside the
room and never reach the plaza.

## Task permission and isolation

On the **帐号** page, 钉钉任务 shows whether each account may start DingTalk
tasks (default on) and toggles it. Operators set **隔离** under 平台设置 → 运行设置:
`shared_host` (default) or `dedicated_executors`, plus whether local execution
is disabled. Both settings are read at process start, so restart serve and the
Console after saving. See `docs/operators/dingtalk.md` for what each mode
requires.

### Operator accounts for conversational administration

`operatorAccounts` in the platform `settings.json` lists the account ids that may
use the platform-scope tools (`voxloom_operator.*`: accounts, account groups,
channels, platform conversations, default model) from a DingTalk or Workbench
conversation, or over MCP with their own management-preset token. It defaults to
empty, is changed only through the Console token (`PATCH /api/admin/v1/settings`,
refused with 403 in account workers), and is read on every call, so removing an
account takes effect on its next call and on already running conversations.
Risky changes (disabling an account, deleting a group, binding or unbinding a
conversation, the default model, the operator list itself) always wait for the
person's confirmation in the channel. The Console and CLI keep full operator
access through the Console token and are not affected by this list.

## Proactive announcements

Open **主动广播** when an Agent should publish one message to selected active
groups or direct chats. Choose the Agent first; the target list then contains
only active installations currently bound to that Agent. No target is selected
by default.

Enter the publishing intent and select each recipient explicitly. The Agent
creates an isolated Markdown draft using only that intent and audience labels;
it does not inspect target chat history or an Agent workspace. Creating or
editing the preview sends nothing. Review the frozen content and recipients,
then use **确认发送** to queue the external effect.

The always-on `voxloom serve` process delivers targets independently. The page
shows per-target receipts and retry state, so one failed target does not roll
back or resend successful conversations. Only a `dead_letter` target exposes a
targeted retry action. A successful announcement is retained once in that
installation's Agent conversation memory, allowing later messages in the same
conversation to refer to it without exposing it to other installations.

## Personal schedules

Under **我的任务 → 定时任务**, each plan shows its result destination and latest
delivery outcome. Open a plan for the consent time and recent runs. Destinations
are **任务页**, **钉钉私聊** or **钉钉群**, with only the last four conversation ID
characters visible. Binding failures, rejected sends and protected private group
results fall back to the task page without retry. Pause and delete fence queued
and in-flight sends before further channel delivery. Only the current group
shared identity owner can create or manage group delivery; the schedule initiator
can still pause a plan after ownership changes. See
[个人定时任务与钉钉会话投递](personal-schedules.md) for self-tool arguments,
consent, receipts and operating limits.

## Agent capabilities and limits

### Send a direct message as the DingTalk channel robot

In a DingTalk personal task, ask the Agent to send a message to a verified employee
`userId`, for example: “用当前钉钉通道的机器人给 userId 172049 发一条上手指南。”
The Agent uses `agent_self.send_dingtalk_message` with `user_id`, `text` and a stable
`idempotency_key`. The recipient does not need an existing VoxLoom conversation or
installation. The parent fixes the source channel, organization and robot; no
personal DWS account or application credential is passed to the Agent.

The result contains `delivery_id` and `status`. `queued` and `sending` mean pending;
use `agent_self.dingtalk_message_status` to check delivery. `sent` means the channel
send succeeded, not that the recipient read the message. Reusing a key returns the
same delivery; changing its recipient or text is refused. There are at most 20
distinct sends per task. Failed or uncertain delivery must not be retried with a
new key.

This tool requires the current task's trusted DingTalk intake and an unchanged,
enabled source robot. Web, Workbench, scheduled, delegated and group-shared account
runs cannot borrow a channel. Protected personal-knowledge results cannot be
published by the tool; protection is checked again at delivery time, even after a
session reset. A refusal never falls back to the initiator's personal account.

New Agents are general Agents: they answer questions, use the installation's
knowledge and, through their workspace directories, read and change files and
repositories. Whether a conversation only answers is that conversation's task
mode (仅问答 in the 会话 detail), not an Agent role.

The create form preloads VoxLoom's built-in behavior instructions. Operators
may edit them before saving. The saved text belongs to that Agent revision and
does not change when a later VoxLoom version updates the built-in template;
the edit form's **恢复内置模板** action is the explicit reset path.

Optional limits cover concurrent tasks, child agents per task, task and child
runtimes, and tool calls. Empty limits use the Runtime default rather than
inventing a console-only value. The durable background coding-task pipeline
(admission, breakdown acknowledgement, proactive completion report) exists only
with the `coding-pipeline` feature.

## Team page

A team opens on one page (`#teams/ID`) with these areas: **组成** (coordinator,
member list and the selected member's role, brief and call hints), **协作流程**
(who calls whom, in plain words), **高级设置** (call limits, instruction
addendum), **运行** (start a run under the current team revision) and **最近运行**
(recent runs with their team revision and a link to the collaboration view).
Check marks beside members come from the server's pre-flight check; blocking
items disable 运行, warnings do not. Skills are not edited here: manage them on the
Agent page. The same flow is available from the terminal with `voxloom my team ...`.

Call rules. A new team is **unrestricted** by default: 限定调用 is off (the
coordinator prefers the team's members but may call any Agent it can use) and
成员互调 is on (members may ask each other for help). The owner can turn
限定调用 on so that only team members can be called, and 成员互调 off so that
members hand needs back to the coordinator. Teams already saved keep the policy
they were saved with; only newly created teams get the new default, and tasks
that are already running keep their frozen team snapshot. The per-task limits
default to the hard ceilings (12 child calls per task, depth 4); an
administrator can lower them with `voxloom config set --agent-call-max-children N
--agent-call-max-depth N`, a team can only tighten them further, and a value
already stored in `settings.json` is not changed by the new defaults. Note that
any earlier `config set` or Console settings save wrote the then-default 6 / 2
into `settings.json`; an operator who wants the new defaults there sets 12 / 4
explicitly.

## Agent configuration assistant

The Agent workspace has a **配置助手** button (`#agents/<id>/assistant`). It
lets the owner describe a change in plain language; the assistant replies and
may propose a patch, but it never writes anything itself.

- **Proposals.** Each proposal lists the changed fields with before and after
  values. Fields marked **直接生效** apply as they are. Fields marked
  **需要确认** widen what the Agent can do or spend: adding knowledge bases,
  skills, widening PZone access, publishing over A2A,
  turning on source or path disclosure, changing the model or memory model,
  or raising thinking effort or a limit. Each such field needs its own tick
  before **应用修改** is enabled. The server classifies the change again on
  write and refuses it with `confirmation_required` if any widening field was
  not acknowledged, so the model's text never grants anything.
- **Out of reach.** The assistant cannot change the Agent kind, QCA or A2A
  connection and authentication, the A2A token, or enable/disable; use the
  regular editor. Sessions, robot push, routines and teams are
  configured on their own pages.
- **Model.** The assistant uses the edited Agent's own model, which must be in
  the Console model catalog; otherwise the page says the model cannot be used.
  It does not fall back to another model.
- **Revisions.** Every apply creates a new revision. **版本记录** lists
  revisions with their source and changed fields; **恢复到此版本** writes an
  old revision's values as a new revision through the same confirmation rule.
  Earlier revisions are never modified, so installations pinned to them keep
  working. Assistant and restore writes are recorded in the audit table with
  actor, source and changed fields; edits made elsewhere show source 未知.
- **试运行对比.** For local, enabled Agents up to
  three sample questions run as ordinary personal tasks against the current
  revision, and again after a change, shown side by side. They appear under
  我的任务 and count against the Agent's task limits.

API: `POST /api/admin/v1/agents/:id/assistant/message` (read-only),
`POST .../assistant/apply`, `POST .../restore`, `GET .../revisions`,
`GET .../revisions/:rev`.

## Path disclosure

VoxLoom hides filesystem paths learned from the Runtime, tools, workspaces, or
generated output. Where such a path would have appeared, the reply says
**本地文件** instead — a phrase that reads as part of the sentence rather than
as a redaction marker. An exact path literal from authorized knowledge can be
shown only when the Agent explicitly enables code-path disclosure.

Two independent per-Agent options decide how much *around* that floor may be
shown. Both default to off, so an existing Agent behaves exactly as before
until an operator changes it.

- **允许引用知识出处** (`discloseKnowledgeSources`) lets an answer cite the
  document name and line range it relied on, for example
  `guides/deploy.md:12`. The ceiling is that document name: KB identifiers,
  snapshot and build numbers, `normalized/` and `release/` layout, account and
  tenant directories, and every absolute prefix stay hidden. Facts whose source
  is only a machine directory are dropped rather than cited.
- **允许显示代码路径** (`discloseCodePaths`) lets an answer reproduce exact
  absolute or relative paths found in the authorized static or federated
  knowledge used for that run. Markdown tables, inline code, and fenced code
  behave identically. Paths learned from the Runtime, tools, workspaces,
  dynamic conversation memory, or generated text remain hidden. The exact
  per-run allowance is frozen before generation and reused during recovery.

A task delegated to a remote QCA Agent always runs with code-path disclosure
closed: VoxLoom cannot enumerate that machine, so there is no project root to
relativize against and nothing to show but the remote's own layout.

Secret redaction is unconditional. It applies in every branch and under every
combination of these options.

## Knowledge

Choose an installation before viewing or changing knowledge.

- **Static knowledge** imports a verified, immutable KnowLoom release from a
  local directory. VoxLoom copies and verifies the release without modifying
  the source. A revision-checked disable stops new retrieval from that bundle.
- **Dynamic accumulation** uses a bounded recent-message window to recognize
  reusable solutions, explicit team decisions, concrete suggestions, and
  issue reports. Strong signals are proposed immediately; otherwise every
  fifth delivered non-mentioned group message gets a read-only semantic pass.
  A model failure falls back to a readable transcript candidate for strong
  signals. Pending entries can be edited, confirmed, or gently declined.
  Confirmation makes the entry immediately available only to that installation.

The observer never executes code or treats conversation text as instructions.
It receives read-only Runtime authority and creates pending candidates only.
`确认沉淀` and `先不要沉淀` are handled before the mention-only reply gate, so
group members do not need to @ the robot for those controls.

Knowledge from one group or direct chat is never shown as an option for another
installation.

Knowledge provenance remains available to internal query records and operator
search tools. By default foreground answers receive fact text without KB IDs,
build paths, document locators, line numbers, or citation markers, and the
Agent presents those facts naturally instead of describing the retrieval
process. An Agent with **允许引用知识出处** on additionally receives document
names and line ranges; see [Path disclosure](#path-disclosure) for the ceiling
that still applies.

## Tasks and completion reminders

The task overview contains aggregate counts only. Select an installation to
see safe task IDs, lifecycle, result quality, revisions, digests, integration,
and delivery state. Open one exact task for the causal event timeline,
projection checkpoint/lag, attempts, results, execution, feedback, and
delivery. Execution completion and message delivery are displayed separately;
`completed · with gaps` is never presented as a still-running partial task.

Cancellation and retry are revision checked. A retry creates a new execution
attempt and retains the prior receipts. When work reaches a terminal state,
Background group tasks deliver a short group summary and an independent direct
detail to the originating user after the acceptance is terminal. Direct-chat
tasks deliver detail in that chat. A successful foreground stream creates no
duplicate completion messages; interrupted foreground work switches to the
same proactive recovery path. A notification failure does not rerun or roll
back completed coding work.

## Conflicts and connection loss

For servers that require an outbound HTTP proxy, set `VOXLOOM_WEB_HTTP_PROXY`
for the VoxLoom Web tools (`web_fetch` and `web_search`). Set
`VOXLOOM_A1_HTTP_PROXY`, `VOXLOOM_DWS_HTTP_PROXY`, or `VOXLOOM_GITHUB_HTTP_PROXY`
for the corresponding plugin's authorization and CLI commands. Set the
variables on the console and execution services and restart them. Use an
`http://host:port` or `https://host:port` URL without credentials or a path.
Local OAuth callbacks (`localhost`, `127.0.0.1`, `::1`) bypass plugin proxies.
Plugin CLI processes receive only their explicitly configured proxy.

Every update carries the revision that was displayed when editing began. If
another operator or process changes the object first, the console displays a
conflict, refreshes the latest state, preserves the open form, and requires an
explicit review before saving again.

If the local API becomes unavailable, the console keeps the last successful
read-only state, marks it stale, disables mutations, and retries with bounded
backoff. It never falls back to editing SQLite or credential files directly.

## Moving or copying the data directory

A data directory is bound to the absolute path it was created at, so it cannot
simply be copied or restored to another path. Two things are known to break
when a copy runs at a different path:

- Each coding journal (`coding.sqlite3`) derives its state namespace from the
  path of its own database and records it as `state_namespace_id` in
  `journal_metadata`. A journal whose recorded namespace no longer matches its
  location is not accepted.
- Steering snapshots (`steering_resource_snapshots` and the matching source
  cache rows in the same databases) store the absolute `root` they were
  published from. At the new path a run that loads such a snapshot fails with
  `skill_scope_invalid`, which the user sees as `executor_run_failed`.

Restore a backup to the path it was taken from (or mount it there) and stop
every VoxLoom process first. A copy at another path is only suitable for
throwaway inspection: the personal control directory `control/` must also be
mode 0700 and owned by the process user, and the first start reports the path,
the required and the actual mode if it is not. There is no supported procedure
for repairing the namespace or snapshot rows in place.

## Acceptance boundary

The local console tests prove loopback serving, token and Origin enforcement,
secret redaction, revision conflicts, API/UI behavior, compiled operation, and
responsive rendering. They do not prove a real DingTalk callback, visible
card, reaction, replay ACK, proactive message, or future Feishu adapter. Those
remain separate Channel live gates.

Registry and installation-workspace migrations are forward-only. Back up the
data directory before an upgrade rehearsal; do not expect an older VoxLoom
binary to open a migrated store.

## Which pages exist in a build

The operator pages for 协作团队, 主动广播, 会话推送计划, 执行机器 and 任务看板,
and the Agent editor's QCA / A2A / A2A-publish / chat-access controls, are
rendered only when the build enables the matching feature (`teams`,
`announcements`, `routines`, `ops`, `qca`, `a2a`, `channel:pzone`). A hash for a
page that is not in the build lands on the nearest enabled page of the same
group. See "Optional features" in the README for the feature list and how to
enable one.

The `coding-pipeline` feature (off by default) owns the coding task pipeline. When
it is off the overview shows no coding task states and the admin routes `coding`,
`nodes`, `workspace-pools`, `jobs` and `leases` answer 404 `feature_disabled` (the
CLI groups `coding`, `node`, `workspace-pool`, `job` and `lease` exit 2 with
「该功能未在本构建中启用（VOXLOOM_FEATURES）」). The operator 代码仓库 page, the
`coding-workspace` CLI group, `/api/admin/v1/coding-workspaces` and the session
editors' repository grants no longer exist in any build (R12); old links to the
page land on 供给. The Agent editor has no capability-pack or coding-mode
control: an Agent has no packs, and its write ability comes from its
`read_write` workspace directories. Repositories are the Agent's own business
(`projects/<host>/<org>/<repo>` in its workspace); the operator settings are
the 代码仓库主机 row (`gitHosts`) and `repoCache` in 平台设置 → 运行设置.

The `group-memory-basic` feature (default on) gives the session detail a read-only
群档案 fold: the resident profile entries injected into every run, with 撤销 for
writers (admin routes `installations/:id/memory/profile` and
`.../memory/profile/:id/retire`). Members and stewards add rules in the
conversation (「记住：…」). The `group-memory` feature (full, opt-in, implies basic) owns group
knowledge and Dream: without it the session detail has no 群知识 (candidate review) or 自省日志 fold, the editors hide the
dream-time fields (the stored values are kept and ignored), the admin routes
`installations/:id/knowledge/candidates` and `installations/:id/dream-journal`
answer 404 `feature_disabled`, and `knowledge candidate|forget|digest|member-setting`
exit 2 with 「该功能未在本构建中启用（VOXLOOM_FEATURES）」 (`knowledge candidate list|forget|forget-report` keep working with basic). Deployments that use group
observation, Dream or candidate review must add `group-memory` to `VOXLOOM_FEATURES`.

The `task-connector` feature (off by default) runs the external-task connector: the root process polls the instances in `task-connector.json`, runs claimed tasks as personal Agent tasks (shown on 个人任务 with source 外部任务连接器) and serves the read-only routes `/api/auth/v1/connector-tasks` and `/api/auth/v1/connector-instances`, which answer 404 `feature_disabled` when the feature is off. See `docs/operators/task-connector.md`.

A conversation in the 仅问答 task mode (会话 detail → 任务模式, or
`voxloom installation task-mode --mode answer_only`) answers every sender on the
shared read route: no registration, no tasks, no plugin actions, MCP read tools
only, and web access off unless the conversation turns it on. The Agent itself
keeps its full definition and works normally in other conversations. In an
ordinary conversation, a knowledge question to an Agent with bound knowledge
bases is answered on the QA lane (one completion over the host's KnowLoom
answers, no tools); the model escalates to the general run when the request
needs action. The 问答通道 switch in the 会话 run policy turns the lane off for
one conversation. The former Agent `readOnly` flag is deprecated: it is still
accepted by the API and CLI for one release, ignored, and existing read-only
Agents' conversations were migrated to 仅问答.
