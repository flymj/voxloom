# Task 5 fixed worker composition — SOURCE STOP, actual-entry qualification incomplete

All six owned Vox source/test paths are stopped. This is a partial implementation with explicit unresolved entry gates, not Task 5 completion, production activation, immutable installation approval, or provider acceptance. No commits, pushes, deployment, dependency installation, Runtime edits, node_modules patches, credentials, model/effect execution, global configuration, or original-main/prototype edits occurred.

V: `/Users/flymj/.codex/worktrees/console-final-wiring/voxloom`
R (read only): `/private/tmp/voxloom-console-runtime-20261004-tjzf54ky/flyclaw-runtime`
Original full-before: `/private/tmp/task5-fixed-before-t1an0752` (root-owned 1635-file capture).

## Exact final six-path SHA256

```json
{
  "src/accounts/personal-tools/fixed-runtime-launch.ts": "d736bbceaa19847553053c7525effe97e257c307b8ba2814d1ac7371e32423fa",
  "src/accounts/personal-tools/runtime-worker.ts": "825ee176c0965a806225a01a00fd8e0b16e41e5d12ad1a918b2d5426faa54a93",
  "src/main.ts": "37ba64298b1150401eedbb9098a0ef5a1f3c944ba01258b0b27403eabb4e05eb",
  "src/accounts/personal-tools/control-store.ts": "86240e218ba8241237d96a23a724b369687090a5fac4f53b2b40ea5c3a900389",
  "tests/personal-fixed-runtime-launch.test.ts": "c4bd069067a3ea90df03b30e72b4498be9fc14279b01446fdb85a6ee1c03e2d8",
  "tests/personal-runtime-worker-entry.test.ts": "3b17e0f183daf246ff0d1166669ac3f61ab36070de7e946e034c39681a46b74e"
}
```

## Implemented scope

- `fixed-runtime-launch.ts`: trusted constructor-bound existing platform root; fixed `personal-runtime` private child; new per-prepare allocation through original runtime isolation; fixed canonical executable/source-main/worker derivation; no caller argv/env/profile/role/FD/principal/model/qualification selectors. Per-launch facade retains the exact native launch, endpoint, original once-start callback, cancellation, and positive closure receipt. No task driver is installed. Allocations are retained in production after closure.
- `control-store.ts`: only unchanged readonly root-validation extraction into `assertPersonalPlatformStorageRoot`, with `storagePath` invoking it before its byte-preserved control directory/SQLite creation. No schema or authority changes.
- `main.ts`: exact worker role/argc recognized before ordinary CLI. Consumer module is imported and fixed descriptors taken over before worker-module import. Invalid role/argc/FD takeover falls through only to safe78, never normal CLI. Worker success exits0.
- `runtime-worker.ts`: exactly16 bytes `VLW1RDY\nVLW1NA!\n`; only8-byte `VLW1END\n` terminal close frame, fragmented input supported. Malformed/oversized received frame refuses78. Binding root clarification: exact8-byte frame commits irreversible close; later frames are not accepted, but no universal detection of a delayed suffix after close is claimed. No journal, native admission, catalog, driver, model or effect is created.

## Inventory and trust limits

Source inventory is literal canonical main, worker, Runtime consumer wrapper, host, supervision roles, native transport, and Runtime package.json, plus current canonical executable. It does not grant the repository or node_modules recursively. Compiled inventory is only the relocated canonical executable. Captured file bytes and leaf identities plus ancestor identities are synchronously rechecked inside the native consumed-once start callback.

Source alias inventory is the fixed V/node_modules/@aerie/agent-core `package.json` and `src/agent-run/{process-personal-worker-consumer.ts,process-supervision-host.ts,process-supervision.ts,process-supervision-native.ts}`. Every leaf and ancestor component retains lstat dev/ino/mode/uid/gid, symlink text and expected canonical target; all are revalidated. Readonly inspection confirms all five leaf aliases are absolute symlinks to the corresponding reviewed R files. Both possible installed-relative and canonical-relative module traversal are covered by these exact fixed aliases. No installed link was mutated; the negative test changes only readlink observations and suppresses actual spawn.

The real `/opt/homebrew/Cellar` ancestor has UID501/mode0775. Root explicitly ruled that boot-only inventory may retain and detect changes to this mode; it does not claim to exclude writers. Existing code-leaf and private-storage checks remain strict. Same-UID substitution races, ACL exclusion, immutable deployment identity, reverse containment, actual provider qualification and operational task issuance remain unavailable. The source allocation root is not deletion/adoption authority and no broader root is sandbox-granted.

