import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAssistantCompletion, AgentAssistantPort } from "../src/admin/agent-assistant-port.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";

const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});

async function setup(options: { port?: AgentAssistantPort | null; modelId?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-agent-assistant-msg-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const calls: AgentAssistantCompletion[] = [];
  const port: AgentAssistantPort = options.port === undefined
    ? { complete: async input => { calls.push(input); return JSON.stringify({ reply: "拟好了", patch: { instructions: "v2", knowloomKbs: ["kb1"] }, rationale: "r" }); } }
    : options.port as AgentAssistantPort;
  const server = await startAdminConsole({
    paths, hostname: "127.0.0.1", port: 0, token: "test-console-token",
    agentAssistant: options.port === null ? null : port,
    runtimeConfig: async () => ({ config: { providers: {}, catalog: { "fixture:a": { label: "Fixture A" }, "fixture:b": {} } } }),
  });
  stops.push(server.stop);
  const headers = { authorization: "Bearer test-console-token", origin: server.origin, "content-type": "application/json" };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${server.origin}/api/admin/v1/agents${path}`, {
      method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const created = await call("POST", "", { displayName: "Assist", modelId: options.modelId ?? "fixture:a", instructions: "v1", capabilityPacks: ["assistant"] });
  expect(created.status).toBe(201);
  return { call, calls, agent: created.body as { agentId: string; revision: number; a2aCardUrl: string } };
}

test("message: returns reply and a classified proposal without writing", async () => {
  const { call, calls, agent } = await setup();
  const result = await call("POST", `/${agent.agentId}/assistant/message`, {
    expectedRevision: agent.revision, messages: [{ role: "user", text: "hi" }], message: "加知识库并改指令",
  });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ reply: "拟好了", revision: agent.revision });
  expect(result.body.proposal.patch).toEqual({ instructions: "v2", knowloomKbs: ["kb1"] });
  expect(result.body.proposal.confirmKeys).toEqual(["knowloomKbs+:kb1"]);
  expect(result.body.proposal.items.map((item: any) => item.key)).toEqual(["instructions", "knowloomKbs+:kb1"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ modelId: "fixture:a", agentId: agent.agentId, agentRevision: agent.revision });
  expect(JSON.parse(calls[0]!.message).message).toBe("加知识库并改指令");
  const after = await call("GET", `/${agent.agentId}/revisions`);
  expect(after.body.revisions).toHaveLength(1);
});

test("message: non-JSON model output degrades to a 200 reply", async () => {
  const { call, agent } = await setup({ port: { complete: async () => "sorry, no json" } });
  const result = await call("POST", `/${agent.agentId}/assistant/message`, { expectedRevision: agent.revision, messages: [], message: "x" });
  expect(result.status).toBe(200);
  expect(result.body).toEqual({ reply: "没能生成有效的修改建议，请换个说法再试。", revision: agent.revision });
});

test("message: no port is 503 assistant_unavailable", async () => {
  const { call, agent } = await setup({ port: null });
  const result = await call("POST", `/${agent.agentId}/assistant/message`, { expectedRevision: agent.revision, messages: [], message: "x" });
  expect(result.status).toBe(503);
  expect(result.body.code).toBe("assistant_unavailable");
});

test("message: stale revision is 409 revision_conflict", async () => {
  const { call, calls, agent } = await setup();
  const result = await call("POST", `/${agent.agentId}/assistant/message`, { expectedRevision: agent.revision + 5, messages: [], message: "x" });
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ code: "revision_conflict", currentRevision: agent.revision });
  expect(calls).toHaveLength(0);
});

test("message: a model outside the catalog is 422 and the port is never called", async () => {
  const { call, calls, agent } = await setup({ modelId: "private:route" });
  const result = await call("POST", `/${agent.agentId}/assistant/message`, { expectedRevision: agent.revision, messages: [], message: "x" });
  expect(result.status).toBe(422);
  expect(result.body.code).toBe("assistant_model_unavailable");
  expect(calls).toHaveLength(0);
});

test("message: a failing model call is 502 without leaking the error", async () => {
  const { call, agent } = await setup({ port: { complete: async () => { throw new Error("https://secret.internal/boom"); } } });
  const result = await call("POST", `/${agent.agentId}/assistant/message`, { expectedRevision: agent.revision, messages: [], message: "x" });
  expect(result.status).toBe(502);
  expect(result.body.code).toBe("assistant_failed");
  expect(JSON.stringify(result.body)).not.toContain("secret.internal");
});

test("message: bounds are enforced as 400", async () => {
  const { call, agent } = await setup();
  const url = `/${agent.agentId}/assistant/message`;
  const base = { expectedRevision: agent.revision, messages: [], message: "x" };
  const turns = (count: number) => Array.from({ length: count }, () => ({ role: "user", text: "t" }));
  expect((await call("POST", url, { ...base, message: "" })).status).toBe(400);
  expect((await call("POST", url, { ...base, message: "y".repeat(8_001) })).status).toBe(400);
  expect((await call("POST", url, { ...base, messages: turns(13) })).status).toBe(400);
  expect((await call("POST", url, { ...base, messages: [{ role: "user", text: "z".repeat(8_001) }] })).status).toBe(400);
  expect((await call("POST", url, { ...base, messages: [{ role: "system", text: "t" }] })).status).toBe(400);
  expect((await call("POST", url, { ...base, extra: 1 })).status).toBe(400);
  expect((await call("POST", url, { ...base, messages: turns(12) })).status).toBe(200);
});
