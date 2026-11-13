# VoxLoom CLI reference

## Bootstrap and configuration

```text
voxloom --data-dir DATA init --json
voxloom --data-dir DATA config show|set --json
voxloom --data-dir DATA provider list|upsert|delete|discover|import --json
voxloom --data-dir DATA model list|upsert|delete|test --json
voxloom --data-dir DATA skill-root list|add|sync|refresh --json
voxloom --data-dir DATA skill list --json
voxloom --data-dir DATA skill install SOURCE [--root PATH] [--name NAME] [--force] --json
voxloom --data-dir DATA skill remove NAME [--root PATH] --json
voxloom --data-dir DATA doctor --deep --json
voxloom version [--json]
voxloom update [--check] [--yes] [--url URL] [--family-root PATH] [--set-url URL] [--json]
```

`skill install` copies a SOURCE directory that contains SKILL.md into a skill
root; an unregistered `--root` is registered automatically and reported as
`root_registered`. `--force` replaces only an already installed skill directory
of the same name and refuses when SOURCE is the destination itself.
`skill list` reports missing roots under `missing_roots`; `skill remove` needs
`--root` when the same name exists in more than one root.

`connect` remains the shortest path for adding one provider/model credential
and can optionally update an existing Agent model binding.

## Platform provisions

```text
voxloom --data-dir DATA provisions list [--json]
voxloom --data-dir DATA provisions add-provider --provider ID --label TEXT --base-url URL --api-key KEY [--format openai|openai-responses|anthropic] [--models ID,ID] [--no-share] [--json]
voxloom --data-dir DATA provisions share --provider ID [--models ID,ID] [--json]
voxloom --data-dir DATA provisions remove-provider --provider ID [--json]
voxloom --data-dir DATA provisions add-channel --key KEY --name NAME --client-id ID --robot-code CODE [--json]
voxloom --data-dir DATA provisions remove-channel --key KEY [--json]
```

Provisions register platform-level provider and DingTalk channel credentials
on the platform root; account workers reject every `provisions` command. Each
mutation bumps one revision and rewrites the root provisions file. Output
reports only whether each secret is configured, never its value.
`add-provider` with an existing provider ID replaces that entry; `--models` is
a comma-separated upstream model list and is authorized for account tenants by
default, unless `--no-share` registers the provider without sharing.
`share` replaces the authorized model subset for one provider; omitting
`--models` withdraws the share, and unauthorized providers are never
distributed. `add-channel` reads the client secret
through the same protected credential input as `channel add` (prompt or
environment), never a command-line flag, and replaces the entry with the same
key. Account tenants receive the authorized provider model catalog under the
same provider ID without the API key, and channel credentials under the same
key; the console "分发 Provisioning" page manages the same registry.

## Agents and knowledge

```text
voxloom --data-dir DATA agent add|list|show|update|enable|disable --json
voxloom --data-dir DATA coding-workspace add|list|show|enable|disable --json
voxloom --data-dir DATA knowledge import|list|show|disable|search --json
voxloom --data-dir DATA knowledge candidate list|show|edit|confirm|reject --json
voxloom --data-dir DATA knowledge source list|remove|test [--id ID] [--json]
voxloom --data-dir DATA knowledge source add --id ID --label TEXT --url URL (--token-file PATH | --token TOKEN) [--json]
```

`knowledge source ...` (user KnowLoom knowledge sources) is a deprecated alias
of the generic MCP registry below: it reads and writes `mcp` servers with
`--profile knowloom` and prints a one-line deprecation note on stderr. Output
shapes are unchanged. Prefer `mcp add --profile knowloom` (`--token` on argv is
only in the alias; `mcp` takes secrets via `--bearer-stdin|--bearer-file`).

Agent changes are revisioned. Knowledge candidates stay scoped to the
conversation Installation until the Bot/Thread migration promotes that scope.
`agent add` requires `--name` and `--model`; `--instructions` is optional and
defaults to the built-in natural-answer behavior. Supplying it stores the
custom text, while later built-in template updates leave existing Agents
unchanged. `--knowloom-kb` accepts one or more comma-separated KnowLoom KB
ids; `none` clears the binding.

