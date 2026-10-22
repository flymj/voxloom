# Knowledge Q&A context repair

Goal: preserve the Agent's subject expertise in General Agent execution, distinguish host facts from the user's environment, and provide public group Q&A without sharing private sessions.

## Changes

- [x] Runtime General Agent uses a product-neutral system prompt; coding prompt families retain their established identities.
- [x] VoxLoom awareness and its builtin product guide distinguish the host from the product being discussed. Generic host awareness preserves the subject and requires explicit environment diagnostics before inspecting server configuration. No extra knowledge-answering policy is injected based on KB bindings. Capability and user-workflow coverage belong to KnowLoom’s source-generation skill.
- [x] Public group context is frozen at admission. It contains bounded original group questions and only actual publicly delivered reply text, scoped by connection, installation, host account, conversation and Agent revision. Private tool output, protected knowledge, unsent results and status-only cards do not become public answers. Private execution sessions and the original request remain unchanged.
- [x] Specify the KnowLoom query contract: multiple KBs require deep/research; answer/fast are single-KB modes. Preserve single-KB answer forwarding.
- [x] Scoped regression tests, both repositories' typechecks and Linux compilation.
- [ ] Complete successful live-model validation of all four real questions. Earlier replays exposed upstream aborts/timeouts and the missing multi-KB mode guidance; these are not quality passes.
- [ ] Production rollout after candidate validation. No production service or settings have been changed.

## Candidate provenance

Development integration: VoxLoom 5192a478 and Runtime cfb52389, isolated worktrees under knowledge-qa-context.
Production candidate: VoxLoom 2284115c and Runtime 68081d75, isolated worktrees under knowledge-qa-prod. This excludes unrelated Group-sharing/Gerrit features and the Runtime version update.

The implementation has no routing conditions for the reported group, the product name, or the sender. Product names and opaque KB IDs appear only in real-question replay fixtures. Replay executes only allowlisted knowledge reads and never sends group messages.

## Generation-layer correction

User-facing capability coverage is implemented in KnowLoom’s canonical `knowloom-from-code` skill, including bootstrap, refresh and publication checks. Removed the special knowledge-answering instruction block from VoxLoom. The manually prepared Aerie guide is a regression candidate only and has not been published. Previous prompt-replay results predate this removal and do not validate the revised candidate.

## Latest-code release candidate

Release requested on 2026-10-22: build from latest VoxLoom 5192a478 and Runtime cfb52389 plus this repair, rather than the earlier production-baseline candidate. Scoped VoxLoom verification: 294 tests passed; Runtime neutral/golden verification: 8 tests passed, typecheck passed. The wider Runtime governed suite still has the previously reproduced baseline D17 failure (48 pass, 1 fail). Exploratory replay programs were preserved outside the release tree; no group-specific fixture or answering instruction is shipped. Online model quality and knowledge regeneration remain distinct from deployment health.
