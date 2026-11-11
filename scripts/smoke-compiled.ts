import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeBuiltinFixture } from "../tests/helpers/plugin-builtins.ts";

import { assertCompiledProvenance } from "./compiled-provenance.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-compiled-")));
process.on("exit", () => removeBuiltinFixture(root));
const sourceFreeCwd = join(root, "empty");
mkdirSync(sourceFreeCwd);
const binary = join(import.meta.dir, "..", "dist", "voxloom");
// Smoke fixtures must not load the operator's personal compatibility hooks.
const environment = { PATH: process.env.PATH ?? "", FLYCLAW_HOOKS_COMPAT: "none" };

function gitValue(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(`cannot inspect git state under ${cwd}`);
  return new TextDecoder().decode(result.stdout).trim();
}

const projectRoot = join(import.meta.dir, "..");
const projectManifest = JSON.parse(
  readFileSync(join(projectRoot, "package.json"), "utf8"),
) as { dependencies?: Record<string, unknown> };
const runtimeDependency = projectManifest.dependencies?.["@aerie/agent-core"];
if (typeof runtimeDependency !== "string" || !runtimeDependency.startsWith("file:")) {
  throw new Error("compiled smoke requires a file-backed Runtime dependency");
}
const runtimeOverride = process.env["VOXLOOM_RUNTIME_SOURCE_ROOT"]?.trim();
const runtimeSourcePackage = runtimeOverride
  ? realpathSync(join(realpathSync(runtimeOverride), "agent-core"))
  : realpathSync(join(projectRoot, runtimeDependency.slice("file:".length)));
const runtimeSourceRoot = realpathSync(gitValue(runtimeSourcePackage, ["rev-parse", "--show-toplevel"]));
const expectedVoxLoomRevision = gitValue(projectRoot, ["rev-parse", "HEAD"]);
const expectedRuntimeRevision = gitValue(runtimeSourceRoot, ["rev-parse", "HEAD"]);

function inspectDescendants(
  rootPid: number,
): Array<{ pid: number; command: string }> {
  const result = Bun.spawnSync(["ps", "-Ao", "pid=,ppid=,comm="]);
  if (result.exitCode !== 0) throw new Error("cannot inspect compiled process tree");
  const rows = new TextDecoder()
    .decode(result.stdout)
    .split("\n")
    .flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      return match === null
        ? []
        : [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }];
    });
  const descendantPids = new Set([rootPid]);
  const descendants: Array<{ pid: number; command: string }> = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (descendantPids.has(row.ppid) && !descendantPids.has(row.pid)) {
        descendantPids.add(row.pid);
        descendants.push({ pid: row.pid, command: row.command });
        changed = true;
      }
    }
  }
  return descendants;
}

async function reserveLoopbackPort(): Promise<number> {
  const reservation = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("reserved"),
  });
  const port = reservation.port;
  await reservation.stop(true);
  if (typeof port !== "number" || port < 1) {
    throw new Error("cannot reserve a loopback port for the compiled console");
  }
  return port;
}

async function readConsoleOpenUrl(
  stdout: ReadableStream<Uint8Array>,
): Promise<string> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("compiled console closed before startup");
      buffered += decoder.decode(chunk.value, { stream: true });
      const newline = buffered.indexOf("\n");
      if (newline === -1) continue;
      const line = buffered.slice(0, newline).trim();
      const match = line.match(/^VoxLoom console: (http:\/\/[^\s]+)$/u);
      if (match === null) throw new Error("compiled console startup output is invalid");
      return match[1]!;
    }
  } finally {
    reader.releaseLock();
  }
}

const init = Bun.spawnSync(
  [binary, "--data-dir", join(root, "data"), "init", "--json"],
  { cwd: sourceFreeCwd, env: environment },
);
if (init.exitCode !== 0) {
  throw new Error(new TextDecoder().decode(init.stderr));
}

