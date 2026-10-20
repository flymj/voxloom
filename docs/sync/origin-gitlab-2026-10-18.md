# Origin ↔ GitLab reconciliation baseline, 2026-10-18

This integration changes and publishes Origin only. GitLab was fetched for comparison; no GitLab branch, tag, deployment or credential was changed.

## Snapshots and scope

- Origin input: `bb99fa1bfd8e2dd32cf56d1772524d2001ab5116`.
- GitLab input (`alibaba/master`): `05846b065b8729f04b4d71307842c3333aa6059c`.
- Shared historical ancestor found during inspection: `cf02b126120601358bd935aa2963aee455570120`. The branches have long diverged; their trees are not equivalent.
- Requested GitLab feature: `0fddf6893703cabbe704665b38442ec2bfe1ac84`, merged by `05846b06`.
- Related GitLab classifier fix: `3f9a3385`. Origin retired that classifier in `56eafab5fce5dfea6d09f91afbce62c1460970c5` (R6-2). Its purpose is preserved by identity-independent shared-only routing; its obsolete prompt implementation is deliberately not reintroduced.

This is a semantic port plus a two-sided SHA checkpoint, following the repository’s independently published-history rule. The baseline commit stays on the Origin line and does not attach the private GitLab history as a second parent. It establishes a durable **comparison baseline**, not a new Git merge-base. It does **not** assert byte-for-byte parity or that every old GitLab patch was freshly replayed.

Origin's newer unified shareSource, sharing confirmation levels, source-account execution, source withdrawal, single live group card, informative progress, model refresh, general Agent and optional-feature architecture remain authoritative. Retired intent classification, legacy parallel group editors, repository bindings and old personal delivery defaults are not restored. Generated assets are rebuilt from the retained source, never copied from GitLab.

## Adapted shared-only contract

GitLab `mcp_shared_only` becomes an opt-in `shareSource.sharedOnly: true` in Origin's existing single sharing configuration. The legacy API/CLI still accepts `mode=mcp_shared_only` and reads that same derived mode. No second configuration writer or database column is introduced.

In Console → 会话 → 群共享, choose **群消息仅使用共享 MCP 能力**. This option is for MCP sharing; groups sharing plugins retain their current account-execution behavior. No production group is silently switched by deployment.

- Opted-in group messages use the shared run for every sender. They do not inspect a member's personal capability catalog, create a personal task, or revive a pending personal question.
- Available shared MCP tools and their existing authorization, confirmation and revocation rules remain effective. This routing choice grants no additional credentials or tools.
- Insufficient scope is explained in the original group, with the missing capability or authorization. There is no silent personal-account fallback, private delivery or registration demand.
- Direct chats, ordinary MCP groups, account-sharing groups, mention-only admission and read-only Agents retain their behavior.
- The flag survives reload, MCP edits, source confirmation and legacy compatibility adapters. Switching only between ordinary MCP and shared-only under the same source is not a new identity authorization.

Example canonical body (with the existing expectedRevision/CAS and authorization acknowledgement when required):

```json
{"accountId":null,"sharedOnly":true,"plugins":[],"mcp":[]}
```

CLI: `installation group-sharing --mode mcp_shared_only ...`, or `installation share-source set --share-source JSON ...`. Clearing sharing withdraws the same grants; use the current revision.

The GitLab suggestion to redirect personal-scope questions to a direct chat is adapted to Origin’s explicit product rule: explain the missing authorization in the original group, with no automatic private delivery or personal-account fallback.

## Verification environment

The real offline personal-KB integration uses an explicitly selected trusted local KnowLoom source and interpreter. It does not install dependencies, use production credentials, or start the production KnowLoom service:

```bash
VOXLOOM_TEST_KNOWLOOM_SOURCE=/Users/flymj/workspace/code-base/fly-family/knowloom \
VOXLOOM_TEST_PYTHON=/Users/flymj/py312/bin/python \
bun test
bun run typecheck
bun run console:check
bun run compile
bun run smoke:compiled
bun run compile:all
```

KnowLoom source used here: `51e5c99478d1c7d41ca037c1c81904350a69fa3c`. Linux namespace tests and optional external qualifications may remain explicitly skipped on macOS; report skips and TODOs separately from passes.

## Subsequent synchronization

The machine-readable companion `origin-gitlab-baseline.json` pins both input snapshots and the semantic-port commit. The first commit adding that file is the Origin comparison anchor (`git log --diff-filter=A --format=%H -- docs/sync/origin-gitlab-baseline.json`). Future GitLab-to-Origin **incremental reviews** start after `05846b06`, using an explicit source-side diff or cherry-pick, rather than blindly merging or replaying the old independently published history.

1. Fetch the intended remote explicitly and inspect commits/diffs since the pinned input. Re-check whether source architecture has been retired or replaced.
2. Keep Origin's current product tree as the integration target; port required semantics with regression tests and record source SHAs and conflict decisions.
3. Check both routing and shared identity boundaries, regenerate bundles, run the relevant full suite and compiled smoke, then publish with an explicit refspec.
4. The first reverse reconciliation must compare the recorded GitLab snapshot with the Origin anchor and review Origin’s retained architectural differences; this checkpoint does not mean GitLab already has those changes. Subsequent increments can use both recorded checkpoints after each successful port. A future Origin-to-GitLab integration requires its own authorization, review and deployment decision. This request grants no GitLab write or reverse merge.

The user's explicit Origin-only instruction overrides dual-publish for this request. The independently published-history rule is retained: no raw history merge or GitLab root cherry-pick. Do not infer permission to push GitLab.
