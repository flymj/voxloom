import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inProcess, llmGateway, memoryPort } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";

test("M1R VoxLoom plan and build cannot read shared native memory or use Experience", async () => {
const root = mkdtempSync(join(tmpdir(), "voxloom-memory-assessment-"));
const previousHome = process.env.AERIE_HOME;
process.env.AERIE_HOME = join(root, "fixture-aerie");
const paths = resolvePaths(join(root, "voxloom"));
mkdirSync(paths.root, { recursive: true });
const registry = Registry.open(paths.registryDb);
let host: RuntimeHost | undefined;
try {
  const lessons = join(process.env.AERIE_HOME, "experience", "lessons");
  mkdirSync(lessons, { recursive: true });
  writeFileSync(join(lessons, "probe.md"), "---\nid: fixture-lesson\ndescription: copperfalcon repository inspection\nweight: 3\nstatus: active\n---\nFIXTURE_GLOBAL_LESSON_COPPERFALCON\n");
  writeFileSync(join(lessons, "error.md"), "---\nid: fixture-error\ndescription: memory.propose unknown unavailable tool capability denied\nweight: 3\nstatus: active\n---\nFIXTURE_ERROR_GUIDANCE\n");
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const port = memoryPort.resolveMemoryPort({ root: join(paths.runtimeDataDir, "memory") });
  const scope = { kind: "principal" as const, principalId: "local-single-user" };
  const seeded = await port.write(scope, { kind: "fact", status: "active", content: "copperfalcon FIXTURE_SHARED_PRINCIPAL" });
  await port.write({ ...scope, kind: "profile", profileId: "plan" }, { kind: "fact", status: "active", content: "copperfalcon FIXTURE_SHARED_PROFILE" });
  const captured: Record<string, llmGateway.ModelRequest[]> = {};
  let lane = "a";
  const gateway: llmGateway.ModelGateway = { async *astream(request) {
    (captured[lane] ??= []).push(request);
    const count = request.messages.filter(message => message.role === "tool").length;
    const calls = [
      ["memory.search", { query: "copperfalcon" }],
      ["memory.get", { memory_id: seeded.id }],
      ["memory.propose", { kind: "fact", content: "FIXTURE_PROPOSED", scope: "principal" }],
    ] as const;
    const next = lane === "a" || lane === "b" ? calls[count] : undefined;
    if (next) {
      const [name, args] = next;
      const id = `${lane}-${count}`;
      yield { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name } };
      yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: JSON.stringify(args) } };
      yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name, arguments: JSON.stringify(args) } };
      yield { kind: "model.stop", payload: { reason: "tool_calls" } };
    } else {
      yield { kind: "model.content.delta", payload: { delta: lane === "a" ? "FIXTURE_PREVIOUS_TURN" : "Assessment complete." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    }
  } };
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  const input: GenericRunInput = { correlationId: "a", sessionScopeId: "probe-a:foreground", workspaceId: "probe-a",
    instructionRevision: 1, requestedCapabilities: ["read"], instructions: ["Inspect copperfalcon repository."],
    modelId: "fixture:model", message: "Inspect copperfalcon repository", intentMode: "fast" };
  const statuses: Record<string, string> = {};
  statuses.a = (await host.run(input)).status;
  lane = "b";
  const repositoryRoot = join(root, "repository");
  mkdirSync(repositoryRoot);
  expect(Bun.spawnSync(["git", "init", "-q", repositoryRoot]).exitCode).toBe(0);
  statuses.b = (await host.run({ ...input, correlationId: "b", sessionScopeId: "probe-b:foreground", workspaceId: "probe-b", repositoryRoot, requestedCapabilities: ["read", "write"] })).status;
  await host.close();
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  lane = "reopen-a";
  statuses[lane] = (await host.run({ ...input, correlationId: "reopen-a", message: "Continue inspecting copperfalcon repository" })).status;
  const first = (name: string) => JSON.stringify(captured[name]?.[0]);
  const results = (name: string) => captured[name]?.filter(request => request.purpose !== "completion_confirmation").at(-1)?.messages.filter(message => message.role === "tool").map(message => JSON.parse(String(message.content))) ?? [];
  const a = results("a"), b = results("b");
  const queue = join(process.env.AERIE_HOME, "experience", "queue", "runs.jsonl");
  const forgotten = await port.forget(scope, seeded.id);
  expect(Object.keys(captured)).toEqual(["a", "b", "reopen-a"]);
  for (const name of ["a", "b"]) {
    expect(captured[name]!.length).toBeGreaterThanOrEqual(4);
    const outputs=results(name);
    expect(outputs.map((result: {status: string})=>result.status)).toEqual(["failed","failed","failed"]);
    for (const request of captured[name]!) {
      expect(JSON.stringify(request.tool_schemas)).not.toContain("memory.");
      expect(JSON.stringify(request)).not.toContain("FIXTURE_SHARED_PRINCIPAL");
      expect(JSON.stringify(request)).not.toContain("FIXTURE_SHARED_PROFILE");
      expect(JSON.stringify(request)).not.toContain("FIXTURE_GLOBAL_LESSON_COPPERFALCON");
      expect(JSON.stringify(request)).not.toContain("FIXTURE_ERROR_GUIDANCE");
    }
  }
  expect(first("b")).not.toContain("FIXTURE_PREVIOUS_TURN");
  expect(first("reopen-a")).toContain("FIXTURE_PREVIOUS_TURN");
  expect(existsSync(queue)).toBe(false);
  expect(existsSync(join(process.env.AERIE_HOME, "experience", "hits.jsonl"))).toBe(false);
  expect(forgotten.tombstoned).toBe(true);

} finally {
  await host?.close();
  registry.close();
  if (previousHome === undefined) delete process.env.AERIE_HOME;
  else process.env.AERIE_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
}

},60000);

test.each(["experience", "memoryTools"] as const)("VoxLoom refuses a Runtime that ignores %s isolation", async missing => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-policy-"));
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const start = inProcess.startInProcessRuntime;
  const legacy = spyOn(inProcess, "startInProcessRuntime").mockImplementation(options => {
    const unsupported = { ...options };
    delete unsupported[missing];
    return start(unsupported);
  });
  let accepted: RuntimeHost | undefined;
  try {
    await expect((async () => {
      accepted = await RuntimeHost.start({ paths, sessionStore: registry });
    })()).rejects.toThrow("Runtime does not enforce host memory isolation");
  } finally {
    await accepted?.close();
    legacy.mockRestore();
    registry.close();
    rmSync(root, { recursive: true, force: true });
  }
});
