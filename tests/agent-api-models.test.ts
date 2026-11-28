// The models an Agent can be given (`capabilities.models`): GET /models over the real Agent API server, the SDK and the contract.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, supportsModelExecutorState, supportsModels, type Meta, type ModelChoice } from "../sdk/agent-client/src/index.ts";
import { AGENT_API_MODELS } from "../src/agents/api/contract.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);
afterEach(() => runFixtureCleanups());
const contract = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));

test("GET /models: ids, labels and the default only; the default is what an Agent created without a model follows", async () => {
  const f = await setup();
  const meta = await f.api(null, "GET", "/meta");
  expect(meta.body.capabilities.models).toBe(true);
  expect(supportsModels(meta.body as Meta)).toBe(true);
  expect(supportsModels({ capabilities: {} } as unknown as Meta)).toBe(false);

  const listed = await f.api(f.token, "GET", "/models");
  expect(listed.status).toBe(200);
  expect(Object.keys(listed.body)).toEqual(["models"]);
  const rows = listed.body.models as ModelChoice[];
  expect(rows.length).toBeGreaterThan(0);
  const allowed = new Set<string>([...AGENT_API_MODELS.rowKeys, ...AGENT_API_MODELS.optionalRowKeys]);
  for (const row of rows) {
    for (const key of AGENT_API_MODELS.rowKeys) expect(row).toHaveProperty(key);
    for (const key of Object.keys(row)) expect(allowed.has(key)).toBe(true);
    expect(typeof row.modelId).toBe("string");
    expect(typeof row.label).toBe("string");
  }
  // No endpoint, no upstream name, no provider id: only what an app may show.
  for (const leak of ["baseUrl", "http://", "https://", "upstreamModel", "providerId", "apiKey"]) expect(listed.text).not.toContain(leak);
  const defaults = rows.filter(row => row.default);
  expect(defaults).toHaveLength(1);

  // The marked default is the one create_agent resolves for an Agent created without a model.
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Default follower" });
  expect(created.isError).toBe(false);
  expect(created.payload.modelSource).toBe("platform_default");
  expect(created.payload.effectiveModelId).toBe(defaults[0]!.modelId);
  // A model the platform does not share is refused with a reason, not an internal error.
  const unshared = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Unshared", model: rows[0]!.modelId });
  expect(unshared.isError).toBe(true);
  expect(unshared.payload).toMatchObject({ code: "invalid_arguments" });
  expect(String(unshared.payload.message)).toContain("not available");
  // And a listed id is accepted as an explicit model, once the platform shares it as a real install does (add_model_provider writes this;
  // the fixture only writes the account's side).
  writeProvisionsRoot(f.paths.root, { schemaVersion: 1, revision: 1, channels: [], knowledge: [], defaultModel: { providerId: "shared", model: "gpt-x" },
    providers: [{ providerId: "shared", label: "Shared", baseUrl: "http://127.0.0.1:9/v1", apiKey: "", apiFormat: "openai", models: ["gpt-x"], sharedModels: ["gpt-x"] }] });
  const explicit = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Explicit", model: rows[rows.length - 1]!.modelId });
  expect(explicit.isError).toBe(false);
  expect(explicit.payload).toMatchObject({ modelSource: "explicit", modelId: rows[rows.length - 1]!.modelId });
  // The owner's Agent rows say which model is pinned; an Agent that follows the default has no modelId.
  const agents = (await f.api(f.token, "GET", "/agents")).body.agents as Array<{ agentId: string; modelId?: string; modelSource?: string }>;
  expect(agents.find(row => row.agentId === explicit.payload.agentId)).toMatchObject({ modelSource: "explicit", modelId: rows[rows.length - 1]!.modelId });
  const follower = agents.find(row => row.agentId === created.payload.agentId)!;
  expect(follower.modelSource).toBe("platform_default");
  expect(follower).not.toHaveProperty("modelId");

  const seen: string[] = [];
  const client = createAgentClient({ origin: f.parent.origin, token: f.token, fetch: (async (input: string, init: RequestInit) => { seen.push(new URL(input).pathname); return await fetch(input, init); }) as unknown as typeof fetch });
  expect(await client.listModels!()).toEqual(rows);
  expect(seen).toEqual(["/api/agent/v1/models"]);
});

