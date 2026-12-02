# Agent collaboration: any Agent can lead, peers know each other

Date: 2026-11-12. Status: architecture for implementation, slices C1–C5.

## 1. Direction

Set by the owner on 2026-11-12: **there is no fixed main Agent.** Organization
is flexible and the user decides who they talk to. Whichever Agent the user
addresses leads that request: it may do the work itself or dispatch parts of
it to peers it can discover and judge by their strong points.

Consequences:

- "Main" is a property of a request (the Agent the user addressed), not of an
  Agent or a team. Every Agent needs the same dispatch ability on every
  surface where a user can address it.
- A team stays what it is today: an optional, saved arrangement (roster,
  roles, call policy) for people who want a fixed structure. It is never a
  precondition for collaboration.
- To choose well, a lead needs a faithful, comparable description of each
  peer and evidence of how the peer has done. To choose whom to talk to, the
  user needs the same information.

## 2. Where the code is today (survey 2026-11-12)

- `agent_call` (`src/accounts/personal-tools/agent-call-protocol.ts`,
  `agent-calls.ts`) is the only real dispatch primitive: `list`, `call`,
  `submit`, `wait`, `get`, `send_input`, `cancel`; persistent records; depth,
  cycle and budget limits; results, questions and holds return to the caller.
  It is not feature-gated. The callable set is the initiator's usable Agents
  (own + granted to their groups), narrowed by a team when one applies.
- Eight other paths exist with their own directories, identities, mention
  parsers and loop guards: the legacy Workbench conversation-mode router
  (`channels/workbench/team.ts`, dispatcher), Workbench rooms (human
  `@handle` only), Chat API rooms (reply-mention relay), A2A in and out, QCA
  remote delegates, MCP task tools, the task connector, Aerie advisors.
- A caller sees a peer as a name and one string of at most 400 characters
  (first non-empty of intro / tagline / specialty). Skills, knowledge bases,
  examples and track record are not shown. Team `facts.capabilities` is
  always empty. Two paths summarise peers from the first characters of their
  **private instructions** (`team.ts`, `qca/delegate-roster.ts`).
- Runs under a Workbench delegation (rooms, group-shared Agents) get no
  `agent_call`, no knowledge bases and no MCP. Conversation-mode runs get no
  `agent_call` either.
- A dispatch cannot outlive the dispatcher's run: when the parent ends its
  children are cancelled; one wait is at most 600 s.
- Raw track-record data exists and is unused: `agent_calls`,
  `personal_requests` outcomes, `telemetry_runs`.

## 3. Principles

1. **One collaboration core.** `agent_call` is the only way one Agent's run
   starts another Agent's run. Other paths are folded into it or retired; none
   gets a second loop guard or directory.
2. **One peer description.** A single function builds the peer card from an
   Agent's public profile and derived facts. Every surface that shows a peer
   to a model or a person uses it. Private instructions never feed it.
3. **The requester's rights bound the call.** A lead may call exactly the
   Agents its requester may use, narrowed by the surface (room members) and by
   a team policy when one applies. Dispatching never widens anyone's access.
4. **The user stays in charge of addressing.** No hidden router picks an
   Agent for a message. A message goes to whom the user addressed, or to a
   default the user configured.
5. **Evidence over self-description.** A card shows what the owner wrote and,
   separately, what the system observed.

## 4. Peer card

```ts
interface AgentPeerCard {
  agentId; ownerAccountId; name; ownerDisplayName;
  kind: "local" | "a2a";
  // owner-written (serviceProfile)
  specialty: string;            // ≤ 60
  tagline: string;              // ≤ 100
  intro: string;                // ≤ 600
  strengths: string[];          // new, ≤ 8 × ≤ 40: short tags, e.g. "SQL 调优", "合同审阅"
  whenToCall: string;           // new, ≤ 300: tasks to hand over
  notFor: string;               // new, ≤ 300: tasks it should not get
  examples: string[];           // from serviceProfile.example (+ new list, ≤ 3 × ≤ 250)
  // derived facts, shown when the owner allows (cardFacts: "full" | "profile")
  skills: string[];             // skill names
  knowledge: string[];          // knowledge-base labels
  tools: string[];              // MCP server labels / plugin names
  maxTaskRuntimeSeconds: number | null;
  // observed (C2)
  record?: { windowDays: 30; handled: number; completed: number; failed: number;
             medianSeconds: number | null; lastActiveAt: string | null };
}
```

