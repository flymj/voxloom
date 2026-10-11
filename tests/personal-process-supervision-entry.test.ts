import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { buildFixture } from "./helpers/isolated-build.ts";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Real ProcessHost and actual Vox main reserved-role dispatch. These programs hold
// no credentials, fork no descendants and do not qualify reverse containment.
// The compiled fixture substitutes ONLY ordinary cli.ts, not main or lifecycle code.
const supported = process.platform === "darwin";
const bun = realpathSync(process.execPath);
const project = resolve(import.meta.dir, "..");
let root: string, consumer: string, parent: string, compiled: string;
function live(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}
async function until(check: () => boolean, ms = 8000) {
  const end = performance.now() + ms;
  while (!check()) { if (performance.now() > end) throw new Error("bounded entry fixture timed out"); await Bun.sleep(10); }
}
function state(work: string) {
  const db = new Database(join(work, "control/personal-tools.sqlite"), { readonly: true });
  try { return db.query("SELECT phase,closed_at FROM personal_process_intents").get() as { phase: string; closed_at: number | null }; }
  finally { db.close(); }
}
function guardianPid(pid: number) {
  const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,command="], { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe" });
  const rows = ps.stdout.toString().split("\n");
  const match = rows.map(row => row.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).find(m => m && Number(m[2]) === pid && m[3]!.includes("--runtime-process-guardian-v1"));
  return match ? Number(match[1]) : 0;
}
beforeAll(async () => {
  if (!supported) return;
  root = realpathSync(mkdtempSync(join(tmpdir(), "vox-process-entry-")));
  consumer = join(root, "native-consumer"); parent = join(root, "parent.ts"); compiled = join(root, "relocated-voxloom");
  const c = join(root, "consumer.c");
  writeFileSync(c, `#include <unistd.h>\n#include <fcntl.h>\n#include <signal.h>\n#include <stdlib.h>\n#include <stdio.h>\n#include <string.h>\nextern char **environ;\nint main(int argc,char **argv){write(2,"fixture-C-enter\\n",16);int bound=getdtablesize();fprintf(stderr,"fixture-C-limit:%d\\n",bound);fflush(stderr);int extra=0,envc=0;for(int fd=3;fd<getdtablesize();fd++)if(fcntl(fd,F_GETFD)>=0)extra++;write(2,"fixture-C-scanned\\n",18);for(char **e=environ;*e;e++)envc++;char b;int eof=read(0,&b,1)==0;char cwd[4096];getcwd(cwd,sizeof(cwd));char temporary[4096];int count=snprintf(temporary,sizeof(temporary),"%s.tmp",argv[1]);if(count<0||count>=sizeof(temporary))return 74;FILE *f=fopen(temporary,"w");if(!f)return 74;int wrote=fprintf(f,"{\\"pid\\":%d,\\"extra\\":%d,\\"envc\\":%d,\\"eof\\":%d,\\"synthetic\\":%d,\\"cwd\\":\\"%s\\"}",getpid(),extra,envc,eof,getenv("SYNTHETIC_ONLY")&&!strcmp(getenv("SYNTHETIC_ONLY"),"present"),cwd);usleep(50000);int closed=fclose(f);if(wrote<0||closed!=0||rename(temporary,argv[1])!=0)return 74;signal(SIGTERM,SIG_IGN);puts("synthetic-running");fflush(stdout);while(access(argv[2],F_OK)!=0)usleep(10000);return 0;}\n`);
  const cc = Bun.spawnSync(["/usr/bin/clang", c, "-o", consumer], { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe" });
  expect(cc.exitCode, cc.stderr.toString()).toBe(0);
  const harness = `import { installAccountTestPlugin } from ${JSON.stringify(join(project, "tests/helpers/plugin-account.ts"))};
import { PersonalControlStore } from ${JSON.stringify(join(project, "src/accounts/personal-tools/control-store.ts"))};
import { PersonalProcessHost } from ${JSON.stringify(join(project, "src/accounts/personal-tools/process-host.ts"))};
import { appendFileSync, writeFileSync, readFileSync, existsSync } from "node:fs";
export async function runCli(args: string[]) {
 const [work,consumer,mode] = args; writeFileSync(work+"/parent-phase","cli-entered"); const store=PersonalControlStore.open(work!,{isUserEnabled:()=>true});
 installAccountTestPlugin(store,"11111111-1111-4111-8111-111111111111","dws");
 const claim=store.claimProvider("11111111-1111-4111-8111-111111111111","dws","auth");
 const runId="synthetic-entry";const {generation}=store.beginCandidate(claim,runId);const intent=store.armCandidate(claim,runId,generation);
 const controller=new AbortController();
 const ack=store.acknowledgeClaimClosed.bind(store);store.acknowledgeClaimClosed=(i)=>{
  const {pid}=JSON.parse(readFileSync(work+"/facts","utf8"));
  try{process.kill(-pid,0);throw Error("group-live");}catch(e){if((e as any).code!=="ESRCH")throw e;}
  writeFileSync(work+"/positive-closure","confirmed");ack(i);
 };
 writeFileSync(work+"/parent-phase","db-armed");const host=new PersonalProcessHost({store,assertReady:()=>{}}); // ONLY credential-free fixed fixture
 const timer=setInterval(()=>{if(mode==="abort"&&existsSync(work+"/abort"))controller.abort();},10);
 try {
  const result=await host.run({intent,runId,signal:controller.signal,deadlineAt:Date.now()+15000,
   onOutput:(s,c)=>{appendFileSync(work+"/child-output",JSON.stringify([s,c])+"\\n");},
   prepared:{command:[consumer!,work+"/facts",work+"/release"],cwd:work!,environment:{SYNTHETIC_ONLY:"present"}}});
  writeFileSync(work+"/result",JSON.stringify(result));return {code:0};
 } finally{clearInterval(timer);store.close();}
}`;
  writeFileSync(parent, harness + '\nawait runCli(Bun.argv.slice(2));\n');
  const built = join(root, "built-voxloom");
  const result = await buildFixture({ config: { entrypoints: [join(project, "src/main.ts")], target: "bun", compile: { outfile: built },
    define: { VOXLOOM_BINARY_MODE: JSON.stringify("compiled") },
    }, plugins: [{ name: "bounded-synthetic-cli", rules: [{
      kind: "onLoad", filter: /\/cli\.ts$/.source, result: { contents: harness, loader: "ts" },
    }] }],
  });
  expect(result.success, result.logs.join("\n")).toBe(true);
  renameSync(built, compiled);
}, 60000);
afterAll(() => { if (root) removeAccountTestRoot(root); });

describe("actual Vox source and relocated compiled supervision (credential-free fixtures)", () => {
  test.skipIf(!supported).each(["source", "compiled"] as const)("%s: normal, abort and parent death reap consumer and guardian without private inheritance", async (mode) => {
    for (const ending of ["normal", "abort", "parent-kill"] as const) {
      const work = realpathSync(mkdtempSync(join(root, `${mode}-${ending}-`)));
      const args = mode === "source" ? [bun, parent, work, consumer, ending] : [compiled, work, consumer, ending];
      const owner = Bun.spawn(args, { env: { SYNTHETIC_AMBIENT_TOKEN: "not-a-secret", SSH_AUTH_SOCK: "synthetic-private-socket" },
        cwd: work, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const startedAt = performance.now();
      const ownerStderr = new Response(owner.stderr).text();
      let ownerExited = false;
      const ownerExit = owner.exited.then(code => { ownerExited = true; return code; });
      let pid = 0, guardian = 0;
      try {
        try { await until(() => existsSync(join(work, "facts")) || ownerExited); }
        catch (error) {
          const rows = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,pgid=,state=,command="], { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe" }).stdout.toString().split("\n");
          const ownedIds = new Set([owner.pid]);
          for (let pass = 0; pass < 8; pass++) for (const row of rows) {
            const match = row.match(/^\s*(\d+)\s+(\d+)/);
            if (match && ownedIds.has(Number(match[2]))) ownedIds.add(Number(match[1]));
          }
          const tree = rows.filter(row => ownedIds.has(Number(row.match(/^\s*(\d+)/)?.[1])));
          const samples: Record<string, string> = {};
          for (const id of [...ownedIds].slice(0, 2)) {
            const output = join(work, `sample-${id}`);
            const sampled = Bun.spawnSync(["/usr/bin/sample", String(id), "1", "1", "-file", output], { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe", timeout: 2000 });
            samples[String(id)] = existsSync(output) ? readFileSync(output, "utf8").slice(0, 18000) : sampled.stderr.toString().slice(0,1000);
          }
          const phases = { parent: existsSync(join(work, "parent-phase")) ? readFileSync(join(work, "parent-phase"), "utf8") : null,
            child: existsSync(join(work, "child-output")) ? readFileSync(join(work, "child-output"), "utf8").slice(0,4096) : null };
          // Diagnostic observation only: preserve the original 15s lifetime and
          // production 5s/300ms bounds; give the fixed deadline time to settle.
          await until(() => ownerExited, Math.max(1, 17_000 - (performance.now() - startedAt))).catch(() => {});
          if (!ownerExited) { owner.kill("SIGKILL"); await ownerExit; }
          await until(() => [...ownedIds].every(id => !live(id)), 2000).catch(() => {});
          const remainingOwned = [...ownedIds].filter(id => live(id));
          throw new Error(JSON.stringify({ reason: "pre-facts-timeout", mode, ending, tree, phases, samples, remainingOwned, exit: owner.exitCode,
            stderr: (await ownerStderr).slice(0, 4096), result: existsSync(join(work, "result")) ? readFileSync(join(work, "result"), "utf8").slice(0, 4096) : null,
            facts: existsSync(join(work, "facts")) ? readFileSync(join(work, "facts"), "utf8").slice(0, 4096) : null,
            state: existsSync(join(work, "control/personal-tools.sqlite")) ? state(work) : null }));
        }
        if (!existsSync(join(work, "facts"))) throw new Error("synthetic parent failed: " + await ownerStderr + (existsSync(join(work, "result")) ? readFileSync(join(work, "result"), "utf8") : ""));
        const facts = JSON.parse(readFileSync(join(work, "facts"), "utf8")); pid = facts.pid;
        expect(facts).toEqual({ pid, extra: 0, envc: 1, eof: 1, synthetic: 1, cwd: work });
        guardian = guardianPid(pid); expect(guardian).toBeGreaterThan(0);
        expect(live(pid)).toBe(true); expect(live(guardian)).toBe(true);
        expect(state(work)).toEqual({ phase: "spawned", closed_at: null });
        expect(existsSync(join(work, "positive-closure"))).toBe(false);
        if (ending === "parent-kill") owner.kill("SIGKILL");
        else writeFileSync(join(work, ending === "abort" ? "abort" : "release"), "finish");
        await until(() => !live(pid) && !live(guardian), 8000);
        expect(live(-pid)).toBe(false);
        await owner.exited;
        if (ending === "parent-kill") {
          expect(state(work)).toEqual({ phase: "spawned", closed_at: null });
          expect(existsSync(join(work, "positive-closure"))).toBe(false);
          expect(existsSync(join(work, "result"))).toBe(false);
        } else {
          const result = JSON.parse(readFileSync(join(work, "result"), "utf8"));
          expect(result).toMatchObject({ cleanup: "confirmed", processStatus: ending === "normal" ? "completed" : "cancelled", externalOutcome: "unverified", publicError: null });
          expect(existsSync(join(work, "positive-closure"))).toBe(true);
          expect(state(work).phase).toBe("closed"); expect(state(work).closed_at).not.toBeNull();
          expect(owner.exitCode).toBe(0);
        }
      } finally {
        writeFileSync(join(work, "release"), "cleanup");
        if (owner.exitCode === null) owner.kill("SIGKILL");
        await owner.exited;
        if (pid) await until(() => !live(pid), 16000);
        if (guardian) await until(() => !live(guardian), 16000);
      }
    }
  }, 60000);
});