const doctor = Bun.spawn(
  [binary, "--data-dir", join(root, "data"), "doctor", "--deep", "--json"],
  {
    cwd: sourceFreeCwd,
    env: { ...environment, VOXLOOM_PROCESS_TREE_OBSERVE_MS: "1000" },
    stdout: "pipe",
    stderr: "pipe",
  },
);
const observedDescendants = new Map<
  number,
  { command: string; sampleCount: number }
>();
let processTreeSamples = 0;
while (doctor.exitCode === null) {
  for (const descendant of inspectDescendants(doctor.pid)) {
    const observed = observedDescendants.get(descendant.pid);
    observedDescendants.set(descendant.pid, {
      command: descendant.command,
      sampleCount: (observed?.sampleCount ?? 0) + 1,
    });
  }
  processTreeSamples += 1;
  await Bun.sleep(20);
}
const doctorExit = await doctor.exited;
const stdout = await new Response(doctor.stdout).text();
const stderr = await new Response(doctor.stderr).text();
if (doctorExit !== 0) {
  throw new Error(stderr || stdout);
}
const report = JSON.parse(stdout) as Record<string, unknown>;
assertCompiledProvenance(
  report,
  expectedVoxLoomRevision,
  expectedRuntimeRevision,
);
const codingTaskDiagnostics = report.codingTaskDiagnostics as
  | Record<string, unknown>
  | undefined;
const diagnosticSetIsEmpty = (key: string): boolean => {
  const value = codingTaskDiagnostics?.[key] as
    | { count?: unknown; ids?: unknown }
    | undefined;
  return value?.count === 0 && Array.isArray(value.ids) && value.ids.length === 0;
};
const runRestartPhase = (phase: "prepare" | "resume"): Record<string, unknown> => {
  const result = Bun.spawnSync(
    [binary, "--data-dir", join(root, "data"), "doctor", "--deep", "--json"],
    {
      cwd: sourceFreeCwd,
      env: { ...environment, VOXLOOM_DOCTOR_RESTART_PHASE: phase },
    },
  );
  const output = new TextDecoder().decode(result.stdout);
  if (result.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr) || output);
  }
  return JSON.parse(output) as Record<string, unknown>;
};
const preparedRestart = runRestartPhase("prepare");
const resumedRestart = runRestartPhase("resume");
const observed = [...observedDescendants.values()];
const forbiddenDescendants = observed.filter((item) =>
  /(?:^|[/\\(])python(?:\d+(?:\.\d+)*)?\)?$|flyclaw.*sidecar|sidecar-process/iu.test(
    item.command,
  ),
);
const persistentDescendants = observed.filter((item) => item.sampleCount >= 10);
if (
  report.runtimeMode !== "in_process" ||
  report.runtimePack !== "ready" ||
  report.deepVerticalLoop !== "passed" ||
  report.runtimeOutputProjection !== "passed" ||
  report.messageLifecycle !== "passed" ||
  report.directAutoBinding !== "passed" ||
  report.directIsolation !== "passed" ||
  report.singleLogicalCard !== "passed" ||
  report.canonicalFinalContent !== "passed" ||
  report.durableRetryReconciliation !== "passed" ||
  report.agentCapabilityDefaults !== "passed" ||
  report.runtimeAuthorityIsolation !== "passed" ||
  report.codingForegroundResponsiveness !== "passed" ||
  report.codingTaskIsolation !== "passed" ||
  report.codingLeaseRecovery !== "passed" ||
  report.codingNotificationRecovery !== "passed" ||
  report.codingForegroundRecovery !== "passed" ||
  report.codingProtocolCompatibility !== "passed" ||
  codingTaskDiagnostics?.registrySchemaVersion !== REGISTRY_SCHEMA_VERSION ||
  !Array.isArray(codingTaskDiagnostics.workspaceSchemaVersions) ||
  codingTaskDiagnostics.workspaceSchemaVersions.length !== 0 ||
  !diagnosticSetIsEmpty("schedulesWithoutTasks") ||
  !diagnosticSetIsEmpty("tasksWithoutSchedules") ||
  !diagnosticSetIsEmpty("effectsWithoutSchedules") ||
  !diagnosticSetIsEmpty("schedulesWithoutEffects") ||
  !diagnosticSetIsEmpty("blockedAfterAcceptance") ||
  report.rebindTaskContinuity !== "passed" ||
  report.restartSeededDurableRunRecovery !== "not_run" ||
  preparedRestart.restartFixturePrepared !== "passed" ||
  resumedRestart.restartSeededDurableRunRecovery !== "passed" ||
  processTreeSamples < 1 ||
  forbiddenDescendants.length !== 0 ||
  persistentDescendants.length !== 0
) {
  throw new Error(
    `compiled smoke failed: ${JSON.stringify({ report, processTreeSamples, observedDescendants: observed, forbiddenDescendants, persistentDescendants })}`,
  );
}

