# VoxLoom dynamic conversation knowledge design

**Date:** 2026-08-21

**Status:** Approved direction for Slice 3

## Purpose

Each installation may turn resolved conversation turns into editable dynamic
knowledge. This is not a formal approval workflow: VoxLoom prepares a candidate
and asks for a short, polite, explicit confirmation before activation.

## Interaction

- Completed question/answer pairs remain ordinary 30-day conversation history.
- After five completed turns, or when a user says `沉淀一下`, VoxLoom creates a
  pending candidate from the most recent resolved pair.
- `沉淀一下` returns a concise preview and asks whether to confirm.
- `确认沉淀` activates the newest pending candidate immediately.
- `先不要沉淀` rejects it without deleting the source conversation history.
- Operators may edit a pending candidate with a revision check, then confirm it.
- Confirmation and rejection are control intents and do not run the Agent.

## Isolation and authority

Candidates, active dynamic entries, source receipt identities, revisions, and
lexical terms live only in the installation workspace database. Active entries
participate in the same bounded TypeScript retriever as static releases. They
remain untrusted reference data and cannot alter Agent or Runtime authority.

No Python, KnowLoom process, global dynamic store, or cross-workspace fallback
is introduced. KnowLoom may later curate/export these entries offline, but it
is not on the live activation path.

## Recovery

Candidate creation is idempotent on the source Runtime run. Edit, confirm, and
reject use optimistic revisions. Duplicate confirmation returns the existing
active state without a second entry. A crash before confirmation leaves a
pending candidate; a crash after the activation transaction leaves an active,
indexed entry.

## Acceptance

- one installation can propose, edit, confirm, retrieve, and reject entries;
- another installation cannot list or retrieve them;
- threshold accumulation creates pending, never silently active, knowledge;
- control messages do not invoke Runtime;
- callback replay creates one candidate;
- all single-binary and process-tree gates remain Python-free; and
- real DingTalk confirmation behavior stays NOT RUN until visibly exercised.
