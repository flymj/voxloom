# VoxLoom

VoxLoom is a single TypeScript executable for running reusable Agent
definitions in isolated conversations. A DingTalk connection can serve many
groups and direct chats; every bound conversation receives its own installation
workspace, knowledge, message history, coding-task ledger, and Runtime scope.

VoxLoom can also operate without DingTalk. Its CLI configures the local
execution node, authorized Workspace Pools, scheduled read-only Agent Routines,
durable Jobs, and Resource Leases. `voxloom serve` keeps Channel and scheduler
loops running together; `voxloom tick --until-idle` provides a bounded wake-up
mode for cron or systemd timers.

The executable embeds the TypeScript Flyclaw Runtime in process for ordinary
conversation, intent routing, knowledge, and the main Agent's durable memory.
Repository-aware work is delegated to the separate unified Aerie executable;
Aerie is a task-local coding executor and never owns the conversation memory.
VoxLoom does not start KnowLoom. KnowLoom releases can be imported
as immutable static knowledge, while conversation-derived knowledge remains in
the installation that produced it. Delivered group conversation windows can
produce typed, pending solution/decision/suggestion/issue candidates; only an
explicit confirmation activates them.

See the [architecture index](docs/architecture/progress.md) for production entry points, state ownership, and repository checks.

## Build, install, and release

Use Bun **1.4.2** from `package.json` for dependency installation, verification,
and release builds. Remote deployment uses the same pin by default. If
`VOXLOOM_BUILD_BUN_VERSION` is set for deployment, put the matching Bun on
`PATH` for local verification.

The build produces a self-contained binary. The target machine can run it
without installing Bun.

```bash
bun install --frozen-lockfile
bun run test
bun run typecheck
bun run compile                 # writes dist/voxloom for this host
VOXLOOM_BUILD_TARGET=bun-linux-x64 bun run compile   # dist/voxloom-linux-x64
```

After changing browser assets, run `bun run console:build`,
`bun run workbench-ime:build`, or `bun run workbench-client:build` as applicable
with the pinned Bun. Compilation rebuilds and checks all three bundles
byte-for-byte against the committed assets.

Executor env: a personal-tool approval or account wait parks the run (no held executor slot) whenever the Runtime advertises `personal_authority_resume`; set `VOXLOOM_PERSONAL_AUTHORITY_PARK=0` on the executor to force the older hold path.

OS sandboxing is optional and disabled by default for account and Chat workers.
Set `VOXLOOM_ACCOUNT_SANDBOX=1` to enable Bubblewrap on Linux or `sandbox-exec`
on macOS. Only this mode requires executable `/usr/bin/bwrap` and enabled
unprivileged user, mount, and PID namespaces on Linux (`NoNewPrivileges=true`
is supported). Unset the variable or set it to `0` for normal operation without
those tools. Chat works in both modes. Room authorization, separate worker data,
and tool-free Chat execution apply in both; OS-level file/process isolation is
provided only when the sandbox is enabled. Explicit enablement fails if the
required sandbox is unavailable.

Install locally and publish the family channel, the same way Aerie and Rivet do:

```bash
bun run install:local -- --notes "what changed"
# copies dist/voxloom to ~/.local/bin/voxloom
# writes /ppusw/share/flymj_share/flyclaw-family/voxloom/manifest.json
```

`--no-publish` installs only the local binary. `--family-root PATH` publishes
somewhere else. `FLYCLAW_FAMILY_ROOT` and `VOXLOOM_FAMILY_ROOT` also work.
Cross-compile every platform you ship, then `bun run publish:family`.

Clients:

```bash
voxloom version
voxloom update --check
voxloom update --yes
```

The compiled smoke starts `dist/voxloom` from a source-free working directory,
runs the deep doctor, exercises two separate compiled-process recovery phases,
loads the embedded administration console, performs a revision-checked Agent
mutation, and samples both process trees for Python or sidecars:

```bash
bun run smoke:compiled
```

## Optional features (build-time switches)

DingTalk and Workbench are always available. The default binary also enables
the features marked **default on** in the table. An explicit build or source
configuration selects the features to enable.

