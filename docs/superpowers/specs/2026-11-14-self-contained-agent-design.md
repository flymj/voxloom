# Self-contained, exportable VoxLoom Agent — design

Date: 2026-11-14. Status: accepted (owner decision delegated), slices below.

## 1. Goal

A VoxLoom Agent — its capability (instructions, skills, tools), knowledge and memory — should be usable from any
application on the owner's machine (Prism editor, a global hotkey, Aerie TUI `@agent`) and, later, across the network,
through one stable, versioned API. Consumers should need a small library or one CLI command, never a copy of VoxLoom
internals.

## 2. Where we are (2026-11-14, `0d027468`)

Four call surfaces exist, none of which is "run this Agent and stream the answer to its owner's app":

| Surface | Full Agent run | Streaming | Caller | Problem as a consumer API |
|---|---|---|---|---|
| Chat API `/api/chat/v1` | no (completion only, no tools, no memory) | room SSE, no token deltas | account or guest | wrong capability level |
| Inbound MCP `/api/mcp/v1` | yes (`submit_task`) | no (60 s long-poll) | model hosts | tool-shaped, ~90 tools, polling |
| A2A `/a2a/agents/:id` | yes | SSE, committed bodies only | another party | feature-gated off; approvals are owner-only by design |
| `/api/auth/v1/personal-tasks` | yes | paged polling | the Console in a browser | cookie + Origin only |

Underneath, one invocation core already exists and is sound: a durable **personal task** (`PersonalToolsService`:
`createTask`, `task`, `replyTask`, `decideApproval`, `cancelTask`) with a **run-event log**
(`run-events/model.ts`: status, stage, body.start/delta/reset/commit, question, terminal; monotonically numbered
`readSeq`). Every surface above that runs a full Agent is a projection of it.

Other gaps:

- No version or capability endpoint; no way for a local app to discover a running VoxLoom.
- The only client library, `@voxloom/plugin`, targets the completion-only Chat API and exists twice (this repo's
  `plugin/`, unused here, and a newer diverged copy in Aerie). Aerie's vendored bridge contract is stale.
- A full run needs a registered account, an access key and a separately installed executor (same-user mode is
  macOS-only). KnowLoom is a separate service VoxLoom never starts.
- Agent export is an in-instance hand-off to the operator: no downloadable file, no memory.

## 3. Decisions

**D1 — One core, two doors.** The personal task and its run-event log are the invocation core. Two HTTP doors project
it, distinguished by *who the caller is*, not by transport taste:

- **Owner door — Agent API `/api/agent/v1`** (new). The caller acts as the account that owns or was granted the
  Agent: its own editor, launcher, terminal. It sees token deltas, answers questions and operation approvals, attaches
  editor context.
- **Other-party door — A2A** (existing). The caller is a different party. Committed bodies only; approvals stay with
  the owner. This is the network protocol; the Agent card is its discovery.

