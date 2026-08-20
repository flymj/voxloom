# VoxLoom DingTalk Vertical Slice Design

**Date:** 2026-08-20

**Status:** Approved for implementation planning

**Scope:** Slice 1 only

## 1. Purpose

Slice 1 proves the smallest useful VoxLoom product loop:

```text
DingTalk group @mention
  -> authenticated Stream event
  -> group discovery and binding lookup
  -> application-owned AgentDefinition compilation
  -> embedded flyclaw-runtime run
  -> DingTalk reply
```

The deliverable is one Bun-compiled executable. It hosts multiple application-
level Agents and multiple DingTalk application connections while keeping
`flyclaw-runtime` unaware of Agents, DingTalk, groups, and product knowledge.

This slice intentionally validates the four highest-risk assumptions before
the knowledge product is built:

1. the official DingTalk TypeScript Stream SDK works in the chosen Bun runtime;
2. the complete application compiles and runs as a single executable;
3. `flyclaw-runtime` can be embedded in-process behind a channel-blind boundary;
4. one DingTalk connection can discover and route multiple groups dynamically.

## 2. Decisions already made

- VoxLoom is an independent TypeScript project, not a Vela rewrite or a
  `flyclaw-runtime` application module.
- The distribution is one executable built with Bun. Persistent data and
  credentials remain external to the executable.
- `AgentDefinition` is reusable. Installing the same Agent into two groups
  creates two separate `GroupInstallation` records.
- A DingTalk application connection can serve many groups. VoxLoom also models
  multiple DingTalk application connections from the start.
- The future Channel boundary supports other providers such as Feishu, but
  Slice 1 implements DingTalk only.
- Runtime input is a generic run description. Runtime does not receive
  DingTalk, group-binding, or Agent-lifecycle semantics.
- Vela is reference material for event normalization, lifecycle safety, and
  failure behavior; VoxLoom has no runtime dependency on Vela or Python.

## 3. In scope

### 3.1 Application host

- Start and stop one VoxLoom process.
- Resolve a configurable VoxLoom data directory.
- Start one embedded `flyclaw-runtime` instance in-process.
- Load multiple active Agent definitions.
- Compile an Agent definition into generic runtime instructions and authority
  without exposing the application Agent model to the Runtime.

### 3.2 DingTalk transport

- Use the official `dingtalk-stream` TypeScript package for Stream/DWS ingress.
- Use the official `@alicloud/dingtalk` package behind a local OpenAPI wrapper
  for outbound delivery.
- Run one Stream client per configured DingTalk connection.
- Normalize supported DingTalk text and rich-text chatbot messages into a
  transport-neutral `ChannelEvent`.
- Persist accepted events before returning a success acknowledgement.
- Deduplicate retried events by provider, connection, and transport event ID.
- Reconnect with bounded backoff and expose connection health.
- Reply with a simple text or Markdown message. Streaming AI cards are deferred.

### 3.3 Group discovery and binding

- Treat `(provider, connection_id, conversation_id)` as the stable external
  conversation key.
- Record the first authenticated event from an unknown group as a discovered
  conversation.
- Do not create an active installation automatically.
- Allow an operator to bind a discovered group to an active Agent through the
  CLI.
- Apply binding changes without restarting the process.
- Route subsequent eligible messages through the active installation.
- Keep a stable group workspace identity when the Agent binding changes, so
  later knowledge remains owned by the group rather than by an Agent.

### 3.4 Minimal operator CLI

Slice 1 provides only the management commands needed for the vertical loop:

```text
voxloom init
voxloom agent add/list/show/enable/disable
voxloom channel add/list/show/enable/disable/status
voxloom group discovered/list/show/bind/unbind
voxloom serve
voxloom doctor
```

Secrets must be read from an interactive hidden prompt or a protected secret
source. They must not be accepted as normal command-line argument values.

## 4. Explicitly out of scope

- Feishu or any second Channel adapter.
- A browser-based administration console.
- Static knowledge bundles and KnowLoom integration.
- Dynamic group knowledge, message-window accumulation, solution detection,
  confirmation, revision, disable, or rollback.