| feature | what it turns on |
|---|---|
| `channel:feishu`, `channel:pzone`, `channel:chat`, `channel:board` | the Feishu / PZone / chat / board channel adapters (connections of a disabled provider stay in storage, are marked `provider_disabled` and are never connected) |
| `a2a` (default on) | `kind: a2a` Agents, A2A publication, the inbound A2A server and the outbound A2A client |
| `qca` (default on) | `kind: qca` Agents, the QCA executor, remote delegation and the QCA catalog |
| `teams` | 协作团队 (Console page, API, `voxloom my team`, team-run admission) |
| `announcements` | 主动广播 (Console page, API, `voxloom announcement`, scheduler) |
| `routines` | 会话推送计划 (Console page, API, `routine`, `tick`, scheduler; `job`, `lease`, `node` and `workspace-pool` also need `coding-pipeline`) |
| `ops` | 执行机器 and 任务看板 (Console pages, `/api/admin/v1/ops`, board task worker, robot progress pump) |
| `coding-pipeline` | the coding task pipeline: coding task service / scheduler / runner / execution coordinator and notifications, the Aerie coding runtime, the QCA task executor, and the node / workspace-pool / job / lease groups (`/api/admin/v1/{coding,nodes,workspace-pools,jobs,leases}`, `coding`, `node`, `workspace-pool`, `job`, `lease`); without it every request is a general Agent run and write ability comes from the Agent's workspace directories |
| `personal-memory` (default on) | personal DM and Workbench memory stores, their migration, and the personal Dream scheduler |
| `outcome-memory` (default on) | captures host-observed tool and resource failures and recoveries per target and injects them into runs as `MEMORY_OUTCOMES` |
| `group-memory-basic` (default on) | minimal group memory: the installation 群档案 (`MEMORY_PROFILE`, no retrieval and no observations) injected into every run, the 记住 / 查看群记忆 / 撤销记忆 / 恢复记忆 commands (steward and operator rules unchanged), the hourly lifecycle upkeep, the read-only Console 群档案 view on the session detail (list, retire) and `knowledge candidate list\|forget\|forget-report` for the operator. No observer, Dream, `group_memory` tool, 👍/👎 learning, candidate review or digests |
| `group-memory` | opt-in full group memory (implies `group-memory-basic`): group knowledge and Dream: the conversation observer, memory lifecycle (candidates, expiry, tombstones, outbox), digests, the `group_memory` tool and Dream scheduler, the Console 群知识 / 自省日志 folds, `knowledge candidate\|forget\|forget-report\|digest\|action\|member-setting` and `conversation memory-steward\|memory-prompts` (admin routes under `/api/admin/v1/installations/:id/{knowledge/candidates,dream-journal}`); `dreamTime`, `dreamTimeOverride` and `memoryModelId` stay in the schema but are ignored. KnowLoom retrieval (`knowloomKbs`, personal knowledge) is not part of it |
| `memory-observation-retrieval` | includes automatically recorded observations in `MEMORY_RETRIEVAL` |
| `task-connector` | opt-in external-task connector: polls the instances in `<data root>/task-connector.json`, claims tasks, runs them as personal Agent tasks and writes results back; read APIs `/api/auth/v1/connector-{tasks,instances}`. See `docs/operators/task-connector.md` |

The account worker's internal chat transport stays on. The Console exposes the
effective features in the `features` field of `GET /api/admin/v1/session`.
`voxloom version` shows the configured selection and its source, while
`voxloom version --json` and `voxloom doctor` report effective features. The
operator 需要处理 page shows a notice when storage still holds connections,
sessions or Agents of a disabled feature.

Enable features when you compile (the list is then fixed in the binary):

```bash
VOXLOOM_FEATURES=routines,qca bun run compile   # dist/voxloom-qca+routines
bun run compile:all                              # every feature -> dist/voxloom-all
bun run compile                                  # default build -> dist/voxloom
```

A non-default selection is written beside `dist/voxloom`, never over it. From
source (`bun src/main.ts`) set `VOXLOOM_FEATURES` in the environment instead:
`all`, a comma-separated list, empty for none, or unset for the default. Under
`bun test` the default is `all`, so the suites keep covering every subsystem. A
gated CLI command prints `该功能未在本构建中启用（VOXLOOM_FEATURES）` and exits
2; a gated API route answers 404 `feature_disabled`; creating or newly enabling
a gated Agent field answers 400 `feature_disabled`. `bun run verify` compiles
and smokes the default binary and also compiles the `all` variant.

