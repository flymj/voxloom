# Remote VoxLoom from Aerie and the CLI

This is the default path for a person using an already running VoxLoom
service. It does not initialize, start, or administer a local instance.

## Connect once

```bash
# Local service: plain http is allowed only for loopback.
voxloom register --server http://127.0.0.1:47821 --username NAME
voxloom login --server http://127.0.0.1:47821 --username NAME

# Remote service: use https. Plain http to a non-loopback host is refused.
voxloom login --server https://voxloom.example.com --username NAME
voxloom my status --json
voxloom mcp profiles --json
```

`register` and `login` prompt for the password in the terminal. Never put a
password in `--password`, argv, an environment variable, a file, or chat.
`--password-stdin` exists for controlled automation only. Registration and
login both install the same cookie + MCP profile used by the Aerie bridge; do
not copy the token into Aerie.

In Aerie, `/voxloom` offers login, registration, discovery, creation and task
commands. Registration opens a local terminal for the password step, then the
same profile is used by `@` references and the Runtime MCP bridge.

## Find and use an Agent

```bash
voxloom my discover --json
voxloom my discover --query reviewer --json
voxloom my task create --agent @flymj:reviewer --input "Review this change" --json
voxloom my task show --task TASK_ID --json
voxloom my task watch --task TASK_ID --max-seconds 60 --json
voxloom my task reply --task TASK_ID --input "Also check tests" --json
voxloom my task cancel --task TASK_ID --json
```

The readable handle is `@<owner username>:<Agent name>`. It is display text,
not authority. `my discover` also returns the stable `ref`, service origin,
published-entry audience, and whether the Agent is callable. Use the stable
`ref` when names are duplicated or contain characters not allowed in a handle.
An ambiguous handle must be rejected, never resolved by guessing.

In Aerie, type `@owner:Agent` and select from completion. Multiple `@` mentions
are allowed; each carries its own service and stable ref. A mention is an
explicit request to use that Agent, not a general shortcut for an unrelated
Agent. Follow-up work in the same conversation continues the same task when a
task already exists; create a new task when the person asks for new work.

`submit_task` is asynchronous. After it returns, report the task id and **end
the turn**. Do not spin on `get_task`/`task_events`; the task continues without
the MCP connection. Aerie's host watches the task in the background and injects
a completion notice; otherwise query once when the person asks. Reconnecting
later with the same profile and task id is supported. `get_task` and
`task_events` accept `waitSeconds` (0-60) to wait for completion or new events
instead of polling.

`submit_task` accepts an optional `files` array (up to 8 items of `name`,
`mediaType` and `contentBase64`) that reaches the Agent as task attachments.
Limits are 512 KiB per file and 2 MiB in total after decoding, and a personal
mcp-scoped token is required (not anonymous sessions or published-entry calls).

## Create and configure your own Agent

```bash
voxloom my agent create --name reviewer \
  --instructions "Review code changes and report actionable risks." --json
voxloom my agent show --agent AGENT_ID --json
voxloom my agent update --agent AGENT_ID --ability "Reviews changes" --json
voxloom my agent inspect --agent AGENT_ID --json
voxloom my agent skills --agent AGENT_ID --json
voxloom my agent skill install --agent AGENT_ID --name SKILL_NAME [--force] --json
voxloom my knowledge list --json
voxloom my mcp list --json
voxloom my skill-library list --json
voxloom my accounts list|authorize --provider a1|dws|github|check --provider ...|revoke --provider ... --json
voxloom my receipt revoke --task TASK_ID --json
voxloom my receipt forget --task TASK_ID --json
voxloom my agent configure --agent AGENT_ID \
  --knowledge KB_REF[,KB_REF...] \
  --mcp-server SERVER_ID[,SERVER_ID...] \
  --skill SKILL_NAME[,SKILL_NAME...] \
  --continuous-task true|false [--dry-run] [--ack KEY] --json
```

