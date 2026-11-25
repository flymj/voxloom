# Group memory: client wiring (phase G3)

What an Agent learns in a group stays in that group; it reaches the Agent's long-term memory only through the Dream, behind gates, with the owner's
decision. This is what a desktop client calls to show pins, confirm a pin, show the Dream report card and decide on it, set `shareable`, and forget a
group. Names are the SDK 1.4.20 methods of `@voxloom/agent-client`; paths are under `/api/agent/v1`. Capability `groupMemory`
(`supportsGroupMemory(meta)`). Owner door: management-preset key, and only the caller's own Agents. Design: `2026-11-25-group-chat.md` section 4.

## The layers

| layer | what | who reads it in a group run |
|---|---|---|
| L0 | the transcript (the group log) | the window the turn is given |
| L1 | the notebook of (Agent, group), on the Agent's own engine, private to its owner | that Agent, in that group |
| L1s | the pins of the group (`pin.*` events, replicated and signed) | every member Agent's turn input |
| L2 | the Agent's own memory | only entries the owner marked `shareable` for this group |
| L3 | the person layer | never in a group run |

A group run's `memory_note` writes an observation into L1 (provenance: group, the cited `seqs`, their authors, days, chain, run). `memory_note` with
`pin: true` proposes a pin instead. Nothing a group run does writes L2 or L3.

## Pins

- `GET /groups/:id` (`getGroup`) carries `pins: [{ pinId, text, addedSeq, confirmedBy }]` (at most 100) and `pinProposals: [{ pinId, text, proposer, sources, proposedSeq }]`
  (at most 20; text at most 1,000 characters). The account event `pin.changed {groupId}` says to re-read it.
- `POST /groups/:id/pins/:pinId/decision { "decision": "confirm" | "reject" }` (`decideGroupPin`) answers `{ pinId, state: "added" | "rejected" | "pending", pin? }`. `pending`:
  this engine is not the group's home and the home has not logged it yet (it is a proposal to the home, like a post).
- `DELETE /groups/:id/pins/:pinId` (`removeGroupPin`) answers `{ pinId, state: "removed" | "pending" }`.
- Log events (`GET /groups/:id/events`): `pin.proposed {pinId, text, proposer, sources}` (the Agent's engine signs), `pin.added {pinId, text, confirmedBy}`,
  `pin.rejected {pinId, rejectedBy}`, `pin.removed {pinId, removedBy}`. Refusals carry `details.toolCode`: `pin_limit`, `pin_proposals_limit`, `invalid_text`, `pin_not_found`, `pin_text_changed`.
- The group setting `settings.memory` (`PATCH /groups/:id`, `updateGroup`): `may_be_learnt` (default) or `stays_here` (no Agent may carry anything it learnt here into its memory).

## The morning card: the Dream report

- Account event `dream.report { ownerAccountId, agentId, reportId }` says a new report with group sections exists.
- `GET /agents/:owner/:agent/dream-report` (`dreamReport(agent)`) answers `{ report }`: the existing `dream_report` shape plus `groups`:

```json
{ "groups": { "reportId": "gdr_2026-11-26_...", "day": "2026-11-26", "createdAt": 0,
  "sections": [{ "groupId": "...", "groupName": "Release crew", "groupMemory": "may_be_learnt", "promote": "ask", "consolidated": 0,
    "held": { "count": 2, "byReason": { "single_occurrence": 1, "only_others_said_it": 1 } },
    "candidates": [{ "candidateId": "gc_...", "text": "...", "kind": "project_fact", "partition": null, "state": "proposed", "auto": false, "entryId": null,
      "provenance": { "seqs": 1, "days": 2, "chains": 2, "ownerConfirmed": false, "authors": [{ "kind": "human", "accountId": "...", "isOwner": true }] },
      "gates": [{ "gate": "policy", "by": "code", "passed": true }, { "gate": "generality", "by": "model", "passed": true }] }] }],
  "skipped": [{ "groupId": "...", "groupName": "...", "reason": "no_new_notes" | "group_cap" | "group_gone" | "budget", "detail": "..." }] } }
```

  Candidate `state`: `proposed` (waits for the owner), `probation` (in the Agent's memory as an observation: owner-approved, or put there by `promote: auto`; `auto` says which),
  `confirmed`, `rejected`. `kind`: `skill`, `owner_preference`, `world_fact`, `project_fact`, `person_at_work` (`partition: "people"`: what colleagues do at work, never an instruction),
  `room_logistics` (never proposed). `held` counts what stayed in the notebook, by reason, without text. Per night an Agent looks at most 5 groups (most recently active first);
  a group with no new notes since its last pass is `skipped`.
- `POST /agents/:owner/:agent/dream-report/decisions` (`decideDream`) `{ reportId, decisions: [{ candidateId, decision: "approve" | "reject" }], groupPolicy?: "never", groupId? }`
  answers `{ reportId, results: [{ candidateId, decision, ok, state?, entryId?, error? }], groups: [{ groupId, promote }] }`.
  Approve on `proposed`: the entry enters the Agent's memory as an observation with `origin: "group:<id>"` and its provenance (`probation`). Approve on `probation`: it becomes `confirmed`.
  Reject on `proposed`: it stays in the notebook and is not proposed again; on `probation`: the entry is withdrawn. `groupPolicy: "never"` is the card's "Not from this group again" (it also rejects what waits).
  A decision is checked against today's policy: `error` is `group_stays_here`, `owner_never`, `group_unavailable`, `already_decided`, ... Approve all = one call with every `proposed` candidate.
- `GET|PUT /agents/:owner/:agent/groups/:groupId/memory` (`groupMemorySettings`, `setGroupMemorySettings`): `{ promote: "ask" | "auto" | "never", onLeave: "archive_30d" | "purge", lastPassAt }`.
  `auto` puts only `skill` and `world_fact` candidates into probation without waiting. `onLeave` is what happens to the notebook when the group ends for the Agent (archive: kept 30 days, then swept).
- Entries that reach the memory by probation become `confirmed` by themselves once runs of two other conversations that finished normally were injected with them.

## Share an entry with groups; forget a group

- `PUT /agents/:owner/:agent/memories/:candidateId/shareable { "shareable": null | "groups" | "group:<groupId>" }` (`setMemoryShareable`): which groups' runs may read the entry (read only; sensitive entries cannot be shared).
- `POST /agents/:owner/:agent/groups/:groupId/forget { "alsoPromoted": boolean }` (`forgetGroupMemory`) answers `{ forgotten: { notebook, candidates, promoted } }`: the Agent's notebook for the group (and
  any archive), the proposals that quote it, and with `alsoPromoted` every entry whose `origin` is exactly that group. Irreversible; ask first.

The same operations exist as control tools for chat and MCP: `dream_report`, `dream_decide`, `set_group_memory`, `set_memory_shareable`, `forget_group` (the last three are confirm tier in a chat run).