test("refusals: no key, a usage key, the wrong method", async () => {
  const f = await setup();
  expect((await f.api(null, "GET", "/models")).status).toBe(401);
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  expect((await f.api(usage.token, "GET", "/models")).body.code).toBe("scope_required");
  expect((await f.api(f.token, "POST", "/models", {})).status).toBe(405);
});

test("GET /models marks the reasoning control a model offers; owner Agent rows carry thinkingEffort", async () => {
  const f = await setup({ codingModels: [
    { model_id: "shared:gpt-x", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["none", "low", "medium", "high", "private-ref"], default: "medium", off_allowed: false, source: "heuristic", credential_ref: "private-ref" } },
  ] });
  const listed = await f.api(f.token, "GET", "/models");
  expect(listed.status).toBe(200);
  const rows = listed.body.models as ModelChoice[];
  const row = rows.find(item => item.modelId === "shared:gpt-x")!;
  // Only the surfaced levels and the off switch cross; never the raw profile or its internals.
  expect(row.reasoning).toEqual({ levels: ["none", "low", "medium", "high"], default: "medium", offAllowed: false });
  for (const leak of ["private-ref", "param_format", "credential_ref", "heuristic"]) expect(listed.text).not.toContain(leak);
  for (const item of rows) {
    const extra = Object.keys(item).filter(key => !(AGENT_API_MODELS.rowKeys as readonly string[]).includes(key));
    for (const key of extra) expect(AGENT_API_MODELS.optionalRowKeys as readonly string[]).toContain(key);
  }
  const client = createAgentClient({ origin: f.parent.origin, token: f.token });
  expect((await client.listModels!()).find(item => item.modelId === "shared:gpt-x")!.reasoning).toEqual(row.reasoning);

  // The owner's rows say what effort override an Agent has; a fresh Agent follows the model default (null).
  const agents = (await f.api(f.token, "GET", "/agents")).body.agents as Array<{ agentId: string; thinkingEffort?: string | null }>;
  expect(agents.find(item => item.agentId === f.agent.agentId)!.thinkingEffort).toBeNull();
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Deep thinker", thinkingEffort: "high" });
  expect(created.isError).toBe(false);
  expect(created.payload.thinkingEffort).toBe("high");
  const after = (await f.api(f.token, "GET", "/agents")).body.agents as Array<{ agentId: string; thinkingEffort?: string | null }>;
  expect(after.find(item => item.agentId === created.payload.agentId)!.thinkingEffort).toBe("high");
});

test("the contract carries the route, the capability and the row shape", () => {
  expect(contract.capabilities.models).toBe(true);
  expect(contract.routes.some((route: { method: string; path: string }) => route.method === "GET" && route.path === "/models")).toBe(true);
  expect(contract.models).toEqual(JSON.parse(JSON.stringify(AGENT_API_MODELS)));
});

test("GET /models reports a thinking switch as none plus one on level, and nothing for budget-style rows from an older Runtime (no effort_levels)", async () => {
  const f = await setup({ codingModels: [
    { model_id: "shared:gpt-x", reasoning_profile: { param_format: "moonshot_thinking_toggle", levels: ["enabled", "disabled"], default: "enabled", source: "heuristic" } },
    { model_id: "shared:claude-ish", reasoning_profile: { param_format: "anthropic_thinking", levels: { min: 1024, max: 8192 }, default: 4096 } },
    { model_id: "shared:qwen-ish", reasoning_profile: { param_format: "bailian_thinking", levels: { min: 1, max: 8192 } } },
    { model_id: "shared:glm-ish", reasoning_profile: { param_format: "moonshot_thinking_toggle", levels: ["enabled"] } },
    { model_id: "shared:effort-no-off", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["low", "high"] } },
  ] });
  const rows = (await f.api(f.token, "GET", "/models")).body.models as ModelChoice[];
  expect(rows.find(row => row.modelId === "shared:gpt-x")!.reasoning).toEqual({ levels: ["none", "medium"], default: "medium" });
  expect(rows.map(row => row.modelId)).toEqual(["shared:gpt-x"]); // the fixture catalog lists one model; the others have no row to mark
});

