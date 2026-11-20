import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, supportsProviders, supportsSchedules, type Meta } from "../sdk/agent-client/src/index.ts";
import { readProvisionsRoot, writeProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings } from "../src/config/settings.ts";
import { modelConfigDigest } from "../src/personal/up.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  await runFixtureCleanups();
});

const CANARY_OLD = "sk-live-CANARY-old-provider-key-9876";
const CANARY_NEW = "sk-live-CANARY-new-provider-key-4321";

async function operatorSetup() {
  const f = await setup();
  writeSettings(f.paths, { operatorAccounts: [f.alice.user.userId] });
  return f;
}

test("meta exposes providers and schedules capabilities; GET /agents exposes sanitized local agent summary", async () => {
  const f = await operatorSetup();
  const client = createAgentClient({ origin: f.parent.origin, token: f.token });
  const meta = await client.meta();
  expect(meta.capabilities.providers).toBe(true);
  expect(meta.capabilities.schedules).toBe(true);
  expect(supportsProviders(meta as Meta)).toBe(true);
  expect(supportsSchedules(meta as Meta)).toBe(true);

  const agents = await client.agents();
  const mine = agents.find(agent => agent.agentId === f.agent.agentId)!;
  expect(Array.isArray(mine.skills)).toBe(true);
  expect(Array.isArray(mine.mcpServers)).toBe(true);
  expect(typeof mine.workspaceCount).toBe("number");
  expect(JSON.stringify(mine)).not.toContain(f.root);
});

