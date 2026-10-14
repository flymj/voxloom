import { expect, test, spyOn } from "bun:test";
import { buildFixture } from "./helpers/isolated-build.ts";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync, renameSync } from "node:fs";
import * as cp from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import { createFixedPersonalRuntimeLauncher } from "../src/accounts/personal-tools/fixed-runtime-launch.ts";
import { runPersonalRuntimeWorker } from "../src/accounts/personal-tools/runtime-worker.ts";

// Test-only observation. A close event is distinct from process exit: inherited
// streams may still be open. No EOF/receipt/parent exit substitutes for this fact.
function observeWorkerCompletion(child: cp.ChildProcess, deadlineAt: number) {
  let closed = false, exitCode: number | null = null, signalCode: NodeJS.Signals | null = null;
  const cutoff = performance.now() + Math.max(0, deadlineAt - Date.now());
  child.once("close", (code, signal) => { closed = true; exitCode = code; signalCode = signal; });
  return {
    facts: () => ({ pid: child.pid, closed, exitCode, signalCode, forced: child.killed }),
    async requireNormalClose() {
      while (!closed && performance.now() < cutoff) await Bun.sleep(5);
      if (!closed || exitCode !== 0 || signalCode !== null || child.killed || child.exitCode !== 0 || child.signalCode !== null) {
        throw new Error("normal worker close not observed");
      }
    },
  };
}

// Synthetic event observations only; these do not prove native process closure.
test.each([
  { name: "worker rejection", code: 78, signal: null, forced: false },
  { name: "signalled worker", code: null, signal: "SIGTERM", forced: false },
  { name: "forced worker reporting zero", code: 0, signal: null, forced: true },
])("terminal observer refuses $name", async ({ code, signal, forced }) => {
  const child = Object.assign(new EventEmitter(), { pid: 123, killed: forced, exitCode: code, signalCode: signal }) as unknown as cp.ChildProcess;
  const observation = observeWorkerCompletion(child, Date.now() + 1000);
  child.emit("close", code, signal);
  await expect(observation.requireNormalClose()).rejects.toThrow("normal worker close not observed");
});
test("terminal observer waits for close after exit and accepts unforced zero only then", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 123, killed: false, exitCode: 0, signalCode: null }) as unknown as cp.ChildProcess;
  const observation = observeWorkerCompletion(child, Date.now() + 1000);
  child.emit("exit", 0, null);
  let settled = false; const finished = observation.requireNormalClose().then(() => { settled = true; });
  await Bun.sleep(10); expect(settled).toBe(false);
  child.emit("close", 0, null); await finished;
  expect(observation.facts()).toEqual({ pid: 123, closed: true, exitCode: 0, signalCode: null, forced: false });
});
test("terminal observer refuses exit without close at its original observation cutoff", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 123, killed: false, exitCode: 0, signalCode: null }) as unknown as cp.ChildProcess;
  const observation = observeWorkerCompletion(child, Date.now() + 20); child.emit("exit", 0, null);
  await expect(observation.requireNormalClose()).rejects.toThrow("normal worker close not observed");
});

// Parser-only evidence. These in-memory channels have NO native ownership or
// qualification meaning; actual main/profile transport is tested separately below.
test.each([
  { name: "fragmented close", chunks: ["V", "LW1", "END\n"], code: 0 },
  { name: "malformed tag", chunks: ["VLW1BAD\n"], code: 78 },
  { name: "extra frame bytes", chunks: ["VLW1END\nX"], code: 78 },
  { name: "task JSON", chunks: ['{"execute":true}'], code: 78 },
  { name: "empty read", chunks: [""], code: 78 },
])("closed boot grammar: $name", async ({ chunks, code }) => {
  const output: number[] = []; let closed = 0; const input = [...chunks];
  const result = await runPersonalRuntimeWorker({
    read: async () => { if (!input.length) throw new Error("EOF"); return new TextEncoder().encode(input.shift()!); },
    write: async bytes => { output.push(...bytes); }, close: () => { closed++; },
  });
  expect(new TextDecoder().decode(Uint8Array.from(output))).toBe("VLW1RDY\nVLW1NA!\n");
  expect(result).toBe(code); expect(closed).toBe(1);
});