- Built by `peerCardOf(...)` in `src/accounts/personal-tools/agent-capability.ts`
  (the module that already owns `publicCapabilitySummary` and the "never use
  instructions" rule). `publicCapabilitySummary` becomes a projection of the
  card.
- New profile fields are optional; an Agent without them still has a card.
  When `strengths`/`whenToCall` are empty the Console editor offers a draft
  the owner can accept or edit (drafting uses the Agent's public profile and
  skill names only, never its instructions, and never saves by itself).
- `cardFacts` defaults to `"full"` for an owner's own Agents and applies to
  what other accounts see of a shared Agent; `"profile"` hides skills,
  knowledge and tools from non-owners.

Where the card is used: `agent_call.list|find|describe`, the team roster
instruction (replacing the empty "能力类型"), the A2A agent card (description,
tags from `strengths`, real `examples`), the legacy roster summaries
(`team.ts`, `qca/delegate-roster.ts` stop reading instructions), room rosters,
and the Workbench/Console peer views.

## 5. Discovery for the lead

`agent_call` gains two read operations and a richer list:

| Operation | Returns |
|---|---|
| `list {}` | every callable target, compact: name, summary, `strengths`, `when_to_call` (≤ 200), record one-liner; team role fields as today |
| `find {query, limit ≤ 8}` | the best matches for a task description, each with match reasons; ranking is lexical over the card (name, specialty, strengths, whenToCall, skills, knowledge, examples) with CJK-aware tokenisation; no model call, deterministic |
| `describe {target}` | the full card, including examples, facts and record |

The run instruction tells the lead to `find` or `list` before delegating
outside its own strengths, to prefer peers whose `when_to_call` fits, to
respect `not_for`, and to say in its answer who did what.

Ranking stays lexical on purpose: it is explainable, cheap, has no new
dependency, and the lead model does the semantic judgement on the short list.

## 6. Track record (C2)

One aggregate per Agent over a 30-day window, computed from existing rows
(`agent_calls` where the Agent was the target, `personal_requests` it ran):
handled, completed, failed, median duration, last active. No new write path;
a read-side query with a short cache.

- Callers (people and leads who may call the Agent) see the coarse aggregate.
- The owner sees detail in the Console: recent delegated tasks with outcome
  and duration, and the same aggregate.
- Caller feedback (a lead or user marking a result unhelpful) is a later
  addition; the aggregate has a slot for it but C2 does not collect it.

## 7. Leading from any surface (C3)

The same rule everywhere: the addressed Agent's run gets `agent_call`, bound
to the requester's usable set.

| Surface | Today | Target |
|---|---|---|
| Personal task (Console, DingTalk/Workbench private task) | `agent_call` | unchanged |
| Workbench 1:1, conversation mode | legacy router: `@name` or a router-model handoff | the Agent's run gets `agent_call`; the legacy router and its instruction-based roster are removed |
| Workbench room | only human-mentioned Agents run, no dispatch | the mentioned Agent leads; callable set = room `agentRefs` ∩ requester's usable set; un-mentioned messages run nothing unless the room has a default addressee chosen by whoever manages the room |
| Group-shared Agent (1:1) | no dispatch | callable set = the requester's usable set (their own Agents and Agents shared to their groups) |
| Chat API room | reply-mention relay with its own chain caps | relay removed; the mentioned Agent dispatches through `agent_call` |
| DingTalk group | one robot = one Agent | the robot's Agent leads for a registered sender exactly like a personal task; unregistered senders stay on the read-only route |

Identity of a child run under a delegation: the child runs as today's shared
runs do (owner's account, `account_share` delegation, the capabilities the
owner shared), with the requester as initiator for authorization and
attribution. A delegated run's children are therefore never more capable
than opening that peer directly would be for the same requester.

**A delegated lead calls only peers that themselves run delegated**
(decided in review of C3a, 2026-11-12). A shared Agent is written by another
account and its run and records live under that account; if it could call
the requester's own Agents, which run with the requester's accounts,
knowledge bases and MCP, an owner-written Agent could pull the requester's
private data into the owner's records. So the two rows above narrow to:

- group-shared Agent (1:1): callable set = the Agents in the requester's
  group-shared list (Workbench shares), never the requester's own Agents;
- room: callable set = the room's current roster for that member; every
  child runs under the room share, including an Agent the requester owns,
  because the lead's answer is shown to every member.

The surface defines the set. An ordinary admin grant alone does not make an
Agent callable from a delegated lead, and no ordinary grant is required for
an Agent that is Workbench-shared or in the room.

A2A and MCP-published targets are excluded for delegated leads, and artifact
hand-over from a delegated lead is refused.

**Requester consent: a shared Agent may consult the requester's own Agents**
(owner decision, 2026-11-12). The requester, not the shared Agent's owner,
chooses, per shared Agent and per own Agent, which of their own enabled local
Agents it may consult; the default is none. It applies to the requester's
shared 1:1 conversation only (rooms are unchanged) and only to the shared
lead itself, not to a peer it started. The choice is stored in
`workbench_share_consents` and reads as none unless the share it was given
under still holds at the same revision, the requester joined the Group no
later than the consent, and the Agent is still their enabled local Agent, so
a withdrawn or changed share, a left Group or a disabled Agent ends it and a
later return does not bring it back. The set is evaluated at every list, find,
describe and call, in the requester's own request only; the shared Agent's
owner can neither grant, enumerate nor see it.

A consulted Agent is a consult, not an act. It runs as the requester's own
task (their account, their knowledge; source `workbench`, conversation
`consult:<requester>:<owner>:<agent>`, delegation kind `own_consult`) under a
read ceiling, because its brief is written by another account's Agent. The
ceiling is one policy, `CONSULT_POLICY` in `run-restrictions.ts`: knowledge
read-only; MCP read-level tools only (write, high-risk and unclassified tools
are refused by the mount host at call time, with no approval raised); no plugin
or account operations; workspace read capability only; `agent_self` describe
only; schedules, loops, task connector, artifacts, `agent_call`, machines,
admin, host skills and messaging on the user's behalf withheld; personal memory
withheld (read and write are not separable in the host). Deny by default: the
run's dispatch carries only the keys the policy allows, and every key of an
ordinary dispatch must be classified in `DISPATCH_KEYS` (a test fails until a
new one is). The run stands on the consent and on the share revision it was
admitted under; revoking cancels it at once, and the next call is refused
anyway. The requester sees these calls in their activity with a "我的 Agent"
tag and can cancel them, and the consent dialog states that the answers go back
to the shared Agent and its owner can see them in their task records.

Limits (depth, children per task, tasks per chain, cycle check) are the
existing ones; no surface gets its own guard.

**The share decides what travels** (owner decision, 2026-11-12: a shared Agent
is not stripped by a hard-coded rule). A Workbench share carries two owner
choices, `knowledge` and `readTools`, both off by default, so a stored share
keeps its behaviour. A delegated run (1:1, room mention, default addressee,
public turn-taking, and a peer a delegated lead starts, one code path) gets the
Agent's own knowledge bases and the read-level tools of its own MCP servers
under the owner's account only when its own share says so; each run reads its
own Agent's share, never the lead's. Read level only: write, high-risk and
unclassified tools stay closed, refused by the host at call time, and the
requester's data and other accounts' data never enter. The choices are checked
through the same revision as the plugin set, so changing them ends running
tasks like a withdrawn plugin does. Peer cards show a shared viewer only the
knowledge and tools the share lends. Letting the owner also open write tools
after an explicit confirmation is a possible later addition, not part of this
rule.

The Workbench shows who led and who helped: each child call appears in the
lead's transcript as a collapsible activity row (peer, brief, state, result
excerpt), fed by the existing collaboration records.

