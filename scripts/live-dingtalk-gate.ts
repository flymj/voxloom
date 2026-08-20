import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

type Observation = "yes" | "no" | "not_observed";

interface DirectProbe {
  inboxId: string;
  transportEventId: string;
  conversationId: string;
  inboxStatus: string;
  installationId: string;
  workspaceId: string;
  agentId: string;
  runtimeSessionId: string;
  runtimeRunId: string;
  runStatus: string;
  resultText: string;
  reactionState: string;
  runtimeCursor: number;
  outputDisposition: string;
  outTrackId: string;
  cardState: string;
  providerSequence: number;
  content: string;
  contentDigest: string;
  duplicateCount: number;
  runCount: number;
}

interface LiveReceipt {
  schemaVersion: "voxloom.dingtalk-live.v3";
  startedAt: string;
  completedAt: string;
  binarySha256: string;
  voxloomGitSha: string;
  runtime: { version: string; buildId: string; sourceRevision: string };
  sdk: {
    dingtalkStream: "2.1.7-beta.1";
    dingtalkOpenApi: "2.2.46";
  };
  identities: {
    conversationSha256: string;
    installationSha256: string;
    workspaceSha256: string;
    runtimeSessionSha256: string;
    firstRunSha256: string;
    cardStreamSha256: string;
    groupConversationSha256: string;
    groupInstallationSha256: string;
    codingTaskSha256: string;
  };
  automated: {
    streamConnected: boolean;
    directAutoBoundToDefaultAgent: boolean;
    durablePublicOutputAccepted: boolean;
    canonicalFinalContent: boolean;
    duplicateCallbackSingleRun: boolean;
    restartDidNotRerunFirstMessage: boolean;
    restartPreservedDirectBinding: boolean;
    groupBoundToCodingAgent: boolean;
    codingTaskAttributed: boolean;
    foregroundResponsiveWhileCodingActive: boolean;
    terminalDirectNotificationPersisted: boolean;
  };
  operatorObserved: {
    reactionAppeared: Observation;
    reactionRemovedAfterCard: Observation;
    incrementalSingleCard: Observation;
    terminalAnswerCorrect: Observation;
    duplicateProducedNoSecondReply: Observation;
    postRestartReply: Observation;
    foregroundReplyDuringCoding: Observation;
    completionDirectMessage: Observation;
  };
  groupFallback: {
    status: "not_run" | "passed" | "failed";
    note: string;
  };
  counters: {
    firstMessageRunCount: number;
    duplicateDeliveriesBeforeReplay: number;
    duplicateDeliveriesAfterReplay: number;
    totalRunsBeforeRestart: number;
    totalRunsAfterRestart: number;
    totalRunsAfterSecondMessage: number;
  };
  status: "passed" | "failed";
}

interface DiscoveredConversationRow {
  connectionId: string;
  conversationId: string;
  conversationKind: "group" | "direct" | "unknown";
}

interface TaskListRow {
  taskId: string;
  status: string;
  revision: number;
}

interface TaskDetail {
  task: {
    taskId: string;
    installationId: string;
    sourceInboxId: string;
    actorId: string;
    actorDisplayName: string;
    request: string;
    requestDigest: string;
    status: string;
    completedAt: number | null;
  };
  notification: {
    state: string;
    targetKind: string;
    providerReceipt: string;
  } | null;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") throw new Error(`required environment variable ${name} is missing`);
  return value;
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function runJson(
  binary: string,
  dataDir: string,
  args: string[],
  environment: Record<string, string | undefined> = process.env,
): unknown {
  const result = Bun.spawnSync([binary, "--data-dir", dataDir, ...args, "--json"], {
    env: environment,
  });
  const stdout = new TextDecoder().decode(result.stdout).trim();
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(stderr || stdout || `voxloom ${args.join(" ")} failed`);
  }
  return JSON.parse(stdout) as unknown;
}

function statusForConnection(
  binary: string,
  dataDir: string,
  connectionId: string,
): string {
  const rows = runJson(binary, dataDir, ["channel", "status"]) as Array<{
    connectionId: string;
    healthState: string;
  }>;
  return rows.find((row) => row.connectionId === connectionId)?.healthState ?? "stopped";
}

