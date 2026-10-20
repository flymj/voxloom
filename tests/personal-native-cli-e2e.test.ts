import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
// C3 e2e: a real shell child of the executor PATH resolves `dws` to the forwarder,
// which reaches the executor-local socket and replays the parent-owned outcome.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PARENT_METHODS } from "../src/executor/link-server.ts";
import { setupExecutorNativeCli, type NativeCliWireResult } from "../src/executor/native-cli-process.ts";

const roots: string[] = [];
const closers: Array<{ close(): Promise<void> | void }> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c.close();
  for (const p of roots.splice(0)) removeBuiltinFixture(p);
});

describe("personal native CLI e2e", () => {
  test("executor PATH forwarder reaches parent route with cwd run identity", async () => {
    expect((PARENT_METHODS as Record<string, string>).nativeCli).toBe("personal.nativeCli");
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const seen: Array<{ runRef: string; cli: string; argv: string[] }> = [];
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: (runRef) => runRef === "run-e2e",
      route: async (request) => {
        seen.push(request);
        // Not in old fixed action table: custom ping must succeed natively.
        if (request.cli === "dws" && request.argv.join(" ") === "custom ping") {
          return { status: "completed", stdout: "pong-native\n", stderr: "", returncode: 0, truncated: false, reason: null };
        }
        return { status: "failed", stdout: "", stderr: "unknown", returncode: 9, truncated: false, reason: null };
      },
    });
    closers.push(wiring);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("pong-native");
    expect(stderr).toBe("");
    expect(seen).toEqual([{ runRef: "run-e2e", cli: "dws", argv: ["custom", "ping"] }]);
  });

  test("unknown run and failing CLI propagate concrete reasons and exit codes", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: (runRef) => runRef === "run-e2e",
      route: async () => ({ status: "failed", stdout: "", stderr: "boom", returncode: 3, truncated: false, reason: null }),
    });
    closers.push(wiring);
    const unknownDir = join(executorRoot, "workspaces", "personal", "run-unknown");
    mkdirSync(unknownDir, { recursive: true });
    const refused = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: unknownDir,
      env: { ...process.env, PATH: `${wiring.binDir}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out1, err1, code1] = await Promise.all([
      new Response(refused.stdout).text(),
      new Response(refused.stderr).text(),
      refused.exited,
    ]);
    expect(code1).not.toBe(0);
    expect(err1).toContain("native_cli_run_unknown");
    expect(out1).toBe("");

    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const failing = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out2, err2, code2] = await Promise.all([
      new Response(failing.stdout).text(),
      new Response(failing.stderr).text(),
      failing.exited,
    ]);
    expect(code2).toBe(3);
    expect(err2).toContain("boom");
    expect(out2).toBe("");
  });

  test("unconfigured native host falls through to the real PATH CLI", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: () => true,
      route: async () => ({
        status: "failed", stdout: "", stderr: "", returncode: null, truncated: false,
        reason: "native_cli_unconfigured",
      }),
    });
    closers.push(wiring);
    // A real `dws` later on PATH: the forwarder must replay it instead of shadowing.
    const realBin = join(executorRoot, "real-bin");
    mkdirSync(realBin, { recursive: true });
    const realDws = join(realBin, "dws");
    writeFileSync(realDws, "#!/bin/sh\necho real-dws \"$@\"\n");
    chmodSync(realDws, 0o755);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:${realBin}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("real-dws custom ping");
    expect(stderr).toContain("native_cli_fell_through native_cli_unconfigured");
  });

  test("authorization refusal fails closed: the real PATH CLI never runs", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: () => true,
      route: async () => ({
        status: "failed", stdout: "", stderr: "", returncode: null, truncated: false,
        reason: "native_cli_requires_single_user_local_mode",
      }),
    });
    closers.push(wiring);
    const realBin = join(executorRoot, "real-bin");
    mkdirSync(realBin, { recursive: true });
    const realDws = join(realBin, "dws");
    writeFileSync(realDws, "#!/bin/sh\necho real-dws \"$@\"\n");
    chmodSync(realDws, 0o755);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:${realBin}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("native_cli_requires_single_user_local_mode");
    expect(stdout).toBe("");
  });

  test("transport death mid-route fails closed instead of replaying", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    let entered!: () => void;
    const routeEntered = new Promise<void>(resolve => { entered = resolve; });
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: () => true,
      route: () => { entered(); return new Promise<NativeCliWireResult>(() => {}); },
    });
    closers.push(wiring);
    const realBin = join(executorRoot, "real-bin");
    mkdirSync(realBin, { recursive: true });
    const realDws = join(realBin, "dws");
    writeFileSync(realDws, "#!/bin/sh\necho real-dws \"$@\"\n");
    chmodSync(realDws, 0o755);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:${realBin}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    // Exercise a dispatched command losing transport, not a slow child finding no socket at startup.
    await routeEntered;
    await wiring.close();
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(5);
    expect(stderr).toContain("native_cli_transport_closed");
    expect(stdout).toBe("");
  });

  test("deployment refusal without a real CLI stays visible as 127", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: () => true,
      route: async () => ({
        status: "failed", stdout: "", stderr: "", returncode: null, truncated: false,
        reason: "native_cli_unconfigured",
      }),
    });
    closers.push(wiring);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(127);
    expect(stderr).toContain("native_cli_unconfigured");
    expect(stdout).toBe("");
  });

  test("a PATH replay never smuggles confirmation flags", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: () => true,
      route: async () => ({
        status: "failed", stdout: "", stderr: "", returncode: null, truncated: false,
        reason: "native_cli_unconfigured",
      }),
    });
    closers.push(wiring);
    const realBin = join(executorRoot, "real-bin");
    mkdirSync(realBin, { recursive: true });
    const realDws = join(realBin, "dws");
    writeFileSync(realDws, "#!/bin/sh\necho real-dws \"$@\"\n");
    chmodSync(realDws, 0o755);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws --yes custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:${realBin}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(5);
    expect(stderr).toContain("native_cli_arg_forbidden");
    expect(stdout).toBe("");
  });

  test("large routed output survives the socket write drain", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const payload = `${"x".repeat(700_000)}\nEND`;
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: () => true,
      route: async () => ({ status: "completed", stdout: payload, stderr: "", returncode: 0, truncated: false, reason: null }),
    });
    closers.push(wiring);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws custom ping"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${wiring.binDir}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toBe(payload);
    expect(stderr).toBe("");
  });

  test("routed refusals replay as exit 5 and lifecycle outcomes carry their stderr markers", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-e2e-")));
    roots.push(executorRoot);
    const wiring = setupExecutorNativeCli({
      executorRoot,
      hasRun: () => true,
      route: async (request) => {
        const kind = request.argv[0];
        if (kind === "refuse") return { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: "native_cli_requires_single_user_local_mode" };
        if (kind === "cut") return { status: "completed", stdout: "head\n", stderr: "", returncode: 0, truncated: true, reason: null };
        if (kind === "stop") return { status: "cancelled", stdout: "", stderr: "", returncode: null, truncated: false, reason: null };
        return { status: "cleanup_pending", stdout: "", stderr: "", returncode: null, truncated: false, reason: null };
      },
    });
    closers.push(wiring);
    const workspace = join(executorRoot, "workspaces", "personal", "run-e2e");
    mkdirSync(workspace, { recursive: true });
    const run = async (arg: string) => {
      const child = Bun.spawn(["sh", "-c", `dws ${arg}`], {
        cwd: workspace,
        env: { ...process.env, PATH: `${wiring.binDir}:/usr/bin:/bin` },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    };
    const refused = await run("refuse");
    expect(refused.exitCode).toBe(5);
    expect(refused.stderr).toContain("native_cli_requires_single_user_local_mode");
    const cut = await run("cut");
    expect(cut.exitCode).toBe(0);
    expect(cut.stdout).toBe("head\n");
    expect(cut.stderr).toContain("native_cli_output_truncated");
    const stopped = await run("stop");
    expect(stopped.exitCode).toBe(130);
    expect(stopped.stderr).toContain("native_cli_cancelled");
    const cleaning = await run("clean");
    expect(cleaning.exitCode).toBe(1);
    expect(cleaning.stderr).toContain("native_cli_cleanup_pending");
  });
});

test("per-run plugin aliases isolate bindings from cwd and never replay ambient CLI on refusal",async()=>{
 const processModule=await import("../src/executor/native-cli-process.ts");
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-shim-")));roots.push(root);
 const ambient=join(root,"ambient");mkdirSync(ambient);writeFileSync(join(ambient,"fourth"),"#!/bin/sh\necho AMBIENT-MUST-NOT-RUN\n",{mode:0o755});
 const seen:any[]=[];let revoked=false;
 const wiring=setupExecutorNativeCli({executorRoot:root,hasRun:()=>true,route:async()=>{throw Error("legacy_must_not_run");},pluginRoute:async(request:any)=>{seen.push(request);return revoked?{status:"failed",stdout:"",stderr:"",returncode:null,truncated:false,reason:"native_cli_unconfigured"}:{status:"completed",stdout:request.bindingId,stderr:"",returncode:0,truncated:false,reason:null};}} as any);closers.push(wiring);
 const create=(runRef:string)=>processModule.materializePluginCliBin({executorRoot:root,socketPath:wiring.socketPath,bun:process.execPath,runRef,bindings:[{id:`binding-${runRef}`,alias:"fourth"}]});
 const a=create("a"),b=create("b");
 async function invoke(dir:string){const child=Bun.spawn(["/bin/sh","-c","fourth read"],{cwd:"/private/tmp",env:{...process.env,PATH:`${dir}:${ambient}:/usr/bin:/bin`},stdout:"pipe",stderr:"pipe"});return {code:await child.exited,out:await new Response(child.stdout).text(),err:await new Response(child.stderr).text()};}
 const both=await Promise.all([invoke(a.prependPath[0]),invoke(b.prependPath[0])]);expect(both.map(r=>r.out)).toEqual(["binding-a","binding-b"]);expect(seen.map(r=>r.runRef).sort()).toEqual(["a","b"]);
 revoked=true;const refusal=await invoke(a.prependPath[0]);expect(refusal.code).not.toBe(0);expect(refusal.out).toBe("");expect(refusal.err).not.toContain("fell_through");
 await wiring.close();const disconnected=await invoke(b.prependPath[0]);expect(disconnected.code).not.toBe(0);expect(disconnected.out).toBe("");
 chmodSync(a.prependPath[0],0o700);chmodSync(b.prependPath[0],0o700);
});


for (const fallback of [false,true]) test(`legacy stdin survives ${fallback ? 'PATH replay' : 'exact-limit socket transport'}`, async () => {
  const {NATIVE_CLI_MAX_STDIN_BYTES}=await import('../src/executor/native-cli-stdin.ts');
  const {createHash}=await import('node:crypto');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'legacy-stdin-')));roots.push(root);
  const body=Buffer.alloc(fallback?65000:NATIVE_CLI_MAX_STDIN_BYTES);for(let i=0;i<body.length;i++)body[i]=i%256;
  const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');let calls=0;
  const wiring=setupExecutorNativeCli({executorRoot:root,hasRun:()=>true,route:async request=>{
    calls++;expect(digest(Buffer.from(request.stdinBase64!,'base64'))).toBe(digest(body));
    return fallback?{status:'failed',stdout:'',stderr:'',returncode:null,truncated:false,reason:'native_cli_unconfigured'}
      :{status:'completed',stdout:digest(Buffer.from(request.stdinBase64!,'base64')),stderr:'',returncode:0,truncated:false,reason:null};
  }});closers.push(wiring);
  const real=join(root,'real');mkdirSync(real);writeFileSync(join(real,'dws'),'#!/bin/sh\nexec /bin/cat\n',{mode:0o755});
  const cwd=join(root,'workspaces/personal/run-stdin');mkdirSync(cwd,{recursive:true});
  const child=Bun.spawn(['dws','doc','+create','--content','-'],{cwd,env:{...process.env,PATH:`${wiring.binDir}:${real}:/usr/bin:/bin`},stdin:body,stdout:'pipe',stderr:'pipe'});
  const [out,err,code]=await Promise.all([new Response(child.stdout).arrayBuffer(),new Response(child.stderr).text(),child.exited]);
  expect(code).toBe(0);expect(calls).toBe(1);
  if(fallback){expect(digest(new Uint8Array(out))).toBe(digest(body));expect(err).toContain('native_cli_fell_through');}
  else {expect(Buffer.from(out).toString()).toBe(digest(body));expect(err).toBe('');}
});