test("GET /providers and POST /providers/:id/discover enforce operator management auth and cover listed, auth_required, unreachable without key leaks", async () => {
  const f = await operatorSetup();

  let openaiAuthSeen = "";
  let anthropicKeySeen = "";
  let mode: "ok" | "auth" | "empty" = "ok";
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (mode === "auth") return new Response("unauthorized", { status: 401 });
      if (url.pathname === "/openai/v1/models") {
        openaiAuthSeen = req.headers.get("authorization") ?? "";
        if (mode === "empty") return Response.json({ data: [] });
        return Response.json({ data: [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }] });
      }
      if (url.pathname === "/anthropic/v1/models") {
        anthropicKeySeen = req.headers.get("x-api-key") ?? "";
        return Response.json({ data: [{ id: "claude-sonnet-4" }] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => upstream.stop(true));

  writeProvisionsRoot(f.paths.root, {
    schemaVersion: 1,
    revision: 3,
    channels: [],
    defaultModel: { providerId: "openai", model: "gpt-4o" },
    providers: [
      {
        providerId: "openai",
        label: "OpenAI",
        baseUrl: `http://127.0.0.1:${upstream.port}/openai/v1`,
        apiKey: CANARY_OLD,
        apiFormat: "openai",
        models: ["gpt-4o"],
        sharedModels: ["gpt-4o"],
      },
      {
        providerId: "anthropic",
        label: "Anthropic",
        baseUrl: `http://127.0.0.1:${upstream.port}/anthropic`,
        apiKey: CANARY_NEW,
        apiFormat: "anthropic",
        models: ["claude-sonnet-4"],
        sharedModels: ["claude-sonnet-4"],
      },
      {
        providerId: "dead",
        label: "Dead",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "",
        apiFormat: "openai",
        models: ["dead-1"],
        sharedModels: [],
      },
    ],
  });

  // Authorization checks: unauthenticated, usage key, non-operator.
  expect((await f.api(null, "GET", "/providers")).status).toBe(401);
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  expect((await f.api(usage.token, "GET", "/providers")).body.code).toBe("scope_required");
  expect((await f.api(usage.token, "POST", "/providers/openai/discover", {})).body.code).toBe("scope_required");
  const bobToken = await f.mcpToken(f.bob);
  expect((await f.api(bobToken, "GET", "/providers")).body.code).toBe("not_granted");
  expect((await f.api(bobToken, "POST", "/providers/openai/discover", {})).body.code).toBe("not_granted");

  const sdk = createAgentClient({ origin: f.parent.origin, token: f.token });
  const listed = await sdk.providers!();
  expect(listed).toEqual({
    revision: 3,
    defaultModel: { providerId: "openai", model: "gpt-4o" },
    providers: [
      {
        providerId: "openai",
        label: "OpenAI",
        baseUrl: `http://127.0.0.1:${upstream.port}/openai/v1`,
        apiFormat: "openai",
        apiKeyConfigured: true,
        models: ["gpt-4o"],
        sharedModels: ["gpt-4o"],
      },
      {
        providerId: "anthropic",
        label: "Anthropic",
        baseUrl: `http://127.0.0.1:${upstream.port}/anthropic`,
        apiFormat: "anthropic",
        apiKeyConfigured: true,
        models: ["claude-sonnet-4"],
        sharedModels: ["claude-sonnet-4"],
      },
      {
        providerId: "dead",
        label: "Dead",
        baseUrl: "http://127.0.0.1:9/v1",
        apiFormat: "openai",
        apiKeyConfigured: false,
        models: ["dead-1"],
        sharedModels: [],
      },
    ],
  });
  expect(JSON.stringify(listed)).not.toContain(CANARY_OLD);
  expect(JSON.stringify(listed)).not.toContain(CANARY_NEW);

  // Discover listed (OpenAI Bearer + Anthropic /models -> /v1/models fallback with x-api-key).
  const openaiDisc = await sdk.discoverProvider!("openai");
  expect(openaiDisc).toEqual({ status: "listed", models: ["gpt-4o", "gpt-4o-mini"] });
  expect(openaiAuthSeen).toBe(`Bearer ${CANARY_OLD}`);

  const anthropicDisc = await sdk.discoverProvider!("anthropic");
  expect(anthropicDisc).toEqual({ status: "listed", models: ["claude-sonnet-4"] });
  expect(anthropicKeySeen).toBe(CANARY_NEW);

  // Discover auth_required.
  mode = "auth";
  const authReq = await sdk.discoverProvider!("openai");
  expect(authReq).toEqual({ status: "auth_required", message: expect.any(String) });
  expect(JSON.stringify(authReq)).not.toContain(CANARY_OLD);

  // Discover unreachable (empty list + dead port + unknown provider).
  mode = "empty";
  expect(await sdk.discoverProvider!("openai")).toMatchObject({ status: "unreachable" });
  expect(await sdk.discoverProvider!("dead")).toMatchObject({ status: "unreachable" });
  const missing = await f.api(f.token, "POST", "/providers/nope/discover", {});
  expect([missing.status, missing.body.code]).toEqual([404, "not_found"]);
});

test("provider Changes (update_model_provider, rotate_model_provider_key, remove_model_provider) work end to end, enforce secrets & revisions, and change modelConfigDigest", async () => {
  const logs: string[] = [];
  const spies = (["log", "error", "warn", "info"] as const).map(name => spyOn(console, name).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(" ")); }));
  cleanups.push(() => { for (const spy of spies) spy.mockRestore(); });

  const f = await operatorSetup();
  const sdk = createAgentClient({ origin: f.parent.origin, token: f.token });
  const tools = await sdk.listChangeTools!();
  expect(tools.map(t => t.name)).toEqual(expect.arrayContaining([
    "add_model_provider",
    "update_model_provider",
    "rotate_model_provider_key",
    "remove_model_provider",
  ]));
  expect(tools.find(t => t.name === "rotate_model_provider_key")).toMatchObject({
    scope: "operator",
    tier: "confirm",
    fields: [{ name: "apiKey", secret: true }],
  });

  // 1. Add a keyless provider via update_model_provider (Ollama style), confirm & approve.
  const digest0 = modelConfigDigest(f.paths.root);
  const badSecretUpdate = await f.api(f.token, "POST", "/changes", {
    tool: "update_model_provider",
    args: { providerId: "ollama", label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", models: ["qwen2.5"], apiKey: CANARY_OLD },
  });
  expect([badSecretUpdate.status, badSecretUpdate.body.details]).toEqual([400, { toolCode: "secret_detected" }]);
  expect(badSecretUpdate.text).not.toContain(CANARY_OLD);

  const createOllama = await sdk.createChange!({
    tool: "update_model_provider",
    args: { providerId: "ollama", label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", models: ["qwen2.5", "llama3"] },
  });
  expect(createOllama.change).toMatchObject({ tool: "update_model_provider", tier: "confirm", state: "pending", fields: [] });
  const appliedOllama = await sdk.decideChange!(createOllama.change.changeId, { decision: "approve", digest: createOllama.change.digest });
  expect(appliedOllama.state).toBe("applied");

  const digest1 = modelConfigDigest(f.paths.root);
  expect(digest1).not.toBe(digest0);

  const afterOllama = await sdk.providers!();
  expect(afterOllama.defaultModel).toEqual({ providerId: "ollama", model: "qwen2.5" });
  expect(afterOllama.providers).toEqual([{
    providerId: "ollama",
    label: "Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    apiFormat: "openai",
    apiKeyConfigured: false,
    models: ["qwen2.5", "llama3"],
    sharedModels: ["qwen2.5", "llama3"],
  }]);

  // 2. Rotate key via rotate_model_provider_key -> stale revision check -> approve with CANARY_OLD.
  const staleRotate = await f.api(f.token, "POST", "/changes", {
    tool: "rotate_model_provider_key",
    args: { providerId: "ollama", revision: 999 },
  });
  expect([staleRotate.status, staleRotate.body.code]).toEqual([409, "revision_conflict"]);

  const secretRotate = await f.api(f.token, "POST", "/changes", {
    tool: "rotate_model_provider_key",
    args: { providerId: "ollama", apiKey: CANARY_OLD },
  });
  expect([secretRotate.status, secretRotate.body.details]).toEqual([400, { toolCode: "secret_detected" }]);
  expect(secretRotate.text).not.toContain(CANARY_OLD);

  const rotate1 = await sdk.createChange!({
    tool: "rotate_model_provider_key",
    args: { providerId: "ollama", revision: afterOllama.revision },
  });
  expect(rotate1.change).toMatchObject({
    tool: "rotate_model_provider_key",
    tier: "confirm",
    state: "pending",
    fields: [{ name: "apiKey", secret: true }],
  });
  const rotated1 = await sdk.decideChange!(rotate1.change.changeId, {
    decision: "approve",
    digest: rotate1.change.digest,
    fields: { apiKey: CANARY_OLD },
  });
  expect(rotated1.state).toBe("applied");
  expect(readProvisionsRoot(f.paths.root).providers.find(p => p.providerId === "ollama")?.apiKey).toBe(CANARY_OLD);

  // 3. Non-secret update preserves existing API key, updates sharedModels/models/label, and updates modelConfigDigest.
  const digest2 = modelConfigDigest(f.paths.root);
  const rev2 = (await sdk.providers!()).revision;
  const edit1 = await sdk.createChange!({
    tool: "update_model_provider",
    args: { providerId: "ollama", label: "Ollama Local", models: ["qwen2.5", "qwen3"], sharedModels: ["qwen2.5"], revision: rev2 },
  });
  await sdk.decideChange!(edit1.change.changeId, { decision: "approve", digest: edit1.change.digest });
  const digest3 = modelConfigDigest(f.paths.root);
  expect(digest3).not.toBe(digest2);
  const savedAfterEdit = readProvisionsRoot(f.paths.root).providers.find(p => p.providerId === "ollama")!;
  expect(savedAfterEdit.apiKey).toBe(CANARY_OLD);
  expect(savedAfterEdit.label).toBe("Ollama Local");
  expect(savedAfterEdit.models).toEqual(["qwen2.5", "qwen3"]);
  expect(savedAfterEdit.sharedModels).toEqual(["qwen2.5"]);

  // 4. Rotate key again to CANARY_NEW and ensure CANARY values never leak anywhere.
  const rev3 = (await sdk.providers!()).revision;
  const rotate2 = await sdk.createChange!({ tool: "rotate_model_provider_key", args: { providerId: "ollama", revision: rev3 } });
  await sdk.decideChange!(rotate2.change.changeId, { decision: "approve", digest: rotate2.change.digest, fields: { apiKey: CANARY_NEW } });
  expect(readProvisionsRoot(f.paths.root).providers.find(p => p.providerId === "ollama")?.apiKey).toBe(CANARY_NEW);

  // 5. Remove provider via remove_model_provider -> clears defaultModel and updates modelConfigDigest.
  const rev4 = (await sdk.providers!()).revision;
  const removePending = await sdk.createChange!({ tool: "remove_model_provider", args: { providerId: "ollama", revision: rev4 } });
  expect(removePending.change.items.some(item => item.key === "defaultModel")).toBe(true);
  const removed = await sdk.decideChange!(removePending.change.changeId, { decision: "approve", digest: removePending.change.digest });
  expect(removed.state).toBe("applied");

  const finalProviders = await sdk.providers!();
  expect(finalProviders.providers).toEqual([]);
  expect(finalProviders.defaultModel).toBeNull();
  expect(modelConfigDigest(f.paths.root)).not.toBe(digest3);

  const leakSurface = [
    JSON.stringify(await sdk.listChanges!()),
    logs.join("\n"),
    JSON.stringify(finalProviders),
  ].join("\n");
  expect(leakSurface).not.toContain(CANARY_OLD);
  expect(leakSurface).not.toContain(CANARY_NEW);
  expect(readFileSync(join(f.paths.root, "provisions.json"), "utf8")).not.toContain(CANARY_NEW);
});

test("personal-mode widening Change works directly through Agent API owner door without consoleOnly refusal", async () => {
  const f = await operatorSetup();
  const sdk = createAgentClient({ origin: f.parent.origin, token: f.token });
  const agent = (await sdk.agents()).find(a => a.agentId === f.agent.agentId)!;
  const proposed = await sdk.createChange!({
    tool: "publish_agent",
    args: { ref: `${agent.ownerAccountId}/${agent.agentId}`, expectedRevision: agent.revision, audience: "public" },
  });
  expect(proposed.change.state).toBe("pending");
  const applied = await sdk.decideChange!(proposed.change.changeId, { decision: "approve", digest: proposed.change.digest });
  expect(applied.state).toBe("applied");
  const updated = (await sdk.agents()).find(a => a.agentId === f.agent.agentId)!;
  expect(updated.entry).toBeDefined();
});