async function waitForStatus(
  binary: string,
  dataDir: string,
  connectionId: string,
  expected: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (statusForConnection(binary, dataDir, connectionId) === expected) return true;
    await Bun.sleep(1_000);
  }
  return false;
}

function rowToProbe(row: Record<string, unknown>): DirectProbe {
  return {
    inboxId: String(row.inbox_id),
    transportEventId: String(row.transport_event_id),
    conversationId: String(row.conversation_id),
    inboxStatus: String(row.inbox_status),
    installationId: String(row.installation_id),
    workspaceId: String(row.workspace_id),
    agentId: String(row.agent_id),
    runtimeSessionId: String(row.runtime_session_id),
    runtimeRunId: String(row.runtime_run_id),
    runStatus: String(row.run_status),
    resultText: String(row.result_text),
    reactionState: String(row.reaction_state),
    runtimeCursor: Number(row.runtime_cursor),
    outputDisposition: String(row.output_disposition),
    outTrackId: String(row.out_track_id),
    cardState: String(row.card_state),
    providerSequence: Number(row.provider_sequence),
    content: String(row.content),
    contentDigest: String(row.content_digest),
    duplicateCount: Number(row.duplicate_count),
    runCount: Number(row.run_count),
  };
}

function latestDirectProbe(
  registryPath: string,
  connectionId: string,
): DirectProbe | null {
  const database = new Database(registryPath, { readonly: true, strict: true });
  try {
    const row = database
      .query(
        `SELECT inbox.inbox_id,inbox.transport_event_id,inbox.conversation_id,
                inbox.status AS inbox_status,
                installations.installation_id,installations.workspace_id,
                installations.agent_id,runs.runtime_session_id,
                runs.runtime_run_id,runs.status AS run_status,runs.result_text,
                message_effects.reaction_state,message_effects.runtime_cursor,
                message_effects.output_disposition,message_effects.out_track_id,
                message_effects.card_state,message_effects.provider_sequence,
                message_effects.content,message_effects.content_digest,
                (SELECT COUNT(*) FROM runs AS one_run
                  WHERE one_run.inbox_id=inbox.inbox_id) AS run_count,
                (SELECT COUNT(*) FROM audit
                  WHERE audit.action='inbox.duplicate_delivery'
                    AND audit.entity_type='inbox'
                    AND audit.entity_id=inbox.inbox_id) AS duplicate_count
         FROM inbox
         JOIN discovered_conversations
           ON discovered_conversations.provider=inbox.provider
          AND discovered_conversations.connection_id=inbox.connection_id
          AND discovered_conversations.conversation_id=inbox.conversation_id
         JOIN installations
           ON installations.provider=inbox.provider
          AND installations.connection_id=inbox.connection_id
          AND installations.conversation_id=inbox.conversation_id
         JOIN runs ON runs.inbox_id=inbox.inbox_id
         JOIN message_effects ON message_effects.inbox_id=inbox.inbox_id
         WHERE inbox.connection_id=?
           AND discovered_conversations.conversation_kind='direct'
         ORDER BY inbox.created_at DESC,inbox.rowid DESC LIMIT 1`,
      )
      .get(connectionId) as Record<string, unknown> | null;
    return row === null ? null : rowToProbe(row);
  } finally {
    database.close();
  }
}

function totalRuns(registryPath: string): number {
  const database = new Database(registryPath, { readonly: true, strict: true });
  try {
    const row = database.query("SELECT COUNT(*) AS count FROM runs").get() as {
      count: number;
    };
    return Number(row.count);
  } finally {
    database.close();
  }
}

function foregroundCompletionTime(
  registryPath: string,
  connectionId: string,
  conversationId: string,
  sourceInboxId: string,
): number | null {
  const database = new Database(registryPath, { readonly: true, strict: true });
  try {
    const row = database
      .query(
        `SELECT inbox.updated_at
         FROM inbox JOIN runs ON runs.inbox_id=inbox.inbox_id
         WHERE inbox.connection_id=? AND inbox.conversation_id=?
           AND inbox.inbox_id<>? AND inbox.status='completed'
           AND runs.status='completed'
         ORDER BY inbox.updated_at DESC LIMIT 1`,
      )
      .get(connectionId, conversationId, sourceInboxId) as {
        updated_at: number;
      } | null;
    return row === null ? null : Number(row.updated_at);
  } finally {
    database.close();
  }
}

