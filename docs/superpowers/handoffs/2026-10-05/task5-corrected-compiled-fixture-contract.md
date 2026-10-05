# Proposed corrected compiled fixture contract — draft only

**Disposition:** eligible for a separate, bounded root authorization after the changed source gate succeeds and its final source is stopped/reviewed. This document authorizes no build execution, smoke, worker launch, retry or source edit. The previous failed compiled gate remains failed/phase unknown; neither later provenance metadata nor a future passing run establishes its cause. `/private/tmp/task5-compiled-parent-staging-clarification.md` remains binding.

## Exact ownership and artifact

Only the existing `voxloom/tests/personal-runtime-worker-entry.test.ts` may implement this correction. Use its frozen FIX1 version as the starting fixture, not the active writer's evolving source. The later compile must consume the subsequently stopped, root-approved final source; do not compile today's frozen older producer and label it final.

Compile actual `src/main.ts` with the actual native supervision, fixed launcher, consumer and isolation unchanged. The sole compile plugin replacement is the exact project `src/cli.ts` path, supplying the closed parent observer. Replace the broad `/cli.ts$/` match with exact normalized path equality so an unrelated dependency CLI cannot be replaced. No main/role/worker/native/profile/FFI module substitution, builtin-module shim, loader redirect or source-root fallback. Report this ordinary-CLI instrumentation explicitly: it is a compiled qualification fixture, not the shipped CLI binary.

Stamp `VOXLOOM_BINARY_MODE="compiled"`, the real package version, real Vox/Runtime revisions and truthful dirty states. Every provenance command must succeed; failure is not `dirty=false`. Root must capture all relevant tracked AND new source/package files and their SHA-256 values, including the exact generated observer content and installed Runtime correspondence. Capture before/after build equality; Git revision alone and the shipped tracked-file package check do not identify new files. Do not mutate the installation or override package resolution to make the build succeed.

## Final-byte preparation, before any artifact launch

Use the unchanged exports of `scripts/binary-paths.ts` to reproduce the shipped post-build transformation from `scripts/build.ts`: collect the actual project spelling and canonical project root, Runtime root/package and installed package path; neutralize those embedded private paths without changing byte lengths; require `embeddedBinaryPaths(...)` to report none remaining. Include any additional fixture-only absolute build-source path that was actually embedded and record the exact list/replacement count. Do not modify either build script.

Write the neutralized artifact, retain executable mode 0755, relocate it to the unique fixture location outside the build checkout, and finish ALL binary-byte transformations before signing. Require Mach-O on this macOS gate. Run final ad hoc `/usr/bin/codesign --force --sign - <relocated-file>`, followed by `/usr/bin/codesign --verify --strict --verbose=2 <relocated-file>`; capture completed exits and diagnostics. Any failure stops before smoke. Ad hoc signature validity proves neither developer identity nor immutable installation qualification.

Compute the authoritative binary SHA-256 only AFTER relocation and successful final signing/verification. Pin file identity and SHA for the smoke and fresh gate, check them again between/after stages, and never rewrite/resign/replace the artifact between stages. Keep full source/package provenance and fixture instrumentation separate from this final binary hash.

## ONE ordinary fixture smoke, before native preparation

The replaced ordinary CLI must explicitly support exactly `--help`: return a fixed finite help string and success before importing/constructing the launcher, reserving/preparing a native owner, opening control storage, or installing a driver. Keep launcher import inside the later gate branch so the smoke does not depend on its eager parent machinery. Actual main still handles reserved roles first and dispatches ordinary CLI unchanged. No reserved diagnostic role or worker protocol command is added.

The fixture CLI recognizes only `--help` and its existing exact one-root-argument qualification form; malformed ordinary arguments fail closed. The help text identifies this as a qualification fixture. This is an ordinary entry of the replaced fixture CLI, not evidence that shipped product help works.

Proposed explicit smoke observation bound: **30,000 ms**, starting at this one owner-process launch. This is a separately authorized pre-preparation setup bound, not a change to the native 5000 ms startup. Launch only the final relocated artifact; use unrelated cwd, fixed synthetic hostile ambient environment, null stdin and bounded captured diagnostics. Require exact help stdout, expected empty stderr, unforced normal exit 0 AND the exact child's close event. Assert no fixture native preparation/result files exist and no launcher path was entered. Timeout, missing output, wrong exit/signature/hash or incomplete close stops the sequence; the fresh gate MUST NOT run. No second smoke, warmup loop, alternate flags or cache/security-policy manipulation.

## Parent-only actual-child observation

The frozen fixture's dynamic `import("bun:test")` and `spyOn(cp,"spawn")` have no demonstrated compiled runtime availability. Source-test success cannot establish that builtins/test exports or interception of a previously imported named `spawn` work in a standalone executable. Do not make successful import alone sufficient, and do not count missing capture as worker success.

**Preferred proposed replacement:** a test-only reversible wrapper around `node:child_process`'s actual `ChildProcess.prototype.spawn` method, installed solely by the ordinary parent observer around the synchronous `host.start(launch)` call. This avoids a bundled `bun:test` dependency and the need to rewrite an ESM namespace or rebind Runtime's named `spawn` import. It is an observation hook, not a new production API.

