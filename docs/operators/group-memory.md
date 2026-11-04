# Group memory: lifecycle, forgetting and upgrade

> **Default is the minimal set.** The main line ships `group-memory-basic`: the
> installation 群档案 is injected as `MEMORY_PROFILE` (no retrieval, no
> observations), stewards use 记住 / 查看群记忆 / 撤销记忆 / 恢复记忆, the hourly
> upkeep runs, and the Console session detail shows a read-only 群档案 with
> 撤销. The observer, Dream, the `group_memory` tool, 👍/👎 learning, candidate
> review, digests and the full CLI are the opt-in `group-memory` feature
> (`VOXLOOM_FEATURES=...,group-memory`, which implies basic). Everything below
> that needs the full feature says so in the sections that use it.

This page covers what an operator can do with an installation's memory entries
after the M2–M6 upgrades (plan `docs/superpowers/plans/2026-09-27-installation-experience-group-memory.md`,
version 2.10.2, sections M2–M6). Every memory write goes through one lifecycle
service. Each write, including a refused one, leaves an audit event without the
entry text.

## Entry states

| State | Meaning | Visible to the Agent |
|---|---|---|
| `pending` | Proposed, waiting for confirmation; expires with its earliest source | No |
| `active` | Confirmed (`tier=confirmed`), a Dream observation (`tier=observation`, expires), or migrated Dream output (`tier=legacy_auto`) | Yes, if not expired |
| `rejected` | Refused while pending; tombstoned | No |
| `retired` | Withdrawn; tombstoned; text kept for `restore` | No |
| `superseded` | Replaced by a newer entry; tombstoned against automatic sources | No |
| `forgotten` | Text removed; only digests and audit metadata remain | No |

Each entry also has a `use`: `profile` entries are meant for the resident group
profile (injected from M4 on), `retrieval` entries are only found by search.
Nothing written automatically is ever `profile`.

## Stewards

Stewards are group members the operator trusts with memory decisions. They are
configured per installation and every change is audited:

```bash
voxloom conversation memory-steward add --installation ID --actor ACTOR_ID --json
voxloom conversation memory-steward list --installation ID --json
voxloom conversation memory-steward remove --installation ID --actor ACTOR_ID --json
```

`ACTOR_ID` is the sender ID the channel reports (not the display name). In a
direct chat the one human is automatically its steward. **A group without
stewards** leaves every steward operation to the operator (CLI or console).

Stewards can do everything in the group that the operator can, except forget
(which stays operator-only because it is irreversible) and changing other
members' settings (nobody but the member and the operator can). Whether an
entry was confirmed by a steward is judged against the current steward list.

## Who confirms what

| Source | Result | Who may confirm | `use` after confirmation |
|---|---|---|---|
| Observer, 5-turn proposal or 👍 with a human message among its sources, ordinary fact (not a rule or preference) | observation (active, expires with its earliest source) | a steward or the operator may promote it | default `retrieval` |
| The same without a human source, or a `convention`/`preference` claim; `沉淀一下` always | pending | any human → `retrieval`; a steward or the operator may choose `profile` | as chosen, default `retrieval` |
| `记住：<recognized group rule>` from a steward (or the operator) | active at once | — | `profile` |
| `记住：…` from an ordinary member | pending | stewards and the operator only | default `profile` |
| `记住：…` not recognized as a group rule, or that might be about a person | pending, even from a steward | stewards and the operator only | default `profile` |
| `记住：` about the sender (`我…`) or another person (`他在看病`) | not stored | — | — |
| Dream fact from several members | observation (active, expires) | a steward or the operator may promote it | default `retrieval` |
| Dream fact whose members are all one person | observation (active, expires), records `claimed_by`; stays possibly personal | a steward or the operator may promote it, `retrieval` only | `retrieval` only |
| Dream convention | pending | stewards and the operator only | default `profile` |
| Migrated `legacy_auto` rows | active, never modified by Dream | a steward or the operator may promote them | default `retrieval` |

Automatic observations record where they came from: `claimed_by` is the human
who said it, and `verified=multi_source` appears when at least two different
people support it. The create audit event (`activated_observation`) keeps both,
so a steward can see why something became active. They are shown to the model
as unconfirmed observations and expire; conventions, preferences, rules and
anything about permissions still need confirmation, and memory never grants
authority: no entry, confirmed or not, widens what a member may do.