`agent inspect` is owner-only and returns the actual definition (model source,
KB/MCP/skills, continuous task, limits and published entry). `agent skills`
returns the Agent's installed skill packages and selected names; it is not the
account skill library, so a library entry must be installed onto the Agent before
`--skill NAME` can select it. `agent configure` previews the owner-apply change:
a widening change returns exit 3 with `--ack KEY` items and writes nothing until
each key is confirmed. Acknowledgements require an interactive terminal; a
non-TTY Agent shell may propose but must hand the confirmation back to the
person. The MCP `update_agent` tool accepts no acknowledgement at all, so a
model cannot widen its own Agent. Use `none` to clear a list. Existing KB refs
only; this does not create or index a knowledge base. `--continuous-task` only
changes the Agent capability, not a running task.

Omit `--model` to follow the platform's shared default model. Do not invent a
model id or retry a changed default. The CLI creation path reports the effective
model.

For resource changes, use the same MCP management tools the Runtime exposes
(`update_agent`, `publish_agent`, `list_knowledge_bases`, `query_knowledge`,
`list_mcp_servers`, `test_mcp_server`, `add_mcp_server`, `remove_mcp_server`,
`preview_dingtalk_knowledge`, `create_knowledge_base`, `get_knowledge_job`,
`list_knowledge_jobs`, `cancel_knowledge_job`, `retry_knowledge_job`,
`list_memories`, `get_memory`, `remember`, `recall_memory`, `retire_memory`,
`restore_memory`, `forget_memory`, `list_conversations`, `open_conversation`,
`set_conversation_state`, `set_conversation_mode`, `connect_account`). The
conversation tools act on the account's own Workbench threads (one per Agent),
not on DingTalk groups or DMs (platform conversations, operator-managed);
`connect_account` begins/checks/revokes a DWS, A1 or GitHub connection and
returns the verification step to relay verbatim. The memory tools act on the principal's own
personal memory for one Agent (`agentId` is required over MCP); `remember`
needs an `idempotencyKey`, and `forget_memory` is irreversible and needs the
person's explicit confirmation first.

`add_mcp_server` defaults to read-only public hosts. `readOnly:false` or
`allowPrivate:true` need the owner's confirmation (an in-chat approval when the
call comes from a chat, or the CLI `--ack write` / `--ack private`); over MCP
the call returns `confirmation_required` and writes nothing. Bearer and OAuth
credentials are never passed through the tool.
Resource changes are revisioned; read first, preview/ack when the tool asks,
and never acknowledge a widening change on the person's behalf. MCP
`publish_agent` may create a `granted` entry, narrow it, or keep the existing
audience, but widening to `registered`/`public` or enabling anonymous execution
needs the owner's interactive confirmation (`voxloom my publish ...` or the
Console).

### Create a knowledge base from DingTalk documents

1. `preview_dingtalk_knowledge` with the DingTalk links: shows what would be
   imported. Nothing is created.
2. `create_knowledge_base` with a required `idempotencyKey`. `source.kind` is
   `dingtalk` (with `links`) over MCP. `attachments` (the files on the current
   DingTalk message) exists only in a DingTalk chat run and is refused over MCP;
   Workbench has no file upload yet. The host-internal upload source is never
   exposed. One job may be
   active per account (`knowledge_job_active`); it returns a job snapshot.
3. `get_knowledge_job` once when the person asks; do not poll in a loop.
   `list_knowledge_jobs`, `cancel_knowledge_job` and `retry_knowledge_job`
   manage the rest. `dingtalk_login_required` means the person must sign in to
   DingTalk first (`voxloom my accounts authorize --provider dws`).
4. When the job is `succeeded`, bind the returned `kbRef` with `update_agent`
   (`knowloomKbs` is the full list). A new KB is a widening change, so the
   owner confirms it interactively.