- Thirty-day raw-message retention. Slice 1 stores only the durable inbox and
  minimum run transcript needed to validate routing; the retention subsystem
  belongs to Slice 2.
- Coding workspace selection, filesystem mutation, Git operations, and
  DingTalk approval cards.
- Attachments, audio, images, file download, reactions, and streaming cards.
- Automatic Agent selection or multi-Agent planning.
- A claim that ordinary, non-mentioned group messages are observable. That is
  a separate live-platform capability gate for Slice 2.

## 5. Architecture

```mermaid
flowchart LR
    DT1["DingTalk Connection A"]
    DT2["DingTalk Connection B"]

    subgraph VX["VoxLoom single executable"]
        DA["DingTalk Adapter"]
        DA --> IN["Durable Inbox"]
        IN --> N["ChannelEvent Normalizer"]
        N --> R["Binding Router"]
        R --> GI["GroupInstallation"]
        GI --> AH["Agent Host"]
        AR["AgentDefinition Registry"] --> AH
        AH --> RT["Embedded flyclaw-runtime"]
        RT --> OUT["Outbound Renderer"]
        OUT --> DA
        CLI["Operator CLI"] --> AR
        CLI --> R
    end

    DT1 --> DA
    DT2 --> DA
```

### 5.1 Dependency direction

```text
CLI / DingTalk Adapter
  -> VoxLoom application services
      -> VoxLoom domain and storage ports
      -> RuntimeHost port
          -> @aerie/agent-core in-process runtime
```

The embedded Runtime dependency is one-way. No Runtime source file imports a
VoxLoom type, and no generic Runtime request contains `agent_id`, DingTalk
credentials, `conversation_id`, or group-binding policy. VoxLoom may use an
opaque application correlation value only where the Runtime contract already
supports generic correlation.

### 5.2 Provider boundary

The DingTalk implementation sits behind a provider-neutral interface:

```text
ChannelAdapter
  connect(connection)
  disconnect(connectionId)
  normalize(rawEvent) -> ChannelEvent
  send(target, message) -> SendReceipt
  health(connectionId) -> ChannelHealth
```

Provider SDK objects and provider payload types stop at this boundary. Future
Feishu support implements the same interface and reuses the inbox, router,
Agent host, Runtime, and storage.

## 6. Domain model

### 6.1 AgentDefinition

Application-owned reusable configuration:

- stable `agent_id` and display name;
- lifecycle status and revision;
- system instructions;
- model/runtime selection reference;
- enabled capability packs;
- default execution policy.

Slice 1 supports one assistant capability pack. The schema allows later coding
and knowledge capability packs without putting those concepts in Runtime.

### 6.2 ChannelConnection

One independently managed provider application connection:

- `connection_id`;
- provider (`dingtalk` in Slice 1);
- display name;
- DingTalk ClientID/account identity;
- secret reference and secret generation;
- enabled state, revision, and health projection.

Only one live Stream client may own a specific DingTalk ClientID in one
environment. VoxLoom rejects duplicate local connections for the same ClientID
and uses a process-local ownership guard.

### 6.3 DiscoveredConversation

An authenticated external conversation seen before installation:

- provider and connection identity;
- DingTalk `conversationId`;
- conversation type;
- first-seen and last-seen timestamps;
- safe display metadata when available;
- discovery status.

Discovery conveys no execution or knowledge authority.

### 6.4 GroupInstallation

The routing and isolation boundary:

- stable `installation_id` and `workspace_id`;
- external conversation key;
- selected `agent_id`;
- enabled state and revision;
- creation and update audit fields.

The external conversation key is unique. Rebinding changes `agent_id` under a
revision check but preserves `installation_id` and `workspace_id`. Unbinding
disables routing without deleting history.

### 6.5 ChannelEvent

Provider-neutral inbound message:

- provider, connection, and transport event identity;
- conversation and sender identity;
- direct/group classification;
- verified mention state;
- message type and normalized text;
- provider timestamp and receipt timestamp;
- opaque reply capability reference when one exists.

Raw credentials, session-webhook URLs, and SDK instances are never stored in
the event. Ephemeral reply capabilities remain inside the DingTalk adapter.

## 7. Persistence

