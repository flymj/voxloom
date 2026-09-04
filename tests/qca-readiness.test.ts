import { describe, expect, test } from "bun:test";

import type { QcaHttpPort, QcaHttpRequest, QcaHttpResponse } from "../src/qca/http-port.ts";
import { QcaClientError } from "../src/qca/qca-client.ts";
import { inspectQcaReadiness } from "../src/qca/readiness.ts";

const ENDPOINT = "https://api.qoder.com/api/v1/cloud";
const TOKEN = "pat_live_9tokenvalue0987654321zz";
const AGENT_ID = "agent_00o8tennlspa8gg24bn9";
const OTHER_AGENT_ID = "agent_00o8tennlspa8gg24bnb";
const ENVIRONMENT_ID = "env_00o8t90v62cxtaibrvv3";
const OTHER_ENVIRONMENT_ID = "env_00o8t90v62cxtaibrvv5";
const PROBE_TIMEOUT_MS = 8_000;

interface FakePort {
  port: QcaHttpPort;
  sent: QcaHttpRequest[];
}

function fakePort(
  respond: (request: QcaHttpRequest) => QcaHttpResponse | Promise<QcaHttpResponse>,
): FakePort {
  const sent: QcaHttpRequest[] = [];
  const port: QcaHttpPort = {
    send(request) {
      sent.push(request);
      return Promise.resolve(respond(request));
    },
    stream() {
      throw new Error("the readiness probe must not open a stream");
    },
  };
  return { port, sent };
}

function listingPort(options: { agents?: unknown[]; environments?: unknown[] } = {}): FakePort {
  const agents = options.agents ?? [{ id: AGENT_ID, name: "Researcher", version: 3 }];
  const environments = options.environments ?? [{ id: ENVIRONMENT_ID, name: "Default" }];
  return fakePort((request) => ({
    status: 200,
    body: JSON.stringify({ data: request.path === "/agents" ? agents : environments }),
  }));
}

function errorBody(message: string, requestId = "req_00oa11"): string {
  return JSON.stringify({
    request_id: requestId,
    error: { type: "authentication_error", message },
    request: { headers: { Authorization: `Bearer ${TOKEN}` } },
  });
}

function firstIssue(issues: readonly string[]): string {
  const issue = issues[0];
  if (issue === undefined) throw new Error("expected at least one issue");
  return issue;
}

describe("inspectQcaReadiness when the plane is not configured", () => {
  test("an absent endpoint is unused rather than failed", async () => {
    const fake = listingPort();

    const report = await inspectQcaReadiness({ endpoint: "", token: TOKEN, port: fake.port });

    expect(report.kind).toBe("qca");
    expect(report.status).toBe("unused");
    expect(report.issues).toEqual([]);
    expect(report.endpointConfigured).toBe(false);
    expect(report.environments).toEqual([]);
    expect(report.agents).toEqual([]);
    expect(fake.sent).toEqual([]);
  });

  test("a blank endpoint is unused even when only whitespace was configured", async () => {
    const report = await inspectQcaReadiness({ endpoint: "   ", token: TOKEN });

    expect(report.status).toBe("unused");
    expect(report.issues).toEqual([]);
  });

  test("a configured endpoint without a token fails and names the environment variable", async () => {
    const fake = listingPort();

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: "", port: fake.port });

    expect(report.status).toBe("failed");
    expect(report.endpointConfigured).toBe(true);
    expect(report.tokenConfigured).toBe(false);
    expect(report.issues).toEqual([
      "QCA endpoint is configured but VOXLOOM_QCA_PAT is not set",
    ]);
    expect(fake.sent).toEqual([]);
  });
});

