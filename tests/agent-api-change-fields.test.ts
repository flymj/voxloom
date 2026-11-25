// V4 over the real Agent API server: secret fields on a Change, GET /changes/tools, the SDK and the contract.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, supportsChangeFields, type Meta } from "../sdk/agent-client/src/index.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { toAgentApiError } from "../src/agents/api/http.ts";
import { AGENT_API_CHANGES } from "../src/agents/api/contract.ts";
import { writeSettings } from "../src/config/settings.ts";
import { readProvisionsRoot } from "../src/config/provisions.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);
afterEach(() => runFixtureCleanups());
const CANARY = "sk-live-CANARY-api-fields-5d0e8b7c3a1f4926";
const contract = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));
const args = { providerId: "acme", label: "Acme", baseUrl: "https://llm.acme.test/v1", models: ["acme-1"] };

async function operator() {
  const f = await setup();
  writeSettings(f.paths, { operatorAccounts: [f.alice.user.userId] });
  return f;
}

test("GET /changes/tools lists the writes with fields and no hard-coded schema; a usage key and a non-operator are refused or narrowed", async () => {
  const f = await operator();
  const listed = await f.api(f.token, "GET", "/changes/tools");
  expect(listed.status).toBe(200);
  const tool = listed.body.tools.find((row: { name: string }) => row.name === "add_model_provider");
  expect(Object.keys(tool).sort()).toEqual([...AGENT_API_CHANGES.toolKeys]);
  expect(tool).toMatchObject({ area: "models", scope: "operator", tier: "confirm", undo: "confirm", fields: [{ name: "apiKey", secret: true }] });
  expect(Object.keys(tool.inputSchema.properties)).not.toContain("apiKey");
  expect(listed.body.tools.every((row: { tier: string }) => row.tier !== "read")).toBe(true);
  expect(listed.body.tools.map((row: { name: string }) => row.name)).toContain("update_agent");
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  expect((await f.api(usage.token, "GET", "/changes/tools")).body.code).toBe("scope_required");
  expect((await f.api(f.token, "POST", "/changes/tools", {})).status).toBe(405);
  expect((await f.api(null, "GET", "/changes/tools")).status).toBe(401);
  const bobToken = await f.mcpToken(f.bob);
  expect((await f.api(bobToken, "GET", "/changes/tools")).body.tools.some((row: { scope: string }) => row.scope === "operator")).toBe(false);
  expect((await f.api(bobToken, "POST", "/changes", { tool: "add_model_provider", args })).body.code).toBe("scope_required");
});

test("add_model_provider end to end: pending with fields, validation of the decision, apply, and the canary nowhere observable", async () => {
  const logs: string[] = [];
  const spies = (["log", "error", "warn", "info"] as const).map(name => spyOn(console, name).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); }));
  try {
    const f = await operator();
    const meta = await f.api(null, "GET", "/meta");
    expect(meta.body.capabilities.changeFields).toBe(true);
    expect(supportsChangeFields(meta.body as Meta)).toBe(true);
    const sent = await f.api(f.token, "POST", "/changes", { tool: "add_model_provider", args: { ...args, apiKey: CANARY } });
    expect(sent.status).toBe(400);
    expect(sent.text).not.toContain(CANARY);
    const made = await f.api(f.token, "POST", "/changes", { tool: "add_model_provider", args });
    expect(made.status).toBe(201);
    const c = made.body.change;
    expect(made.body.result).toBeUndefined();
    expect(c).toMatchObject({ origin: "app", tool: "add_model_provider", tier: "confirm", state: "pending", fields: [{ name: "apiKey", label: expect.any(String), secret: true }] });
    const decide = (body: Record<string, unknown>) => f.api(f.token, "POST", `/changes/${c.changeId}`, { digest: c.digest, ...body });
    for (const bad of [{ decision: "approve" }, { decision: "approve", fields: {} }, { decision: "approve", fields: { apiKey: CANARY, extra: "x" } },
      { decision: "approve", fields: { apiKey: 7 } }, { decision: "approve", fields: { apiKey: "x".repeat(8193) } }, { decision: "approve", fields: [CANARY] },
      { decision: "reject", fields: { apiKey: CANARY } }]) {
      const out = await decide(bad);
      expect([out.status, out.body.code]).toEqual([400, "invalid_request"]);
      expect(out.text).not.toContain(CANARY);
    }
    expect((await f.api(f.token, "GET", `/changes/${c.changeId}`)).body.change.state).toBe("pending");
    expect(readProvisionsRoot(f.paths.root).providers).toEqual([]);
    // The digest covers the declarations, not the values: the same digest approves with any value.
    const done = await decide({ decision: "approve", fields: { apiKey: CANARY } });
    expect(done.status).toBe(200);
    expect(done.body.change).toMatchObject({ state: "applied", fields: [{ name: "apiKey", secret: true }] });
    const provider = readProvisionsRoot(f.paths.root).providers.find(p => p.providerId === "acme")!;
    expect(provider).toMatchObject({ apiKey: CANARY, models: ["acme-1"], sharedModels: ["acme-1"] });
    expect(readProvisionsRoot(f.paths.root).defaultModel).toEqual({ providerId: "acme", model: "acme-1" });
    const seen = [done.text, (await f.api(f.token, "GET", `/changes/${c.changeId}`)).text, (await f.api(f.token, "GET", "/changes")).text, (await f.api(f.token, "GET", "/changes/tools")).text,
      (await f.api(f.token, "GET", "/agents")).text, logs.join("\n")].join("\n");
    expect(seen).not.toContain(CANARY);
    // Decided already: refused, still without echoing.
    const twice = await decide({ decision: "approve", fields: { apiKey: CANARY } });
    expect([twice.status, twice.body.code]).toEqual([409, "revision_conflict"]);
    expect(twice.text).not.toContain(CANARY);
    // The key reaches no store but provisions.json.
    expect(readFileSync(join(f.paths.root, "provisions.json"), "utf8")).toContain(CANARY);
  } finally { for (const spy of spies) spy.mockRestore(); }
});

