import { mkdirSync } from "node:fs";

import { serveApp, waitForShutdownSignal } from "./app.ts";
import { resolvePaths, type VoxLoomPaths } from "./config/paths.ts";
import type {
  AgentCapability,
  AgentCreateInput,
  AgentLimits,
} from "./domain.ts";
import { runDoctor } from "./doctor.ts";
import type { CodingTaskStatus } from "./coding/task-model.ts";
import {
  CredentialStore,
  readInjectedDingTalkSecret,
  redact,
} from "./secrets/credential-store.ts";
import { Registry } from "./storage/registry.ts";
import type { InstallationBindingOptions } from "./storage/registry.ts";
import { WorkspaceManager } from "./workspaces/workspace-manager.ts";
import { AdminService } from "./admin/admin-service.ts";
import { startAdminConsole } from "./admin/console-server.ts";
import { connectCommand, CONNECT_HELP } from "./connect-cli.ts";

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface ParsedInvocation {
  paths: VoxLoomPaths;
  command: string[];
  json: boolean;
}

interface ParsedOptions {
  values: Map<string, string>;
  flags: Set<string>;
}

const HELP = `Usage:
  voxloom [--data-dir PATH] init [--json]
  voxloom [--data-dir PATH] agent add --name NAME --model MODEL --instructions TEXT [--capabilities assistant,coding] [--knowloom-kb KB] [limits] [--json]
  voxloom [--data-dir PATH] agent list|show|update|enable|disable [options] [--json]
  voxloom [--data-dir PATH] coding-workspace add|list|show|enable|disable [options] [--json]
  voxloom [--data-dir PATH] channel add --name NAME --client-id ID --robot-code CODE [--json]
  voxloom [--data-dir PATH] channel list|show|enable|disable|status [options] [--json]
  voxloom [--data-dir PATH] channel configure --connection ID [--name NAME] [--client-id ID] [--robot-code CODE] [--streaming-card-template-id ID] [--streaming-card-content-key KEY] [--reaction-emoji EMOJI] --expected-revision N [--json]
  voxloom [--data-dir PATH] channel default-agent --connection ID (--agent ID | --clear) --expected-revision N [--json]
  voxloom [--data-dir PATH] channel smoke --connection ID (--conversation ID | --user ID) [--json]
  ${CONNECT_HELP}
  voxloom [--data-dir PATH] conversation discovered|list|show [options] [--json]
  voxloom [--data-dir PATH] conversation bind --connection ID --conversation ID --agent ID [--revision-policy latest|pinned] [--agent-revision N] [--coding-workspace ID] [--expected-revision N] [--json]
  voxloom [--data-dir PATH] conversation unbind --installation ID --expected-revision N [--json]
  voxloom [--data-dir PATH] installation pause|resume|rebind|unbind [options] [--json]
  voxloom [--data-dir PATH] group ...  # compatibility alias for conversation
  voxloom [--data-dir PATH] knowledge import|list|show|disable|search [options] [--json]
  voxloom [--data-dir PATH] knowledge candidate list|show|edit|confirm|reject [options] [--json]
  voxloom [--data-dir PATH] workspace status|purge|purge-all [options] [--json]
  voxloom [--data-dir PATH] task list [--installation ID] [--state STATE] [--json]
  voxloom [--data-dir PATH] task show --task ID [--json]
  voxloom [--data-dir PATH] task cancel|retry --task ID --expected-revision N [--json]
  voxloom [--data-dir PATH] console [--port N]
  voxloom [--data-dir PATH] serve
  voxloom [--data-dir PATH] doctor [--deep] [--json]`;

function optionName(token: string): string {
  return token.split("=", 1)[0] ?? token;
}

