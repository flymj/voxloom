# Handoff — aerie unified CLI build breaks on the `@aerie/agent-core/pty` barrel

Date: 2026-09-29
Found by: VoxLoom remote deploy (`scripts/deploy-remote.sh` step 3), releasing VoxLoom `5410206`
Blocks: any deploy that rebuilds the aerie CLI from `aerie@e2989e14` (or newer) against
`flyclaw-runtime@15d85c19` (or newer)
Owner: whoever is landing the aerie PTY / host-terminal work (plan T14)

## Symptom

`deploy-remote.sh` step 3 builds the aerie CLI candidate on the remote:

```
cd ${REMOTE_AERIE_DIR}/cli
bunx bun@1.3.14 run install-local.ts --bin ${REMOTE_AERIE_BIN}.next
```

It fails with:

```
error: workspace package is missing: /home/flymj/tmp/aerie-unified-source-XEk720/flyclaw-runtime/agent-core
error: Command failed: .../bun.exe /home/flymj/tmp/aerie-unified-source-XEk720/aerie/scripts/build-cli-unified.mjs .../aerie/cli/dist/aerie-neutral
    at build-cli-unified.mjs:63:25
error: Command failed: .../bun.exe /home/flymj/workspace/fly-family/aerie/scripts/build-cli-unified.mjs .../aerie/cli/dist/aerie
    at cli/install-local.ts:22:3
```

Note the path in the first line: it is inside the **staging temp dir**, not the real
checkout. The real sibling `/home/flymj/workspace/fly-family/flyclaw-runtime/agent-core`
exists and is fine.

## Root cause

`scripts/build-cli-unified.mjs` has a two-stage "neutral" build. When
`AERIE_NEUTRAL_BUILD_STAGE !== "1"` (lines 43-77) it:

1. `mkdtempSync(join(tmpdir(), "aerie-unified-source-"))`
2. `stageNeutralUnifiedAppSource(appRoot, stagedApp)` — copies **only aerie's own compile
   inputs** into `<stage>/aerie`. The deliberate comment says a full copy would drag in
   `src-tauri/target`, `.worktrees`, `.git` (~70G). The sibling `flyclaw-runtime` is
   therefore **not** staged.
3. re-invokes itself inside the stage, passing `AERIE_RUNTIME_SOURCE_ROOT: runtimeRoot`
   (correctly absolute) and `AERIE_NEUTRAL_BUILD_STAGE: "1"`.

Inside the staged child, specifier resolution goes through two plugins, in this order
(line 161 / 174): `[runtimeSourcePlugin, workspacePlugin, ...]`.

- `runtimeSourcePlugin` (lines 97-106) intercepts only:

  ```js
  builder.onResolve({ filter: /^@aerie\/agent-core(?:\/hooks)?$/ }, ...)
  ```

  i.e. `@aerie/agent-core` and `@aerie/agent-core/hooks`. Both are mapped through
  `runtimeRoot`, which **does** honour `AERIE_RUNTIME_SOURCE_ROOT`. This is the only
  reason the staged build works at all.

- `workspacePlugin` = `createAerieWorkspacePlugin(cliRoot)` (line 90) falls back to
  `resolveAerieWorkspaceSpecifier(specifier, consumerRoot)` in
  `scripts/aerie-workspace-packages.mjs`, which derives the runtime location from the
  **consumer path**, ignoring `AERIE_RUNTIME_SOURCE_ROOT` entirely:

  ```js
  export function aerieRootFromConsumer(consumerRoot) { return resolve(consumerRoot, "..") }
  // aerieWorkspacePackageRoots(): "@aerie/agent-core": resolve(aerieRoot, runtimeSource)
  //   runtimeSource = aerie package.json -> runtimeAuthority.source = "../flyclaw-runtime/agent-core"
  ```

  In the stage that resolves to `<stage>/flyclaw-runtime/agent-core`, which was never
  copied → `resolvePackageExport` throws `workspace package is missing: ...`.

  Its `SPECIFIER` regex **does** match `@aerie/agent-core/pty` (subpath `pty`), so the
  specifier is accepted and then fails on the missing package root rather than being
  ignored.

The trigger is new: `cli/src/runtime/host-terminal-backend.ts:24` imports
`@aerie/agent-core/pty`, and that barrel only exists as of runtime `15d85c19`
("fix(pty): release the broker ready handshake before EOF and expose the pty barrel"),
which added `"./pty": "./src/pty/index.ts"` to `agent-core/package.json` exports.

`cli/tsconfig.json:17` maps the same specifier to
`../../flyclaw-runtime/agent-core/src/pty/index.ts`. That relative mapping is valid in a
real sibling checkout and invalid inside the stage — the same assumption, stated twice.

### Verified by direct reproduction

Calling the resolver with a staged-shaped layout (an `aerie` dir whose parent has **no**
`flyclaw-runtime`) reproduces the exact remote error string for every agent-core
specifier:

```
THROW @aerie/agent-core      -> workspace package is missing: <stage>/flyclaw-runtime/agent-core
THROW @aerie/agent-core/hooks-> workspace package is missing: <stage>/flyclaw-runtime/agent-core
THROW @aerie/agent-core/pty  -> workspace package is missing: <stage>/flyclaw-runtime/agent-core
```

and the regex delta is exactly one subpath:

```
@aerie/agent-core       current: match   fixed: match
@aerie/agent-core/hooks current: match   fixed: match
@aerie/agent-core/pty   current: MISSED  fixed: match
```

## Minimal fix

Extend the existing interception instead of adding a new mechanism — it mirrors how
`./hooks` is already handled and keeps `runtimeRoot` (hence `AERIE_RUNTIME_SOURCE_ROOT`)
authoritative:

```js
// scripts/build-cli-unified.mjs, runtimeSourcePlugin
builder.onResolve({ filter: /^@aerie\/agent-core(?:\/(?:hooks|pty))?$/ }, (args) => ({
  path: args.path.endsWith("/hooks")
    ? resolve(runtimeRoot, "agent-core/src/tool-execution/hook-engine.ts")
    : args.path.endsWith("/pty")
      ? resolve(runtimeRoot, "agent-core/src/pty/index.ts")
      : resolve(runtimeRoot, "agent-core/src/index.ts"),
}));
```

Target confirmed present at runtime `15d85c19`: `agent-core/src/pty/index.ts` exists and
`agent-core/package.json` has `exports["./pty"] = "./src/pty/index.ts"`.

## Structural fix worth considering

The minimal fix hardcodes a third subpath. The class of bug is that
`aerieWorkspacePackageRoots()` derives the runtime root from the consumer path and has no
override, so **any** future `@aerie/agent-core/<subpath>` import breaks the neutral stage
the same way. Making the `@aerie/agent-core` entry honour `AERIE_RUNTIME_SOURCE_ROOT`
would fix the class:

```js
// scripts/aerie-workspace-packages.mjs
export function aerieWorkspacePackageRoots(consumerRoot) {
  const aerieRoot = aerieRootFromConsumer(consumerRoot)
  const appPackage = JSON.parse(readFileSync(resolve(aerieRoot, "package.json"), "utf8"))
  const runtimeSource = String(appPackage.runtimeAuthority?.source ?? "").trim()
  if (!runtimeSource) throw new Error("aerie package.json is missing runtimeAuthority.source")
  const override = String(process.env.AERIE_RUNTIME_SOURCE_ROOT ?? "").trim()
  const agentCore = override
    ? resolve(override, "agent-core")
    : resolve(aerieRoot, runtimeSource)
  return { /* ...unchanged... */, "@aerie/agent-core": agentCore }
}
```

Note `prepareAerieRuntimeDependencies()` in the same file already accepts an explicit
`runtimePackageRoot` override, so this would make the module internally consistent.
It changes resolution for every consumer of `createAerieWorkspacePlugin`
(`scripts/build-web.ts`, `cli-tui/build.ts`), so it needs the aerie test suite behind it.

## Impact on the VoxLoom release

None on the release itself. VoxLoom `5410206` passed the full local gate on an isolated
clean tree (voxloom `5410206` + runtime `21edc3aa` + aerie `6dd532e4`):

- `bun test` — 4088 pass / 0 fail / 2 skip / 5 todo (4095 tests, 253 files)
- `bun run typecheck` — server and console both clean
- `bun run compile` — `dist/voxloom` produced
- `bun run smoke:compiled` — `"status":"passed"`, `forbiddenDescendants: []`,
  `persistentDescendants: []`, console `htmlLoaded`/`localizedShellAssets`/
  `apiAuthenticated` all true

Both VoxLoom remotes carry it and their trees are byte-identical
(`bc4f747f2063dae4e173e0f811f11755e7f8b133`): `alibaba/master` = `5410206`,
`origin/main` = `5f7cecd`.

The deploy aborted in step 3, before any service was stopped. Remote state afterwards:
`voxloom.service` and `voxloom-console.service` both `active`, still running the
2026-09-27 binaries, no `.next` candidates staged. The three remote checkouts **did**
advance (step 3 runs `git pull --ff-only` first), to voxloom `5410206`, runtime
`15d85c19`, aerie `e2989e14`.

`aerie@6dd532e4` has no `@aerie/agent-core/pty` import anywhere, so the previously
verified triple builds fine — the breakage arrived with the newer aerie push.

## Reproduction script

`/tmp/aerie-pty-fix-verify.sh` sets up an isolated `aerie@e2989e14` +
`flyclaw-runtime@15d85c19` sibling pair under `/tmp/aerie-pty-fix`, installs `cli-tui`
and `cli`, builds unpatched (expect failure), applies the minimal fix to the isolated
worktree only, and rebuilds (expect success). It never writes to the real aerie checkout.

### Result — the minimal fix is verified end to end

Run 2026-09-29, log `/tmp/aerie-pty-fix.log`:

```
aerie=e2989e14 runtime=15d85c19
318 packages installed   (cli-tui)
233 packages installed   (cli)

BUILD 1: unpatched
build1 exit=1
error: workspace package is missi...        <- same failure as the remote

PATCH_APPLIED                               <- anchor matched, 4-line diff

BUILD 2: patched
build2 exit=0
{"ok":true,"outfile":"/tmp/aerie-pty-out/aerie-patched",
 "runtime_build_id":"git:15d85c1946b151532ff7b4c3db6e0300e9081f5a:tree:16c4b47bd763db358f0edc3a68bef8b9c6b0a4c3",
 "agent_pack_digest":"sha256:3fe3c0bc6905ede7f3498fce3cfcc5e5f7a790fd765d641bfa16f857891f4b01",
 "pty_broker_digest":"sha256:9fb19275e223e3e14fadd9965597703ba17ef315d8bf43ddac49102f12e1bf20",
 "pty_broker_triple":"darwin-arm64",
 "neutralized_build_paths":6}
-rwxr-xr-x  82366208  aerie-patched
```

So this is not a hypothesis: the unpatched tree reproduces the remote failure and the
4-line patch produces a successful unified build with the expected runtime build id and
pty broker digest. `pty_broker_triple` was `darwin-arm64` here; the remote build will
emit `linux-x64`.

What is **not** verified: the aerie test suite against this change, and the resulting
`aerie` binary's runtime behaviour (the host terminal / PTY feature itself). Those belong
to the T14 owner.