## Local administration console

Start the non-technical workbench from the same executable:

```bash
./dist/voxloom --data-dir /path/to/voxloom-data console
```

Open the complete local URL printed at startup. It includes a token in the URL
fragment; do not share it. The token is stored in the data directory and reused
across restarts. The console defaults to `127.0.0.1:47821` and can run
alongside `voxloom serve` against the same data directory. The browser
remembers the token in local storage. The sign-in screen asks for it when none
is stored. Stop the console with `Ctrl-C`.

For deployments with a non-loopback listener, set `--host ADDR`. For account
sign-in, set `--public-origin ORIGIN` to the exact HTTP(S) origin users open in
their browser, including any non-default port. For example, a deployment behind
an HTTPS reverse proxy would use that proxy's public HTTPS origin.

Start the workbench as a local application from the same executable:

```bash
./dist/voxloom --data-dir /path/to/voxloom-data app
```

The process prints a loopback URL and opens it. The workbench is also an
installable web app (`display: standalone`). After the first sign-in, the
browser keeps the token; reconnecting the live transcript reloads history
instead of staying on “正在思考”.

### Conversational administration

A registered user can manage their own Agents and knowledge bases by talking to
any Agent in DingTalk, the Workbench or a web task page: list, create, update,
enable, disable and delete Agents, test and add MCP servers, query knowledge,
control loops, and create a knowledge base from DingTalk links and bind it to an
Agent. The tools (`voxloom_admin.*` for Agents, models, MCP servers and loops;
`voxloom_knowledge.*` for knowledge bases and knowledge jobs) share their catalog with the remote MCP
tools and run as the person's own account, never the operator's.

They are not offered in scheduled runs, delegated runs (agent_call, A2A, digital
twin, remote MCP), shared-group runs or rehearsals; the Agent's self-context
says why. Changes that widen an Agent (a new knowledge base or MCP mount, a model
change, higher thinking effort) are not written: the person approves them by
replying 「确认 码」 in DingTalk, in the Workbench card or on the Console task
page within 10 minutes. The Console and CLI remain the place for operator-scope
administration and for widening confirmations such as publishing to a wider audience.

## Calling an Agent from other applications

A running VoxLoom serves the Agent API at `/api/agent/v1`: list your Agents, start a run, stream its events (including
token deltas), answer questions and approvals, cancel. It takes the personal access key that `voxloom login` stores, as a
bearer only. The generated contract is `docs/contracts/voxloom-agent-api.v1.json`.

- Library: `sdk/agent-client` (`@voxloom/agent-client`, no dependencies; Bun, Node, Electron main process). The same SDK can
  also talk to any A2A agent (`@voxloom/agent-client/a2a`); VoxLoom's own A2A door stays an opt-in feature: set
  `VOXLOOM_FEATURES` to include `a2a` (for example `VOXLOOM_FEATURES=a2a bun src/main.ts`, or compile with it).
- Command: `voxloom ask [--agent NAME] [--conversation ID] [--context-file PATH] [--json] "question"` streams the answer to stdout; piped stdin
  is the prompt, or context when a prompt is given. Exit codes: 0 done, 1 failed, 2 usage, 3 needs input, 4 needs
  approval, 5 not connected, 130 cancelled.
- Discovery: a running server writes `<data dir>/endpoint.json`; `voxloom endpoint [--json]` prints it with the saved
  login (`--with-token` also prints the key).

Conversations (API revision 2): a run may name a `conversation` (`[A-Za-z0-9._-]{1,64}`, chosen by the client, e.g. a
UUID). Runs of one conversation continue the same Agent session, so the Agent remembers earlier turns, also across
restarts. A conversation belongs to one Agent and runs one turn at a time (a second run while one is unfinished is
`conversation_busy`, 409). `GET /conversations` and `GET /conversations/:id/runs` list them (derived from the task
records; only the newest 1000 conversation runs are scanned). Needs the executor path that `voxloom up` and server
deployments use. SDK: `conversation(client, agent, id?).send(...)`; CLI: `voxloom ask --conversation ID`.

### Moving an Agent between machines

