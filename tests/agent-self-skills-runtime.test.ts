import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";

function call(name: string, args: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] {
  const argumentsText = JSON.stringify(args);
  return [
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: argumentsText } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: argumentsText } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
}
const done: llmGateway.ModelStreamEvent[] = [
  { kind: "model.content.delta", payload: { delta: "Done." } },
  { kind: "model.stop", payload: { reason: "stop" } },
];

test("readonly Agent knows its Skill directory, installs for its next Run, and preserves replay and other Agents", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-self-skills-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const a = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model" });
  const b = registry.createAgent({ displayName: "Bravo", modelId: "fixture:model" });
  const source = join(paths.root, "projects", "research"); // local sources are accepted only inside the data root (projects, Agent home, skill-sources)
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: research\ndescription: Research helper\n---\nSELF_INSTALLED_RESEARCH instructions\n");
  writeFileSync(join(source, "guide.md"), "SELF_INSTALLED_RESEARCH resource\n");
  seedDefaultProviderSkills(join(root, "data"));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const scripts: Record<string, llmGateway.ScriptedCorpusGateway> = {
    install: new llmGateway.ScriptedCorpusGateway([
      call("host_skills.info", {}, "own-info"),
      call("host_skills.install", { source, enable: true }, "own-install"),
      call("skill.search", { query: "research" }, "old-catalog"), done,
    ]),
    next: new llmGateway.ScriptedCorpusGateway([
      call("skill.load", { skill_id: "research" }, "new-load"),
      call("skill.read_resource", { resource_ref: "research:guide.md" }, "new-resource"), done,
    ]),
    other: new llmGateway.ScriptedCorpusGateway([
      call("host_skills.list", {}, "other-list"),
      call("skill.search", { query: "research" }, "other-search"), done,
    ]),
  };
  const requests: Record<string, llmGateway.ModelRequest[]> = { install: [], next: [], other: [] };
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    const id = Object.keys(scripts).find(key => request.messages.some(message => message.role === "user" && String(message.content).includes(`case:${key}`)))!;
    requests[id]!.push(request); yield* scripts[id]!.astream(request);
  } };
  let host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const input = (id: string, agent = a): GenericRunInput => ({
    hostGrant: { source: "conversation", sourceId: id, installationId: "installation-1", senderId: "owner", senderDisplayName: "Owner", requestText: `case:${id}` },
    agentId: agent.agentId, skills: agent.skills, instructionRevision: agent.revision,
    correlationId: id, sessionScopeId: `${agent.agentId}:session`, workspaceId: agent.agentId,
    requestedCapabilities: ["read"], modelId: agent.modelId, instructions: ["Manage your own Skills when asked."],
    message: `case:${id}`, limits: { max_wall_seconds: 30, max_effects: 16 },
  });
  try {
    const firstInput = input("install");
    const first = await host.run(firstInput);
    expect({ status: first.status, error: first.errorText }).toEqual({ status: "completed", error: "" });
    const tools = requests.install!.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
    expect(tools.map(item => item.status)).toEqual(["completed", "completed", "completed"]);
    expect(JSON.stringify(requests.install![0]!.messages)).toContain("host_skills.info");
    expect(JSON.stringify(requests.install![0]!.messages)).not.toContain(join(paths.root, "agents", a.agentId, "skills"));
    expect(JSON.stringify(tools[0].output)).toContain(join(paths.root, "agents", a.agentId, "skills"));
    expect(tools[2].output.skills).toEqual([]);
    const current = registry.getAgent(a.agentId)!;
    expect(current.revision).toBe(a.revision + 1);
    expect(current.skills.map(item => item.name)).toEqual(["research"]);
    await expect(host.run({ ...firstInput, agentId: b.agentId })).rejects.toThrow("different Agent Skill identity");
    const { agentId: _agentId, ...unboundReplay } = firstInput;
    await expect(host.run(unboundReplay)).rejects.toThrow("different Agent Skill identity");
    const callsAfterInstall = requests.install!.length;
    expect((await host.run({ ...firstInput, instructionRevision: current.revision, skills: current.skills })).runtimeRunId).toBe(first.runtimeRunId);
    expect(requests.install).toHaveLength(callsAfterInstall);
    expect((await host.run(input("next", current))).status).toBe("completed");
    const nextMessages = JSON.stringify(requests.next!.map(item => item.messages));
    expect(nextMessages).toContain("SELF_INSTALLED_RESEARCH instructions");
    expect(nextMessages).toContain("SELF_INSTALLED_RESEARCH resource");
    expect((await host.run(input("other", b))).status).toBe("completed");
    expect(JSON.stringify(requests.other)).not.toContain("SELF_INSTALLED_RESEARCH");
    expect(registry.getAgent(b.agentId)!.skills).toEqual([]);
    await host.close();
    host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: { async *astream() { throw new Error("replay must not invoke model"); } } });
    expect((await host.run(firstInput)).runtimeRunId).toBe(first.runtimeRunId);
    expect(registry.getAgent(a.agentId)!.revision).toBe(current.revision);
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("host Skill management is granted only to human-triggered runs", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-host-grant-")));
  const paths = resolvePaths(join(root, "data"));
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "Alpha", modelId: "fixture:model" });
  seedDefaultProviderSkills(join(root, "data"));
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    requests.push(request);
    if (!request.messages.some(message => message.role === "tool")) yield* call("host_skills.info", {}, "probe");
    else { yield* done; }
  } };
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const input = (id: string, grant: boolean): GenericRunInput => ({
    ...(grant ? { hostGrant: { source: "conversation" as const, sourceId: id, installationId: "installation-1", senderId: "owner", senderDisplayName: "Owner", requestText: id } } : {}),
    agentId: agent.agentId, skills: agent.skills, instructionRevision: agent.revision,
    correlationId: id, sessionScopeId: `${agent.agentId}:${id}`, workspaceId: agent.agentId,
    requestedCapabilities: ["read"], modelId: agent.modelId, instructions: ["Probe."],
    message: id, limits: { max_wall_seconds: 30, max_effects: 16 },
  });
  try {
    expect((await host.run(input("dream:installation-1:2026-09-27:1", false))).status).toBe("completed");
    const dreamTools = requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
    expect(dreamTools.map(item => item.status)).toEqual(["failed"]);
    expect(JSON.stringify(requests[0]!.messages)).not.toContain(join(paths.root, "agents", agent.agentId, "skills"));
    requests.length = 0;
    expect((await host.run(input("inbox-human", true))).status).toBe("completed");
    const humanTools = requests.findLast(request => request.purpose !== "completion_confirmation")!.messages.filter(item => item.role === "tool").map(item => JSON.parse(String(item.content)));
    expect(humanTools.map(item => item.status)).toEqual(["completed"]);
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
