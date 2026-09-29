import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { llmGateway } from "@aerie/agent-core";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { RuntimeHost, type GenericRunInput } from "../src/runtime/runtime-host.ts";
import { TelemetryStore } from "../src/telemetry/store.ts";
import { TelemetryAttributionStore } from "../src/telemetry/attribution.ts";

async function fixture(body: (host: RuntimeHost, root: string, input: GenericRunInput) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-host-telemetry-")), paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({ schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture", base_url: "http://127.0.0.1:9/v1", api_format: "openai" } }, catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } } }));
  const gateway = new llmGateway.ScriptedCorpusGateway([[
    { kind: "model.request.started", payload: { request_id: "telemetry-request" } },
    { kind: "model.content.delta", payload: { delta: "PRIVATE-CONTENT-NOT-TELEMETRY" } },
    { kind: "model.usage", payload: { request_id: "telemetry-request", status: "observed", input_tokens: 10, output_tokens: 4, total_tokens: 14, cache_status: "observed", cache_semantics: "subset_of_input", cache_read_tokens: 2, cache_write_tokens: 0 } },
    { kind: "model.stop", payload: { request_id: "telemetry-request", reason: "stop" } },
  ]]);
  const registry = Registry.open(paths.registryDb);
  const host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway });
  try {
    await body(host, root, { correlationId: "origin-request", sessionScopeId: "origin-session", workspaceId: "workspace-one", instructionRevision: 1,
      requestedCapabilities: ["read"], instructions: ["Reply concisely"], modelId: "fixture:model", message: "PRIVATE-PROMPT-NOT-TELEMETRY",
      telemetry: { source: "conversation", installationId: "installation-one" } });
  } finally { await host.close(); registry.close(); rmSync(root, { recursive: true, force: true }); }
}

test("Runtime host binds durable attribution before notifying delivery and projects real events", async () => {
  await fixture(async (host, root, input) => {
    let accepted = "";
    const result = await host.run(input, { onStarted: async started => {
      accepted = started.runtimeRunId;
      expect(existsSync(join(root, "telemetry-submissions.sqlite"))).toBe(true);
      const ledger = new TelemetryAttributionStore(join(root, "telemetry-submissions.sqlite"));
      try { expect(ledger.forRun(host.identity().dataIdentity, accepted)).toMatchObject({ installationId: "installation-one", source: "conversation", taskId: null, attemptId: null, correlationId: "origin-request" }); }
      finally { ledger.close(); }
    } });
    expect(result.status).toBe("completed");
    await host.flushTelemetry();
    const store = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
    try {
      const run = store.runs().find(run => run.publicRunId === accepted)!;
      expect(run).toMatchObject({ source: "conversation", installationId: "installation-one", status: "completed" });
      const events = store.events(run.traceId);
      expect(events.some(event => event.kind === "model.usage" && event.data.input_tokens === 10)).toBe(true);
      expect(events.every(event => event.occurredAt > 1_000_000_000_000)).toBe(true);
      expect(JSON.stringify(events)).not.toContain("PRIVATE-CONTENT-NOT-TELEMETRY");
      expect(JSON.stringify(events)).not.toContain("PRIVATE-PROMPT-NOT-TELEMETRY");
      const count = store.factCount(); await host.flushTelemetry(); expect(store.factCount()).toBe(count);
    } finally { store.close(); }
  });
}, 20_000);

test("an unwritable submission ledger never blocks the run it was meant to attribute", async () => {
  await fixture(async (host, root, input) => {
    // A busy timeout or a full disk makes the durable prepare fail. Telemetry is
    // best effort at the request boundary: the run proceeds unattributed and the
    // collector's own discovery still finds it, instead of bouncing the message.
    const spy = spyOn(TelemetryAttributionStore.prototype, "prepare")
      .mockImplementation(() => { throw new Error("fixture ledger unavailable"); });
    try {
      const result = await host.run(input);
      expect(result.status).toBe("completed");
      expect(result.resultText).not.toBe("");
      // The documented consequence, asserted rather than claimed: the facts are
      // still collected and the run is still registered, explicitly unattributed.
      const store = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
      try {
        for (let attempt = 0; attempt < 100; attempt++) {
          await host.flushTelemetry();
          if (store.runs().length > 0 && store.factCount() > 0) break;
          await Bun.sleep(5);
        }
        const runs = store.runs();
        expect(runs.length).toBeGreaterThan(0);
        expect(runs.every(run => run.source === "unknown" && run.agentId === null && run.installationId === null)).toBe(true);
        expect(store.factCount()).toBeGreaterThan(0);
      } finally { store.close(); }
    } finally { spy.mockRestore(); }
  });
}, 20_000);

test("an unwritable completion ledger never blocks a prompt completion", async () => {
  await fixture(async host => {
    const spy = spyOn(TelemetryAttributionStore.prototype, "prepare")
      .mockImplementation(() => { throw new Error("fixture ledger unavailable"); });
    try {
      // The fixture provider routes to a closed local port, so the prompt must
      // fail in the provider transport. Failing here rather than with
      // telemetry_completion_prepare_failed is the point: the ledger is not a
      // precondition for answering.
      const error = await host.completePrompt({
        requestId: "completion-request", modelId: "fixture:model",
        systemPrompt: "Be concise", message: "Hello",
        telemetry: { source: "chat", installationId: "installation-one" },
      }).then(() => null, (cause: unknown) => cause as { code?: string });
      // The intent is "it failed downstream of the ledger, not in it"; the exact
      // transport code is the sibling Runtime's current taxonomy for a refused
      // connection on the fixture's closed port.
      expect(error?.code).not.toBe("telemetry_completion_prepare_failed");
      expect(error?.code).toBe("provider_protocol_unresolved");
    } finally { spy.mockRestore(); }
  });
}, 20_000);

test("delivery callback failure does not lose accepted run telemetry", async () => {
  await fixture(async (host, root, input) => {
    let accepted = "";
    await expect(host.run(input, { onStarted: async started => { accepted = started.runtimeRunId; throw new Error("fixture delivery unavailable"); } })).rejects.toThrow("fixture delivery unavailable");
    expect(existsSync(join(root, "telemetry.sqlite"))).toBe(true);
    const store = new TelemetryStore(join(root, "telemetry.sqlite"), { readonly: true });
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        await host.flushTelemetry();
        if (store.runs().some(run => run.publicRunId === accepted && run.status === "completed")) break;
        await Bun.sleep(5);
      }
      const run = store.runs().find(run => run.publicRunId === accepted)!;
      expect(run.status).toBe("completed");
      expect(store.events(run.traceId).some(event => event.kind === "model.usage")).toBe(true);
    } finally { store.close(); }
  });
}, 20_000);