// The Workbench is a separate listener (`serve --workbench-port`), not the
// console. Prove the embedded fonts are readable from the compiled bunfs and
// that the served CSS declares them.
const workbenchPort = await reserveLoopbackPort();
const workbenchProcess = Bun.spawn(
  [binary, "--data-dir", join(root, "workbench-data"), "serve", "--workbench-port", String(workbenchPort)],
  { cwd: sourceFreeCwd, env: environment, stdout: "pipe", stderr: "pipe" },
);
const workbenchStderrPromise = new Response(workbenchProcess.stderr).text();
try {
  const workbenchOrigin = `http://127.0.0.1:${workbenchPort}`;
  let cssResponse: Response | undefined;
  for (let attempt = 0; attempt < 100 && cssResponse === undefined; attempt += 1) {
    try { cssResponse = await fetch(`${workbenchOrigin}/assets/workbench.css`); } catch { await Bun.sleep(100); }
  }
  if (cssResponse === undefined) throw new Error("compiled Workbench did not start");
  const cssBody = await cssResponse.text();
  const fontResponse = await fetch(`${workbenchOrigin}/assets/fonts/inter-latin.var.woff2`);
  const fontBytes = new Uint8Array(await fontResponse.arrayBuffer());
  if (
    cssResponse.status !== 200 ||
    !cssBody.includes("@font-face") ||
    !cssBody.includes("Noto Sans SC") ||
    fontResponse.status !== 200 ||
    fontResponse.headers.get("content-type") !== "font/woff2" ||
    fontResponse.headers.get("cache-control")?.includes("immutable") !== true ||
    // wOF2 magic: the bunfs copy is the real font, not an empty or HTML body.
    new TextDecoder().decode(fontBytes.slice(0, 4)) !== "wOF2"
  ) {
    throw new Error("compiled Workbench font gate failed");
  }

  // The page and its bundle come from the compiled binary: the React document at `/`, a real script at `/assets/workbench.js`.
  const pageResponse = await fetch(`${workbenchOrigin}/`);
  const pageBody = await pageResponse.text();
  const appResponse = await fetch(`${workbenchOrigin}/assets/workbench.js`);
  const appBody = await appResponse.text();
  const retiredResponse = await fetch(`${workbenchOrigin}/next`);
  await retiredResponse.arrayBuffer();
  if (
    pageResponse.status !== 200 ||
    pageResponse.headers.get("content-type") !== "text/html; charset=utf-8" ||
    !pageBody.includes('<div id="root"></div>') ||
    !pageBody.includes('src="/assets/workbench.js"') ||
    appResponse.status !== 200 ||
    appResponse.headers.get("content-type") !== "text/javascript; charset=utf-8" ||
    appBody.length < 10_000 ||
    retiredResponse.status !== 404
  ) {
    throw new Error("compiled Workbench app gate failed");
  }
} finally {
  if (workbenchProcess.exitCode === null) workbenchProcess.kill("SIGTERM");
  await workbenchProcess.exited;
  void workbenchStderrPromise;
}