Slice 1 uses Bun SQLite and one installation registry database under the
VoxLoom data directory. It stores Agent definitions, Channel connections,
discovered conversations, Group installations, inbox records, minimal run
receipts, and audit records.

Every mutable record carries a revision. Operator mutations use compare-and-
swap semantics so concurrent CLI operations cannot silently overwrite each
other. Inbox insertion and duplicate detection are transactional.

Secrets are stored outside normal configuration rows. The storage layer keeps
only a secret reference and generation. Slice 1 persists connection secrets in
a dedicated credential file created with owner-only filesystem permissions;
CI and the live gate may inject the secret from the environment without
persisting it. OS-keychain integration is deferred because it would add a
platform-specific or native dependency before the single-binary gate is
proven. Logs, diagnostics, database exports, and errors must redact
ClientSecret, access tokens, ticket values, WebSocket URLs, and reply
capabilities.

The development dependency on Runtime uses the relative sibling package
`../flyclaw-runtime/agent-core`. The executable bundles that source, and every
build receipt records the Runtime build identity and source revision. Runtime
model/provider configuration continues to use the Runtime's supported
configuration boundary; `voxloom doctor` checks that it is runnable before a
live connection is declared ready.

Slice 2 will add physically separate group-workspace databases. Slice 1 already
assigns the stable `workspace_id` needed for that migration, but it does not
pretend the full knowledge-isolation implementation exists yet.

## 8. Runtime and message flow

### 8.1 Startup

1. Resolve and validate the data directory.
2. Open and migrate the registry database under a single migration lock.
3. Start the embedded in-process Runtime once.
4. Load enabled DingTalk connections.
5. Create one adapter-owned Stream client per connection.
6. Report readiness only after storage and Runtime are ready. Connection
   failures appear as degraded health and do not stop other connections.

### 8.2 Inbound event

1. The DingTalk SDK delivers an authenticated Stream event.
2. The adapter extracts transport identity and safely parses the payload.
3. VoxLoom transactionally inserts the inbox record or recognizes a duplicate.
4. Only after durable insertion does the handler acknowledge success.
5. A background dispatcher normalizes and claims the inbox record.
6. Unknown group: upsert `DiscoveredConversation`, mark the inbox item handled,
   and send at most one rate-limited setup hint for that group.
7. Bound group but no verified mention: record the observation and do not run
   the Agent. Slice 1 does not claim DingTalk will deliver these events.
8. Bound group with verified mention: create a generic run request from the
   selected Agent definition and normalized user text.
9. Persist a minimal run receipt, render the final result, and send it to the
   original conversation.

The adapter validates but does not retain DingTalk's short-lived reply
capability. Durable outbound delivery uses the proactive OpenAPI path with the
authenticated connection and conversation identity. DingTalk does not expose
a documented idempotency key on this API, so Slice 1 guarantees one Runtime run
with at-least-once external delivery; it does not claim strict exactly-once
reply delivery across a provider-success/local-crash boundary.

### 8.3 Binding

1. Operator lists discovered conversations.
2. Operator binds one conversation to an active Agent.
3. Binding service verifies connection, conversation, and Agent status.
4. A transaction creates or revises the Group installation and audit record.
5. The router observes the committed revision without process restart.

### 8.4 Failure and retry

- Duplicate inbound event: return the previously established acknowledgement;
  do not create a second run.
- Database unavailable before acknowledgement: return a retryable result so
  DingTalk can redeliver.
- Runtime unavailable: keep the claimed inbox/run receipt retryable with a
  bounded attempt count; send a safe failure message only after terminal
  failure.
- Outbound failure: retry the persisted reply without rerunning the Agent.
  DingTalk delivery is at-least-once because this API has no documented
  provider idempotency key.
- Connection loss: reconnect with bounded exponential backoff and jitter.
- One connection fails: keep other connections and the operator CLI healthy.
- Stale binding mutation: reject with a revision conflict.
- Missing or disabled binding: never fall back to another group or Agent.
- Process crash: reclaim expired inbox/run leases and resume idempotently.

## 9. Implementation approaches considered

### 9.1 Official TypeScript SDK behind a local adapter — selected

