import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);

const projectRoot = resolve(import.meta.dir, "..");
const packageManager: string = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")).packageManager;
const pinnedBunVersion = packageManager.slice("bun@".length);
const script = readFileSync(
  join(import.meta.dir, "..", "scripts", "deploy-remote.sh"),
  "utf8",
);

test("both executable doctor gates accept only idle unused Runtime while preserving release checks", () => {
  // Execute the actual embedded gate bodies, rather than duplicating their
  // readiness predicate in the test or requiring a deployment/remote service.
  const first = script.indexOf("  const coding = report.codingExecutor;");
  const second = script.indexOf("  const coding = report.codingExecutor;", first + 1);
  const gates = [first, second].map(start => new Function("report", "process", script.slice(start, script.indexOf("\n'", start))));
  const release = { eventSchemaSupport: "ready", projection: { lag: 0, divergenceCount: 0 }, legacySenderState: "disabled_for_protocol_v3", providerPresentationCapability: "verified", aerieContractCompatible: true };
  const execute = (gate: Function, coding: Record<string, unknown>, expected = "runtime", patch: Record<string, unknown> = {}) => gate({ codingExecutor: { pathFirewall: "passed", issues: [], ...coding }, codingProtocolRelease: release, intakeRouting: { eventSchemaSupport: "ready", projection: { lag: 0, divergenceCount: 0 } }, ...patch }, { env: { EFFECTIVE_EXECUTOR: expected, EXPECTED_RUNTIME: "fixed" } });
  for (const gate of gates) {
    expect(() => execute(gate, { kind: "runtime", status: "unused", resumableTaskCount: 0 })).not.toThrow();
    expect(() => execute(gate, { kind: "runtime", status: "ready", resumableTaskCount: 3 })).not.toThrow();
    expect(() => execute(gate, { kind: "aerie", status: "ready", runtimeBuildId: "git:fixed:fixture" }, "aerie")).not.toThrow();
    for (const count of [1, -1, "0", null, undefined]) expect(() => execute(gate, { kind: "runtime", status: "unused", resumableTaskCount: count })).toThrow();
    for (const coding of [{ kind: "aerie", status: "unused", resumableTaskCount: 0 }, { kind: "unknown", status: "unused", resumableTaskCount: 0 }, { kind: "unknown", status: "ready" }, { kind: "runtime", status: "failed", resumableTaskCount: 0 }]) expect(() => execute(gate, coding, String(coding.kind))).toThrow();
    expect(() => execute(gate, { kind: "runtime", status: "unused", resumableTaskCount: 0, pathFirewall: "failed" })).toThrow();
    expect(() => execute(gate, { kind: "runtime", status: "unused", resumableTaskCount: 0, issues: ["unresolved"] })).toThrow();
    expect(() => execute(gate, { kind: "runtime", status: "unused", resumableTaskCount: 0 }, "runtime", { codingProtocolRelease: { ...release, projection: { lag: 1, divergenceCount: 0 } } })).toThrow();
    expect(() => execute(gate, { kind: "aerie", status: "ready", runtimeBuildId: "git:wrong:fixture" }, "aerie")).toThrow();
  }
  expect(() => execute(gates[0]!, { kind: "runtime", status: "unused", resumableTaskCount: 0 }, "aerie")).toThrow();
});

test("deployment restores a running masked service before remasking it", () => {
  const restore = script.slice(script.indexOf("restore_units()"), script.indexOf("rollback_on_failure()")).replaceAll('\\$', '$');
  for (const state of ["masked", "masked-runtime"]) {
    const result=spawnSync("bash",["-c",`set -eu
units=(0)
unit_enabled=(${state})
unit_active=(active)
current_mask=1
systemctl() {
 printf '%s\\n' "$*"
 case "$*" in
  *" unmask "*) current_mask=0 ;;
  *" mask "*) current_mask=1 ;;
  *" start "*) test "$current_mask" = 0 ;;
 esac
}
${restore}
restore_units
test "$current_mask" = 1
`],{encoding:"utf8"});
    expect(result.status).toBe(0);
    expect(result.stdout.indexOf("unmask")).toBeLessThan(result.stdout.indexOf("start"));
    expect(result.stdout.lastIndexOf(" mask ")).toBeGreaterThan(result.stdout.indexOf("start"));
  }
});