The same tools exist inside a conversation as `voxloom_admin.*` (Agents, models,
MCP servers, loops) and `voxloom_knowledge.*` (knowledge bases and knowledge
jobs) for registered
DingTalk and Workbench users, running as that person's own account. They are
unavailable in scheduled, delegated (agent_call/A2A/remote MCP) and shared-group
runs.

Platform administration is a separate, operator-only group, `voxloom_operator.*`
(also callable over MCP with a management-preset token): `list_users`,
`set_user_enabled`, `set_channel_task_permission`, `list_groups`, `create_group`,
`update_group`, `delete_group`, `list_channels`, `set_channel_enabled`,
`set_channel_default_agent`, `list_installations`, `bind_installation`,
`set_installation_state`, `set_installation_mode`, `get_platform_settings`,
`set_default_model`, `set_operator_accounts`. Only accounts listed in the
platform `operatorAccounts` setting may use them (anyone else gets
`operator_required`). Disabling an account, deleting a group, binding or
unbinding a conversation, changing the default model and changing the operator
list return `confirmation_required` with a `proposal`; in a conversation that
becomes an approval the person confirms in the channel.

MCP servers can be added remotely with bearer authentication, write capability,
or an explicitly trusted intranet endpoint:

```bash
voxloom my mcp add --id private --label Private --url https://mcp.internal.example/mcp \
  --auth bearer --bearer-stdin
voxloom my mcp add --id local --label Local --url http://10.0.0.8/mcp \
  --allow-private --ack private
voxloom my mcp add --id writable --label Writable --url https://mcp.example/mcp \
  --allow-write --ack write
```

Secrets come only from stdin or a file (`--bearer-stdin` / `--bearer-file`),
never argv or output. Read-only is the default; write capability needs
`--ack write`; private/loopback endpoints need `--allow-private --ack private`.
Bearer tokens are refused over plaintext non-loopback HTTP. OAuth server-side
setup is not yet exposed through this remote command; use the local host
Console/CLI for an OAuth-only server. One active personal identity per service
origin remains the profile limit.

`accounts` manages the signed-in person's a1/DWS/GitHub work-account links;
`authorize` prints the official URL/device code, and `check` confirms completion.
`receipt revoke` uses the locally held anonymous receipt to revoke that one task
server-side, then removes the local copy; other tasks in the same guest session
remain valid. `receipt forget` removes only the local copy and is not a
server-side revocation.

Publishing is optional and is an explicit sharing decision:

- `granted` / `registered` / `public` controls who may call;
- `anonymousExecution` is a separate opt-in;
- shared plugins, MCP tools and KB refs must be declared explicitly;
- the entry fingerprint and revision are rechecked at task admission;
- withdrawal fails closed; do not silently fall back to the caller's own scope.

## Aerie `/voxloom` commands

```text
/voxloom                 guided menu
/voxloom register        register a normal account (password in terminal)
/voxloom login           log in an existing account
/voxloom status          show saved service/identity state
/voxloom agents [query]  discover callable Agents and copy a handle
/voxloom create          create an Agent with the shared default model
/voxloom tasks           list and inspect your tasks
/voxloom task ID         inspect one task
/voxloom watch ID        follow a task for up to 30 seconds
/voxloom cancel ID       cancel after explicit confirmation
/voxloom refresh         refresh login and Agent directory
```

Aerie's MCP tools remain authoritative for execution; `/voxloom` is a thin
host adapter over the same CLI and task directory.

## Platform services versus local administration

`voxloom --data-dir ... agent ...`, `provisions`, `serve`, `tick`, channel and
group-robot commands are **local operator** operations. They are not remote
personal commands. `voxloom my ...` talks to a running service as the signed-in
person and never starts a local service.

Web search/fetch is a platform capability (`voxloom --data-dir ... config set
--web-access true|false`), not an Agent field and not a published-entry switch.
Conversation installations may override it. Do not treat `pzoneAccess`, MCP
server registration, or the presence of this skill as web-access authority.
