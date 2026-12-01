# Group links: client wiring (phase G2)

One person, several engines. A group created on one engine is replicated to the person's other engines; their Agents there can be members and take
turns. This is the call sequence for a client that holds the **owner (management-preset) key of every engine** involved (Flybots: the local engine
and one engine per ssh server). Names are the SDK 1.4.19 methods of `@voxloom/agent-client`; paths are under `/api/agent/v1`. Capability `groupLinks`
(`supportsGroupLinks(meta)`); the engine-to-engine protocol (`/api/group-link/v1`) is never called by a client.

## 0. What an engine is

`GET /meta` of each engine: `engine: { id, publicKey, fingerprint, link?: { origin, certPin } }`. `id` and the Ed25519 key live in
`<data>/control/instance-key` (0600, created once). `link` is where the engine's **group-link listener** is reached: the SSH A2A origin
(`VOXLOOM_PERSONAL_SSH_A2A_ORIGIN`, loopback `https://127.0.0.1:<port>`) with the SHA-256 of its certificate. Flybots' loopback forwards make each
engine's origin reachable from the other at the same address. An engine without `link` can be a member but not a home. Needs feature `a2a`.

## 1. Person link (once per pair/set of engines)

A statement `{ personId, accounts: [{ engineId, accountId }, ...] }` (at least two engines, one account per engine; `personId` is chosen by the
client, `[A-Za-z0-9_-]{8,64}`) that those accounts are one person. **Every listed engine signs it for its own account only**, on request of that
account's owner key.

