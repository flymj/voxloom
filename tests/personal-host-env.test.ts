import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeShortTempDir } from "./support/temp.ts";

import { createAgentClient } from "../sdk/agent-client/src/index.ts";
import { createAdminPort } from "../src/accounts/personal-tools/admin-port.ts";
import { connectedAccountContext } from "../src/accounts/personal-tools/account-awareness.ts";
import { describeSelf, selfContextSection } from "../src/accounts/personal-tools/self-context.ts";
import { selfDescribeResultSchema } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { defaultPersonalTaskPolicy } from "../src/accounts/personal-tools/runtime-catalog.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { runCli } from "../src/cli.ts";
import { parseMcpSession } from "../src/cli/mcp-bridge/session.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { sealShellSecrets, sealedSecret, unsealShellSecrets } from "../src/config/shell-secrets.ts";
import { mergePathDirs, isTestEnvironment, probeLoginShellPath, resolveHostEnv } from "../src/personal/host-env.ts";
import { detectedHostTools, hostEnvCliGuidance, inspectHostEnvironment, probeHostTools } from "../src/personal/host-tools-probe.ts";
import { HOST_ENV_MACHINE_INSTRUCTION, MACHINE_INSTRUCTION } from "../src/executor/machine-capability.ts";
import { taskDeliveryHint } from "../src/accounts/personal-tools/agent-run.ts";
import { executorEnvironment } from "../src/personal/local-executor.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { NATIVE_CLI_EXECUTOR_GUIDANCE } from "../src/skills/default-provider-skills.ts";

setDefaultTimeout(60_000);

const cleanups: Array<() => void | Promise<void>> = [];

function removeTree(target: string): void {
  try {
    const walk = (entry: string) => {
      const st = lstatSync(entry);
      if (st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        try { chmodSync(entry, 0o700); } catch { /* ignore */ }
        for (const child of readdirSync(entry)) walk(join(entry, child));
      } else {
        try { chmodSync(entry, 0o600); } catch { /* ignore */ }
      }
    };
    if (existsSync(target)) walk(target);
  } catch { /* best effort before rmSync */ }
  rmSync(target, { recursive: true, force: true });
}

function tempRoot(prefix = "vlhe-"): string {
  const dir = makeShortTempDir(prefix);
  cleanups.push(() => removeTree(dir));
  return dir;
}