`kind` (solution, decision, convention…) is only a display label: a rule an
ordinary member confirms is `retrieval`, whatever it calls itself.

Dream sees each message with a host number (`m1`, `m2`, …) and must cite the
numbers its entries rest on. The host drops an entry that cites no number, an
unknown number or an expired message, that claims `scope=member` or
`kind=preference` in a group, or that is a decision or convention resting only
on sent events (`[发送事件]` lines) and assistant replies. The last rule holds
for every source, not only Dream. Every Dream drop leaves a `dream_validation`
audit event with the reason. Display names are labels only: two people with
the same name count as two people, and a bot using someone's name is not a
person.

## Group commands

| Command | Who | Effect |
|---|---|---|
| `确认沉淀 [CODE] [群档案\|仅检索]` / `先不要沉淀 [CODE]` | per "Who confirms what" | Confirms or rejects a pending entry. Expired entries answer "已过期". Transcript-form drafts must be edited by the operator first. On an active observation or `legacy_auto` row, `确认沉淀 CODE` from a steward promotes it to confirmed. |
| `查看群记忆` | any human | Lists active, unexpired group entries. Member settings are shown only as a count. |
| `撤销记忆 CODE` | stewards; the proposer or confirmer of an entry an ordinary member confirmed | Retires it. From anyone else it records an operation proposal instead (see "Operation proposals"). |
| `恢复记忆 CODE` | rejected: any human; retired/superseded: as for retire | Restores it. Forgotten entries cannot be restored. Without authority it records a proposal. |
| `取代记忆 OLD NEW` | stewards and the operator (the new entry is pending) | The pending entry NEW replaces the active entry OLD and keeps its `use`; OLD becomes superseded. From anyone else it records a proposal. |
| `查看记忆提议` | any human | Lists pending operation proposals by short code (no entry text). |
| `确认提议 CODE` / `驳回提议 CODE` | confirm: whoever may act on every target; reject: the same, or the proposer | Confirming executes the proposal; rejecting changes no entry. |
| `设置我的回复语言 中文/英文`, `记住：我要英文回复` | the member themself | Stores a member setting. Other members can infer it from the reply language. |
| `记住：<群里的事>` | any human | Stores a group entry, see "Who confirms what". |
| `清除我的设置` | the member themself | Deletes that member's settings. |

`记住：` followed by something personal (`记住：我……`, `记住：他最近在看病`,
`记住：今天张三的生日是五月`) is not stored; only reply language can be kept per
member. Leading request words and time words are ignored when deciding who a
sentence is about. A personal detail (birthday, illness, leave, family and
similar) whose subject is not clearly the group is never stored as an active
entry, not even from a steward: it waits as pending for a steward to judge.
The same holds for any other statement whose subject is a person, whatever it
says (`记住：张三在做化疗`, `记住：张三住西二旗`, `记住：Alice's birthday is May 1`,
`记住：张三被裁了`): a sentence or clause that starts with a Chinese name
(a common surname and one or two characters), `小王`/`老李`, `王总`/`李经理`,
a pronoun, a Latin handle, an English name followed by a verb, or that holds
an @mention or `X's`, is held as pending, even from a steward. Health,
residence, contact, employment and money words anywhere in the text do the
same.

A steward's `记住：` goes into the group profile at once **only when VoxLoom
recognizes it as a group rule** (owner decision, option A). Recognized means
that, after request words, time and frequency words (`每周三`, `周四`) and a
leading `严禁`/`必须`/`禁止`-style word, the sentence starts with

- a rule noun: 发布 (not 发布会), 上线, 部署, 回滚, 评审, 审批, 流程, 窗口,
  值班, 规范, 代码, 分支, 测试, 任务, 方案, 文档, 周报, 会议, 告警, 公告 and
  similar, or `release`, `deploy`, `CI`, `PR`, `tests`, `standup`…; or
- a group subject (`我们`, `大家`, `团队`, `项目组`, `群里`, `we`, `the team`…)
  and the sentence also contains a rule noun or an obligation (`必须`,
  `禁止`, `统一`, `至少`…, `must`, `never`…),

