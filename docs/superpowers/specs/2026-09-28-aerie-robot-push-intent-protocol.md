# Push intent inside the Agent loop: `voxloom.push_intent.v1` (design note)

> **Superseded for the Aerie host path by [`2026-09-28-aerie-robot-push-via-chat-design.md`](2026-09-28-aerie-robot-push-via-chat-design.md)**. That design evolves this envelope into `voxloom.push_intent.v2`, which rides on Chat message POST with a scoped operator token, always confirms, and routes the confirmation through Chat host notices. The invariants below still hold and remain the baseline.

Status: **specified, not implemented.** Owner clarification (2026-09-28): Aerie's native support for group robot pushes lives inside the Agent loop. When Aerie recognizes that a human wants a group push, the turn material it places in the loop carries an explicit protocol. VoxLoom then admits, grants and anchors the push the same way it does for a human-triggered DingTalk turn: host-owned and fail-closed. Memory never authorizes a push.

This note fixes the contract so that the skill (`skills/voxloom/references/robot-push.md`) and a later implementation agree. The explicit-refusal slice that introduced this note does not implement it.

## What exists today (the baseline the protocol must not weaken)

- The only outbound group path is the bound DingTalk custom robot (an HTTPS webhook). It is reached only through the `robot_push` host capability (`src/notify/robot-push-broker.ts`).
- The dispatcher builds a `HostRunGrant` only for a human-triggered channel event (`humanTriggeredEvent`) that is not a room prompt. The coding task runner builds one only for a task started from such a turn. `RuntimeHost.#robotPushGrant` persists it before submission, under the Runtime `client_request_id`.
- The intent anchor (`robotPushIntentAnchor`) is computed by VoxLoom from the grant's `requestText`. That is the human's own text as the channel delivered it. The only other anchor is the owner surface (a Workbench operator message).
- Confirmation codes are shown by the host to the requester. Only the requester, in the same conversation, can answer.
- There is **no field on inbound events or loop messages for a host-supplied protocol.** `ChannelEvent` and `WorkbenchIngestInput` carry only text and sender fields.

## Envelope

A host attaches this envelope as structured data on the inbound turn, never inside the text:

```json
{
  "schema": "voxloom.push_intent.v1",
  "requested_by": { "provider": "dingtalk", "sender_id": "..." },
  "source_text": "...",
  "destination": { "robot_id": "...", "name": "..." },
  "confirm": "host_default"
}
```

| Field | Meaning | VoxLoom rule |
|---|---|---|
| `requested_by` | The person the host believes asked for the push. | Must equal the channel-verified sender of the same event; otherwise the whole envelope is ignored. It never names someone else. |
| `source_text` | The verbatim span of that person's own words that asks for the push. | Must occur in the event's text; otherwise it is ignored. Only a display and audit hint: the anchor is still `robotPushIntentAnchor(event.text, …)`. |
| `destination` | The group the person meant. | Optional. When present, it must resolve to exactly one bound robot, and a `send` to any other robot is refused (new code `destination_mismatch`). It can only narrow. |
| `confirm` | `host_default` or `always`. | `always` forces a confirmation code even when the anchor would allow a direct send. There is no value that skips confirmation. |

## Invariants

1. The envelope never creates a grant. A grant still requires a human-triggered event on a VoxLoom-verified channel and an enabled local Agent with an enabled binding.
2. The envelope never creates an intent anchor or a confirmation. Both stay computed and held by VoxLoom.
3. Quotas, content checks, suspension and stale-binding checks are unchanged.
4. Memory, knowledge, skills and earlier messages never count as authority. The envelope only counts on the event it arrived with.
5. A host never gets robot credentials and never delivers to the group itself.
6. The Workbench operator surface is the owner's authority. A host acting for another person must not use it.

## Implementation sketch (deferred)

- `ChannelEvent` gains an optional `pushIntent`, validated against the table above at acceptance. Invalid envelopes are dropped, and the drop is audited.
- `HostRunGrant` and `robot_push_grants` gain `destination_robot_id` and `confirm_always`, recorded with the grant.
- `RobotPushBroker.send` then:
  - refuses `destination_mismatch` when a pinned destination differs from the resolved robot;
  - forces confirmation when `confirm_always` is set.
- Refusal messages use the same `robot_push 已拒绝（code）：… 下一步：…` form.
- Tests: the envelope from a non-matching sender is ignored; `source_text` not in the text is ignored; destination narrowing; `confirm: always` escalation; the envelope on a bot or routine event grants nothing.

Until this lands, a host brings the human's own turn to a bound conversation, or the owner uses the Workbench, and relies on the explicit refusals to explain any gate.