1. For each engine E: `signPersonLink(link)` on E → `{ engineId, publicKey, signature }`. (`POST /person-links/sign`; refused `not_own_account`
   unless the caller owns E's listed account.)
2. For each engine E: `putPersonLink({ link, signatures })` on E (`PUT /person-links`). E verifies every signature (its own key; the others'
   keys are learned and **pinned** here; a different key later for the same engine id is `engine_key_mismatch`) and stores the link.
3. `personLinks()` lists them; `deletePersonLink(personId)` removes one.

No link is ever inferred from names. In a group the humans of one linked person are one member, shown once (`GroupMember.ref` is the first
account; the others are aliases).

## 2. Create the group on the engine that will be the home

`createGroup({ name, agents })` on engine A with A's own Agents. A is the group's **home**: it assigns `seq`. Pick the home that the others can
reach (its `meta.engine.link`) and that is running when the others are. `GroupView.isHome`, `home`, `presence`, `pending` are new fields.

## 3. Add an Agent that lives on another engine B

1. On B: `attestGroupAgent({ ownerAccountId, agentId })` → a **signed attestation** (B vouches the Agent exists, is enabled, is `local`, `qca` or `a2a`
   and is the caller's; valid 10 minutes). An imported A2A Agent is attested as `kind: "a2a"` (`groupA2aMembers`, see `docs/group-a2a-members-client-wiring.md`).
2. On A: `addRemoteGroupAgents(groupId, [attestation])` (`POST /groups/:id/members { remote: [...] }`). A checks the attestation signature
   against B's pinned key and that a person link ties B's account to the adding owner's (`not_owner` otherwise). The Agent joins at once (no
   invitation); `member.joined` carries `engine {id, publicKey}`, `sameAs` and the person link. The answer is `{ group, links? }`: for each member
   engine that had no token yet, `links[i] = { engineId, token, expiresAt, home: { engineId, publicKey, origin, certPin } }`. **The token is
   returned once.**
3. On B: `putGroupLink(groupId, { home: link.home, token: link.token })` (`PUT /group-links/:groupId`). B stores the token in its
   `credentials.json`, pins the home's certificate and starts its link. Within moments B has a full verified copy: its `listGroups()` shows the
   group and its account stream said `group.changed`.

Adding more Agents of an engine that is already linked needs only steps 1 and 2 (no new token). `mintGroupLinkToken(groupId, engineId)` (home,
admin) rotates a token (the old one stops working). **Since SDK 1.4.23 the link is authenticated by the member engine's identity, not by a token**: you may stop
delivering tokens (`putGroupLink(groupId, { home })` needs none), and a move needs no re-minting: an engine that is a member is accepted by whichever home
holds the group, and a removed or departed engine is refused by every home (`refused`, `reason: removed | left`, kept across restarts). A bearer token is still accepted
(older engines).

## 4. Reading and posting

* Read any engine: `getGroup`, `groupEvents` (a replica serves the same stream as the home). `GroupView.home`:
  `{ engineId, isSelf, reachable, state: self|connecting|linked|unreachable|refused|not_linked, since, reason?, problems? }`.
* Post on any engine: `postGroupMessage`. On the home it is logged (201). On a member engine it is signed by that engine, queued in a durable
  **outbox** and sent to the home in order (202: `event.seq` is 0, `pending: { eventId, text, at }`); the logged event comes back on the stream with the same
  `eventId` and the pending entry disappears. While the home is unreachable (`home.reachable: false`, `since`) the copy stays readable and posts
  stay in `GroupView.pending`; they are delivered once, in order, on reconnect (backoff 0.25 s to 30 s). `withdrawGroupPost(groupId, eventId)`
  removes a pending post (`already_delivered` / `in_flight` when it is too late).
* Management (`patch`, `delete`, add/remove members) goes to the **home** only: a member engine answers `placement_elsewhere`,
  `details.toolCode: "not_home"`.
* Link and presence changes arrive on the account stream as `group.changed {groupId}`; re-read `getGroup`. Presence is also a live frame
  `presence.changed {groupId, presence}` on the group stream. `groupLinks()` lists every link of the engine (state, head, pending).

## 5. Turns across engines

The home logs `turn.granted`; the engine that hosts the Agent runs it with its own model, tools and files on its own copy up to `upToSeq`
(`turn.ended { unavailable, replica_behind }` if the copy is not there after 10 s), streams `turn.typing` / `message.delta` live to the home and
proposes the reply and `turn.ended` (signed by that engine). The idempotency key on the executing engine is `(chainId, agent, upToSeq)`, so a
restart or reconnect never runs a grant twice. A member engine that is not connected: the home ends the turn at once with `unavailable` /
`engine_offline` (`turn.ended` authored by `{kind: "system"}`). Waiting turns (`turn.waiting`) work for remote Agents: `GroupView.waiting[]` is
served by the engine where the run lives (use that engine's client for `decideApproval` / `reply`).

## 6. Presence

`GroupView.presence = { source: "home"|"replica", engines: [{ engineId, state: connected|offline|unknown, since }], owners: [] }`. The home derives
`connected | offline` per member engine from the link (heartbeat every 20 s, offline after 60 s of silence, at once when the stream closes). A
replica whose own link is down reports `unknown` for everyone. `owners` is filled since SDK 1.4.22 (G5): the owner's client reports its state to its own engine and the engine relays it (see
`docs/group-people-client-wiring.md`, section 5).

## 7. Removal

`removeGroupAgent` on the home. When the last member of an engine leaves, the home revokes that engine's token; the engine's link becomes
`refused` / `token_refused` and it keeps what it already replicated (history cannot be recalled).

## 8. Moving the home (manual)

* **Graceful** (old home reachable): on the old home A `handoffGroupHome(groupId, to: B.engineId)`. B must be connected and report a complete copy
  (`replica_behind` / `engine_offline` otherwise; retry). A logs `home.moved { from, to, lastSeq }` (`lastSeq` is that event's own seq: B continues
  at `lastSeq + 1`) and stops sequencing; B becomes the home when it reads the event. Then **re-point every member engine** (A included): for each
  engine E ≠ B: `mintGroupLinkToken(groupId, E)` on B, then `putGroupLink(groupId, { home, token })` on E. Until re-pointed, E's link is `refused:
  home_moved` or `not_linked`.
* **Forced** (old home unreachable): on the candidate B `takeoverGroupHome(groupId, { force: false })` answers `home_unreachable` and says what
  forcing costs; with `{ force: true }` B logs `home.moved { forced: true }` and its **own replica head is the truth**. Loss window: whatever A
  logged and B never received is gone from the log. When A returns and is re-pointed it drops its tail and **sends again the posts its own people wrote
  there** (their signatures are still valid); other engines' events in that tail are lost. If B is reachable from A `takeover` answers
  `home_reachable`: use the graceful path.
* **Automatic takeover (G6, SDK 1.4.23, capability `groupTakeover`)**: see `docs/group-home-takeover.md`. A group whose `GroupView.takeover.mode` is
  `automatic` moves by itself when the home has been silent for `takeover.leaseSeconds`; the client does nothing. It shows `term`, `home.termSince`
  and `takeover.lastChange { reason: handoff | forced | lease_expired, resequenced, dropped }`, re-reads on `group.changed` and on the `term.changed` frame,
  and says "this group moved to <machine>" when `term` grew. The default is `manual`, and stays so for a group of one person on one machine; an admin
  turns it on with `updateGroup(groupId, { settings: { takeover: { mode: "automatic", leaseSeconds, eligible? } } })` (refused with `takeover_needs_two_engines`,
  `takeover_unadvertised` or `takeover_no_candidate` while it could not work; say which). There is **no automatic return home**: when the old home comes back it is a member,
  and only an explicit `handoffGroupHome` makes it the home again.

## 9. Security notes for the client

The token is a bearer secret: store it nowhere but the member engine (`putGroupLink`); never log it. `certPin` is mandatory; the home's origin
passes the same network policy as an A2A peer (loopback allowed). Group links never carry files; nothing here puts a credential in a page.


## Retention and tombstones (G6, SDK 1.4.23)

`settings.retention` (`forever` default, `90d`, `30d`; admin only, `updateGroup`). The home issues one signed `message.expired { upToSeq, cutoff, retention }` when
messages fall out of the window; on every replica those `message.posted` bodies lose their text, mentions, attachments and inline thumbs and keep the hash their author
signed (`body.redacted.bodyHash`, `text: ""`), so the log still verifies. A client shows a tombstone ("expired") for a message with `body.redacted` and an empty `text`, never
asks for its attachments, and removes its own cached copies and thumbnails when it sees `message.expired`. A member who joins later receives tombstones only; the Agent's turn window skips them;
pins keep their own text; a file lives no longer than the stricter of `files.retention` and `retention`. Cross-owner removal remains best effort.
