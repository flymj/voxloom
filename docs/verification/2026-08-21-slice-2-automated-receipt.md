# Slice 2 automated verification receipt

**Recorded:** 2026-08-21

## Exact implementation identity

- VoxLoom code revision: `5066e5269cc082ae87c15789d2813acc32a29e80`
- Flyclaw TypeScript Runtime revision:
  `9df24f7e8c3f3f6462da515c1bce0992443c2965`
- Compiled executable SHA-256:
  `e7d0fbdc416335028401055dcc30468a84f8a2e4d58f1ffa5afc5cc1de6ddb26`
- Binary mode: one Bun-compiled executable with in-process TypeScript Runtime

The compiled doctor embedded the exact VoxLoom and Runtime revisions with both
dirty flags false. The Runtime revision remains a local, unpushed feature
revision; this receipt cannot be reproduced by CI until that exact dependency
is made available or landed with equivalent remote-parity proof.

## Automated gates

```text
bun test
96 passed, 0 failed, 434 expectations, 13 files

bun run typecheck
passed

bun run compile
passed

bun run smoke:compiled
passed
process-tree samples: 42
forbidden Python/sidecar descendants: 0
persistent descendants: 0

git diff --check
passed
```

The compiled deep fixture additionally reported:

- `isolatedStaticKnowledge=passed`
- `messageRetention=passed`
- `exactExpiry=passed`
- `directIsolation=passed`
- `runtimeMode=in_process`

It proved two direct installations had separate physical workspace databases;
only one could retrieve its imported segment; both retained one inbound and
one canonical assistant message; expiry at exactly 30 days removed only the
selected workspace's messages; and all knowledge retrieval ran in TypeScript
without Python or a sidecar.

## Import and retrieval boundaries

Automated tests prove release-v2 manifest and exact inventory validation,
SHA-256 verification before and after copy, build-ID matching, symlink refusal,
bounded segments, staging rollback, idempotent re-import, deterministic lexical
ranking, stable citations, evidence budgets, inactive-revision filtering, and
no cross-workspace fallback.

Knowledge text is injected only as explicitly untrusted reference material. A
poisoned segment cannot change the selected Agent, Runtime session/workspace
fields, instruction revision, message, or tool authority.

## External acceptance boundary

The following checks are **NOT RUN**:

- real DingTalk card-template import and publication;
- real organization-specific 👀 emotion-ID configuration;
- visible reaction add/remove and one-card streaming in DingTalk;
- a real direct or mentioned-group answer grounded in imported knowledge;
- callback replay and real process restart on the tenant;
- the original two-real-group routing and reconnect observations; and
- passive non-mention group accumulation (provider delivery is not assumed).

No merge or push was performed.