## RED and setup distinctions

1. Initial exact two-file write was automatically rejected as outside visible user authorization. No files/processes were created. Root supplied verbatim earlier human authorization and accepted Task5-plan scope; one reevaluation of the same command was approved. No alternative tool/path bypass was used.
2. Typed fail-closed factory stub was reached by the first test: `PERSONAL_RUNTIME_BOOT_UNAVAILABLE`,0pass1fail. `/private/tmp/task5-fixed-red.log`. The shell ended0 because its final command was cat; the underlying test's historical exit code was not separately preserved. Do not label this tool result EXIT1.
3. Initial implementation refused mode0775 code ancestor before any spawn. Root explicitly settled boot-only identity semantics; no existing isolation guard was relaxed. A subsequent genuine implementation error included directory nlink in retained identity, so creating its own fixed child invalidated parent identity; tests failed at prepare. Corrected by including nlink only for files (directory dev/ino/mode/uid/gid retained).
4. Alias drift test meaningfully failed before guard implementation: `/private/tmp/task5-alias-red.log`, EXIT1,0pass1fail,2assertions: expected zero spawn attempts, observed1. A spy prevented any actual child. After alias guard: `/private/tmp/task5-alias-green.log`, EXIT0,1pass,4assertions. This is synthetic observation fault evidence for the real guard, not installed mutation or worker qualification.
5. An early parameterized invalid-role fixture incorrectly spread one string into argv characters:3fail/exit2, ordinary CLI fallback. Corrected the test table to objects containing full argv; actual malformed/missing-FD/unknown role now exits78 without output. This fixture mistake is not product RED. One readonly test-array type error was corrected by copying the queue; final typecheck passed.

## Completed final validation

- `bun test tests/personal-fixed-runtime-launch.test.ts`: EXIT0,9pass0fail,71assertions. `/private/tmp/task5-fixed-boundaries-final.log`. Includes never-started ownership, selector rejection, live storage/child/invocation drift, existing bad mode,2 actual native-start SQLite cases, alias drift.
- `bun test tests/personal-runtime-worker-entry.test.ts -t 'closed boot grammar|actual early role'`: EXIT0,8pass0fail,24assertions,2 entry qualification tests filtered. `/private/tmp/task5-entry-independent-final.log`. Parser5 cases use explicit in-memory channels and prove no native ownership. The3 actual invalid-role subprocesses use real main.
- `bun test tests/personal-control-store.test.ts tests/personal-runtime-claims.test.ts tests/personal-control-operations.test.ts`: EXIT0,104pass0fail,1344assertions. `/private/tmp/task5-store-regressions.log`.
- Initial unchanged `bun test tests/personal-process-host.test.ts tests/personal-isolation.test.ts tests/personal-service.test.ts tests/personal-http.test.ts`: EXIT1,168pass20fail,3768assertions. `/private/tmp/task5-unchanged-regressions.log`. Nineteen isolation tests could not create their own V/tests/fixtures directory under the tool sandbox; one synthetic localhost listen was denied. These failures happened in fixture/tool context, not new worker source. All20 names appear below.
- Correctly scoped permitted rerun `bun test tests/personal-isolation.test.ts`: EXIT0,21pass0fail,169assertions. `/private/tmp/task5-isolation-permitted.log`. Existing no-fork/network tests passed for their existing fixture profile, not actual new worker-entry qualification.
- Final `bun run typecheck`: EXIT0, server and console. Final `git diff --check`: EXIT0.
- No full `bun test` or shipped `bun run verify` claim: these would repeat explicitly blocked compiled/source entry scenarios and old Task2c tests. Full release verification remains root-owned later work under the binding brief. No dependency install was run.

## Actual source and compiled entry results

### Original-profile source attempts: exactly2

First attempt failed `IO_CLOSED`; final original positive receipt asserted before root removal. Its PID/stderr were not preserved (evidence gap). Second newly parent-instrumented attempt PID43282 exited1; stderr `error: Module not found '/Users/flymj/.codex/worktrees/console-final-wiring/voxloom/src/main.ts'`, no boot bytes, original positive closure true. `/private/tmp/task5-source-entry-observation.json`. Parent spawn listeners observed outputs only; actual main/producer/profile/native handoff unchanged. No task/model/provider ran. Original-profile actual source entry is NOT qualified. Final alias guard was added after these attempts; no unchanged blocked boot was retried afterward.

