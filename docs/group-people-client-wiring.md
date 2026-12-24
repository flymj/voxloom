# Groups with other people: client wiring (phase G5)

A group whose members are different people, each with their own engine and their own Agents. Names are the SDK 1.4.22 methods of
`@voxloom/agent-client`; paths are under `/api/agent/v1`. Capability `groupInvitations` (`supportsGroupInvitations(meta)`); it needs
`groups` and `groupLinks` (`GET /meta`). Every call below goes to **one engine with that person's own owner (management-preset) key**: a client never
holds another person's key. The engine-to-engine protocol (`/api/group-link/v1`) is never called by a client.

## 0. What is new, in one page

- **Transport.** For other people the group link is served on the engine's **public A2A listener** (`VOXLOOM_PERSONAL_A2A_ORIGIN`, `_CERT`,
  `_KEY`: the one A2A sharing uses). `GET /meta` → `engine.links: [{ kind: "ssh" | "public", origin, certPin }]`; `engine.link` stays and is the ssh one.
  A group whose home has no `public` link **cannot invite people**: `createGroupInvitation` is refused `unavailable` / `no_public_origin`.
- **Consent.** A person joins only by an invitation they accept; the home logs `member.joined` for the person *in their own right* and for each Agent they
  attest (`via`), backed by a consent that the invitee's engine signed (replicas verify it; the home cannot make anyone a member).
- **Authority** is one rule, applied by the home before it sequences, and by every replica when it folds (a replica refuses an event its author had no
  right to write; the fold ignores it). See the matrix in section 7.
- **Privacy of the owner's choices.** `reply`, `muted`, budgets, `files` live on the Agent's own engine and are never replicated; the room sees only their
  reasons as words (`muted`, `budget_used_up`, `owner_offline`).

## 1. Invite (admin, on the home) → one code

```
home = the engine whose GroupView.isHome is true (the admin's own, in this version)
const { invitationId, code, expiresAt } = await home.createGroupInvitation(groupId, { note?, expiresInDays? })   // POST /groups/:id/invitations
```

`expiresInDays`: more than 0, at most 30, default 7. `code` is **one opaque, copyable string** (`vxgi1_…`): the home's public origin and certificate pin,
its engine id and key, the group, the invitation and a one-time secret. It is returned **once**; show it to copy. The log gets
`member.invited { invitationId, invitedBy, expiresAt, note? }` (never the code or secret). `GroupView.invitations[]` / `groupInvitations(groupId)` list
`{ invitationId, invitedBy, expiresAt, note?, state: open|used|declined|revoked, expired }`. At most 20 invitations are open at once.
`revokeGroupInvitation(groupId, invitationId)` (`DELETE …/invitations/:id`) logs `invitation.revoked`; revoking twice is the same answer, revoking a used one
is `revision_conflict` / `invitation_used`. A member that is not the home gets `placement_elsewhere` / `not_home`.

## 2. Preview → accept or decline (the invitee's client, on the invitee's engine)

1. `previewGroupInvitation(code, { allowPrivate? })` → `POST /group-invitations/preview { code }`. The invitee's **own engine** connects to the home (pinned
   TLS, the secret proves possession) and returns the card:

   | field | meaning |
   |---|---|
   | `group` | `{ groupId, name, routing, memory (may_be_learnt \| stays_here), history (all \| from_join), files { maxFileBytes, quotaBytes, retention }, chain, peopleCount, agentCount }` |
   | `invitedBy` | `{ displayName, handle, engineId, engineFingerprint }` — compare the fingerprint with the person out of band |
   | `home` | `{ engineId, publicKey, engineFingerprint }` |
   | `people[]` | `{ displayName, handle, role, engineFingerprint, agents: [{ name, handle, kind }] }` — the current members and their Agents |
   | `expiresAt`, `note?` | |
   | `standing` | the sentence the card always shows: *your Agents run on your own model, with your tools and files, when mentioned…* |
   | `you`, `alreadyMember`, `address`, `invitation` | what this engine knows |

   Nothing is joined or stored by reading it. `home_key_mismatch` means the engine that answered is not the one named in the code.
