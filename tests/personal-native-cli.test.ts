import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { createDwsProviderRuntime, type DwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { createNativeCliHost, type NativeCliOutcome } from "../src/accounts/personal-tools/native-cli-host.ts";
import { getPersonalIsolationCapabilities } from "../src/accounts/personal-tools/isolation.ts";
import { materializeNativeCliBin, startNativeCliSocketServer, type NativeCliWireResult } from "../src/executor/native-cli-process.ts";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const identity = { subjectId: "user1", organizationId: "corp1", displayName: "Lin" };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
const runtimes: DwsProviderRuntime[] = [];
const servers: Array<{ close(): Promise<void> | void }> = [];
// Seatbelt rejects executables under /private/var and only execs the literal
// pinned binary, so the sandboxed fake is a clang-compiled C probe living in the
// gitignored tests/fixtures scratch area, never a shebang script in tmpdir.
const fixtures = realpathSync(join(import.meta.dir, "fixtures"));
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

/** FAKE DWS. Mode comes from the `mode` file next to it; every call's argv is appended to argv.log. */
function fakeScript(dir: string, probe: string | null): string {
  return `#!/bin/sh
D="${dir}"
if [ -w "$D" ]; then printf '%s\\n' "$*" >> "$D/argv.log"; fi
echo "CONFIG=$DWS_CONFIG_DIR" 
echo "HOME=$HOME"
case "$MODE_PROBE" in "") ;; esac
${probe === null ? "" : `if cat "${probe}" >/dev/null 2>&1; then echo "PROBE=read"; else echo "PROBE=denied"; fi`}
MODE=$(cat "$D/mode" 2>/dev/null || echo ok)
case "$MODE" in
  fail) echo "boom" >&2; exit 3 ;;
  slow) echo $$ > "$D/parent.pid"; sleep 30 & echo $! > "$D/child.pid"; wait ;;
esac
case "$1 $2" in
  "--profile "*) shift 2 ;;
esac
case "$1 $2" in
  "doc search") echo '{"success":true,"result":[{"title":"Plan","nodeId":"n1"}]}' ;;
  *) echo "unexpected" >&2; exit 9 ;;
esac
`;
}

function fixture(options: { configured?: boolean; sandbox?: boolean; connect?: "A" | "B" | "both" | "none"; probe?: string | null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-native-cli-"))); roots.push(root);
  const fake = join(root, "fake"); mkdirSync(fake, { mode: 0o755 });
  let binary: string; let sha: string;
  if (options.sandbox) {
    const scratch = realpathSync(mkdtempSync(join(fixtures, ".native-cli-fake-"))); roots.push(scratch);
    const probe = options.probe ?? null;
    const source = join(scratch, "fake-dws.c");
    writeFileSync(source, [
      "#include <stdio.h>", "#include <stdlib.h>", "#include <fcntl.h>", "#include <unistd.h>",
      "int main(void) {",
      "  const char *config = getenv(\"DWS_CONFIG_DIR\"); const char *home = getenv(\"HOME\");",
      "  printf(\"CONFIG=%s\\n\", config ? config : \"\"); printf(\"HOME=%s\\n\", home ? home : \"\");",
      "#ifdef PROBE_PATH",
      "  int fd = open(PROBE_PATH, O_RDONLY);",
      "  if (fd >= 0) { close(fd); printf(\"PROBE=read\\n\"); } else { printf(\"PROBE=denied\\n\"); }",
      "#endif",
      "  fflush(stdout); return 0;", "}", "",
    ].join("\n"), { mode: 0o600 });
    binary = join(scratch, "dws");
    const cc = Bun.spawnSync(["/usr/bin/clang", "-O0", ...(probe === null ? [] : [`-DPROBE_PATH="${probe}"`]), source, "-o", binary],
      { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe" });
    if (cc.exitCode !== 0) throw new Error(`clang fake failed: ${cc.stderr.toString()}`);
    chmodSync(binary, 0o755);
    sha = createHash("sha256").update(readFileSync(binary)).digest("hex");
  } else {
    const script = fakeScript(fake, options.probe ?? null);
    binary = join(fake, "dws"); writeFileSync(binary, script); chmodSync(binary, 0o755);
    sha = createHash("sha256").update(script).digest("hex");
  }
  const env: Record<string, string> = options.configured === false ? {} : { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha };
  if (options.sandbox) env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX = "required";
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
  const generations = new Map<string, number>();
  const connect = (userId: string) => {
    const claim = store.claimProvider(userId, "dws", "auth");
    const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt);
    store.activateCandidate(claim, attempt, candidate.generation, identity, [{ id: "dws", ready: true, reason: null }]);
    store.releaseClaim(claim);
    createPersonalCredentialDirs(root).ensureGenerationDir(userId, "dws", candidate.generation);
    generations.set(userId, candidate.generation);
    return candidate.generation;
  };
  const wanted = options.connect ?? "A";
  if (wanted === "A" || wanted === "both") connect(USER_A);
  if (wanted === "B" || wanted === "both") connect(USER_B);
  const runtime = createDwsProviderRuntime({ platformRoot: root, store, env }); runtimes.push(runtime);
  const host = createNativeCliHost({ store, runtime });
  const mode = (value: string) => writeFileSync(join(fake, "mode"), value);
  const argvLog = () => (existsSync(join(fake, "argv.log")) ? readFileSync(join(fake, "argv.log"), "utf8").split("\n").filter(Boolean) : []);
  const open = () => {
    const db = new Database(join(root, "control", "personal-tools.sqlite"), { readonly: true });
    try {
      return {
        intents: (db.query("SELECT count(*) AS n FROM personal_process_intents WHERE closed_at IS NULL").get() as { n: number }).n,
        claims: (db.query("SELECT count(*) AS n FROM personal_provider_claims WHERE released_at IS NULL").get() as { n: number }).n,
      };
    } finally { db.close(); }
  };
  const run = (userId: string, argv: readonly string[], extra: { signal?: AbortSignal; deadlineMs?: number } = {}) =>
    host.execute({ userId, cli: "dws", argv, signal: extra.signal ?? new AbortController().signal,
      deadlineAt: Date.now() + (extra.deadlineMs ?? 8_000), runTag: `native-${randomUUID()}` });
  return { root, fake, store, runtime, host, generations, mode, argvLog, open, run };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean, label: string, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error("timeout: " + label); await Bun.sleep(25); }
}

describe("native CLI host: personal environment", () => {
  test("the real child receives the caller's own generation directory and closes the lifecycle", async () => {
    const f = fixture();
    const outcome = await f.run(USER_A, ["doc", "search", "--query", "plan"]);
    const generation = f.generations.get(USER_A)!;
    expect(outcome.status).toBe("completed");
    expect(outcome.returncode).toBe(0);
    expect(outcome.stdout).toContain(`/dws/generation-${generation}/config`);
    expect(outcome.stdout).toContain(`HOME=/`);
    // The host supplies the identity selector; the model argv follows it untouched.
    expect(f.argvLog()[0]).toBe(`--profile ${identity.organizationId}:${identity.subjectId} doc search --query plan`);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });

  test("stdout, stderr and the exit code are preserved", async () => {
    const f = fixture();
    f.mode("fail");
    const outcome = await f.run(USER_A, ["doc", "search"]);
    expect(outcome.status).toBe("failed");
    expect(outcome.returncode).toBe(3);
    expect(outcome.stderr).toContain("boom");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });

  test("A/B runs never mix: each child sees only its own user directory", async () => {
    const f = fixture({ connect: "both" });
    const [a, b] = await Promise.all([f.run(USER_A, ["doc", "search"]), f.run(USER_B, ["doc", "search"])]);
    const ga = f.generations.get(USER_A)!; const gb = f.generations.get(USER_B)!;
    expect(a.stdout).toContain(`${USER_A}/dws/generation-${ga}/config`);
    expect(a.stdout).not.toContain(`${USER_B}/dws/generation-${gb}`);
    expect(b.stdout).toContain(`${USER_B}/dws/generation-${gb}/config`);
    expect(b.stdout).not.toContain(`${USER_A}/dws/generation-${ga}`);
  });

  test("sandboxed: another user's credential directory is not readable by the child", async () => {
    if (!getPersonalIsolationCapabilities("darwin").backendAvailable) return;
    const plain = fixture({ connect: "both" });
    const secret = join(plain.root, "personal-auth", USER_B, "dws", `generation-${plain.generations.get(USER_B)}`, "config", "probe-secret");
    mkdirSync(join(secret, ".."), { recursive: true }); chmodSync(join(secret, ".."), 0o700);
    writeFileSync(secret, "B-SECRET-42", { mode: 0o600 });
    const f = fixture({ connect: "both", sandbox: true, probe: secret });
    const outcome = await f.run(USER_A, ["doc", "search"]);
    expect(outcome.stdout).toContain("PROBE=denied");
    expect(outcome.stdout).not.toContain("B-SECRET-42");
  });

  test("missing CLI, missing account and forbidden argv are explainable without spawning", async () => {
    const unconfigured = fixture({ configured: false });
    const a = await unconfigured.run(USER_A, ["doc", "search"]);
    expect(a.status).toBe("failed");
    expect(a.reason).toBe("dws_not_ready");
    expect(unconfigured.argvLog()).toEqual([]);

    const noAccount = fixture({ connect: "none" });
    const b = await noAccount.run(USER_A, ["doc", "search"]);
    expect(b.status).toBe("failed");
    expect(b.reason).toBe("dws_account_missing");
    expect(noAccount.argvLog()).toEqual([]);

    const f = fixture();
    const c = await f.run(USER_A, ["--profile", "evil:x", "doc", "search"]);
    expect(c.status).toBe("failed");
    expect(c.reason).toBe("native_cli_arg_forbidden");
    const d = await f.run(USER_A, ["--yes", "doc", "search"]);
    expect(d.reason).toBe("native_cli_arg_forbidden");
    expect(f.argvLog()).toEqual([]);
  });

  test("cancellation terminates the child process group", async () => {
    const f = fixture();
    f.mode("slow");
    const controller = new AbortController();
    const pending = f.run(USER_A, ["doc", "search"], { signal: controller.signal });
    await until(() => existsSync(join(f.fake, "parent.pid")), "child start");
    const parent = Number(readFileSync(join(f.fake, "parent.pid"), "utf8"));
    controller.abort();
    const outcome: NativeCliOutcome = await pending;
    expect(outcome.status).toBe("cancelled");
    await until(() => !alive(parent), "child exit");
    expect(alive(parent)).toBe(false);
  });
});

describe("native CLI transport: executor forwarder to parent route", () => {
  test.each(["dws", "a1", "gh"] as const)("a shell child resolving %s through PATH reaches the parent route", async (cli) => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-transport-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const seen: Array<{ runRef: string; cli: string; argv: string[] }> = [];
    const server = startNativeCliSocketServer({
      socketPath,
      hasRun: (runRef) => runRef === "run-a",
      route: async (request) => {
        seen.push(request);
        const result: NativeCliWireResult = request.argv.includes("boom")
          ? { status: "failed", stdout: "", stderr: "boom", returncode: 3, truncated: false, reason: null }
          : { status: "completed", stdout: `via-parent ${request.runRef} ${request.argv.join(" ")}`, stderr: "", returncode: 0, truncated: false, reason: null };
        return result;
      },
    });
    servers.push(server);
    const binDir = materializeNativeCliBin({ executorRoot, socketPath, bun: process.execPath });
    const workspace = join(executorRoot, "workspaces", "personal", "run-a");
    mkdirSync(workspace, { recursive: true });
    const envPath = { ...process.env, PATH: `${binDir}:/usr/bin:/bin` };
    const runSh = async (script: string, cwd: string) => {
      const child = Bun.spawn(["sh", "-c", script], { cwd, env: envPath, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { stdout, stderr, exitCode };
    };
    const proc = await runSh(`${cli} doc search`, workspace);
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout).toContain("via-parent run-a doc search");
    expect(seen).toEqual([{ runRef: "run-a", cli, argv: ["doc", "search"] }]);

    const unknown = join(executorRoot, "workspaces", "personal", "run-z");
    mkdirSync(unknown, { recursive: true });
    const refused = await runSh(`${cli} doc search`, unknown);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("native_cli_run_unknown");

    const failing = await runSh(`${cli} boom`, workspace);
    expect(failing.exitCode).toBe(3);
    expect(failing.stderr).toContain("boom");
  });
});
