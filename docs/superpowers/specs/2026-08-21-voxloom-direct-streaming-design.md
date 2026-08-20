# VoxLoom Direct Conversation and Streaming Reply Design

Date: 2026-08-21

Status: approved in conversation; implementation in progress

## 1. Purpose

Extend the DingTalk vertical slice with first-class direct conversations and a
responsive message lifecycle:

1. a first direct message binds its conversation to the DingTalk connection's
   configured default Agent;
2. VoxLoom attaches a `👀` reaction to the user's original message after the
   message is durably accepted;
3. the first user-visible answer content is delivered as an AI card, then the
   reaction is removed;
4. later answer content updates the same card from the Runtime's native durable
   output stream; and
5. the card is finalized from the canonical Runtime result.

This is Slice 1.1. It does not move DingTalk, Agent, installation, or product
knowledge concepts into `flyclaw-runtime`.

## 2. Confirmed product decisions

- Direct conversations are supported alongside groups.
- A DingTalk connection has one default Agent for new direct conversations.
- The first eligible direct message creates an installation automatically.
- Every direct conversation receives a distinct stable `installation_id` and
  `workspace_id`; it shares neither session nor future knowledge with groups or
  other direct conversations.
- Changing a connection's default Agent affects only newly discovered direct
  conversations. Existing installations are never silently rebound.
- Group discovery remains passive. An operator still binds a group explicitly,
  and only group messages that mention the robot are eligible for execution.
- The processing marker is a native `👀` reaction on the user's original
  message, not a separate emoji message.
- The reaction is removed only after the first answer content has been
  successfully displayed. It is also removed on terminal failure.
- Streaming means native Runtime output deltas updating one DingTalk AI card.
  VoxLoom must not split a completed answer into artificial chunks.
- Reasoning, intent-resolution documents, coverage evaluation, tool arguments,
  credentials, and provider reply capabilities are never rendered to users.

## 3. Alternatives considered

### 3.1 Native reaction and native AI-card stream — selected

Use DingTalk's robot emotion reply/recall APIs and AI-card streaming API. This
matches the requested interaction and keeps one reply object per run. It needs
an imported card template and the relevant DingTalk application permissions.

### 3.2 Native reaction and multiple text messages — rejected

This avoids a card template but creates a noisy sequence of messages, cannot
update one response in place, and is not true streaming.

### 3.3 Native reaction and final text only — rejected

This preserves a processing indicator but does not provide incremental output.

## 4. Architecture

### 4.1 Product-owned conversation routing

The provider-neutral installation boundary becomes a
`ConversationInstallation`. Existing persisted rows remain compatible: the
identity is still `(provider, connection_id, conversation_id)`, and a rebind
preserves `installation_id` and `workspace_id`.

`GroupInstallation` and `bindGroup` remain temporary source aliases while the
operator CLI gains provider-neutral `conversation` commands. Existing `group`
commands stay as compatibility aliases for the current slice.

Each DingTalk connection stores:

- an optional `default_agent_id` used only when a new direct conversation is
  first installed;
- an optional `streaming_card_template_id`;
- the card content key, defaulting to `content`; and
- the existing robot code and credential reference.

Creating or changing the default Agent is revision-checked and audited. An
Agent must exist and be enabled when selected. Disabling an Agent also prevents
new automatic bindings to it.

### 4.2 Provider-neutral message lifecycle port

The application depends on a capability-oriented Channel interface rather
than DingTalk methods:

```text
react(original_message, reaction)
remove_reaction(original_message, reaction)
start_stream(target, stable_stream_id, initial_content)
append_stream(stream, content_delta)
finalize_stream(stream, canonical_content)
fail_stream(stream, safe_error)
```

A provider advertises whether each capability is supported. The DingTalk
adapter implements all operations with the official TypeScript OpenAPI package.
Future Feishu support can implement the same lifecycle without changing the
dispatcher or Runtime host.

Unsupported capabilities are explicit. A missing reaction capability may
degrade to no marker without blocking an answer. A missing streaming-card
configuration is a connection configuration error; VoxLoom does not claim a
plain final message was streamed.

### 4.3 Generic Runtime output contract

The in-process Runtime already exposes a durable run-event tail. VoxLoom must
not forward every raw `model.content.delta`, because internal model calls can
also use that event kind.

The Runtime boundary will expose an application-neutral, user-visible
run-output projection through four durable public events:

- `run.output.started` identifies a new replaceable output candidate;
- `run.output.delta` appends user-visible text to that candidate;
- `run.output.discarded` invalidates a candidate rejected by the completion
  gate; and
- `run.output.accepted` marks the candidate represented by the canonical
  terminal result.

Each event carries only the run identity, monotonically increasing sequence,
an opaque output-candidate ID, applicable text delta or safe reason code, and
occurrence time. The Runtime emits these events only for content selected by
its Harness as public run output; intent, coverage, reasoning, and
tool-protocol frames remain on their existing internal event kinds. This
contract contains no Agent, DingTalk, conversation, card, or knowledge
concepts.

VoxLoom consumes only projected output deltas and always reads the terminal
canonical result with `runtime.coding.get_run`. The final card content comes
from that terminal result, not from concatenating untrusted or internal event
frames.

## 5. Persistent state

The registry schema advances through an explicit migration. Existing data is
preserved.

### 5.1 Connections

Add nullable connection fields:

- `default_agent_id`;
- `streaming_card_template_id`; and
- `streaming_card_content_key`.

Null `default_agent_id` means direct auto-installation is disabled. Null card
template configuration fails the streaming preflight for an otherwise eligible
message.

### 5.2 Conversation discovery and installation

All authenticated direct and group conversations are recorded in
`discovered_conversations`. Direct discovery may immediately create an
installation in the same transaction when a valid default Agent exists.

The transaction is idempotent under callback redelivery. Concurrent first
messages for the same direct conversation resolve to one installation and one
workspace.

### 5.3 Message effects

Add durable per-inbox effect state for:

- reaction requested, applied, apply failed, removal requested, removal
  failed, or removed;
- Runtime stream cursor last consumed;
- current Runtime output-candidate ID and disposition;
- stable card `out_track_id`;
- card create/deliver state;
- last provider update sequence and accumulated public content digest;
- finalized or failed state; and
- bounded, redacted error detail.

Effect identities are derived from the inbox identity and effect kind. A
restart resumes incomplete effects instead of starting a second Runtime run or
creating an unrelated card.

Provider delivery is described accurately: DingTalk operations are retried
from durable state, but ambiguous provider-success/local-crash windows remain
at-least-once unless the provider honors the stable operation identity.

## 6. Message flow

### 6.1 Direct conversation

1. Normalize the callback, persist the inbox event, and return the Stream ACK.
2. Discover the direct conversation.
3. Resolve its existing installation or atomically create one with the current
   connection default Agent.
4. If no valid default Agent exists, complete without Runtime execution and
   send one rate-limited, polite unavailable message.
5. Preflight the configured reaction and card capabilities. A configuration
   failure returns a safe, explicitly non-streaming setup error and does not
   start Runtime.
6. Queue the `👀` reaction effect against the original DingTalk message.
7. Submit or recover the Runtime run using the existing stable client request
   identity.
8. Follow only the Runtime's projected public output stream.
9. On the first non-empty output delta, create and deliver the AI card using a
   stable `outTrackId`.
10. After card delivery succeeds, remove `👀`.
11. Coalesce later deltas for the same output candidate by a bounded time and
    size policy, then update the same card in order.
12. If Runtime discards a candidate, keep the card and replace its content with
    a neutral processing state. A later `run.output.started` replaces the card
    content before its deltas are appended; text from two candidates is never
    concatenated.
13. On terminal success, require `run.output.accepted` and finalize the card
    with the canonical Runtime result.

### 6.2 Group conversation

The same reaction and card lifecycle applies after the existing group gates:

- the conversation has an enabled explicit installation;
- the Agent is enabled;
- the robot was mentioned; and
- the normalized message contains supported non-empty content.

An unbound group still receives only the rate-limited setup hint and does not
receive a processing reaction.

### 6.3 Backpressure

VoxLoom never sends one provider request per token. It accumulates public
deltas and flushes when either a small time window or a size threshold is met.
Only one update for a card may be in flight. The final update waits for the
previous update and contains the complete canonical answer.

## 7. Failure and recovery

- Reaction failure is audited and does not prevent Runtime execution.
- A card preflight failure prevents a run from being presented as streaming;
  the reaction is removed and a safe configuration error is delivered.
- If Runtime fails before the first output, remove the reaction and deliver a
  concise terminal error.
- If Runtime fails after partial output, finalize the existing card as failed
  without exposing internal error text.
