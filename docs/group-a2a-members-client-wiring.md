# Imported A2A Agents as group members: client wiring

For the Flybots engineer. Capability `groupA2aMembers` (`supportsGroupA2aMembers(meta)`, SDK `@voxloom/agent-client` 1.4.26), for groups (`groups: true`).

A person can add an Agent **they imported over A2A** (catalog `kind: "a2a"`, the "A2A Agent" they added from a card address and a key) to a group. It then takes turns
like any other member. This reverses the earlier rule that an imported Agent "belongs to its provider" and was refused `not_owner`. Paths are under `/api/agent/v1`.

**Say this to the person, plainly, wherever they add such an Agent:** on every turn this Agent takes, the group's recent transcript (the window the Agent is shown,
up to about 40 KB of messages, including other people's messages) is sent to the Agent's **provider**, and its answers are written by that provider, not by a model of
yours or of VoxLoom. The call is made by the importer's own engine with the importer's own key, so it spends the importer's key and quota. Other members of the group
have no say in it beyond not mentioning the Agent. Offer the Agent in the picker with that sentence next to it (an info line, a confirm, your choice), and show
`agentKind: "a2a"` on the member so everyone in the room can see it is external.

## 1. What to send

Nothing new on the wire. The same calls take an `a2a` Agent as a `local` one:

| Intent | Call |
|---|---|
| Create a group with it | `createGroup({ name, agents: [{ ownerAccountId, agentId }, ...] })` |
| Add it | `addGroupAgents(groupId, agents)` |
| Add it from this person's other engine | `attestGroupAgent(agent)` on that engine, then `addRemoteGroupAgents(groupId, [attestation])` on the home (`kind: "a2a"` in `attestation.body`) |
| A member engine of the same group proposes it | `addMyGroupAgents(groupId, agents)` |
| Join an invitation with it | `acceptGroupInvitation({ code, agents: [...] })` |
| Remove it | `removeGroupAgent(groupId, agent)` (its owner or an admin, as for any Agent) |

- Only the account that imported the Agent adds it: `ref.ownerAccountId` must be the adding account (someone else's Agent is still `403 not_granted`, `toolCode: not_owner`).
- Offer in the picker the Agents from `agents()` whose `kind` is `a2a` and that are enabled and have a card (`a2aCardUrl` non-null). The engine checks the same, so a stale list is
  safe: a missing or disabled import is refused, never half added.
- Send nothing about the Agent's key, address or card. The engine holds them; no view, event or reason ever carries them.

## 2. What you see

- `GroupMember.agentKind` is `"a2a"` on the member (`GROUP_MEMBER_AGENT_KINDS = ["qca", "a2a"]`; absent means a local Agent or a person). The same `agentKind` is on the logged
  `member.joined` event on every engine of the group (so a replica shows it too), and `kind: "a2a"` is on `AgentAttestation.body` and on the Agents listed in an invitation preview
  (`GroupInvitationCard.people[].agents[].kind`, type `GroupAgentKind = "local" | "qca" | "a2a"`).
- **Who added it:** like any Agent, its owner follows it into the group (the human member that has the Agent in `via`; `ref.ownerAccountId` of the Agent names the account). Show
  "added by <owner's displayName>" from that member, and mark the Agent as "external, answered by its provider".
- It is not an owner-presence-exempt member the way a QCA Agent is: it is called by its owner's engine, so it takes turns only while its owner is present (same `owner_offline`
  gate and `GroupPresence.owners` unit `owner` as a local Agent). There is no per-Agent `qca`-style presence unit for it.
- Its replies are plain text messages, `message.posted` authored by the Agent. `message.delta` live frames appear when the provider streams.

## 3. A turn, in order

The home grants a turn as for any member (mention, `@all`, relay, free conversation). The owner's engine then:

1. Checks the owner's own controls first: owner presence, **mute**, the **daily budget** (`dailyRuns`, `dailyRunsFromOthers`); a refusal is `turn.ended { outcome: "unavailable", reason: "owner_offline" | "muted" | "budget_used_up" }`
   exactly as for a local Agent, and nothing is sent to the provider.
2. Sends the Agent one message: the transcript window, with a short paragraph that says what an external Agent must know: that its reply is posted as one plain-text message,
   that `NO_REPLY` (exactly, nothing else) means "nothing to say", that the room's files are not sent, and, in a free conversation (`routing: open`), that it is a participant that
   may stay silent. It runs in the remote conversation `group.<groupId>.<digest>`, so the provider keeps one context per group and Agent between turns.
3. Waits for the provider. The turn ends with one of the outcomes in section 4. `ask_me` (held drafts) applies to the reply as to any member's: the owner decides in the group's drafts
   (`turn.waiting` kind `draft`). Chain caps and "No limits" apply unchanged.

