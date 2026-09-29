# M1R Runtime memory isolation — closure evidence, 2026-09-28

Plan: installation experience/group memory 2.10.2, section M1R. The plan text is unchanged. There is no commit or push, and no release-pass claim: the macOS receipt and a green `bun run verify` remain release gates.

## Scope and completion check

| Plan item | Status | Where |
|---|---|---|
| R1 Experience `experience: "none"`, covering startup lessons, failed-tool guidance, `recordRunTerminal` and `appendHit` | Implemented in agent-core 0.1.8, wired by VoxLoom | agent-core `src/in-process/index.ts`, `src/agent-run/governed-assembly.ts`, `src/steering/execution.ts`; VoxLoom `src/runtime/runtime-host.ts` passes the option and refuses a Runtime whose context does not acknowledge it |
| R2 `memoryTools: "disabled"`: no `memory.*` in the catalog, no `MemoryControlService` | Implemented in agent-core 0.1.8, wired by VoxLoom | same files; startup refusal covers both options |
| R3 `voxloom doctor` inventory of `<runtime_data_dir>/memory` | **Implemented in this step** | `src/runtime/runtime-memory-inventory.ts`; `src/doctor.ts` report field `runtimeNativeMemory` |
| R4 document `conversation_memory` and `transcript.recall` boundaries | **Documented in this step** | `docs/operators/dingtalk.md` |
| Cleanup method in operators docs; no automatic deletion | **Documented in this step** | `docs/operators/dingtalk.md` |
| Dependency version fixed, lockfile updated | 0.1.8 on disk; VoxLoom lockfile needs no change (`file:` dependency, same dependency set; `bun install --frozen-lockfile` passes) | agent-core `package.json` |
| agent-core options default off, independent unit tests | Present | agent-core `src/in-process/in-process.test.ts` (four on/off combinations, typo rejection) |
| CHANGELOG | **Added in this step**, with M1 entries that were missing | `CHANGELOG.md` |

### R3 behavior

- Opens `<data-dir>/runtime/memory/memory.sqlite3` read-only, only if it exists. Doctor inventories before it starts any Runtime, so a clean data directory stays clean.
- Reports `status` (`absent` / `present` / `unreadable`), `records`, counts `byScopeKind` and `byStatus`, and the names of legacy JSON files (`items.json`, `memory-port-idempotency.json`).
- Scope keys are reduced to their kind. Content, record IDs and principal/profile/session/workspace identities are never read out. An unreadable store reports no SQLite diagnostics, since those could echo stored bytes.
- It is reported, not treated as a doctor issue. It never deletes: cleanup is the owner's decision (documented procedure).

## Plan test list → evidence

| Plan M1R test | Test |
|---|---|
| Lesson directory via `AERIE_HOME`: no `# Experience lessons`, no `runs.jsonl` / `hits.jsonl` | `tests/memory-runtime-isolation.test.ts` "M1R VoxLoom plan and build cannot read shared native memory or use Experience" |
| Failed tool with matching lesson: no guidance after the failure | same test (`FIXTURE_ERROR_GUIDANCE` after denied tool calls, every request of both lanes) |
| Foreground and coding catalogs contain no `memory.*` | same test (fast/plan lane and build lane with repository and write capability) |
| Pre-seeded principal and profile records are unreadable by any VoxLoom run | same test (`FIXTURE_SHARED_PRINCIPAL`, `FIXTURE_SHARED_PROFILE`) |
| Runtime ignoring an option is refused | same file, parametrized for `experience` and `memoryTools` |
| `doctor` reports existing Runtime memory counts | `tests/memory-runtime-inventory.test.ts` (4 tests: absent without creation; counts by kind and status with no content or identities; corrupt store; plain `doctor --json` via the CLI) |
| agent-core options default off; on/off behavior | agent-core `src/in-process/in-process.test.ts` |

## Verification runs (this step)

Environment: cloud Linux replica of the working tree, Bun 1.3.13. **This is not the owner's macOS environment and is not a release receipt.**

The replica needs two sibling inputs that are outside the connected folders:

