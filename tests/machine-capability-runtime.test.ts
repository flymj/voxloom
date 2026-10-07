import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcess, llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { ExecutorSessionStore } from "../src/executor/session-store.ts";
import { RuntimeHost, type GenericRunInput, type RuntimeHostOptions } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";
import { createMachineCapabilityProvider } from "../src/executor/machine-capability.ts";

const binding: inProcess.HostCapabilityBinding = {
  schema_version: "flyclaw.runtime.host-capability-binding.v1",
  subject_id: "voxloom.personal:voxloom:machine-probe", subject_revision: 1,
  grants: [{ provider_id: "voxloom.machines", operations: ["list", "exec"] }],
};

test("RuntimeHost makes host-supplied machine grants usable by the isolated Runtime", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-machine-runtime-")));
  const paths = resolvePaths(join(root, "data"));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const calls: inProcess.HostCapabilityInvocationContext[] = [];
  const requests: llmGateway.ModelRequest[] = [];
  const provider: inProcess.HostCapabilityProvider = {
    provider_id: "voxloom.machines", revision: "1", namespace: "machines",
    operations: {
      list: { description: "List configured machines.", parameters: { type: "object", properties: {}, additionalProperties: false } },
      exec: { description: "Execute on a configured machine.", parameters: { type: "object", properties: {}, additionalProperties: false } },
    },
    async invoke(context) { calls.push(context); return { machines: [] }; },
  };
  const options: RuntimeHostOptions & { hostCapabilities: readonly inProcess.HostCapabilityProvider[] } = {
    paths, sessionStore: new ExecutorSessionStore(join(paths.runtimeDataDir, "sessions.json")), hostCapabilities: [provider],
    modelGateway: { async *astream(request) {
      requests.push(request);
      if (request.messages.some(message => message.role === "tool")) {
        yield { kind: "model.content.delta", payload: { delta: "Done." } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
      } else {
        yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "list-machines", name: "machines.list" } };
        yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "list-machines", delta: "{}" } };
        yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "list-machines", name: "machines.list", arguments: "{}" } };
        yield { kind: "model.stop", payload: { reason: "tool_calls" } };
      }
    } },
  };
  const host = await RuntimeHost.start(options);
  try {
    const input: GenericRunInput & { hostCapabilityBinding: inProcess.HostCapabilityBinding } = {
      correlationId: "machine-probe", sessionScopeId: "machine-probe", workspaceId: "machine-probe", instructionRevision: 1,
      requestedCapabilities: ["read"], modelId: "fixture:model", instructions: ["Probe."], message: "List my machines.",
      limits: { max_wall_seconds: 30, max_effects: 8 }, hostCapabilityBinding: binding,
    };
    expect((await host.run(input)).status).toBe("completed");
    const toolResults = requests.at(-1)!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
    expect(toolResults).toEqual([expect.objectContaining({ status: "completed", output: { machines: [] } })]);
    expect(calls[0]).toMatchObject({ provider_id: "voxloom.machines", subject_id: binding.subject_id, subject_revision: 1, client_request_id: "voxloom:machine-probe" });
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("RuntimeHost merges additional machine providers with its existing registry providers", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-machine-provider-merge-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const provider = createMachineCapabilityProvider({ runForClientRequestId: () => undefined, async invoke() { return {}; } });
  try {
    await expect(RuntimeHost.start({
      paths, sessionStore: registry,
      hostCapabilities: [{ ...provider, namespace: "robot_push" }],
    })).rejects.toThrow("duplicate namespace");
  } finally { registry.close(); rmSync(root, { recursive: true, force: true }); }
});

test("RuntimeHost rejects a supplied machine binding with a different subject from existing host grants", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-machine-subject-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "Subject", modelId: "fixture:model" });
  registry.createConnection({ connectionId: "source", displayName: "Source", clientId: "source", robotCode: "source", secretRef: "fixture", secretGeneration: 1 });
  registry.discover({ provider: "dingtalk", connectionId: "source", conversationId: "group", conversationKind: "group", displayName: "Group", seenAt: Date.now() });
  const installation = registry.bindGroup("source", "group", agent.agentId, null);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  let modelCalls = 0;
  const host = await RuntimeHost.start({
    paths, sessionStore: registry,
    hostCapabilities: [createMachineCapabilityProvider({ runForClientRequestId: () => undefined, async invoke() { return {}; } })],
    modelGateway: { async *astream() { modelCalls++; yield { kind: "model.stop", payload: { reason: "stop" } }; } },
  });
  try {
    await expect(host.run({
      agentId: agent.agentId, instructionRevision: agent.revision, skills: [],
      correlationId: "subject-check", sessionScopeId: "subject-check", workspaceId: installation.workspaceId,
      requestedCapabilities: ["read"], modelId: agent.modelId, instructions: [], message: "Check machines.",
      hostGrant: { source: "conversation", sourceId: "subject-check", installationId: installation.installationId, senderId: "member", senderDisplayName: "Member", requestText: "Check machines." },
      hostCapabilityBinding: binding,
    })).rejects.toThrow("Host capability subjects must match");
    expect(modelCalls).toBe(0);
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
});
