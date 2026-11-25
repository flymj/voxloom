# Group home lease and automatic takeover (G6)

Status: implemented in this branch (SDK 1.4.23, capability `groupTakeover`); message retention (`message.expired`) and member-engine admin proposals shipped with it. Not done: invitations and removing a person from a member engine, an invitation code that follows a moved home, log compaction (VACUUM) of tombstoned ranges, quorum. Design reference: Flybots
`docs/design/2026-11-25-group-chat.md`, section 2 "When the home is away", section 8 and the phase table (G6).

A group has one **home**: the member engine that assigns `seq`. Until G6 the home changed only by a person's
action (`home.moved`: hand-over, or a forced takeover). When the home is a laptop whose Flybots was quit, the room
was read-only until someone moved it. G6 lets the room carry on by itself, and makes the unavoidable race (two
engines each believing they are the home) **safe rather than impossible**.

What this document promises is in "Guarantees" and "What can still be lost". Everything else is mechanism.

## 1. Terms

Every group has a `term`, a positive integer that only grows. The home of a term is recorded in the log:

| event | when | `term` |
|---|---|---|
| `group.created` | the start | 1 |
| `home.moved` | a person moved the home (`handoff`: the old home signs; `forced`: the new home signs) | `body.term`, or the previous term + 1 in a log written before G6 |
| `home.term` | an engine claimed the home because the lease ran out | `body.term` (must be the previous + 1) |

```
home.term { term, home: EngineKey, previous: engineId, basedOn: { seq, eventId }, lease: { seconds }, reason: "lease_expired" }
```

`home` carries the claimant's id, public key and `links` (see section 3). The event is authored by the group
(`system`) and **signed by the claimant's key** (`verify.ts` knows `body.home.id` as its signer). `seq` keeps
growing across terms: the claim is the event after `basedOn`, so a claim is always `seq = basedOn.seq + 1`.

Other events added with G6, all additive:

| event | author | purpose |
|---|---|---|
| `engine.advertised { engine: EngineKey }` | a human member on that engine (or the group, for the home itself) | the engine's `links`: where the others reach it. Logged at link connect and whenever they change |
| `tail.resolved { term, from, resequenced, dropped[] }` | the group (the home) | what the home did with a tail it was offered (section 5) |

A claim, like every other event, is judged by `eventRejection` (the one authority rule that the home, writers and
every fold apply). `home.term` is valid only if all hold:

1. `body.term === state.term + 1` and `basedOn` is the log's head (`basedOn.seq === headSeq`, `basedOn.eventId` the
   head event): the claimant's log is the log it claims to continue.
2. `settings.takeover.mode === "automatic"`.
3. `home` is a member engine, is not the current home, is in `settings.takeover.eligible` when that list exists,
   and **can serve every other member engine** (section 3).
4. `lease.seconds` equals the group's `leaseSeconds`.

