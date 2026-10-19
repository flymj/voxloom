import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";

// Real in-process Runtime: run.started carries the profile facts and a queued Run in a parallel session reaches telemetry.
test("run.started profile facts and run_queued reason/count flow through the real Runtime into telemetry", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-telemetry-lane-")), paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1",
    providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } } }));
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const gateway = { async *astream() {
    await released;
    yield { kind: "model.request.started", payload: { request_id: "r" } };
    yield { kind: "model.content.delta", payload: { delta: "PRIVATE-ANSWER" } };
    yield { kind: "model.stop", payload: { reason: "stop" } };
  } };
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway as never });
  const input = (correlationId: string): GenericRunInput => ({ correlationId, sessionScopeId: "inst-lane:foreground", workspaceId: "lane-ws",
    instructionRevision: 1, requestedCapabilities: ["read"], instructions: ["Reply"], modelId: "fixture:model", message: `PRIVATE-PROMPT-${correlationId}`,
    askerSubjectId: "alice", sessionConcurrency: 4, telemetry: { source: "conversation", installationId: "inst-lane" } });
  const store = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
  try {
    const first = host.run(input("lane-1"));
    const second = host.run(input("lane-2"));
    let queued: { kind: string; data: Record<string, unknown> } | undefined;
    for (let i = 0; i < 200 && queued === undefined; i++) {
      await host.flushTelemetry();
      for (const run of store.runs()) queued ??= store.events(run.traceId).find(event => event.kind === "run_queued");
      if (queued === undefined) await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(queued).toBeDefined();
    expect(queued!.data).toMatchObject({ reason: "same_asker", queued_behind_count: 1 });
    expect(JSON.stringify(queued)).not.toContain("PRIVATE-PROMPT");
    release();
    expect((await Promise.all([first, second])).map(result => result.status)).toEqual(["completed", "completed"]);
    await host.flushTelemetry();
    const started = store.runs().flatMap(run => store.events(run.traceId)).filter(event => event.kind === "run.started");
    expect(started.length).toBe(2);
    for (const event of started) expect(event.data).toMatchObject({ domain: "coding", profile_id: "general" });
    for (const event of started) expect(typeof event.data.execution_mode === "string" && typeof event.data.approval_mode === "string").toBe(true);
    expect(JSON.stringify(started)).not.toContain("PRIVATE");
  } finally { release(); store.close(); await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}, 60_000);
