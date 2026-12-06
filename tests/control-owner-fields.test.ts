// V4 units: secret fields declared apart from the model-visible schema, the field gate, search / invoke catalog views, the schema validator.
import { describe, expect, test } from "bun:test";
import { CONTROL_AREAS, CONTROL_TOOLS, chatControlTools, chatControlNamespaces, chatNamespaceOf, chatOperatorTools, invocableTools, reversalViolations, type ControlToolSpec } from "../src/control/catalog.ts";
import { changeToolViews, searchTools, SEARCH_MAX_RESULTS } from "../src/control/discovery.ts";
import { checkModelProviderArgs } from "../src/control/model-provider-tool.ts";
import { gateOwnerFields, ownerFieldsProblem, secretInArguments, fieldsToolSpec } from "../src/control/owner-fields.ts";
import { scrubOwnerFields } from "../src/control/owner-field-redaction.ts";
import { validateAgainstSchema } from "../src/control/schema-validate.ts";
import type { ControlContext } from "../src/control/execute.ts";

const SECRET = "sk-abcdefghijklmnopqrstuvwx1234";
const good = { providerId: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", models: ["gpt-4o"] };
const spec = fieldsToolSpec("add_model_provider")!;
const context = (over: Partial<ControlContext["principal"]> = {}, extra: Partial<ControlContext> = {}) =>
  ({ principal: { userId: "u", displayName: "u", preset: "management", channel: "chat", operator: true, ...over }, ...extra }) as unknown as ControlContext;

describe("the catalog", () => {
  test("add_model_provider declares its key apart from the model-visible schema, is operator-scope, confirm tier, search-only", () => {
    expect(spec.fields).toEqual([{ name: "apiKey", label: expect.any(String), secret: true }]);
    expect(Object.keys(spec.inputSchema.properties)).not.toContain("apiKey");
    expect(spec).toMatchObject({ scope: "operator", effect: "write", firstClass: false, reversal: { kind: "confirm" }, area: "models" });
    expect([...spec.surfaces]).toEqual(["chat"]);
    expect(chatOperatorTools().some(tool => tool.name === "add_model_provider")).toBe(false);
    expect(chatControlTools().some(tool => tool.name === "add_model_provider")).toBe(false);
    expect(invocableTools().some(tool => tool.name === "add_model_provider")).toBe(true);
    expect(chatNamespaceOf("add_model_provider")).toBe("voxloom_operator");
    expect(reversalViolations()).toEqual([]);
  });
  test("the guard refuses a fields tool that is not confirm tier, names its field in the schema, or is on MCP", () => {
    const swap = (patch: Partial<ControlToolSpec>) => CONTROL_TOOLS.map(tool => tool.name === "add_model_provider" ? { ...tool, ...patch } as ControlToolSpec : tool);
    expect(reversalViolations(swap({ reversal: { kind: "create" } }))).toEqual([expect.stringContaining("confirm tier")]);
    expect(reversalViolations(swap({ surfaces: new Set(["chat", "mcp"]) }))).toEqual([expect.stringContaining("chat and as a Change only")]);
    expect(reversalViolations(swap({ fields: [{ name: "baseUrl", label: "x", secret: true }] }))).toEqual([expect.stringContaining("declared apart")]);
  });
  test("every tool offered in chat has an area, and search/invoke fit the admin namespace", () => {
    for (const tool of invocableTools()) expect(CONTROL_AREAS as readonly string[], tool.name).toContain(tool.area as string);
    const admin = chatControlNamespaces().find(group => group.namespace === "voxloom_admin")!;
    expect(admin.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["search", "invoke"]));
    for (const group of chatControlNamespaces()) expect(group.tools.length).toBeLessThanOrEqual(32);
    // search/invoke exist so the admin namespace does not have to grow without bound: it holds the tools the model asks for by
    // name (29 incl. the pacing get/set_attention_policy owner requests) and leaves headroom under the Runtime's 32 cap above.
    // Raise this only together with a conscious decision to put another tool in front of the model.
    // 32: install_library_skill / remove_library_skill / install_agent_skill are first-class so a bot can install skills for all its owner's Agents or directly onto a specific owned Agent.
    expect(admin.tools.length).toBeLessThanOrEqual(32);
  });
});