### Exactly one named changed-composition compiled gate

`bun test tests/personal-runtime-worker-entry.test.ts -t 'Task5 changed fixed composition relocated compiled initial-entry gate'`: EXIT1,0pass1fail,1assertion,9filtered. `/private/tmp/task5-compiled-initial-gate.log` and `.json`.

Fixture compiles actual main/native/fixed producer/profile, substituting only ordinary cli.ts with a closed parent observer; true compiled mode and actual git revision/dirty values are stamped. Binary was relocated and launched from unrelated cwd with synthetic hostile ambient variables. SHA256 `9efc42d00d9d7848672715af88026de025b704f9d6fabb350d299dc30fce3221`, PID60671, retained fixture `/private/tmp/task5-compiled-gate-wEP2Ti/relocated-voxloom`. No earliest atomic parent fact, stdout or stderr at5000ms; one1-second sample had798 `_dyld_start+0` frames. Exact child SIGKILL and ChildProcess close awaited. No worker/native launch can be established before that first fact. Phase/cause UNKNOWN; not product RED. No downstream compiled cases or retries ran.

Root readonly codesign verification found invalid signature (code/signature modified), arm64. Raw fixture compilation omitted shipped build.ts's signing stage; this is a fixture confound and must not be equated with shipped binary acceptance. Earlier separately valid signed controls also stalled, so signing causality is unproven. The artifact predates final alias guard/terminal-comment edits and is not a compiled verification of final source. No recompile/retry was authorized.

## Finite additional diagnostics (all explicitly limited)

1. OldPID43282 narrow log query: default sandbox prevented log tool execution (exit64), approved same read-only query outside sandbox EXIT0/no matching rows under sandboxd/subsystem filter. `/private/tmp/task5-source-sandbox-log-query.json`. Root's later provider-unfiltered exactPID query found only denied logd/notification-center lookups, not a file denial. No grants were made.
2. ONE default-deny-reporting profile diagnostic: local Apple coredatad.sb showed `(deny (with report) default)`, but sandbox-exec rejected that modifier at runtime, PID86560 exit65, zero boot, original positive closure. `/private/tmp/task5-source-report-observation.json` and diagnostic `.log`. Profile diff asserted reporting modifier only, no grants. Test EXIT0 proves its instrumentation/cleanup assertions only. Its narrowly filtered log query had no rows; later root advice to omit provider filter arrived after query, so no comprehensive absence claim.
3. ONE standalone readonly resource probe under exact ORIGINALprofile: PID8463 exit0/no timeout/exact close awaited, separately original never-started native receipt true. `readFileSync(main)`1353bytes succeeds; opening V/src and listing V/src both EPERM. Only counts/errno emitted, no content/names. `/private/tmp/task5-source-read-probe.json/.log`. This is diagnostic -e substitution, not worker qualification.
4. ONE actual-source hypothesis probe with copied profile plus ONLY `(allow file-read-data (literal "<V>/src"))`: PID14340 exit78, no boot/stderr, original positive closure. Exact sole grant diff asserted. `/private/tmp/task5-source-literal-src-observation.json/.log`. Exit1/module-not-found became safe78, but it does not establish the next internal phase or sufficiency. No canonical profile was edited.
5. ONE standalone resolver/import probe under originalprofile plus that SAME literal-src diagnostic grant: PID31626 exit0/no timeout/exact standalone close awaited; original never-started receipt separately true. Both fixed package subpaths fail `ERR_MODULE_NOT_FOUND`; fixed worker import also fails; exact installed consumer alias lstat/read EPERM. Consumer was not imported because resolution failed; no consumer/worker function invoked. `/private/tmp/task5-source-resolver-probe.json/.log`. This establishes a resolver/alias access boundary, not a sufficient or approved production permission set.

All standalone probes preserve original executable, environment, cwd and5000ms bound. Their source code lives only in `/private/tmp`; fixture imports of actual V modules are not source overrides or absolute sibling-Runtime imports. No profile source, native FFI, build script or host API was modified. No recursive grant was introduced.

## SQLite / closure evidence and remaining matrix