test("create_agent, update_agent and agent_self.update_config refuse an effort the model does not offer, naming what it offers", async () => {
  const f = await setup({ codingModels: [
    { model_id: "shared:gpt-x", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["none", "low", "high"], default: "low" } },
  ] });
  const refused = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Too deep", thinkingEffort: "max" });
  expect(refused.isError).toBe(true);
  expect(refused.payload).toMatchObject({ code: "invalid_arguments" });
  expect(String(refused.payload.message)).toContain("none, low, high");
  expect(String(refused.payload.message)).toContain("max");
  // Null and auto are always fine, an offered level (including off) is saved.
  for (const effort of [null, "auto", "none", "low"]) {
    const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: `Effort ${String(effort)}`, thinkingEffort: effort });
    expect(created.isError).toBe(false);
    expect(created.payload.thinkingEffort).toBe(effort);
  }
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "To update", thinkingEffort: "low" });
  const ref = created.payload.ref as string;
  const refusedUpdate = await f.call(f.token, "update_agent", { ref, expectedRevision: created.payload.revision, thinkingEffort: "xhigh" });
  expect(refusedUpdate.isError).toBe(true);
  expect(refusedUpdate.payload).toMatchObject({ code: "invalid_arguments" });
  expect(String(refusedUpdate.payload.message)).toContain("none, low, high");
  // A dry run is refused the same way, and nothing changed.
  const dry = await f.call(f.token, "update_agent", { ref, expectedRevision: created.payload.revision, thinkingEffort: "xhigh", dryRun: true });
  expect(dry.payload).toMatchObject({ code: "invalid_arguments" });
  const accepted = await f.call(f.token, "update_agent", { ref, expectedRevision: created.payload.revision, thinkingEffort: "none" });
  expect(accepted.isError).toBe(false);
  expect(accepted.payload.thinkingEffort).toBe("none");
  // Resetting to the model default is always possible.
  const reset = await f.call(f.token, "update_agent", { ref, expectedRevision: accepted.payload.revision, thinkingEffort: null });
  expect(reset.isError).toBe(false);
});

test("a model that offers no effort control refuses any effort but null and auto; an unreadable profile stays permissive", async () => {
  const f = await setup({ codingModels: [{ model_id: "shared:gpt-x", reasoning_profile: { param_format: "anthropic_thinking", levels: { min: 1024, max: 8192 } } }] });
  const refused = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "No control", thinkingEffort: "low" });
  expect(refused.payload).toMatchObject({ code: "invalid_arguments" });
  expect(String(refused.payload.message)).toContain("no thinking-effort control");
  expect((await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Auto", thinkingEffort: "auto" })).isError).toBe(false);
  // The Runtime lists no profile for the model at all: the run-start check stays the backstop, saving is as before.
  const g = await setup({ codingModels: [] });
  expect((await g.call(g.token, "create_agent", { idempotencyKey: randomUUID(), name: "Unknown profile", thinkingEffort: "low" })).isError).toBe(false);
});

const TABLE = ["minimal", "low", "medium", "high", "xhigh", "max"];
const budgetProfile = (param_format: string, extra: Record<string, unknown> = {}) =>
  ({ param_format, levels: { min: 1024, max: 128000 }, default: 16000, source: "heuristic", effort_levels: [...TABLE, "none"], off_allowed: true, ...extra });

test("GET /models reports a budget model's levels including none, and a thinking-only model without none and offAllowed false", async () => {
  for (const format of ["anthropic_thinking", "bailian_thinking"]) {
    const f = await setup({ codingModels: [{ model_id: "shared:gpt-x", reasoning_profile: budgetProfile(format) }] });
    const row = ((await f.api(f.token, "GET", "/models")).body.models as ModelChoice[]).find(item => item.modelId === "shared:gpt-x")!;
    expect(row.reasoning).toEqual({ levels: [...TABLE, "none"] });
  }
  const qwq = await setup({ codingModels: [{ model_id: "shared:gpt-x", reasoning_profile: budgetProfile("bailian_thinking", { effort_levels: TABLE, off_allowed: false }) }] });
  const qwqRow = ((await qwq.api(qwq.token, "GET", "/models")).body.models as ModelChoice[]).find(item => item.modelId === "shared:gpt-x")!;
  expect(qwqRow.reasoning).toEqual({ levels: TABLE, offAllowed: false });
  // anthropic_thinking_required cannot be controlled at all.
  const required = await setup({ codingModels: [{ model_id: "shared:gpt-x", reasoning_profile: { param_format: "anthropic_thinking_required", levels: { min: 1024, max: 8192 }, effort_levels: [], off_allowed: false } }] });
  expect(((await required.api(required.token, "GET", "/models")).body.models as ModelChoice[])[0]!.reasoning).toBeUndefined();
  // An effort model that is off_allowed without a none level is offered none.
  const deepseek = await setup({ codingModels: [{ model_id: "shared:gpt-x", reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["high", "max"], off_allowed: true } }] });
  expect(((await deepseek.api(deepseek.token, "GET", "/models")).body.models as ModelChoice[])[0]!.reasoning).toEqual({ levels: ["high", "max", "none"] });
});

