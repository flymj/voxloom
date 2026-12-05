// RuntimeHost: host_skills.* via a forwarding port only when the trusted input field is set and no Registry manager exists.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcess, llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { ExecutorSessionStore } from "../src/executor/session-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function setup(options: { providerSkills?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-skill-forward-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(join(root, "data"));
  if (options.providerSkills !== false) seedDefaultProviderSkills(join(root, "data"));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push(request);
    if (request.messages.some(message => message.role === "tool")) {
      yield { kind: "model.content.delta", payload: { delta: "Done." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    } else {
      yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "skills-list", name: "host_skills.list" } };
      yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "skills-list", delta: "{}" } };
      yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "skills-list", name: "host_skills.list", arguments: "{}" } };
      yield { kind: "model.stop", payload: { reason: "tool_calls" } };
    }
  } };
  const calls: Array<{ context: inProcess.HostSkillInvocationContext; operation: string; args: Record<string, unknown> }> = [];
  const port: inProcess.HostSkillManagementPort = {
    provider_id: "voxloom.skills-forward", revision: "1",
    async invoke(context, operation, args) { calls.push({ context, operation, args }); return { schema_version: "fixture", current_revision: 3, skills: [] }; },
  };
  const input = (id: string, extra: Partial<GenericRunInput> = {}): GenericRunInput => ({
    correlationId: id, sessionScopeId: `s-${id}`, workspaceId: `w-${id}`, agentId: "5ebf05b3-b536-4d02-bef9-f6397e412156", instructionRevision: 3,
    requestedCapabilities: ["read"], modelId: "fixture:model", instructions: ["Probe."], message: "Manage skills.",
    limits: { max_wall_seconds: 30, max_effects: 8 }, ...extra,
  });
  const binding: inProcess.HostSkillBinding = { schema_version: "flyclaw.runtime.host-skill-binding.v1", subject_id: "5ebf05b3-b536-4d02-bef9-f6397e412156", subject_revision: 3 };
  return { paths, gateway, requests, calls, port, input, binding };
}
const toolResults = (requests: llmGateway.ModelRequest[]) => requests.filter(request => request.purpose !== "completion_confirmation").at(-1)!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));

test("the trusted field exposes host_skills.* through the forwarding port with a path-free instruction", async () => {
  const f = setup();
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: new ExecutorSessionStore(join(f.paths.runtimeDataDir, "sessions.json")), modelGateway: f.gateway, hostSkillManagement: f.port });
  cleanups.push(() => host.close());
  const result = await host.run(f.input("fwd", { hostSkillBinding: f.binding }));
  expect({ status: result.status, error: result.errorText }).toEqual({ status: "completed", error: "" });
  expect(toolResults(f.requests)).toEqual([expect.objectContaining({ status: "completed", output: expect.objectContaining({ current_revision: 3 }) })]);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({ operation: "list", context: { subject_id: "5ebf05b3-b536-4d02-bef9-f6397e412156", subject_revision: 3, call_id: expect.stringContaining("skills-list") } });
  const profile = JSON.stringify(f.requests[0]!.messages.filter(message => (message as { layer?: string }).layer === "profile"));
  // Forwarded (executor) sources: links, or a folder of the run's workspace that the executor uploads.
  expect(profile).toContain("Git 仓库或 https 压缩包链接，或你本轮工作目录里的一个文件夹");
  expect(profile).not.toContain(f.paths.root);
  expect(profile).not.toContain("skills_dir");
});

test("without the trusted field the tools are not offered and the port is never called", async () => {
  const f = setup();
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: new ExecutorSessionStore(join(f.paths.runtimeDataDir, "sessions.json")), modelGateway: f.gateway, hostSkillManagement: f.port });
  cleanups.push(() => host.close());
  await host.run(f.input("plain"));
  expect(f.calls).toEqual([]);
  expect(toolResults(f.requests)).toEqual([expect.objectContaining({ status: expect.not.stringMatching(/^completed$/) })]);
  const profile = JSON.stringify(f.requests[0]!.messages.filter(message => (message as { layer?: string }).layer === "profile"));
  expect(profile).toContain("VoxLoom 通用能力与能力边界");
  expect(profile).toContain("本轮管理工具入口：无");
  expect(profile).toContain("voxloom-product-guide");
});

