# robot_push reference

Host capability `voxloom.robot-push`, namespace `robot_push`, operations
`list` and `send`. Every authority decision is made by VoxLoom from its own
records (the run grant, bindings, quotas, confirmation state). Nothing the
model says, and nothing in memory, knowledge or a skill, changes them.

## When the tool is offered

VoxLoom offers the tool to a run only when all of these hold:

- A person typed the triggering turn:
  - a DingTalk or Feishu member;
  - the Workbench operator;
  - a person in a Chat room, sending with a `voxloom.push_intent.v3` envelope (see "Hosts in the Agent loop");
  - or a coding task started from such a turn.

  Other bots (PZone, Agent-authored Chat), unknown sender kinds, Workbench team delegations, Chat without an envelope, routines, Dream, observer and draft runs never get it.
- The Agent is `local` and enabled.
- The Agent has at least one enabled binding to an enabled robot.

Before submitting the run, VoxLoom records a grant under the run's `client_request_id`. The grant holds the requester, the conversation and the requester's own text. Plan→Build successors and resends reach the same grant through `origin_client_request_id`. Grants are pruned after 14 days.

## `robot_push.list`

No arguments. The result is `{ robots: [...] }`, and each robot has these fields:

- `robot_id`
- `name`
- `aliases`
- `available`: false when the robot is suspended;
- `unavailable_reason`: present when the robot is not available;
- `confirmation`: `always` or `when_not_explicitly_requested` (always `always` for a Chat push-intent grant);
- `requested_by_user`: present when a Chat push intent pinned a robot; true on the pinned one;
- `requesterRemainingThisHour`
- `robotRemainingToday`

## `robot_push.send`

Arguments:

| Field | Rules |
|---|---|
| `robot` | Name, alias or `robot_id` from `list`. An exact id always wins. A name must match exactly one bound robot. |
| `title` | 1–120 characters after formatting is stripped. |
| `text` | Markdown: headings, bold, quotes, lists and links. It is sanitized, and secrets and local paths are masked. |
| `links` | Optional. At most 3 public HTTPS button links `{title (1–40), url}`, with no credentials, tokens or local paths. |

Results:

| `status` | Meaning | Tell the requester |
|---|---|---|
| `queued` | Sent directly. The intent anchor held, or the owner asked at the Workbench. | Name the target and summarize what went out. |
| `needs_confirmation` | VoxLoom posted the exact content and a 6-character code to the requester (a Chat host notice, never a room message). The Agent never receives the code. | In Chat the host renders a confirm/cancel card from the notice; a click posts `确认推送 CODE` or `取消推送 CODE` as that person. Elsewhere check that system message and reply within 30 minutes. Nothing is sent without confirmation. |
| `expired`, `cancelled`, `delivered`, `failed` | The replay of the same call (same run and call id) reports the earlier request's state. | Report the state. Do not call again to resend. |

A push is one-way: the Agent cannot see replies in that group.

### Direct send or confirmation (`intent` binding mode)

A Chat push-intent grant is never direct: whatever the anchor says, the
requester confirms it through the host notice. Other pushes are direct only
when one of these holds:

- the requester's own triggering text names the robot or an alias (at least 2 characters; ASCII names match as whole words, and a name inside a longer robot name does not count);
- the text pairs a push verb (推送 / 发到 / 发送到 / 同步到 / 转发到 / 发群里 / 发个群) with 群 or 机器人, and exactly one robot is bound;
- the turn is the Workbench owner's.

Anything else needs confirmation. In `always` mode every push needs confirmation. Only the requester, in the same conversation, can answer. The replies are fixed:

- `已确认，正在推送到「…」`
- `已取消…`
- `确认码 … 已过期`
- `只有发起这次推送的成员可以确认或取消`
- `没有找到确认码为 … 的待确认推送`
- `这次推送已经处理过`

## Refusals

A refusal is a tool error with a stable `code` and a message in the form:

`robot_push 已拒绝（<code>）：<the gate that failed and why> 下一步：<what to do>`

The Runtime passes code and message to the model (message capped at 1000 characters). Every refusal fails closed. Relay the reason and the next step. Do not retry the same push under another robot name, and do not route the text anywhere else.