function writeExecutable(filePath: string, content: string): string {
  writeFileSync(filePath, content, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return filePath;
}

function writeScript(dir: string, name: string, body: string): string {
  return writeExecutable(join(dir, name), body);
}

afterEach(async () => {
  unsealShellSecrets({});
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

test("executorEnvironment inherits user variables in hostEnv mode while strictly stripping VoxLoom/Flybots internal secrets", () => {
  const source: Record<string, string | undefined> = {
    PATH: "/opt/homebrew/bin:/usr/bin:/bin",
    HOME: "/Users/alice",
    USER: "alice",
    LOGNAME: "alice",
    SHELL: "/bin/zsh",
    TMPDIR: "/tmp",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TERM: "xterm-256color",
    TZ: "Asia/Shanghai",
    XDG_CONFIG_HOME: "/Users/alice/.config",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    ALL_PROXY: "socks5://127.0.0.1:7891",
    NO_PROXY: "localhost,127.0.0.1",
    http_proxy: "http://127.0.0.1:7890",
    GH_TOKEN: "ghp_user_secret",
    GITHUB_TOKEN: "ghs_user_secret",
    DWS_TOKEN: "dws_user_token",
    A1_TOKEN: "a1_user_token",
    ACODE_TOKEN: "acode_user_token",
    KUBECONFIG: "/Users/alice/.kube/config",
    VOXLOOM_CONSOLE_TOKEN: "console_secret_must_strip",
    VOXLOOM_MCP_TOKEN: "mcp_secret_must_strip",
    VOXLOOM_LOCAL_KEY: "local_key_must_strip",
    VOXLOOM_EXECUTOR_SECRET: "exec_secret_must_strip",
    VOXLOOM_PERSONAL_A2A_KEY: "a2a_key_must_strip",
    VOXLOOM_PERSONAL_A2A_BIND: "127.0.0.1:9999",
    VOXLOOM_LLM_PROXY_TOKEN: "proxy_secret_must_strip",
    VOXLOOM_DATA_DIR: "/secret/data/dir",
    FLYBOTS_SECRET: "flybots_secret_must_strip",
    FLYBOTS_APP_TOKEN: "flybots_app_must_strip",
    ELECTRON_RUN_AS_NODE: "1",
    CHROME_CRASHPAD_PIPE_NAME: "/tmp/crashpad",
    ORIGINAL_XDG_CURRENT_DESKTOP: "GNOME",
    VOXLOOM_EXECUTOR_MODE: "isolated",
    VOXLOOM_HOST_ENV: "0",
    VOXLOOM_EXECUTOR_LIFELINE: "invalid",
    VOXLOOM_CODING_EXECUTOR: "1",
    VOXLOOM_DWS_BINARY: "/usr/local/bin/dws",
    VOXLOOM_DWS_SHA256: "abc123",
    VOXLOOM_PROVIDER_SKILLS_DIR: "/opt/skills",
    VOXLOOM_SHELL_ENV_RESOLVED: "1",
  };

  const hostEnv = executorEnvironment(source, { hostEnv: true });
  expect(hostEnv).toMatchObject({
    PATH: "/opt/homebrew/bin:/usr/bin:/bin",
    HOME: "/Users/alice",
    USER: "alice",
    LOGNAME: "alice",
    SHELL: "/bin/zsh",
    TMPDIR: "/tmp",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TERM: "xterm-256color",
    TZ: "Asia/Shanghai",
    XDG_CONFIG_HOME: "/Users/alice/.config",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    HTTP_PROXY: "http://127.0.0.1:7890",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    ALL_PROXY: "socks5://127.0.0.1:7891",
    NO_PROXY: "localhost,127.0.0.1",
    http_proxy: "http://127.0.0.1:7890",
    GH_TOKEN: "ghp_user_secret",
    GITHUB_TOKEN: "ghs_user_secret",
    DWS_TOKEN: "dws_user_token",
    A1_TOKEN: "a1_user_token",
    ACODE_TOKEN: "acode_user_token",
    KUBECONFIG: "/Users/alice/.kube/config",
    VOXLOOM_EXECUTOR_MODE: "local",
    VOXLOOM_HOST_ENV: "1",
    VOXLOOM_EXECUTOR_LIFELINE: "stdin",
    VOXLOOM_CODING_EXECUTOR: "1",
    VOXLOOM_DWS_BINARY: "/usr/local/bin/dws",
    VOXLOOM_DWS_SHA256: "abc123",
    VOXLOOM_PROVIDER_SKILLS_DIR: "/opt/skills",
    VOXLOOM_SHELL_ENV_RESOLVED: "1",
  });

  for (const blocked of [
    "VOXLOOM_CONSOLE_TOKEN",
    "VOXLOOM_MCP_TOKEN",
    "VOXLOOM_LOCAL_KEY",
    "VOXLOOM_EXECUTOR_SECRET",
    "VOXLOOM_PERSONAL_A2A_KEY",
    "VOXLOOM_PERSONAL_A2A_BIND",
    "VOXLOOM_LLM_PROXY_TOKEN",
    "VOXLOOM_DATA_DIR",
    "FLYBOTS_SECRET",
    "FLYBOTS_APP_TOKEN",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
    "ORIGINAL_XDG_CURRENT_DESKTOP",
  ]) {
    expect(hostEnv[blocked]).toBeUndefined();
  }

  // Legacy/isolated default keeps the minimal whitelist unchanged.
  const isolatedDefault = executorEnvironment(source);
  const isolatedExplicit = executorEnvironment(source, { hostEnv: false });
  expect(isolatedDefault).toEqual(isolatedExplicit);
  expect(Object.keys(isolatedExplicit).sort()).toEqual([
    "HOME",
    "PATH",
    "VOXLOOM_CODING_EXECUTOR",
    "VOXLOOM_DWS_BINARY",
    "VOXLOOM_DWS_SHA256",
    "VOXLOOM_EXECUTOR_LIFELINE",
    "VOXLOOM_EXECUTOR_MODE",
    "VOXLOOM_PROVIDER_SKILLS_DIR",
  ]);
});

test("host-env login shell PATH completion merges missing dirs, strips noisy output, skips safely, and enforces timeout", async () => {
  expect(mergePathDirs("/usr/local/bin:/usr/bin/", "/opt/homebrew/bin:/usr/bin:/Users/a/.local/bin", ":")).toBe(
    "/usr/local/bin:/usr/bin/:/opt/homebrew/bin:/Users/a/.local/bin",
  );
  expect(isTestEnvironment({ NODE_ENV: "test" })).toBe(true);
  expect(isTestEnvironment({ VOXLOOM_SKIP_SHELL_ENV: "1" })).toBe(true);
  expect(isTestEnvironment({ PATH: "/usr/bin" })).toBe(false);

  const root = tempRoot("voxloom-shell-probe-");
  const envDumpFile = join(root, "probe-env.txt");
  const fakeShell = writeScript(
    root,
    "fake-shell.sh",
    `#!/bin/sh
env > "${envDumpFile}"
echo "Welcome to noisy shell motd"
printf '__VOXLOOM_PATH_START__/extra/login/bin:/usr/bin__VOXLOOM_PATH_END__'
echo "trailing banner"
`,
  );

  const resolved = await resolveHostEnv({
    forceProbe: true,
    shell: fakeShell,
    platform: "darwin",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/Users/alice",
      VOXLOOM_CONSOLE_TOKEN: "must_not_reach_shell_profile",
    },
  });
  expect(resolved.PATH).toBe("/usr/bin:/bin:/extra/login/bin");
  expect(resolved.VOXLOOM_SHELL_ENV_RESOLVED).toBe("1");
  const dumpedEnv = await Bun.file(envDumpFile).text();
  expect(dumpedEnv).not.toContain("VOXLOOM_CONSOLE_TOKEN");

  // Already-resolved or isolated environments skip probing completely.
  const slowShell = writeScript(
    root,
    "slow-shell.sh",
    `#!/bin/sh
/bin/sleep 5
printf '__VOXLOOM_PATH_START__/never/reached__VOXLOOM_PATH_END__'
`,
  );
  const alreadyResolved = await resolveHostEnv({
    forceProbe: true,
    shell: slowShell,
    platform: "darwin",
    env: { PATH: "/bin:/usr/bin", VOXLOOM_SHELL_ENV_RESOLVED: "1" },
  });
  expect(alreadyResolved.PATH).toBe("/bin:/usr/bin");

  const isolatedSkipped = await resolveHostEnv({
    forceProbe: true,
    hostEnv: false,
    shell: slowShell,
    platform: "darwin",
    env: { PATH: "/bin:/usr/bin" },
  });
  expect(isolatedSkipped.PATH).toBe("/bin:/usr/bin");
  expect(isolatedSkipped.VOXLOOM_SHELL_ENV_RESOLVED).toBeUndefined();

  // Timeout fallback cancels a hanging login shell quickly and keeps original PATH.
  const startedAt = Date.now();
  const timedOut = await probeLoginShellPath({
    shell: slowShell,
    timeoutMs: 120,
    platform: "darwin",
    env: { PATH: "/bin:/usr/bin", HOME: "/Users/alice" },
  });
  expect(timedOut).toBeNull();
  expect(Date.now() - startedAt).toBeLessThan(1_500);

  const winSkipped = await probeLoginShellPath({
    shell: fakeShell,
    platform: "win32",
    env: { PATH: "C:\\Windows\\System32" },
  });
  expect(winSkipped).toBeNull();
});

test("host-tools-probe performs read-only PATH inspection and ignores shims, directories, and non-executables", () => {
  const root = tempRoot("voxloom-tools-probe-");
  const shimDir = join(root, "executor", "native-cli-bin");
  const pluginBinDir = join(root, "executor", "plugin-command-bins", "run-1");
  const hostBinA = join(root, "bin-a");
  const hostBinB = join(root, "bin-b");
  mkdirSync(shimDir, { recursive: true });
  mkdirSync(pluginBinDir, { recursive: true });
  mkdirSync(hostBinA, { recursive: true });
  mkdirSync(hostBinB, { recursive: true });

  // Shims placed earlier in PATH must never be counted as host tools.
  writeScript(shimDir, "a1", "#!/bin/sh\nexit 1\n");
  writeScript(pluginBinDir, "dws", "#!/bin/sh\nexit 1\n");

  const realDws = writeScript(hostBinA, "dws", "#!/bin/sh\necho real dws\n");
  const realGh = writeScript(hostBinB, "gh", "#!/bin/sh\necho real gh\n");
  const nonExecA1 = join(hostBinA, "a1");
  writeFileSync(nonExecA1, "#!/bin/sh\necho not executable\n", { mode: 0o644 });
  chmodSync(nonExecA1, 0o644);
  mkdirSync(join(hostBinA, "gerrit"), { recursive: true });

  const env = { PATH: `${shimDir}:${pluginBinDir}:${hostBinA}:${hostBinB}` };
  const results = probeHostTools(env, "darwin");
  expect(results).toEqual([
    { id: "dws", cli: "dws", binary: realDws, found: true },
    { id: "a1", cli: "a1", binary: null, found: false },
    { id: "github", cli: "gh", binary: realGh, found: true },
    { id: "gitlab", cli: "glab", binary: null, found: false },
    { id: "gerrit", cli: "gerrit", binary: null, found: false },
  ]);

  expect(detectedHostTools(env, "darwin")).toEqual([
    { id: "dws", cli: "dws", binary: realDws },
    { id: "github", cli: "gh", binary: realGh },
  ]);
  expect(inspectHostEnvironment({ hostEnv: true, env, platform: "darwin" })).toEqual({
    mode: "host",
    detectedTools: [
      { id: "dws", cli: "dws", binary: realDws },
      { id: "github", cli: "gh", binary: realGh },
    ],
  });
  expect(inspectHostEnvironment({ hostEnv: false, env, platform: "darwin" })).toEqual({
    mode: "isolated",
    detectedTools: [],
  });

  // Explicit VOXLOOM_DWS_BINARY (including a custom script outside PATH) overrides PATH detection and fails closed when unusable.
  const customScripts = join(root, "custom-scripts");
  mkdirSync(customScripts, { recursive: true });
  const customDwsScript = writeScript(customScripts, "my-dws.sh", "#!/bin/sh\necho custom\n");
  expect(probeHostTools({ ...env, VOXLOOM_DWS_BINARY: customDwsScript }, "darwin")[0]).toEqual({
    id: "dws",
    cli: "dws",
    binary: customDwsScript,
    found: true,
  });
  expect(probeHostTools({ ...env, VOXLOOM_DWS_BINARY: join(customScripts, "missing.sh") }, "darwin")[0]).toEqual({
    id: "dws",
    cli: "dws",
    binary: null,
    found: false,
  });
  expect(probeHostTools({ ...env, VOXLOOM_DWS_BINARY: join(pluginBinDir, "dws") }, "darwin")[0]).toEqual({
    id: "dws",
    cli: "dws",
    binary: null,
    found: false,
  });
});

test("sealShellSecrets preserves host user credentials in hostEnv mode while still sealing VoxLoom/Flybots secrets", () => {
  const hostModeEnv: NodeJS.ProcessEnv = {
    GH_TOKEN: "ghp_host_user",
    GITHUB_TOKEN: "ghs_host_user",
    DWS_TOKEN: "dws_host_user",
    A1_TOKEN: "a1_host_user",
    AWS_SECRET_ACCESS_KEY: "aws_host_user",
    VOXLOOM_LLM_PROXY_TOKEN: "vl_proxy_secret",
    FLYBOTS_INTERNAL_SECRET: "fb_internal_secret",
  };
  const sealedHost = sealShellSecrets(hostModeEnv, { hostEnv: true });
  expect(sealedHost.sort()).toEqual(["FLYBOTS_INTERNAL_SECRET", "VOXLOOM_LLM_PROXY_TOKEN"]);
  expect(hostModeEnv.GH_TOKEN).toBe("ghp_host_user");
  expect(hostModeEnv.GITHUB_TOKEN).toBe("ghs_host_user");
  expect(hostModeEnv.DWS_TOKEN).toBe("dws_host_user");
  expect(hostModeEnv.A1_TOKEN).toBe("a1_host_user");
  expect(hostModeEnv.AWS_SECRET_ACCESS_KEY).toBe("aws_host_user");
  expect(hostModeEnv.VOXLOOM_LLM_PROXY_TOKEN).toBeUndefined();
  expect(hostModeEnv.FLYBOTS_INTERNAL_SECRET).toBeUndefined();
  expect(sealedSecret("VOXLOOM_LLM_PROXY_TOKEN", hostModeEnv)).toBe("vl_proxy_secret");
  unsealShellSecrets({});

  const isolatedEnv: NodeJS.ProcessEnv = {
    GH_TOKEN: "ghp_isolated",
    VOXLOOM_LLM_PROXY_TOKEN: "vl_isolated",
  };
  expect(sealShellSecrets(isolatedEnv).sort()).toEqual(["GH_TOKEN", "VOXLOOM_LLM_PROXY_TOKEN"]);
  expect(isolatedEnv.GH_TOKEN).toBeUndefined();
});

test("self-context, account-awareness, and admin-port adapt cleanly to host-env without leaking binary paths or advertising connect_account", async () => {
  const described = describeSelf({
    displayName: "Assistant",
    agentId: "assistant",
    revision: 1,
    modelId: "mock/m1",
    thinkingEffort: null,
    skillNames: [],
    knowledgeBaseCount: 0,
    owned: true,
    ownerDisplayName: null,
    sourceProvider: "web",
    machinesAvailable: false,
    defaultProviderSkills: null,
    hostEnvironment: {
      mode: "host",
      detectedTools: [
        { id: "dws", cli: "dws" },
        { id: "github", cli: "gh" },
      ],
    },
    operations: [],
  });
  const parsedDescribe = selfDescribeResultSchema.parse(described);
  expect(parsedDescribe.host_environment).toEqual({
    mode: "host",
    detected_tools: [
      { id: "dws", cli: "dws" },
      { id: "github", cli: "gh" },
    ],
  });

  const section = selfContextSection({
    displayName: "Assistant",
    agentId: "assistant",
    revision: 1,
    modelId: "mock/m1",
    thinkingEffort: null,
    skillNames: [],
    knowledgeBaseCount: 0,
    owned: true,
    ownerDisplayName: null,
    sourceProvider: "web",
    machinesAvailable: false,
    defaultProviderSkills: null,
    hostEnvironment: {
      mode: "host",
      detectedTools: [
        { id: "dws", cli: "dws" },
        { id: "github", cli: "gh" },
      ],
    },
    operations: [],
  });
  expect(section).toContain("host-env");
  expect(section).toContain("dws（用法技能 dws:usage）");
  expect(section).toContain("gh（用法技能 github:usage）");
  expect(section).toContain("connect_account");
  expect(section).toContain("原生登录命令");
  expect(section).toContain("使用本机 ssh");
  expect(section).not.toContain("远程机器：不可用");

  const guidance = hostEnvCliGuidance([{ id: "github", cli: "gh" }]);
  expect(guidance).toContain("ssh");
  expect(guidance).toContain("无需预先在 Flybots");

  expect(HOST_ENV_MACHINE_INSTRUCTION).toContain("local ssh");
  expect(HOST_ENV_MACHINE_INSTRUCTION).not.toContain("Do not use bare local ssh");
  expect(MACHINE_INSTRUCTION).toContain("Do not use bare local ssh");

  const routineSource = { provider: "routine" as const, connectionScope: "routine:11111111-1111-4111-8111-111111111111", conversationId: "conv-1", messageId: "msg-1" };
  const hostRoutineHint = taskDeliveryHint(routineSource, "none", undefined, true);
  expect(hostRoutineHint).toContain("directly use local ssh");
  const isolatedRoutineHint = taskDeliveryHint(routineSource, "none", undefined, false);
  expect(isolatedRoutineHint).not.toContain("directly use local ssh");

  const accountCtx = connectedAccountContext({ rehearsal: false, services: [] }, undefined, { hostEnv: true });
  expect(accountCtx).toContain("--host-env");
  expect(accountCtx).toContain("dws:usage");
  expect(accountCtx).not.toContain("native_cli 非空才表示");

  const port = createAdminPort({
    principal: { userId: "11111111-1111-4111-8111-111111111111", displayName: "alice", preset: "management", channel: "chat" },
    context: () => null,
    tenant: null,
    currentAgent: { ownerAccountId: "11111111-1111-4111-8111-111111111111", agentId: "assistant" },
    usable: async () => true,
    confirm: async () => ({ status: "applied" }),
    receipt: () => {},
    excludeTools: new Set(["connect_account"]),
  });
  const searchRes = await port.invoke("search", { query: "connect account" }, { signal: AbortSignal.timeout(5_000), deadlineAt: null });
  expect(searchRes.ok).toBe(true);
  if (searchRes.ok) {
    const tools = (searchRes.payload.tools as Array<{ name: string }>).map(t => t.name);
    expect(tools).not.toContain("connect_account");
  }
  const directRefusal = await port.invoke("connect_account", { provider: "github" }, { signal: AbortSignal.timeout(5_000), deadlineAt: null });
  expect(directRefusal.ok).toBe(false);
  if (!directRefusal.ok) expect(directRefusal.code).toBe("unknown_tool");
});

test("PersonalToolsService stages detected host CLI usage skills and hides connect_account while keeping isolated behavior when disabled", async () => {
  const root = tempRoot("voxloom-service-hostenv-");
  const paths = resolvePaths(root);
  mkdirSync(join(root, "users", "11111111-1111-4111-8111-111111111111", "agents", "assistant"), { recursive: true });
  writeProvisionsRoot(root, {
    schemaVersion: 1,
    revision: 1,
    channels: [],
    defaultModel: { providerId: "fixture", model: "model" },
    providers: [
      { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "k", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
    ],
  });
  const ownerId = "11111111-1111-4111-8111-111111111111";
  const agentDef = {
    agentId: "assistant",
    ownerAccountId: ownerId,
    displayName: "Assistant",
    revision: 1,
    enabled: true,
    kind: "local" as const,
    modelId: "fixture/model",
    backupModelId: null,
    thinkingEffort: null,
    skills: [],
    knowloomKbs: [],
    mcpServers: [],
    workspaceDirectories: [{ path: root, access: "read_write" as const }],
    limits: { maxTaskRuntimeSeconds: 30 },
  };
  const capturedInputs: Array<Record<string, unknown>> = [];

  const service = new PersonalToolsService({
    platformRoot: root,
    isUserEnabled: () => true,
    hostEnvironment: {
      mode: "host",
      detectedTools: [
        { id: "dws", cli: "dws", binary: "/usr/local/bin/dws" },
        { id: "github", cli: "gh", binary: "/usr/local/bin/gh" },
      ],
    },
    resolveAgent: () => defaultPersonalTaskPolicy(),
    execution: {
      paths,
      loadAgent: () => agentDef as never,
      inProcessForTests: {
        runtime: async () => ({
          run: async (input) => {
            capturedInputs.push(input as unknown as Record<string, unknown>);
            return { runtimeRunId: "rt-1", correlationId: "c-1", runtimeSessionId: "rs-1", status: "completed", resultText: "ok", errorText: "" };
          },
          runStatus: async () => "completed",
          cancelCodingTask: async () => {},
        }),
      },
    },
  });
  cleanups.push(() => service.close());

  const submitted = await service.createTask(
    ownerId,
    {
      agent: { ownerAccountId: ownerId, agentId: "assistant", revision: 1 },
      input: "Check repo status",
      idempotencyKey: "k1",
    },
    "mcp",
    { conversation: "web-hostenv-test", agentApi: { management: true } },
  );
  expect(submitted.request.requestId).toBeTruthy();

  // Wait for in-process execution to settle cleanly.
  const deadline = Date.now() + 5_000;
  while (capturedInputs.length === 0 && Date.now() < deadline) await Bun.sleep(20);
  expect(capturedInputs).toHaveLength(1);

  const runInput = capturedInputs[0]!;
  const pluginResources = runInput.pluginResources as { transfers: Array<{ ref: { pluginId: string }; skillIds: string[] }>; receipts: Array<{ documentsReady: boolean }> } | undefined;
  expect(pluginResources).toBeDefined();
  expect(pluginResources!.transfers.map(t => t.ref.pluginId).sort()).toEqual(["dws", "github"]);
  expect(pluginResources!.transfers.flatMap(t => t.skillIds).sort()).toEqual(["dws:usage", "github:usage"]);
  expect(pluginResources!.receipts.every(r => r.documentsReady)).toBe(true);

  const instructionsText = (runInput.instructions as string[]).join("\n");
  expect(instructionsText).toContain("host-env");
  expect(instructionsText).toContain("dws:usage");
  expect(instructionsText).toContain("github:usage");
  expect(instructionsText).not.toContain("connect_account，");
  expect(instructionsText).not.toContain(NATIVE_CLI_EXECUTOR_GUIDANCE);
  expect(instructionsText).not.toContain("/usr/local/bin/dws");
  expect(instructionsText).not.toContain("/usr/local/bin/gh");
});

test("AgentApiHttp omits hostEnvironment when unset (multi-tenant serve mode)", async () => {
  const api = new AgentApiHttp({
    authenticate: () => null,
    service: {} as never,
    context: () => ({}) as never,
  });
  const res = (await api.handle(new Request("http://127.0.0.1/api/agent/v1/meta", { method: "GET" })))!;
  expect(res.status).toBe(200);
  const body = (await res.json()) as Record<string, unknown>;
  expect(body.hostEnvironment).toBeUndefined();
});

test("voxloom up defaults to host-env (no native-cli-bin shims, inherits GH_TOKEN/HTTP_PROXY, strips internal secrets, loads usage skills) and --isolated-cli restores shims", async () => {
  // 1. CLI mutually exclusive flag guard and --dws-binary validation.
  const cliBad = await runCli(["--data-dir", tempRoot("voxloom-cli-"), "up", "--host-env", "--isolated-cli"]);
  expect(cliBad.code).not.toBe(0);
  expect(cliBad.stderr).toContain("--host-env and --isolated-cli cannot be used together");
  const cliRelDws = await runCli(["--data-dir", tempRoot("voxloom-cli-"), "up", "--dws-binary", "relative/dws.sh"]);
  expect(cliRelDws.code).not.toBe(0);
  expect(cliRelDws.stderr).toContain("--dws-binary must be an absolute path");

  // 2. Mock OpenAI model server that invokes skill.load("github:usage") and run_command verifying host binary & env.
  let modelStep = 0;
  let capturedPrompt = "";
  let capturedSecondRequest = "";
  let capturedSkillContent = "";
  let capturedCommandOutput = "";
  const modelServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("not found", { status: 404 });
      const body = (await request.json()) as {
        messages: Array<{ role: string; content?: unknown; name?: string }>;
        tools?: Array<{ type?: string; function?: { name?: string } }>;
        stream?: boolean;
      };
      modelStep += 1;
      if (modelStep === 1) {
        capturedPrompt = JSON.stringify(body.messages);
      }
      if (modelStep === 2) {
        capturedSecondRequest = JSON.stringify(body.messages);
      }
      const toolMsgs = body.messages.filter(m => m.role === "tool");
      if (toolMsgs.length === 1) capturedSkillContent = String(toolMsgs[0]!.content ?? "");
      if (toolMsgs.length === 2) capturedCommandOutput = String(toolMsgs[1]!.content ?? "");

      const toolNames = (body.tools ?? []).map(t => t.function?.name).filter((n): n is string => typeof n === "string");
      const skillLoadTool = toolNames.find(n => n === "skill.load" || n === "skill_load" || n.startsWith("skill_load_")) ?? "skill.load";
      const runCommandTool = toolNames.find(n => n === "bash" || n === "run_command" || n.startsWith("run_command_")) ?? "bash";

      const toolCall = modelStep === 1
        ? { id: "call-1", name: skillLoadTool, args: { skill_id: "github:usage" } }
        : modelStep === 2
          ? {
              id: "call-2",
              name: runCommandTool,
              args: {
                purpose: "Verify host binary and inherited environment",
                command: 'printf "BIN=%s|GH=%s|PROXY=%s|SSH=%s|CONS=%s|A2A=%s|FB=%s|OUT=%s" "$(command -v gh)" "$GH_TOKEN" "$HTTP_PROXY" "$SSH_AUTH_SOCK" "${VOXLOOM_CONSOLE_TOKEN:-UNSET}" "${VOXLOOM_PERSONAL_A2A_KEY:-UNSET}" "${FLYBOTS_INTERNAL_SECRET:-UNSET}" "$(gh auth status)"',
              },
            }
          : null;

      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
        id: "m1",
        object: "chat.completion.chunk",
        created: 1,
        model: "model",
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const chunks = toolCall
        ? [
            chunk({ role: "assistant", tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) } }] }, null),
            chunk({}, "tool_calls"),
          ]
        : [
            chunk({ role: "assistant", content: "HOST_ENV_VERIFIED" }, null),
            chunk({}, "stop"),
          ];
      if (body.stream === false) {
        const msg = chunks[0]!.choices[0]!.delta as Record<string, unknown>;
        return Response.json({ id: "m1", object: "chat.completion", created: 1, model: "model", choices: [{ index: 0, message: msg, finish_reason: toolCall ? "tool_calls" : "stop" }] });
      }
      const sse = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => modelServer.stop(true));

  // 3. Boot `runUp` in default hostEnv mode (`hostEnv: true`).
  const binDir = tempRoot("voxloom-host-bin-");
  const fakeDws = writeScript(binDir, "dws", "#!/bin/sh\necho fake-dws\n");
  const fakeGh = writeScript(binDir, "gh", "#!/bin/sh\necho gh-ok-$*\n");
  const dataRoot = tempRoot("voxloom-up-host-");
  const paths = resolvePaths(dataRoot);
  writeProvisionsRoot(dataRoot, {
    schemaVersion: 1,
    revision: 1,
    channels: [],
    defaultModel: { providerId: "fixture", model: "model" },
    providers: [
      { providerId: "fixture", label: "Fixture", baseUrl: `http://127.0.0.1:${modelServer.port}`, apiKey: "sk-live-UPSTREAM-KEY-hostenv-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
    ],
  });

  const basePath = process.env.PATH ?? "/usr/bin:/bin";
  const upEnv: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${binDir}:${basePath}`,
    GH_TOKEN: "ghp_host_e2e_token",
    HTTP_PROXY: "http://127.0.0.1:18888",
    NO_PROXY: "127.0.0.1,localhost",
    SSH_AUTH_SOCK: "/tmp/e2e-ssh.sock",
    VOXLOOM_CONSOLE_TOKEN: "console_secret_should_strip",
    VOXLOOM_PERSONAL_A2A_KEY: "a2a_secret_should_strip",
    FLYBOTS_INTERNAL_SECRET: "flybots_secret_should_strip",
  };

  let stopHostUp!: () => void;
  const hostShutdown = new Promise<void>((resolve) => { stopHostUp = resolve; });
  const hostReady = Promise.withResolvers<UpReady>();
  const hostErr: string[] = [];
  const hostUpDone = runUp({
    paths,
    port: 0,
    json: true,
    env: upEnv,
    shutdown: () => hostShutdown,
    out: () => {},
    err: (text) => hostErr.push(text),
    onReady: (value) => hostReady.resolve(value),
  });
  cleanups.push(async () => {
    stopHostUp();
    await hostUpDone.catch(() => {});
  });
  hostUpDone.then((result) => {
    if (result.code !== UP_EXIT.ok) hostReady.reject(new Error(`host up exited ${result.code}: ${hostErr.join("")}`));
  });
  const ready = await hostReady.promise;
  expect(ready.executor).toBe("connected");
  expect(ready.model).toBe("ready");
  expect(ready.agent).toBe("Assistant");

  // Confirm no native-cli-bin or plugin-command-bins shim directory was created in host-env mode.
  expect(existsSync(join(dataRoot, "local-executor", "native-cli-bin"))).toBe(false);
  expect(existsSync(join(dataRoot, "local-executor", "plugin-command-bins"))).toBe(false);

  // Verify GET /api/agent/v1/meta unauthenticated and via sdk/agent-client.
  const metaResponse = await fetch(`${ready.origin}/api/agent/v1/meta`);
  expect(metaResponse.status).toBe(200);
  const metaJson = (await metaResponse.json()) as {
    hostEnvironment?: { mode: "host" | "isolated"; detectedTools: Array<{ id: string; cli: string; binary: string }> };
  };
  expect(metaJson.hostEnvironment?.mode).toBe("host");
  expect(metaJson.hostEnvironment?.detectedTools).toEqual(
    expect.arrayContaining([
      { id: "dws", cli: "dws", binary: fakeDws },
      { id: "github", cli: "gh", binary: fakeGh },
    ]),
  );

  const profile = CredentialStore.readPersonalProfile(paths.credentialsFile, ready.origin);
  const token = parseMcpSession(profile.mcp, ready.origin)!.token;
  const client = createAgentClient({ origin: ready.origin, token });
  const sdkMeta = await client.meta();
  expect(sdkMeta.hostEnvironment).toEqual(metaJson.hostEnvironment);

  // Execute a real agent run on the spawned executor and verify direct host binary, env inheritance, secret stripping, and skill.load.
  const agents = await client.agents();
  const assistant = agents[0]!;
  const runView = await client.startRun({
    agent: { ownerAccountId: assistant.ownerAccountId, agentId: assistant.agentId },
    input: "Verify github host cli and usage skill",
    idempotencyKey: "host-env-e2e-1",
  });
  let view = await client.getRun(runView.taskId);
  const runDeadline = Date.now() + 25_000;
  while (!["completed", "failed", "cancelled", "partial", "timeout"].includes(view.status) && Date.now() < runDeadline) {
    await Bun.sleep(100);
    view = await client.getRun(runView.taskId);
  }
  if (view.status !== "completed") {
    const traceDir = join(dataRoot, "traces", "personal");
    const collect = (d: string): string[] => existsSync(d) ? readdirSync(d).flatMap(n => { const p = join(d, n); return lstatSync(p).isDirectory() ? collect(p) : [`${p}:\n${readFileSync(p, "utf8")}`]; }) : [];
    throw new Error(`unexpected run status=${view.status} step=${modelStep} err=${hostErr.join("")}\ntraces:\n${collect(traceDir).join("\n")}`);
  }
  expect(view.status).toBe("completed");
  expect(view.result?.text).toContain("HOST_ENV_VERIFIED");

  expect(capturedPrompt).toContain("host-env");
  expect(capturedPrompt).not.toContain(NATIVE_CLI_EXECUTOR_GUIDANCE);
  expect(capturedSkillContent).toContain("skill.load completed");
  expect(capturedSkillContent).toContain("github:usage");
  expect(capturedSecondRequest).toContain("github:usage");
  expect(capturedSecondRequest).toContain("references/package/skills/usage/SKILL.md");
  expect(capturedCommandOutput).toContain(`BIN=${fakeGh}`);
  expect(capturedCommandOutput).toContain("GH=ghp_host_e2e_token");
  expect(capturedCommandOutput).toContain("PROXY=http://127.0.0.1:18888");
  expect(capturedCommandOutput).toContain("SSH=/tmp/e2e-ssh.sock");
  expect(capturedCommandOutput).toContain("CONS=UNSET");
  expect(capturedCommandOutput).toContain("A2A=UNSET");
  expect(capturedCommandOutput).toContain("FB=UNSET");
  expect(capturedCommandOutput).toContain("OUT=gh-ok-auth status");

  stopHostUp();
  await hostUpDone;

  // 4. Boot `runUp` with `--isolated-cli` (`hostEnv: false`) and verify shims & isolated meta are restored.
  const isoRoot = tempRoot("voxloom-up-iso-");
  const isoPaths = resolvePaths(isoRoot);
  let stopIsoUp!: () => void;
  const isoShutdown = new Promise<void>((resolve) => { stopIsoUp = resolve; });
  const isoReady = Promise.withResolvers<UpReady>();
  const isoErr: string[] = [];
  const isoUpDone = runUp({
    paths: isoPaths,
    port: 0,
    json: true,
    hostEnv: false,
    env: upEnv,
    shutdown: () => isoShutdown,
    out: () => {},
    err: (text) => isoErr.push(text),
    onReady: (value) => isoReady.resolve(value),
  });
  cleanups.push(async () => {
    stopIsoUp();
    await isoUpDone.catch(() => {});
  });
  isoUpDone.then((result) => {
    if (result.code !== UP_EXIT.ok) isoReady.reject(new Error(`isolated up exited ${result.code}: ${isoErr.join("")}`));
  });
  const isoReport = await isoReady.promise;
  expect(isoReport.executor).toBe("connected");

  // Legacy isolated mode materializes native-cli-bin shims and reports isolated meta.
  expect(existsSync(join(isoRoot, "local-executor", "native-cli-bin", "gh"))).toBe(true);
  expect(existsSync(join(isoRoot, "local-executor", "native-cli-bin", "dws"))).toBe(true);
  expect(existsSync(join(isoRoot, "local-executor", "native-cli-bin", "a1"))).toBe(true);

  const isoMetaRes = await fetch(`${isoReport.origin}/api/agent/v1/meta`);
  expect(isoMetaRes.status).toBe(200);
  const isoMeta = (await isoMetaRes.json()) as { hostEnvironment?: { mode: string; detectedTools: unknown[] } };
  expect(isoMeta.hostEnvironment).toEqual({ mode: "isolated", detectedTools: [] });

  stopIsoUp();
  await isoUpDone;
});