Configuration history and the confirmation rule:

```text
voxloom --data-dir DATA agent revisions ID [--limit N] --json
voxloom --data-dir DATA agent revision ID REV --json
voxloom --data-dir DATA agent restore ID REV [--expected-revision N] [--ack KEY ...] --json
voxloom --data-dir DATA agent update --agent ID --expected-revision N ... [--ack KEY ...] [--dry-run] --json
```

`agent revisions` lists newest first (revision, time, source `CLI`/`console`/
`assistant`/`restore`/`agent-self`, changed keys); `agent revision` prints one
stored definition. `agent restore` writes an old revision's configuration as a
new revision; `kind`, QCA, A2A connection/auth and enable state are never
restored and are listed as skipped. `agent update` and `agent restore` classify
the change like the Console assistant: changes that widen the Agent (new
knowledge base, pack or skill, wider PZone access, A2A publishing, enabling
disclosure, a model or execution-mode change, higher effort or limits) are
confirm-tier, everything else is written at once. Each confirm-tier key must be
named with its own `--ack KEY` (repeatable; there is no blanket ack and an
`--ack` that matches nothing is an error). Without it nothing is written, the
items (key, field, before -> after) and the exact `--ack` flags to re-run with
are printed, and the exit code is 3 (errors stay 2). `--dry-run` previews
without writing (exit 0). `agent update` writes are audited with source `cli`.

### Agent working directories

Every Agent has an automatic default working directory (`agent-homes/<Agent ID>/`
under the data root, created on demand) and may list more directories, each
`read_write` or `read_only`, exactly one marked default. A configured path that
does not exist is created. An unbound conversation with a `coding` Agent uses the
default directory as its writable root; a conversation that binds repositories
keeps using the bound set.

```text
voxloom --data-dir DATA agent workspace list --agent ID [--json]
voxloom --data-dir DATA agent workspace add --agent ID --path PATH [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]
voxloom --data-dir DATA agent workspace set --agent ID (--path PATH | --home) [--access read_write|read_only] [--default] --expected-revision N [--ack KEY ...] [--dry-run] [--json]
voxloom --data-dir DATA agent workspace remove --agent ID --path PATH --expected-revision N [--json]
voxloom --data-dir DATA agent add|update ... [--workspace-dirs JSON]
voxloom --data-dir DATA routine add|update ... [--workspace-write true|false] [--ack workspaceWrite]
voxloom --data-dir DATA config set --workspace-write-without-sandbox true|false [--ack workspace-write-without-sandbox]
```

