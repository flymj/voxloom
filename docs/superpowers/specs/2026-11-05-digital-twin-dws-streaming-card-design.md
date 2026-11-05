# Digital twin DWS streaming card

- Date: 2026-11-05
- Status: approved for implementation
- Scope: all personal digital-twin group replies

## Goal

A digital twin acknowledges a group trigger quickly with one DWS streaming card,
updates that card with safe run progress, and replaces the process text with the
final answer when the task finishes. The process is automatically removed; this
card cannot be expanded afterwards because the DWS public contract only exposes
streaming text and `flowStatus`.

No DingTalk robot is added to the group and the existing bot AI-card template is
not used. The twin keeps its verified personal DWS identity for listening,
execution and card ownership.

## Product contract

1. The card is created after the trigger is admitted as a task, before waiting
   for the model's final answer. Initial content names the request as received
   and processing, with `flowStatus=1`.
2. While the task runs, the card is updated at most once per two seconds with
   human-readable stage and progress summaries. The final update is immediate.
3. Trace content never includes raw model thinking, tool arguments, credentials,
   local paths or unbounded tool output. Only stage labels and the model's
   existing user-visible progress summaries are used.
4. In `automatic` reply mode, completion replaces the card content with the
   final answer and sets `flowStatus=3`. The trace disappears.
5. In `approval` reply mode, the card does not show the final answer before
   approval. It shows that the result is waiting for owner approval. Approval
   performs the final card update through the existing delivery state machine.
6. Terminal failure replaces the card with a short non-sensitive failure line
   and `flowStatus=5`.
7. If card creation fails, or creation has an uncertain result, the existing
   `+messages-reply` text delivery remains the fallback. The final answer is
   never lost because of the card.
8. If a final card update fails after a card was created, the host makes one
   bounded attempt to publish the final answer as the existing text reply. It
   never creates a second card to hide the failure.

## Architecture

The existing `TwinHost.tick` drives the lifecycle. No new process or timer is
introduced.

### Components

- `TwinCardStore` (new, inside the digital-twin store boundary)
  - Persists one row per admitted twin task.
  - Owns the task-to-card mapping, last consumed run-event sequence, content
    digest and terminal state.
- `TwinCardProjection` (new, pure)
  - Converts a bounded set of user run events into a deterministic card snapshot:
    title, Markdown body, `flowStatus`.
  - Drops malformed or non-public events. Caps lines, line length and total
    bytes.
- `TwinDwsCardPort` (new methods on `ManagedTwinDwsPort`)
  - `createCard` uses `dws chat +messages-send-card`.
  - `updateCard` uses `dws chat +messages-update-card`.
  - Both use the existing host-owned DWS claim and managed executable. Card
    arguments are host-built, never supplied by a model or HTTP client.
- `TwinDelivery` integration
  - Final result delivery asks the twin card store for the task's `bizId`.
  - When a card exists, the final answer is delivered by updating that card.
  - Without a usable card, the existing text sender runs unchanged.
- `TwinHost.tick`
  - After `consumeNext` admits a task, ensures an initial card exists.
  - For each active card record, reads new events with the service's existing
    `taskEventsPage` and updates the card when the projection changes.
  - Hands terminal results to the existing `TwinDelivery` path.

### Data model

Card state lives in its own private SQLite ledger,
`<platformRoot>/control/twin-cards.sqlite`, with owner-only file permissions.
Keeping it separate avoids widening the control database's versioned schema for
an operational delivery ledger. The ledger is validated at startup and created
with:

```sql
CREATE TABLE twin_cards(
  task_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  twin_id TEXT NOT NULL,
  identity_json TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  trigger_message_id TEXT NOT NULL,
  biz_id TEXT UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('creating','active','final','failed','unknown','fallback')),
  content_digest TEXT NOT NULL,
  last_event_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  reason TEXT
);
CREATE INDEX twin_cards_owner ON twin_cards(owner,state,updated_at);
```