Two cases reserve in real private parent SQLite, retain launch/endpoint before synchronous start, start the original native child, then fail by callback throw or deferred-FK COMMIT. Both assert permanent start latch, original endpoint identity, blocked second start/cancel-reservation, cleanup fence, original positive receipt, and late endpoint write refusal. An acknowledgement trigger fails once; dropping only the fixture trigger permits acknowledgement retry with the identical receipt and no second start. These ran twice during final verification (four actual-start fixture children total). Children are cancelled without waiting for boot; this is actual-start ownership integration, not task readiness or successful worker main. Source roots are removed only after positive closure. Cache-retirement/individually-held-native-observer semantics remain prerequisite Runtime test evidence, not newly re-proven by these tests.

NOT completed: actual original-profile source finite exchange; final-source relocated signed compiled exchange; worker FD4/5 original identities vs Bun-reopened numbers; replacement-env/leaked SQLite/sentinel/guardian descriptor observations; no-fork/network under the ACTUAL fixed worker; held startup/saturation/original-cutoff/parent-death matrix through actual entry; individually held closure obligations through final Vox fixture; two concurrent live empty-root workers; real two-caller/provider/task/model acceptance. Existing native/isolation tests are not substitutes. No operational issuer/driver/service activation is claimed. Service/HTTP unchanged regression passes in the initial covering run and remains unavailable/no driver.

## Self-review / handoff

The source producer and prior3 Runtime package-link paths require the root's combined9-path full-before review. Guard predicates preserve private-root/leaf constraints and original once-start boundary; alias transport identity is now retained but no immutable or ACL proof exists. Main takeover precedes worker import. Finite terminal semantics are explicit. The largest remaining issue is inability to boot with the current literal-file source inventory/profile. Any new directory/alias metadata permission or isolation source seam requires an exact root ruling before editing; no such canonical seam was added. Compiled failure remains independently open with raw-build-signature confound and preserved cleanup.

No live actor from this work is intentionally retained. Native fixture allocations were removed only with positive receipts; standalone diagnostic roots only after awaited close. Compiled binary/sample evidence remains intentionally under its TMP fixture. Original source first-attempt PID evidence gap is explicitly retained above. Root should not approve this as fully qualified actual entry solely because independent checks pass.

### All initial tool-context isolation failures

- (fail) personal isolation: deterministic construction > constructs a fresh private invocation with an exact replacement environment
- (fail) personal isolation: deterministic construction > prepares a distinct invocation despite sibling cache files and symlinks without granting sibling access
- (fail) personal isolation: deterministic construction > uses distinct deny-default profiles with literal exec and self-only process operations
- (fail) personal isolation: deterministic construction > maps reviewed code/libraries read-only but certificates only as literal readable files
- (fail) personal isolation: deterministic construction > rejects incorrect kinds, auth scope, overlap, unsupported fields and ambient environments
- (fail) personal isolation: deterministic construction > rejects malformed host inputs without leaking values or creating directories
- (fail) personal isolation: deterministic construction > rejects noncanonical, missing, linked and profile-injection paths
- (fail) personal isolation: deterministic construction > rejects symlinks and hardlinks inside recursively granted auth and code roots
- (fail) personal isolation: deterministic construction > rejects public-mode synthetic roots without repairing their permissions
- (fail) personal isolation: deterministic construction > fails closed for unenforceable exact loopback policies and rejects injection
- (fail) personal isolation: deterministic construction > Linux STATIC ONLY: runtime rejects preparation before creating any invocation
- (fail) personal isolation: deterministic construction > Linux STATIC ONLY: credential-cli rejects preparation before creating any invocation
- (fail) personal isolation: LIVE macOS Seatbelt canaries > unsandboxed positive control reaches process-creation syscalls and reaps every child
- (fail) personal isolation: LIVE macOS Seatbelt canaries > runtime: denies same-Bun children and native creation before any child starts
- (fail) personal isolation: LIVE macOS Seatbelt canaries > credential-cli: denies same-Bun children and native creation before any child starts
- (fail) personal isolation: LIVE macOS Seatbelt canaries > runtime: own temp R/W, isolated environment, auth and foreign-secret boundary
- (fail) personal isolation: LIVE macOS Seatbelt canaries > credential-cli: own temp R/W, isolated environment, auth and foreign-secret boundary
- (fail) personal isolation: LIVE macOS Seatbelt canaries > a later runtime cannot read an earlier credential invocation's cache or symlink
- (fail) personal isolation: LIVE macOS Seatbelt canaries > denies child launch and outside-process inspection/signals with positive self controls
- (fail) personal isolation: LIVE macOS Seatbelt canaries > runtime denies loopback networking rather than broadening an unsupported endpoint

