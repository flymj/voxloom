# VoxLoom Slice 1 Automated Receipt

Date: 2026-08-21 (Asia/Shanghai)

## Frozen identities

- VoxLoom implementation SHA: `c462ce712456141db45161066fbb1118849d9854`
- Flyclaw Runtime source SHA: `855a9de284c8c07e850a8a0fb6cdbe96ddc50d72`
- Bun: `1.3.14`
- `dingtalk-stream`: `2.1.7-beta.1`
- `@alicloud/dingtalk`: `2.2.46`
- Compiled binary: `dist/voxloom` (macOS arm64, `84,531,938` bytes)
- Binary SHA-256: `9a7714bad3534079f098f2f602e490c93b4d471ab727ffd60d7b71d61a1a93b7`

The VoxLoom implementation SHA is the immutable code baseline verified before
this receipt-only commit. The compiled binary reports that exact VoxLoom SHA,
the Runtime SHA above, and `voxloomSourceDirty=false` /
`runtimeSourceDirty=false` through `BUILD_INFO`.

## Automated evidence

Command:

```bash
bun install --frozen-lockfile && bun run verify
```

Result: PASS.

- Frozen dependency install: PASS.
- Tests: `45 pass`, `0 fail`, `149 expect()` calls across 7 files.
- TypeScript strict check (`tsc --noEmit`): PASS.
- Bun compile: PASS; 768 bundled modules produced one `dist/voxloom` executable.
- Compiled smoke from an empty working directory: PASS.
- Compiled smoke observed `binaryMode=compiled`, `runtimeMode=in_process`,
  `runtimePack=ready`, and `deepVerticalLoop=passed`.
- The compiled smoke sampled the executable's process tree 33 times. It saw
  no forbidden Python process and no persistent descendant/sidecar; this is
  observed evidence, not a hard-coded application report.
- Deep loop used the real in-process TypeScript Runtime and proved two group
  installations produced two distinct Runtime sessions and replies.
- Duplicate callback coverage traversed DingTalk normalization, durable inbox
  acceptance, and ACK twice for one `msgId`; one inbox remained and the
  durable `inbox.duplicate_delivery` evidence counter increased.
- Outbound retries preserve one persisted Runtime result and defer without
  consuming attempts while a channel is unavailable. DingTalk external
  delivery is explicitly at-least-once because the proactive API has no
  documented idempotency key.
- Concurrent credential updates are serialized with PID+nonce lock ownership;
  a live old owner is not reaped, and only the matching owner releases a lock.

Boundary scans:

- Runtime request boundary: PASS. No Agent ID, connection ID, conversation ID,
  DingTalk ClientSecret, or session webhook field occurs under `src/runtime`.
- DingTalk SDK boundary: PASS. `dingtalk-stream`, `@alicloud/dingtalk`, and
  `DWClient` imports remain under `src/channels/dingtalk/`.
- Secret/receipt scan: PASS. No real credential, access token, WebSocket URL,
  session webhook URL, or live JSON receipt is present. Synthetic test fixture
  values and explanatory field names remain intentionally versioned.

## Conclusions and limits

- Automated gate: **PASS** with the exact evidence above.
- Live DingTalk gate: **NOT RUN**. No credentialed
  `voxloom.dingtalk-live.v1` receipt exists yet.
- Slice 1 completion: **NOT CLAIMED** until the live gate passes.
- Passive non-mention observation: **UNPROVEN**. It remains observational and
  does not block Slice 1 because DingTalk may not deliver passive group traffic
  to the robot.
- Publication: **local commits only**. VoxLoom baseline `c462ce7` and Runtime
  fix `855a9de` have not been pushed, merged, tagged, or released. Runtime
  `master` is locally one commit ahead of `origin/master`; VoxLoom must not be
  merged in a remote environment until that Runtime fix is landed or otherwise
  made reproducibly available.

The interactive live runner is available as `bun run gate:live`; it fails
closed when any required protected environment variable or Runtime
configuration document is absent and writes only a redacted owner-only
receipt when actually executed.
