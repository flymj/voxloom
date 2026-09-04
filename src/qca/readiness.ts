import { redactSensitiveText } from "../secrets/credential-store.ts";
import { FetchQcaHttpPort, type QcaHttpPort } from "./http-port.ts";
import { QcaClient, QcaClientError } from "./qca-client.ts";

const PROBE_TIMEOUT_MS = 8_000;
const REJECTED_CREDENTIAL_STATUSES = new Set([401, 403]);

export interface QcaReadinessAgent {
  id: string;
  name: string;
  version: number;
}

export interface QcaReadinessEnvironment {
  id: string;
  name: string;
}

export interface QcaReadinessReport {
  kind: "qca";
  status: "ready" | "unused" | "failed";
  endpointConfigured: boolean;
  tokenConfigured: boolean;
  environments: QcaReadinessEnvironment[];
  agents: QcaReadinessAgent[];
  issues: string[];
}

export interface QcaReadinessInput {
  endpoint: string;
  token: string;
  port?: QcaHttpPort;
}

export async function inspectQcaReadiness(
  input: QcaReadinessInput,
): Promise<QcaReadinessReport> {
  const endpoint = input.endpoint.trim();
  const token = input.token.trim();
  if (endpoint === "") {
    return report("unused", { endpointConfigured: false, tokenConfigured: token !== "" });
  }
  if (token === "") {
    return report("failed", {
      endpointConfigured: true,
      tokenConfigured: false,
      issues: ["QCA endpoint is configured but VOXLOOM_QCA_PAT is not set"],
    });
  }
  try {
    // Constructed inside the try: FetchQcaHttpPort validates the endpoint and the
    // token and throws, and that throw must become this report, not crash doctor.
    const port = input.port ?? new FetchQcaHttpPort({ endpoint, token });
    const client = new QcaClient({ port, requestTimeoutMs: PROBE_TIMEOUT_MS });
    const [environments, agents] = await Promise.all([
      client.listEnvironments(),
      client.listAgents(),
    ]);
    return report("ready", {
      endpointConfigured: true,
      tokenConfigured: true,
      environments: environments.map((environment) => ({
        id: environment.id,
        name: environment.name,
      })),
      agents: agents.map((agent) => ({ id: agent.id, name: agent.name, version: agent.version })),
      issues: [
        ...(environments.length === 0
          ? ["QCA is reachable but no environment is visible to this token"]
          : []),
        ...(agents.length === 0
          ? ["QCA is reachable but no remote agent is visible to this token"]
          : []),
      ],
    });
  } catch (error) {
    return report("failed", {
      endpointConfigured: true,
      tokenConfigured: true,
      issues: [probeIssue(error, token)],
    });
  }
}

function report(
  status: QcaReadinessReport["status"],
  fields: {
    endpointConfigured: boolean;
    tokenConfigured: boolean;
    environments?: QcaReadinessEnvironment[];
    agents?: QcaReadinessAgent[];
    issues?: string[];
  },
): QcaReadinessReport {
  return {
    kind: "qca",
    status,
    endpointConfigured: fields.endpointConfigured,
    tokenConfigured: fields.tokenConfigured,
    environments: fields.environments ?? [],
    agents: fields.agents ?? [],
    issues: fields.issues ?? [],
  };
}

function probeIssue(error: unknown, token: string): string {
  const detail = redactSensitiveText(error instanceof Error ? error.message : error, [token]);
  if (error instanceof QcaClientError && REJECTED_CREDENTIAL_STATUSES.has(error.status)) {
    return `QCA rejected the configured credential, so set VOXLOOM_QCA_PAT to a personal access token that can reach this endpoint: ${detail}`;
  }
  return `QCA readiness probe failed: ${detail}`;
}