`voxloom agent-bundle export --agent NAME --out FILE [--memory none|agent|agent+person] [--knowledge none|describe]` writes one
`.vxagent` file (a zip, format `voxloom.agent-bundle.v1`); `voxloom agent-bundle inspect FILE` verifies it and shows what it
holds without any server; `voxloom agent-bundle import FILE [--model ID] [--kb INDEX=REF]... [--yes]` on the other machine
prints exactly what would be created and what is missing, asks (or `--yes`; without a terminal and without `--yes` it exits
6 having imported nothing), and then creates a **new** Agent in your own account. Nothing is ever overwritten. The same
operations are `GET /agents/:owner/:agent/bundle`, `POST /bundles/preview` and `POST /bundles/import?confirm=...` in the Agent
API (API revision 3) and `exportBundle` / `previewBundle` / `importBundle` in the SDK; they need a management-preset key, and
export needs you to own the Agent.

- What travels: instructions, service profile, model choice (replaced by the platform default, reported `model_substituted`,
  when the model does not exist on the other side, or by `--model`), limits, thinking effort, behaviour flags (knowledge-source
  and code-path disclosure, dream time), the installed skills (verified by digest), MCP server definitions, and, only if you
  ask, active non-sensitive memory records (`--memory agent`, plus your cross-Agent layer with `agent+person`) and
  descriptions of your own knowledge bases (`--knowledge describe`: name, kind and, for DingTalk-built bases, the link set).
- What does not travel: credentials, tokens and header values (an MCP server that had one arrives `credential_missing` and you
  add it yourself), knowledge content (descriptions are reported `knowledge_missing`; bind one with `--kb INDEX=REF` or leave it
  off), sensitive memory, outcome memory, pending or retired memory, raw conversations, Dream journals, and any id of the
  source account, Agent, run or message.
- Imported memory goes through the normal memory rules (secret check, forgotten-text tombstones, duplicates); confirmed records
  arrive active, automatically learned ones arrive pending for you to confirm; importing the same file twice adds nothing to
  the same Agent. Without the `personal-memory` feature the Agent is imported and memory is reported as skipped.
- Trust: a bundle is **integrity-checked but not signed**. Every file is pinned by sha256 in its manifest, which detects damage
  and tampering with a file, not a forged bundle: it can carry skills and MCP servers, so import only files from a source you
  trust. That is why import is two steps: the preview prints a `confirm` value over the exact plan and the file, and the
  import must repeat it.

### Personal mode

`voxloom [--data-dir PATH] up [--port N] [--exit-with-parent] [--json]` is the one-command setup for one owner on one
machine. It starts only the console server, bound to 127.0.0.1 (`--port 0` takes any free port), and then: creates the
owner account on a fresh data directory (named after your OS user, with a random password nobody sees) or reuses the single
existing one (more than one enabled account is refused: that is a server); mints a fresh local access key for the actual
port and saves it as the CLI login, so `voxloom ask`, `voxloom endpoint` and the SDK work with no login step; starts and
supervises a same-user `agent-executor` (restarted with backoff, ended with `up`, never left behind if `up` dies); and
creates a default "Assistant" Agent when the owner has none. It prints the endpoint and the state of executor, model and
Agent. A missing shared model is reported with the `provisions` commands that fix it, never hidden. Registration is closed
while it runs, and only one `up` runs per data directory (a second one exits with code 7 and names the running endpoint).

The trade-off, stated plainly: in personal mode the Agent's tools run **with your OS user's rights**, not behind the
isolated executor account. Use it on your own machine for your own Agents; a multi-account server keeps the isolated
executor, and `up` refuses a data directory configured for dedicated executors. An executor link configured through the
environment (an installed executor) is used as is, and `up` starts none.

For apps that spawn VoxLoom as a sidecar: `--exit-with-parent` stops `up` (executor included) when its stdin closes, so a
crashed shell leaves no server behind; `--json` prints one `{"event":"ready","origin",...}` line on stdout when ready;
SIGINT/SIGTERM stop it cleanly and remove `endpoint.json` and the lock.

## Terminal chat and shared rooms