describe("inspectQcaReadiness when the plane answers", () => {
  test("a reachable endpoint is ready and reports the environments and agent versions", async () => {
    const fake = listingPort({
      agents: [
        { id: AGENT_ID, name: "Researcher", description: "reads rfcs", version: 3 },
        { id: OTHER_AGENT_ID, name: "Reviewer", version: 11 },
      ],
      environments: [
        { id: ENVIRONMENT_ID, name: "Default" },
        { id: OTHER_ENVIRONMENT_ID, name: "Sandbox" },
      ],
    });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("ready");
    expect(report.endpointConfigured).toBe(true);
    expect(report.tokenConfigured).toBe(true);
    // A count cannot populate a dropdown, and an operator transcribing an env_*
    // id is the failure this list exists to prevent: a well-formed but
    // non-existent id passes the schema regex, then pinRemoteDelegate returns
    // null for it, and the router degrades to the facade answering inline with
    // no error anywhere. The id and the name both matter — the id is stored, the
    // name is what the operator recognises.
    expect(report.environments).toEqual([
      { id: ENVIRONMENT_ID, name: "Default" },
      { id: OTHER_ENVIRONMENT_ID, name: "Sandbox" },
    ]);
    expect(report.agents).toEqual([
      { id: AGENT_ID, name: "Researcher", version: 3 },
      { id: OTHER_AGENT_ID, name: "Reviewer", version: 11 },
    ]);
    expect(report.issues).toEqual([]);
  });

  test("both listings are probed under the short probe bound rather than the default timeout", async () => {
    const started: string[] = [];
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakePort(async (request) => {
      started.push(request.path);
      if (started.length === 1) await gate;
      else release();
      return { status: 200, body: JSON.stringify({ data: [] }) };
    });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("ready");
    expect([...started].sort()).toEqual(["/agents", "/environments"]);
    expect(fake.sent.map((request) => request.timeoutMs)).toEqual([
      PROBE_TIMEOUT_MS,
      PROBE_TIMEOUT_MS,
    ]);
  });

  test("no visible environment is still ready but reports the gap", async () => {
    const fake = listingPort({ environments: [] });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("ready");
    expect(report.environments).toEqual([]);
    expect(report.issues).toEqual([
      "QCA is reachable but no environment is visible to this token",
    ]);
  });

  test("no visible agent is still ready but reports the gap", async () => {
    const fake = listingPort({ agents: [] });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("ready");
    expect(report.agents).toEqual([]);
    expect(report.issues).toEqual([
      "QCA is reachable but no remote agent is visible to this token",
    ]);
  });

  test("an empty plane reports both gaps and remains ready", async () => {
    const fake = listingPort({ agents: [], environments: [] });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("ready");
    expect(report.issues).toEqual([
      "QCA is reachable but no environment is visible to this token",
      "QCA is reachable but no remote agent is visible to this token",
    ]);
  });
});

describe("inspectQcaReadiness when the plane rejects or cannot be reached", () => {
  test("a rejected token fails with the status and the server message", async () => {
    const fake = fakePort(() => ({
      status: 401,
      body: errorBody("the credential is not authorized for this workspace"),
    }));

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(report.environments).toEqual([]);
    expect(report.agents).toEqual([]);
    expect(report.issues).toHaveLength(1);
    expect(firstIssue(report.issues)).toContain("401");
    expect(firstIssue(report.issues)).toContain("not authorized for this workspace");
    expect(firstIssue(report.issues)).toContain("VOXLOOM_QCA_PAT");
  });

  test("a rejected token never puts the token in the report", async () => {
    const fake = fakePort(() => ({ status: 403, body: errorBody(`Bearer ${TOKEN} was rejected`) }));

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(JSON.stringify(report)).not.toContain(TOKEN);
  });

  test("a server message that echoes the bare token never puts it in the report", async () => {
    const fake = fakePort(() => ({ status: 401, body: errorBody(`${TOKEN} is unknown`) }));

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(JSON.stringify(report)).not.toContain(TOKEN);
    expect(JSON.stringify(report)).not.toContain("9tokenvalue");
  });

  test("an unreachable service fails with the transport detail", async () => {
    const fake = fakePort(() => {
      throw new Error("connect ECONNREFUSED 10.0.0.1:443");
    });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(firstIssue(report.issues)).toContain("connect ECONNREFUSED");
  });

  test("a retryable client error is still failed rather than deferred", async () => {
    const fake = fakePort(() => {
      throw new QcaClientError("qca is draining", {
        retryable: true,
        status: 503,
        errorType: "",
        requestId: "",
      });
    });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(firstIssue(report.issues)).toContain("qca is draining");
  });

  test("a server side failure reports its status", async () => {
    const fake = fakePort(() => ({
      status: 502,
      body: JSON.stringify({ error: { message: "upstream gateway is unavailable" } }),
    }));

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(firstIssue(report.issues)).toContain("502");
    expect(firstIssue(report.issues)).toContain("upstream gateway is unavailable");
  });

  test("a malformed but successful response fails instead of throwing", async () => {
    const fake = fakePort(() => ({ status: 200, body: "<html>proxy login</html>" }));

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(firstIssue(report.issues)).toContain("QCA");
  });

  test("a response whose records break the contract fails instead of throwing", async () => {
    const fake = listingPort({ agents: [{ id: "not-an-agent-id", name: "Researcher" }] });

    const report = await inspectQcaReadiness({ endpoint: ENDPOINT, token: TOKEN, port: fake.port });

    expect(report.status).toBe("failed");
    expect(firstIssue(report.issues)).toContain("malformed");
  });

  test("an endpoint the real port refuses fails instead of throwing", async () => {
    // Regression: FetchQcaHttpPort validates in its constructor, so hoisting the
    // construction out of the try block would escape as a throw and crash doctor.
    const report = await inspectQcaReadiness({ endpoint: "ftp://api.qoder.com", token: TOKEN });

    expect(report.status).toBe("failed");
    expect(report.endpointConfigured).toBe(true);
    expect(firstIssue(report.issues)).toContain("https");
    expect(JSON.stringify(report)).not.toContain(TOKEN);
  });
});
