// Group chat G3: the owner-door routes for group memory (src/agents/api/memory-http.ts): scope, ownership, framing, bodies and the mapping of
// the memory service's refusals onto the closed error set. The happy paths run through a real engine in groups-memory-e2e.test.ts.
import { expect, test } from "bun:test";
import { AgentApiError } from "../src/agents/api/contract.ts";
import { handleMemoryRoute, isMemoryRoute, type MemoryRouteContext } from "../src/agents/api/memory-http.ts";
import { PersonalMemoryError, type PersonalMemoryService } from "../src/knowledge/personal-memory-service.ts";

const OWNER = "owner-1";
const calls: Array<[string, ...unknown[]]> = [];
const fake = {
  dreamReport: (scope: unknown) => { calls.push(["dreamReport", scope]); return { night: null, groups: null }; },
  dreamDecide: (scope: unknown, input: unknown) => { calls.push(["dreamDecide", scope, input]); return { reportId: "r", results: [], groups: [] }; },
  groupMemorySettings: (_scope: unknown, groupId: string, patch?: unknown) => { calls.push(["settings", groupId, patch]); if (groupId === "missing") throw new PersonalMemoryError("not_found", "nope"); return { groupId, promote: "ask", onLeave: "archive_30d", lastPassAt: 0 }; },
  forgetGroup: (_scope: unknown, groupId: string, also: boolean) => { calls.push(["forget", groupId, also]); return { notebook: true, candidates: 0, promoted: 0 }; },
  setShareable: (_scope: unknown, id: string, value: unknown) => { calls.push(["shareable", id, value]); if (value === "bad") throw new PersonalMemoryError("invalid_arguments", "shareable is invalid"); return { candidateId: id, shareable: value }; },
} as unknown as PersonalMemoryService;

function ctx(method: string, path: string, body?: unknown, over: Partial<MemoryRouteContext> = {}): MemoryRouteContext {
  const request = new Request(`http://x/api/agent/v1${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return {
    request, rest: path.split("/").filter(Boolean), accountId: OWNER, management: true, owns: id => id === "agent-1", memory: fake,
    body: async allowed => { const parsed = body as Record<string, unknown>; for (const key of Object.keys(parsed)) if (!allowed.includes(key)) throw new AgentApiError("invalid_request", `unknown field ${key}`); return parsed; },
    ...over,
  };
}
const refusal = async (work: Promise<Response>): Promise<{ code: string; toolCode?: string | undefined }> => { try { await work; } catch (error) { if (error instanceof AgentApiError) return { code: error.code, toolCode: error.toolCode }; throw error; } throw new Error("expected a refusal"); };
const base = `/agents/${OWNER}/agent-1`;

test("which paths are memory routes", () => {
  for (const path of [`${base}/dream-report`, `${base}/dream-report/decisions`, `${base}/groups/g1/memory`, `${base}/groups/g1/forget`, `${base}/memories/m1/shareable`]) expect(isMemoryRoute(path.split("/").filter(Boolean))).toBe(true);
  for (const path of [`${base}/exchanges`, `${base}/bundle`, `${base}/a2a-invite`, `${base}/groups/g1/other`, "/agents", `${base}/dream-report/x/y`]) expect(isMemoryRoute(path.split("/").filter(Boolean))).toBe(false);
});

test("the happy paths reach the memory service with the caller's own scope", async () => {
  calls.length = 0;
  expect((await (await handleMemoryRoute(ctx("GET", `${base}/dream-report`))).json())).toEqual({ report: { night: null, groups: null } });
  const decided = await handleMemoryRoute(ctx("POST", `${base}/dream-report/decisions`, { reportId: "r", decisions: [{ candidateId: "c", decision: "approve" }], groupPolicy: "never", groupId: "g1" }));
  expect(decided.status).toBe(200);
  expect((await (await handleMemoryRoute(ctx("PUT", `${base}/groups/g1/memory`, { promote: "auto", onLeave: "purge" }))).json())).toMatchObject({ settings: { groupId: "g1" } });
  expect((await (await handleMemoryRoute(ctx("POST", `${base}/groups/g1/forget`, { alsoPromoted: true }))).json())).toEqual({ forgotten: { notebook: true, candidates: 0, promoted: 0 } });
  expect((await (await handleMemoryRoute(ctx("PUT", `${base}/memories/m1/shareable`, { shareable: null }))).json())).toEqual({ candidateId: "m1", shareable: null });
  expect(calls.map(c => c[0])).toEqual(["dreamReport", "dreamDecide", "settings", "forget", "shareable"]);
  expect(calls[0]![1]).toEqual({ accountId: OWNER, agentId: "agent-1" });
  expect(calls[1]![2]).toEqual({ reportId: "r", decisions: [{ candidateId: "c", decision: "approve" }], groupPolicy: "never", groupId: "g1" });
  expect(calls[2]).toEqual(["settings", "g1", { promote: "auto", onLeave: "purge" }]);
});

test("scope, ownership and framing: usage credentials, other owners, other Agents, wrong methods and bad bodies are refused with closed codes", async () => {
  expect(await refusal(handleMemoryRoute(ctx("GET", `${base}/dream-report`, undefined, { management: false })))).toEqual({ code: "scope_required", toolCode: undefined });
  expect((await refusal(handleMemoryRoute(ctx("GET", `/agents/someone-else/agent-1/dream-report`)))).code).toBe("not_found");
  expect((await refusal(handleMemoryRoute(ctx("GET", `/agents/${OWNER}/agent-9/dream-report`)))).code).toBe("not_found");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/dream-report`, {})))).code).toBe("method_not_allowed");
  expect((await refusal(handleMemoryRoute(ctx("GET", `${base}/dream-report/decisions`)))).code).toBe("method_not_allowed");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/dream-report/decisions`, { reportId: "r", decisions: [{ candidateId: "c", decision: "maybe" }] })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/dream-report/decisions`, { reportId: "r", decisions: [], groupPolicy: "always" })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/dream-report/decisions`, { reportId: "r", decisions: [], extra: 1 })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("PUT", `${base}/groups/g1/memory`, { promote: "sometimes" })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("PUT", `${base}/groups/g1/memory`, { onLeave: "later" })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/groups/g1/forget`, { alsoPromoted: "yes" })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("PUT", `${base}/memories/m1/shareable`, {})))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("GET", `${base}/dream-report`, undefined, { memory: null })))).code).toBe("unavailable");
});

test("the memory service's refusals keep their own code as details.toolCode on the closed set", async () => {
  expect(await refusal(handleMemoryRoute(ctx("GET", `${base}/groups/missing/memory`)))).toEqual({ code: "not_found", toolCode: "not_found" });
  expect(await refusal(handleMemoryRoute(ctx("PUT", `${base}/memories/m1/shareable`, { shareable: "bad" })))).toEqual({ code: "invalid_request", toolCode: "invalid_arguments" });
});