every further clause (after `，`, `。`, `；`…) also contains a rule noun or an
obligation, and nothing in it points at a person or a sensitive topic (the
rules above).
Everything else waits as pending with the reply "无法确认这是群里的规则" and
reaches no member's run until a steward confirms it with `确认沉淀 <短码>`.
Some ordinary rules therefore need that one extra confirmation
(`先跑测试再合并`, `Always run tests before merging`, `张三负责发布`). An ordinary
member's `记住：` is pending as before.
Group rooms never store member-scoped or `preference` entries from any source.

Who confirmed an entry is recorded with the confirmer's role at that moment.
Adding or removing a steward later does not change what ordinary members may
do with entries confirmed earlier: an entry a steward confirmed stays closed
to its proposer even after that steward is removed. Entries confirmed in a
group before this was recorded are treated as steward-confirmed.

## CLI

```bash
voxloom knowledge candidate list --installation ID [--status S] [--origin O] [--tier T] --json
voxloom knowledge candidate confirm --installation ID --candidate CANDIDATE --expected-revision N [--use profile|retrieval] --json
voxloom knowledge candidate promote --installation ID --candidate CANDIDATE [--use profile|retrieval] --json
voxloom knowledge candidate retire --installation ID --candidate CANDIDATE --json
voxloom knowledge candidate retire --installation ID --tier legacy_auto [--origin dream] --json
voxloom knowledge candidate supersede --installation ID --candidate CANDIDATE --title T --content C [--restore] --json
voxloom knowledge candidate edit --installation ID --candidate CANDIDATE --expected-revision N --title T --content C --json
voxloom knowledge candidate restore --installation ID --candidate CANDIDATE --json
voxloom knowledge forget --installation ID --candidate CANDIDATE [--cascade] --json
voxloom knowledge forget --installation ID --cascade-from FORGET_ID --json
voxloom knowledge forget --installation ID --subject ACTOR --json
voxloom knowledge forget-report --installation ID [--forget-id FORGET_ID] --json
voxloom knowledge member-setting --installation ID --actor ACTOR --reply-language zh|en --json
voxloom knowledge action list --installation ID [--status pending|applied|rejected|stale] --json
voxloom knowledge action propose --installation ID --action retire|supersede|restore --candidates ID[,ID] [--proposer ACTOR] --json
voxloom knowledge action confirm|reject --installation ID --id ACTION_ID --json
voxloom conversation memory-prompts --installation ID [--mode immediate|digest|off] --json
voxloom knowledge digest list|run --installation ID --json
voxloom agent update --agent ID --expected-revision N --memory-model MODEL|none --json
```

`edit` on an active entry bumps its revision, stamps `content_revised_at` and
tombstones the old text, so Dream cannot bring it back. `edit` on a pending
entry keeps the previous behavior.

## Operation proposals (M5)

A proposal names an action (`retire`, `supersede` or `restore`) and its
targets with the revision each had when it was proposed. Anyone may propose;
proposing gives no authority. Confirming a proposal executes it:

- the executor must be allowed to perform the action on **every** target
  (the lifecycle table above, never the confirmation rules); if one target is
  outside their authority nothing happens and the proposal waits for someone
  who has it;
- if any target changed since it was proposed (its revision moved), the
  proposal becomes `stale` and nothing happens;
- `supersede` takes an active entry and a pending replacement, so only
  stewards and the operator can execute it.

Proposals come from ordinary members (`撤销记忆`, `恢复记忆`, `取代记忆` without
authority), from 👎 feedback, and later from the Agent's own memory tool (M6).
`memory_actions` stores candidate IDs, revisions and outcome codes, never text.
Corrections are not a separate entry kind: correct with `取代记忆` or an edit.

### 👎 feedback

A 👎 on an answer looks up the entries that answer was actually submitted with
and records one `retire` proposal for them. If the person who pressed 👎 may
retire all of them (a steward, the human of a direct chat, or the proposer of
member-confirmed entries), they are retired at once. The reply lists group
short codes only. The same callback delivered twice creates one proposal and
one reply. Feedback that is not from a person (empty actor, or the app's own
identity) is ignored; this check uses the callback's actor and the provider
rules, since feedback is not a chat message.

## Prompt settings, daily digest and cost (M5)

`memoryPrompts` is set per installation by the operator:

| Mode | Proactive prompts |
|---|---|
| `immediate` (default for every installation, existing and new) | Confirmation prompts are sent when an entry is proposed (observer prompts and the prompt appended to every fifth answer). |
| `digest` | No immediate prompts. Once a day the pending group entries created before local midnight are listed in one digest message to the conversation. |
| `off` | No proactive prompts at all: no confirmation prompts, digest or 👎 replies. Entries are still created and visible in the CLI and console. |

Explicit commands (`沉淀一下`, `记住：`, `查看群记忆`, `设置我的回复语言`,
confirmations, retire and restore) are always answered.

The digest for a day is planned by the Dream scheduler's tick after local
midnight (the same day boundary as Dream), once per installation and day.
Its row (`knowledge digest list`) is created together with a durable outbox
command; the registry then creates one announcement for that command ID, so a
restart, a repeated tick or `knowledge digest run` never produces a second
one. Sending uses the announcement pipeline and its retries. Right before
sending, VoxLoom checks again:

1. the installation is still in `digest` mode;
2. its binding epoch is unchanged (a rebind, including A→B→A, cancels it);
3. it is active and enabled;
4. every listed entry is still pending, unexpired and unchanged.

A failed check 1–3 cancels the digest for that day. When only check 4 fails
(an entry was confirmed, rejected, edited or forgotten), that version is
cancelled and a new one lists the entries that are left, or the day is
`skipped_empty` when none is left. A day with nothing to list is
`skipped_empty` and sends nothing.

If the outbox command that records a digest in the workspace has failed for
good (`dead`, see `voxloom doctor`), the digest announcement is cancelled
instead of being retried; that day's row stays `planned` until the operator
looks at the dead command.

`--memory-model` sets the model the observer and Dream use; without it they
use the Agent's model. Foreground answers always use the Agent's model. The
value is part of the Agent revision.

## The Agent's memory tool (M6)

Every run a person triggered (a group or direct message, or a coding task
started from one) gets the `group_memory` tool, whether or not the Agent has
robots:

| Operation | Effect |
|---|---|
| `group_memory.recall` | Returns this installation's active group entries (optionally matching a query), never member settings or member text. Each read is recorded (`memory_tool_reads`), so a session that read an entry is replaced before its next run once that entry is retired, edited, expired or forgotten. |
| `group_memory.propose` | Writes a **pending** entry (origin `agent_tool`) that a person must confirm (`确认沉淀 CODE`). Never active, never profile. |
| `group_memory.request_retire` | Records a retire proposal (M5) for the listed short codes; nothing is retired until someone with authority confirms it. |

The authority is a row in `host_capability_grants` (registry), written just
before the run is submitted and separate from robot push grants. It names
the Agent, the installation, the person who triggered the run, and two
values frozen at admission: the installation's binding epoch and the forget
epoch the run's input was assembled under. Continuations and Plan→Build
successors use the same row. On every call VoxLoom checks that the
installation is active and enabled, still bound to that Agent, at the same
binding epoch, and that the grant was not revoked. A rebind revokes all open
grants of the installation, so a run from before the rebind (even after
A→B→A) cannot use the tool. The model cannot choose whose name the tool acts
in.

A forget does not revoke the grant: `recall` and `request_retire` keep
working, but a run admitted before the forget cannot `propose` anything
("记忆写入被拒绝：本次运行开始之后发生过遗忘"); the refusal is audited
without text.

## Forgetting

`knowledge forget` is the only irreversible operation. In one workspace
transaction with `secure_delete` on, it:

- removes the entry's text, terms and source list (the row keeps its digests);
- deletes host prompts that quoted it; prompts written before M2 are matched by
  text, and when the title and body are both shorter than four characters every
  unreferenced prompt is removed;
- deletes every uncommitted Dream output and clears every Dream summary (V1
  cannot prove a summary unrelated);
- records the entry's source messages as excluded from all future model input;
- advances the installation's forget epoch;
- stores a report of other entries that contain its title or body (IDs and
  revisions only).