test("deployment pins the build runtime and stages both unified binaries", () => {
  expect(packageManager).toMatch(/^bun@[0-9]+\.[0-9]+\.[0-9]+$/);
  expect(script).toContain('BUN_VERSION="${VOXLOOM_BUILD_BUN_VERSION:-$default_bun_version}"');
  expect(script).toContain("install-local.ts --bin \"${REMOTE_AERIE_BIN}.next\"");
  expect(script).toContain("mv -f \"${REMOTE_AERIE_BIN}.next\" \"${REMOTE_AERIE_BIN}\"");
  expect(script).toContain("Aerie Runtime revision mismatch");
});

test("candidate doctor gates the service's effective coding executor", () => {
  // The gate reads the executor the service actually runs with, defaulting to
  // runtime, instead of hard-coding aerie.
  expect(script).toContain(
    "systemctl --user show voxloom.service -p Environment --value",
  );
  expect(script).toContain("s/^VOXLOOM_CODING_EXECUTOR=//p");
  expect(script).toContain("effective_executor:-runtime");
  // Aerie is only forced when it is the effective executor.
  expect(script).toContain(
    'VOXLOOM_CODING_EXECUTOR=aerie VOXLOOM_AERIE_BINARY="${REMOTE_AERIE_BIN}.next" "${REMOTE_BIN}.next" --data-dir',
  );
  expect(script).toContain("EFFECTIVE_EXECUTOR=");
  expect(script).toContain("const expected = process.env.EFFECTIVE_EXECUTOR;");
  expect(script).toContain(
    'coding?.kind !== expected ||',
  );
  expect(script).toContain('expected === "aerie" &&');
  expect(script).toContain("Aerie Runtime revision mismatch");
  // The old hard-coded aerie-only gate must be gone.
  expect(script).not.toContain(
    'coding?.kind !== "aerie" || coding?.status !== "ready"',
  );
});

test("post-deploy doctor accepts the default Runtime and keeps explicit Aerie strict", () => {
  expect(script).toContain(
    'coding.kind !== "runtime" && coding.kind !== "aerie"',
  );
  expect(script).toContain('coding.kind === "aerie" &&');
  expect(script).toContain("Aerie Runtime revision mismatch");
});

test("deployment waits through activation and restores both binaries on failure", () => {
  expect(script.match(/for attempt in \\\$\(seq 1 30\); do/g)).toHaveLength(2);
  expect(script).not.toContain("sleep 3");
  expect(script).toContain("cp -a \"${REMOTE_BIN}.previous\" \"${REMOTE_BIN}\"");
  expect(script).toContain("cp -a \"${REMOTE_AERIE_BIN}.previous\" \"${REMOTE_AERIE_BIN}\"");
});