`list` (and `agent show`, as its `workspaceStatus` field) prints each directory
with its configured and effective access, the default marker, whether it exists,
the sandbox state and why writes are or are not in effect. A `read_write`
directory is only writable when the OS sandbox is active or the account has
confirmed writes without a sandbox; otherwise it is read-only. These commands
use the `agent update` confirmation rule (preview, `--ack`, exit 3). Ack keys:
`workspaceDirectories+:<path>` (add), `workspaceDirectories~:<path|home>`
(widen read_only to read_write, or become the default), `workspaceDirectories-:<path>`
(remove; direct, no ack). `--workspace-dirs` replaces the whole list with a JSON
array of `{kind?,path?,access?,isDefault?}`. A Routine's `--workspace-write true`
lets its run modify the Agent's writable directories and needs `--ack workspaceWrite`;
without it a preview is printed to stderr, nothing is written, and the exit code is 3.
`config set --workspace-write-without-sandbox true` prints the risk (commands run
with the system account's permissions) and needs
`--ack workspace-write-without-sandbox`; disabling is direct. `config show` reports
the setting and `workspaceSandbox`. An Agent cannot change its own directories.

Coding-capable Agents accept:

```text
--coding-execution-mode background|foreground
```

Omission defaults to `background` on create and preserves the current value on
update. The property applies only to coding requests that require writes;
knowledge and read-only repository questions stay foreground. At capacity or
without Channel streaming, foreground write work visibly falls back to the
durable background queue.

Any Agent also accepts two independent disclosure toggles:

```text
--disclose-knowledge-sources true|false
--disclose-code-paths true|false
```

Both take an explicit value so `agent update` can tell "leave it alone" from
"turn it off"; omission preserves the current value, and a new Agent defaults
to `false`. `--disclose-knowledge-sources` lets an answer cite the document
name and line range behind a fact. `--disclose-code-paths` allows exact paths
found in the authorized static or federated knowledge used for that answer;
Markdown tables, inline code, and fenced code behave identically. Paths learned
from Runtime, tools, workspaces, dynamic conversation memory, or generated text
remain hidden, and secret redaction is unconditional. A task delegated to a
remote QCA Agent runs with code-path disclosure closed regardless of the
setting.

## MCP servers

Generic remote MCP (Model Context Protocol) servers over streamable HTTP, with
no authentication, a Bearer token or OAuth 2.1. They are configured only
through these commands or the Console HTTP routes below. `mcp test`
shows what a server would offer; `agent add|update --mcp-server` mounts it into
an Agent's personal-task runs (see "Mounting MCP servers into Agents" below).

**Console.** Operators manage the platform's servers (`/api/admin/v1/mcp/*`,
operator bearer); every signed-in user manages their own in their private
account worker, with the same rules: read-only by default, writable only with
the `write` acknowledgement, new mounts on an Agent only with
`mcpServers+:<id>`, secrets write-only (never returned). An Agent mounts servers
from its owner's scope only: a user's Agent never sees platform servers (or
another user's), and a platform Agent never sees a user's. Deleting a server
that an Agent still uses is refused (`in_use`).

```text
voxloom --data-dir DATA mcp list [--json]
voxloom --data-dir DATA mcp add --id ID --label TEXT --url URL [--auth none|bearer|oauth]
    [--bearer-stdin | --bearer-file PATH]
    [--oauth-resource URL] [--oauth-authorization-server URL] [--oauth-client-id ID] [--oauth-scope S ...]
    [--headless-endpoint URL] [--headless-tool NAME] [--headless-code-arg NAME]
    [--header NAME=VALUE ...] [--timeout-ms N]
    [--allow-write --ack write] [--allow PATTERN ...] [--deny PATTERN ...] [--confirm PATTERN ...]
    [--profile knowloom] [--json]
voxloom --data-dir DATA mcp remove --id ID [--json]
voxloom --data-dir DATA mcp auth --id ID
    (--bearer-stdin | --bearer-file PATH | --code-stdin | --code-file PATH | --refresh | --browser) [--json]
voxloom --data-dir DATA mcp test --id ID [--json]
```

- **Server entry.** `--id` is a lowercase slug (same rule as knowledge
  sources); at most 32 servers. `--url` is http or https on any host (KnowLoom
  endpoints are plain http) with no credentials, query or fragment; the path is
  kept as given. `--auth`
  defaults to `none`, or to `bearer` when a bearer flag is present. `--header`
  adds a static, **non-secret** request header (for example
  `x-example-mode=demo`); `Authorization`, `Cookie` and protocol headers are
  refused. `--timeout-ms` is 1000-300000, default 30000. `mcp add` does not
  overwrite: `mcp remove` first to change an entry.
- **Secrets never go on argv.** Tokens and one-time codes are read from stdin
  (`--bearer-stdin`, `--code-stdin`; a masked prompt on a TTY) or a file
  (`--bearer-file`, `--code-file`). `--bearer`, `--code`, `--token` and
  similar options are rejected without echoing their value. Tokens are stored
  only in the credential store (`credentials.json`, mode 0600, key
  `mcp:<id>`), never in `settings.json`; `mcp list` shows only
  `credentialConfigured`, `auth.kind` and `readOnly`.
- **`--profile knowloom`.** Registers a KnowLoom knowledge source (what
  `knowledge source add` did): bearer auth (the default under this profile),
  read-only, URL path ending in `/mcp` (normalized to `/mcp/`; http or https on
  any host), no `--allow-write`, tool filters or `--header`; at most 32 such
  servers, counted apart from the 32 generic ones. The source is offered to
  knowledge scopes as `u:<id>` (federated retrieval); it is never mounted into
  Agent runs by `--mcp-server` and not accepted there. `mcp list` shows the
  `PROFILE` column (`profile` in `--json`). Sources saved by older versions in
  the `knowledgeSources` setting appear here automatically (`migratedFrom`).
- **Read-only by default.** A server is `readOnly: true`. Tools that do not
  advertise `annotations.readOnlyHint: true` are write-tier and shown as
  `write (confirm)` by `mcp test` (write tier is independent of `readOnly`: a
  writable server marks the same tools, it just stops hiding them). `--allow-write` (readOnly false) widens the
  server and needs `--ack write`; without it the preview goes to stderr,
  nothing is written and the exit code is 3 (`--json` prints
  `{written:false, confirmationRequired:true, requiredAcks:["write"]}`).
- **Tool filters.** `--allow` / `--deny` / `--confirm` take tool-name
  patterns where `*` matches any characters (repeatable). A tool is usable
  when no `--deny` matches and, if any `--allow` is set, one matches;
  `--confirm` forces user confirmation for matching tools.
- **Bearer servers.** `mcp add ... --bearer-stdin` stores the token with the
  entry; `mcp auth --bearer-stdin|--bearer-file` replaces it.
- **OAuth servers.** Endpoints are discovered from the protected-resource
  metadata (RFC 9728, also via the `WWW-Authenticate` challenge of a 401) and
  authorization-server metadata (RFC 8414); `--oauth-resource` and
  `--oauth-authorization-server` override discovery. Access tokens refresh
  automatically (60 s before expiry and once after a 401) when a refresh token
  and token endpoint are known; `mcp auth --refresh` forces it.
- **Headless sign-in** (no browser on the host): configure
  `--headless-endpoint URL` (the server's auth MCP endpoint; `--headless-tool`
  default `authenticate`, `--headless-code-arg` default `code`). Obtain a
  one-time code from the provider's connect page in any browser, then run
  `mcp auth --id ID --code-stdin` (or `--code-file`). VoxLoom calls the tool
  with `{<code-arg>: <code>}` and stores the access token, refresh token and
  expiry it returns (in `structuredContent` or as JSON text). A code is
  single use: after a failure request a new one.
- **Browser sign-in.** `mcp auth --id ID --browser` (needs
  `--oauth-client-id`) prints an authorization URL with PKCE S256; sign in,
  then paste the returned code (or the whole redirect URL) on stdin.
- **`mcp test`** runs `initialize` and `tools/list` and prints each tool as
  `read-only`, `write (confirm)` or `denied`. Exit codes: 0 ok; 1 the exchange
  failed (unauthorized with the `Resource metadata` URL when the server sent
  one, unreachable, invalid_response, not_authenticated); 2 usage or
  validation errors; 3 confirmation required. `mcp auth` failures at the
  remote end also exit 1.

## Background work and resources

```text
voxloom --data-dir DATA node list|show|configure|enable|disable --json
voxloom --data-dir DATA workspace-pool add|list|show|configure|enable|disable --json
voxloom --data-dir DATA routine add|list|show|update|enable|disable|run-now --json
voxloom --data-dir DATA job list|show|plan|cancel|retry --json
voxloom --data-dir DATA lease list --json
voxloom --data-dir DATA tick --until-idle --json
voxloom --data-dir DATA serve [--workbench-port N] [--workbench-host ADDR]
voxloom --data-dir DATA app [--port N] [--host ADDR] [--no-open]
```

`bun run compile` writes `dist/voxloom`. `bun run install:local` copies it to
`~/.local/bin/voxloom` and, unless `--no-publish`, writes the family channel
under `/ppusw/share/flymj_share/flyclaw-family/voxloom/` (override with
`--family-root` or `FLYCLAW_FAMILY_ROOT`). `voxloom update` reads that
`manifest.json`, verifies SHA-256, and replaces the installed binary.

`serve` keeps Channel loops (DingTalk, Feishu, and the local workbench) and
the automation scheduler alive. The workbench is a first-party Channel: it
does not replace DingTalk or Feishu. `serve` prints a URL with a token; open
that URL to talk to Agents, `@` a teammate, or let the current Agent hand
work off. Default bind is loopback; use `--workbench-host 0.0.0.0` on a
trusted intranet. The token is persisted in the data directory and in the
browser; later visits do not ask again unless that token is deleted.
Reconnects reload conversation history instead of staying on a thinking
placeholder.

`app` is the same process in application form: it starts serve, prints the
workbench URL, and opens it. The workbench advertises a standalone web app
manifest so it can be installed from the browser.

If `routine add` omits `--workspace-pool`, the scheduler selects an enabled
Pool on the local Node with available Node and Pool capacity. `job plan`
previews that placement without claiming a Lease. `routine run-now` enqueues a
new durable Job without changing the periodic next-run time.

## Agent announcements

Use announcements when an operator wants one Agent to proactively publish the
same message to selected conversations. Targets are the Agent's currently
active Installations. The draft Runtime receives only the publishing intent,
the frozen Agent revision, and audience labels; it does not read target chat
history or a coding workspace.

```text
voxloom --data-dir DATA announcement targets --agent AGENT_ID --json
voxloom --data-dir DATA announcement draft --agent AGENT_ID --installations INSTALLATION_ID,INSTALLATION_ID --prompt TEXT [--command-id ID] --json
voxloom --data-dir DATA announcement list [--agent AGENT_ID] --json
voxloom --data-dir DATA announcement show --announcement ANNOUNCEMENT_ID --json
voxloom --data-dir DATA announcement edit --announcement ANNOUNCEMENT_ID --expected-revision N --body MARKDOWN [--command-id ID] --json
voxloom --data-dir DATA announcement confirm --announcement ANNOUNCEMENT_ID --expected-revision N [--command-id ID] --yes --json
voxloom --data-dir DATA announcement retry-target --announcement ANNOUNCEMENT_ID --target TARGET_ID [--command-id ID] --yes --json
```

`draft` creates a durable preview and has no external effect. It requires one
or more explicit comma-separated Installation IDs; there is no implicit
send-to-all selection. `targets` identifies groups and direct chats with its
`conversationKind` field, so filter for `group` when the requested audience is
group-only. Inspect `show`, including its frozen body and targets,
immediately before `confirm`. Confirmation is revision-checked and requires
`--yes`; the always-on `serve` process then delivers each target independently.

Aggregate states are `draft`, `queued`, `delivering`, `completed`, `partial`,
and `failed`. Target states are `draft`, `pending`, `processing`, `retry`,
`delivered`, and `dead_letter`. `completed` means every target was delivered,
`partial` means a mix of delivered and dead-letter targets, and `failed` means
every target dead-lettered. Transient failures remain queued for bounded retry.
Use `retry-target` only for
the specific `dead_letter` target ID returned by `show`; it does not resend
successful targets. Stable command IDs provide mutation idempotency when
callers pass `--command-id`, while provider delivery remains recoverable and
receipt-backed rather than transactional across chat platforms.

Never replace announcement confirmation with `task retry`, `job retry`,
`channel smoke`, or a Routine. Those are different resources and authorities.
If a target is paused, disabled, unbound, or no longer attached to the frozen
Agent, confirmation or delivery rejects that target instead of silently
redirecting the message.

## Group robots

```text
voxloom --data-dir DATA robot add --name NAME --security sign|keyword [--keyword WORD] [--aliases A,B] [--rate N] --json
voxloom --data-dir DATA robot list|show|test --robot ID [--yes] --json
voxloom --data-dir DATA robot rotate --robot ID --expected-revision N [--security sign|keyword] [--keyword WORD] --json
voxloom --data-dir DATA robot configure|enable|disable|remove --robot ID --expected-revision N [--name NAME] [--aliases A,B] [--rate N] [--yes] --json
voxloom --data-dir DATA robot bind --agent ID --robot ID [--confirm intent|always] [--hourly N] [--daily N] --json
voxloom --data-dir DATA robot bindings [--agent ID] [--robot ID] --json
voxloom --data-dir DATA robot policy|unbind --binding ID --expected-revision N [--confirm intent|always] [--hourly N] [--daily N] [--enable|--disable] --json
```

`robot add` and `robot rotate` read the webhook URL and secret only from
`VOXLOOM_ROBOT_WEBHOOK` / `VOXLOOM_ROBOT_SECRET` or masked TTY input, never from
argv. Robot views and tool results never contain them. A `suspended` robot
(DingTalk rejected its token, signature, keyword or IP) stays suspended until
`robot rotate`. The Agent-facing `robot_push` contract and refusal codes are in
[robot-push.md](robot-push.md).

## Channels

DingTalk and Feishu remain the team IM Channels. `workbench` is an additional
local Channel that `serve` auto-creates. On a closed intranet, pass
`--workbench-host 0.0.0.0` so other machines can open the printed URL; the
token is still required. The workbench lists every Agent, lets you talk to
each one, and can `@` or automatically hand a task to a teammate. The
specialist answers in its own thread and the result is copied back. This does
not go through DingTalk or Feishu.

```text
voxloom --data-dir DATA channel add --name NAME --provider dingtalk|feishu|workbench [--client-id ID] [--robot-code CODE] --json
voxloom --data-dir DATA channel add|list|show|configure|rotate-secret|enable|disable|status --json
voxloom --data-dir DATA channel default-agent --json
voxloom --data-dir DATA channel smoke --json
voxloom --data-dir DATA conversation discovered|list|show|bind|unbind --json
voxloom --data-dir DATA installation pause|resume|rebind|unbind --json
voxloom --data-dir DATA installation web-access --installation ID --enabled true|false --expected-revision N --json
```

`config set --web-access true` is the account-wide switch (restart serve so the
account worker re-reads it). `installation web-access` then turns VoxLoom Web (`web_search` / `web_fetch`) on or off
for one conversation Installation. Routines created from that conversation inherit
the setting, so an unattended routine that must read public pages needs it on;
the runtime's own interactive web tools stay approval-gated and are denied in
routines (no approval channel). Search uses Exa or Brave when their keys are
injected, otherwise a keyless public fallback. Set a per-account key with
`printf %s "$KEY" | voxloom --data-dir ACCOUNT_DATA integrations set --brave-api-key-stdin`
(or `--exa-api-key-stdin`); `integrations show` reports only whether keys are configured, plus
`webSearchChain`: `web_search` tries Exa, then Brave (each only when its key
is set), then keyless Bing. It falls back on auth, rate-limit, upstream/5xx,
timeout, network errors and empty results, never on invalid input, and the
tool result ends with `[search provider: X; fallbacks: exa: auth, ...]`.
Fallbacks are logged as `[voxloom] web access mcp: web_search ... falling back to ...`.

The `group` command is a compatibility alias for `conversation`. Channel
configuration owns provider credentials, rendering, reactions, and connection
health. The conversation Installation owns the isolated workspace and Agent
binding until it is migrated to the general Thread/SurfaceBinding model.
`channel default-agent` auto-installs new direct chats. On a PZone Channel it
also auto-installs a thread when the bot is `@` mentioned, so a plaza bot does
not need a bind per post. DingTalk and Feishu groups still use
`conversation bind`.

Stream liveness: the DingTalk Stream connection uses transport ping/pong and
an idle watchdog. If a connected stream receives no frame (including server
`ping`/`KEEPALIVE`) for 90 s, health becomes `degraded` with detail
`stream idle <n>s; reconnecting`, a `dingtalk_stream_idle` log line is written,
and the connection is reconnected automatically (repeat attempts back off from
30 s up to 5 min until a frame arrives). `VOXLOOM_DINGTALK_STREAM_IDLE_TIMEOUT_MS`
changes the threshold. A connected but not yet registered stream reports
`connecting`; a lost one reports `last frame <n>s ago`.

For live verification of DingTalk or Feishu, run the repository's live gate
and retain its redacted receipt. Do not treat a local smoke response as
provider acceptance. Open the workbench URL printed by `serve` to verify the
local Channel.

## Existing coding tasks

Coding Tasks and Automation Jobs are distinct durable queues:

```text
voxloom --data-dir DATA task list|show|cancel|retry --json
voxloom --data-dir DATA job list|show|plan|cancel|retry --json
```

`task` refers to Channel-admitted coding work with Runtime authority snapshots
and notification recovery. `job` refers to scheduled Routine work and carries
a machine/Workspace Lease.

Task detail includes execution mode, protocol, completion-delivery disposition,
and message-effect states. Protocol-v2 group work orders acceptance before its
independent group-summary and originator-direct completion effects. A completed
foreground source stream does not send duplicate proactive effects.

## Signed-in personal commands (voxloom my)

`voxloom my` acts as a signed-in account user against a running service. It is
separate from the `--data-dir` administration commands: no data-dir state is
read except the stored session.

```text
voxloom my login --server URL --username USER [--password-stdin]
voxloom my status [--server URL] [--json]
voxloom my logout [--server URL]
voxloom my team list
voxloom my team show --team ID
voxloom my team add --coordinator ID --member ID [--member ID ...] [--name NAME] [--dry-run] [--ack KEY]
voxloom my team export --team ID
voxloom my team apply --file team.json [--team ID] [--expected-revision N] [--dry-run] [--ack KEY]
voxloom my team enable|disable --team ID [--expected-revision N] [--dry-run] [--ack KEY]
voxloom my team delete --team ID [--expected-revision N]
voxloom my team check --team ID
voxloom my team preview --team ID [--revision N]
voxloom my team run --team ID --input TEXT [--expected-revision N] [--idempotency-key KEY]
voxloom my team runs --team ID [--limit N]
voxloom my team limits
voxloom my agent list
voxloom my agent show --agent ID
voxloom my agent update --agent ID (--ability TEXT | --profile-file FILE) [--expected-revision N]
voxloom my task show|collaboration|cancel --task ID
voxloom my task reply --task ID --input TEXT [--expected-revision N]
voxloom my task approve|reject --task ID --approval ID [--expected-revision N]
```

All commands accept `--json`, and `--server URL` selects a stored session when
more than one exists.

**Control-plane groups.** These call the account's MCP control tools (one tool per verb; `--json` prints the tool payload, tool errors keep `code`/`message` and exit non-zero, `confirmation_required` exits with the confirmation code).

```text
voxloom my memory list|get|remember|recall|retire|restore|forget --agent ID   # --status --limit --candidate --text --query --revision; forget needs --yes (or a terminal "yes")
voxloom my conversation list|open|state|mode                                  # open --agent; state --installation --revision --action pause|resume|unbind; mode --task-mode/--reply-mode
voxloom my account connect|check|revoke --provider dws|a1|github              # MCP-backed; `my accounts` stays the cookie-based group
voxloom my operator users list|enable|disable|channel-task                    # operator ACCOUNT only (listed in operatorAccounts); separate from `voxloom operator` (Bearer token)
voxloom my operator groups list|create|update|delete
voxloom my operator channels list|enable|disable|default-agent
voxloom my operator installations list|bind|state|mode
voxloom my operator settings get | default-model set | operator-accounts set
```

Destructive operator verbs (disable user, delete group, unbind, default-model,
operator-accounts) have no client-side acknowledgement flag: the server answers
with `confirmation_required` or an `awaiting_user_approval` payload, printed verbatim.

**Login.** `--password-stdin` reads the password from stdin (for scripts);
without it the password is prompted with masking, and without a TTY the command
fails. `--password` is refused because it leaks into process lists. `--server`
must be the service's canonical origin (default `http://127.0.0.1:47821`;
`localhost` is rejected, non-loopback hosts need https). The session cookie is
stored in the 0600 credential store under the data dir (`credentials.json`, key
`cli-session:<hash of origin>`), and `cli-session.json` remembers the last
origin. No command prints the cookie; errors redact it. An expired session
keeps the credential and asks for a new `login`.