const consolePort = await reserveLoopbackPort();
const consoleProcess = Bun.spawn(
  [
    binary,
    "--data-dir",
    join(root, "console-data"),
    "console",
    "--port",
    String(consolePort),
  ],
  {
    cwd: sourceFreeCwd,
    env: environment,
    stdout: "pipe",
    stderr: "pipe",
  },
);
const consoleStderrPromise = new Response(consoleProcess.stderr).text();
const consoleObservedDescendants = new Map<
  number,
  { command: string; sampleCount: number }
>();
let consoleProcessTreeSamples = 0;
let consoleEvidence: {
  htmlLoaded: boolean;
  localizedShellAssets: boolean;
  apiAuthenticated: boolean;
  createdRevision: number;
  updatedRevision: number;
  agentSkills: "passed";
  /** R11: the repository section only exists in a build that includes the coding-pipeline feature. */
  repositoryBindings: "retired; Agent-only session binding passed";
};
try {
  const startupTimeout = setTimeout(() => consoleProcess.kill("SIGKILL"), 5_000);
  const openUrl = await readConsoleOpenUrl(consoleProcess.stdout);
  clearTimeout(startupTimeout);
  const parsedOpenUrl = new URL(openUrl);
  const consoleToken = new URLSearchParams(parsedOpenUrl.hash.slice(1)).get("token");
  if (
    parsedOpenUrl.hostname !== "127.0.0.1" ||
    parsedOpenUrl.port !== String(consolePort) ||
    consoleToken === null ||
    consoleToken.length < 16
  ) {
    throw new Error("compiled console open URL is invalid");
  }
  const origin = parsedOpenUrl.origin;
  const pageResponse = await fetch(origin);
  const html = await pageResponse.text();
  if (
    pageResponse.status !== 200 ||
    pageResponse.headers.get("content-security-policy")?.includes(
        "default-src 'self'",
      ) !== true ||
    !html.includes("VoxLoom 控制台") ||
    !html.includes('src="/assets/console.js"') ||
    !html.includes('href="/assets/console.css"') ||
    // Structural markers of the compiled shell (exact bytes from
    // src/admin/console/client/index.html). The legacy bundle carried the
    // same asset URLs and no inline script/style, so only these markers
    // prove a hand-written revert did not slip through.
    !html.includes('<main id="console-root" aria-busy="true">') ||
    !/<script src="\/assets\/console\.js" defer><\/script>/.test(html) ||
    /<script(?![^>]*\bsrc=)/iu.test(html) ||
    /\sstyle=/iu.test(html) ||
    html.includes(consoleToken)
  ) {
    throw new Error("compiled console HTML gate failed");
  }
  // The receipt claims localizedShellAssets, so fetch the assets themselves:
  // a binary serving 404, empty bodies or wrong content types would ship a
  // blank console while passing an HTML-only gate.
  const scriptResponse = await fetch(`${origin}/assets/console.js`);
  const scriptBody = await scriptResponse.text();
  const styleResponse = await fetch(`${origin}/assets/console.css`);
  const styleBody = await styleResponse.text();
  if (
    scriptResponse.status !== 200 ||
    scriptResponse.headers.get("content-type")?.includes("text/javascript") !== true ||
    scriptBody.trim() === "" ||
    scriptBody.includes("sourceMappingURL") ||
    styleResponse.status !== 200 ||
    styleResponse.headers.get("content-type")?.includes("text/css") !== true ||
    styleBody.trim() === ""
  ) {
    throw new Error("compiled console asset gate failed");
  }
  const authorization = { authorization: `Bearer ${consoleToken}` };
  const overviewResponse = await fetch(`${origin}/api/admin/v1/overview`, {
    headers: authorization,
  });
  if (overviewResponse.status !== 200) {
    throw new Error("compiled console API authentication failed");
  }
  const mutationHeaders = {
    ...authorization,
    origin,
    "content-type": "application/json",
  };
  const createdResponse = await fetch(`${origin}/api/admin/v1/agents`, {
    method: "POST",
    headers: mutationHeaders,
    body: JSON.stringify({
      displayName: "Compiled Console Agent",
      modelId: "fixture:model",
      instructions: "Verify the embedded administration console.",
    }),
  });
  const created = await createdResponse.json() as {
    agentId?: unknown;
    revision?: unknown;
  };
  if (
    createdResponse.status !== 201 ||
    typeof created.agentId !== "string" ||
    typeof created.revision !== "number"
  ) {
    throw new Error("compiled console Agent creation failed");
  }
  const skillSource = join(root, "compiled-skill");
  mkdirSync(skillSource);
  writeFileSync(join(skillSource, "SKILL.md"), "---\nname: compiled-skill\ndescription: Verify packaged Skill installation\n---\nRead original sources.\n");
  const skillResponse = await fetch(`${origin}/api/admin/v1/agents/${created.agentId}/skills`, {
    method: "POST", headers: mutationHeaders, body: JSON.stringify({ source: skillSource }),
  });
  const skill = await skillResponse.json() as { installed?: { name: string; digest: string } };
  if (skillResponse.status !== 201 || skill.installed?.name !== "compiled-skill" || !/^[0-9a-f]{64}$/u.test(skill.installed.digest)) {
    throw new Error("compiled Agent Skill installation failed");
  }
  const skillRef = { name: skill.installed.name, digest: skill.installed.digest };
  const updatedResponse = await fetch(
    `${origin}/api/admin/v1/agents/${created.agentId}`,
    {
      method: "PATCH",
      headers: mutationHeaders,
      body: JSON.stringify({
        expectedRevision: created.revision,
        displayName: "Compiled Console Agent Updated",
        skills: [skillRef],
      }),
    },
  );
  const updated = await updatedResponse.json() as {
    displayName?: unknown;
    revision?: unknown;
  };
  if (
    updatedResponse.status !== 200 ||
    updated.displayName !== "Compiled Console Agent Updated" ||
    updated.revision !== created.revision + 1
  ) {
    throw new Error("compiled console revision update failed");
  }
  const skillsResponse = await fetch(`${origin}/api/admin/v1/agents/${created.agentId}/skills`, { headers: authorization });
  const listedSkills = await skillsResponse.json() as { selected?: unknown; skills?: Array<{ name: string }> };
  if (skillsResponse.status !== 200 || JSON.stringify(listedSkills.selected) !== JSON.stringify([skillRef]) || listedSkills.skills?.[0]?.name !== "compiled-skill") {
    throw new Error("compiled Agent Skill selection readback failed");
  }
  // R12 retires repository registration in every build. A session binds its
  // Agent directly; repository behavior belongs to the Agent's workspace.
  const retired = await fetch(`${origin}/api/admin/v1/coding-workspaces`, { headers: authorization });
  const retiredBody = await retired.json() as { code?: unknown };
  const retiredCli = Bun.spawnSync([binary, "--data-dir", join(root, "console-data"), "coding-workspace", "list"], { cwd: sourceFreeCwd, env: environment });
  if (retired.status !== 404 || retiredBody.code !== "not_found" || retiredCli.exitCode === 0 ||
      !new TextDecoder().decode(retiredCli.stderr).includes("unknown command coding-workspace")) {
    throw new Error("compiled build still exposes retired repository registration");
  }
  // Bind a real discovered conversation without contacting an external channel.
  const fixtureRegistry = Registry.open(join(root, "console-data", "registry.sqlite"));
  try {
    fixtureRegistry.createConnection({ connectionId: "compiled-binding", displayName: "Fixture", clientId: "fixture", robotCode: "fixture", secretRef: "unused", secretGeneration: 1 });
    fixtureRegistry.discover({ provider: "dingtalk", connectionId: "compiled-binding", conversationId: "group", conversationKind: "group", displayName: "Group", seenAt: Date.now() });
  } finally { fixtureRegistry.close(); }
  const bind = Bun.spawnSync([binary, "--data-dir", join(root, "console-data"), "conversation", "bind",
    "--connection", "compiled-binding", "--conversation", "group", "--agent", created.agentId,
    "--json"], { cwd: sourceFreeCwd, env: environment });
  if (bind.exitCode !== 0) throw new Error(new TextDecoder().decode(bind.stderr));
  const installation = JSON.parse(new TextDecoder().decode(bind.stdout)) as { installationId: string; agentId: string };
  if (installation.agentId !== created.agentId || "repositoryBindings" in installation || "codingWorkspaceId" in installation) {
    throw new Error("compiled conversation binding does not follow the current Agent-only contract");
  }
  const installationsResponse = await fetch(`${origin}/api/admin/v1/installations`, { headers: authorization });
  const installations = await installationsResponse.json() as Array<typeof installation>;
  if (installationsResponse.status !== 200 || installations.find(item => item.installationId === installation.installationId)?.agentId !== created.agentId) {
    throw new Error("compiled conversation binding console readback failed");
  }
  const repositoryBindings = "retired; Agent-only session binding passed";
  for (let sample = 0; sample < 12; sample += 1) {
    for (const descendant of inspectDescendants(consoleProcess.pid)) {
      const observed = consoleObservedDescendants.get(descendant.pid);
      consoleObservedDescendants.set(descendant.pid, {
        command: descendant.command,
        sampleCount: (observed?.sampleCount ?? 0) + 1,
      });
    }
    consoleProcessTreeSamples += 1;
    await Bun.sleep(20);
  }
  consoleEvidence = {
    htmlLoaded: true,
    localizedShellAssets: true,
    apiAuthenticated: true,
    createdRevision: created.revision,
    updatedRevision: updated.revision,
    agentSkills: "passed",
    repositoryBindings,
  };
  consoleProcess.kill("SIGTERM");
  const consoleExit = await consoleProcess.exited;
  const consoleStderr = await consoleStderrPromise;
  if (consoleExit !== 0) {
    throw new Error(consoleStderr || "compiled console did not stop cleanly");
  }
} catch (error) {
  if (consoleProcess.exitCode === null) consoleProcess.kill("SIGKILL");
  await consoleProcess.exited;
  throw error;
}
const consoleObserved = [...consoleObservedDescendants.values()];
const consoleForbiddenDescendants = consoleObserved.filter((item) =>
  /(?:^|[/\\(])python(?:\d+(?:\.\d+)*)?\)?$|flyclaw.*sidecar|sidecar-process/iu.test(
    item.command,
  )
);
if (
  consoleProcessTreeSamples < 1 ||
  consoleObserved.length !== 0 ||
  consoleForbiddenDescendants.length !== 0
) {
  throw new Error(
    `compiled console process-tree gate failed: ${JSON.stringify({ consoleProcessTreeSamples, consoleObserved, consoleForbiddenDescendants })}`,
  );
}

console.log(
  JSON.stringify({
    status: "passed",
    binary,
    dataDir: join(root, "data"),
    processRestart: {
      prepareInvocation: "compiled-process-1",
      resumeInvocation: "compiled-process-2",
      seededDurableRunRecovery: "passed",
      realRuntimeSubmissionProof: "covered by the compiled deep doctor process",
    },
    processTreeSamples,
    observedDescendants: observed,
    forbiddenDescendants,
    persistentDescendants,
    administrationConsole: {
      ...consoleEvidence,
      processTreeSamples: consoleProcessTreeSamples,
      observedDescendants: consoleObserved,
      forbiddenDescendants: consoleForbiddenDescendants,
    },
  }),
);
