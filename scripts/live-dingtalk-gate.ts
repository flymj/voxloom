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

interface LiveReceipt {
  schemaVersion: "voxloom.dingtalk-live.v1";
  startedAt: string;
  completedAt: string;
  binarySha256: string;
  voxloomGitSha: string;
  runtime: { version: string; buildId: string; sourceRevision: string };
  sdk: {
    dingtalkStream: "2.1.7-beta.1";
    dingtalkOpenApi: "2.2.46";
  };
  connectionId: string;
  conversationIdSha256: string[];
  checks: {
    streamConnected: boolean;
    discoveredBeforeBind: boolean;
    mentionedReply: boolean;
    twoGroupsDifferentAgents: boolean;
    duplicateCallbackSingleRun: boolean;
    reconnectRecovered: boolean;
    restartPreservedBinding: boolean;
    nonMentionDelivered: "yes" | "no" | "not_observed";
  };
  runs: Array<{
    inboxId: string;
    runtimeRunId: string;
    outboundStatus: string;
  }>;
  status: "passed" | "failed";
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
  predicate: (status: string) => boolean,
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = statusForConnection(binary, dataDir, connectionId);
    if (predicate(status)) return status;
    await Bun.sleep(1_000);
  }
  return null;
}

function queryRuns(registryPath: string): LiveReceipt["runs"] {
  const database = new Database(registryPath, { readonly: true, strict: true });
  try {
    return database
      .query(
        `SELECT runs.inbox_id,runs.runtime_run_id,COALESCE(outbound.status,'missing') AS outbound_status
         FROM runs LEFT JOIN outbound ON outbound.inbox_id=runs.inbox_id
         ORDER BY runs.created_at,runs.inbox_id`,
      )
      .all()
      .map((row) => {
        const value = row as Record<string, unknown>;
        return {
          inboxId: String(value.inbox_id),
          runtimeRunId: String(value.runtime_run_id),
          outboundStatus: String(value.outbound_status),
        };
      });
  } finally {
    database.close();
  }
}

function latestEventProbe(
  registryPath: string,
  connectionId: string,
  conversationId: string,
): { transportEventId: string; runCount: number; duplicateCount: number } | null {
  const database = new Database(registryPath, { readonly: true, strict: true });
  try {
    const row = database
      .query(
        `SELECT inbox.transport_event_id,
                (SELECT COUNT(*) FROM runs WHERE runs.inbox_id=inbox.inbox_id) AS run_count,
                (SELECT COUNT(*) FROM audit
                  WHERE audit.action='inbox.duplicate_delivery'
                    AND audit.entity_type='inbox'
                    AND audit.entity_id=inbox.inbox_id) AS duplicate_count
         FROM inbox
         WHERE inbox.connection_id=? AND inbox.conversation_id=?
         ORDER BY inbox.created_at DESC,inbox.rowid DESC LIMIT 1`,
      )
      .get(connectionId, conversationId) as {
        transport_event_id: string;
        run_count: number;
        duplicate_count: number;
      } | null;
    return row === null
      ? null
      : {
          transportEventId: row.transport_event_id,
          runCount: Number(row.run_count),
          duplicateCount: Number(row.duplicate_count),
        };
  } finally {
    database.close();
  }
}

async function yes(
  question: string,
  prompt: (question: string) => Promise<string>,
): Promise<boolean> {
  return /^(y|yes|是)$/i.test((await prompt(`${question} [y/N] `)).trim());
}