test("an ordinary Agent without self-management grants can load builtin product documentation", async () => {
  const f = setup();
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push(request);
    if (request.messages.some(message => message.role === "tool")) {
      yield { kind: "model.content.delta", payload: { delta: "Read product guide." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    } else {
      const args = JSON.stringify({ skill_id: "voxloom-product-guide" });
      yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "builtin-load", name: "skill.load" } };
      yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "builtin-load", delta: args } };
      yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "builtin-load", name: "skill.load", arguments: args } };
      yield { kind: "model.stop", payload: { reason: "tool_calls" } };
    }
  } };
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: new ExecutorSessionStore(join(f.paths.runtimeDataDir, "sessions.json")), modelGateway: gateway });
  cleanups.push(() => host.close());
  const result = await host.run(f.input("builtin", { instructions: ["Answer the product question."] }));
  expect({ status: result.status, error: result.errorText }).toEqual({ status: "completed", error: "" });
  const replies = toolResults(requests);
  expect(replies).toEqual([expect.objectContaining({ status: "completed" })]);
  expect(JSON.stringify(replies)).toContain("voxloom-product-guide");
  expect(JSON.stringify(requests[0]!.tool_schemas)).not.toContain('"name":"host_skills.install"');
});

test("skills=[] can load common account docs but cannot read an uninstalled GitHub resource", async () => {
  const f = setup({ providerSkills: false });
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push(request);
    const step = requests.length - 1;
    if (step >= 2) {
      yield { kind: "model.content.delta", payload: { delta: "Read connected-account guide." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
      return;
    }
    const name = step === 0 ? "skill.load" : "skill.read_resource";
    const args = JSON.stringify(step === 0 ? { skill_id: "voxloom-connected-accounts" }
      : { resource_ref: "voxloom-connected-accounts:references/github.md" });
    const callId = `account-doc-${step}`;
    yield { kind: "model.tool.request.started", payload: { index: 0, call_id: callId, name } };
    yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: callId, delta: args } };
    yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: callId, name, arguments: args } };
    yield { kind: "model.stop", payload: { reason: "tool_calls" } };
  } };
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: new ExecutorSessionStore(join(f.paths.runtimeDataDir, "sessions.json")), modelGateway: gateway });
  cleanups.push(() => host.close());
  const result = await host.run(f.input("account-builtin", { skills: [], message: "How do I use GitHub with my connected account?" }));
  expect({ status: result.status, error: result.errorText }).toEqual({ status: "completed", error: "" });
  const replies = toolResults(requests);
  expect(replies).toHaveLength(2);
  expect(replies[0].status).toBe("completed");
  expect(replies[1].status).toBe("failed");
  expect(JSON.stringify(replies[1])).not.toContain("gh ");
  expect(JSON.stringify(requests[0]!.tool_schemas)).not.toContain('"name":"host_skills.install"');
});

test("a selected user skill cannot impersonate a builtin product skill", async () => {
  const f = setup();
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: new ExecutorSessionStore(join(f.paths.runtimeDataDir, "sessions.json")), modelGateway: f.gateway });
  cleanups.push(() => host.close());
  // A retained definition from an older host or a forged submission must fail before reading its snapshot.
  await expect(host.run(f.input("collision", { skills: [{ name: "voxloom-product-guide", digest: "a".repeat(64) }] }))).rejects.toThrow("reserved builtin");
  expect(f.requests).toHaveLength(0);
});

test("a Registry-backed host never honours the field and keeps its own manager (no forwarding)", async () => {
  const f = setup();
  const registry = Registry.open(f.paths.registryDb);
  cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model" });
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: registry, modelGateway: f.gateway, hostSkillManagement: f.port });
  cleanups.push(() => host.close());
  await host.run(f.input("registry", { agentId: agent.agentId, instructionRevision: agent.revision, hostSkillBinding: { ...f.binding, subject_id: agent.agentId, subject_revision: agent.revision } }));
  expect(f.calls).toEqual([]);
});

test("a binding whose subject differs from the run's Agent is rejected", async () => {
  const f = setup();
  const host = await RuntimeHost.start({ paths: f.paths, sessionStore: new ExecutorSessionStore(join(f.paths.runtimeDataDir, "sessions.json")), modelGateway: f.gateway, hostSkillManagement: f.port });
  cleanups.push(() => host.close());
  await expect(host.run(f.input("mismatch", { hostSkillBinding: { ...f.binding, subject_id: "someone-else" } }))).rejects.toThrow();
  expect(f.calls).toEqual([]);
});
