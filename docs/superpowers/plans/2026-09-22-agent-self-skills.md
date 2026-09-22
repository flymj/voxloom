# Agent Skill Self-management Implementation Plan

> **For agentic workers:** Use subagent-driven-development for the independent provider, manager and source tasks.

**Goal:** Agents know their own Skill location and can install/select their own packages through real tools.

**Architecture:** A host-only frozen Run binding invokes a typed in-process port through Runtime's existing journalled control-tool service. VoxLoom owns packages, Agent revisions and durable mutation identity.

**Tech Stack:** TypeScript, Bun, SQLite, existing Flyclaw Runtime and Git.

## Constraints

Preserve previous Skills/multi-repository changes and unrelated original checkouts.
No publication/deployment, new shell grants, tool-free Chat changes, or scheduling.
Keep immutable current-Run selections and per-Agent/account ownership.

## Tasks

- [x] Runtime: failing tool/admission/replay tests; typed port and host-only dispatch binding; durable identity, control schemas, child exclusion; targeted Runtime gates.
- [x] Vox manager: failing ownership/selection/replay tests; info/list/install/enable service; safe directories, durable mutation receipts and CAS revisions.
- [x] Source resolver: failing export/source-boundary tests; local and Git resolution, bounded cancellation, exact commit evidence and cleanup.
- [x] Host: real model-tool regression first; wire manager/port, self-knowledge instructions and Run binding; preserve lookup/question replay identity.
- [x] Verify combined behavior and existing regressions; independent review; full clean paired verify, operator docs and receipt.

Final evidence: [verification receipt](../../verification/2026-09-22-agent-self-skills-receipt.md).