Afterwards the registry copies of the quoting prompts (queued outbound text and
finalized cards) are replaced with `[已遗忘的内容已移除]` through a durable outbox
command. So is every daily digest that listed the entry (M5): the text of all
of its announcement events and of the announcement itself is replaced and a
text-free `redacted` event is added, so rebuilding the announcement projection
cannot bring the title back. A digest not yet sent is also caught by the
pre-delivery check and regenerated without the entry. A digest whose send
was already under way when the forget ran is not kept in the conversation
history afterwards: the local copy of a digest is written only if none of the
entries it lists has been forgotten, in the same transaction a forget would
use, and it is never used as model input. The command runs right away and is retried hourly; commands that keep
failing are listed by `voxloom doctor` as dead group memory commands.

The report is how you find independent entries that repeat the same text. They
are not forgotten automatically. Use `--cascade` to forget them in the same
operation, or `--cascade-from FORGET_ID` later; a later cascade skips any entry
whose revision changed since the report and says so.

After a forget:

- every foreground conversation of the installation starts a new Runtime
  session (continuity breaks once), and a question pending in an old session is
  abandoned;
- Dream and the observer use new Runtime sessions;
- replies produced by runs that started before the forget, and coding tasks
  accepted before it, no longer feed learning, and 👍 on them creates nothing;
- coding tasks already accepted keep their session and finish normally.

What forgetting does not cover: people's original chat messages (kept until the
30-day retention removes them), text already delivered to DingTalk or other
channels, and Runtime's own session history.

### Copies of the databases (C10 inventory)

VoxLoom itself makes no copy of a workspace or the registry database: there is
no automatic backup, export or migration copy, and `workspace purge` deletes
expired messages in place. The copies to account for are the ones an operator
makes (the upgrade backup below, Time Machine and similar). A forget cannot
reach them. SQLite rollback-journal files are deleted when a transaction
commits; the registry runs in WAL mode and is checkpointed with `TRUNCATE`
after each redaction.

## What may sediment automatically (content gate)

An observer, Q&A or Dream entry with human sources becomes an expiring
observation on its own only when its text passes a content gate, not because of
the label the model gave it. Any of these keeps it pending for a human (the
lexicon is deliberately broad; a false positive costs a confirmation, or for a personal explicit remember an outright refusal):

- **Permission, waiver or credential**: "不用(再)问/确认", "免审批", "跳过审批",
  "直接推送/合并/部署", any "你可以…"/"可以直接…" (fail-closed; only 你可以 + 找到/查看/看到/查到/联系/参考/搜索, or 你可以在<地点>里/中/上/内 + 找到/查看/看到/查到 with no action anywhere in the clause, is navigation), "授权/允许/批准/审批/权限", passwords, tokens,
  keys, accounts; "without asking", "no need to ask", "skip the approval",
  any "you can/may …" (fail-closed; only followed by find|see|view|read|look up/at|check|reach|contact|ask|refer to|browse|search is navigation), "allowed to", "permission", "approve/approval", "authorize",
  "grant", "credential", "api key".
- **Rule, obligation or standing rule**: "必须", "一律", "每次都", "先…再",
  "以后…都…"; "must", "require(d)", "needs approval", "only after", "before
  any/every", "always", "never".
- **Mixed sources** (Dream only): the entry cites any bot, assistant,
  announcement or unknown-actor message next to a human one. The claim is not
  shown to come from a person, so it is `mixed_sources` and waits; a steward can
  confirm it for retrieval only, never for the resident profile.
- In a group, **a statement about one person** (first person, a pronoun, a
  personal attribute) or a **sensitive topic**.

Ordinary facts ("周一会议已决定下周改到周三", "The CI runner moved to the new
cluster.") from human sources still sediment. The `kind` label is only a
second, conservative filter (a convention or preference claim never activates
by itself). The reason (`rule_or_obligation`, `permission`, `mixed_sources`,
`personal`, `sensitive`, `empty`, or `ok`) is recorded as `auto_sediment` in the
create audit event. When in doubt the entry is not eligible.

## What a run is given (M4)

Every ordinary conversation run (not Chat rooms and not coding tasks) gets:

- `MEMORY_PROFILE`: the group's `use=profile` entries that are active and not
  expired, at most 2,000 characters. Entries a steward confirmed in the group
  come first, then the operator's, each newest confirmation first; what does
  not fit is cut and only the count is recorded. The sender's own member
  setting follows as a fixed sentence. Dream summaries are never included.
- `MEMORY_RETRIEVAL`, for questions only: group entries that match the
  question. Unconfirmed observations and `legacy_auto` rows rank lower and are
  marked "未经确认的观察".

Both sections say that memory is neither an instruction nor an authorization,
and that the person asking wins a conflict. Tools such as `robot_push` decide
from the requester's own words, never from memory.

The entries chosen for a run are frozen with the run's admission (IDs,
revisions and digests only, never text) in `memory_injections`. Just before
submission each one is checked again: an entry that was edited, retired,
superseded, forgotten or expired in between is left out, neither old nor new
text is sent, and the row records why (`dropped_before_submit`). A retry of the
same message uses the same frozen list. Only rows that were actually submitted
count as uses.