`creating` and `unknown` are not retried automatically. `active` is the only
state eligible for progress updates. `final`, `failed` and `fallback` are
terminal. The ledger must be included in backups with the control database.

### Lifecycle

1. `consumeNext` returns a newly admitted task. In one control transaction,
   insert a `creating` row keyed by the exact task, twin and trigger identity.
2. Call `createCard` with the initial body and `flowStatus=1`.
   - A validated `bizId` moves the row to `active`.
   - A definitive failure moves it to `fallback`; later final delivery uses text.
   - An uncertain result moves it to `unknown`; do not create another card.
3. Every tick reads events after `last_event_seq`. The pure projection updates
   the trace body and desired `flowStatus`. If the digest changed and the two
   second throttle has elapsed, call `updateCard` and persist the new sequence
   and digest.
4. The existing task result path creates/updates the delivery draft. The
   delivery sender uses the card mapping:
   - approved `automatic` result: final card content, `flowStatus=3`;
   - `approval`: intermediate card state says the answer is waiting for
     approval; approval later performs the final card update;
   - failure/cancellation: short failure line, `flowStatus=5`.
5. Once final or fallback delivery is durably recorded, mark the card row
   terminal. The trace is no longer present in the card.

## DWS output handling

- `messages-send-card` output is parsed strictly for a non-empty `bizId`; a
  missing or malformed id is an uncertain create, not success.
- `messages-update-card` must return a successful result. A timeout or ambiguous
  update leaves the row `active` with the old digest; the final update is
  retried once through the same `bizId`, never by creating a new card.
- Card operations use the same DWS account generation, claim discipline and
  redaction as the existing twin send. They do not use `messages-reply` for a
  successful card path.
- If the managed DWS contract does not expose the card shortcuts, card delivery
  is unavailable and the text fallback is used. The listener is not disabled.

## Trace format

The card body starts with:

```text
已收到，正在处理…
```

The projection keeps at most 8 trace lines and 6 KiB. Lines are single-line,
trimmed and redacted through the existing redaction path. When finished the
body is replaced by the final answer only.

`flowStatus` mapping:

- `1`: initial processing;
- `4`: tool batches running;
- `2`: final answer generation;
- `3`: completed;
- `5`: failed or cancelled.

## Failure and recovery

- Process restart: `active` rows keep their task/`bizId` binding and resume from
  the last persisted event sequence.
- `creating`/`unknown` rows are never re-created automatically. Final delivery
  falls back to text.
- Revoked authority: the existing revoked-task cleanup still releases the twin
  group lock. The card is marked `failed` with a safe reason; no trace remains.
- Card fallback text uses the existing one-shot delivery permit, idempotency key
  and receipt rules. A fallback is never sent after a confirmed card final.
- Card writes never alter task authority, approvals, shared-resource checks or
  the group lock.

## Testing

- Pure projection: stage/progress ordering, deduplication, caps, redaction,
  final replacement and flow status.
- Store: migration 36→37, duplicate task inserts, restart resume, terminal
  transitions and rejected unknown-state updates.
- Port: strict create/update receipt parsing, ambiguous create, update retry,
  and text fallback.
- Host integration: card created immediately after admission, incremental
  updates, final card in automatic mode, waiting-approval in approval mode,
  revoked/failed terminal behavior.
- Regression: existing twin text replies, approvals, delivery receipts,
  listener and DWS claims stay green.
- Live acceptance in `flyclaw通信群`: a new `@kafe` request shows a card within
  one second, updates with safe progress, and ends with only the final answer;
  a forced card failure still produces the text reply.

## Non-goals

- Adding a robot to groups.
- Custom DingTalk card templates, feedback buttons, images or action callbacks.
- Expandable trace after completion.
- Showing raw model reasoning, tool arguments, secrets or local paths.
- Changing ordinary bot-based Agent card behavior.