describe("secrets in arguments", () => {
  test("a property named like the field is refused for a model and an app; a credential-looking value only for a model", () => {
    expect(secretInArguments(spec, { ...good, apiKey: "x" }, true)).toBe("secret_field_name");
    expect(secretInArguments(spec, { ...good, API_KEY: "x" }, false)).toBe("secret_field_name");
    expect(secretInArguments(spec, { ...good, models: [{ api_key: "x" }] }, false)).toBe("secret_field_name");
    expect(secretInArguments(spec, { ...good, label: SECRET }, true)).toBe("credential_like_value");
    expect(secretInArguments(spec, { ...good, label: SECRET }, false)).toBeNull();
    expect(secretInArguments(spec, good, true)).toBeNull();
  });
  test("the gate holds a clean call as a proposal that lists the field, and never echoes a value", () => {
    const held = gateOwnerFields("add_model_provider", good, context());
    expect(held).toMatchObject({ isError: true, payload: { code: "confirmation_required", details: { proposal: { tool: "add_model_provider", fields: [{ name: "apiKey", secret: true }] } } } });
    for (const channel of ["chat", "app"] as const) expect(gateOwnerFields("add_model_provider", { ...good, apiKey: SECRET }, context({ channel }))).toMatchObject({ payload: { code: "secret_detected" } });
    expect(JSON.stringify(gateOwnerFields("add_model_provider", { ...good, apiKey: SECRET }, context()))).not.toContain(SECRET);
    expect(gateOwnerFields("add_model_provider", good, context({ channel: "mcp" }))).toMatchObject({ payload: { code: "fields_required" } });
    expect(gateOwnerFields("add_model_provider", good, context({ operator: false as never }))).toMatchObject({ payload: { code: "operator_required" } });
    expect(gateOwnerFields("add_model_provider", { ...good, baseUrl: "ftp://x" }, context())).toMatchObject({ payload: { code: "invalid_arguments" } });
    expect(gateOwnerFields("add_model_provider", good, context({}, { ownerConfirmed: true, ownerFields: { apiKey: "k" } }))).toBeNull();
    expect(gateOwnerFields("list_models", {}, context())).toBeNull();
  });
  test("field values: all required, unknown names refused, strings only, bounded; scrub removes a value", () => {
    const declared = [{ name: "apiKey" }];
    expect(ownerFieldsProblem(declared, { apiKey: "k" })).toBeNull();
    expect(ownerFieldsProblem(declared, {})).toContain("required");
    expect(ownerFieldsProblem(declared, { apiKey: "k", extra: "x" })).toContain("not a field");
    expect(ownerFieldsProblem(declared, { apiKey: 5 })).toContain("string");
    expect(ownerFieldsProblem(declared, { apiKey: " " })).toContain("1-8192");
    expect(ownerFieldsProblem(declared, { apiKey: "x".repeat(8193) })).toContain("1-8192");
    expect(ownerFieldsProblem(declared, ["k"])).toContain("object");
    expect(scrubOwnerFields(`bad ${SECRET} and ${SECRET}`, { apiKey: SECRET })).toBe("bad [redacted] and [redacted]");
  });
  test("provider arguments follow the store's formats and refuse credentials in the URL", () => {
    expect(checkModelProviderArgs(good)).toMatchObject({ ok: true, value: { apiFormat: "openai", models: ["gpt-4o"] } });
    for (const bad of [{ providerId: "-x" }, { baseUrl: "file:///x" }, { baseUrl: "https://u:p@h/v1" }, { models: [] }, { apiFormat: "x" }, { extra: 1 }]) {
      expect(checkModelProviderArgs({ ...good, ...bad }), JSON.stringify(bad)).toMatchObject({ ok: false });
    }
  });
});

