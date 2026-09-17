# Per-account KnowLoom closure — 2026-09-18

The implemented boundary remains: VoxLoom is a client, an independently started
KnowLoom supervisor owns account MCP processes, and shared HTTP transport belongs
to Flyclaw Runtime. Knowledge is optional for ordinary chat and installation.

## Changes and review

- All knowledge consumers resolve one account URL/bearer pair: console, inline
  search, embedded Runtime tools, and Aerie coding. Explicit configured URLs do
  not inherit managed credentials. Clearing the URL restores managed discovery.
- Runtime tools are actually registered and executed in the integration test.
  Aerie persistence uses the current v2 discovery/config digest contract and is
  loaded by the real Runtime consumer. Private transport caches use mode 0600;
  token rotation refreshes them and endpoint removal clears obsolete credentials.
- Supervisor operations serialize per account, cancel obsolete startup attempts,
  clean stale endpoints, reap children, and retain explicit desired state across
  restart. Automatic child recovery uses bounded retry delays.
- Registration and workers do not wait for knowledge provisioning. Reconciliation
  coalesces requests, reads current account state, follows a concurrent disable
  with stop, and aborts/drains requests on shutdown.
- launchd integration is opt-in through `--with-knowloom`. Credential files stay
  private and outside plists. Relative KnowLoom executable paths are normalized
  before rendering launchd arguments.
- Independent review reproduced and fixed proxy credential forwarding,
  truncation before redaction, relative launchd paths, and direct-transport
  streaming/compression regressions. The shared helper uses pinned npm Undici
  through its explicit package subpath, bypasses inherited proxies, rejects
  redirects, and supports cancellation and gzip/deflate/Brotli decoding.

## Verified evidence

| Gate | Result |
| --- | --- |
| VoxLoom frozen install | Passed, updated only Runtime transitive Undici lock entry |
| VoxLoom complete suite after final transport freeze | 1331 passed, 0 failed, 8003 assertions, 120 files |
| VoxLoom typecheck | Passed |
| Clean committed VoxLoom compile and compiled smoke | Passed |
| Compiled restart recovery and authenticated console | Passed; no forbidden Python/KnowLoom descendants |
| Compiled direct-transport fixture, source-free working directory | Passed; gzip decoded, 1 target request, 0 proxy requests |
| KnowLoom complete Python suite | 700 passed, 6 existing deprecation warnings |
| KnowLoom lifecycle/auth/transport and real two-tenant gate | 47 passed |
| KnowLoom installed wheel, import proven outside checkout | 46 passed; sdist and wheel built |
| Runtime transport/MCP focused suite | 27 passed, 96 assertions |
| Runtime changed transport strict TypeScript scope | Passed |
| Aerie/Runtime contract comparison | Passed, 16 capabilities and 52 RPC methods |
| Aerie CLI lock and installed package consumer | Frozen install passed; isolated installed package authenticated gzip request bypassed all inherited proxies |
| Aerie related consumer tests and source CLI | 24 passed, 69 assertions; source `--help` passed |
| Aerie unified CLI build | Passed; compiled startup limitation described below |

The two-tenant gate runs actual KnowLoom MCP subprocesses over independent
temporary `minimal_fts` catalogs: list/search stay within each tenant, cross
bearers return 401, foreign KB IDs/paths are rejected, Host/Origin defenses stay
active, and shutdown removes endpoints and children. It does not use external
models. VoxLoom's actual Runtime integration uses a scripted model and an
authenticated MCP fixture; these are complementary gates, not a live DingTalk
conversation or deployed Aerie binary proof.

The compiled smoke binds VoxLoom implementation commit `ec0d096` to clean
Runtime implementation commit `9e822092`; the installed Runtime package was
checked against every tracked source file. A separate compiled helper fixture
deliberately enables all proxy environment variables and clears `NO_PROXY`.

## Runtime baseline limitations

The shared Runtime upstream at `ab03b551` is not globally green. A detached clean
baseline reproduced six TypeScript diagnostics in unrelated tests:
`completion-session-goal.test.ts` (`mission_goal`, four diagnostics),
`workspace-file-worker.test.ts` (`firstGoalPreparation`), and
`model-probe.test.ts` (`OPENCODE_RELAY_USER_AGENT`). The candidate has the identical
diagnostics, with no new errors in the changed transport files.

Full baseline: 4673 passed, 368 failed, 1 load error, 5041 tests. Clean candidate:
4684 passed, 368 failed, 1 load error, 5052 tests. The complete failure multiset
and typecheck output match the baseline exactly; all 11 added tests pass. This
is evidence of no new observed regressions, not a globally passing Runtime
suite. The unrelated baseline failures were not changed in this feature.

The Aerie dependency follow-up changes only `cli/bun.lock`: record the new
Runtime dependency and pin Undici 7.29.1. An isolated consumer without source
`node_modules` completed frozen installation, resolved Undici from its own
installation, imported the public transport exports, and made an authenticated
gzip request while an inherited proxy received zero requests. The isolated
materialized package included the existing relative migration fixture assets.

Aerie's temporary compiled CLI builds and passes code-signature validation, but
`--help` is killed with exit 137 in this environment. A bounded counterfactual
using untouched Aerie `5cf5543` and pre-change Runtime `ab03b551`, independently
installed/built/signed under temporary sibling worktrees and a new binary name,
reproduced the same SIGKILL with no output before the timeout. This is an observed
baseline/environment limitation, not a passing compiled Aerie startup gate.
No claim is made that the deployed Aerie binary was upgraded or validated here.

## Operational limits

No production processes were restarted, and no live service installation was
performed. Installer tests use temporary HOME directories and fake launchctl;
all temporary real MCP services are cleaned up. Unrelated KnowLoom local notes
and Runtime task-board files are preserved outside these commits.

Supervisor desired state is eventually reconciled from the account store. A
disable made while the supervisor is unavailable can lag until a successful
stop request after recovery. This provides process/catalog and client bearer
isolation, not an OS sandbox against another process running as the same user.
Initial readiness checks TCP acceptance and child liveness; the real MCP gate
separately proves functional access. Studio assets were not rebuilt for the
Python packaging gate because this feature does not modify that frontend.

## Feature publication

All feature commits were fast-forwarded into local `master` and pushed without force. The independent Origin histories received cherry-picks, not a history merge or the same SHA. After re-fetch, all seven publication targets had local = tracking = `git ls-remote` and ahead/behind 0/0.

| Repository | Remote branch | Feature commit |
| --- | --- | --- |
| voxloom | `alibaba/master` | `ec0d09684ca28e96265446484e30be97a1378a7c` |
| voxloom | `origin/main` | `6a6bcdb697d666888dd6bd2cf0e68c5ab98a2cfc` |
| flyclaw-runtime | `alibaba/master` | `9e822092fe58898f6adce55d766d739256d6bedb` |
| flyclaw-runtime | `origin/main` | `3824f48a6fb5ee13c84037c9939254aac070e20d` |
| knowloom | `origin/master` | `d6bf1eeadfee41d2cc9027e90e2c8dbed155d88e` |
| aerie | `alibaba/master` | `dd4913820b8dd887ce50599a724f5c59883d7f4c` |
| aerie | `origin/main` | `a9389b185f16c8c00af5bb853ec70bdffab8efd7` |

This table records feature publication before the subsequent documentation-only receipt commit. VoxLoom final heads therefore include this receipt after the listed implementation commits. Aerie's existing divergent `origin-publish` branch was preserved; its public update used `codex/knowloom-runtime-transport-public-20260918`, tracking `origin/main`. No unrelated branch history was rewritten.
