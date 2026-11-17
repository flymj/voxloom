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

**D4b — Models (2026-11-18, capability `models`, additive on revision 4).** `GET /api/agent/v1/models` answers which models an
Agent can be given, for an app that lets its owner pick one (Flybots' New Agent dialog): `{models: [{modelId, label, default}]}`, the
catalog `list_models` reads reduced to what may be shown, with `default` marking the model an Agent created without `model` follows
(resolved from the account's provisions and catalog exactly as `create_agent` resolves it). Management preset only. An Agent created
without `model` keeps following the default when it changes; a `modelId` from this list pins it. A model the account cannot use is
refused by `create_agent` / `update_agent` as `invalid_arguments` with the reason.

**D4a — Run activity (2026-11-16, capability `activity`, additive on revision 4).**
`GET /api/agent/v1/runs/:id/activity?after=&limit=` answers what a run did, for the person who owns it: the model's
thinking per turn, its tool calls with input and outcome, and the calls the run made to other Agents (who, state, what
was asked and answered, the callee's own run id). It is a projection of the owner's step trace and the collaboration
store (`src/agents/api/activity.ts`): only the listed kinds leave, no step detail is passed through as it is, and text
was masked when the trace was written. Management preset only; another account's run is `not_found`. The run events
above are deliberately unchanged: they also feed channel cards and group conversations, where tool names and model
reasoning must not appear, so the richer view is a separate owner-only read rather than new event kinds.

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

**D10 — Network.** A2A stays opt-in on the server (decided by the owner 2026-11-14); the SDK ships an A2A backend. Agent-card listing, scoped keys and the existing share and
consent rules govern it when the feature is enabled. No new protocol.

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
| S6 | A2A stays opt-in on the server (decided by the owner 2026-11-14); A2A backend in the SDK (`@voxloom/agent-client/a2a`) | S2 |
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

## 6. S7 design note — conversations (Agent API revision 2)

Facts (read from source 2026-11-14): every `submit_task` / Agent API run opens a fresh Runtime session; the source's
`conversationId` plays no part in choosing it. Multi-turn continuity exists only on the channel path, where
`admitChannelTask({session: {key}})` hands the executor a durable session key (hex, 32–64 chars) that becomes Runtime
scope `executor:s:<key>` and a stable workspace; the executor allows one live run per session key and keeps durable
sessions across restarts. `replyTask` answers a parked question and cannot continue a finished task. The source fields
live in `personal_requests.source_json` (no column, no index on the conversation); `taskPayload` exposes none of them.

Design — a conversation is a name for a Runtime session, not a second history store:

- **Identity.** The client chooses the conversation id (`[A-Za-z0-9._-]{1,64}`, typically a UUID; a launcher may use a
  fixed name). There is no create call and no conversation table: a conversation exists once a run names it. This keeps
  the control database schema untouched.
- **Admission.** `POST /runs` takes an optional `conversation`. The run's source records it
  (`conversationId = "api:<id>"`, a prefix no other surface uses) and the task is admitted with session key
  `sha256(JSON["agent-api", userId, agentOwnerId, agentId, id])`. Runs of one conversation therefore share the Runtime
  session and workspace, exactly as channel turns do. A conversation belongs to one Agent: naming it with a different
  Agent is refused. Without `conversation`, behaviour is unchanged (a fresh session per run).
- **One turn at a time.** While a run of the conversation is not terminal, a new run is refused with
  `conversation_busy` (409); a run parked on a question is answered through `reply`, as today.
- **History.** `GET /conversations` lists the caller's conversations (id, agent, first input as title, run count,
  last activity); `GET /conversations/:id/runs` returns its runs oldest first, each with the user's input and the run
  view. History is derived from the task records the core already keeps; token-level replay of a turn uses that run's
  event stream (subject to its existing retention).
- **Run view.** Agent API run views gain `conversation` (id or null). The shared `taskPayload` used by MCP is not
  changed.
- **Compatibility.** Additive: API `revision` 2, capability `conversations: true`, one new error code. The SDK
  (1.2.0) adds `conversation` to `startRun`, the two listing calls and a small `conversation(backend, agent, id?)`
  helper with `send(input)`; `voxloom ask --conversation ID` continues one.

Not included: deleting or renaming a conversation, forking, and server-side pruning of old sessions (the executor's
durable session store has no eviction today; that is a core follow-up, not an API matter). Continuity needs the
executor path; the test-only in-process runtime ignores session keys.

## 7. S5 design note — portable Agent bundle (Agent API revision 3)

Facts (read from source 2026-11-14): the existing export is an in-instance hand-off to the operator
(`voxloom.agent-export.v1` snapshot + skill zips, no download route). Its pieces are reusable: the snapshot assembly
from the owner's tenant registry, the deterministic zip writer, the hardened archive reader, the portable skill digest,
`AgentSkillStore.stage/installPrepared`, `AdminService.createAgent/updateAgent`. Personal memory is a per-(account,
Agent) SQLite workspace whose identity is derived from the account and Agent ids, so a store cannot be copied; the
memory text itself (`dynamic_candidates`: kind, title, content, fact type, subject, validity, confidence, tier, use)
is plain values, and `MemoryLifecycleService.create` can insert records. No memory export exists. Knowledge-base ids
are local to a KnowLoom instance, share references (`s:`) are local to an installation, and VoxLoom has no KB content
export; the only installation-independent description is a DingTalk link set kept by the KB-create job store. The repo
has no asymmetric signing — only sha256 pins.

**Format.** One file, `<name>.vxagent`: a zip written by the existing deterministic writer.

```
manifest.json   { schema: "voxloom.agent-bundle.v1", bundleId, createdAt, producer: {product, version},
                  agent: {displayName, sourceRevision}, includes: {skills, memory, knowledge},
                  files: [{path, sha256, size}] }
agent.json      the definition: the export snapshot's fields (instructions, service profile, model + resolution
                state, thinking effort, limits, MCP servers without secrets, skill names + digests) plus the portable
                behaviour flags the snapshot drops (disclosure flags, dream time)
skills/<name>.zip
memory.jsonl    optional; one record per line
knowledge.json  optional; descriptions, never content
```

The manifest pins every other file by sha256. That is integrity, not authenticity: a bundle is as trustworthy as
where it came from, and the import preview says so. Signing waits for a key story worth having.

**Memory (opt-in, off by default).** Exported: active records of the Agent's own store — kind, fact type, title,
content, subject, validity, confidence, tier, use, created time. Never exported: pending, rejected, retired and
forgotten records; records marked sensitive; outcome records (they name MCP servers and KBs of the source
installation); raw conversation messages, Dream journals, skill candidates, audit and usage tables; any actor, run or
message id. The person-level store (`_person`, facts about the owner rather than the Agent) is a second, separate
opt-in. Import re-creates records through the memory lifecycle service — so the secret check, tombstones and the
learning gate apply — with provenance `bundle:<bundleId>` and an idempotent source id per record, so importing the
same bundle twice adds nothing. A build without the `personal-memory` feature imports the Agent and reports the
memory part as skipped.

**Knowledge.** Content does not travel (no export exists on the KnowLoom side). With the option on, each of the
Agent's own KBs is described — name and, when the KB-create job store has it, the DingTalk link set — so the receiver
can re-create or bind it. Import shows each as `knowledge_missing` and lets the importer map it to a local KB or
leave it off; nothing is bound silently.

**Model, MCP servers, credentials.** As in the existing export: no secrets; servers that had one arrive
`credential_missing`; a model id that does not resolve on the receiving side is reported and replaced by the platform
default unless the importer names another.

**Surface.** Part of the Agent API, so the SDK, the CLI and the desktop app use one path, and it works in personal
mode (which has no browser session):

```
GET  /api/agent/v1/agents/:owner/:agentId/bundle?memory=none|agent|agent+person&knowledge=none|describe
POST /api/agent/v1/bundles/preview      (the file)  → what it contains, what will be missing, confirm digest
POST /api/agent/v1/bundles/import       (the file + the confirm digest + optional model / KB mapping) → the new Agent
```

Export is owner-only (the caller must own the Agent). Both need a management-preset key. Import creates a new Agent
in the caller's own account and never overwrites one. Because a bundle can carry skills and MCP servers — a capability
widening — import is two steps: preview returns a digest of exactly what will be created, and import must echo it, the
same acknowledgement pattern `my team apply --ack` uses. CLI: `voxloom agent-bundle export|inspect|import`
(`inspect` reads a file with no server).

## 8. Not in scope

Token-level streaming over A2A, bundling KnowLoom, credential transfer, and browser pages calling the Agent API
directly (no CORS; a page goes through its own host process).