test.skipIf(process.platform !== "darwin")("actual source main uses the fixed isolated nonexecuting worker", async () => {
  const root = realpathSync(mkdtempSync("/private/tmp/vox-fixed-source-"));
  let host: ReturnType<typeof createFixedPersonalRuntimeLauncher> | undefined;
  let launch: ReturnType<ReturnType<typeof createFixedPersonalRuntimeLauncher>["prepare"]> | undefined;
  let positive = false, success = false, normalWorkerClose = false;
  let completion: ReturnType<typeof observeWorkerCompletion> | undefined;
  const spawn = spyOn(cp, "spawn"); let child: cp.ChildProcess | undefined; let diagnostic = "";
  try {
    const deadlineAt = Date.now() + 10000;
    host = createFixedPersonalRuntimeLauncher(root); launch = host.prepare(deadlineAt);
    const endpoint = host.connection(launch);
    host.start(launch);
    child = spawn.mock.results.at(-1)?.value as cp.ChildProcess | undefined;
    if (!(child instanceof cp.ChildProcess) || !child.pid || child.pid <= 0) throw new Error("original worker observation unavailable");
    completion = observeWorkerCompletion(child, deadlineAt);
    child.stderr?.on("data", bytes => { diagnostic += String(bytes).slice(0, 4096); });
    child.stdout?.on("data", bytes => { diagnostic += String(bytes).slice(0, 4096); });
    spawn.mockRestore();
    let received = "";
    while (received.length < 16) received += new TextDecoder().decode(await host.read(endpoint));
    expect(received).toBe("VLW1RDY\nVLW1NA!\n");
    for (const text of ["V", "LW1", "END\n"]) await host.write(endpoint, new TextEncoder().encode(text));
    await completion.requireNormalClose(); normalWorkerClose = true;
    // Only AFTER unforced child close0 may EOF drive the native endpoint's
    // original retirement. Neither EOF nor receipt can establish normal exit.
    await expect(host.read(endpoint)).rejects.toThrow("IO_CLOSED");
    const end = performance.now() + 8000;
    while (!host.observeClosure(launch) && performance.now() < end) await Bun.sleep(10);
    positive = host.isClosureOf(launch, host.observeClosure(launch)); expect(positive).toBe(true);
    await expect(host.write(endpoint, new TextEncoder().encode("late"))).rejects.toThrow("IO_CLOSED");
    success = true;
  } finally {
    if (host && launch && !success) {
      host.cancel(launch); // Failure/timeout cleanup only; never normal-END proof.
      const end = performance.now() + 8000;
      while (!host.observeClosure(launch) && performance.now() < end) await Bun.sleep(10);
      positive = host.isClosureOf(launch, host.observeClosure(launch));
      expect(positive).toBe(true);
    } else if (!launch) positive = true;
    spawn.mockRestore();
    writeFileSync("/private/tmp/task5-source-entry-observation.json", JSON.stringify({ root, pid: child?.pid, exitCode: child?.exitCode,
      signalCode: child?.signalCode, workerCompletion: completion?.facts(), normalWorkerClose, diagnostic, positiveClosure: positive }, null, 2));
    if (positive) rmSync(root, { recursive: true, force: true });
  }
}, 20000);