test("saving an effort on a budget model accepts table levels and none, and refuses others naming the offered levels", async () => {
  const f = await setup({ codingModels: [{ model_id: "shared:gpt-x", reasoning_profile: budgetProfile("anthropic_thinking", { effort_levels: ["low", "high", "none"] }) }] });
  for (const effort of ["low", "high", "none", "auto", null]) {
    const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: `Budget ${String(effort)}`, thinkingEffort: effort });
    expect(created.isError).toBe(false);
    expect(created.payload.thinkingEffort).toBe(effort);
  }
  for (const effort of ["xhigh", "ultra"]) {
    const refused = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Too much", thinkingEffort: effort });
    expect(refused.payload).toMatchObject({ code: "invalid_arguments" });
    expect(String(refused.payload.message)).toContain("low, high, none");
  }
  // A model that cannot be switched off does not take none.
  const qwq = await setup({ codingModels: [{ model_id: "shared:gpt-x", reasoning_profile: budgetProfile("bailian_thinking", { effort_levels: TABLE, off_allowed: false }) }] });
  const none = await qwq.call(qwq.token, "create_agent", { idempotencyKey: randomUUID(), name: "No off", thinkingEffort: "none" });
  expect(none.payload).toMatchObject({ code: "invalid_arguments" });
  expect(String(none.payload.message)).toContain(TABLE.join(", "));
  expect((await qwq.call(qwq.token, "create_agent", { idempotencyKey: randomUUID(), name: "High", thinkingEffort: "high" })).isError).toBe(false);
});

test("GET /models: executorCurrent only where the executor is supervised, and models.changed says when it flips", async () => {
  const { ExecutorModelSync } = await import("../src/executor/model-sync.ts");
  const modelSync = new ExecutorModelSync();
  let served: { digest: string; modelIds: ReadonlySet<string> } | null = { digest: "d0", modelIds: new Set(["shared:gpt-x"]) };
  let digest = "d0";
  modelSync.readServed(() => served);
  modelSync.supervise({ digest: () => digest, busy: () => true, check: () => {} });
  const f = await setup({ executor: { modelSync } });
  expect(supportsModelExecutorState((await f.api(null, "GET", "/meta")).body as Meta)).toBe(true);
  expect(supportsModelExecutorState({ capabilities: {} } as unknown as Meta)).toBe(false);
  expect(contract.models.optionalResponseKeys).toEqual([...AGENT_API_MODELS.optionalResponseKeys]);
  const read = async () => (await f.api(f.token, "GET", "/models")).body as { models: ModelChoice[]; executorCurrent?: boolean };
  expect((await read()).executorCurrent).toBe(true);
  const client = createAgentClient({ origin: f.parent.origin, token: f.token });
  expect((await client.modelsState!()).executorCurrent).toBe(true);

  const frames: Array<{ type: string }> = [];
  const controller = new AbortController();
  const reading = (async () => { try { for await (const frame of client.accountEvents!({ signal: controller.signal })) frames.push(frame); } catch { /* aborted */ } })();
  const until = async (predicate: () => boolean) => { const end = Date.now() + 15_000; while (!predicate() && Date.now() < end) await Bun.sleep(25); expect(predicate()).toBe(true); };
  await until(() => frames.some(frame => frame.type === "ready"));
  digest = "d1"; // a model was added: listed at once, the executor has not read it
  expect((await read()).executorCurrent).toBe(false);
  await until(() => frames.filter(frame => frame.type === "models.changed").length === 1);
  served = { digest: "d1", modelIds: new Set(["shared:gpt-x", "shared:new"]) }; // the executor was replaced and read it
  modelSync.served();
  await until(() => frames.filter(frame => frame.type === "models.changed").length === 2);
  expect((await client.modelsState!()).executorCurrent).toBe(true);
  controller.abort(); await reading;
});
