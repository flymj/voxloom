# VoxLoom Slice 1.1 automated verification receipt

**Date:** 2026-08-21

**Status:** Automated implementation gate passed. Real DingTalk acceptance is
**NOT RUN**, so Slice 1.1 is not reported complete.

## Evidence target

- VoxLoom code revision:
  `e263b791812c9a5a46ea6a350a4942e74d37b92d`
- TypeScript Flyclaw Runtime revision:
  `9df24f7e8c3f3f6462da515c1bce0992443c2965`
- Compiled executable SHA-256:
  `e528c77c4b3becc80efe54336162916fd535e94cdfe9d2c24abd79200054edb5`
- Bun: `1.3.14`
- `dingtalk-stream`: `2.1.7-beta.1`
- `@alicloud/dingtalk`: `2.2.46`

The compiled deep doctor reported both source revisions above with
`voxloomSourceDirty=false` and `runtimeSourceDirty=false`. This receipt is a
documentation child of the evidenced VoxLoom code revision; its own commit is
not the binary input revision.

## Dependency and provenance gate

A dependency-empty install resolved `@aerie/agent-core` from the declared
relative sibling source and completed with the frozen lockfile. The build then:

1. resolved the declared `file:` source to the Runtime Git worktree;
2. inventoried every Git-tracked file under `agent-core`;
3. compared every Git-tracked source file byte-for-byte with its installed
   package counterpart;
4. embedded the Git revision and dirty state of that same source; and
5. rejected the build on any source/install mismatch.

The clean install, strict TypeScript check, and compiled build all passed with
Runtime revision `9df24f7...`.

The Runtime revision is currently on a local feature branch and has not been
merged or pushed. Publication was not authorized. A CI or consumer checkout
must not claim this evidence unless the exact Runtime revision is present at
the declared sibling dependency or is subsequently landed with equivalent
remote-parity proof.

## VoxLoom verification

From the evidenced VoxLoom code revision:

```text
bun test
71 passed, 0 failed, 320 expectations, 9 files

bun run typecheck
passed

bun run compile
passed; one Bun executable produced

bun run smoke:compiled
passed
process-tree samples: 43
forbidden Python/sidecar descendants: 0
persistent descendants: 0

git diff --check
passed
```

The source-free compiled smoke proved:

- one in-process TypeScript Runtime;
- direct first-message auto-binding to the connection default Agent;
- distinct installation, workspace, and Runtime session identities for two
  direct conversations;
- presentation-safe public Runtime output projection;
- one logical card stream per accepted message;
- final card content equal to the canonical Runtime result;
- reaction removal failure remains durably retryable without a second Runtime
  run or second card;
- an interrupted final update resumes from the same card identity; and
- two separate compiled-process invocations seed and resume the same durable
  reply state without invoking Runtime; this proves cross-process
  reconciliation, not first-process Runtime execution.

The normal deep doctor no longer labels an in-process second Dispatcher as a
process restart. It reports `restartSeededDurableRunRecovery=not_run`; only the
separate prepare/resume executable invocations exercise the seeded durable-run
reconciliation. That fixture is not labeled as proof that the first process
executed Runtime.

## Runtime verification

From Runtime revision `9df24f7...`:

```text
bun test --max-concurrency=4
1355 passed, 0 failed, 6459 expectations, 109 files

bun run typecheck
passed

AERIE_ROOT=/Users/flymj/workspace/fly-group/aerie bun run verify:contracts
16/16 intent capabilities
31/31 RPC methods
passed
```

The full Runtime suite used its isolated Python development environment for
historical parity fixtures and canonical JSON/golden checks. That Python is a
test oracle only. It is not imported, bundled, or started by VoxLoom; the
compiled-process tree gate observed no Python or sidecar process.

## Provider request hardening

Automated tests additionally prove:

- the provider-neutral `👀` lifecycle maps to DingTalk's text-emotion request
  shape rather than treating the Unicode glyph as a default emotion catalog
  name;
- the organization-specific emotion and background IDs are explicit
  connection configuration and no sample ID is hard-coded;
- reply and recall use the same message, conversation, robot, and text-emotion
  identity;
- an empty DingTalk `deliverResults` array fails closed and cannot cause early
  reaction removal; and
- access tokens, ClientSecret values, WebSocket URLs, provider identifiers, raw
  message content, and Runtime answers are absent from the live receipt schema.

These are request-shape and state-machine facts. They are not proof that the
current DingTalk tenant renders the desired reaction or card.

## External acceptance boundary

The following required checks are **NOT RUN**:

- import and publish the bundled AI card template in the DingTalk card console;
- configure the resulting real template ID;
- receive a real direct message through Stream;
- visibly observe `👀` appear and disappear after first card content;
- visibly observe incremental updates in one card;
- compare the real final card with the persisted canonical Runtime result;
- replay the same real callback and prove no second visible reply;
- restart the real service and reply again in the same direct conversation;
- run the original Slice 1 two-real-group binding/routing gate; and
- run the original live network reconnect observation.

The blocker is external operator state: the DingTalk developer/card console
requires an administrator login, card import/publication, and operator-visible
message observations. Follow `docs/verification/live-dingtalk-gate.md` after
login. The live runner writes a redacted owner-only JSON receipt under
`docs/verification/`; a failed or partial run remains failed/partial and must
not be promoted to acceptance.

## Conclusion

Slice 1.1 implementation and automated evidence are ready for continued local
development. Slice 1.1 product acceptance remains open until a tracked real
DingTalk receipt passes, and merge/publication remains separately unauthorized.