const clientId = requiredEnvironment("VOXLOOM_DINGTALK_CLIENT_ID");
const clientSecret = requiredEnvironment("VOXLOOM_DINGTALK_CLIENT_SECRET");
const robotCode = requiredEnvironment("VOXLOOM_DINGTALK_ROBOT_CODE");
const streamingCardTemplateId = requiredEnvironment(
  "VOXLOOM_DINGTALK_CARD_TEMPLATE_ID",
);
const runtimeConfigDir = requiredEnvironment("VOXLOOM_RUNTIME_CONFIG_DIR");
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
const checks: LiveReceipt["checks"] = {
  streamConnected: false,
  discoveredBeforeBind: false,
  mentionedReply: false,
  twoGroupsDifferentAgents: false,
  duplicateCallbackSingleRun: false,
  reconnectRecovered: false,
  restartPreservedBinding: false,
  nonMentionDelivered: "not_observed",
};
const receipt: LiveReceipt = {
  schemaVersion: "voxloom.dingtalk-live.v1",
  startedAt,
  completedAt: startedAt,
  binarySha256: sha256(readFileSync(binary)),
  voxloomGitSha: "",
  runtime: { version: "", buildId: "", sourceRevision: "" },
  sdk: {
    dingtalkStream: "2.1.7-beta.1",
    dingtalkOpenApi: "2.2.46",
  },
  connectionId: "",
  conversationIdSha256: [],
  checks,
  runs: [],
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
  const agentA = runJson(binary, dataDir, [
    "agent",
    "add",
    "--name",
    "Live Agent A",
    "--model",
    modelId,
    "--instructions",
    "回答时以 A: 开头。",
  ]) as { agentId: string };
  const agentB = runJson(binary, dataDir, [
    "agent",
    "add",
    "--name",
    "Live Agent B",
    "--model",
    modelId,
    "--instructions",
    "回答时以 B: 开头。",
  ]) as { agentId: string };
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
  receipt.connectionId = connection.connectionId;
  runJson(binary, dataDir, [
    "channel",
    "configure",
    "--connection",
    connection.connectionId,
    "--default-agent",
    agentA.agentId,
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
  checks.streamConnected =
    (await waitForStatus(
      binary,
      dataDir,
      connection.connectionId,
      (status) => status === "ready",
      60_000,
    )) === "ready";
  if (!checks.streamConnected) throw new Error("DingTalk Stream did not become ready");

  console.log("请确认机器人已加入两个测试群。先在群 A @机器人发送任意问题。");
  await prompt("群 A 首次 @ 已发送后按回车继续：");
  const discoveredA = runJson(binary, dataDir, ["group", "discovered"]) as Array<{
    connectionId: string;
    conversationId: string;
  }>;
  const conversationA = (await prompt("请输入群 A 的 conversationId：")).trim();
  if (
    !discoveredA.some(
      (item) =>
        item.connectionId === connection.connectionId &&
        item.conversationId === conversationA,
    )
  ) {
    throw new Error("group A was not discovered before binding");
  }
  const beforeBindings = runJson(binary, dataDir, ["group", "list"]) as Array<{
    conversationId: string;
  }>;
  checks.discoveredBeforeBind = !beforeBindings.some(
    (item) => item.conversationId === conversationA,
  );
  runJson(binary, dataDir, [
    "group",
    "bind",
    "--connection",
    connection.connectionId,
    "--conversation",
    conversationA,
    "--agent",
    agentA.agentId,
  ]);
  console.log("请再次在群 A @机器人，确认回复体现 Agent A 的 A: 指令。");
  const replyA = await yes("群 A 是否收到正确回复？", prompt);

  console.log("现在在群 B 首次 @机器人发送任意问题。");
  await prompt("群 B 首次 @ 已发送后按回车继续：");
  const discoveredB = runJson(binary, dataDir, ["group", "discovered"]) as Array<{
    connectionId: string;
    conversationId: string;
  }>;
  const conversationB = (await prompt("请输入群 B 的 conversationId：")).trim();
  if (
    conversationB === conversationA ||
    !discoveredB.some(
      (item) =>
        item.connectionId === connection.connectionId &&
        item.conversationId === conversationB,
    )
  ) {
    throw new Error("group B was not independently discovered");
  }
  runJson(binary, dataDir, [
    "group",
    "bind",
    "--connection",
    connection.connectionId,
    "--conversation",
    conversationB,
    "--agent",
    agentB.agentId,
  ]);
  console.log("请再次在群 B @机器人，确认回复体现 Agent B 的 B: 指令。");
  const replyB = await yes("群 B 是否收到正确且不同的回复？", prompt);
  checks.mentionedReply = replyA && replyB;
  const bindings = runJson(binary, dataDir, ["group", "list"]) as Array<{
    conversationId: string;
    agentId: string;
  }>;
  checks.twoGroupsDifferentAgents =
    replyA &&
    replyB &&
    bindings.find((item) => item.conversationId === conversationA)?.agentId !==
      bindings.find((item) => item.conversationId === conversationB)?.agentId;

  const runsBeforeReplay = queryRuns(registryPath).length;
  const beforeReplay = latestEventProbe(
    registryPath,
    connection.connectionId,
    conversationA,
  );
  if (beforeReplay === null || beforeReplay.runCount !== 1) {
    throw new Error("cannot identify the group A callback/run for replay");
  }
  console.log(
    "请在钉钉侧的 Stream 回调调试/重放工具中，重放群 A 刚才完全相同的回调（同一 msgId）。",
  );
  const replayAcknowledged = await yes(
    "钉钉侧是否确认同一回调已重放且收到成功 ACK？",
    prompt,
  );
  await Bun.sleep(1_000);
  const afterReplay = latestEventProbe(
    registryPath,
    connection.connectionId,
    conversationA,
  );
  checks.duplicateCallbackSingleRun =
    replayAcknowledged &&
    afterReplay !== null &&
    afterReplay.transportEventId === beforeReplay.transportEventId &&
    afterReplay.runCount === beforeReplay.runCount &&
    afterReplay.duplicateCount === beforeReplay.duplicateCount + 1 &&
    queryRuns(registryPath).length === runsBeforeReplay;

  console.log("请暂时断开本机网络，等待钉钉 Stream 进入重连状态。");
  await prompt("网络已断开后按回车：");
  const observedReconnect =
    (await waitForStatus(
      binary,
      dataDir,
      connection.connectionId,
      (status) => status !== "ready",
      30_000,
    )) !== null;
  await prompt("请恢复网络，恢复后按回车：");
  const recovered =
    (await waitForStatus(
      binary,
      dataDir,
      connection.connectionId,
      (status) => status === "ready",
      90_000,
    )) === "ready";
  checks.reconnectRecovered = observedReconnect && recovered;

  await stopServe();
  const bindingsBeforeRestart = JSON.stringify(
    runJson(binary, dataDir, ["group", "list"]),
  );
  startServe();
  const restartReady =
    (await waitForStatus(
      binary,
      dataDir,
      connection.connectionId,
      (status) => status === "ready",
      60_000,
    )) === "ready";
  const bindingsAfterRestart = JSON.stringify(
    runJson(binary, dataDir, ["group", "list"]),
  );
  console.log("请在重启后的群 A 再次 @机器人，无需重新绑定。");
  const restartReply = await yes("重启后是否仍收到正确回复？", prompt);
  checks.restartPreservedBinding =
    restartReady && restartReply && bindingsBeforeRestart === bindingsAfterRestart;

  console.log("可选：在群 A 发送一条不 @机器人的消息，观察机器人是否收到。");
  const nonMention = (await prompt("结果输入 yes / no / skip：")).trim().toLowerCase();
  checks.nonMentionDelivered =
    nonMention === "yes" ? "yes" : nonMention === "no" ? "no" : "not_observed";

  receipt.conversationIdSha256 = [conversationA, conversationB].map(sha256);
  const requiredChecks = [
    checks.streamConnected,
    checks.discoveredBeforeBind,
    checks.mentionedReply,
    checks.twoGroupsDifferentAgents,
    checks.duplicateCallbackSingleRun,
    checks.reconnectRecovered,
    checks.restartPreservedBinding,
  ];
  receipt.status = requiredChecks.every(Boolean) ? "passed" : "failed";
} catch (error) {
  console.error(
    `Live gate failed: ${error instanceof Error ? error.message : String(error)}`,
  );
} finally {
  await stopServe();
  readline.close();
  receipt.completedAt = new Date().toISOString();
  if (existsSync(registryPath)) receipt.runs = queryRuns(registryPath);
  const receiptsDir = join(projectRoot, "receipts");
  mkdirSync(receiptsDir, { recursive: true });
  const timestamp = receipt.completedAt.replaceAll(":", "-");
  const receiptPath = join(receiptsDir, `live-${timestamp}.json`);
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  chmodSync(receiptPath, 0o600);
  rmSync(gateRoot, { recursive: true, force: true });
  console.log(`Redacted receipt: ${receiptPath}`);
  if (receipt.status !== "passed") process.exitCode = 1;
}
