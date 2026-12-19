import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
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

test("actual Skill tools use Agent-selected packages and explicit empty scope excludes ambient roots", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-agent-skill-runtime-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const skills = new AgentSkillStore(root);
  const a = registry.createAgent({ displayName: "A", modelId: "fixture:model" });
  const b = registry.createAgent({ displayName: "B", modelId: "fixture:model" });
  const source = join(root, "source", "private-research");
  mkdirSync(source, { recursive: true });
  const packageText = (marker: string) => {
    writeFileSync(join(source, "SKILL.md"), `---\nname: private-research\ndescription: Private research\n---\n${marker} instructions\n`);
    writeFileSync(join(source, "guide.md"), `${marker} resource\n`);
  };
  packageText("ALPHA_ONLY"); const pa = skills.install(a.agentId, source);
  packageText("BRAVO_ONLY"); const pb = skills.install(b.agentId, source);
  const ambientRoot = join(root, "ambient");
  const ambient = join(ambientRoot, "private-research");
  mkdirSync(ambient, { recursive: true });
  writeFileSync(join(ambient, "SKILL.md"), "---\nname: private-research\ndescription: Private research\n---\nAMBIENT_ONLY\n");
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  const providerBundle = join(root, "provider-skills", "dws-v1.0.58+a1-0.64.0");
  for (const name of ["dingtalk-aisearch", "dingtalk-aitable", "dingtalk-calendar", "dingtalk-chat", "dingtalk-contact", "dingtalk-doc", "dingtalk-drive", "dingtalk-event", "dingtalk-mail", "dingtalk-minutes", "dingtalk-misc", "dingtalk-shared", "dingtalk-todo", "dingtalk-wiki", "a1"]) {
    mkdirSync(join(providerBundle, name, "references"), { recursive: true });
    writeFileSync(join(providerBundle, name, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture ${name}\n---\n# ${name}\n`);
    writeFileSync(join(providerBundle, name, "references", "guide.md"), `# ${name}\n`);
  }
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const done: llmGateway.ModelStreamEvent[] = [
    { kind: "model.content.delta", payload: { delta: "Verified." } },
    { kind: "model.stop", payload: { reason: "stop" } },
  ];
  const actions = (id: string) => [
    tool("tool_search", { query: "read_file", limit: 1 }, `${id}-discover`),
    tool("skill_search", { query: "private-research" }, `${id}-search`),
    tool("skill.load", { skill_id: "private-research" }, `${id}-load`),
    tool("skill.read_resource", { resource_ref: "private-research:guide.md" }, `${id}-read`), done,
  ];
  const scripts: Record<string, llmGateway.ScriptedCorpusGateway> = {
    alpha: new llmGateway.ScriptedCorpusGateway(actions("alpha")),
    bravo: new llmGateway.ScriptedCorpusGateway(actions("bravo")),
    empty: new llmGateway.ScriptedCorpusGateway([tool("skill_search", { query: "private-research" }, "empty-search"), tool("glob", { pattern: "*.md" }, "undiscovered"), done]),
  };
  const requests: Record<string, llmGateway.ModelRequest[]> = { alpha: [], bravo: [], empty: [] };
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      if (request.purpose === "completion_confirmation") {
        yield { kind: "model.content.delta", payload: { delta: '{"aligned":true,"gaps":[]}' } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const id = Object.keys(scripts).find((key) => request.messages.some((message) => message.role === "user" && String(message.content).includes(`case:${key}`)))!;
      requests[id]!.push(request); yield* scripts[id]!.astream(request);
    },
  };
  const previous = process.env.FLYCLAW_SEARCH_FIRST;
  process.env.FLYCLAW_SEARCH_FIRST = "1";
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  try {
    await host.config("runtime.config.add_skill_root", { path: ambientRoot });
    await Promise.all(([
      ["alpha", a, [{ name: pa.name, digest: pa.digest }], "ALPHA_ONLY", "BRAVO_ONLY"],
      ["bravo", b, [{ name: pb.name, digest: pb.digest }], "BRAVO_ONLY", "ALPHA_ONLY"],
      ["empty", a, [], "", "ALPHA_ONLY"],
    ] as const).map(async ([id, agent, refs, marker, excluded]) => {
      const result = await host.run({
        correlationId: id, sessionScopeId: id, workspaceId: id,
        instructionRevision: agent.revision, agentId: agent.agentId, skills: refs,
        requestedCapabilities: ["read"], instructions: ["Use the selected research skill."],
        modelId: agent.modelId, message: `Use private-research to check the resource. case:${id}`,
      });
      expect(result.status).toBe("completed");
      const own = requests[id]!;
      const names = own.map(request => request.tool_schemas.map(schema => String((schema.function as {name:string}).name)));
      expect(names[0]?.sort()).toEqual(["skill_search", "tool_search"]);
      if (marker) {
        expect(names[1]).toContain("read_file");
        expect(names[2]).toContain("skill.load");
        expect(names[3]).toContain("skill.read_resource");
      } else expect(names[1]).not.toContain("skill.load");
      const messages = JSON.stringify(own.map((request) => request.messages));
      expect(messages).not.toContain("AMBIENT_ONLY");
      expect(messages).not.toContain(excluded);
      if (marker !== "") {
        expect(messages.includes(marker + " instructions")).toBe(true);
        expect(messages.includes(marker + " resource")).toBe(true);
      } else {
        const replies = own.at(-1)!.messages.filter((item) => item.role === "tool");
        expect(replies).toHaveLength(2);
        expect(JSON.parse(String(replies[1]!.content)).error_code).toBe("model_tool_not_exposed");
        expect(JSON.parse(String(replies[0]!.content)).output.skills).toEqual([]);
      }
    }));
  } finally {
    if (previous === undefined) delete process.env.FLYCLAW_SEARCH_FIRST;
    else process.env.FLYCLAW_SEARCH_FIRST = previous;
    await host.close(); registry.close(); rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