**Quick team flow.**

```text
voxloom my team add --coordinator COORD --member WRITER --member REVIEWER
voxloom my team check --team TEAM          # exit 1 while blocked; warnings do not block
voxloom my team run --team TEAM --input "..."   # prints the request id and the Console link
voxloom my task collaboration --task ID    # child tree with states and child task ids
voxloom my task reply --task CHILD_ID --input "..."          # child waiting for information
voxloom my task approve --task CHILD_ID --approval APPROVAL  # child waiting for authorization
voxloom my team runs --team TEAM
```

`team run` reads the team revision and the coordinator's current Agent
revision and submits them; pass `--expected-revision` to pin the team revision
you reviewed. A `team_selection_required` or `team_unavailable` answer is
printed with the server's message. `task collaboration` marks `input_required`
as 等待补充信息 and `auth_required` as 等待授权; use the printed child task id
with `reply`, `approve`, `reject` or `cancel`.

**Export and apply.** `team export` prints a portable JSON (including `teamId`
and `revision`). Edit it and `team apply --file team.json` replaces the team as a
whole, sending the current revision (or `--expected-revision N`) and never
retrying on conflict. Use `--dry-run` to see the field diff without writing.
Widening changes answer `confirmation_required`; the command lists
`--ack KEY` lines and exits 3 until each key is acknowledged.

