import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildMacOsDwsSeatbeltProfile,
  classifyDwsCommand,
  executeHostDwsBinary,
  formatDwsApprovalSummary,
} from "../src/personal/dws-gate.ts";
import { materializeDwsGateBin, setupExecutorDwsGate } from "../src/executor/native-cli-process.ts";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) {
    try { rmSync(cleanup.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanup.push(dir);
  return dir;
}

describe("classifyDwsCommand (fail-closed DWS outbound gate)", () => {
  test("allows strictly read-only queries and help/version across services", () => {
    const reads = [
      ["--help"],
      ["chat", "--help"],
      ["chat", "message", "send", "--help"],
      ["version"],
      ["doctor"],
      ["schema", "chat"],
      ["profile", "list"],
      ["auth", "status"],
      ["config", "get", "format"],
      ["chat", "+chat-search", "--keyword", "SLA"],
      ["chat", "+chat-messages", "--cid", "cid123"],
      ["-f", "json", "--profile", "corpA", "chat", "message", "list", "--cid", "cid123"],
      ["chat", "list-groups"],
      ["chat", "conversation-info", "--cid", "cid123"],
      ["contact", "user", "get", "--userid", "u1"],
      ["aisearch", "search", "--query", "Alice"],
      ["mail", "message", "list"],
      ["doc", "read", "--id", "d1"],
      ["todo", "list"],
      ["calendar", "list"],
      ["minutes", "transcript", "--id", "m1"],
      ["ding", "message", "get", "--id", "x1"],
      ["outbound-call", "status", "--id", "c1"],
    ];
    for (const argv of reads) {
      expect(classifyDwsCommand(argv).tier, `expected read for: ${argv.join(" ")}`).toBe("read");
    }
  });

  test("classifies all messaging / mail / ding / voice / group-admin sends as outbound_send", () => {
    const sends = [
      ["chat", "message", "send", "--cid", "cid123", "--text", "hello"],
      ["--profile", "corpA", "-y", "chat", "message", "send", "--cid", "cid123", "--text", "hello"],
      ["chat", "message", "reply", "--cid", "cid123", "--msg-id", "m1", "--text", "ok"],
      ["chat", "message", "forward", "--cid", "cid123"],
      ["chat", "message", "send-card", "--cid", "cid123"],
      ["chat", "message", "send-by-bot", "--cid", "cid123"],
      ["chat", "message", "send-by-webhook", "--url", "https://example.invalid"],
      ["chat", "message", "recall", "--msg-id", "m1"],
      ["chat", "+messages-reply", "--cid", "cid123", "--text", "hi"],
      ["chat", "+messages-send", "--cid", "cid123", "--text", "hi"],
      ["chat", "group", "create", "--name", "test"],
      ["chat", "group", "add-members", "--cid", "cid123"],
      ["chat", "bot", "send", "--text", "hi"],
      ["chat", "unknown-future-verb", "--cid", "cid123"],
      ["im", "message", "send", "--cid", "cid123"],
      ["mail", "send", "--to", "a@b.com", "--subject", "s"],
      ["mail", "message", "send", "--to", "a@b.com"],
      ["mail", "message", "reply", "--id", "m1"],
      ["mail", "message", "forward", "--id", "m1"],
      ["ding", "message", "send", "--to", "u1", "--text", "urgent"],
      ["outbound-call", "start", "--to", "u1"],
      ["event", "send", "--type", "custom"],
    ];
    for (const argv of sends) {
      expect(classifyDwsCommand(argv).tier, `expected outbound_send for: ${argv.join(" ")}`).toBe("outbound_send");
    }
  });

  test("fails closed to escape_hatch for raw api, auth/profile/config mutations, credential flags, and unknown services", () => {
    const escapes = [
      ["api", "POST", "/v1.0/im/chat/messages/send"],
      ["api", "GET", "/v1.0/contact/users/me"],
      ["auth", "login"],
      ["auth", "logout"],
      ["profile", "use", "corpB"],
      ["config", "set", "timeout", "60"],
      ["chat", "chmod", "--cid", "cid123"],
      ["chat", "data-auth", "--cid", "cid123"],
      ["--client-id", "evil", "chat", "list-groups"],
      ["--client-secret=topsecret", "chat", "list-groups"],
      ["--config", "/tmp/evil.json", "chat", "list-groups"],
      ["totally-unknown-service", "do-something"],
    ];
    for (const argv of escapes) {
      expect(classifyDwsCommand(argv).tier, `expected escape_hatch for: ${argv.join(" ")}`).toBe("escape_hatch");
    }
  });

  test("separates non-messaging workspace writes so twin runs block them while interactive runs work", () => {
    const writes = [
      ["todo", "create", "--title", "fix bug"],
      ["doc", "write", "--id", "d1"],
      ["aitable", "record", "create", "--base", "b1"],
      ["calendar", "create", "--title", "sync"],
    ];
    for (const argv of writes) {
      expect(classifyDwsCommand(argv).tier, `expected workspace_write for: ${argv.join(" ")}`).toBe("workspace_write");
    }
  });
});

describe("formatDwsApprovalSummary", () => {
  test("extracts target and content cleanly while redacting secret flags", () => {
    const argv = [
      "--profile", "Alibaba",
      "--client-secret", "SUPER_SECRET_VALUE",
      "chat", "message", "send",
      "--cid", "cidAbc123",
      "--text", "测试发送给钉钉群的消息",
    ];
    const summary = formatDwsApprovalSummary(argv, classifyDwsCommand(argv));
    expect(summary).toContain("cidAbc123");
    expect(summary).toContain("测试发送给钉钉群的消息");
    expect(summary).toContain("Alibaba");
    expect(summary).not.toContain("SUPER_SECRET_VALUE");
    expect(summary).toContain("[REDACTED]");
  });
});

describe("physical DWS gate enforcement", () => {
  test("per-run dws gate shim routes from arbitrary cwd and NEVER falls through to raw PATH", async () => {
    const root = tempDir("voxloom-dws-gate-exec-");
    const rawBinDir = join(root, "raw-bin");
    const fakeDws = join(rawBinDir, "dws");
    const sentinel = join(root, "RAW_DWS_RAN");
    mkdirSync(rawBinDir, { recursive: true });
    writeFileSync(fakeDws, `#!/bin/sh\necho RAW > "${sentinel}"\necho "raw-ran:$*"\n`, { mode: 0o755 });
    chmodSync(fakeDws, 0o755);

    const observed: Array<{ runRef: string; argv: string[] }> = [];
    const gate = setupExecutorDwsGate({
      executorRoot: root,
      hasRun: (ref) => ref === "run-twin-1" || ref === "run-chat-1",
      dwsGateRoute: async (req) => {
        observed.push({ runRef: req.runRef, argv: req.argv });
        if (req.runRef === "run-twin-1" && classifyDwsCommand(req.argv).tier !== "read") {
          return { status: "failed", stdout: "", stderr: "twin_blocked\n", returncode: 126, truncated: false, reason: "dws_gate_twin_blocked" };
        }
        return executeHostDwsBinary({
          argv: req.argv,
          signal: new AbortController().signal,
          binaryOverride: fakeDws,
        });
      },
    });
    try {
      const runShell = async (cmd: string, env: Record<string, string | undefined>) => {
        const proc = Bun.spawn(["/bin/sh", "-c", cmd], { cwd: tmpdir(), env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { stdout, stderr, exitCode };
      };
      const twinBin = materializeDwsGateBin({ executorRoot: root, socketPath: gate.socketPath, bun: process.execPath, runRef: "run-twin-1" });
      const env = { ...process.env, PATH: `${twinBin.prependPath[0]}:${rawBinDir}:/usr/bin:/bin` };

      // Invoke from /tmp (completely outside any VoxLoom workspace) — per-run shim STILL identifies run-twin-1 and blocks outbound send!
      const blocked = await runShell("dws chat message send --cid c1 --text hi", env);
      expect(blocked.exitCode).toBe(126);
      expect(blocked.stderr).toContain("twin_blocked");
      expect(observed).toEqual([{ runRef: "run-twin-1", argv: ["chat", "message", "send", "--cid", "c1", "--text", "hi"] }]);
      // Raw binary must NEVER have run!
      expect(await Bun.file(sentinel).exists()).toBe(false);

      // Read-only command in twin run IS routed to parent native dws binary!
      const readRes = await runShell("dws chat +chat-messages --cid c1", env);
      expect(readRes.exitCode).toBe(0);
      expect(readRes.stdout).toContain("raw-ran:chat +chat-messages --cid c1");
      expect(await Bun.file(sentinel).exists()).toBe(true);

      // Unknown / retired runRef MUST fail closed (non-zero) and NEVER fall through to rawBinDir/dws!
      rmSync(sentinel, { force: true });
      const retiredBin = materializeDwsGateBin({ executorRoot: root, socketPath: gate.socketPath, bun: process.execPath, runRef: "run-retired-99" });
      const retiredRes = await runShell("dws chat message send --cid c1 --text sneak", {
        ...process.env,
        PATH: `${retiredBin.prependPath[0]}:${rawBinDir}:/usr/bin:/bin`,
      });
      expect(retiredRes.exitCode).not.toBe(0);
      expect(await Bun.file(sentinel).exists()).toBe(false);
    } finally {
      await gate.close();
    }
  });

  if (process.platform === "darwin") {
    test("macOS Seatbelt profile physically blocks direct dws exec, binary copy, and ~/.dws token read while leaving bun intact", () => {
      const root = tempDir("voxloom-dws-seatbelt-");
      const fakeDws = join(root, "dws");
      const fakeCredDir = join(root, ".dws");
      const fakeToken = join(fakeCredDir, "token.json");
      mkdirSync(fakeCredDir, { recursive: true });
      writeFileSync(fakeDws, "#!/bin/sh\necho SHOULD_NEVER_RUN\n", { mode: 0o755 });
      chmodSync(fakeDws, 0o755);
      writeFileSync(fakeToken, "{\"token\":\"secret\"}\n", { mode: 0o600 });

      const profile = buildMacOsDwsSeatbeltProfile({
        blockedExecutables: [fakeDws],
        blockedCredentialPaths: [fakeCredDir],
      });
      expect(profile).not.toBeNull();

      // 1. Direct absolute-path execution of real dws fails with EPERM.
      const execAttempt = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile!, fakeDws]);
      expect(execAttempt.exitCode).not.toBe(0);
      expect(execAttempt.stdout.toString("utf8")).not.toContain("SHOULD_NEVER_RUN");

      // 2. Reading ~/.dws/token.json directly fails with EPERM.
      const readAttempt = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile!, "/bin/cat", fakeToken]);
      expect(readAttempt.exitCode).not.toBe(0);
      expect(readAttempt.stdout.toString("utf8")).not.toContain("secret");

      // 3. Copying real dws binary to bypass exec path fails with EPERM.
      const copyTarget = join(root, "dws-copy");
      const copyAttempt = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile!, "/bin/cp", fakeDws, copyTarget]);
      expect(copyAttempt.exitCode).not.toBe(0);

      // 4. Normal bun execution works cleanly inside the same Seatbelt profile!
      const bunOk = Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile!, process.execPath, "-e", "console.log('seatbelt_bun_ok')"]);
      expect(bunOk.exitCode).toBe(0);
      expect(bunOk.stdout.toString("utf8").trim()).toBe("seatbelt_bun_ok");
    });
  }
});