2. **Accept**: `acceptGroupInvitation({ code, agents: [{ownerAccountId, agentId}], asHumanOnly?, allowPrivate? })` →
   `POST /group-invitations/accept`. `agents` are the person's **own** local, QCA or imported A2A Agents, chosen from `agents()` on this engine; another account's Agent is `not_granted` /
   `not_owner`. An imported A2A Agent needs a home with `groupA2aMembers` (else `a2a_unsupported`), see `docs/group-a2a-members-client-wiring.md`. Joining with no Agent needs `asHumanOnly: true`
   (`choose_agents` otherwise). The engine signs its consent, the home verifies and logs; the answer is `{ groupId, joinSeq, history, home }` (201). The
   engine stores the home's token (`credentials.json`) and starts replicating at once; the group appears in `listGroups()` and the account stream says
   `group.changed { groupId }` — wait for it (a few hundred ms), then `getGroup`.
   **History.** `from_join` (the default of a new group): the copy holds the whole chain but every message posted *before* `joinSeq` arrives without its
   content: `message.posted.body = { text: "", mentions: [], redacted: { bodyHash } }` (show a placeholder; the signature still verifies). Blobs of such messages
   are not served to the joiner. `all`: everything. The admin changes it with `updateGroup(…, { settings: { history } })` for people invited afterwards.
   The read marker starts at `joinSeq`.
3. **Decline**: `declineGroupInvitation(code)` → `POST /group-invitations/decline`; the home logs `member.declined`.

`allowPrivate` is the A2A import flag: loopback is always allowed; a code whose address is on a private LAN range is refused (`private_address`) unless the
person confirmed it (`allowPrivate: true`). Link-local and special addresses are never allowed.

**Refusals** (`details.toolCode`; all distinct): `invalid_code` (damaged, cut, not a code: nothing is sent), `invitation_invalid` (wrong secret; ten wrong
attempts → `invitation_locked`), `invitation_expired`, `invitation_used`, `invitation_revoked`, `invitation_declined`, `no_public_origin`, `home_unreachable`
(`unavailable`), `already_member`, `same_engine` (an engine from before several people of one engine could share a group), `not_owner`, `invalid_consent`, `member_limit`.

## 3. Members, roles, leaving, removing (and "what removal cannot do")