async function waitForDiscoveredGroup(
  binary: string,
  dataDir: string,
  connectionId: string,
  timeoutMs: number,
): Promise<DiscoveredConversationRow | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = runJson(binary, dataDir, [
      "conversation",
      "discovered",
    ]) as DiscoveredConversationRow[];
    const group = rows.find(
      (row) =>
        row.connectionId === connectionId && row.conversationKind === "group",
    );
    if (group !== undefined) return group;
    await Bun.sleep(500);
  }
  return null;
}

function tasksForInstallation(
  binary: string,
  dataDir: string,
  installationId: string,
): TaskListRow[] {
  const result = runJson(binary, dataDir, [
    "task",
    "list",
    "--installation",
    installationId,
  ]) as { tasks: TaskListRow[] };
  return result.tasks;
}

async function waitForTask(
  binary: string,
  dataDir: string,
  installationId: string,
  predicate: (task: TaskListRow) => boolean,
  timeoutMs: number,
): Promise<TaskListRow | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = tasksForInstallation(binary, dataDir, installationId).at(-1);
    if (task !== undefined && predicate(task)) return task;
    await Bun.sleep(500);
  }
  return null;
}

async function waitForTaskDetail(
  binary: string,
  dataDir: string,
  taskId: string,
  predicate: (detail: TaskDetail) => boolean,
  timeoutMs: number,
): Promise<TaskDetail | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detail = runJson(binary, dataDir, [
      "task",
      "show",
      "--task",
      taskId,
    ]) as TaskDetail;
    if (predicate(detail)) return detail;
    await Bun.sleep(500);
  }
  return null;
}

async function waitForDirectProbe(
  registryPath: string,
  connectionId: string,
  predicate: (probe: DirectProbe) => boolean,
  timeoutMs: number,
): Promise<DirectProbe | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = latestDirectProbe(registryPath, connectionId);
    if (probe !== null && predicate(probe)) return probe;
    await Bun.sleep(500);
  }
  return null;
}

async function observe(
  question: string,
  prompt: (question: string) => Promise<string>,
): Promise<Observation> {
  const answer = (await prompt(`${question} [yes/no/skip] `)).trim().toLowerCase();
  if (/^(y|yes|是)$/.test(answer)) return "yes";
  if (/^(n|no|否)$/.test(answer)) return "no";
  return "not_observed";
}

function sameFirstMessage(left: DirectProbe, right: DirectProbe): boolean {
  return (
    left.inboxId === right.inboxId &&
    left.runtimeRunId === right.runtimeRunId &&
    left.runCount === right.runCount &&
    left.outTrackId === right.outTrackId &&
    left.runtimeCursor === right.runtimeCursor &&
    left.providerSequence === right.providerSequence &&
    left.contentDigest === right.contentDigest
  );
}

const clientId = requiredEnvironment("VOXLOOM_DINGTALK_CLIENT_ID");
const clientSecret = requiredEnvironment("VOXLOOM_DINGTALK_CLIENT_SECRET");
const robotCode = requiredEnvironment("VOXLOOM_DINGTALK_ROBOT_CODE");
const streamingCardTemplateId = requiredEnvironment(
  "VOXLOOM_DINGTALK_CARD_TEMPLATE_ID",
);
const runtimeConfigDir = requiredEnvironment("VOXLOOM_RUNTIME_CONFIG_DIR");
const codingWorkspaceRoot = requiredEnvironment(
  "VOXLOOM_LIVE_CODING_WORKSPACE",
);
if (!existsSync(codingWorkspaceRoot)) {
  throw new Error("VOXLOOM_LIVE_CODING_WORKSPACE does not exist");
}
delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET;