test("rollback restores the pre-deploy data backup so the previous binary can start", () => {
  // A schema rollback also needs tenant and chat-worker registries, not just
  // the platform registry: the previous binary rejects a newer schema.
  expect(script).toContain("backup_complete=1");
  expect(script).toContain('find "${REMOTE_DATA_DIR}/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('find "${REMOTE_DATA_DIR}/chat-sandboxes/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('find "\\$backup_dir/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('if test ! -e "\\$backup_dir/users/\\$relative"; then');
  expect(script).toContain('find "\\$backup_dir/chat-sandboxes/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('if test ! -e "\\$backup_dir/chat-sandboxes/users/\\$relative"; then');
  expect(script).toContain('candidate-only-chat-sandboxes/users/');
  // The failure trap clears stale journals and restores the backed-up data.
  expect(script).toContain(
    'rm -f "${REMOTE_DATA_DIR}/registry.sqlite-wal" "${REMOTE_DATA_DIR}/registry.sqlite-shm"',
  );
  expect(script).toContain("backup_complete:-0");

  const trapStart = script.indexOf("rollback_on_failure()");
  const trapEnd = script.indexOf("trap rollback_on_failure EXIT");
  const restore = script.indexOf(
    'rm -f "${REMOTE_DATA_DIR}/registry.sqlite-wal"',
  );
  expect(trapStart).toBeGreaterThan(-1);
  expect(restore).toBeGreaterThan(trapStart);
  expect(restore).toBeLessThan(trapEnd);
});

test("deployment still validates doctor JSON when historical diagnostics exit non-zero", () => {
  expect(script).toContain("doctor_status=0");
  expect(script).toContain("doctor_status=\"\\$?\"");
  expect(script).toContain("doctor reported non-release diagnostics");
});

test("deployment rejects effective registry configuration drift across restart", () => {
  const capture = script.indexOf("registry_continuity_before=");
  const stopReaders = script.lastIndexOf(
    "systemctl --user stop voxloom-console.service voxloom.service",
    capture,
  );
  const restart = script.indexOf(
    "restore_units\nfor attempt",
    capture,
  );
  const verify = script.indexOf(
    '"\\$registry_continuity_before"',
    restart,
  );

  expect(capture).toBeGreaterThan(stopReaders);
  expect(restart).toBeGreaterThan(capture);
  expect(verify).toBeGreaterThan(restart);
});

test("deployment rejects intake event or projection incompatibility", () => {
  expect(script).toContain('intake?.eventSchemaSupport !== "ready"');
  expect(script).toContain('intake?.projection?.lag !== 0');
  expect(script).toContain('item.intakeProjection?.lag !== 0');
  expect(script).toContain("intake projection gate failed");
});

test("deployment accepts the event-sourced delivery repair report", () => {
  expect(script).toContain(
    'report.schemaVersion !== "voxloom.coding-projection-repair.v2"',
  );
  expect(script).toContain("report.repairedDeliveryCount");
  expect(script).toContain("report.repairedLegacyScheduleCount");
});

// --- behavioural gate: the deploy may only ship what step 1 verified ---

const scriptPath = join(projectRoot, "scripts", "deploy-remote.sh");
const gateRoots: string[] = [];
const sha = (fill: string) => fill.repeat(40).slice(0, 40);
const LOCAL_VOXLOOM = sha("a1");
const LOCAL_RUNTIME = sha("b2");
const REMOTE_AERIE = sha("c3");

const gitStub = [
  "#!/usr/bin/env bash",
  'printf \'git %s\\n\' "$*" >> "$CALLS"',
  'case " $* " in',
  '  *" rev-parse --show-toplevel "*) printf \'%s\\n\' "$RUNTIME_DIR"; exit 0 ;;',
  '  *" push "*) exit 0 ;;',
  "esac",
  'if [[ "$*" == "-C "* ]]; then',
  '  n=$(( $(cat "$STATE/runtime" 2>/dev/null || echo 0) + 1 )); printf \'%s\' "$n" > "$STATE/runtime"',
  '  if [[ -n "${MOVED_RUNTIME:-}" && "$n" -ge 2 ]]; then printf \'%s\\n\' "$MOVED_RUNTIME"; else printf \'%s\\n\' "$LOCAL_RUNTIME"; fi',
  "else",
  '  n=$(( $(cat "$STATE/voxloom" 2>/dev/null || echo 0) + 1 )); printf \'%s\' "$n" > "$STATE/voxloom"',
  '  if [[ -n "${MOVED_VOXLOOM:-}" && "$n" -ge 2 ]]; then printf \'%s\\n\' "$MOVED_VOXLOOM"; else printf \'%s\\n\' "$LOCAL_VOXLOOM"; fi',
  "fi",
  "exit 0",
  "",
].join("\n");

const sshStub = [
  "#!/usr/bin/env bash",
  'printf \'ssh %s\\n\' "$*" >> "$CALLS"',
  'case "$*" in',
  '  *"@{upstream}"*)',
  '    if [[ "$*" == *flyclaw-runtime* ]]; then printf \'%s\\n\' "$REMOTE_RUNTIME"; elif [[ "$*" == *aerie* ]]; then printf \'%s\\n\' "$REMOTE_AERIE"; else printf \'%s\\n\' "$REMOTE_VOXLOOM"; fi',
  "    exit 0 ;;",
  '  *"rev-parse HEAD"*) printf \'%s\\n\' "$REMOTE_AERIE"; exit 0 ;;',
  "esac",
  "exit 0",
  "",
].join("\n");

const bunStub = [
  "#!/usr/bin/env bash",
  'printf \'bun %s\\n\' "$*" >> "$CALLS"',
  'case "$1:${3##*/}" in',
  '  --version:*) printf \'%s\\n\' "$LOCAL_BUN_VERSION" ;;',
  '  -e:package.json) printf \'%s\' "$PINNED_BUN_VERSION" ;;',
  '  -e:*) printf \'%s\' "$RUNTIME_DIR/agent-core" ;;',
  'esac',
  "exit 0",
  "",
].join("\n");

const scpStub = ["#!/usr/bin/env bash", 'printf \'scp %s\\n\' "$*" >> "$CALLS"', "exit 0", ""].join("\n");

test.each(["missing", "broken", "available"])("executor search preflight requires working ripgrep (%s)", async state => {
  const start = script.indexOf("# BEGIN executor search preflight");
  const end = script.indexOf("# END executor search preflight", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const block = script.slice(start, end).replaceAll("\\$", "$");
  await mkdir(join(projectRoot, ".qoder"), { recursive: true });
  const root = await realpath(await mkdtemp(join(projectRoot, ".qoder", "deploy-rg-")));
  gateRoots.push(root);
  if (state !== "missing") {
    await writeFile(join(root, "rg"), `#!/bin/sh\nexit ${state === "available" ? 0 : 1}\n`);
    await chmod(join(root, "rg"), 0o755);
  }
  const result = spawnSync("/bin/bash", ["-c", "set -eu\n" + block], { encoding: "utf8", env: { ...process.env, PATH: root } });
  expect(result.status === 0).toBe(state === "available");
  if (state !== "available") expect(result.stderr).toContain("ripgrep");
});

test("an already current control schema never re-enters the legacy upgrade gate", async () => {
  const start=script.indexOf('if test -f "${REMOTE_DATA_DIR}/control/personal-tools.sqlite"');
  const block=script.slice(start,script.indexOf('repair_report=',start)).replaceAll('\\$','$');
  await mkdir(join(projectRoot,'.qoder'),{recursive:true});
  const root=await realpath(await mkdtemp(join(projectRoot,'.qoder','deploy-schema-')));gateRoots.push(root);
  await mkdir(join(root,'control'));
  const database=join(root,'control','personal-tools.sqlite'),binary=join(root,'candidate'),marker=join(root,'upgraded');
  await writeFile(binary+'.next','#!/bin/sh\nprintf "%s" "$*" > "$MARKER"\n');await chmod(binary+'.next',0o700);
  for(const version of [38,37,36,26]){
    const header=Buffer.alloc(100);header.write('SQLite format 3\0');header.writeUInt32BE(version,60);await writeFile(database,header);
    await rm(marker,{force:true});
    const result=spawnSync('bash',['-c','set -eu\nbunx() { printf 38; }\n'+block],{encoding:'utf8',env:{...process.env,REMOTE_DIR:projectRoot,BUN_VERSION:'1.3.14',REMOTE_DATA_DIR:root,REMOTE_BIN:binary,MARKER:marker}});
    expect(result.status).toBe(0);
    const argumentsUsed=await readFile(marker,'utf8').catch(()=>null);
    expect(argumentsUsed).toBe(version===38?null:`--data-dir ${root} personal twin-upgrade${version===36||version===37?' --preserve-runtime-fences':''}`);
    expect(await readFile(database)).toEqual(header);
  }
  await rm(marker,{force:true});await writeFile(database,Buffer.alloc(100));
  const invalid=spawnSync('bash',['-c','set -eu\n'+block],{encoding:'utf8',env:{...process.env,REMOTE_DATA_DIR:root,REMOTE_BIN:binary,MARKER:marker}});
  expect(invalid.status).not.toBe(0);expect(await readFile(marker,'utf8').catch(()=>null)).toBeNull();
});

async function deployGate(options: {
  remoteVoxloom?: string;
  remoteRuntime?: string;
  remoteAerie?: string;
  movedVoxloom?: string;
  movedRuntime?: string;
  allowDrift?: boolean;
  localBun?: string;
  buildBun?: string;
}) {
  // Fixtures live under the project's ignored .qoder root so a freshly created
  // executable is never judged by the host endpoint agent in a temp directory.
  await mkdir(join(projectRoot, ".qoder"), { recursive: true });
  const root = await realpath(await mkdtemp(join(projectRoot, ".qoder", "deploy-gate-")));
  gateRoots.push(root);
  const bin = join(root, "bin");
  const state = join(root, "state");
  const calls = join(root, "calls.log");
  await mkdir(bin, { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(calls, "");
  const stubs: Record<string, string> = { git: gitStub, ssh: sshStub, bun: bunStub, scp: scpStub };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(bin, name), body);
    await chmod(join(bin, name), 0o755);
  }
  const result = spawnSync("bash", [scriptPath], {
    cwd: root, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      CALLS: calls, STATE: state,
      PINNED_BUN_VERSION: pinnedBunVersion,
      LOCAL_BUN_VERSION: options.localBun ?? pinnedBunVersion,
      VOXLOOM_BUILD_BUN_VERSION: options.buildBun ?? "",
      RUNTIME_DIR: join(root, "runtime"),
      LOCAL_VOXLOOM, LOCAL_RUNTIME, REMOTE_AERIE: options.remoteAerie ?? REMOTE_AERIE,
      REMOTE_VOXLOOM: options.remoteVoxloom ?? LOCAL_VOXLOOM,
      REMOTE_RUNTIME: options.remoteRuntime ?? LOCAL_RUNTIME,
      MOVED_VOXLOOM: options.movedVoxloom ?? "",
      MOVED_RUNTIME: options.movedRuntime ?? "",
      VOXLOOM_DEPLOY_RUNTIME_REVISION: LOCAL_RUNTIME,
      VOXLOOM_DEPLOY_AERIE_REVISION: REMOTE_AERIE,
      VOXLOOM_DEPLOY_ALLOW_DRIFT: options.allowDrift ? "1" : "0",
      VOXLOOM_RUNTIME_SOURCE_ROOT: "",
    },
  });
  const log = await readFile(calls, "utf8");
  return {
    status: result.status,
    output: result.stdout + result.stderr,
    pushed: log.includes("git push alibaba HEAD:master"),
    remoteBuilds: log.split("\n").filter((line) => line.startsWith("ssh ") && line.includes("bash -s")).length,
  };
}

afterEach(async () => {
  await Promise.all(gateRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("a target ahead of the verified revisions stops the deploy before any build", async () => {
  const drifted = sha("d4");
  const run = await deployGate({ remoteRuntime: drifted });
  expect(run.status).not.toBe(0);
  expect(run.output).toContain("the target is not at the revisions this run verified");
  expect(run.output).toContain(`runtime: verified ${LOCAL_RUNTIME}, target would build ${drifted}`);
  expect(run.output).toContain("revision drift cannot be overridden");
  // step 2 probed the target, but the candidate build never started.
  expect(run.remoteBuilds).toBe(1);
});

test("a matching target builds and reports the exact triple it deployed", async () => {
  const run = await deployGate({});
  expect(run.status).toBe(0);
  expect(run.output).toContain(`step 4/7 — build the candidate at voxloom ${LOCAL_VOXLOOM} / runtime ${LOCAL_RUNTIME}`);
  expect(run.output).toContain(`deployed — voxloom ${LOCAL_VOXLOOM} runtime ${LOCAL_RUNTIME} aerie ${REMOTE_AERIE}`);
  expect(run.pushed).toBe(true);
  // steps 2, 4, 5 and 6 each run one remote script.
  expect(run.remoteBuilds).toBe(4);
});

test("local verification uses the selected deployment Bun version", async () => {
  const otherBun = "0.0.1";
  const rejected = await deployGate({ localBun: otherBun });
  expect(rejected.output).toContain(`Deployment requires Bun ${pinnedBunVersion} on PATH for local verification (found ${otherBun})`);
  expect(rejected.pushed).toBe(false);
  expect(rejected.remoteBuilds).toBe(0);
  const accepted = await deployGate({ localBun: otherBun, buildBun: otherBun });
  expect(accepted.status).toBe(0);
});

test("an explicit drift override cannot bypass pinned revisions", async () => {
  const drifted = sha("e5");
  const run = await deployGate({ remoteVoxloom: drifted, allowDrift: true });
  expect(run.status).not.toBe(0);
  expect(run.output).toContain("revision drift cannot be overridden");
});

test("a checkout that moves during verify aborts before publishing anything", async () => {
  const moved = sha("f6");
  const run = await deployGate({ movedVoxloom: moved });
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(`VoxLoom moved during verify (${LOCAL_VOXLOOM} -> ${moved})`);
  expect(run.pushed).toBe(false);
  expect(run.remoteBuilds).toBe(0);
});

test("the runtime pin is resolved from the declared dependency, not the installed copy", () => {
  // node_modules/@aerie/agent-core sits inside this repository, so git would
  // attribute it to VoxLoom; scripts/build.ts resolves the declared file: path.
  expect(script).toContain('manifest.dependencies["@aerie/agent-core"]');
  expect(script).toContain('declared.startsWith("file:")');
  expect(script).toContain('rev-parse --show-toplevel');
});

test("the remote Aerie build runs on the Bun version Aerie declares, not VoxLoom's pin", () => {
  // aerie/cli-tui/package.json declares packageManager bun@1.4.2 and its unified
  // build throws "TUI build requires Bun 1.4.2" unless the compiling process
  // matches, so compiling Aerie with VoxLoom's BUN_VERSION produces no candidate
  // at all. Read the requirement from the pulled manifest rather than
  // duplicating a number that Aerie can bump at any time.
  const pull = script.indexOf('git -C "\\$source_dir" pull --ff-only');
  const resolveAerieBun = script.indexOf("aerie_bun_version=");
  const aerieBuild = script.indexOf('run install-local.ts --bin "${REMOTE_AERIE_BIN}.next"');
  expect(pull).toBeGreaterThan(-1);
  expect(resolveAerieBun).toBeGreaterThan(pull);
  expect(aerieBuild).toBeGreaterThan(resolveAerieBun);
  expect(script).toContain("bunx bun@\\$aerie_bun_version run install-local.ts");
  expect(script).toContain('packageManager');
  // Aerie's own fallback when the manifest declares nothing.
  expect(script).toContain('or "bun@1.3.14"');
  // An unresolvable requirement must stop the deploy, not silently build with
  // whatever bunx defaults to.
  expect(script).toContain("cannot resolve the Aerie build Bun version");
  // VoxLoom's own candidate stays on the toolchain step 1 verified with, and so
  // do the dependency installs (Aerie's staged install deliberately uses 1.3.14
  // because Bun 1.4.2's installer rejects its nested file: links).
  expect(script).toContain("bunx bun@${BUN_VERSION} run typecheck");
  expect(script).toContain("bunx bun@${BUN_VERSION} run compile");
  expect(script.match(/bunx bun@\$\{BUN_VERSION\} install --frozen-lockfile/g)).toHaveLength(2);
  // Aerie ships one unified distribution under cli-tui; the removed cli/ tree must
  // not come back into the deploy, and the candidate is installed without an OTA
  // publish the target cannot write.
  expect(script).toContain("build-tui-unified.mjs");
  expect(script).toContain("npm exec --yes --package=bun@\\$aerie_bun_version");
  expect(script).toContain("--no-publish");
  expect(script).not.toContain('${REMOTE_AERIE_DIR}/cli/package.json');
  expect(script).not.toContain('cd "${REMOTE_AERIE_DIR}/cli"');
});

test("the remote side rebuilds nothing but the pinned revisions and the gates compare against them", () => {
  // The stubbed target cannot execute the remote scripts, so the post-pull
  // fence and the pinned expectations are asserted structurally.
  expect(script).toContain('test "\\$built_aerie" != "${PIN_AERIE}"; then');
  expect(script).toContain("the target advanced while this deploy was running");
  const pull = script.indexOf('git -C "\\$source_dir" pull --ff-only');
  const fence = script.indexOf("the target advanced while this deploy was running");
  const build = script.indexOf('cd "${REMOTE_AERIE_DIR}/cli-tui"');
  expect(pull).toBeGreaterThan(-1);
  expect(fence).toBeGreaterThan(pull);
  expect(build).toBeGreaterThan(fence);
  // Both doctor gates compare the deployed binary against the local pins rather
  // than re-reading the target, which could never detect the race.
  expect(script.match(/^expected_runtime="\$\{deploy_runtime\}"$/gmu)).toHaveLength(2);
  expect(script.match(/^expected_voxloom="\$\{deploy_voxloom\}"$/gmu)).toHaveLength(1);
  expect(script).not.toContain('expected_runtime="\\$(git -C "${REMOTE_RUNTIME_DIR}" rev-parse HEAD)"');
});

test('deployment pins Aerie, preserves source dirt and explicitly upgrades backed-up control state',()=>{
 expect(script).toContain('PIN_AERIE=');
 expect(script).toContain('remote_aerie_head=');
 expect(script).toContain('VOXLOOM_REMOTE_AERIE_DIR');
 expect(script).toContain('personal twin-upgrade');
 expect(script).toContain('personal-tools.sqlite');
 expect(script).toContain('systemctl --user disable --now');
 expect(script).toContain('voxloom-local-executor.service');
 expect(script).toContain('control_upgrade_started=1');
 expect(script).toContain('quarantine');
});


test('Aerie revision drift stops before building even with a drift override',async()=>{
 const run=await deployGate({remoteAerie:sha('dd'),allowDrift:true});
 expect(run.status).not.toBe(0);
 expect(run.output).toContain('Aerie target differs from release pin');
 expect(run.remoteBuilds).toBe(1);
},60000);
