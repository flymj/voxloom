// `voxloom connect` — thin host adapter over the shared family connect core
// (@aerie/agent-core `connect` namespace). The core owns the provider
// catalog, credential-source chain (OpenCode auth reuse), discovery, and the
// runtime config upserts through RuntimeHost's config-only dispatch face.
// VoxLoom's deployment policy is agent binding: `--agent ID` points that
// agent at the connected model.
import { connect } from "@aerie/agent-core";
import type { ConnectInput } from "@aerie/agent-core/connect";

import type { AdminService } from "./admin/admin-service.ts";
import type { VoxLoomPaths } from "./config/paths.ts";
import { RuntimeHost } from "./runtime/runtime-host.ts";
import type { Registry } from "./storage/registry.ts";

export interface ConnectCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const CONNECT_HELP =
  "voxloom [--data-dir PATH] connect [PROVIDER/MODEL] [--api-key KEY] [--base-url URL] [--format openai|openai-responses|anthropic] [--agent ID] [--json]";

export function parseApiFormat(value: string): ConnectInput["apiFormat"] {
  if (value === "") return undefined;
  if (value === "openai" || value === "openai-responses" || value === "anthropic") {
    return value;
  }
  throw new Error("--format must be openai, openai-responses, or anthropic");
}

export async function connectCommand(
  paths: VoxLoomPaths,
  registry: Registry,
  admin: AdminService,
  args: readonly string[],
  json: boolean,
): Promise<ConnectCliResult> {
  const refText = args[0] !== undefined && !args[0].startsWith("--") ? args[0] : "";
  const optionArgs = refText === "" ? args : args.slice(1);
  const values = new Map<string, string>();
  for (let index = 0; index < optionArgs.length; index += 1) {
    const token = optionArgs[index] ?? "";
    if (!token.startsWith("--")) throw new Error(`unexpected argument ${token}`);
    const name = token.includes("=") ? token.slice(2, token.indexOf("=")) : token.slice(2);
    if (!["api-key", "base-url", "format", "agent"].includes(name)) {
      throw new Error(`unknown option --${name}`);
    }
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : null;
    const value = inline ?? optionArgs[++index];
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new Error(`--${name} requires a value`);
    }
    values.set(name, value);
  }

  const apiFormat = parseApiFormat(values.get("format") ?? "");
  const host = await RuntimeHost.start({ paths, sessionStore: registry });
  try {
    const outcome = await connect.applyConnect({
      runtime: { dispatchResult: (method, params) => host.config(method, params) },
      io: connect.terminalConnectIo(),
      input: {
        ...(refText === "" ? {} : { ref: connect.parseConnectModelRef(refText) }),
        apiKey: values.get("api-key") ?? "",
        baseUrl: values.get("base-url") ?? "",
        ...(apiFormat ? { apiFormat } : {}),
      },
    });

    const agentId = values.get("agent") ?? "";
    let boundAgent: string | null = null;
    if (agentId !== "") {
      const agent = admin.agent(agentId);
      admin.updateAgent(agentId, agent.revision, { modelId: outcome.modelId });
      boundAgent = agentId;
    }
    const payload = {
      connected: outcome.modelId,
      provider: outcome.provider,
      model: outcome.model,
      reusedStoredKey: outcome.reusedStoredKey,
      agent: boundAgent,
    };
    return {
      code: 0,
      stdout: json
        ? JSON.stringify(payload)
        : `connected ${outcome.modelId}${outcome.reusedStoredKey ? " (reused stored key)" : ""}` +
          (boundAgent === null ? "" : `\nagent ${boundAgent} now uses ${outcome.modelId}`) +
          `\nnext: voxloom agent add --name NAME --model ${outcome.modelId} --instructions TEXT`,
      stderr: "",
    };
  } finally {
    await host.close();
  }
}