`pzone-chat` can use VoxLoom accounts and Agents without a PZone server or
webpage. In the VoxLoom Agent form, choose **off** (unpublished; only the owner
can chat), **registered** (any signed-in VoxLoom account or valid user token),
or **public** (anyone, without supplying a user token). The default is off.
A user token sees that owner's off Agents plus registered and public Agents;
without one, the directory shows only public Agents, including Agents defined
in the platform root registry. Existing private Agents
migrate to off and existing public Agents to registered, so anonymous access
requires an explicit new choice.

```bash
voxloom --data-dir /path/to/voxloom-data serve --workbench-port 8141
pzone-chat --backend voxloom --server http://127.0.0.1:8141
```

Register in the VoxLoom Console or Workbench (no invitation is needed), then sign in
inside the terminal with your account password or a 14-day chat-only user token.
Agent owners do not automatically become members of their visitors' Rooms. Create group Rooms with humans and
registered or public Agents, and mention Agents to speak. Agents can mention each other; every invocation
receives the same complete published Room history through its trigger. Automatic
reply chains are bounded and can be stopped by any member. Execution remains
tool-free; replies arrive through SSE once model completion finishes.
See the [chat guide](docs/operators/chat.md) for deployment and boundaries.

## Operator flow

The normal setup order is:

1. Create one or more reusable Agent definitions.
   Optionally install and enable [Agent-owned Skills](docs/operators/agent-skills.md)
   in the Agent editor or with `skill install --agent ID` and `agent update --skills`.
   On embedded Runtime Runs, local Agents also know their own Skill directories
   and can install packages with `host_skills.install` and enable them with
   `host_skills.enable` for future Runs. Completion-only Chat is excluded.
   An Agent codes inside its own workspace directories with the embedded Runtime; a
   `read_write` directory is what grants write ability. Repository-aware task
   routing belongs to the optional
   `coding-pipeline` feature.
2. Add a Channel connection and configure its card/reaction settings.
3. Start VoxLoom so incoming conversations are discovered.
4. Bind each group to one Agent definition and an Agent revision policy.
   Repositories are not bound: a member asks the Agent, which clones into its
   own workspace under `projects/` and pushes with the requester's own
   `acode` / `gh` connection (see
   [repositories in the Agent workspace](docs/operators/multi-repository-tasks.md)).
5. With the optional `coding-pipeline` feature, inspect, cancel, or retry
   durable coding tasks by revision.

A 「知识库问答」 Agent (`voxloom agent add --preset kb --knowloom-kb …`, or the
preset in the create drawer) answers knowledge questions directly from its bound
knowledge bases, through the QA lane. To make one group or direct chat answer-only
for everyone, set that conversation's task mode to 仅问答
(`voxloom installation task-mode --mode answer_only`); the same Agent keeps
working normally in its other conversations.

For background work, initialize the local resource inventory, create a Routine,
then inspect its Jobs and Workspace Leases through the CLI (the `job`,
`lease`, `node` and `workspace-pool` groups need the `routines` and
`coding-pipeline` features). The operator Skill
under `skills/voxloom` records the current command and safety contract.

The delivered boundary and target architecture are recorded in the
[Phase 1 foundation design](docs/superpowers/specs/2026-08-24-voxloom-phase-1-foundation-design.md).
Current verification status, rollout notes, and follow-up work are in the
[Phase 1 foundation handoff](docs/handoffs/2026-08-24-voxloom-phase-1-foundation-handoff.md).

See [DingTalk operations](docs/operators/dingtalk.md) for exact commands,
[personal DingTalk digital twin operations](docs/operators/personal-digital-twin.md),
[Aerie coding operations](docs/operators/aerie-coding-agent.md),
[streaming-card setup](docs/operators/dingtalk-streaming-card.md),
[static knowledge operations](docs/operators/static-knowledge.md), and
[DingTalk group robot delivery](docs/operators/robot-delivery.md). See the
[local console guide](docs/operators/console.md) for the visual setup and
day-to-day management flow.

## Current acceptance boundary

Automated source, compiled-binary, isolation, Runtime-authority, task recovery,
and notification recovery checks are available. Real DingTalk acceptance is a
separate gate and remains `NOT RUN` until a redacted provider receipt is
recorded. Source tests and SDK request-shape tests are not substitutes for a
live Stream callback, visible card, reaction, or proactive direct message.
Registry and workspace migrations are forward-only; use a data-directory
backup when validating an upgrade because an older binary cannot reopen the
new schema.
