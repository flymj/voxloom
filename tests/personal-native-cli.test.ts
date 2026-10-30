import { pluginRunScope } from "./helpers/plugin-run.ts";
import {installBuiltinFixture,removeBuiltinFixture} from './helpers/plugin-builtins.ts';
import {bootstrapBuiltinPlugins} from '../src/plugins/builtin-packages.ts';
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { createDwsProviderRuntime, type DwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { createNativeCliHost, type NativeCliOutcome } from "../src/accounts/personal-tools/native-cli-host.ts";
import { getPersonalIsolationCapabilities, preparePersonalIsolation } from "../src/accounts/personal-tools/isolation.ts";
import { applyLegacyWrapperPolicy } from "../src/accounts/personal-tools/actions.ts";
import { NATIVE_CLI_FALLTHROUGH_GUARD_ENV, isNativeCliDeploymentGapReason, isNativeCliFallthroughEnvDenied } from "../src/executor/native-cli-contract.ts";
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
  for (const path of roots.splice(0)) removeBuiltinFixture(path);
});

const quoteSh = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** FAKE DWS. Mode comes from the `mode` file next to it; every call's argv is appended to argv.log. */
function fakeScript(dir: string, probe: string | null, echoLine: string | null = null): string {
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
  stdin) cat; exit 0 ;;
  output-only) printf '%s' ${quoteSh(echoLine ?? "")}; exit 0 ;;
esac
case "$1 $2" in
  "--profile "*) shift 2 ;;
esac
${echoLine === null ? "" : `printf '%s\\n' ${quoteSh(echoLine)}`}
case "$1 $2" in
  "doc search") echo '{"success":true,"result":[{"title":"Plan","nodeId":"n1"}]}' ;;
  *) echo "unexpected" >&2; exit 9 ;;
