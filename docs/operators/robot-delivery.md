# DingTalk group robot delivery

A DingTalk custom robot (群自定义机器人) is an outbound-only delivery target,
a peer of a conversation in announcements. It is not a Channel: VoxLoom never
receives messages through it. Design: `docs/superpowers/specs/2026-09-27-robot-delivery-targets-design.md`.

## Register a robot

In the DingTalk group: 群设置 → 机器人 → 添加机器人 → 自定义. Choose **加签**
(recommended) or **自定义关键词**, then copy the webhook URL and, for 加签, the
`SEC…` secret.

```sh
# Credentials come only from the environment or masked TTY input, never argv.
VOXLOOM_ROBOT_WEBHOOK='https://oapi.dingtalk.com/robot/send?access_token=…' \
VOXLOOM_ROBOT_SECRET='SEC…' \
  voxloom robot add --name 运维群 --security sign --aliases ops
voxloom robot test --robot ROBOT_ID --yes      # posts one test message
```

Keyword mode: `--security keyword --keyword 通知` (no secret). The keyword is
appended to every message footer so DingTalk accepts it.

The webhook token and secret are written only to the 0600 credential store
(`notify-robot:<robot_id>`). The registry keeps metadata, a credential
generation and a token fingerprint (to refuse duplicates). Robot views, logs,
events, API responses and tool results never contain them.

Rotate after the group owner resets the webhook, or when a robot is
`suspended`: `voxloom robot rotate --robot ID --expected-revision N` (same
environment variables). Rotation clears the suspension.

## Bind robots to Agents

```sh
voxloom robot bind --agent AGENT_ID --robot ROBOT_ID [--confirm intent|always] [--hourly 10] [--daily 100]
voxloom robot bindings --agent AGENT_ID
voxloom robot policy --binding ID --expected-revision N --confirm always
voxloom robot unbind --binding ID --expected-revision N
```

Binding inherits the Agent's openness: **every conversation that can use the
Agent can ask it to push to the robot.** `robot bind` prints how many
conversations that is today (and which channels auto-bind new ones).

Binding policy:

- `confirm intent` (default): the push is sent directly when the requester's
  own message names the robot or an alias (at least 2 characters; ASCII names
  as whole words), or pairs a push verb (推送/发到/发送到/同步到/转发到) with 群 or
  机器人, or comes from the owner at the workbench. A verb alone ("通知",
  "push 到分支") is not enough. Otherwise VoxLoom itself posts the exact title,
  body, links and a code to the requester's conversation, and the requester
  replies `确认推送 CODE` within 30 minutes. The Agent never sees the code.
- `confirm always`: every push needs `确认推送 CODE`.
- `--hourly`: pushes per requester per hour; `--daily`: pushes per binding per day.

Only the member who triggered the request, in the same conversation, can
confirm or cancel (`取消推送 CODE`); no @-mention is needed.

## How the Agent pushes

Runs triggered by a human in a conversation or coding task receive the
`robot_push.list` / `robot_push.send` tools when the Agent has an enabled
binding. Messages from other bots (PZone/Chat), Workbench team delegations,
dream, observer, routine, draft and chat runs never do. The
requester identity is recorded by VoxLoom before the run and resolved from the
Runtime's run identity, not from anything the model says.

### From Aerie (Chat push intent)

An Agent's **owner** can ask it to push from Aerie. Aerie posts the owner's
own message to the Agent's **direct** Chat room with a
`voxloom.push_intent.v2` envelope, using a `vlu_` token that carries the
`robot_push:initiate` scope. The owner creates that token while signed in with
a password:

```sh
curl -X POST https://<server>/api/auth/v1/tokens \
  -H 'content-type: application/json' --cookie 'voxloom_session=…' \
  -d '{"scopes":["robot_push:initiate"]}'
```

The run gets `robot_push` only, and every push needs `确认推送 CODE`. The code
reaches the owner only as a Chat host notice, which Aerie shows as a
confirmation card, and only the scoped token can answer it (a web session
posting `确认推送 CODE` in the direct room gets `push_confirm_scope_required`). Web Chat sessions, guests, other users, group rooms and
Agent-authored messages never get a push path. Revoke the token to end the
capability (`DELETE /api/auth/v1/tokens/<id>`). The owner decisions and the
design are in
`docs/superpowers/specs/2026-09-28-aerie-robot-push-via-chat-design.md`.

A refused call fails closed and says why. The tool error carries a stable
English code and one Chinese sentence naming the gate and the next step, e.g.
`robot_push 已拒绝（robot_suspended）：群机器人「运维群」已暂停：钉钉拒绝了它的
webhook 凭据…… 下一步：……voxloom robot rotate --robot ID……`. Codes:
`run_not_eligible`, `stale_binding`, `agent_unavailable`, `robot_not_bound`,
`robot_ambiguous`, `robot_suspended`, `requester_quota_exceeded`,
`daily_cap_reached`, and the content checks `link_invalid`, `link_sensitive`,
`title_invalid`, `text_invalid`, `text_too_long`, and `destination_mismatch`
(a Chat push intent pinned another robot). The full table, and the
contract for hosts such as Aerie, is in `skills/voxloom/references/robot-push.md`.

## Operator announcements to robots

```sh
voxloom announcement targets --agent AGENT_ID          # includes robot:<id> targets
voxloom announcement draft --agent AGENT_ID --targets installation:ID,robot:ID --prompt '发布 2.0'
voxloom announcement confirm --announcement ID --expected-revision N --yes
```

## Delivery behaviour

| DingTalk result | VoxLoom action |
| --- | --- |
| errcode 0 | delivered; remembered in the requester's conversation |
| 410100 (rate ban) | robot paused ~10 minutes; attempt refunded; retried after |
| 300001/310000/… (token, sign, keyword, IP) | robot `suspended` until rotated; requester notified |
| timeout, reset, no errcode, or a worker died mid-send | **not retried automatically** (may have been sent); requester notified when possible; `announcement retry-target` resends explicitly |
| connection/DNS failure before sending, errcode -1 | retried up to 5 attempts |
| robot disabled | its messages wait until it is enabled again |

Sends are rate-limited per robot (default 15/min, max 19) in the registry, so
announcements, Agent pushes and tests share one window across processes.

Messages without links are `markdown`; with 1–3 HTTPS links they are an
`actionCard` with buttons. Every message ends with an attribution line, e.g.
`—— 发布助手 · 由 小王 发起`.

## Console API

`/api/admin/v1/robots` (GET, POST), `/robots/:id` (GET, PATCH),
`/robots/:id/rotate|test|remove` (POST), `/robot-bindings` (GET, POST),
`/robot-bindings/impact?agentId=` (GET), `/robot-bindings/:id` (PATCH),
`/robot-bindings/:id/unbind` (POST). Console views are not built yet.

`voxloom doctor` reports robot counts and flags suspended robots and missing
or mismatched credentials.