test.each([
  { args: ["--runtime-process-personal-worker-v1", "extra"] },
  { args: ["--runtime-process-personal-worker-v1"] },
  { args: ["--runtime-process-unknown-v1"] },
])("actual early role refuses malformed or descriptor-free invocation $args", ({ args }) => {
  const child = Bun.spawnSync([process.execPath, new URL("../src/main.ts", import.meta.url).pathname, ...args], {
    env: { PATH: "/usr/bin:/bin", SYNTHETIC_AMBIENT_TOKEN: "not-a-credential", SSH_AUTH_SOCK: "/invalid-synthetic" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  expect(child.exitCode).toBe(78); expect(child.stdout.toString()).toBe(""); expect(child.stderr.toString()).toBe("");
});

// One changed-composition gate. An absent earliest parent fact stops downstream
// compiled qualification; a loader timeout is never counted as behavioral RED.
test.skipIf(process.platform !== "darwin")("Task5 changed fixed composition relocated compiled initial-entry gate", async () => {
  const root = realpathSync(mkdtempSync("/private/tmp/task5-compiled-gate-"));
  const project = resolve(import.meta.dir, "..");
  const runtime = realpathSync(join(project, "../flyclaw-runtime"));
  const revision = (cwd: string) => {
    const result = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error("fixture provenance unavailable");
    return result.stdout.toString().trim();
  };
  const dirty = (cwd: string) => Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all"], { cwd, stdout: "pipe" }).stdout.length > 0;
  const harness = `import { createFixedPersonalRuntimeLauncher } from "./accounts/personal-tools/fixed-runtime-launch.ts";
import { writeFileSync, renameSync } from "node:fs";
${observeWorkerCompletion.toString()}
export async function runCli(args:string[]) {
 if(args.length===1&&args[0]==="--fixture-loader-probe-v1")return {code:0,stdout:"task5-relocated-loader-v1"};
 const root=args[0]!;
 const fact=(name:string,value:unknown)=>{writeFileSync(root+"/"+name+".tmp",JSON.stringify(value));renameSync(root+"/"+name+".tmp",root+"/"+name);};
 fact("first-parent-fact",{phase:"actual-main-cli",pid:process.pid});
 // Test-only observer precedent; compiled interception remains unqualified until
 // this actual gate runs. Missing bun:test/capture must fail, never infer a child.
 const {spyOn}=await import("bun:test"),cp=await import("node:child_process");
 const deadlineAt=Date.now()+10000;
 const host=createFixedPersonalRuntimeLauncher(root),launch=host.prepare(deadlineAt),endpoint=host.connection(launch);
 const spawn=spyOn(cp,"spawn");let completion;let boot="",failure="",success=false,normalWorkerClose=false;
 try {
  host.start(launch);const worker=spawn.mock.results.at(-1)?.value;
  if(!(worker instanceof cp.ChildProcess)||!worker.pid||worker.pid<=0)throw new Error("original worker observation unavailable");
  completion=observeWorkerCompletion(worker,deadlineAt);spawn.mockRestore();
  while(boot.length<16)boot+=new TextDecoder().decode(await host.read(endpoint));
  if(boot!=="VLW1RDY\\nVLW1NA!\\n")throw new Error("invalid boot");
  for(const part of ["V","LW1","END\\n"])await host.write(endpoint,new TextEncoder().encode(part));
  await completion.requireNormalClose();normalWorkerClose=true;
  if(!await host.read(endpoint).then(()=>false,error=>error.message==="IO_CLOSED"))throw new Error("terminal endpoint not closed");
  const end=performance.now()+8000;while(!host.observeClosure(launch)&&performance.now()<end)await Bun.sleep(10);
  if(!host.isClosureOf(launch,host.observeClosure(launch)))throw new Error("positive closure unavailable");
  if(!await host.write(endpoint,new TextEncoder().encode("late")).then(()=>false,error=>error.message==="IO_CLOSED"))throw new Error("late write accepted");
  success=true;
 }catch(error){failure=(error as Error).message;}
 finally {
  spawn.mockRestore();
  if(!success){host.cancel(launch);const end=performance.now()+8000;while(!host.observeClosure(launch)&&performance.now()<end)await Bun.sleep(10);}
 }
 fact("result",{boot,failure,positiveClosure:host.isClosureOf(launch,host.observeClosure(launch)),normalWorkerClose,worker:completion?.facts()??null});
 return {code:failure?78:0};
}`;
  const built = join(root, "built"), relocated = join(root, "relocated-voxloom");
  const result = await buildFixture({ config: { entrypoints: [join(project, "src/main.ts")], target: "bun", compile: { outfile: built },
    define: { VOXLOOM_BINARY_MODE: JSON.stringify("compiled"), VOXLOOM_VERSION: JSON.stringify(JSON.parse(readFileSync(join(project, "package.json"), "utf8")).version),
      VOXLOOM_SOURCE_REVISION: JSON.stringify(revision(project)), VOXLOOM_SOURCE_DIRTY: String(dirty(project)),
      VOXLOOM_RUNTIME_SOURCE_REVISION: JSON.stringify(revision(runtime)), VOXLOOM_RUNTIME_SOURCE_DIRTY: String(dirty(runtime)) },
    }, plugins: [{ name: "fixed-boot-parent-observation-only", rules: [{
      kind: "onLoad", filter: /\/cli\.ts$/.source, result: { contents: harness, loader: "ts" },
    }] }],
  });
  expect(result.success, result.logs.join("\n")).toBe(true); renameSync(built, relocated);
  const binarySHA256 = createHash("sha256").update(readFileSync(relocated)).digest("hex");
  // Qualify these exact relocated bytes once before starting the worker's
  // original deadlines. This marker is distinct from actual-main-cli evidence;
  // neither a loader exit nor its marker can satisfy the worker/closure gate.
  const loader = Bun.spawnSync([relocated, "--fixture-loader-probe-v1"], {
    cwd: "/private/tmp", env: { SYNTHETIC_AMBIENT_TOKEN: "not-a-credential", SSH_AUTH_SOCK: "/synthetic-no-socket" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 30000,
  });
  const loaderContext = JSON.stringify({ phase: "relocated-loader-qualification", binarySHA256, pid: loader.pid,
    code: loader.exitCode, signal: loader.signalCode, stdout: loader.stdout.toString(), stderr: loader.stderr.toString() });
  expect(loader.exitCode, loaderContext).toBe(0);
  expect(loader.signalCode, loaderContext).toBeUndefined();
  expect(loader.stdout.toString(), loaderContext).toBe("task5-relocated-loader-v1\n");
  expect(loader.stderr.toString(), loaderContext).toBe("");
  expect(existsSync(join(root, "first-parent-fact"))).toBe(false);
  const child = cp.spawn(relocated, [root], { cwd: "/private/tmp", env: { SYNTHETIC_AMBIENT_TOKEN: "not-a-credential", SSH_AUTH_SOCK: "/synthetic-no-socket" }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "", stdout = "", didClose = false;
  child.stderr?.on("data", bytes => { stderr += String(bytes).slice(0,4096); }); child.stdout?.on("data", bytes => { stdout += String(bytes).slice(0,4096); });
  const close = new Promise<void>(resolve => child.once("close", () => { didClose = true; resolve(); }));
  const started = performance.now(); let sample: string | null = null;
  try {
    while (!existsSync(join(root, "first-parent-fact")) && !didClose && performance.now()-started<5000) await Bun.sleep(10);
    if (!existsSync(join(root, "first-parent-fact"))) {
      if (!didClose && child.pid) {
        const samplePath = join(root, "sample.txt");
        const sampled = Bun.spawnSync(["/usr/bin/sample", String(child.pid), "1", "1", "-file", samplePath], { timeout: 2000, stdout: "pipe", stderr: "pipe" });
        sample = existsSync(samplePath) ? readFileSync(samplePath,"utf8") : sampled.stderr.toString();
      }
      throw new Error("compiled initial entry unavailable before earliest parent fact; phase UNKNOWN");
    }
    while(!didClose && performance.now()-started<19000)await Bun.sleep(10);
    expect(didClose).toBe(true); expect(existsSync(join(root,"result"))).toBe(true);
    const completed = JSON.parse(readFileSync(join(root,"result"),"utf8"));
    expect(completed).toMatchObject({ boot:"VLW1RDY\nVLW1NA!\n", failure:"", positiveClosure:true, normalWorkerClose:true,
      worker:{closed:true,exitCode:0,signalCode:null,forced:false} });
    expect(completed.worker.pid).toBeGreaterThan(0); expect(completed.worker.pid).not.toBe(child.pid);
    expect(child.exitCode).toBe(0);
  } finally {
    if (!didClose) child.kill("SIGKILL");
    await close;
    writeFileSync("/private/tmp/task5-compiled-initial-gate.json", JSON.stringify({ root, binarySHA256, pid: child.pid,
      exitCode: child.exitCode, signalCode: child.signalCode, closeAwaited: didClose, firstFact: existsSync(join(root,"first-parent-fact")),
      result: existsSync(join(root,"result"))?JSON.parse(readFileSync(join(root,"result"),"utf8")):null, stdout,stderr,sample },null,2));
  }
}, 90000);