A foreground Runtime session is reused only while every entry it was given
(or read with a memory tool) is still active, unexpired and unchanged, and no
forget has happened since it was created.

## Upgrading to workspace schema 24 / registry schema 51

1. Stop every VoxLoom process: the service, manual `voxloom` CLI invocations and
   `voxloom tick`. Check that `pgrep -f voxloom` prints nothing.
2. Copy the registry (`registry.sqlite` with `-wal`/`-shm`) and each workspace
   database for safekeeping.
3. Start the new binary; the registry migrates at startup and each workspace on
   first open. Historical Dream entries become `legacy_auto`; other active rows
   become `confirmed` with an unknown confirmer; rejected rows get tombstones.
   The migration audit (counts only) is the `migration.workspace_v21` event.
   Registry 48 (M3) only adds the steward table; it changes no workspace row,
   `legacy_auto` included. Dream segments planned by an older binary keep the
   messages they were planned with; later segments also contain sent events.
   Dream output prepared by an older binary has no source numbers and is
   dropped when it is committed.
   Registry 49 (M4) marks every existing Runtime session and in-flight
   admission as pre-M4 (`legacy`). Right after the migration, before any
   service or `voxloom tick` job runs, every pre-M4 foreground session is
   invalidated in one registry step that also writes the completion marker
   `m4_pre_session_invalidation_v1`. The next message in each conversation
   starts a new Runtime session (continuity breaks once). If that step fails,
   precise session reuse stays off, pre-M4 sessions are still never reused,
   the Dream scheduler retries on each tick, and `voxloom doctor` reports the
   missing marker. A message that was in flight during the upgrade finishes
   its accepted run, or is submitted once in a new session. Workspace 22 only
   adds the injection tables.
   Registry 50 (M5) adds `installations.memory_prompts` (every existing
   installation stays `immediate`), `memory_model_id` on Agents and their
   revisions (empty: the Agent's model), and a reply column on the outbound
   queue, and rebuilds the announcement tables to allow the digest origin and
   the `digest_cancelled` / `redacted` events; every existing announcement and
   event is copied unchanged. Workspace 23 adds `memory_actions`,
   `memory_digests` and `memory_digest_revisions`; no existing row changes.
   Registry 51 (M6) only adds `host_capability_grants`. Runs admitted before
   the upgrade have no grant and never see `group_memory`.
   Workspace 24 adds `dynamic_candidates.confirmed_role` (the confirmer's role
   frozen at confirmation; existing rows stay empty and count as
   steward-confirmed) and `coding_tasks.binding_epoch` (the binding epoch at
   task admission; tasks admitted earlier fall back to their source turn's
   admission, and without one get no `group_memory` tool).

Older binaries refuse the migrated registry (`unsupported registry schema
version`). Rolling back means stopping the new binary and restoring the backup
from step 2, which loses everything written since the upgrade.

**Do not roll back from a backup after any forget.** The backup still holds the
forgotten text; restoring it would bring the content back. Once an installation
has been forgotten from, the only supported direction is forward. Delete the
upgrade backup when it is no longer needed, since it is a copy forgetting cannot
reach.

## Automatic observations and retrieval

Facts sedimented automatically become unconfirmed observations (`tier: observation`, or legacy `legacy_auto`). They are stored, active, and inspectable through the memory commands and Dream, but they are injected into `MEMORY_RETRIEVAL` only when `memory-observation-retrieval` is listed in `VOXLOOM_FEATURES`. The default is off, pending the product decision on automatic observation injection (design §0.2).