esac
`;
}

function fixture(options: { configured?: boolean; sandbox?: boolean; connect?: "A" | "B" | "both" | "none"; probe?: string | null; echo?: string } = {}) {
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
      "  int c; while ((c = getchar()) != EOF) putchar(c);\n  fflush(stdout); return 0;", "}", "",
    ].join("\n"), { mode: 0o600 });
    binary = join(scratch, "dws");
    const cc = Bun.spawnSync(["/usr/bin/clang", "-O0", ...(probe === null ? [] : [`-DPROBE_PATH="${probe}"`]), source, "-o", binary],
      { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe" });
    if (cc.exitCode !== 0) throw new Error(`clang fake failed: ${cc.stderr.toString()}`);
    chmodSync(binary, 0o755);
    sha = createHash("sha256").update(readFileSync(binary)).digest("hex");
  } else {
    const script = fakeScript(fake, options.probe ?? null, options.echo ?? null);
    binary = join(fake, "dws"); writeFileSync(binary, script); chmodSync(binary, 0o755);
    sha = createHash("sha256").update(script).digest("hex");
  }
  const env: Record<string, string> = options.configured === false ? {} : { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha };
  if (options.sandbox) env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX = "required";
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
  bootstrapBuiltinPlugins(store, {VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:sha});
  for(const user of [USER_A,USER_B])store.installations().setInstalled(user,"dws",{installed:true,expectedRevision:0,idempotencyKey:"fixture-install"});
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
  if(options.configured===false)rmSync(binary);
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
  const run = (userId: string, argv: readonly string[], extra: { stdinBase64?: string; signal?: AbortSignal; deadlineMs?: number; runScope?:ReturnType<typeof pluginRunScope> } = {}) =>
    host.execute({ userId, cli: "dws", argv, ...(extra.stdinBase64 === undefined ? {} : {stdinBase64:extra.stdinBase64}), signal: extra.signal ?? new AbortController().signal,
      deadlineAt: Date.now() + (extra.deadlineMs ?? 8_000), runTag: `native-${randomUUID()}`, runScope:extra.runScope??pluginRunScope(store,userId) });
  return { root, fake, store, runtime, host, generations, mode, argvLog, open, run,connect };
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

  test("credential-looking output is redacted: assignments, JSON, bearer and stored vendor secrets", async () => {
    const f = fixture({ echo: `token=hunter2secret "api_key": 'sk-abcdef1234567890' Authorization: Bearer bearerToken987654 VendorStoredSecret123456` });
    const generation = f.generations.get(USER_A)!;
    const credDir = join(f.root, "personal-auth", USER_A, "dws", `generation-${generation}`);
    writeFileSync(join(credDir, "leak.json"), JSON.stringify({ token: "VendorStoredSecret123456" }), { mode: 0o600 });
    const outcome = await f.run(USER_A, ["doc", "search"]);
    expect(outcome.status).toBe("completed");
    for (const secret of ["hunter2secret", "sk-abcdef1234567890", "bearerToken987654", "VendorStoredSecret123456"]) {
      expect(outcome.stdout).not.toContain(secret);
    }
    expect(outcome.stdout).toContain("[redacted]");
  });

  test("ordinary credential-related metadata remains intact and valid JSON", async () => {
    const metadata = {
      total_tokens: 1200, tokenCount: 3, secretary: "Alice", passwordResetRequired: false,
      not_a_token: "public-label", has_api_key: true, publicCredential: "login-state",
      id: "0123456789abcdef0123456789abcdef", title: "Token usage report",
    };
    const f = fixture({ echo: JSON.stringify(metadata) });
    const outcome = await f.run(USER_A, ["doc", "search"]);
    expect(outcome.status).toBe("completed");
    const line = outcome.stdout.split("\n").find(value => value.startsWith('{"total_tokens":'))!;
    expect(line).toBe(JSON.stringify(metadata));
    expect(JSON.parse(line)).toEqual(metadata);
  });

  test("complete credential labels redact snake-case and camelCase JSON values", async () => {
    const credentials = {
      accessToken: "access-token-value", refresh_token: "refresh-token-value", idToken: "id-token-value",
      authToken: "auth-token-value", oauth_token: "oauth-token-value", sessionToken: "session-token-value",
      clientSecret: "client-secret-value", app_secret: "app-secret-value", apiKey: "api-key-value",
      password: "password with spaces", passwd: "passwd-value", credential: "credential-value",
    };
    const f = fixture({ echo: JSON.stringify(credentials) });
    const outcome = await f.run(USER_A, ["doc", "search"]);
    expect(outcome.status).toBe("completed");
    for (const value of Object.values(credentials)) expect(outcome.stdout).not.toContain(value);
    const line = outcome.stdout.split("\n").find(value => value.startsWith('{"accessToken":'))!;
    expect(Object.values(JSON.parse(line))).toEqual(Array(Object.keys(credentials).length).fill("[redacted]"));
  });

  test.each([
    '{"password":"synthetic-password-prefix',
    '{"password":"synthetic-password-prefix\\',
    '{"password":"synthetic-password-prefix\\"tail\\',
    "password='synthetic-password-prefix\\",
    "password='synthetic-password-prefix\\'tail\\",
  ])("interrupted quoted credentials redact through end of output: %s", async (output) => {
    const f = fixture({ echo: output });
    f.mode("output-only");
    const outcome = await f.run(USER_A, ["doc", "search"]);
    expect(outcome.status).toBe("completed");
    expect(outcome.stdout).not.toContain("synthetic-password-prefix");
    expect(outcome.stdout).not.toContain("tail");
    expect(outcome.stdout).toContain("[redacted]");
  });

  test("quoted Authorization bearer values are redacted without matching longer field names", async () => {
    const f = fixture({ echo: '{"authorization":"Bearer synthetic-bearer-value","preauthorization":"Bearer public-label"}' });
    const outcome = await f.run(USER_A, ["doc", "search"]);
    expect(outcome.status).toBe("completed");
    expect(outcome.stdout).not.toContain("synthetic-bearer-value");
    const line = outcome.stdout.split("\n").find(value => value.startsWith('{"authorization":'))!;
    expect(JSON.parse(line)).toEqual({ authorization: "Bearer [redacted]", preauthorization: "Bearer public-label" });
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
    expect(outcome).toMatchObject({ status: "completed", returncode: 0, reason: null });
    expect(outcome.stdout).toContain("PROBE=denied");
    expect(outcome.stdout).not.toContain("B-SECRET-42");
  }, 15000);

  test("missing CLI, missing account and forbidden argv are explainable without spawning", async () => {
    const unconfigured = fixture({ configured: false });
    const a = await unconfigured.run(USER_A, ["doc", "search"]);
    expect(a.status).toBe("failed");
    expect(a.reason).toBe("plugin_command_refused");
    expect(unconfigured.argvLog()).toEqual([]);

    const noAccount = fixture({ connect: "none" });
    const b = await noAccount.run(USER_A, ["doc", "search"]);
    expect(b.status).toBe("failed");
    expect(b.reason).toBe("plugin_account_unavailable");
    expect(noAccount.argvLog()).toEqual([]);

    const f = fixture();
    const c = await f.run(USER_A, ["--profile", "evil:x", "doc", "search"]);
    expect(c.status).toBe("failed");
    expect(c.reason).toBe("native_cli_arg_forbidden");
    const d = await f.run(USER_A, ["--yes", "doc", "search"]);
    expect(d.reason).toBe("native_cli_arg_forbidden");
    expect(f.argvLog()).toEqual([]);
  });

  test("dws auth login/logout stays managed in accounts while whoami and status pass", async () => {
    const f = fixture();
    const login = await f.run(USER_A, ["auth", "login"]);
    expect(login).toMatchObject({ status: "failed", reason: "dws_auth_managed_in_accounts" });
    const logout = await f.run(USER_A, ["auth", "logout"]);
    expect(logout).toMatchObject({ status: "failed", reason: "dws_auth_managed_in_accounts" });
    expect(f.argvLog()).toEqual([]);
  });

  test("a joined argv above the wire ceiling is refused without spawning", async () => {
    const f = fixture();
    const outcome = await f.run(USER_A, Array.from({ length: 20 }, () => "x".repeat(4000)));
    expect(outcome).toMatchObject({ status: "failed", reason: "native_cli_arg_forbidden" });
    expect(f.argvLog()).toEqual([]);
  });

  test("8192-byte report arguments survive host launch while oversized arguments explain the limit without spawning", async () => {
    const f = fixture();
    const body = '报'.repeat(2729) + '🙂x';
    const sent = await f.run(USER_A, ["doc", "search", "--content", body]);
    expect(sent).toMatchObject({ status: "completed", returncode: 0, reason: null });
    expect(f.argvLog().join('\n')).toContain(body);
    const before = f.argvLog();
    const refused = await f.run(USER_A, ["doc", "search", "--content", body + 'x']);
    expect(refused).toMatchObject({ status: "failed", returncode: null, reason: "native_cli_arg_too_large" });
    expect(refused.stderr).toContain('8193');
    expect(refused.stderr).toContain('8192');
    expect(refused.stderr).toContain('UTF-8');
    expect(refused.stderr).toContain('not executed');
    expect(refused.stderr).not.toContain('报');
    expect(f.argvLog()).toEqual(before);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });

  test("cancellation terminates the child process group", async () => {
    const f = fixture();
    f.mode("slow");
    const controller = new AbortController();
    const pending = f.run(USER_A, ["doc", "search"], { signal: controller.signal });
    await until(() => existsSync(join(f.fake, "parent.pid")), "child start");
    const parent = Number(readFileSync(join(f.fake, "parent.pid"), "utf8"));
    await until(() => existsSync(join(f.fake, "child.pid")), "background child start");
    const background = Number(readFileSync(join(f.fake, "child.pid"), "utf8"));
    controller.abort();
    const outcome: NativeCliOutcome = await pending;
    expect(outcome.status).toBe("cancelled");
    await until(() => !alive(parent), "child exit");
    expect(alive(parent)).toBe(false);
    // The whole process group must die: the detached `sleep 30 &` grandchild included.
    await until(() => !alive(background), "background child exit");
    expect(alive(background)).toBe(false);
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

  test("route failures pass known wire codes through and collapse the rest", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-route-err-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const server = startNativeCliSocketServer({
      socketPath,
      hasRun: () => true,
      route: async (request) => {
        if (request.argv.includes("link-closed")) throw new Error("native_cli_link_closed");
        throw new Error("boom");
      },
    });
    servers.push(server);
    const ask = async (argv: string[]) => {
      let line = "";
      const client = await Bun.connect({
        unix: socketPath,
        socket: {
          open(conn) { conn.write(new TextEncoder().encode(JSON.stringify({ runRef: "run-a", cli: "dws", argv }) + "\n")); },
          data(_conn, chunk) { line += chunk.toString("utf8"); },
          close() {},
          error() {},
        },
      });
      while (!line.includes("\n")) await Bun.sleep(10);
      try { client.end(); } catch { /* already gone */ }
      return JSON.parse(line.slice(0, line.indexOf("\n"))) as { error?: string };
    };
    expect(await ask(["link-closed"])).toEqual({ error: "native_cli_link_closed" });
    expect(await ask(["other"])).toEqual({ error: "native_cli_route_failed" });
  });

  test("a request line split mid-character across socket chunks decodes intact", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-split-req-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const seen: string[][] = [];
    const server = startNativeCliSocketServer({
      socketPath,
      hasRun: () => true,
      route: async (request) => {
        seen.push(request.argv);
        return { status: "completed", stdout: "ok", stderr: "", returncode: 0, truncated: false, reason: null };
      },
    });
    servers.push(server);
    const bytes = new TextEncoder().encode(JSON.stringify({ runRef: "run-a", cli: "dws", argv: ["搜索", "文档"] }) + "\n");
    const marker = new TextEncoder().encode("搜");
    let split = -1;
    for (let index = 0; index < bytes.length - 1; index += 1) {
      if (bytes[index] === marker[0] && bytes[index + 1] === marker[1]) { split = index + 1; break; }
    }
    expect(split).toBeGreaterThan(0);
    let line = "";
    const client = await Bun.connect({
      unix: socketPath,
      socket: {
        open(conn) { conn.write(bytes.subarray(0, split)); },
        data(_conn, chunk) { line += chunk.toString("utf8"); },
        close() {},
        error() {},
      },
    });
    await Bun.sleep(25);
    client.write(bytes.subarray(split));
    while (!line.includes("\n")) await Bun.sleep(10);
    try { client.end(); } catch { /* already gone */ }
    expect(seen).toEqual([["搜索", "文档"]]);
    expect(JSON.parse(line.slice(0, line.indexOf("\n")))).toEqual({ result: { status: "completed", stdout: "ok", stderr: "", returncode: 0, truncated: false, reason: null } });
  });

  test("a response line split mid-character across socket chunks replays intact", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-split-res-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const stdoutText = "结果：完成";
    const payload = new TextEncoder().encode(JSON.stringify({ result: { status: "completed", stdout: stdoutText, stderr: "", returncode: 0, truncated: false, reason: null } }) + "\n");
    const marker = new TextEncoder().encode("完");
    let split = -1;
    for (let index = 0; index < payload.length - 1; index += 1) {
      if (payload[index] === marker[0] && payload[index + 1] === marker[1]) { split = index + 1; break; }
    }
    expect(split).toBeGreaterThan(0);
    const server = Bun.listen<{ answered: boolean }>({
      unix: socketPath,
      socket: {
        open(conn) { conn.data = { answered: false }; },
        data(conn) {
          if (conn.data.answered) return;
          conn.data.answered = true;
          conn.write(payload.subarray(0, split));
          setTimeout(() => { try { conn.write(payload.subarray(split)); conn.end(); } catch { /* socket gone */ } }, 25);
        },
      },
    });
    const binDir = materializeNativeCliBin({ executorRoot, socketPath, bun: process.execPath });
    const workspace = join(executorRoot, "workspaces", "personal", "run-a");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn([join(binDir, "dws"), "doc", "search"], { cwd: workspace, env: process.env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    server.stop(true);
    expect(exitCode).toBe(0);
    expect(stdout).toBe(stdoutText);
    expect(stderr).toBe("");
  });
});

describe("native CLI guards: loop, aliases, env stripping and limits", () => {
  const unconfiguredResult: NativeCliWireResult = { status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: "native_cli_unconfigured" };

  test("a replay child re-entering the forwarder fails closed instead of looping", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-loop-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const server = startNativeCliSocketServer({ socketPath, hasRun: () => true, route: async () => unconfiguredResult });
    servers.push(server);
    const binDir = materializeNativeCliBin({ executorRoot, socketPath, bun: process.execPath });
    const workspace = join(executorRoot, "workspaces", "personal", "run-a");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn([join(binDir, "dws"), "doc", "search"], {
      cwd: workspace,
      env: { ...process.env, [NATIVE_CLI_FALLTHROUGH_GUARD_ENV]: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(127);
    expect(stderr).toContain("native_cli_fallthrough_loop");
    expect(stdout).toBe("");
  });

  test("PATH aliases of our bin dir are never replayed as the real CLI", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-alias-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const server = startNativeCliSocketServer({
      socketPath,
      hasRun: () => true,
      route: async () => ({ status: "failed", stdout: "", stderr: "", returncode: null, truncated: false, reason: "dws_account_missing" }),
    });
    servers.push(server);
    const binDir = materializeNativeCliBin({ executorRoot, socketPath, bun: process.execPath });
    const aliasDir = join(executorRoot, "alias-bin");
    symlinkSync(binDir, aliasDir);
    const realBin = join(executorRoot, "real-bin");
    mkdirSync(realBin, { recursive: true });
    writeFileSync(join(realBin, "dws"), "#!/bin/sh\necho real-dws \"$@\"\n");
    chmodSync(join(realBin, "dws"), 0o755);
    const workspace = join(executorRoot, "workspaces", "personal", "run-a");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "dws doc search"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${aliasDir}:${realBin}:/usr/bin:/bin` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("real-dws doc search");
    expect(stderr).toContain("native_cli_fell_through dws_account_missing");
  });

  test("fallthrough strips vendor credential env case-insensitively", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-env-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const server = startNativeCliSocketServer({ socketPath, hasRun: () => true, route: async () => unconfiguredResult });
    servers.push(server);
    const binDir = materializeNativeCliBin({ executorRoot, socketPath, bun: process.execPath });
    const realBin = join(executorRoot, "real-bin");
    mkdirSync(realBin, { recursive: true });
    writeFileSync(join(realBin, "gh"), "#!/bin/sh\nenv\n");
    chmodSync(join(realBin, "gh"), 0o755);
    const workspace = join(executorRoot, "workspaces", "personal", "run-a");
    mkdirSync(workspace, { recursive: true });
    const child = Bun.spawn(["sh", "-c", "gh pr list"], {
      cwd: workspace,
      env: { ...process.env, PATH: `${binDir}:${realBin}:/usr/bin:/bin`, GH_TOKEN: "ghp_leak", aws_session_token: "sts_leak", MY_VENDOR_API_KEY: "key_leak", KEEP_ME: "yes" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("KEEP_ME=yes");
    expect(stdout).toContain("PATH=");
    for (const leaked of ["ghp_leak", "sts_leak", "key_leak", "GH_TOKEN=", "aws_session_token=", "MY_VENDOR_API_KEY="]) {
      expect(stdout).not.toContain(leaked);
    }
    expect(stdout).toContain(`${NATIVE_CLI_FALLTHROUGH_GUARD_ENV}=1`);
    expect(stderr).toContain("native_cli_fell_through native_cli_unconfigured");
  });

  test("idle sockets are reclaimed on a seconds-valued timeout", async () => {
    const executorRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-idle-"))); roots.push(executorRoot);
    const socketPath = join(executorRoot, "native-cli.sock");
    const server = startNativeCliSocketServer({ socketPath, idleTimeoutSeconds: 1, hasRun: () => true, route: async () => unconfiguredResult });
    servers.push(server);
    let closed = false;
    const client = await Bun.connect({ unix: socketPath, socket: { open() {}, data() {}, close() { closed = true; } } });
    const started = Date.now();
    // Bun fires unix-socket idle timeouts on a coarse tick (~4s): one tick proves the seconds-valued unit.
    while (!closed && Date.now() - started < 9000) await Bun.sleep(50);
    try { client.end(); } catch { /* already gone */ }
    expect(closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(6500);
  });

  test("deployment-gap and env predicates cover provider-shaped reasons", () => {
    expect(isNativeCliDeploymentGapReason("native_cli_unconfigured")).toBe(true);
    expect(isNativeCliDeploymentGapReason("dws_account_missing")).toBe(true);
    expect(isNativeCliDeploymentGapReason("a1_credentials_missing")).toBe(true);
    expect(isNativeCliDeploymentGapReason("github_binary_unavailable")).toBe(true);
    expect(isNativeCliDeploymentGapReason("dws_launch_preparation_failed")).toBe(true);
    expect(isNativeCliDeploymentGapReason("native_cli_arg_forbidden")).toBe(false);
    expect(isNativeCliDeploymentGapReason("dws_forbidden")).toBe(false);
    expect(isNativeCliFallthroughEnvDenied("GH_TOKEN")).toBe(true);
    expect(isNativeCliFallthroughEnvDenied("aws_session_token")).toBe(true);
    expect(isNativeCliFallthroughEnvDenied("DWS_CONFIG_DIR")).toBe(true);
    expect(isNativeCliFallthroughEnvDenied("MY_VENDOR_API_KEY")).toBe(true);
    expect(isNativeCliFallthroughEnvDenied("HOME")).toBe(false);
    expect(isNativeCliFallthroughEnvDenied("PATH")).toBe(false);
  });

  test("legacy wrappers leave the policy only while the native bridge is live", () => {
    expect(applyLegacyWrapperPolicy(["a1.workitem.get", "acode.mr.list", "other.run"], true)).toEqual(["other.run"]);
    expect(applyLegacyWrapperPolicy(["a1.workitem.get", "other.run"], false)).toEqual(["a1.workitem.get", "other.run"]);
  });

  test("isolation argv limits are byte-based, not codepoint-based", () => {
    const temporaryRoot = realpathSync(mkdtempSync(join(tmpdir(), "native-cli-argv-"))); roots.push(temporaryRoot);
    const base = { platform: "darwin" as const, executable: process.execPath, temporaryRoot, codeReadPaths: [] as string[] };
    expect(() => preparePersonalIsolation({ ...base, kind: "runtime", argv: ["x".repeat(60_000)] })).not.toThrow();
    expect(() => preparePersonalIsolation({ ...base, kind: "runtime", argv: ["\u00e9".repeat(40_000)] })).toThrow();
  });
});

test("native execution refuses refreshed account generation and preserves a captured null",async()=>{
 const f=fixture(),runScope=pluginRunScope(f.store,USER_A),request=f.store.assertRuntimeConnection(runScope.runtimeClaim,runScope.connection).requestId;
 const before=f.store.snapshots().get(request);f.connect(USER_A);
 expect(await f.run(USER_A,["doc","search"],{runScope})).toMatchObject({status:"failed",reason:"plugin_account_unavailable"});expect(f.store.snapshots().get(request)).toEqual(before);
 expect(await f.run(USER_A,["doc","search"])).toMatchObject({status:"completed"});
 const empty=fixture({connect:"none"});installBuiltinFixture(empty.store,USER_A,"dws");const nullScope=pluginRunScope(empty.store,USER_A),nullRequest=empty.store.assertRuntimeConnection(nullScope.runtimeClaim,nullScope.connection).requestId;
 const frozen=empty.store.snapshots().get(nullRequest);expect(frozen?.entries[0]?.accountGeneration).toBeNull();empty.connect(USER_A);
 expect(await empty.run(USER_A,["doc","search"],{runScope:nullScope})).toMatchObject({status:"failed",reason:"plugin_account_unavailable"});expect(empty.store.snapshots().get(nullRequest)).toEqual(frozen);
});

test("generic command binding cannot select a captured alias with a foreign binding ID",async()=>{
 const f=fixture(),runScope=pluginRunScope(f.store,USER_A);
 const input={userId:USER_A,cli:"dws",bindingId:"foreign-binding",argv:["doc","search"],signal:new AbortController().signal,deadlineAt:Date.now()+8000,runTag:"plugin-bound",runScope};
 const refused=await f.host.execute(input as any);expect(refused.status).toBe("failed");expect(f.argvLog()).toEqual([]);
 const owner=f.store.assertRuntimeConnection(runScope.runtimeClaim,runScope.connection),entry=f.store.snapshots().get(owner.requestId)!.entries.find(e=>e.ref.pluginId==="dws")!;
 const {buildPluginResourceTransfers}=await import("../src/executor/plugin-resources.ts");
 const transfers=await buildPluginResourceTransfers([f.store.plugins().version(entry.ref).pkg]);
 const preparation={sessionId:"test-session",preparationId:"test-preparation"};
 f.store.snapshots().recordPreparation(owner.requestId,transfers,{...preparation,receipts:transfers.map(t=>({ref:t.ref,resourcesDigest:t.resourcesDigest,documentsReady:true,reason:null}))});
 const result=await f.host.execute({...input,preparation,bindingId:entry.commandBindings[0]!.id});expect(result.status).toBe("completed");expect(f.argvLog().length).toBe(1);
});

test("captured authorization refusals never qualify for ambient PATH fallback",async()=>{
 const f=fixture({connect:"none"});const result=await f.run(USER_A,["doc","search"]);
 expect(isNativeCliDeploymentGapReason(result.reason??"")).toBe(false);expect(f.argvLog()).toEqual([]);
});


test('native credential CLI receives bounded stdin bytes and cleans temporary body files', async () => {
  const f = fixture(); f.mode('stdin');
  const body = Buffer.from('完整报告\r\n' + '正文🙂'.repeat(6000));
  const outcome = await f.run(USER_A, ['doc', '+create', '--content', '-'], {stdinBase64:body.toString('base64')});
  expect(outcome.status).toBe('completed');
  expect(outcome.returncode).toBe(0);
  expect(outcome.stdout.endsWith(body.toString())).toBe(true);
  expect(f.open()).toEqual({intents:0,claims:0});
  expect(readdirSync(join(f.root, "personal-auth-invocations"))).toEqual([]);
});


test('sandboxed CLI retains isolation while receiving stdin and cleans the private input', async () => {
  if (process.platform !== 'darwin' || !getPersonalIsolationCapabilities().backendAvailable) return;
  const f=fixture({sandbox:true});
  const body=Buffer.from('沙盒正文\r\n完整输入🙂');
  const outcome=await f.run(USER_A,['doc','read'],{stdinBase64:body.toString('base64')});
  expect(outcome.status).toBe('completed');expect(outcome.returncode).toBe(0);
  expect(outcome.stdout.endsWith(body.toString())).toBe(true);
  expect(readdirSync(join(f.root,'personal-auth-invocations'))).toEqual([]);
});