- `aerie/agent-packs/aerie.coding`;
- `flyclaw-runtime/migration_fixtures/data/intent_prospective`.

Both folder-access requests went unanswered, so these inputs were reconstructed from the device's compiled `dist/voxloom` (mtime 1790525464885):

- Pack assets were copied byte-for-byte. The intent pack digest in `pack.yaml` (`sha256:8637833b…3d30d`) matches the extracted `intent-capabilities.yaml`.
- The two prospective views were rebuilt from the bundled object literals. Runtime re-verifies their catalog digests when it loads them.

agent-core's `bun.lock` points to an internal registry the replica cannot reach, so its dependencies were resolved from the public registry; the device lockfile is untouched.

| Command | Result |
|---|---|
| `bun test tests/memory-runtime-inventory.test.ts` | 4 pass, 0 fail |
| `bun test` memory-runtime-isolation, memory-host-authority-runtime, doctor, runtime-host | 46 pass, 0 fail |
| agent-core `bun test src/in-process/in-process.test.ts src/agent-run/governed-assembly.test.ts` | 50 pass, 0 fail |
| agent-core `bun run typecheck` | pass |
| VoxLoom `bun run typecheck` | pass |
| VoxLoom full `bun test` | **2099 pass, 9 todo, 7 fail** / 2121 tests, 184 files |

The seven failures in the replica are all outside M1R:

- 1× the previously recorded Skill CLI `missing_roots` baseline;
- 5× Linux account-sandbox tests that require `/usr/bin/bwrap`, which the cloud replica does not have;
- 1× "compiled build metadata omits the entrypoint", which needs a real compile in a supported environment.

The failure set is identical before and after this step's changes. The earlier device run (see the M1 status) had exactly one failure, the Skill CLI baseline. `compile` and `smoke:compiled` were not run here; the device's smoke remains blocked by `compiled provenance is dirty` until the tree is committed.

File hashes after this step (sha256):

| File | sha256 |
|---|---|
| `src/runtime/runtime-memory-inventory.ts` | `2ade8812a345c3d12854ae6fe09a4032fa79adfed6fb720c6ee85f2206592af8` |
| `tests/memory-runtime-inventory.test.ts` | `22b46ea26002b0bf78461f0a545fce502657bc90a4fc6bf316d844e1ac6c2ed1` |
| `src/doctor.ts` | `cac2d2fd8643fa23416006b47f01b383a964d169c71e5716400f6ffd853673df` |
| `docs/operators/dingtalk.md` | `e7e5d83396183de32831a0b3c0bff109a89b3d96bcbf99d0e4832066d14b7a7c` |
| `CHANGELOG.md` | `6476657321923680d26a3ca6cd7c538ae27bf5738a0c044f710efefdc61faa9c` |
| `src/runtime/runtime-host.ts` (unchanged here) | `7b1ec89516c074fe604d6fad58e899dc075b8a90b61aafacfb5e69f5f40e599b` |
| agent-core `package.json` (0.1.8) | `51319de1cfae7dd1daf32482f060c1f2fd7f682e94af71fad1fb64a55502740e` |
| agent-core `src/in-process/index.ts` | `00373ae9d0b403df38b91cfb236efc623346380f5f1ac12cc0acb6b31d89cb1f` |

## Deployment note

VoxLoom's installed `node_modules/@aerie/agent-core` mirrors the sibling checkout file by file. The 0.1.8 changes only modify existing files, so the installed tree already sees them. If a later agent-core change adds files, rerun `bun install --frozen-lockfile` in VoxLoom.

## What is still open

- **Release gates**: macOS baseline receipt and `bun run verify` evidence (plan §验证与发布门禁); compiled smoke requires a committed tree.
- **agent-core publication**: 0.1.8 exists on disk in `flyclaw-runtime/agent-core` and is not committed or pushed. "M1R 已发布" in the M2 gate means this upstream change is committed and released and VoxLoom ships against it.
- **M0-a**: Q4 is decided (local invalidation fence only). Owner confirmation of the Q1–Q5 conclusions and of the ownership decision is still recorded as pending in the assessment. The M2 gate requires it.