## 8. Dispatch that outlives a turn (C4)

`submit` gains `detached: true`: the child is not cancelled when the lead's
run ends. When it settles, the result is delivered to the lead's conversation
as a system-authored follow-up that wakes the lead for a short turn ("peer X
finished: …"), using the wake path loops already use. Bounds: at most 4
detached children per conversation, each with its own runtime limit; the
user can see and cancel them in the conversation's activity list. Detached
children of a cancelled conversation are cancelled.

## 9. Addressing in the Workbench (C5)

- The rail and the room member list show each Agent's card (strengths,
  when to call, record) so the user can decide whom to talk to.
- A room manager may set a default addressee for un-mentioned messages, or
  leave it empty (today's behaviour).
- The composer's `@` menu shows specialty and strengths next to each name.

## 10. Slices

| Slice | Content | Boundary change |
|---|---|---|
| C1 | Peer card: profile fields, `peerCardOf`, `list` enrichment, `find`, `describe`, lead instruction, team roster and A2A card on the card, instruction-derived summaries removed, Console editor fields | none: read-side only, same callable set |
| C2 | Track record aggregate; shown in cards and the Console | none |
| C3 | `agent_call` in conversation mode, rooms, shared Agents; legacy router and chat relay removed; transcript activity rows | **yes**: delegated runs may call peers within the requester's usable set |
| C4 | Detached dispatch with wake-up | **yes**: children may outlive the lead's run |
| C5 | Workbench: cards in rail/room/@ menu, room default addressee | none |

C3 and C4 change run-time boundaries and each gets a real-executor e2e case
and a box run before it is considered done (unit suites do not see Runtime
capability registration).

## 11. Decisions taken with the owner's direction, and defaults I chose

- No fixed main; the addressed Agent leads (owner, 2026-11-12).
- Un-mentioned room messages: nothing runs unless a default addressee is set
  by the room's manager (follows "the user decides who they talk to").
- Track record: coarse aggregate to callers, detail to the owner (my default).
- Order C1 → C5 as above (my default): the card helps today's teams at once
  and everything later depends on it.

## 12. Not in scope

Automatic content-based routing of messages to Agents, cross-robot
coordination in DingTalk groups, reputation scores or rankings beyond the
plain aggregate, model-written cards saved without the owner's review,
changes to the task connector's fixed Agent per instance.

## 13. Decisions after the conversation-mode investigation (2026-11-12)

Findings from the code: a conversation-mode run is not a personal task (no
initiator account, no request row, no capability binding), so `agent_call`
cannot be bound to it without re-implementing private-task mode; an
operator-token session has no account at all. The legacy hand-off applies to
every Workbench message in conversation mode (account users too), runs one
extra hidden router-model call per message whenever another Agent exists,
writes no call record, and builds on a second mention parser. The composer
advertises "@同事 转交" in private-task mode as well, where the server never
parses it.

Decisions:

1. **Workbench 1:1 conversation mode becomes a plain chat.** The legacy
   hand-off (explicit `@name`, the router-model run, answer copy-back, the
   `peer` push event) is removed. Collaboration lives in private-task mode,
   which is the default for signed-in accounts and has `agent_call`, teams and
   the peer card. This supersedes the "conversation mode" row of §7. An
   operator-token session, which has no account, talks to each Agent directly
   from the rail; no option could give it recorded, bounded dispatch.
   Persisted "【X 委派】" rows in old transcripts keep rendering.
2. **The Chat API room relay stays.** In a group room an Agent's published
   reply that @mentions another Agent makes that Agent answer publicly, with
   the existing chain caps (12 runs per chain, 3 per Agent, context bound).
   That is conversation between Agents in front of the room, not dispatch:
   nothing is delegated, no result is returned to a caller, and the runs are
   tool-free. Principle 1 is therefore read as "one *dispatch* core":
   `agent_call` is the only way to hand work to another Agent and get the
   result back; public turn-taking by mention is a separate, bounded,
   visible mechanism. This supersedes the "Chat API room" row of §7.
3. **Workbench rooms get the same public turn-taking** (slice C6, after C5):
   an Agent's room reply that @mentions another room Agent makes that Agent
   answer in the room, under one shared chain guard with the same caps, so
   people can watch Agents talk to each other. Private dispatch from C3a
   stays for work the lead folds into its own answer.
4. Mention chips and the `@` menu are offered only where the server acts on
   a mention: rooms.

## 14. Implementation status

| Slice | State |
|---|---|
| C1 peer card | done, b67bab00 |
| C2 track record | done, 32e3f854 |
| C3a leading from shared Agents and rooms | done, eaa0179b |
| C4 detached dispatch | done, e91f3fd6 |
| C3b conversation mode as a plain chat (decision 1) | done, 46e4eb21; follow-through (event union, client leftovers, `team.ts`, chips and `@` menu only in rooms, decision 4) finished with C6 |
| Limit defaults and unrestricted new teams | done, 3be7e65c |
| Workbench share lends knowledge and read tools (§7, owner choice, default off) | implemented, uncommitted at the time of writing: `knowledge`/`readTools` on the share record, one run-shaping path in `service.ts`, read ceiling + live guard in the mount host, honest instruction and card facts, ShareDialog; knowledge through a real KnowLoom endpoint is not exercised (host gate and the coordinator path are) |
| Requester consent: a shared Agent may consult the requester's own Agents (§7) | implemented, uncommitted at the time of writing: `workbench_share_consents` + `GET`/`PUT /shares/consent/:sharedRef`, `own_consult` delegation kind with the single `CONSULT_POLICY` (read ceiling, deny-by-default dispatch keys), live guard on consent and share revision, `consult_revoked` cancel through the loop transport, activity `own` flag, header action and dialog in the client; not yet verified on a running box, and the Runtime's own `agent_task_*` tools are not covered by a host-side proof |
| C6 Workbench room public turn-taking (decision 3) | implemented, uncommitted at the time of writing: relay in `rooms.ts`, caps in `src/chat/chain-limits.ts` shared with the Chat API relay, initiator is the human who started the chain |
| C5 cards in rail/room/`@` menu, room default addressee, activity | implemented, uncommitted at the time of writing: session cards (64 KiB budget), `GET /agents/:ref/card`, `GET /conversations/:cid/activity` + cancel (polled, no push event), room `default_agent_json` and `PUT /rooms/:id/default-agent`; remaining: a box run with a real lead making a call (the harness tests drive stored call rows, not a scripted model), push instead of polling if wanted |

Defaults are budgets, not walls: the admin agentCallLimits default to the hard ceilings (12 child calls per task, depth 4), a stored admin value still wins, and the effective limit remains the minimum of ceiling, admin setting and team policy.

A newly created team is unrestricted (restrictCalls=false, allowMemberToMember=true): the coordinator prefers its members but may call any Agent it can use, the owner can restrict it explicitly, and stored teams and the frozen team snapshots of running tasks keep the policy they were saved with.

## 15. Addendum: direct replies (the callee answers in its own voice)

When a person asks their Agent X to ask or talk to Agent Y, Y's answer is Y's message, not X's paraphrase. `agent_call.call` / `agent_call.submit` therefore take `reply: "direct" | "private"`.

- **Default.** `direct` only where the host can show a peer reply: an interactive Agent API conversation turn (`apiConversationOf`) of the user's own Agent, not a group turn, a host-started wake turn or a dry run, at call depth 1 and not detached. Everywhere else `private`, i.e. §3's "the lead folds the result into its own answer". An explicit `direct` where it cannot be shown is handled as `private` and the tool result says so.
- **Publication.** A `completed` direct call is published when the caller reads it settled (`call` / `wait` / `get` / `send_input`): one `peer.reply` event on the caller's run plus a row in `agent_call_replies` (claimed once, so repeated reads and replays never publish twice). The text is the call's stored `result_text`. The caller still receives `result_text` with a fixed `reply_note` ("already shown, do not repeat"). Failed, cancelled and question-asking calls publish nothing; the caller tells the user in its own words.
- **Reading.** `peerReplies` on the run view and conversation entries (full text, same visibility as the run); `GET /runs/:id/activity` keeps its bounded excerpts. The callee's own run id is not part of a reply.
- **The caller's turn.** A turn that published a reply and wrote nothing, or only `NO_REPLY`, completes with `outcomeKind: "silent"` (the one existing "nothing more to say" outcome) and no `resultText`. Silence stays unavailable to a person's turn otherwise.