Use `dingtalk-stream` and `@alicloud/dingtalk`, pin exact versions, and keep all
SDK types inside the DingTalk adapter. This is the smallest route to a real
Stream connection while preserving a stable VoxLoom boundary.

### 9.2 Implement the DWS protocol directly — rejected for Slice 1

Owning the WebSocket protocol could reduce SDK coupling, but it duplicates
authentication, registration, heartbeat, acknowledgement, reconnect, callback,
and backpressure behavior. It adds risk without proving more product value.

### 9.3 Reuse Vela through a Python sidecar — rejected

This reuses mature behavior but violates the single-binary goal, makes failure
and packaging boundaries more complex, and couples VoxLoom to a different
application model.

## 10. Testing strategy

### 10.1 Unit tests

- closed-schema validation for all domain values;
- DingTalk payload normalization and verified mention handling;
- provider types do not escape the adapter;
- external conversation-key uniqueness;
- revision conflicts for Agent, connection, and binding mutations;
- secret and reply-capability redaction;
- generic Runtime request contains no Channel or Agent-lifecycle fields.

### 10.2 Storage and service tests

- inbox insert-before-ack behavior;
- duplicate delivery creates exactly one dispatch/run;
- crash lease recovery;
- unknown-group discovery is idempotent and setup hints are rate-limited;
- one DingTalk connection routes two conversation IDs to different
  installations;
- two installations may reuse one Agent definition without sharing session
  identity;
- rebind preserves workspace identity;
- disabled/unbound groups cannot fall through to another binding;
- one unhealthy connection does not stop another connection.

### 10.3 Runtime integration tests

- build and load the intended local `flyclaw-runtime` package;
- start exactly one in-process Runtime;
- execute a fake-channel generic run and stream/finalize a response;
- prove Runtime receives no DingTalk credentials, `conversationId`, or
  application Agent object.

### 10.4 Packaging tests

- dependency install is reproducible from the lockfile;
- typecheck and unit/integration tests pass under Bun;
- `bun build --compile` creates one executable;
- the executable starts in a clean temporary data directory;
- the executable can initialize, add a fixture Agent, add a mocked connection,
  bind a group, process an event, and emit a reply without source files present.

### 10.5 Live DingTalk gate

With dedicated development credentials:

1. start the compiled executable;
2. authenticate one Stream connection;
3. add the robot to a test group;
4. `@` the robot and verify discovery;
5. bind the group to a fixture Agent;
6. `@` again and receive the Runtime-generated reply;
7. repeat the same callback ID and prove no second run;
8. interrupt the network, restore it, and verify reconnect;
9. restart the executable and verify the binding still works;
10. record the binary digest, SDK versions, Runtime identity, connection ID,
    conversation ID hash, run receipt, and results.

The live gate separately records whether a non-mentioned ordinary group
message is delivered. A negative result does not fail Slice 1, but it blocks
Slice 2 from claiming passive full-group observation through the chatbot
Stream alone.

## 11. Acceptance criteria

Slice 1 is complete only when all of the following are true:

- one compiled VoxLoom executable starts without Python or a sidecar service;
- the executable embeds the intended TypeScript `flyclaw-runtime` build;
- two Agent definitions can coexist;
- one DingTalk connection can discover and bind at least two distinct groups;
- those groups can route to different Agents;
- a verified group mention produces exactly one Runtime run, and the nominal
  live/replay gate observes one reply; external delivery remains at-least-once
  across an ambiguous provider-success/local-crash boundary;
- an unbound or disabled group never reaches Runtime;
- duplicate callbacks, restart, and reconnect do not duplicate a run;
- secrets and provider reply capabilities are absent from durable records and
  diagnostic output;
- automated tests pass and the live DingTalk gate produces a reproducible
  receipt;
- no Feishu, knowledge accumulation, or production-ready full-group
  observation claim is made as part of Slice 1.

## 12. Follow-on slices

After Slice 1, separate specifications will cover:

1. physical per-group workspace isolation, static knowledge bundles, and
   thirty-day raw-message retention;
2. automatic knowledge accumulation and polite in-group explicit confirmation;
3. coding workspaces and actor-bound DingTalk control-card authorization;
4. the local administration console;
5. Feishu support through the provider-neutral Channel interface.
