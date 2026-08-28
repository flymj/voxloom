# Coding task admission and execution modes live DingTalk receipt

**Date:** 2026-08-28

**Status:** NOT RUN

No real DingTalk provider operation was authorized or executed during this
implementation. In particular, this revision has not yet produced live
evidence for:

- a knowledge question answered immediately in the current conversation;
- a background acknowledgement containing intention and preliminary steps;
- another same-group answer completing while the coding task remains active;
- a terminal group summary attributed to the originator;
- an originator-direct result containing a real commit or pull-request
  reference and verification outcome; or
- callback replay and reconnect without duplicate acknowledgement or result.

The interactive runner is prepared as `voxloom.dingtalk-live.v4` in
`scripts/live-dingtalk-gate.ts`. It fails closed unless the operator explicitly
sets `VOXLOOM_LIVE_GATE_AUTHORIZED=yes`, supplies protected DingTalk and Runtime
configuration, selects a disposable coding repository, and provides a precise
write request through `VOXLOOM_LIVE_CODING_REQUEST`.

When run, the owner-only JSON receipt retains hashes, booleans, observations,
and counters rather than raw credentials, conversation IDs, task content, or
answers. A real commit SHA or PR URL is checked against the terminal task result
and only its SHA-256 is retained. Follow `docs/verification/live-dingtalk-gate.md`.
Skipping an operator observation or any automated assertion keeps the live gate
failed; it cannot be promoted to PASS from automated evidence.