const projectRoot = join(import.meta.dir, "..");
const binary = join(projectRoot, "dist", "voxloom");
if (!existsSync(binary)) throw new Error("dist/voxloom is missing; run bun run compile first");
for (const filename of ["runtime-models.json", "runtime-credentials.json"]) {
  const path = join(runtimeConfigDir, filename);
  if (!existsSync(path)) throw new Error(`${filename} is missing from VOXLOOM_RUNTIME_CONFIG_DIR`);
  JSON.parse(readFileSync(path, "utf8"));
}
const runtimeModels = JSON.parse(
  readFileSync(join(runtimeConfigDir, "runtime-models.json"), "utf8"),
) as { catalog?: Record<string, unknown> };
const modelId = Object.keys(runtimeModels.catalog ?? {}).sort()[0];
if (modelId === undefined) {
  throw new Error("runtime-models.json does not contain a configured model");
}

const gateRoot = mkdtempSync(join(tmpdir(), "voxloom-live-"));
chmodSync(gateRoot, 0o700);
const dataDir = join(gateRoot, "data");
const registryPath = join(dataDir, "registry.sqlite");
const runtimeDir = join(dataDir, "runtime");
mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
for (const filename of ["runtime-models.json", "runtime-credentials.json"]) {
  const target = join(runtimeDir, filename);
  copyFileSync(join(runtimeConfigDir, filename), target);
  chmodSync(target, 0o600);
}

const git = Bun.spawnSync(["git", "-C", projectRoot, "rev-parse", "HEAD"]);
if (git.exitCode !== 0) throw new Error("cannot resolve VoxLoom git revision");
const expectedVoxloomGitSha = new TextDecoder().decode(git.stdout).trim();
const startedAt = new Date().toISOString();
const receipt: LiveReceipt = {
  schemaVersion: "voxloom.dingtalk-live.v3",
  startedAt,
  completedAt: startedAt,
  binarySha256: sha256(readFileSync(binary)),
  voxloomGitSha: "",
  runtime: { version: "", buildId: "", sourceRevision: "" },
  sdk: {
    dingtalkStream: "2.1.7-beta.1",
    dingtalkOpenApi: "2.2.46",
  },
  identities: {
    conversationSha256: "",
    installationSha256: "",
    workspaceSha256: "",
    runtimeSessionSha256: "",
    firstRunSha256: "",
    cardStreamSha256: "",
    groupConversationSha256: "",
    groupInstallationSha256: "",
    codingTaskSha256: "",
  },
  automated: {
    streamConnected: false,
    directAutoBoundToDefaultAgent: false,
    durablePublicOutputAccepted: false,
    canonicalFinalContent: false,
    duplicateCallbackSingleRun: false,
    restartDidNotRerunFirstMessage: false,
    restartPreservedDirectBinding: false,
    groupBoundToCodingAgent: false,
    codingTaskAttributed: false,
    foregroundResponsiveWhileCodingActive: false,
    terminalDirectNotificationPersisted: false,
  },
  operatorObserved: {
    reactionAppeared: "not_observed",
    reactionRemovedAfterCard: "not_observed",
    incrementalSingleCard: "not_observed",
    terminalAnswerCorrect: "not_observed",
    duplicateProducedNoSecondReply: "not_observed",
    postRestartReply: "not_observed",
    foregroundReplyDuringCoding: "not_observed",
    completionDirectMessage: "not_observed",
  },
  groupFallback: {
    status: "not_run",
    note: "Permanent direct-recipient rejection was not induced; textual group attribution is not a documented native DingTalk mention.",
  },
  counters: {
    firstMessageRunCount: 0,
    duplicateDeliveriesBeforeReplay: 0,
    duplicateDeliveriesAfterReplay: 0,
    totalRunsBeforeRestart: 0,
    totalRunsAfterRestart: 0,
    totalRunsAfterSecondMessage: 0,
  },
  status: "failed",
};