- **Roles**: `admin` (the creator, and anyone promoted) and `member`. `setGroupRole(groupId, accountId, "admin" | "member")` (home, admin) logs
  `role.changed`; the group always keeps one admin (`revision_conflict` / `last_admin`). An admin: add/remove people, invitations, settings, pin removal, file
  removal, home move. A member: post, propose/confirm pins (humans; see section 7), remove own files, add/remove **own** Agents, leave, withdraw own pending posts.
  Since SDK 1.4.23 a promoted admin on a member engine may change settings (`updateGroup`) and roles (`setGroupRole`) from their own engine: signed proposals
  the home sequences by the same rule (what is refused is dropped and reported in `home.problems`). Still done on the home only (`placement_elsewhere`): adding
  people to the group, invitations (they carry the HOME's public address and its one-time secret) and removing a person. Pin and file removal already worked from
  any engine.
- **More Agents of one's own**: `addMyGroupAgents(groupId, agents)` (`POST /groups/:id/my-agents`) on the person's own engine: attested by that engine and
  proposed to the home (`state: "pending"` until the home logs it, `202`). `removeMyGroupAgent(groupId, agent)`. Someone else's Agent: `not_owner`.
- **Leave**: `leaveGroup(groupId)` (`POST /groups/:id/leave`). On a member engine it is `{ state: "pending" }`, then the home logs `member.left` (the person's
  Agents go with them), revokes the link token, and tells the engine **once** with the live frame `link.closed { reason: "left" }` on the group stream and
  `GroupView.home = { state: "refused", reason: "left", reachable: false }`. The copy stays readable and stops updating; the engine applies this Agent's
  `onLeave` memory rule (G3) as it does for any group it is no longer in. `GroupView.myRole` becomes `null`. The only admin cannot leave (`last_admin`).
- **Remove another person**: `removeGroupPerson(groupId, accountId)` (`DELETE /groups/:id/people/:accountId`, admin). Their Agents are removed with them, their
  token is revoked **at once**, further proposals from that engine are refused (`not_member`), their engine gets `link.closed { reason: "removed" }`, and
  their Agents' open turns end `cancelled` / `removed`. The answer is `{ group, removed: { accountId, displayName, agents, historyRecalled: false,
  replicatedThrough, note } }`: **show `note` in the confirmation and the result — what their engine already copied (log, files) cannot be recalled.**
- A group's deletion closes every member's link (`link.closed { reason: "group_deleted" }`).

## 4. The owner's controls for their Agent, per group (on the Agent's own engine)

`groupAgentControls(agent, groupId)` → `GET /agents/:o/:a/groups/:g/controls` = `{ controls, defaults, usedToday: { runs, runsFromOthers } }`;
`setGroupAgentControls(agent, groupId, controls)` → `PUT` with **all five**:

| control | values | effect |
|---|---|---|
| `reply` | `automatic` \| `ask_me` | `ask_me`: the reply is produced, then **held**: the turn logs `turn.waiting { kind: "draft" }`; the owner decides. The draft text exists only on the Agent's engine (`GroupView.waiting[]` of that engine: `kind: "draft"`, `draft`, `runId: "draft:<grantSeq>"`; `groupAgentDrafts(agent, groupId)`) |
| `muted` | boolean | a mention ends at once `turn.ended { unavailable, reason: "muted" }` and nothing runs |
| `dailyRuns` | integer 0–10000 \| `null` | runs of this Agent in this group per UTC day; used up → `unavailable` / `budget_used_up` |
| `dailyRunsFromOthers` | integer \| `null` | of those, runs started by someone who is not the Agent's owner (their other Agents count as the owner) |
| `files` | `all` \| `images_only` \| `none` | what of **other people's** attachments the Agent is given; the rest is a line in its transcript ("not given to you: your owner's setting…") |

**Defaults.** Group of one person: `{ automatic, false, null, null, all }` (as G1–G4). Group with other people (`GroupView.multiPerson`):
`{ automatic, false, 100, 40, images_only }` — the budget bounds what strangers can make an Agent spend on its owner's model; images only because a
picture reaches the model as pixels while documents are unpacked, text-extracted and placed in the run's files, a wider door. The owner may loosen both.

`decideGroupDraft(agent, groupId, grantSeq, "approve" | "reject")` → `POST …/drafts/:grantSeq/decision`: approve posts the reply **as it is** (no editing in
this version) and the turn ends `replied`; reject ends it `cancelled` / `draft_rejected`; deciding the other way afterwards is `revision_conflict` /
`draft_decided`; an undecided draft ends `failed` / `owner_timeout` after the group's `settings.waiting.ownerTimeoutSeconds`. Approvals (and drafts) go only to the
engine that runs the Agent — to its owner.

## 5. Presence (the owner's heartbeat)

A presence unit is **a person** (with all their local Agents) or **one QCA Agent**. The client reports for the person, to **its own engine**, which relays it to
the home of every group the person is in (on the link heartbeat, every 20 s and at once on a change):

```
putPresence({ state: "online" | "away", ttlSeconds? /* 5..300, default 60 */, appearOffline?: boolean })   // PUT /presence
getPresence()                                                                                              // { state, reported, appearOffline, expiresAt }
```

Call it about every 20 s while the app is used (`online`: window used in the last 5 minutes; `away`: running, idle, tray). When the time to live lapses the
person is `offline` (no client). `appearOffline: true` is kept across restarts and makes the room see `offline` whatever the client says.
`GroupView.presence.owners[]` (and the live frame `presence.changed`): `{ unit: "owner", accountId, state: online|away|offline|unknown, since }` and, for each QCA
Agent, `{ unit: "qca", agent, state: online|offline|unknown, ownerReachable, since }` ("online at Qoder; <owner>'s engine is not connected" =
`state: online, ownerReachable: false`). An owner with several engines is as present as the best of them.

**Rule** (design section 3): a local Agent shares its owner's state. `offline` → a mention ends **immediately** `unavailable` / `owner_offline` (written
by the group, or by the Agent's engine) and nothing runs on their model. `away` → Agents take turns; what needs the owner (a draft, an approval) waits.
A QCA Agent keeps its own state and is not refused for its owner's; it cannot be reached while its owner's engine is not connected (`engine_offline`).

**`unknown` — the single-person legacy rule.** An engine nobody has reported to (a client from before G5, or no client) is `unknown`. In a group whose
members are **all one person** `unknown` is allowed (G1–G4 groups keep working with no client connected), but once a client has reported and then lapsed the
person is `offline` and is refused like anyone. In a group **with other people** the rule is strict: `unknown` is treated as `offline`, so a Flybots that
joins people's groups must report presence, or its Agents never answer there.

## 6. Reading, posting and live frames

Same as `docs/group-links-client-wiring.md` section 4. New: `message.posted.body.redacted` (placeholder), `GroupView.{multiPerson, myRole, invitations}`, live frame
`link.closed { groupId, reason: left | removed | group_deleted }` (also reflected by `home.state: "refused"`, `home.reason`), event types `member.invited`,
`member.declined`, `invitation.revoked`, `role.changed`, `turn.waiting.kind: "draft"`, turn reasons `owner_offline`, `muted`, `budget_used_up`,
`draft_rejected`. A client ignores event types it does not know. **Limits for people of other engines** (their proposals to the home): 20 messages a minute per
member (`rate_limited`: the post is dropped and shown in `home.problems`), and blob downloads are bounded per member engine per day (`blob_quota_exceeded`,
256 MiB, never less than the group's per-file limit).

## 7. Who may write what (the one rule)

| event | author must be |
|---|---|
| `group.deleted`, a person's `settings.changed`, `role.changed`, `member.invited`, `invitation.revoked` | an admin |
| `member.joined` | the creator (first), an admin (Agents), a member for their **own** Agents on their own engine, or the group for an accepted invitation (signed consent) |
| `member.removed` | an admin; a member for their own Agents; never the last admin |
| `member.left` | the member themself (their Agents leave with them), never the last admin |
| `member.declined`, `turn.granted`, `home.moved`, the group's own `settings.changed` | the group (system) |
| `message.posted`, `file.removed` | a member (a person is a member only on the engine that joined; an account id of another engine is not them) |
| `turn.waiting`, `turn.ended` | the Agent it is about, or the group |
| `pin.*` | the G3 rules, plus: **in a group with other people the owner of the proposing Agent cannot be the one who confirms its proposal** (`pin_self_confirm`) unless they are an admin — another person (or an admin) must |

The home answers a refused proposal with `status: "rejected"` and the reason; a replica that is sent such an event keeps nothing of it and stops its link
with `home.problems: [{ reason: "not_permitted:<reason>" }]`.

## 8. Trust boundary notes for the client

- Every event of another person's engine is signature-checked against the key recorded at its `member.joined`; the transcript an Agent gets marks lines of other
  people `[other person]` / `[other person's Agent]` and says they are untrusted. Group runs never take standing approvals; write-tier tools stay
  confirm-tier; an Agent's `group_share` and approvals go only to its owner.
- The code is a bearer secret until used: treat it like the A2A share string, never log it, show it once.
- Never put a token, a code or an origin in a page that other people's text reaches.


## After a move of the home (G6, SDK 1.4.23)

Links are authenticated by the member engine's identity, so **nothing about invitations or tokens changes when the home moves**: an invitation code still names the
home's address as of its creation: **a code made before a move does not follow the new home** (accepting it through the old address fails), so an admin issues
invitations again on the current home after a move. A person removed by one home is refused by every later home. The client
stops delivering link tokens, and shows `term` / `takeover.lastChange` (see `group-links-client-wiring.md` and `group-home-takeover.md`).