The lease expiry itself (the claimant's clock) is **not** verifiable from the log; that is why it is also
enforced by the old home (section 4) and why a claim that arrives while the home is in contact with the
claimant is refused (`lease_live`).

## 2. The lease

The home never issues a lease token. The lease is *contact*: every member engine already sends the home a heartbeat
every 20 seconds and reads its event stream. Each engine keeps `lastHeard[group]` = the last moment the home
answered a heartbeat or delivered an event. The engine starts the clock at the process start (a restart is not
evidence that the home is gone).

```
settings.takeover = { mode: "manual" | "automatic", leaseSeconds: 60..86400 (default 300), eligible?: engineId[] }
```

`mode` defaults to `manual`; so does every group made before G6 and every group whose members are one person on one
machine (`automatic` needs at least two member engines). `eligible`, when present, is both the allow-list and the
**priority order**. Admin only, through `PATCH /groups/:id` (a member-engine admin proposes it, C1).

An engine considers a claim when **all** hold (`#tryClaim`):

- the group's `mode` is `automatic`, and this engine is not the home;
- `now - lastHeard >= leaseSeconds + margin + rank * margin` (the stagger: rank 0 is first). `margin` is 10 % of the
  lease, between 5 and 60 seconds. The rank is the engine's position in `eligible` when given, else by engine id;
- the engine is eligible and serves everyone (section 3), its log folds (every event passed signature and authority
  checks as it arrived) and no `link.closed` / removal applies to it;
- **it asked the others first**: it probes every engine it can reach (`GET /groups/:id/term`) and follows a claim
  that outranks its own head if one exists; it claims only when none does.

The claim is then one transaction on the engine's own store: append `home.term` with `basedOn` = the engine's head,
become the home (the existing `#becomeHome`: its link manager stops, its outbox is sequenced in order, open grants
resume), and announce the claim (section 4).

## 3. Who may claim: reachability

Links run member -> home only. With ssh the servers reach only the desktop; with public links a member reaches the
home's public origin. A new home that some members cannot reach would strand them, so a candidate must be able to
serve **all** other member engines. The log therefore records, per engine, the links it advertises
(`engine.advertised`):

```
EngineLink = { scope: "public" | "person", origin: https origin, certPin }
```

- `public`: the engine's public A2A origin: every member engine can reach it.
- `person`: an origin only that person's other engines reach (the desktop for its ssh-linked servers).

`canServeAll(state, candidate)`: for every other member engine `e`, the candidate has a `public` link, or a `person`
link and `e` is the same person (a person link or the same human member). Consequences, stated plainly:

- A server behind ssh can **never** claim in a group with a second person. A desktop with only ssh links can claim
  among its own servers. Two people's laptops with no public origin cannot claim at all: automatic takeover needs at
  least one engine others can dial. No relay is added (open question 2 stays open).
- A `person` origin is the one the log recorded. If an ssh forward is not the address the other engine uses, the
  client re-wires with `PUT /groups/:id/link` (no token any more, section 6).
- Engines that never advertised (groups from before G6) are not eligible until they do: connecting engines advertise
  by themselves, so this heals at the next connect.

## 4. Split brain: made safe

No quorum exists in a two-engine group, and a partitioned old home may keep sequencing. G6 does not forbid that; it
makes the ending deterministic.

**The order of claims is a pure function of the log.** Highest `term` wins. For two claims of the same term, the one
with the larger `basedOn.seq` (the longer verified log) wins, then the lower engine id. Every engine computes the same
answer, so the loser is not a matter of opinion.

**Announce.** After claiming, the new home pushes the claim as a *notice* (`POST /groups/:id/claim-notice`,
authenticated by its engine identity) to the old home and to every engine it can reach (section 3), repeating until
acknowledged. Members that cannot be reached still learn: an engine whose home is silent **probes** the engines it
can reach (`GET /groups/:id/term`) and follows a claim that outranks what it has. A member also presents the higher
claim on its next `join` and heartbeat to any home it still talks to.

**The old home steps down at once** on a valid higher claim: (i) it refuses it if the claimant was in contact with
it within the lease (`lease_live`; a connected engine cannot honestly claim); (ii) otherwise it stops sequencing, tells
every stream `term.changed { claim }`, revokes its tokens, points its own link at the claimant and becomes a replica.
Nothing it sequenced is dropped by this step.

**Replicas follow the highest valid term.** On a claim (from a frame, a notice or a probe) a replica checks the claimant's
signature against the engine keys in its log, that the claim outranks its own term, and that `basedOn` is consistent
with its log (the event at `basedOn.seq`, if it has one, has the claim's `eventId`; a claim built on a log that
contradicts its own is refused `diverged`). It points its link at the claimant's advertised origin and connects. The
**join log-tail exchange** (the one forced takeover already used) finds the newest event both logs share. Events
beyond it, from the old term, are **rolled back from the folded state and kept aside** (`group_aside`): the copy now
equals the common prefix. The home's stream then delivers the claim and everything after it, and the copy equals a
fresh fold of the new log.

**The unreplicated tail is offered, not discarded.** Whoever holds events from the old term that the new home does
not (the old home itself, and any replica that rolled back) offers them with `POST /groups/:id/tail`, oldest first,
with their original `eventId`, author and signature. The new home treats each exactly as a proposal made by the
author's engine, with the same checks (`#proposeOne`): the author's engine signature, the authority rule against the
group *as it is now* (a removed author is refused `not_member`), the validity of the body (attachments present, mentions
members, reply targets known), idempotency on `eventId` (the same event offered by two engines is logged once). What it
accepts is sequenced by the new home at the end of the log, **keeping its `eventId`**, so a client's optimistic or pending
item reconciles by id. What it cannot accept is dropped with a recorded reason: a turn result (`turn.waiting`,
`turn.ended`, an Agent's reply) whose grant no longer exists is `grant_closed`; events authored by the group itself
(grants, settings the engine computed, the old term's own `home.*`) are never re-sequenced. The home records
the outcome in one `tail.resolved` event (counts, and up to 50 `{ eventId, reason }`). A human message that is still
fresh (under 10 minutes) and mentions an Agent gets a **new** grant from the new home; an old one is only logged.

The group ends with **one total order**: `seq` is the new home's, every replica holds the same chain, and every
re-sequenced event verifies (original author signature, new `seq`).

## 5. Manual moves

`home.moved` keeps working and now carries `term` (previous + 1). The two paths stay as they were
(`POST /groups/:id/home/handoff`: the old home signs and the stream carries it; `POST /groups/:id/home/takeover
{ force: true }`: the claimant signs). A forced takeover now also announces itself (section 4), so an old home that
returns learns without a client's help and offers its tail. `mode: "manual"` means **no automatic claim ever**; a
notice carrying a `home.term` in a manual group is refused (`takeover_manual`).

## 6. Links after a move: no tokens in the loop

Link tokens (`vlg_...`) were minted by the home and delivered by a client holding both owner keys; that does not exist
between different people, and a new home cannot mint a token another engine already holds. **Link authentication is
now by the member engine's identity.** The sound options were (a) per-(member, candidate) token digests distributed
through the log, (b) identity-based authentication. (a) puts a secret-derived value in a log that every replica keeps,
needs a new digest for every candidate on every join and rotation, and still fails for a candidate that joined after
the member. (b) is term-independent by construction: the key is already in the log.

```
Authorization: VoxEngine v1.<engineId>.<unixMs>.<nonce>.<signature>
signature = Ed25519(engine key) over
  "voxloom.group-link.v1\n<audience engineId>\n<groupId>\n<METHOD>\n<path and query>\n<unixMs>\n<nonce>"
```

The audience is the engine being called (so a request made for one home cannot be replayed to another). The server
checks, from **its own folded log**: the signing key is the one the log recorded for `engineId`, the engine has at
least one member, and the timestamp is within 5 minutes and the nonce unseen. A removed or departed engine is
refused by *any* home, old or new, because its removal event is in the log every home folds: `403` with
`details.reason` `removed` or `left` (derived from the log), so the engine reports the true reason and keeps it
across a restart.

Bearer tokens are no longer needed to connect. They are still accepted (clients and engines of SDK 1.4.22 keep
working), and `PUT /groups/:id/link` no longer requires one. A client that holds a `home` delivery re-wires a move
with `{ home }` alone.

Residual risk, stated: a request signed for home X can be replayed by X itself to X within five minutes (the
nonce cache stops a second use on one engine; X already holds whatever the request carried). TLS pinning stops
everyone else.

## 7. The engine that returns

The home engine going away because its owner quit the desktop is the normal case. When it returns it finds either its
own group unchanged (no claim happened: nothing to do), or a claim: it steps down on the first notice or on the first
member that presents the higher term, offers its tail, and is a **member**. **There is no automatic "return home" in
this phase.** The old home takes the group back only through an explicit manual move (handoff from the new home
to it, which needs it connected and complete).

## 8. Views and events

`GET /groups/:id` gains `term`, `home.termSince` (a deviation from the brief, which asked for `home.since`: that field already means the time of the link's state) (unix ms the current home took the term; `home.since` keeps its
G2 meaning, the time of the link state) and
`takeover: { mode, leaseSeconds, eligible?, lastChange?: { at, from, to, term, reason: "handoff" | "forced" | "lease_expired", resequenced, dropped } }`.
The account stream's `group.changed` fires on every term change, step-down and tail resolution. Live frame
`term.changed { claim }` is sent to streams of a home that stepped down.

## Guarantees

1. **One order after the dust settles.** Once the old home and the new home have talked (directly, or through any member
   that presents the higher term), every engine that follows the highest valid term holds the same chain of events.
2. **A removed engine is refused by every home**, old or new, from the log alone.
3. **No automatic claim in a `manual` group, and none by an ineligible or unreachable-by-others engine.**
4. **Idempotency**: an event keeps its `eventId` across the move; offering it twice logs it once.
5. **No event is silently lost.** An event of the old term is either sequenced again, or dropped with a reason in
   `tail.resolved`, or still held aside on an engine that has not reached the new home yet.
6. **Verifiability**: each re-sequenced event verifies against its author's engine signature; the claim verifies against
   the claimant's key.

## What can still be lost, and when

- **While two homes exist (until they talk) both accept posts.** Posts made to the old home during the partition are
  visible only on its side. They are re-sequenced when the old home (or a replica that held them) reaches the new
  home. If the old home never returns *and* no replica held them, they are gone. A post the old home had already sent to
  a replica survives through that replica's aside copy.
- **Drops by rule**: turn results of grants that no longer exist (the Agent is asked again if the message is fresh);
  events by a member removed in the meantime; settings and membership events authored by the group itself during the
  old term; invitations created at the old home (their secrets live there; an admin issues them again).
- **Files** whose blob only the old home held: the message is re-sequenced only when the new home holds the blob
  (`blob_missing` otherwise).
- **A claim can be wrong.** The lease is a clock on the claimant. A claimant that was merely partitioned from the home
  (not the home from everyone) does cause a move; the old home steps down on contact; the cost is the above, not
  corruption.
- **No quorum**: a malicious eligible member engine can stop heartbeating, wait a lease and claim. `eligible` and
  `mode` are the controls; the room already trusts its members' engines with its signatures.
- **Clock skew** matters only in the lease (each engine's own clock) and the 5-minute authentication window.

## Compatibility

SDK 1.4.23, capability `groupTakeover`. Additive everywhere: a log written before G6 folds with `term` counted from
its `home.moved` events; engines of 1.4.22 that receive `home.term`, `engine.advertised` or `tail.resolved` ignore an
event type they do not know only in clients; **engines are not mixed**: a group with `mode: "automatic"` requires
every member engine to run G6 (an older engine would refuse the event types and stop its link). The setting is
refused while a member engine has not advertised G6 (`links` recorded).

## Retention (G6)

`settings.retention` (`forever`, `90d`, `30d`; admin). The home's sweeper (at start and hourly; `sweepMessages`) logs one `message.expired { upToSeq, cutoff, retention }` as soon as a
`message.posted` is older than the retention. Every engine that folds it rewrites those rows of its own log: `text: ""`, `mentions: []`, no attachments or thumbs, and
`redacted: { bodyHash }` - the same representation G5 uses for `from_join` history, honoured by the signature check for `message.posted` and `message.edited`. The chain,
the events' other fields and their signatures are untouched, so a copy verifies. Blobs only the dropped messages named are deleted (`sweepFiles` uses the stricter of the file and
message retention for the rest). Pins keep their text. A later joiner is only ever sent tombstones. Disk: bodies shrink to about 100 bytes per message; the SQLite file is not vacuumed
(pages are reused, the file does not shrink). Best effort across owners: an engine that already copied the content keeps it until it folds the checkpoint.