Images and files: **words only**. An image in the window is the text line `[image: name, WxH]` (as for a model without vision, never an error); any other file is a line
`[file: name, type, size; not sent to you: ...]`. No file bytes are sent to the provider. (The Agent's own reply cannot attach files; `group_share` does not exist for it.)

## 4. How a turn ends: `turn.ended`

| outcome | `reason` | meaning, and the `detail` the person reads (the owner can act on it) |
|---|---|---|
| `replied` | | The provider answered; its text is the message. `messageSeq` / `messageEventId` as usual. |
| `silent` | | It answered `NO_REPLY` (or nothing). Nothing is posted. |
| `unavailable` | `a2a_gone` | The import was deleted or disabled, or has no card, on the owner's engine. Remove the member, or import the Agent again. |
| `unavailable` | `a2a_unavailable` | This engine cannot call A2A Agents right now (the A2A feature is off or not ready). Try later. |
| `unavailable` | `a2a_key_missing` | The key of this Agent is not on the engine. Re-import it with a valid key. |
| `unavailable` | `a2a_auth_refused` | "The A2A Agent did not answer: its provider refused the key. Re-import it with a valid key." |
| `unavailable` | `a2a_unreachable` | The provider could not be reached, or its card is gone or unreadable, or it redirected or moved. Check the Agent, or import it again. |
| `unavailable` | `a2a_certificate` | The provider's certificate does not match the pin from the import, or is expired or missing. Check the Agent, then import it again. |
| `unavailable` | `conversation_busy` | A previous turn of this Agent in this group is still running (rare). Mention it again in a moment. |
| `failed` | `a2a_needs_input` | The provider asked a question instead of answering. The turn ends at once (it never parks) and `detail` quotes the question (bounded, from the provider, untrusted text). The room's people answer in the room and mention the Agent again. |
| `failed` | `a2a_rejected` | The provider rejected the message. |
| `failed` | `a2a_cancelled_by_provider` | The provider cancelled the turn on its own. |
| `failed` | `a2a_failed` | The provider reported a failure (or an end the engine does not know) and gave no answer. |
| `failed` | `a2a_unknown_outcome` | The engine restarted while the message was being handed over: it is not known whether the provider received it, and it is **not** sent again. |
| `failed` | `timeout` | The group's turn limit passed without an answer (the run is cancelled). |
| `cancelled` | `stopped` / `removed` / `draft_rejected` | A person pressed Stop (the run is cancelled at the provider too), the Agent was removed, or the owner rejected the held draft. |

`GROUP_A2A_TURN_REASONS` lists the `a2a_*` codes. `detail` is always the engine's own words (at most 300 characters); the one provider text in it is the quoted question of
`a2a_needs_input`. No reason, detail, event or view ever contains a key, a token, a card address or an origin. If you show a reason you do not know, show its `detail`.

Group **Stop** (`stopGroup`) cancels a running A2A turn: the engine cancels the direct run, tells the provider to cancel its task (best effort), and ends the turn
`cancelled` / `stopped`.

## 5. Version skew

- A **home or member engine without the capability** refuses an `a2a` Agent: `403 not_granted`, `details.toolCode: "a2a_unsupported"`. Check `supportsGroupA2aMembers(meta)` of the
  engine you are talking to before you offer the Agent, and, for a group whose home is another engine, of the home (its `meta`). An engine older than this change does not know the
  kind: it answers `not_owner` (adding), `invalid_attestation` (an attestation of kind `a2a`), or `invalid_body` (a proposed membership), never a half-added member. Treat those three as
  "the other engine is too old" when the Agent in question is an `a2a` one.
- A replica or client older than SDK 1.4.26 shows an `a2a` member as an ordinary Agent (it ignores `agentKind`); nothing breaks, it just cannot label it. Update the SDK and show the label.
- New reasons for refusals (`details.toolCode`): `a2a_unsupported` (above) and `a2a_card_missing` (`400 invalid_request`: the import has no card address to call; import it again).
  A disabled import is `agent_disabled`; one that no longer resolves is `agent_not_found`.

## 6. What is not supported

- **Group memory.** No L1 notebook, no pins proposed by the Agent (`pin.proposed` never comes from it; a person can still pin what it said), no Dream, no personal-memory reads. The
  group's `memory` setting is irrelevant to it.
- **Tools and approvals.** It runs no tool of VoxLoom: no `group_share`, no approvals, no `turn.waiting` kind `approval` (only `draft`, the owner's own `ask_me`). A provider's own
  "input required" ends the turn (section 4); it never parks.
- **Files and images** are not sent (section 3), and the Agent cannot attach files to its reply.
- **Teams, scheduled runs, delegation** are unrelated to it in a group.
- **Someone else's imported Agent.** Only the importer adds it; a provider's Agent cannot be added by a third person who merely can call it.
- **Presence of its own.** It has no online/offline state of its own (unlike a QCA Agent); an unreachable provider shows as `unavailable` when it is mentioned.