## Post-STOP followup — ONE approved finite loader-grant hypothesis, 2026-10-05 05:42

Canonical six paths remained SOURCESTOP throughout. Root reviewed exact path lists `/private/tmp/task5-finite-loader-grants-proposal.json` and appended-profile diff `/private/tmp/task5-finite-loader-grants-proposal.sb.diff`, then explicitly approved10 literal metadata additions plus11 listed literal directory-data additions and separately the literal V checkout root (12 directory paths total). These permit only directory enumeration/metadata, not recursive descendants or additional source/config file contents. No canonical profile/test/source files were changed.

The one TMP test `/private/tmp/task5-finite-loader-source-diagnostic.test.ts` exercised actual fixed main/native producer/opaque endpoint with original isolation plan plus precisely that suffix. It asserted original profile unchanged, exact approved suffix, and final six-path SHA values before/after. Original5000ms startup,300ms grace and15-minute ceiling were preserved; the fixture supplied its original10-second absolute deadline at prepare and did not replace the native clock/controller.

Result: test EXIT1,0pass1fail,10assertions, `/private/tmp/task5-finite-loader-source-diagnostic.log`. Actual PID53173 launched05:42:34.856, closed05:42:35.217; exit78, no signal, stdout/stderr empty, zero boot bytes, `IO_CLOSED`. The8-byte terminal request was NOT sent because no ready/unavailable record arrived. Exact original endpoint identity remained equal, original positive native closure receipt confirmed, ChildProcess close was awaited, fixture allocation removed only afterward. `/private/tmp/task5-finite-loader-source-observation.json` includes exact original/modified profiles and unchanged six-source hashes.

The finite directory/metadata set did NOT establish successful source boot. It is neither sufficient-permission evidence nor a minimal causal permission result. No new grant, alias-content grant, V package/tsconfig read, source override, directory-subpath grant, unchanged retry, compiled retry or follow-on actor was added. Entry phase beyond reserved safe exit remains unobserved; do not infer that filesystem resolution is the only remaining cause. Existing original-profile and compiled gates remain OPEN. Root must issue a separate bounded ruling before any further diagnostic or canonical seam.

## Post-STOP followup — ONE standalone finite-profile resolver/import comparison, 2026-10-05 05:45

Canonical six source files remained unchanged. Root authorized one TMP standalone phase probe under exactly the previously approved metadata10 + literal-directory12 profile suffix; no new grants and no full-worker retry. `/private/tmp/task5-finite-resolver-probe.test.ts` used the original fixed producer only to capture its plan and retained a positive never-started native receipt separately from standalone probe-child ownership. The standalone child substituted only fixed `Bun -e` args, retained executable/env/cwd/profile and5000ms bound, and did not invoke the consumer or worker functions.

Command `bun test /private/tmp/task5-finite-resolver-probe.test.ts`: EXIT0,1pass0fail,8assertions, `/private/tmp/task5-finite-resolver-probe.log`. This pass means bounded observation/closure/hash assertions, not worker startup qualification. PID67080 launched05:45:16.213, closed05:45:16.386, exit0, no signal/timeout/stderr. Standalone ChildProcess close awaited and original never-started native receipt confirmed. Before/after final6SHA equal the stopped manifest. Fixture root removed after exact closure. Full evidence `/private/tmp/task5-finite-resolver-observation.json`.

Observed in fixed script order:

- `Bun.resolveSync("@aerie/agent-core/personal-worker-consumer", fixed V/src)` failed `ResolveMessage`, `ERR_MODULE_NOT_FOUND`. Its diagnostic message sanitizer also redacted the slash-containing suffix of that already-known module ID; the separate `id` field retains the complete fixed ID, so no ambiguity in which query failed.
- `Bun.resolveSync("@aerie/agent-core/process-supervision", fixed V/src)` succeeded and matched the expected canonical reviewed R file.
- Direct import of fixed V `runtime-worker.ts` succeeded. No worker function was invoked.
- Exact installed consumer-alias lstat succeeded and reported symlink; alias read returned154bytes, canonical R consumer read also154bytes. Contents were never emitted.
- The consumer module was NOT imported because its initial resolution failed. There is no consumer-takeover/FD result in this probe.

