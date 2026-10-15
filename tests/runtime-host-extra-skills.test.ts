import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { builtinSkillIndex } from "../src/skills/host-skills.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";

function tool(name: string, argumentsObject: Record<string, unknown>, id: string): llmGateway.ModelStreamEvent[] {
  const args = JSON.stringify(argumentsObject);
  return [
    { kind: "model.request.started", payload: { request_id: id } },
    { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } },
    { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: args } },
    { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: args } },
    { kind: "model.stop", payload: { reason: "tool_calls" } },
  ];
}

test("extraSkillScope without roots resolves from the owner library and the skill is loadable; a builtin-named ref is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-extra-skill-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "A", modelId: "fixture:model" });
  const source = join(mkdtempSync(join(tmpdir(), "voxloom-extra-src-")), "lib-skill");
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), "---\nname: lib-skill\ndescription: Library skill\n---\nLIBRARY_MARKER instructions\n");
  const installed = SkillLibrary.open(root).install({ kind: "path", path: source }, { actor: "t" });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const requests: llmGateway.ModelRequest[] = [];
  const script = new llmGateway.ScriptedCorpusGateway([
    tool("skill.load", { skill_id: "lib-skill" }, "load"),
    [{ kind: "model.content.delta", payload: { delta: "ok" } }, { kind: "model.stop", payload: { reason: "stop" } }],
  ]);
  const gateway: llmGateway.ModelGateway = { async *astream(request) { requests.push(request); yield* script.astream(request); } };
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  try {
    const ref = { name: "lib-skill", digest: installed.digest, origin: "account_library" as const, owner: { kind: "platform" as const } };
    const base = { correlationId: "x", sessionScopeId: "x", workspaceId: "x", instructionRevision: agent.revision, agentId: agent.agentId, skills: [],
      requestedCapabilities: ["read" as const], instructions: ["go"], modelId: agent.modelId, message: "use it" };
    const result = await host.run({ ...base, extraSkillScope: { refs: [ref] } });
    expect(result.status).toBe("completed");
    expect(JSON.stringify(requests.map(r => r.messages))).toContain("LIBRARY_MARKER instructions");
    await expect(host.run({ ...base, correlationId: "y", sessionScopeId: "y", workspaceId: "y", extraSkillScope: { refs: [{ ...ref, name: builtinSkillIndex()[0]!.name }] } }))
      .rejects.toThrow(/duplicates/);
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}, 30_000);