describe("search and the change tool list", () => {
  test("a query ranks deterministically, results are bounded, operator tools need an operator", () => {
    const hit = (query: string, operator: boolean, area?: string) => searchTools({ query, ...(area === undefined ? {} : { area }) }, operator) as { ok: true; payload: { tools: Array<{ name: string; fields: unknown[]; tier: string; undo: unknown; inputSchema?: unknown }>; total: number; truncated: boolean } };
    const found = hit("add a model provider", true);
    expect(found.payload.tools[0]!.name).toBe("add_model_provider");
    expect(found.payload.tools[0]).toMatchObject({ tier: "confirm", undo: "confirm", fields: [{ name: "apiKey", label: expect.any(String), secret: true }] });
    expect(hit("add a model provider", true).payload.tools.map(t => t.name)).toEqual(found.payload.tools.map(t => t.name));
    expect(hit("add model provider", false).payload.tools.some(t => t.name === "add_model_provider")).toBe(false);
    const all = searchTools({}, true) as unknown as { payload: { tools: unknown[]; truncated: boolean; total: number } };
    expect(all.payload.tools).toHaveLength(SEARCH_MAX_RESULTS);
    expect(all.payload.truncated).toBe(true);
    expect(JSON.stringify(all.payload).length).toBeLessThan(65_536);
    expect((searchTools({ query: "zzzzqqq" }, true) as unknown as { payload: { total: number } }).payload.total).toBe(0);
    expect(searchTools({ area: "nope" }, true)).toMatchObject({ ok: false });
    expect(searchTools({ query: "x".repeat(201) }, true)).toMatchObject({ ok: false });
    expect(searchTools({ other: 1 }, true)).toMatchObject({ ok: false });
  });
  test("memory search exposes account memory operations and respects area and host exclusions", () => {
    const memoryTools = (exclude?: ReadonlySet<string>) => {
      const result = searchTools({ area: "memory" }, false, exclude);
      if (!result.ok) throw new Error(result.message);
      return result.payload.tools as Array<{ name: string; area: string; scope: string }>;
    };
    const memory = memoryTools();
    expect(memory).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "list_memories", area: "memory", scope: "account" }),
      expect.objectContaining({ name: "dream_decide", area: "memory", scope: "account" }),
      expect.objectContaining({ name: "forget_group", area: "memory", scope: "account" }),
    ]));
    expect(memory.every(tool => tool.area === "memory" && tool.scope === "account")).toBe(true);
    expect(memory.map(tool => tool.name)).not.toContain("list_models");
    const allowed = memoryTools(new Set(["forget_group"])).map(tool => tool.name);
    expect(allowed).not.toContain("forget_group");
    expect(allowed).toContain("list_memories");
  });
  test("the change tool list is the writes only, with fields and the app's update_agent keys", () => {
    const views = changeToolViews(true);
    expect(views.every(view => view.tier !== "read")).toBe(true);
    expect(views.find(view => view.name === "add_model_provider")).toMatchObject({ scope: "operator", fields: [{ name: "apiKey", secret: true }] });
    expect(changeToolViews(false).some(view => view.scope === "operator")).toBe(false);
    expect(Object.keys(views.find(view => view.name === "update_agent")!.inputSchema.properties)).not.toContain("dryRun");
    for (const view of views) expect(Object.keys(view).filter(key => !["confirmFor"].includes(key)).sort()).toEqual(["area", "description", "fields", "inputSchema", "name", "scope", "tier", "undo"]);
  });
});

describe("schema validator", () => {
  const schema = { type: "object", properties: { a: { type: "string", minLength: 2, pattern: "^[a-z]+$" }, n: { type: ["integer", "null"], minimum: 1 }, l: { type: "array", maxItems: 1, items: { type: "string", enum: ["x"] } } }, required: ["a"], additionalProperties: false };
  test("reports the first problem by path and rule, never a value", () => {
    expect(validateAgainstSchema({ a: "ok", n: null, l: ["x"] }, schema)).toBeNull();
    for (const bad of [{}, { a: "A" + SECRET }, { a: "ok", n: 0 }, { a: "ok", l: ["y"] }, { a: "ok", l: ["x", "x"] }, { a: "ok", z: 1 }, { a: 1 }]) {
      const problem = validateAgainstSchema(bad, schema);
      expect(problem).not.toBeNull();
      expect(problem).not.toContain(SECRET);
    }
  });
});

import { fieldOfKey, SelfApprovals } from "../src/accounts/personal-tools/self-approvals.ts";
describe("stable item names", () => {
  test("a skill attach proposal keeps the skill name in key and the field is `skills`", () => {
    expect(fieldOfKey("skills+:pdf-reader")).toBe("skills");
    expect(fieldOfKey("instructions")).toBe("instructions");
    expect(fieldOfKey("mcp:srv")).toBe("mcp");
    const approvals = new SelfApprovals();
    const view = approvals.create({ userId: "u", requestId: "", ownerAccountId: "u", agentId: "a1", origin: "app", tool: "attach_agent_skills",
      change: { kind: "control_tool", expectedRevision: 1, patch: {}, items: [], control: { tool: "attach_agent_skills", args: {}, summary: "s", items: [{ key: "skills+:pdf-reader", label: "技能 pdf-reader", before: "未启用", after: "启用" }] } } });
    const change = approvals.change("u", view.approvalId)!;
    expect(change.items[0]).toMatchObject({ key: "skills+:pdf-reader", field: "skills" });
    expect(change.agent).toEqual({ ownerAccountId: "u", agentId: "a1" });
  });
});
