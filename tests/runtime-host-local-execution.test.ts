import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { llmGateway } from "@aerie/agent-core";

import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost, RuntimeHostError } from "../src/runtime/runtime-host.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

async function start(options: { disabled?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-localexec-"));
  roots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const gateway = new llmGateway.ScriptedCorpusGateway(Array.from({ length: 4 }, (_, index) => [
    { kind: "model.request.started", payload: { request_id: `answer-${index}` } },
    { kind: "model.content.delta", payload: { delta: "ok" } },
    { kind: "model.stop", payload: { reason: "stop" } },
  ]));
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({
    paths, sessionStore: registry, modelGateway: gateway,
    ...(options.disabled === undefined ? {} : { localExecutionDisabled: options.disabled }),
  });
  return { host, registry, root, close: async () => { await host.close(); registry.close(); } };
}

const run = (id: string, requestedCapabilities: readonly ("read" | "write")[], repositoryRoot?: string) => ({
  correlationId: id, sessionScopeId: `scope-${id}`, workspaceId: `ws-${id}`, instructionRevision: 1,
  requestedCapabilities, instructions: [], modelId: "fixture:model", message: "hi",
  ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
});

test("disabled host answers read-only runs but refuses write runs before touching the Runtime", async () => {
  const { host, registry, root, close } = await start({ disabled: true });
  try {
    const ok = await host.run(run("r1", ["read"]));
    expect(ok.resultText).toBe("ok");
    expect(registry.count("runtime_sessions")).toBe(1);
    const repo = join(root, "repo");
    mkdirSync(repo);
    const refused = await host.run(run("w1", ["read", "write"], repo)).catch((error) => error);
    expect(refused).toBeInstanceOf(RuntimeHostError);
    expect((refused as RuntimeHostError).code).toBe("local_execution_disabled");
    expect((refused as RuntimeHostError).retryable).toBe(false);
    expect(registry.count("runtime_sessions")).toBe(1);
  } finally { await close(); }
});

test("disabled host refuses coding runs before anything is submitted", async () => {
  const { host, registry, root, close } = await start({ disabled: true });
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    const refused = await host.runCodingTask({
      taskId: "t1", correlationId: "t1", sessionScopeId: "coding-task:t1", workspaceId: "ws-t1",
      instructionRevision: 1, repositoryRoot: repo, instructions: [], modelId: "fixture:model",
      message: "edit", limits: { max_wall_seconds: 60, max_effects: 1 },
    }).catch((error) => error);
    expect(refused).toBeInstanceOf(RuntimeHostError);
    expect((refused as RuntimeHostError).code).toBe("local_execution_disabled");
    expect(registry.count("runtime_sessions")).toBe(0);
  } finally { await close(); }
});

test("without the option write runs behave as before", async () => {
  const { host, root, close } = await start();
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    expect((await host.run(run("w1", ["read", "write"], repo))).resultText).toBe("ok");
  } finally { await close(); }
});
