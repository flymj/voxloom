// The models an Agent can be given (`capabilities.models`): GET /models over the real Agent API server, the SDK and the contract.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, supportsModels, type Meta, type ModelChoice } from "../sdk/agent-client/src/index.ts";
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
  for (const row of rows) {
    expect(Object.keys(row).sort()).toEqual([...AGENT_API_MODELS.rowKeys]);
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
