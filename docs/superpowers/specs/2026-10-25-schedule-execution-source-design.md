# Separate scheduled execution from delivery

The two affected daily reports were created in the operator flymj direct conversation. Changing delivery in another conversation replaced the delivery binding with that conversation's Agent while retaining the original execution Agent. Admission and workspace selection then reused delivery as execution authority.

## Required behavior

- Store a schedule's execution source separately from delivery. Capture the authenticated creation conversation and Agent once; delivery edits cannot replace execution context, workspace, shared identity, knowledge authority, or task permission.
- Conversation execution is admitted through the original live channel binding, including Agent, sender binding, binding epoch and group sharing checks. Delivery is validated independently and addressed only to its approved destination. Private delivery from a group must keep group execution authority and must not publish a card into the group.
- Personal schedules without a channel source retain normal personal Agent grants. Missing or contradictory historical provenance is refused explicitly; delivery is never used to guess a historical execution source.
- Preserve schedule IDs, messages, timing, occurrence idempotency, history, and unrelated data. Snapshot execution source alongside each occurrence so edits cannot redirect queued work.
- Restore only the two named production schedules to their proven original flymj direct conversation; send results privately to the same bound user. Back up the affected durable stores before changes. Validate actual report execution and DingTalk delivery.

## Approach

Use a dedicated, versioned execution-source column with a personal/conversation union and occurrence snapshots. Recover legacy conversation sources only from the schedule's creating request and matching authenticated intake; safe same-source legacy fixtures can use their creation binding. Keep stream records as independent delivery addresses while admission intakes retain execution addresses. A destination-only patch changes delivery only.

Rejecting all cross-conversation delivery changes would prevent a legitimate user request. Changing the execution Agent to match the destination would silently move authority and contradict the creation conversation. Neither is the selected approach.

## Validation

Regression coverage must exercise cross-Agent delivery edits, private delivery with group execution, execution-source revocation, unknown and mismatched legacy provenance, task-page delivery, queued/restarted occurrences, and workspace continuity. Run frozen dependency install, full tests, typecheck and the shipped binary verification. Submit to both unrelated remote histories and deploy the verified source with the existing Runtime revision.

## Verified private-card budget

A private answer can exceed a connection/template's experimentally verified card limit even after execution succeeds. Propagate that verified limit through the worker capability boundary and resolve it using the stream's recorded owner, since connection IDs may collide across accounts. Before sending, refresh visibility and apply the normal schedule fence. If private content exceeds the limit, update the same card with its owner-authenticated Console task-page entry; preserve the complete durable answer. Do not truncate the stored answer, increase unverified provider limits, revive a failed delivery, or change group audience behavior.

A separate serve process may set `VOXLOOM_CONSOLE_ORIGIN=https://console.example` to its reachable Console origin. Accept only an HTTP(S) origin without credentials, path, query, or fragment. Without a configured origin, keep the existing text instruction to open the Console rather than inventing a URL.