Read-only inspection afterward confirms installed package.json currently declares both personal-worker subpath exports pointing to the expected source files. The failure therefore remains more specific than blanket alias-read denial: under this finite diagnostic profile the alias/canonical bytes are readable, role-package resolution and worker-module import succeed, but the first consumer-package resolution fails. This does NOT establish cause, prove all consumer-transitive imports, or demonstrate sufficient production permissions. No changed query order, direct-consumer-import experiment, profile expansion or retry was run. Source/compiled actual-entry qualification remains OPEN; canonical code is still under combined review and SOURCESTOP.

## Fix round1/5 — review I3 terminal-success fixture correction; SOURCE STOP

Read the complete independent review `/private/tmp/task5-fixed-worker-review.md`. Only Important I3's concrete fixture defect was authorized for immediate code correction. I1 actual source entry, I2 final signed relocated compiled entry, and I4 actual-entry matrix remain OPEN with no acceptance waiver. The source file set remained frozen except `tests/personal-runtime-worker-entry.test.ts`, exactly the authorized one-path fix.

Final changed test SHA256: `4eccdb698626a3ca2d46ca72f13a73c5f3ad25a0b45702d963cbd121f88065a0`. Current six-path manifest is `/private/tmp/task5-fix1-source-sha.json`; the other five values equal the original STOP manifest. Historical six-hash section above is intentionally not rewritten. Root fix base is `/private/tmp/task5-root-reviewed-q2chas1f`.

Correction:

- Both future actual source and compiled fixtures require a captured ORIGINAL `ChildProcess` instance and positive PID. Missing interception fails rather than guessing a worker from parent exit or endpoint state.
- A shared test-only close observer snapshots an observation cutoff from the original deadline into monotonic time; it waits for the exact child's CLOSE event, not merely EXIT. It requires event and ChildProcess status exit0/signalnull, with `child.killed` false. Worker rejection78, signal termination, forced zero, and exit-with-open-streams cannot count as valid END completion.
- After fragmented END writes, the fixture must establish unforced worker close0 first. Only then may a read rejecting `IO_CLOSED` observe terminal EOF and retire the original native task channel. It waits for the original positive receipt and requires a later write to reject `IO_CLOSED`. Explicit `host.cancel` occurs only in failure/timeout cleanup; it is no longer normal-END success evidence.
- Compiled ordinary-CLI fixture embeds the same observer and records actual worker PID/code/signal/closed/forced facts separately from parent CLI exit. Its outer assertion requires those facts. It uses the existing test-only dynamic `bun:test` spyOn precedent for the named builtin spawn import, and requires a real captured ChildProcess. Compiled interception and `bun:test` availability are NOT verified by source spy behavior; absent capture/module support must fail closed. No production spawn observer, FD/status API, main override, consumer change, or Runtime seam was added.

Verification:

1. `bun test tests/personal-runtime-worker-entry.test.ts -t 'terminal observer'` against a new test-only missing-assertion scaffold: EXIT1,0pass5fail,5assertions,10filtered. `/private/tmp/task5-fix1-observer-red.log`. This is synthetic fixture/assertion RED, not new production process/loader RED. No actors were created by these EventEmitter cases.
2. After correction, `bun test tests/personal-runtime-worker-entry.test.ts -t 'terminal observer|closed boot grammar|actual early role'`: EXIT0,13pass0fail,30assertions,2blocked entry gates filtered. `/private/tmp/task5-fix1-entry-focused.log`. Five close-observer cases are synthetic; five finite parser cases are in-memory; three malformed-role checks use actual source subprocesses and awaited spawnSync exits. None qualifies a successful worker.
3. `bun run typecheck`: EXIT0 (server+console). `git diff --check`: EXIT0. Read-only before/after comparison confirms exactly this one of six paths changed.
4. Original source and compiled boot gates were NOT rerun. Thus the corrected terminal-success path and compiled observer interception remain unexecuted against successful actual entry; they are guarded fixture code, not restored acceptance evidence. No full suite/verify/build/signing/compiled retry is claimed.

### One separately approved order/metadata discriminator, same permissions