The wrapper must preserve the exact original descriptor, receiver, arguments, return value and thrown error. It calls the original method exactly once, does not alter command/stdio/env/cwd/options, and records only that exact `this` ChildProcess and completion events. Attach the close observer before delegating so fast closure is not missed; validate real ChildProcess identity and a positive PID after delegation. Arm capture only for the one synchronous original start, require exactly one captured original process, then restore the original prototype descriptor in `finally` on both success and failure. No wrapper may persist into unrelated fixture operations; bootstrap/guardian/consumer execute independent process images with unchanged production modules.

This hook is itself **unverified on the target Bun compiled implementation**: the prototype method may be absent/nonreplaceable or the implementation may bypass it. Check descriptor/method support and installability before creating/preparing the native owner; refuse without launch if unavailable. The actual gate must prove exactly one original capture; if it misses after start, use only the retained original owner for cleanup and fail. Do not fall back to another interception technique, another launch, a guessed PID or parent/EOF facts. The root must explicitly authorize this precise observation hook. If it is not authorized, retaining `bun:test` is possible only as a separately declared unverified observer dependency with the same fail-closed/no-retry rule; it is not a proven fallback.

## ONE fresh same-artifact actual compiled gate

Only after the smoke has completed successfully and the artifact identity/hash is unchanged, launch one fresh observer-parent process from unrelated cwd with the required synthetic ambient variables. This is evidence after one ordinary execution of the same artifact, not a pristine first-launch measurement.

Preserve the frozen gate's separate **5000 ms earliest-parent-fact** check and **19000 ms outer parent observation** bound; neither is the native worker's timer. Publish phase facts atomically after their files are fully written/closed. First parent entry is not readiness. Complete observer setup before preparation. Set the original absolute deadline immediately before prepare (the existing 10-second fixture deadline), retain the same launch/endpoint, and invoke original synchronous start once. There is no reset or pause after prepare and no setup/installation work inside the original start boundary.

The native bootstrap/consumer retain their unchanged **5000 ms startup, 300 ms grace, original absolute plus continuous cutoff, and <=15-minute maximum**. The observer must not introduce a replacement native clock, qualified flag, consumer selector or a timeout override. Existing bounded receipt-cleanup observation does not extend worker lifetime. If the outer fixture bound expires while closure is unresolved, report failure/unknown ownership; do not turn incomplete cleanup into success or delete retained allocations.

Required success order:

1. Exactly one captured original ChildProcess/PID, distinct from observer-parent PID; same preallocated opaque endpoint throughout.
2. Exact `VLW1RDY\nVLW1NA!\n` through that endpoint, then finite fragmented `VLW1END\n` writes.
3. The I3 observer records actual unforced normal worker close 0/null signal, consistent with the ChildProcess fields; no explicit cancellation occurred on the success path.
4. Only then observe terminal endpoint refusal, obtain the original positive native receipt, and require a late write to reject `IO_CLOSED`.
5. Publish separately identified worker and parent facts; require the expected success record and the exact observer-parent's unforced normal exit 0 plus close. Parent exit/output never substitutes for worker completion or the original receipt.

Cancellation is only failure/timeout cleanup through the original retained owner. Observe exact owned ChildProcess close and positive original receipt where native preparation/start occurred; absent evidence remains occupied/unknown. Fixture allocation removal requires that positive proof. Preserve diagnostic and binary evidence rather than deleting it on a failure.

## Stop rules and evidence limits

Build/provenance/neutralization/signature failure: STOP before smoke. Smoke failure: STOP before native preparation/fresh gate. Fresh gate failure before earliest fact: preserve exact parent PID, final binary SHA, phase/time/output, at most one bounded sample under the existing rule, exact owned cleanup and awaited close; cause remains unknown. Later observer/boot/END/receipt failure: preserve that exact phase and original ownership facts; stop downstream compiled scenarios. No repeated gate, observer fallback, alternate artifact, timeout growth, source/profile workaround or attribution to signing/dyld/Bun from correlation.

Even a fully passing corrected gate proves only this compiled instrumented boot composition under the stated prior-smoke condition. It does not close the rest of I4, descriptor/kernel canaries, parent-death/two-worker qualification, immutable deployment/ACL/reverse containment, provider/business acceptance, service activation or full shipped `verify`. I1 must already have its separately reviewed source evidence; I2 can receive only the exact compiled-entry evidence actually achieved. Preserve the historical failed gate and all earlier evidence limits.

**Readonly basis and STOP:** inspected only frozen `/private/tmp/task5-root-reviewed-9ewswn_h/voxloom/tests/personal-runtime-worker-entry.test.ts`, the prior staging clarification, and the allowed outside-writer `V/scripts/build.ts` and `V/scripts/binary-paths.ts`. No active writer source was inspected. No source edit, compilation, signing, artifact launch, probe, dependency/configuration change, Git command, agent or network action was performed. Only this draft contract was written.