function parseInvocation(argv: readonly string[]): ParsedInvocation {
  for (const token of argv) {
    const name = optionName(token);
    if (name === "--client-secret" || name === "--access-token") {
      throw new Error(`unknown option ${name}`);
    }
  }

  const args = [...argv];
  let dataDir: string | undefined;
  if (args[0] === "--data-dir") {
    if (args.length < 2 || args[1]?.startsWith("--")) {
      throw new Error("--data-dir requires a value");
    }
    dataDir = args.splice(0, 2)[1];
  }
  const json = args.includes("--json");
  const command = args.filter((item) => item !== "--json");
  return { paths: resolvePaths(dataDir), command, json };
}

function parseOptions(
  args: readonly string[],
  valueNames: readonly string[],
  flagNames: readonly string[] = [],
): ParsedOptions {
  const allowedValues = new Set(valueNames);
  const allowedFlags = new Set(flagNames);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) throw new Error(`unexpected argument ${token}`);
    const name = optionName(token);
    if (allowedFlags.has(name)) {
      if (token.includes("=")) throw new Error(`${name} does not accept a value`);
      flags.add(name);
      continue;
    }
    if (!allowedValues.has(name)) throw new Error(`unknown option ${name}`);
    if (values.has(name)) throw new Error(`duplicate option ${name}`);
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : null;
    const value = inline ?? args[++index];
    if (value === undefined || value.startsWith("--") || value === "") {
      throw new Error(`${name} requires a value`);
    }
    values.set(name, value);
  }
  return { values, flags };
}

function required(options: ParsedOptions, name: string): string {
  const value = options.values.get(name)?.trim() ?? "";
  if (value === "") throw new Error(`${name} is required`);
  return value;
}