Root approved `/private/tmp/task5-order-metadata-probe.test.ts` to use the SAME prior metadata10 + literal-directory12 TMP profile suffix, reverse only the two fixed resolver calls, then read only the installed and canonical already-pinned package.json bytes for count/hash/exact-export boolean. No imports, consumer open, worker run, third query, cache warmup loop, extra permission, source override, or actual worker boot was used. This is hypothesis evidence, not a production cache workaround.

`bun test /private/tmp/task5-order-metadata-probe.test.ts`: EXIT0,1pass0fail,8assertions (observation bounds/closure/hash checks only). PID2545 launched05:54:07.103 and closed05:54:07.267, exit0/no timeout/signal/stderr. Standalone ChildProcess close awaited, separate original never-started native receipt positive. Current six hashes—including the authorized I3 test delta—were unchanged before/after. Fixture removed after closure. `/private/tmp/task5-order-metadata-observation.json` and `.log` retain exact profiles and results.

- FIRST `process-supervision` lookup now fails `ERR_MODULE_NOT_FOUND`.
- SECOND `personal-worker-consumer` lookup succeeds and matches the expected canonical reviewed R target.
- Installed and canonical package.json reads both succeed:1660bytes, SHA256 `7fd5acbac881319c868db6966e1d1f097c1fc6d3de22d81a98c607d9f8ca9ace`; both report `./personal-worker-consumer` exactly maps to `./src/agent-run/process-personal-worker-consumer.ts`.

Together with the preceding consumer-first probe, failure follows the first lookup across the two fixed keys in these two bounded observations. This supports a lookup-order/initial resolver-state effect under the diagnostic profile and contradicts a claim that the consumer key/bytes alone are absent. It does NOT identify the exact denied operation, prove a Bun bug, or authorize a warmup/retry bypass. No production workaround or further probe ran. I1/I2/I4 and compiled-interception qualification remain open. Source is stopped for root fix1 capture and scoped re-review.


## Approved installed-relative module import diagnostic — source remains STOP

Root authorized exactly one TMP-only standalone Bun `-e` module-import probe after the resolver/order investigation. It did not launch actual main/worker, invoke the consumer or native APIs, or change source. The first and only package load was `await import(new URL("../node_modules/@aerie/agent-core/src/agent-run/process-personal-worker-consumer.ts", "file:///Users/flymj/.codex/worktrees/console-final-wiring/voxloom/src/main.ts").href)`. Output examined only the named export type. No resolve warmup or retry occurred.

The probe retained the captured original executable, environment and cwd, appended exactly the previously approved metadata10 + literal-directory12 suffix, and retained the 5000ms timeout with exact-child kill only if needed and awaited close. Original prepared native launch was never started and was cancelled with its own positive original closure receipt before the separately owned diagnostic child. These are distinct ownership observations.

Command: `bun test /private/tmp/task5-installed-relative-probe.test.ts` from the V worktree, wrapped in a Python subprocess runner preserving return code. Result EXIT0, 1 pass, 0 fail, 8 assertions. This is a probe-harness result, not actual-worker acceptance. Standalone PID56291 launched 2026-10-04T22:07:44.550Z and closed 2026-10-04T22:07:44.710Z, exit0/signalnull, no timeout, close awaited. Output: `{ "stage": "fixedInstalledConsumerImport", "exportType": "function" }`.

Stderr remained observable: `error: Cannot read file "/private/tmp/voxloom-console-runtime-20261004-tjzf54ky/flyclaw-runtime/agent-core/tsconfig.json": EPERM`. Import nevertheless returned the function export. No tsconfig grant or follow-up retry was made. This supports reachability of the exact reviewed installed wrapper through a fixed installed-relative URL under the diagnostic profile, not complete permission sufficiency, actual-main qualification, consumer takeover, or the narrower proposed immediate-parent-directory profile. It does not establish sole cause or precise cache behavior of the original bare-package failures.

All six current hashes matched `/private/tmp/task5-fix1-source-sha.json` before and after; entry-test SHA remains `4eccdb698626a3ca2d46ca72f13a73c5f3ad25a0b45702d963cbd121f88065a0`. The other five are unchanged from the original STOP manifest. Exact diagnostic profile SHA256: `210c91b42e568de10a37a4dea0f46dd436576b12ca9a716e09d3ba669ec52ed4`. Fixture root `/private/tmp/task5-installed-relative-xMm0CY` was removed only after awaited standalone child closure and is absent. No actors intentionally retained.