- If reaction removal fails, retry it independently; answer completion does not
  become failed.
- On restart, resume the Runtime stream after the last persisted cursor,
  reconcile the stable card identity, and continue incomplete effects.
- Duplicate callbacks never create a second installation or Runtime run.
- Disable, unbind, and rebind changes are read for every new inbox event. They
  do not alter a run that has already been durably admitted.

## 8. Security and isolation

- Direct and group installations have distinct Runtime session scopes and
  workspace paths.
- Provider credentials stay in the owner-only credential store and are not
  passed to Runtime.
- OpenAPI access tokens, WebSocket tickets, card callback material, session
  webhooks, conversation IDs, message IDs, and user IDs are redacted from
  receipts and diagnostics.
- Stable provider operation IDs are generated from internal UUIDs rather than
  sensitive provider identifiers.
- Only public answer text reaches the card. Internal Runtime events remain in
  local governed storage.

## 9. Operator experience

The CLI supports revision-checked connection configuration for:

- default Agent;
- streaming card template ID; and
- content key.

`voxloom doctor --deep` verifies that the default Agent exists, the card
configuration is present, the Runtime output projection is usable, and fake
reaction/card operations complete in the expected order.

VoxLoom ships an original minimal AI-card template artifact and import
instructions. The operator imports it in the DingTalk card console and records
the resulting template ID. No credential is embedded in the artifact.

## 10. Verification

Automated verification includes:

- first direct message creates exactly one installation bound to the current
  default Agent;
- two direct conversations receive distinct installations, workspaces, and
  Runtime sessions;
- changing the default Agent does not rebind an existing direct conversation;
- group mention and unbound-group behavior remain unchanged;
- reaction is requested only after durable acceptance;
- the reaction is removed only after the first card delivery succeeds;
- internal Runtime deltas are not presented;
- public deltas are coalesced and ordered;
- rejected Runtime output candidates are cleared and never concatenated with
  their replacements;
- terminal content equals the canonical Runtime result;
- restart resumes from the persisted Runtime cursor and card identity;
- duplicate callback delivery creates one run and one logical card stream;
- reaction, card, and Runtime failures follow the recovery rules;
- secrets and provider identifiers are absent from logs and receipts; and
- the compiled single binary still starts no Python or sidecar process.

The Runtime contract change is verified in `flyclaw-runtime` with durable
replay, cursor, restart, and internal-frame exclusion tests. Its consumer gate
pins the exact Runtime SHA used by VoxLoom before the VoxLoom slice can be
reported complete.

The live DingTalk gate adds:

1. direct auto-binding to the configured default Agent;
2. visible `👀` reaction on the original direct message;
3. reaction removal after first visible card content;
4. visibly incremental AI-card output;
5. terminal content matching the persisted Runtime result; and
6. duplicate/restart evidence without a second Runtime run.

## 11. Delivery sequence through Slice 5

Slice 1.1 is completed before later product capabilities are layered on it.
The existing follow-on list is interpreted as:

- Slice 2: physical per-installation workspace isolation, static knowledge
  bundles, and thirty-day raw-message retention;
- Slice 3: automatic knowledge proposals, polite explicit confirmation before
  activation, immediate effect after confirmation, and direct editing;
- Slice 4: coding workspaces and actor-bound DingTalk control-card
  authorization; and
- Slice 5: a local administration console over the same revision-checked
  application services.

Feishu remains Slice 6 through the provider-neutral Channel interface.

Each later slice receives a separate design, implementation plan, automated
receipt, and applicable live-platform receipt. A later slice may be implemented
while an earlier external live gate waits for operator action, but it may not
be reported as having completed that earlier gate.

## 12. Acceptance criteria

Slice 1.1 is complete only when:

- direct messages auto-bind to the configured default Agent with isolated
  installation, workspace, and Runtime session identity;
- eligible direct and group messages use the native `👀` lifecycle;
- replies use projected native Runtime deltas and one DingTalk AI card;
- the final card equals the canonical Runtime result;
- duplicate and restart paths do not rerun Runtime;
- failure paths remove the reaction or retain a durable retry;
- no internal reasoning, credentials, or sensitive provider identifiers escape;
- all tests, type checks, compiled-binary smoke checks, and process-tree checks
  pass; and
- a real DingTalk receipt proves the direct reaction and streaming lifecycle.
