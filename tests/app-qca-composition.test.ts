import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { qcaDelegateProbe, qcaExecutorBinding } from "../src/app.ts";
import {
  localCodingAgents,
  requiresLocalCodingExecutor,
} from "../src/coding/local-executor.ts";
import type { AgentDefinition, AgentKind } from "../src/domain.ts";
import { QcaClient } from "../src/qca/qca-client.ts";
import { withFeatures } from "../src/config/features.ts";
import { runsCodingLocally } from "../src/qca/remote-agent.ts";
import { QcaTaskExecutor } from "../src/qca/qca-task-executor.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const ENDPOINT = "https://qca.example.internal/api/v1";
const PAT = "qca_pat_fixture_not_a_real_token";

const roots: string[] = [];
const managers: WorkspaceManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspaces(): WorkspaceManager {
  const root = mkdtempSync(join(tmpdir(), "voxloom-app-qca-"));
  roots.push(root);
  const manager = new WorkspaceManager(join(root, "workspaces"));
  managers.push(manager);
  return manager;
}

test("binds the qca executor only when the endpoint and the injected token are both present", () => {
  const manager = workspaces();

  expect(qcaExecutorBinding({ endpoint: "", token: PAT, workspaces: manager })).toEqual({});
  expect(qcaExecutorBinding({ endpoint: ENDPOINT, token: "", workspaces: manager })).toEqual({});
  expect(qcaExecutorBinding({ endpoint: ENDPOINT, token: "   ", workspaces: manager })).toEqual({});

  const bound = qcaExecutorBinding({ endpoint: ENDPOINT, token: PAT, workspaces: manager });
  expect(bound.qca?.identity).toBe("qca");
  expect(bound.qca?.executor).toBeInstanceOf(QcaTaskExecutor);
});

test("qcaDelegateProbe is undefined when the endpoint or token is missing", () => {
  expect(qcaDelegateProbe({ endpoint: "", token: PAT })).toBeUndefined();
  expect(qcaDelegateProbe({ endpoint: "https://qca.example", token: "" })).toBeUndefined();
  expect(qcaDelegateProbe({ endpoint: "https://qca.example", token: "   " })).toBeUndefined();
});

test("qcaDelegateProbe builds its client from the endpoint it is given", () => {
  // The guard is the only thing between a caller and FetchQcaHttpPort's
  // constructor, which rejects a non-https endpoint. So this throws only if
  // options.endpoint really reaches the port: a probe hardcoded to some other
  // endpoint would construct happily and pass every negative assertion above.
  //
  // The token has no equivalent observation. The guard already returns
  // undefined for a blank one, so the port's empty-token rejection is
  // unreachable from here, and nothing else exposes the value.
  expect(() => qcaDelegateProbe({ endpoint: "http://qca.example", token: PAT })).toThrow(
    "qca endpoint must be an https url",
  );
  expect(qcaDelegateProbe({ endpoint: ENDPOINT, token: PAT })).toBeInstanceOf(QcaClient);
});

const PARITY_CASES = [
  { endpoint: "", token: PAT },
  { endpoint: ENDPOINT, token: "" },
  { endpoint: ENDPOINT, token: "   " },
  { endpoint: ENDPOINT, token: PAT },
];

test.each(PARITY_CASES)(
  "qcaDelegateProbe agrees with qcaExecutorBinding for %j",
  (options) => {
    const manager = workspaces();
    const probe = qcaDelegateProbe(options);
    const bound = qcaExecutorBinding({ ...options, workspaces: manager });
    // A deployment that can run a remote turn must also be able to pin its
    // version. If the two guards diverge, the roster offers a delegation that
    // admission cannot honour — and a whitespace-only token is exactly the
    // case that diverges if one guard trims and the other does not.
    expect(probe === undefined).toBe(bound.qca === undefined);
  },
);