**Exit codes.** 0 success; 1 a negative answer that is not an error (`team check`
not ready, logout not completed); 2 error (not logged in, server refusal,
revision conflict, bad arguments); 3 confirmation required.

### Mounting MCP servers into Agents

```text
voxloom --data-dir DATA agent add|update ... [--mcp-server ID[,ID...]|none] [--ack mcpServers+:ID]
```

`--mcp-server` replaces the Agent's list (max 16, unique) of `mcp add` ids; an id
that is not configured is refused at write time. Adding an id is confirm-tier
(preview, `--ack mcpServers+:<id>`, exit 3); removing one or `none` is direct. An
Agent cannot change its own list through `agent_self`, and the sanitized Agent
catalog never exposes it.

- **Where it applies.** Personal-task runs (DingTalk, Workbench, `my task`) of an
  Agent run by its owner, through the agent executor. Other run paths
  (in-process Runtime, scheduled routines, chat) do not mount MCP servers yet.
- **Credential stays in the parent.** The parent starts a loopback proxy and
  gives the run a per-run bearer that is revoked when the run ends. The upstream
  token, its refresh and OAuth never reach the executor or the model.
- **Tool names** are `<serverId>__<tool>` (server ids contain no underscore, so
  the first `__` splits them); the Runtime shows them as `mcp.mcp.<serverId>__<tool>`.
- **Read-only by default.** On a `readOnly` server, write-tier tools (no
  `readOnlyHint: true`, or matching `--confirm`) are hidden and refused with
  `tool is write-tier; server mounted read-only`. `tools.allow|deny` filter first.
- **Write tier needs the user.** On a server added with `--allow-write`, every
  write-tier call is held. DingTalk gets the Agent name, server, tool and a
  scrubbed argument summary with a 6-character code; the requester replies
  `确认 <码>` to execute or `取消 <码>` to refuse (only the requester's own reply
  counts; other messages get the usual in-progress notice). The same approval
  can be decided in the Console API / `voxloom my task approve|reject --task ID
  --approval ID`. Declined: the call fails with `user declined`; unanswered
  after the window (4 minutes, bounded by the Runtime's 300 s MCP timeout):
  `confirmation expired`. Nothing is ever auto-approved, and the task's reply is
  treated as private in group conversations.