function integer(options: ParsedOptions, name: string, requiredValue = true): number | null {
  const raw = options.values.get(name);
  if (raw === undefined && !requiredValue) return null;
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be positive`);
  return value;
}

const AGENT_CONFIG_OPTIONS = [
  "--name",
  "--model",
  "--instructions",
  "--capabilities",
  "--knowloom-kb",
  "--max-concurrent-tasks",
  "--max-child-agents",
  "--max-task-runtime-seconds",
  "--max-child-runtime-seconds",
  "--max-tool-calls",
] as const;

// "none" clears the binding on update; a bare selector sets it.
function agentKnowloomKb(options: ParsedOptions): string | null | undefined {
  const raw = options.values.get("--knowloom-kb");
  if (raw === undefined) return undefined;
  const value = raw.trim();
  return value === "" || value === "none" ? null : value;
}

function agentCapabilities(options: ParsedOptions): AgentCapability[] | undefined {
  const raw = options.values.get("--capabilities");
  if (raw === undefined) return undefined;
  const values = raw.split(",").map((item) => item.trim());
  if (
    values.length === 0 ||
    values.some((item) => item !== "assistant" && item !== "coding")
  ) {
    throw new Error("--capabilities must contain assistant and/or coding");
  }
  return values as AgentCapability[];
}

function unboundedInteger(
  options: ParsedOptions,
  name: string,
): number | null | undefined {
  const raw = options.values.get(name);
  if (raw === undefined) return undefined;
  if (raw === "unbounded") return null;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer or unbounded`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer or unbounded`);
  }
  return value;
}

function agentLimits(options: ParsedOptions): Partial<AgentLimits> | undefined {
  const entries = [
    ["maxConcurrentTasks", "--max-concurrent-tasks"],
    ["maxChildAgentsPerTask", "--max-child-agents"],
    ["maxTaskRuntimeSeconds", "--max-task-runtime-seconds"],
    ["maxChildRuntimeSeconds", "--max-child-runtime-seconds"],
    ["maxToolCallsPerTask", "--max-tool-calls"],
  ] as const;
  const result: Partial<AgentLimits> = {};
  for (const [field, option] of entries) {
    const value = unboundedInteger(options, option);
    if (value !== undefined) result[field] = value;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function success(value: unknown, json: boolean): CliResult {
  return {
    code: 0,
    stdout:
      typeof value === "string" && !json
        ? value
        : JSON.stringify(value, null, json ? 0 : 2),
    stderr: "",
  };
}

function notFound(label: string): never {
  throw new Error(`${label} not found`);
}

async function readMaskedSecret(): Promise<string | null> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") return null;
  process.stderr.write("DingTalk ClientSecret: ");
  return await new Promise<string>((resolve, reject) => {
    const bytes: string[] = [];
    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (chunk: Buffer | string) => {
      const text = String(chunk);
      for (const character of text) {
        if (character === "\r" || character === "\n") {
          cleanup();
          resolve(bytes.join(""));
          return;
        }
        if (character === "\u0003") {
          cleanup();
          reject(new Error("secret input cancelled"));
          return;
        }
        if (character === "\u007f" || character === "\b") bytes.pop();
        else if (character >= " ") bytes.push(character);
      }
    };
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdin.on("data", onData);
  });
}

async function agentCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "add") {
    const options = parseOptions(args.slice(1), AGENT_CONFIG_OPTIONS);
    const capabilities = agentCapabilities(options);
    const limits = agentLimits(options);
    const knowloomKb = agentKnowloomKb(options);
    const input: AgentCreateInput = {
      displayName: required(options, "--name"),
      modelId: required(options, "--model"),
      instructions: required(options, "--instructions"),
    };
    if (capabilities !== undefined) input.capabilityPacks = capabilities;
    if (limits !== undefined) input.limits = limits;
    if (knowloomKb !== undefined) input.knowloomKb = knowloomKb;
    return success(
      admin.createAgent(input),
      json,
    );
  }
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listAgents(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--agent"]);
    return success(
      admin.agent(required(options, "--agent")),
      json,
    );
  }
  if (action === "update") {
    const options = parseOptions(args.slice(1), [
      "--agent",
      "--expected-revision",
      ...AGENT_CONFIG_OPTIONS,
    ]);
    const patch: Partial<AgentCreateInput> = {};
    const displayName = options.values.get("--name");
    const modelId = options.values.get("--model");
    const instructions = options.values.get("--instructions");
    const capabilities = agentCapabilities(options);
    const limits = agentLimits(options);
    const knowloomKb = agentKnowloomKb(options);
    if (displayName !== undefined) patch.displayName = displayName;
    if (modelId !== undefined) patch.modelId = modelId;
    if (instructions !== undefined) patch.instructions = instructions;
    if (capabilities !== undefined) patch.capabilityPacks = capabilities;
    if (limits !== undefined) patch.limits = limits;
    if (knowloomKb !== undefined) patch.knowloomKb = knowloomKb;
    return success(
      admin.updateAgent(
        required(options, "--agent"),
        integer(options, "--expected-revision")!,
        patch,
      ),
      json,
    );
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), ["--agent", "--expected-revision"]);
    return success(
      admin.setAgentEnabled(
        required(options, "--agent"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  throw new Error("unknown agent command");
}

async function channelCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
  knownSecrets: string[],
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "add") {
    const options = parseOptions(args.slice(1), ["--name", "--client-id", "--robot-code"]);
    const clientId = required(options, "--client-id");
    const injected = readInjectedDingTalkSecret();
    delete process.env.VOXLOOM_DINGTALK_CLIENT_SECRET;
    const secret = injected ?? (await readMaskedSecret());
    if (secret === null || secret.trim() === "") {
      throw new Error(
        "DingTalk ClientSecret is required through VOXLOOM_DINGTALK_CLIENT_SECRET or masked TTY input",
      );
    }
    knownSecrets.push(secret);
    return success(
      admin.createChannel({
        displayName: required(options, "--name"),
        clientId,
        robotCode: required(options, "--robot-code"),
        clientSecret: secret,
      }),
      json,
    );
  }
  if (action === "list" || action === "status") {
    parseOptions(args.slice(1), []);
    return success(admin.listChannels(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--connection"]);
    return success(
      admin.channel(required(options, "--connection")),
      json,
    );
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--connection",
      "--expected-revision",
    ]);
    return success(
      admin.setChannelEnabled(
        required(options, "--connection"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  if (action === "configure") {
    const options = parseOptions(
      args.slice(1),
      [
        "--connection",
        "--name",
        "--client-id",
        "--robot-code",
        "--streaming-card-template-id",
        "--streaming-card-content-key",
        "--reaction-emoji",
        "--expected-revision",
      ],
      ["--clear-streaming-card-template"],
    );
    if (
      options.flags.has("--clear-streaming-card-template") &&
      options.values.has("--streaming-card-template-id")
    ) {
      throw new Error(
        "--streaming-card-template-id conflicts with --clear-streaming-card-template",
      );
    }
    const connectionId = required(options, "--connection");
    const current = admin.channel(connectionId);
    return success(
      admin.configureChannel({
        connectionId,
        expectedRevision: integer(options, "--expected-revision")!,
        displayName: options.values.get("--name") ?? current.displayName,
        clientId: options.values.get("--client-id") ?? current.clientId,
        robotCode: options.values.get("--robot-code") ?? current.robotCode,
        streamingCardTemplateId: options.flags.has("--clear-streaming-card-template")
          ? null
          : options.values.get("--streaming-card-template-id") ??
            current.streamingCardTemplateId,
        streamingCardContentKey:
          options.values.get("--streaming-card-content-key") ??
          current.streamingCardContentKey,
        reactionEmoji:
          options.values.get("--reaction-emoji") ?? current.reactionEmoji,
      }),
      json,
    );
  }
  if (action === "default-agent") {
    const options = parseOptions(
      args.slice(1),
      ["--connection", "--agent", "--expected-revision"],
      ["--clear"],
    );
    const clear = options.flags.has("--clear");
    const agentId = options.values.get("--agent") ?? null;
    if (clear === (agentId !== null)) {
      throw new Error("channel default-agent needs exactly one of --agent or --clear");
    }
    return success(
      admin.setChannelDefaultAgent({
        connectionId: required(options, "--connection"),
        expectedRevision: integer(options, "--expected-revision")!,
        defaultAgentId: clear ? null : agentId,
      }),
      json,
    );
  }
  if (action === "smoke") {
    const options = parseOptions(args.slice(1), [
      "--connection",
      "--conversation",
      "--user",
    ]);
    return success(
      await admin.smokeTestChannel({
        connectionId: required(options, "--connection"),
        conversationId: options.values.get("--conversation") ?? null,
        userId: options.values.get("--user") ?? null,
      }),
      json,
    );
  }
  throw new Error("unknown channel command");
}

async function codingWorkspaceCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "add") {
    const options = parseOptions(args.slice(1), ["--name", "--path"]);
    return success(
      admin.createCodingWorkspace({
        displayName: required(options, "--name"),
        rootPath: required(options, "--path"),
      }),
      json,
    );
  }
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listCodingWorkspaces(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--coding-workspace"]);
    return success(
      admin.codingWorkspace(required(options, "--coding-workspace")),
      json,
    );
  }
  if (action === "enable" || action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--coding-workspace",
      "--expected-revision",
    ]);
    return success(
      admin.setCodingWorkspaceEnabled(
        required(options, "--coding-workspace"),
        action === "enable",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  throw new Error("unknown coding workspace command");
}

function bindingOptions(
  options: ParsedOptions,
  defaultToLatest: boolean,
): InstallationBindingOptions {
  const rawPolicy = options.values.get("--revision-policy");
  const rawRevision = options.values.get("--agent-revision");
  if (rawPolicy === undefined && !defaultToLatest) {
    if (rawRevision !== undefined) {
      throw new Error("--agent-revision requires --revision-policy pinned");
    }
    return {};
  }
  const policy = rawPolicy ?? "latest";
  if (policy !== "latest" && policy !== "pinned") {
    throw new Error("--revision-policy must be latest or pinned");
  }
  if (policy === "latest") {
    if (rawRevision !== undefined) {
      throw new Error("latest revision policy cannot use --agent-revision");
    }
    return { agentRevisionPolicy: "follow_latest", pinnedAgentRevision: null };
  }
  return {
    agentRevisionPolicy: "pinned",
    pinnedAgentRevision: integer(options, "--agent-revision")!,
  };
}

async function conversationCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "discovered") {
    parseOptions(args.slice(1), []);
    return success(admin.listDiscoveredConversations(), json);
  }
  if (action === "list") {
    parseOptions(args.slice(1), []);
    return success(admin.listInstallations(), json);
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    return success(
      admin.installation(required(options, "--installation")),
      json,
    );
  }
  if (action === "bind") {
    const options = parseOptions(args.slice(1), [
      "--connection",
      "--conversation",
      "--agent",
      "--revision-policy",
      "--agent-revision",
      "--coding-workspace",
      "--expected-revision",
    ]);
    const binding = bindingOptions(options, true);
    binding.codingWorkspaceId = options.values.get("--coding-workspace") ?? null;
    return success(
      admin.bindInstallation({
        connectionId: required(options, "--connection"),
        conversationId: required(options, "--conversation"),
        agentId: required(options, "--agent"),
        agentRevisionPolicy:
          binding.agentRevisionPolicy ?? "follow_latest",
        pinnedAgentRevision: binding.pinnedAgentRevision ?? null,
        codingWorkspaceId: binding.codingWorkspaceId ?? null,
        expectedRevision: integer(options, "--expected-revision", false),
      }),
      json,
    );
  }
  if (action === "unbind") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--expected-revision",
    ]);
    return success(
      admin.setInstallationState(
        required(options, "--installation"),
        "unbind",
        integer(options, "--expected-revision")!,
      ),
      json,
    );
  }
  throw new Error("unknown conversation command");
}

async function installationCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "pause" || action === "resume" || action === "unbind") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--expected-revision",
    ]);
    const installationId = required(options, "--installation");
    const expectedRevision = integer(options, "--expected-revision")!;
    const result = admin.setInstallationState(
      installationId,
      action,
      expectedRevision,
    );
    return success(result, json);
  }
  if (action === "rebind") {
    const options = parseOptions(
      args.slice(1),
      [
        "--installation",
        "--agent",
        "--revision-policy",
        "--agent-revision",
        "--coding-workspace",
        "--expected-revision",
      ],
      ["--clear-coding-workspace"],
    );
    if (
      options.flags.has("--clear-coding-workspace") &&
      options.values.has("--coding-workspace")
    ) {
      throw new Error("--coding-workspace conflicts with --clear-coding-workspace");
    }
    const binding = bindingOptions(options, false);
    if (options.flags.has("--clear-coding-workspace")) {
      binding.codingWorkspaceId = null;
    } else if (options.values.has("--coding-workspace")) {
      binding.codingWorkspaceId = options.values.get("--coding-workspace")!;
    }
    return success(
      admin.rebindInstallation({
        installationId: required(options, "--installation"),
        agentId: required(options, "--agent"),
        expectedRevision: integer(options, "--expected-revision")!,
        ...binding,
      }),
      json,
    );
  }
  throw new Error("unknown installation command");
}

async function knowledgeCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "candidate") {
    const candidateAction = args[1] ?? "";
    const optionNames = [
      "--installation",
      "--candidate",
      "--title",
      "--content",
      "--expected-revision",
    ];
    const options = parseOptions(args.slice(2), optionNames);
    const installationId = required(options, "--installation");
    if (candidateAction === "list") {
      return success(admin.installationKnowledge(installationId).dynamicCandidates, json);
    }
    if (candidateAction === "show") {
      return success(
        admin.dynamicKnowledgeCandidate(
          installationId,
          required(options, "--candidate"),
        ),
        json,
      );
    }
    if (candidateAction === "edit") {
      return success(
        admin.editDynamicKnowledge({
          installationId,
          candidateId: required(options, "--candidate"),
          expectedRevision: integer(options, "--expected-revision")!,
          title: required(options, "--title"),
          content: required(options, "--content"),
        }),
        json,
      );
    }
    if (candidateAction === "confirm") {
      return success(
        admin.confirmDynamicKnowledge({
          installationId,
          candidateId: required(options, "--candidate"),
          expectedRevision: integer(options, "--expected-revision")!,
        }),
        json,
      );
    }
    if (candidateAction === "reject") {
      return success(
        admin.rejectDynamicKnowledge({
          installationId,
          candidateId: required(options, "--candidate"),
          expectedRevision: integer(options, "--expected-revision")!,
        }),
        json,
      );
    }
    throw new Error("unknown dynamic candidate command");
  }
  if (action === "import") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--release",
      "--label",
    ]);
    return success(admin.importStaticKnowledge({
      installationId: required(options, "--installation"),
      releaseDir: required(options, "--release"),
      label: required(options, "--label"),
    }), json);
  }
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    return success(
      admin.installationKnowledge(required(options, "--installation")).staticBundles,
      json,
    );
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--installation", "--bundle"]);
    return success(
      admin.staticKnowledgeBundle(
        required(options, "--installation"),
        required(options, "--bundle"),
      ),
      json,
    );
  }
  if (action === "disable") {
    const options = parseOptions(args.slice(1), [
      "--installation",
      "--bundle",
      "--expected-revision",
    ]);
    return success(
      admin.disableStaticKnowledge({
        installationId: required(options, "--installation"),
        bundleId: required(options, "--bundle"),
        expectedRevision: integer(options, "--expected-revision")!,
      }),
      json,
    );
  }
  if (action === "search") {
    const options = parseOptions(args.slice(1), ["--installation", "--query"]);
    return success(
      admin.searchKnowledge(
        required(options, "--installation"),
        required(options, "--query"),
      ),
      json,
    );
  }
  throw new Error("unknown knowledge command");
}

async function workspaceCommand(
  registry: Registry,
  workspaces: WorkspaceManager,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "status") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    const installation = registry.getInstallation(required(options, "--installation")) ??
      notFound("Conversation installation");
    const store = workspaces.open(installation);
    return success(
      {
        installationId: installation.installationId,
        workspaceId: installation.workspaceId,
        enabled: installation.enabled,
        messageCount: store.count("conversation_messages"),
        bundleCount: store.count("static_bundles"),
        activeBundleCount: store.listStaticBundles().filter((bundle) => bundle.active).length,
        queryTraceCount: store.count("knowledge_queries"),
      },
      json,
    );
  }
  if (action === "purge") {
    const options = parseOptions(args.slice(1), ["--installation"]);
    const installation = registry.getInstallation(required(options, "--installation")) ??
      notFound("Conversation installation");
    return success(
      {
        installationId: installation.installationId,
        purgedMessages: workspaces.open(installation).purgeExpiredMessages(Date.now()),
      },
      json,
    );
  }
  if (action === "purge-all") {
    parseOptions(args.slice(1), []);
    let purgedMessages = 0;
    let workspaceCount = 0;
    let failedWorkspaces = 0;
    for (const installation of registry.listInstallations()) {
      try {
        purgedMessages += workspaces
          .open(installation)
          .purgeExpiredMessages(Date.now());
        workspaceCount += 1;
      } catch {
        failedWorkspaces += 1;
      }
    }
    return success({ workspaceCount, purgedMessages, failedWorkspaces }, json);
  }
  throw new Error("unknown workspace command");
}

const CODING_TASK_STATES = new Set<CodingTaskStatus>([
  "queued",
  "running",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
]);

function taskState(options: ParsedOptions): CodingTaskStatus | null {
  const raw = options.values.get("--state");
  if (raw === undefined) return null;
  if (!CODING_TASK_STATES.has(raw as CodingTaskStatus)) {
    throw new Error("--state is not a valid coding task state");
  }
  return raw as CodingTaskStatus;
}

async function taskCommand(
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<CliResult> {
  const action = args[0] ?? "";
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--installation", "--state"]);
    const selectedState = taskState(options);
    const installationId = options.values.get("--installation");
    if (installationId === undefined) {
      return success(
        admin.listTasks({ installationId: null, state: selectedState }),
        json,
      );
    }
    return success(
      admin.listTasks({ installationId, state: selectedState }),
      json,
    );
  }
  if (action === "show") {
    const options = parseOptions(args.slice(1), ["--task"]);
    return success(admin.taskDetail(required(options, "--task")), json);
  }
  if (action === "cancel" || action === "retry") {
    const options = parseOptions(args.slice(1), [
      "--task",
      "--expected-revision",
    ]);
    const taskId = required(options, "--task");
    const expectedRevision = integer(options, "--expected-revision")!;
    return success(
      action === "cancel"
        ? admin.cancelTask(taskId, expectedRevision)
        : admin.retryTask(taskId, expectedRevision),
      json,
    );
  }
  throw new Error("unknown task command");
}

export async function runCli(argv: readonly string[]): Promise<CliResult> {
  const knownSecrets: string[] = [];
  try {
    const invocation = parseInvocation(argv);
    const [command, ...args] = invocation.command;
    if (command === undefined || command === "help" || command === "--help" || command === "-h") {
      return success(HELP, false);
    }
    mkdirSync(invocation.paths.root, { recursive: true });
    if (command === "serve") {
      parseOptions(args, []);
      await serveApp(invocation.paths);
      return success("VoxLoom stopped", false);
    }
    if (command === "console") {
      const options = parseOptions(args, ["--port"]);
      const console = await startAdminConsole({
        paths: invocation.paths,
        port: integer(options, "--port", false) ?? 47_821,
      });
      process.stdout.write(`VoxLoom console: ${console.openUrl}\n`);
      try {
        await waitForShutdownSignal();
      } finally {
        await console.stop();
      }
      return success("VoxLoom console stopped", false);
    }
    const credentials = CredentialStore.open(invocation.paths.credentialsFile);
    const registry = Registry.open(invocation.paths.registryDb);
    const workspaces = new WorkspaceManager(invocation.paths.workspacesDir);
    const admin = new AdminService({ registry, workspaces, credentials });
    try {
      if (command === "init") {
        parseOptions(args, []);
        return success({ initialized: true, dataDir: invocation.paths.root }, invocation.json);
      }
      if (command === "agent") {
        return await agentCommand(admin, args, invocation.json);
      }
      if (command === "connect") {
        return await connectCommand(invocation.paths, registry, admin, args, invocation.json);
      }
      if (command === "coding-workspace") {
        return await codingWorkspaceCommand(admin, args, invocation.json);
      }
      if (command === "channel") {
        return await channelCommand(
          admin,
          args,
          invocation.json,
          knownSecrets,
        );
      }
      if (command === "conversation" || command === "group") {
        return await conversationCommand(admin, args, invocation.json);
      }
      if (command === "installation") {
        return await installationCommand(admin, args, invocation.json);
      }
      if (command === "knowledge") {
        return await knowledgeCommand(admin, args, invocation.json);
      }
      if (command === "workspace") {
        return await workspaceCommand(registry, workspaces, args, invocation.json);
      }
      if (command === "task") {
        return await taskCommand(admin, args, invocation.json);
      }
      if (command === "doctor") {
        const options = parseOptions(args, [], ["--deep"]);
        const report = await runDoctor(
          invocation.paths,
          registry,
          credentials,
          options.flags.has("--deep"),
        );
        return {
          code: report.ok ? 0 : 1,
          stdout: JSON.stringify(report, null, invocation.json ? 0 : 2),
          stderr: "",
        };
      }
      throw new Error(`unknown command ${command}`);
    } finally {
      workspaces.close();
      registry.close();
    }
  } catch (error) {
    return {
      code: 2,
      stdout: "",
      stderr: String(redact(error instanceof Error ? error.message : String(error), knownSecrets)),
    };
  }
}

export { HELP as CLI_HELP };
