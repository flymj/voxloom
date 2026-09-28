# Group memory: lifecycle, forgetting and upgrade

This page covers what an operator can do with an installation's memory entries
after the M2 and M3 upgrades (plan `docs/superpowers/plans/2026-09-27-installation-experience-group-memory.md`,
version 2.10.2, sections M2 and M3). Every memory write goes through one lifecycle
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
| Observer, `沉淀一下`, 5-turn proposal, 👍 | pending | any human → `retrieval`; a steward or the operator may choose `profile` | as chosen, default `retrieval` |
| `记住：…` from a steward (or the operator) | active at once | — | `profile` |
| `记住：…` from an ordinary member | pending | stewards and the operator only | default `profile` |
| `记住：…` that might be about a person | pending, even from a steward | stewards and the operator only | default `profile` |
| `记住：` about the sender (`我…`) or another person (`他在看病`) | not stored | — | — |
| Dream fact from several members | observation (active, expires) | a steward or the operator may promote it | default `retrieval` |
| Dream fact whose members are all one person | pending ("可能是个人信息") | stewards and the operator only | `retrieval` only |
| Dream convention | pending | stewards and the operator only | default `profile` |
| Migrated `legacy_auto` rows | active, never modified by Dream | a steward or the operator may promote them | default `retrieval` |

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
| `撤销记忆 CODE` | stewards; the proposer or confirmer of an entry an ordinary member confirmed | Retires it. Ordinary members cannot retire entries a steward or the operator confirmed, observations or `legacy_auto` rows. |
| `恢复记忆 CODE` | rejected: any human; retired/superseded: as for retire | Restores it. Forgotten entries cannot be restored. |
| `设置我的回复语言 中文/英文`, `记住：我要英文回复` | the member themself | Stores a member setting. Other members can infer it from the reply language. |
| `记住：<群里的事>` | any human | Stores a group entry, see "Who confirms what". |
| `清除我的设置` | the member themself | Deletes that member's settings. |

`记住：` followed by something personal (`记住：我……`, `记住：他最近在看病`) is not
stored; only reply language can be kept per member. Group rooms never store member-scoped or
`preference` entries from any source.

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
```

`edit` on an active entry bumps its revision, stamps `content_revised_at` and
tombstones the old text, so Dream cannot bring it back. `edit` on a pending
entry keeps the previous behavior.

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
command. The command runs right away and is retried hourly; commands that keep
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

## Upgrading to workspace schema 22 / registry schema 49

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

Older binaries refuse the migrated registry (`unsupported registry schema
version`). Rolling back means stopping the new binary and restoring the backup
from step 2, which loses everything written since the upgrade.

**Do not roll back from a backup after any forget.** The backup still holds the
forgotten text; restoring it would bring the content back. Once an installation
has been forgotten from, the only supported direction is forward. Delete the
upgrade backup when it is no longer needed, since it is a copy forgetting cannot
reach.