const readline = createInterface({ input: process.stdin, output: process.stdout });
const prompt = (question: string) => readline.question(question);
let serve: ReturnType<typeof Bun.spawn> | null = null;
const stopServe = async () => {
  if (serve === null) return;
  serve.kill("SIGTERM");
  await serve.exited;
  serve = null;
};
const startServe = () => {
  serve = Bun.spawn([binary, "--data-dir", dataDir, "serve"], {
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
};

try {
  runJson(binary, dataDir, ["init"]);
  const agent = runJson(binary, dataDir, [
    "agent",
    "add",
    "--name",
    "Live Direct Helper",
    "--model",
    modelId,
    "--instructions",
    "用中文简短回答，并以“VoxLoom：”开头。",
    "--capabilities",
    "assistant,coding",
  ]) as { agentId: string };
  const codingWorkspace = runJson(binary, dataDir, [
    "coding-workspace",
    "add",
    "--name",
    "Live isolated coding fixture",
    "--path",
    codingWorkspaceRoot,
  ]) as { codingWorkspaceId: string };
  const connection = runJson(
    binary,
    dataDir,
    [
      "channel",
      "add",
      "--name",
      "Live DingTalk",
      "--client-id",
      clientId,
      "--robot-code",
      robotCode,
    ],
    { ...process.env, VOXLOOM_DINGTALK_CLIENT_SECRET: clientSecret },
  ) as { connectionId: string; revision: number };
  runJson(binary, dataDir, [
    "channel",
    "configure",
    "--connection",
    connection.connectionId,
    "--default-agent",
    agent.agentId,
    "--streaming-card-template-id",
    streamingCardTemplateId,
    "--streaming-card-content-key",
    "content",
    "--expected-revision",
    String(connection.revision),
  ]);
  const doctor = runJson(binary, dataDir, ["doctor"]) as {
    runtime: { version: string; buildId: string };
    voxloomSourceRevision: string;
    voxloomSourceDirty: boolean;
    runtimeSourceRevision: string;
    runtimeSourceDirty: boolean;
  };
  receipt.voxloomGitSha = doctor.voxloomSourceRevision;
  if (doctor.voxloomSourceRevision !== expectedVoxloomGitSha) {
    throw new Error("compiled VoxLoom revision does not match current Git HEAD");
  }
  if (doctor.voxloomSourceDirty || doctor.runtimeSourceDirty) {
    throw new Error("compiled source provenance is dirty; rebuild from clean trees");
  }
  receipt.runtime = {
    version: doctor.runtime.version,
    buildId: doctor.runtime.buildId,
    sourceRevision: doctor.runtimeSourceRevision,
  };

  startServe();
  receipt.automated.streamConnected = await waitForStatus(
    binary,
    dataDir,
    connection.connectionId,
    "ready",
    60_000,
  );
  if (!receipt.automated.streamConnected) {
    throw new Error("DingTalk Stream did not become ready");
  }

  console.log("请现在与机器人单聊，发送：请用一句话介绍 VoxLoom。等待回答结束后继续。");
  await prompt("第一条单聊消息已经发送并收到最终回答后，按回车：");
  const first = await waitForDirectProbe(
    registryPath,
    connection.connectionId,
    (probe) => probe.cardState === "finalized" && probe.inboxStatus === "completed",
    90_000,
  );
  if (first === null) throw new Error("no completed direct card reply was persisted");

  receipt.identities = {
    conversationSha256: sha256(first.conversationId),
    installationSha256: sha256(first.installationId),
    workspaceSha256: sha256(first.workspaceId),
    runtimeSessionSha256: sha256(first.runtimeSessionId),
    firstRunSha256: sha256(first.runtimeRunId),
    cardStreamSha256: sha256(first.outTrackId),
    groupConversationSha256: "",
    groupInstallationSha256: "",
    codingTaskSha256: "",
  };
  receipt.automated.directAutoBoundToDefaultAgent =
    first.agentId === agent.agentId &&
    first.installationId !== "" &&
    first.workspaceId !== "" &&
    first.runtimeSessionId !== "";
  receipt.automated.durablePublicOutputAccepted =
    first.inboxStatus === "completed" &&
    first.runStatus === "completed" &&
    first.runCount === 1 &&
    first.runtimeCursor > 0 &&
    first.outputDisposition === "accepted" &&
    first.reactionState === "removed" &&
    first.cardState === "finalized";
  receipt.automated.canonicalFinalContent =
    first.resultText !== "" &&
    first.resultText === first.content &&
    first.contentDigest === `sha256:${sha256(first.content)}`;
  receipt.counters.firstMessageRunCount = first.runCount;
  receipt.counters.duplicateDeliveriesBeforeReplay = first.duplicateCount;

  receipt.operatorObserved.reactionAppeared = await observe(
    "回答前，原消息上是否出现过 👀？",
    prompt,
  );
  receipt.operatorObserved.reactionRemovedAfterCard = await observe(
    "第一段回答出现在卡片后，👀 是否被移除？",
    prompt,
  );
  receipt.operatorObserved.incrementalSingleCard = await observe(
    "回答是否在同一张卡片中逐步增长，且没有出现第二张回答卡片？",
    prompt,
  );
  receipt.operatorObserved.terminalAnswerCorrect = await observe(
    "最终内容是否完整，并以“VoxLoom：”开头？",
    prompt,
  );

  console.log("请在钉钉 Stream 回调调试/重放工具中重放第一条单聊回调，必须保持同一 msgId。");
  await prompt("钉钉显示回调重放并收到成功 ACK 后，按回车：");
  await Bun.sleep(1_000);
  const replayed = latestDirectProbe(registryPath, connection.connectionId);
  if (replayed === null) throw new Error("direct callback disappeared after replay");
  receipt.counters.duplicateDeliveriesAfterReplay = replayed.duplicateCount;
  receipt.automated.duplicateCallbackSingleRun =
    sameFirstMessage(first, replayed) &&
    replayed.duplicateCount === first.duplicateCount + 1 &&
    replayed.runCount === 1;
  receipt.operatorObserved.duplicateProducedNoSecondReply = await observe(
    "回调重放后，钉钉中是否没有出现第二条回答或第二张卡片？",
    prompt,
  );

  receipt.counters.totalRunsBeforeRestart = totalRuns(registryPath);
  await stopServe();
  startServe();
  const restartReady = await waitForStatus(
    binary,
    dataDir,
    connection.connectionId,
    "ready",
    60_000,
  );
  await Bun.sleep(1_000);
  const afterRestart = latestDirectProbe(registryPath, connection.connectionId);
  receipt.counters.totalRunsAfterRestart = totalRuns(registryPath);
  receipt.automated.restartDidNotRerunFirstMessage =
    restartReady &&
    afterRestart !== null &&
    sameFirstMessage(first, afterRestart) &&
    receipt.counters.totalRunsAfterRestart ===
      receipt.counters.totalRunsBeforeRestart;

  console.log("服务已经用同一数据目录重启。请在同一单聊中再发送：第二次测试。等待回答结束。");
  await prompt("第二条消息收到最终回答后，按回车：");
  const second = await waitForDirectProbe(
    registryPath,
    connection.connectionId,
    (probe) =>
      probe.transportEventId !== first.transportEventId &&
      probe.cardState === "finalized" &&
      probe.inboxStatus === "completed",
    90_000,
  );
  receipt.counters.totalRunsAfterSecondMessage = totalRuns(registryPath);
  receipt.automated.restartPreservedDirectBinding =
    second !== null &&
    second.installationId === first.installationId &&
    second.workspaceId === first.workspaceId &&
    second.runtimeSessionId === first.runtimeSessionId &&
    second.runtimeRunId !== first.runtimeRunId &&
    receipt.counters.totalRunsAfterSecondMessage ===
      receipt.counters.totalRunsAfterRestart + 1;
  receipt.operatorObserved.postRestartReply = await observe(
    "重启后是否仍在同一单聊中收到一张正确的流式回答卡片？",
    prompt,
  );

  console.log(
    "请把机器人加入一个专用测试群，并在群里 @机器人 发送：VoxLoom 群绑定探测。看到配置提示后继续。",
  );
  await prompt("测试群已经发送探测消息后，按回车：");
  const discoveredGroup = await waitForDiscoveredGroup(
    binary,
    dataDir,
    connection.connectionId,
    60_000,
  );
  if (discoveredGroup === null) {
    throw new Error("no DingTalk group was discovered");
  }
  const groupInstallation = runJson(binary, dataDir, [
    "conversation",
    "bind",
    "--connection",
    connection.connectionId,
    "--conversation",
    discoveredGroup.conversationId,
    "--agent",
    agent.agentId,
    "--revision-policy",
    "latest",
    "--coding-workspace",
    codingWorkspace.codingWorkspaceId,
  ]) as {
    installationId: string;
    agentId: string;
    codingWorkspaceId: string | null;
  };
  receipt.identities.groupConversationSha256 = sha256(
    discoveredGroup.conversationId,
  );
  receipt.identities.groupInstallationSha256 = sha256(
    groupInstallation.installationId,
  );
  receipt.automated.groupBoundToCodingAgent =
    groupInstallation.agentId === agent.agentId &&
    groupInstallation.codingWorkspaceId === codingWorkspace.codingWorkspaceId;

  const codingRequest =
    "请检查测试仓库，运行完整验证并报告结果；这是 VoxLoom live coding gate。";
  console.log(`请在刚才的测试群里 @机器人 发送：${codingRequest}`);
  await prompt("编程请求已经发送后，按回车：");
  const admittedTask = await waitForTask(
    binary,
    dataDir,
    groupInstallation.installationId,
    () => true,
    60_000,
  );
  if (admittedTask === null) throw new Error("no coding task was admitted");
  const admittedDetail = runJson(binary, dataDir, [
    "task",
    "show",
    "--task",
    admittedTask.taskId,
  ]) as TaskDetail;
  receipt.identities.codingTaskSha256 = sha256(admittedTask.taskId);
  receipt.automated.codingTaskAttributed =
    admittedDetail.task.installationId === groupInstallation.installationId &&
    admittedDetail.task.actorId !== "" &&
    admittedDetail.task.actorDisplayName !== "" &&
    admittedDetail.task.request === codingRequest &&
    admittedDetail.task.requestDigest !== "";

  console.log(
    "请立即在同一群里再次 @机器人 发送：后台任务期间还能回答吗？并等待这条普通问答完成。",
  );
  await prompt("任务期间的普通问答已经收到最终回答后，按回车：");
  const foregroundDeadline = Date.now() + 90_000;
  let foregroundCompletedAt: number | null = null;
  while (Date.now() < foregroundDeadline && foregroundCompletedAt === null) {
    foregroundCompletedAt = foregroundCompletionTime(
      registryPath,
      connection.connectionId,
      discoveredGroup.conversationId,
      admittedDetail.task.sourceInboxId,
    );
    if (foregroundCompletedAt === null) await Bun.sleep(500);
  }
  receipt.operatorObserved.foregroundReplyDuringCoding = await observe(
    "普通问答是否在编程任务结束前通过同一张流式卡片完成？",
    prompt,
  );

  const terminalTask = await waitForTaskDetail(
    binary,
    dataDir,
    admittedTask.taskId,
    (detail) =>
      ["completed", "failed", "cancelled"].includes(detail.task.status) &&
      detail.notification?.state === "delivered",
    10 * 60_000,
  );
  if (terminalTask === null) {
    throw new Error("coding task or its direct notification did not finish");
  }
  receipt.automated.foregroundResponsiveWhileCodingActive =
    foregroundCompletedAt !== null &&
    terminalTask.task.completedAt !== null &&
    foregroundCompletedAt <= terminalTask.task.completedAt;
  receipt.automated.terminalDirectNotificationPersisted =
    terminalTask.notification?.state === "delivered" &&
    terminalTask.notification.targetKind === "direct" &&
    terminalTask.notification.providerReceipt !== "";
  receipt.operatorObserved.completionDirectMessage = await observe(
    "任务发起人是否在钉钉单聊中收到了任务完成、失败或取消提醒？",
    prompt,
  );

  const automatedPassed = Object.values(receipt.automated).every(Boolean);
  const observedPassed = Object.values(receipt.operatorObserved).every(
    (value) => value === "yes",
  );
  receipt.status = automatedPassed && observedPassed ? "passed" : "failed";
} catch (error) {
  console.error(
    `Live gate failed: ${error instanceof Error ? error.message : String(error)}`,
  );
} finally {
  await stopServe();
  readline.close();
  receipt.completedAt = new Date().toISOString();
  const receiptsDir = join(projectRoot, "docs", "verification");
  mkdirSync(receiptsDir, { recursive: true });
  const timestamp = receipt.completedAt.replaceAll(":", "-");
  const receiptPath = join(
    receiptsDir,
    `live-dingtalk-slice4-${timestamp}.json`,
  );
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(receiptPath, 0o600);
  rmSync(gateRoot, { recursive: true, force: true });
  console.log(`Redacted receipt: ${receiptPath}`);
  if (receipt.status !== "passed") process.exitCode = 1;
}