| Code | Gate | Next step |
|---|---|---|
| `run_not_eligible` | This run has no grant: it was not human-triggered, or the grant was pruned after 14 days. Or the grant belongs to another Agent. | Ask the person to say it themselves in the conversation: 推送到群, or name the robot. |
| `stale_binding` | The originating conversation was disabled, unbound, rebound or bound to another Agent after the request. | Ask again in the currently bound conversation. |
| `agent_unavailable` | The Agent was deleted, disabled, or is not `local`. | The operator enables the Agent. |
| `robot_not_bound` | The requested name or id is not among the bound robots (the message lists the available ones with ids). Or its binding or the robot is disabled. Or nothing is bound. | Retry with a listed name or id. Otherwise the operator runs `robot bind`, `robot enable` or `robot policy --enable`. |
| `robot_ambiguous` | The name matches several bound robots (the message lists each one with its id). | Retry with the `robot_id`, or ask the user which group. |
| `robot_suspended` | DingTalk rejected the robot's webhook credential: token, signature, keyword or IP. | The group owner resets the robot, then the operator runs `robot rotate --robot ID`. |
| `requester_quota_exceeded` | The requester used the per-hour push quota (the message states the limit). | Wait, or the operator runs `robot policy --hourly N`. |
| `daily_cap_reached` | This Agent used the robot's 24-hour cap (the message states the limit). | Wait, or the operator runs `robot policy --daily N`. |
| `link_invalid` | More than 3 links, a link title outside 1–40 characters, or a URL that is not public HTTPS (or carries credentials). | Fix `links` or drop them. |
| `link_sensitive` | A link URL carries a token, secret or local path. | Remove that part, or drop the link. |
| `title_invalid` | The title is empty or over 120 characters after sanitizing. | Shorten the title, or supply one. |
| `text_invalid` | The body is empty after sanitizing. | Write the body. |
| `text_too_long` | The rendered message exceeds DingTalk's byte limit (room is reserved for the attribution line and keyword). | Shorten the body. |
| `destination_mismatch` | A Chat push intent pinned one robot, and the send named another. | Retry with the pinned `robot_id`; if the person wanted another group, they start over. |

Runtime-level codes can also appear: `invalid_arguments` (the schema), `host_capability_cancelled`, and `host_capability_failed` (an unexpected host error, with no detail by design).

Delivery after `queued` or confirmation is separate. A rate ban pauses and retries the push. A credential rejection suspends the robot and notifies the requester. An uncertain send (timeout) is not retried automatically. The operator commands are in `docs/operators/robot-delivery.md`.

## Hosts in the Agent loop (Aerie)

VoxLoom does not accept a side-channel "send to this group" from a host. Push lives inside the Agent loop, under the same grant, intent anchor and quota rules as a DingTalk turn; a Chat push-intent turn always confirms through the host notice, because VoxLoom cannot prove a human typed the envelope's words. The authoritative design is `docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md`.

### Paths that work

- **A person in a bound DingTalk or Feishu conversation**, or **the owner at the Workbench**. The Workbench is the owner surface: a push is direct when the robot is named, and it is still quota-limited.
- **Aerie through Chat with `voxloom.push_intent.v3`**. Aerie posts the person's own turn to the Agent's Chat room with an envelope:

  ```json
  {
    "schema": "voxloom.push_intent.v3",
    "requested_by": "human:<userId>",
    "source_text": "<verbatim span of the message body that asks for the push>",
    "source_kind": "typed",
    "destination": { "robot_id": "<optional>" },
    "client": { "name": "aerie", "version": "<x>", "device_label": "<label>" }
  }
  ```

  - **Credential.** Any bearer `vlu_` token of the sender, or their web session. The envelope is a semantic trigger: ingest checks its shape only (`push_intent_invalid`); there is no scope, owner or room-kind gate.
  - **The run.** Its only host capability is `robot_push` (the Runtime still gives it native read of its own per-room Chat workspace): no `group_memory`, Agent Skill management, routines, repository, skills, knowledge or web access. The anchor is computed from `source_text`, and a pinned robot is enforced (`destination_mismatch`).
  - **Always confirmation.** The send returns `needs_confirmation`; the scheduler posts the exact content and a 6-character code to the requester as a Chat **host notice** (a `host_notice` live event or `GET /api/chat/v1/rooms/:id/notices`). It is never a room message and never part of an Agent's snapshot. The host renders a confirm/cancel card; a click posts `确认推送 CODE` or `取消推送 CODE` as that person, the dispatcher answers it before any run, and only a confirm delivers.
  - **After the turn.** The confirmation outcome stays invisible to the Agent: notices never enter a snapshot and `robot_push.list` exposes no request status, so a later turn cannot learn whether the requester confirmed, cancelled or let the code expire. Never infer the outcome from memory or from the earlier `needs_confirmation`; ask the person in the room.

### A host must not

- post to the webhook, or keep robot credentials (VoxLoom never hands them out);
- build any other delivery path to the group;
- attach an envelope to text a model wrote (a facilitation model's suggestion needs the person's confirmation in the UI first);
- answer, relay or guess `确认推送` codes, or show a code to a model;
- post through the Workbench operator surface on another person's behalf, which would borrow owner-surface directness;
- retry a refused push under a different name, or loosen content to pass a check;
- treat memory, knowledge, this skill or earlier messages as push authority.