Evidence: `/private/tmp/task5-installed-relative-probe.test.ts`, `/private/tmp/task5-installed-relative-probe.log`, `/private/tmp/task5-installed-relative-observation.json` (SHA256 `fe05170a7db35c610644927dc95d886c7238978c6e1a0b7bddf991d75081554a`). JSON retains original/observed profiles and six before/after hashes.

Source-mode linkage exception remains unauthorized. Fixed installed-relative resolution uses the reviewed public export's exact installed target but bypasses package-exports resolution syntax; production changes require a separate explicit ruling and independent review. Compiled public-subpath behavior, original source entry, final signed compiled entry and full actual-entry matrix remain OPEN (I1/I2/I4). Source STOP after this single diagnostic.


## Fix round 2 blocked before production edit

# Fix round 2 — unapplied proposal; explicit user approval required

The proposed production patch is `/private/tmp/task5-fix2-proposed-production.patch`, SHA256 `ef909a9b758f748f0677bc4c00206cf38918772035b56ab594a84805a40d7c4e`. It has NOT been applied to any worktree. `/private/tmp/task5-fix2-proposed-production-sha.json` records actual-before and hypothetical-after SHA values. Only three production files are proposed: isolation.ts, fixed-runtime-launch.ts, main.ts.

The source worker would load one fixed installed consumer wrapper relative to its actual main file. Its parent would bind that installed alias, the public resolver result, the expected package export mapping and the canonical file to one reviewed target. Compiled mode retains the literal public package import. Undefined lexical build mode selects source; exact compiled selects compiled; other defined values refuse before consumer import. No environment selector or build-info/configuration import is added before fixed descriptor takeover.

The isolation API would accept bounded runtime-only `[alias, canonicalTarget]` pairs where targets are already pinned code files. Only direct final-leaf links are accepted; parents remain canonical/public and UID/mode/path restrictions remain enforced. Credential inputs reject the property even when undefined or empty. No installed dependency is mutated.

Added permissions are alias-leaf/ancestor metadata and literal `file-read-data` for immediate parents of pinned runtime code FILES and installed aliases. Directory-valued code, executable and certificate parents gain no new permission. Newly enumerable directories are checked for public/canonical validity and overlap with temporary or auth roots. No added recursive, HOME/category, private/auth or allocation-root read grant, no tsconfig content grant. Compiled empty code/alias inventories add no directory rule; credential profiles retain previous behavior.

For the current installation the expected immediate directory set is six:
- V/src
- V/src/accounts/personal-tools
- R/agent-core/src/agent-run
- R/agent-core
- V/node_modules/@aerie/agent-core/src/agent-run
- V/node_modules/@aerie/agent-core

Here V=/Users/flymj/.codex/worktrees/console-final-wiring/voxloom and R=/private/tmp/voxloom-console-runtime-20261004-tjzf54ky/flyclaw-runtime. Six-directory sufficiency is unproven. No operational issuer, model/provider/driver, immutable-install claim, new FD/API, timer relaxation or fallback is proposed.

Already-approved test edits exist in `tests/personal-isolation.test.ts` and `tests/personal-fixed-runtime-launch.test.ts`; they are not included in this production-only patch. Focused RED log `/private/tmp/task5-fix2-red.log`: captured EXIT1, 4 pass, 3 fail, 31 assertions. Changed public export currently accepted; alias input currently missing; disjoint code leaf with parent overlapping temporary root currently accepted. Other new negative cases pass through the old unknown-property rejection and still need GREEN validation after implementation. No new main mode/build-graph tests have been added yet. No worker/compiled launch occurred.

Automatic approval review rejected the attempted production-edit command before execution: “This modifies production isolation and source-link security boundaries, adding alias handling and filesystem read grants; the user’s messages do not explicitly authorize this exact persistent security-sensitive change.” The attempted command would create and execute `/private/tmp/task5-fix2-production.py` for isolation.ts and fixed-runtime-launch.ts; neither that command nor any production mutation occurred. Root then explicitly ordered all canonical writes and launches stopped, allowed this TMP-only unapplied patch, and will request user approval. No alternate-tool write or retry was attempted.

Current eight actual SHA values: `/private/tmp/task5-fix2-blocked-eight-sha.json`. Production five (including isolation), runtime-entry test and Runtime are unchanged. Further implementation, GREEN/typecheck/build graph/actual entry gate are not performed. I1/I2/I4 remain OPEN. STOP.