test("runsCodingLocally refuses to guess about an unrecognised kind", () => {
  expect(runsCodingLocally({ kind: "local" })).toBe(true);
  expect(runsCodingLocally({ kind: "qca" })).toBe(false);
  // The enum is closed, so the third case needs a cast. It is why this predicate
  // is a switch rather than an equality: returning false for an unknown kind
  // would leave aerieRequired false, serve would start without a ready executor,
  // and the failure would surface at task time instead of at startup.
  // canFrontConversation has the opposite safe default — refusing to bind is
  // loud — which is why the two stay separate despite identical extensions
  // today.
  expect(() => runsCodingLocally({ kind: "hosted" as AgentKind })).toThrow(
    /unrecognized Agent kind hosted/u,
  );
});

function agent(overriding: {
  enabled?: boolean;
  kind?: AgentKind;
  modelId?: string;
}): AgentDefinition {
  return {
    agentId: crypto.randomUUID(),
    displayName: "fixture",
    serviceProfile: { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" },
    instructions: "fixture",
    modelId: overriding.modelId ?? "fixture:model",
    memoryModelId: null,
    backupModelId: null,
    a2aCardUrl: "",
    a2aCertPin: "",
    a2aAllowPrivate: false,
    a2aPeerPublicKey: "",
    a2aRelayUrl: "",
    a2aRelayCertPin: "",
    a2aAuth: "none" as const,
    a2aSkills: [],
    a2aPublished: false,
    workspaceDirectories: [{ kind: "home", path: "", access: "read_write", isDefault: true }],
    mcpServers: [],
    readOnly: false,
    continuousTask: { enabled: false },
    thinkingEffort: null,
    limits: {
      maxConcurrentTasks: null,
      maxChildAgentsPerTask: null,
      maxTaskRuntimeSeconds: null,
      maxChildRuntimeSeconds: null,
      maxToolCallsPerTask: null,
    },
    knowloomKbs: [],
    discloseKnowledgeSources: false,
    discloseCodePaths: false,
    pzoneAccess: "off",
    dreamTime: null,
    kind: overriding.kind ?? "local",
    qcaAgentId: overriding.kind === "qca" ? "agent_00o8tennlspa8gg24bn9" : "",
    qcaEnvironmentId:
      overriding.kind === "qca" ? "env_00o8t90v62cxtaibrvv3" : "",
    skills: [],
    enabled: overriding.enabled ?? true,
    revision: 1,
  };
}

test("requiresLocalCodingExecutor ignores remote Agents", () => {
  // A remote Agent's coding runs on the QCA platform through QcaTaskExecutor,
  // selected by the router on the task's own executorKind. It never touches a
  // local executor, so it must not make one mandatory at startup.
  expect(requiresLocalCodingExecutor([])).toBe(false);
  expect(requiresLocalCodingExecutor([
    agent({ kind: "qca" }),
  ])).toBe(false);
  // R11: a local Agent needs the local executor only while the coding-pipeline feature is on.
  expect(requiresLocalCodingExecutor([agent({})])).toBe(true);
  expect(withFeatures([], () => requiresLocalCodingExecutor([agent({})]))).toBe(false);
  expect(requiresLocalCodingExecutor([
    agent({ enabled: false }),
  ])).toBe(false);
  expect(requiresLocalCodingExecutor([
    agent({}),
  ])).toBe(true);
  expect(requiresLocalCodingExecutor([
    agent({ kind: "qca" }),
    agent({}),
  ])).toBe(true);
});

test("localCodingAgents keeps a remote Agent's modelId out of the local set", () => {
  // The list, not just the boolean, is what src/aerie/readiness.ts maps to
  // configuredModelIds — and modelsReady requires the Aerie model probe to
  // recognise every id in it. A remote Agent carries the qca:remote sentinel,
  // which no probe returns, so leaking it here fails the Aerie readiness probe
  // and can stop serve from starting once any local Agent also codes.
  const remote = agent({
    kind: "qca",
    modelId: "qca:remote",
  });
  const local = agent({
    modelId: "bailian:qwen3.8-flash",
  });

  expect(localCodingAgents([remote])).toEqual([]);
  expect(localCodingAgents([remote, local])).toEqual([local]);
  expect(localCodingAgents([remote, local]).map((item) => item.modelId)).toEqual([
    "bailian:qwen3.8-flash",
  ]);
});