test("T-One discovery uses the approved key and writes only after it finds chat models", async () => {
  const f = await operator();
  const upstream = "https://openapi-devops-pprod.eng.t-head.cn/v1/models";
  const originalFetch = globalThis.fetch;
  const seen: string[] = [];
  let upstreamStatus = 401;
  const fakeFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input) !== upstream) return originalFetch(input, init);
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${CANARY}`);
    seen.push(String(input));
    return Promise.resolve(Response.json({ data: [{ id: "text-embedding-v3" }, { id: "qwen-test" }, { id: CANARY }, { id: "qwen-test" }, { id: "deepseek-test" }] }, { status: upstreamStatus }));
  };
  const mocked = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fakeFetch, { preconnect: originalFetch.preconnect }));
  try {
    const tool = "connect_t_one";
    expect((await f.api(await f.mcpToken(f.bob), "POST", "/changes", { tool })).status).toBe(403);
    expect((await f.api(f.token, "POST", "/changes", { tool, args: { baseUrl: "https://example.test" } })).status).toBe(400);
    const create = async () => (await f.api(f.token, "POST", "/changes", { tool })).body.change;
    const approve = async (change: { changeId: string; digest: string }) => f.api(f.token, "POST", `/changes/${change.changeId}`, { decision: "approve", digest: change.digest, fields: { apiKey: CANARY } });
    const first = await create();
    expect(first).toMatchObject({ tool, state: "pending", fields: [{ name: "apiKey", secret: true }] });
    expect(seen).toEqual([]);
    expect((await approve(first)).body.change).toMatchObject({ state: "failed", failure: { code: "t_one_key_rejected" } });
    expect(readProvisionsRoot(f.paths.root).providers).toEqual([]);
    upstreamStatus = 200;
    const done = await approve(await create());
    expect(done.body.change.state).toBe("applied");
    expect(done.text).not.toContain(CANARY);
    expect(seen).toEqual([upstream, upstream]);
    const provisions = readProvisionsRoot(f.paths.root);
    expect(provisions.defaultModel).toEqual({ providerId: "t-one", model: "qwen-test" });
    expect(provisions.providers[0]).toMatchObject({ providerId: "t-one", apiKey: CANARY, models: ["qwen-test", "deepseek-test"] });
    expect((await f.api(f.token, "POST", "/changes", { tool })).status).toBe(400);
  } finally {
    mocked.mockRestore();
  }
});

test("first-run local model selection needs operator approval and never replaces a configured default", async () => {
  const f = await operator();
  const tool = "use_discovered_local_model";
  const args = { service: "ollama", model: "qwen:8b" };
  const listed = await f.api(f.token, "GET", "/changes/tools");
  expect(listed.body.tools.find((row: { name: string }) => row.name === tool)).toMatchObject({ scope: "operator", tier: "confirm", fields: [] });
  const bob = await f.mcpToken(f.bob);
  expect((await f.api(bob, "POST", "/changes", { tool, args })).status).toBe(403);
  expect((await f.api(f.token, "POST", "/changes", { tool, args: { ...args, baseUrl: "https://example.test" } })).status).toBe(400);
  const make = async (model: string) => (await f.api(f.token, "POST", "/changes", { tool, args: { ...args, model } })).body.change;
  const approve = async (change: { changeId: string; digest: string }) => f.api(f.token, "POST", `/changes/${change.changeId}`, { decision: "approve", digest: change.digest });
  const first = await make(args.model);
  const second = await make("another");
  expect(first).toMatchObject({ tool, state: "pending", fields: [] });
  expect(readProvisionsRoot(f.paths.root).providers).toEqual([]);
  expect((await approve(first)).body.change.state).toBe("applied");
  expect((await approve(second)).body.change.state).toBe("failed");
  const provisions = readProvisionsRoot(f.paths.root);
  expect(provisions.defaultModel).toEqual({ providerId: "flybots-local-ollama", model: args.model });
  expect(provisions.providers).toEqual([expect.objectContaining({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: "", models: [args.model] })]);
});

test("a reject of a Change with fields works without fields; a Change without fields refuses fields", async () => {
  const f = await operator();
  const c = (await f.api(f.token, "POST", "/changes", { tool: "add_model_provider", args })).body.change;
  const rejected = await f.api(f.token, "POST", `/changes/${c.changeId}`, { decision: "reject", digest: c.digest });
  expect(rejected.body.change).toMatchObject({ state: "rejected" });
  expect(readProvisionsRoot(f.paths.root).providers).toEqual([]);
  const agentRef = `${f.agent.ownerAccountId}/${f.agent.agentId}`;
  const rev = (await f.call(f.token, "get_agent", { ref: agentRef })).payload.revision;
  const plain = (await f.api(f.token, "POST", "/changes", { tool: "update_agent", args: { ref: agentRef, expectedRevision: rev, thinkingEffort: "high" } })).body.change;
  expect(plain.fields).toEqual([]);
  const out = await f.api(f.token, "POST", `/changes/${plain.changeId}`, { decision: "approve", digest: plain.digest, fields: { apiKey: "x" } });
  expect([out.status, out.body.code]).toEqual([400, "invalid_request"]);
});

test("the run-approval route's error for a Change with fields is confirmation_required telling the owner where to finish it", () => {
  const mapped = toAgentApiError(new PersonalControlError("fields_required"));
  expect(mapped.code).toBe("confirmation_required");
  expect(mapped.message).toContain("change dialog");
  expect(mapped.message).not.toContain("Console");
});

test("the SDK sends fields and lists tools; contract, routes and capability agree", async () => {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    seen.push({ method: init.method ?? "GET", path: new URL(input).pathname, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
    return Response.json(new URL(input).pathname.endsWith("/tools") ? { tools: [] } : { change: { changeId: "c" } });
  }) as unknown as typeof fetch;
  const api = createAgentClient({ origin: "http://h:1", token: "vlu_tok", fetch: fetchImpl });
  await api.decideChange!("c", { decision: "approve", digest: "d", fields: { apiKey: "k" } });
  await api.decideChange!("c", { decision: "reject", digest: "d" });
  expect(await api.listChangeTools!()).toEqual([]);
  expect(seen).toEqual([
    { method: "POST", path: "/api/agent/v1/changes/c", body: { decision: "approve", digest: "d", fields: { apiKey: "k" } } },
    { method: "POST", path: "/api/agent/v1/changes/c", body: { decision: "reject", digest: "d" } },
    { method: "GET", path: "/api/agent/v1/changes/tools", body: undefined },
  ]);
  expect(contract.capabilities.changeFields).toBe(true);
  expect(contract.routes).toContainEqual({ method: "GET", path: "/changes/tools", auth: true });
  expect(contract.changes.toolKeys).toEqual([...AGENT_API_CHANGES.toolKeys]);
  expect(contract.changes.fieldKeys).toEqual(["label", "name", "secret"]);
  expect(supportsChangeFields({ capabilities: contract.capabilities } as unknown as Meta)).toBe(true);
  expect(supportsChangeFields({ capabilities: {} } as unknown as Meta)).toBe(false);
});

test("items carry stable key and field, a change names its Agent, and a refusal keeps the tool's code in details.toolCode", async () => {
  const f = await operator();
  const agentRef = `${f.agent.ownerAccountId}/${f.agent.agentId}`;
  const rev = (await f.call(f.token, "get_agent", { ref: agentRef })).payload.revision;
  // An instructions change: field is `instructions`, and the change names the Agent it targets.
  const edited = (await f.api(f.token, "POST", "/changes", { tool: "update_agent", args: { ref: agentRef, expectedRevision: rev, instructions: "Be precise." } })).body.change;
  const item = edited.items.find((row: { label: string }) => row.label === "指令");
  expect(item).toMatchObject({ key: "instructions", field: "instructions" });
  expect(edited.agent).toEqual({ ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId });
  expect((await f.api(f.token, "GET", `/changes/${edited.changeId}`)).body.change.agent).toEqual(edited.agent);
  // A platform tool has no Agent; its items have machine names; nothing typed by the owner can be in key, field or agent.
  const pending = (await f.api(f.token, "POST", "/changes", { tool: "add_model_provider", args })).body.change;
  expect(pending.agent).toBeUndefined();
  expect(pending.items.map((row: { key: string; field: string }) => [row.key, row.field])).toEqual(expect.arrayContaining([["provider", "provider"], ["baseUrl", "baseUrl"], ["models", "models"], ["apiKey", "apiKey"]]));
  const done = (await f.api(f.token, "POST", `/changes/${pending.changeId}`, { decision: "approve", digest: pending.digest, fields: { apiKey: CANARY } })).body.change;
  const machine = JSON.stringify([done.items.map((row: { key: string; field: string }) => [row.key, row.field]), done.agent ?? null, pending.items.map((row: { key: string; field: string }) => [row.key, row.field])]);
  expect(machine).not.toContain(CANARY);
  expect(JSON.stringify(done)).not.toContain(CANARY);
  // Refusals: a code inside the closed set and one outside it both carry details.toolCode; the message is unchanged.
  const bad = await f.api(f.token, "POST", "/changes", { tool: "add_model_provider", args: { ...args, baseUrl: "ftp://x" } });
  expect([bad.status, bad.body.code, bad.body.details]).toEqual([400, "invalid_request", { toolCode: "invalid_arguments" }]);
  const secret = await f.api(f.token, "POST", "/changes", { tool: "add_model_provider", args: { ...args, apiKey: CANARY } });
  expect(secret.body).toMatchObject({ code: "invalid_request", details: { toolCode: "secret_detected" } });
  expect(secret.body.message.startsWith("secret_detected:")).toBe(true);
  expect(secret.text).not.toContain(CANARY);
  // Errors that are not tool refusals have no details.
  expect((await f.api(f.token, "GET", "/changes/none")).body.details).toBeUndefined();
  // The SDK surfaces it as a field.
  const sdk = createAgentClient({ origin: f.parent.origin, token: f.token });
  const caught = await sdk.createChange!({ tool: "add_model_provider", args: { ...args, apiKey: CANARY } }).catch(error => error);
  expect(caught).toMatchObject({ code: "invalid_request", toolCode: "secret_detected" });
  expect(contract.errorBody).toEqual({ keys: ["code", "message"], optionalKeys: ["details"], detailsKeys: ["toolCode"] });
  expect(contract.changes.itemKeys).toEqual(["action", "after", "before", "field", "key", "label"]);
});

test("a decision's placement must be exactly \"here\"; a rejection must not carry one; a change with no placement ignores \"here\"", async () => {
  const f = await operator();
  const made = (await f.api(f.token, "POST", "/changes", { tool: "add_model_provider", args })).body.change;
  expect(made.placement).toBeUndefined();
  const decide = (body: Record<string, unknown>) => f.api(f.token, "POST", `/changes/${made.changeId}`, { digest: made.digest, ...body });
  for (const bad of [{ decision: "approve", placement: "lab", fields: { apiKey: CANARY } }, { decision: "approve", placement: 1, fields: { apiKey: CANARY } }, { decision: "reject", placement: "here" }]) {
    const out = await decide(bad);
    expect([out.status, out.body.code]).toEqual([400, "invalid_request"]);
  }
  expect((await decide({ decision: "approve", placement: "here", fields: { apiKey: CANARY } })).body.change.state).toBe("applied");
  const contract = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));
  expect(contract.changes.decideFields).toContain("placement");
  expect(contract.errors.map((item: { code: string }) => item.code)).toContain("placement_elsewhere");
  expect(contract.capabilities.agentPlacement).toBe(true);
});