Inbound MCP stays as the tool-shaped projection for model hosts; the Chat API stays for rooms and advisors. Neither is
extended for app integration. *Rejected:* making A2A the single wire protocol (the spike showed its other-party rules —
no deltas, `AUTH_REQUIRED` approvals, redacted card — are right for the network and wrong for the owner's own apps);
extending the Chat API to run tools (chat-worker isolation is deliberate).

**D2 — Credential.** The Agent API accepts the existing account access key (`vlu_…`, scope `mcp`, either preset), as a
bearer only; cookies are refused, as on `/api/mcp/v1`. `voxloom login` already stores one per origin, so local clients
work without a new credential flow. No registry schema change. A narrower app-scoped key is deferred until a
third-party app needs less than its owner's task rights. Runs are admitted with the same source provider and run
restrictions as `submit_task` (`"mcp"`), so the trust level is identical to today's MCP door. Approvals that MCP marks
host-only (the Agent's own configuration, write-tier MCP calls) stay Console-only here too and are reported as such.

**D3 — Versioning.** Path major (`v1`) plus an integer `revision` that increases with every additive change.
`GET /api/agent/v1/meta` (no credential) reports product build, API major/revision and a capability map. Rules:
removing or renaming a field, event kind or error code requires `v2`; additions bump `revision`; clients must ignore
unknown fields and event kinds. A generated contract file, `docs/contracts/voxloom-agent-api.v1.json`, is the source
the SDK's constants are tested against (same mechanism as the Aerie bridge contract).

**D4 — Resource model.** `agents` (callable by the key holder) and `runs` (a personal task):

```
GET  /api/agent/v1/meta
GET  /api/agent/v1/agents
POST /api/agent/v1/runs                      {agent, input, idempotencyKey, context?, files?}
GET  /api/agent/v1/runs/:id
GET  /api/agent/v1/runs/:id/events           SSE; id = readSeq; Last-Event-ID or ?after= resumes
POST /api/agent/v1/runs/:id/reply            {expectedRevision, message}
POST /api/agent/v1/runs/:id/approvals/:aid   {expectedRevision, decision}
POST /api/agent/v1/runs/:id/cancel
```

Events are the run-event log entries unchanged (`{readSeq, at, event}`), so the Console, A2A and the Agent API never
disagree on what happened. The stream ends after the terminal event; a client that reconnects with the last id it saw
gets no duplicates. Errors are `{code, message}` with a closed, contract-listed code set.

**D5 — Context.** `context` is a bounded list of `{kind: "selection" | "file" | "note", label, text}` the calling app
supplies (editor selection, current file, working directory note). The server renders it into the task input in one
fixed, fenced format so every consumer's context reaches the model the same way. Binary attachments use the existing
task-file path (`files`).

**D6 — Discovery.** A running server writes `<dataDir>/endpoint.json` (`voxloom.endpoint.v1`: origin, pid, API majors
and revisions, startedAt; mode 0600; removed on clean exit; readers verify the pid and `meta`). Combined with the
stored login profile this lets a local client find and call VoxLoom with no configuration.

**D7 — Consumers get a library and a command.**

- `sdk/agent-client` → `@voxloom/agent-client`: zero-dependency TypeScript, runs in Bun, Node (including an
  Electron main process) and browsers (fetch + streams only; no Bun-only APIs). `discover()`, `meta()`, `agents()`, `run()` returning an async event iterator, `reply`,
  `approve`, `cancel`. Its version is `<apiMajor>.<revision>.<patch>`.
- `voxloom ask [--agent NAME] [--context-file F] [--json] "…"`: built on the SDK; streams text to stdout (or
  NDJSON events with `--json`), reads the prompt or context from stdin, prompts for questions/approvals on a TTY and
  exits with a distinct code when it cannot. This is the universal adapter: Prism's external-agent slot and a hotkey
  launcher need nothing else.

The stale `plugin/` in this repo is left alone until its outside users (PZone) are confirmed; it is not extended.

**D8 — Personal mode.** One owner, one machine: an implicit owner account, a locally minted key, and an executor that
VoxLoom supervises as the same OS user on Linux and macOS. Same-user execution is allowed only in this single-owner
mode; multi-account servers keep the isolated executor. KnowLoom stays optional and is never started by VoxLoom (the
standing repository rule); knowledge is simply absent until an endpoint is configured.

**D9 — Portable bundle.** The export snapshot grows into a downloadable file, `voxloom.agent-bundle.v1`: definition,
skills, optionally memory (opt-in per export, off by default), knowledge by reference (a share) by default.
Credentials never travel; missing model/credential states stay explicit on import.

**D10 — Network.** A2A enters the default build with agent-card listing; scoped keys and the existing share and
consent rules govern it. No new protocol.

**D11 — A standalone desktop app is a shell around a sidecar.** (Added 2026-11-14 on the owner's request: an Electron
app that works with VoxLoom, and with other bots.) The app does not embed VoxLoom's code; it starts the `voxloom`
binary as a child process, as Prism's Electron shell does with `prism serve`, and talks to it over the same doors as
every other consumer. What this requires of VoxLoom, and nothing more:

- *Sidecar contract* (part of S3): start in personal mode on a caller-chosen data directory and an ephemeral loopback
  port; announce readiness through the discovery file (D6); exit when the parent's stdin closes, so a crashed shell
  never leaves a server behind; one instance per data directory.
- *Key handling*: the Electron main process holds the access key and uses `@voxloom/agent-client` (Node); the
  renderer reaches it over IPC and never sees the key. The Agent API therefore sends no CORS headers and stays
  bearer-only. The existing Workbench web client can be loaded in a window against the sidecar for the full chat
  surface; native affordances (global hotkey, tray, notifications, selection capture) use the Agent API.
- *Conversations*: a standalone app is conversational, so a conversation primitive on the Agent API moves from
  "not in scope" to a planned additive revision (S7): a run may name the conversation it continues, and the server
  owns the history. Until then the app uses the Workbench surface for multi-turn chat.
- *Other bots*: the SDK's run, event and question types are defined independently of the VoxLoom transport, behind a
  small backend interface with the Agent API as its first implementation. An A2A backend (S6) lets the same app talk
  to any A2A bot, at A2A's capability level (committed bodies, no approvals). The app itself lives in its own
  repository; this repo ships the binary, the SDK and the contract.

## 4. Slices

| Slice | Content | Depends on |
|---|---|---|
| S1 | Agent API v1 server: routes, SSE, context rendering, meta, error codes, contract generator + file, tests | — |
| S2 | Discovery file; `@voxloom/agent-client`; `voxloom ask`; contract test for the SDK | S1 |
| S3 | Personal mode (implicit owner, supervised same-user executor, local key) | S1 |
| S4 | Consumers: Aerie `@agent` through the SDK (replacing its diverged client for task runs); Prism external-agent preset | S2 |
| S5 | Portable bundle with opt-in memory; import on another instance | — |
| S6 | A2A in the default build, card listing; A2A backend in the SDK | S2 |
| S7 | Conversations on the Agent API (additive revision) | S1 |
| S8 | Desktop shell (separate repository): sidecar launch, IPC bridge, hotkey/tray, Workbench window | S2, S3 |

S1–S2 make every later slice testable from a consumer's seat, so they go first. S3 is the only slice that touches the
host security boundary and gets its own design note before code.

## 5. S3 design note — personal mode (`voxloom up`)

Facts this rests on (read from source 2026-11-14): the console process alone hosts the personal service, the executor
link server and the Agent API; nothing in production spawns an executor (only tests do, with
`agent-executor --data-dir --link --secret-file` as the same user); `VOXLOOM_EXECUTOR_MODE=local` relaxes exactly one
executor check (link directory owned by its own uid) and skips the boundary report on the console side; no code refuses
Linux in local mode, there is just no installer; registration is open; an access key is bound to the console's origin
including its port; there is no per-data-dir instance lock and no parent-death handling. The single-user trial guide
is about 13 manual steps.

`voxloom up [--data-dir P] [--port N] [--exit-with-parent] [--json]` is one foreground process tree:

1. **Instance lock.** One `up` per data directory (lock file with pid, checked for liveness); a second start reports
   the running endpoint and exits.
2. **Console server on loopback.** `--port 0` is allowed here; the real port is published through the discovery
   file. Only the console server starts — not `serve`, so no channel (DingTalk) connects as a side effect.
3. **Owner account.** With no account in the registry, one owner account is created (username from the OS user, a
   random password never shown) and listed in `operatorAccounts`. With exactly one enabled account, that is the owner.
   With more than one, `up` refuses: a multi-account data directory is a server, not a personal install. While `up`
   runs, registration is closed, so the single-owner premise cannot change underneath a same-user executor.
4. **Local key.** Each start mints a fresh `mcp` key for the owner against the current origin, revokes the previous
   local key, and stores it as the CLI login profile for that origin, so `voxloom ask`, `voxloom endpoint`,
   `voxloom mcp serve` and the SDK's `connect()` work with no login step and a changed port costs nothing. Browser
   access to the Console uses the existing login-link mechanism, printed on start.
5. **Supervised executor.** Unless an executor link is already configured by environment (an installed executor wins),
   `up` creates the local link directory (0750), secret (0600) and executor root (0700) under the data directory, starts
   the link server in local mode and spawns `agent-executor` as a child with restart-with-backoff. It refuses when
   isolation is `dedicated_executors`. The child ends with its parent: the executor gains a supervised mode in which a
   closed lifeline (stdin) means exit, so no orphan keeps credentials alive.
6. **Default Agent.** If the owner has none, one general Agent is created on the platform default model, so the first
   `voxloom ask` has something to call.
7. **Readiness, stated not guessed.** On start `up` prints (or, with `--json`, emits one line with) the endpoint and
   an explicit state for executor, model and Agent. A missing shared model is reported with the command that fixes it;
   it is never papered over. Runs against a missing model fail with the existing `personal_model_unavailable` code.
8. **`--exit-with-parent`.** `up` exits cleanly when its own stdin closes (the desktop shell's sidecar contract, D11).
   SIGINT/SIGTERM stop the executor, remove the discovery file and release the lock.

Boundary statement: same-user execution means the Agent's tools run with the owner's OS rights. That is the explicit
trade of personal mode and is confined to it by (3) and (5); the isolated executor remains the default everywhere
else, and nothing here changes its gates.

## 6. Not in scope

Token-level streaming over A2A, bundling KnowLoom, credential transfer, and browser pages calling the Agent API
directly (no CORS; a page goes through its own host process).
