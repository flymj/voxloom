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
  dreamNow: (scope: unknown) => { calls.push(["dreamNow", scope]); return { state: "started", day: "2026-12-15", used: 1, limit: 2 }; },
  dreamDecide: (scope: unknown, input: unknown) => { calls.push(["dreamDecide", scope, input]); return { reportId: "r", results: [], groups: [] }; },
  groupMemorySettings: (_scope: unknown, groupId: string, patch?: unknown) => { calls.push(["settings", groupId, patch]); if (groupId === "missing") throw new PersonalMemoryError("not_found", "nope"); return { groupId, promote: "ask", onLeave: "archive_30d", lastPassAt: 0 }; },
  forgetGroup: (_scope: unknown, groupId: string, also: boolean) => { calls.push(["forget", groupId, also]); return { notebook: true, candidates: 0, promoted: 0 }; },
  setShareable: (_scope: unknown, id: string, value: unknown) => { calls.push(["shareable", id, value]); if (value === "bad") throw new PersonalMemoryError("invalid_arguments", "shareable is invalid"); return { candidateId: id, shareable: value }; },
  listDetails: (scope: { layer?: string }, input: unknown) => { calls.push(["listDetails", scope, input]); return { entries: [{ candidateId: scope.layer === "person" ? "p1" : "a1", shortCode: "ABC123", title: "t", excerpt: "e", content: "full", kind: "preference", tier: "confirmed", use: "profile", status: "active", origin: "explicit_remember", createdAt: 1, expiresAt: null, revision: 1, validUntil: null, usage: { confirmed: 0, used: 0, corrected: 0, ignored: 0 }, expired: false }], forgetEpoch: scope.layer === "person" ? 2 : 3 }; },
  remember: (scope: unknown, input: unknown) => { calls.push(["remember", scope, input]); return { kind: "entry", title: "t", candidateId: "n1", shortCode: "NEW123", revision: 1, status: "active", use: "profile", forgetEpoch: 3 }; },
  edit: (scope: unknown, id: string, input: unknown) => { calls.push(["edit", scope, id, input]); return { candidateId: id, shortCode: "ABC123", revision: 2, status: "active", use: "profile", forgetEpoch: 3 }; },
  confirm: (scope: unknown, id: string, input: unknown) => { calls.push(["confirm", scope, id, input]); return { candidateId: id, shortCode: "ABC123", revision: 2, status: "active", use: "profile", forgetEpoch: 3 }; },
  forget: (scope: unknown, id: string, expectedRevision?: number) => { calls.push(["forgetEntry", scope, id, expectedRevision]); return { candidateId: id, forgetEpoch: 4, forgotten: 1 }; },
} as unknown as PersonalMemoryService;

function ctx(method: string, path: string, body?: unknown, over: Partial<MemoryRouteContext> = {}): MemoryRouteContext {
  const url = new URL(`http://x/api/agent/v1${path}`);
  const request = new Request(url.href, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
  return {
    request, rest: url.pathname.slice("/api/agent/v1".length).split("/").filter(Boolean), accountId: OWNER, management: true, owns: id => id === "agent-1", memory: fake,
    body: async allowed => { const parsed = body as Record<string, unknown>; for (const key of Object.keys(parsed)) if (!allowed.includes(key)) throw new AgentApiError("invalid_request", `unknown field ${key}`); return parsed; },
    ...over,
  };
}
const refusal = async (work: Promise<Response>): Promise<{ code: string; toolCode?: string | undefined }> => { try { await work; } catch (error) { if (error instanceof AgentApiError) return { code: error.code, toolCode: error.toolCode }; throw error; } throw new Error("expected a refusal"); };
const base = `/agents/${OWNER}/agent-1`;

test("which paths are memory routes", () => {
  for (const path of [`${base}/dream-report`, `${base}/dream-report/decisions`, `${base}/dream`, `${base}/groups/g1/memory`, `${base}/groups/g1/forget`, `${base}/memories`, `${base}/memories/m1`, `${base}/memories/m1/confirm`, `${base}/memories/m1/shareable`]) expect(isMemoryRoute(path.split("/").filter(Boolean))).toBe(true);
  for (const path of [`${base}/exchanges`, `${base}/bundle`, `${base}/a2a-invite`, `${base}/groups/g1/other`, "/agents", `${base}/dream-report/x/y`, `${base}/memories/m1/other`]) expect(isMemoryRoute(path.split("/").filter(Boolean))).toBe(false);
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

test("personal memory CRUD routes: list, remember, edit, confirm and forget validate inputs and delegate cleanly", async () => {
  calls.length = 0;
  const listed = await (await handleMemoryRoute(ctx("GET", `${base}/memories`))).json() as Record<string, unknown>;
  expect(listed).toMatchObject({ forgetEpoch: 3, personForgetEpoch: 2 });
  expect((listed.agent as Array<{ candidateId: string }>)[0]!.candidateId).toBe("a1");
  expect((listed.person as Array<{ candidateId: string }>)[0]!.candidateId).toBe("p1");

  const created = await handleMemoryRoute(ctx("POST", `${base}/memories`, { text: "请叫我小罗", scope: "person" }));
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ remembered: { candidateId: "n1" } });

  const edited = await (await handleMemoryRoute(ctx("PUT", `${base}/memories/a1`, { content: "新内容", expectedRevision: 1 }))).json();
  expect(edited).toMatchObject({ memory: { candidateId: "a1", revision: 2 } });

  const confirmed = await (await handleMemoryRoute(ctx("POST", `${base}/memories/a1/confirm`, { use: "profile", expectedRevision: 2 }))).json();
  expect(confirmed).toMatchObject({ memory: { candidateId: "a1", revision: 2 } });

  const deleted = await (await handleMemoryRoute(ctx("DELETE", `${base}/memories/a1?expectedRevision=2`))).json();
  expect(deleted).toEqual({ forgotten: { candidateId: "a1", forgetEpoch: 4, forgotten: 1 } });

  const dreamed = await (await handleMemoryRoute(ctx("POST", `${base}/dream`))).json();
  expect(dreamed).toEqual({ dream: { state: "started", day: "2026-12-15", used: 1, limit: 2 } });

  expect(calls.map(c => c[0])).toEqual(["listDetails", "listDetails", "remember", "edit", "confirm", "forgetEntry", "dreamNow"]);
  expect(calls[5]).toEqual(["forgetEntry", { accountId: OWNER, agentId: "agent-1" }, "a1", 2]);

  // Refusals on bad methods / query / body
  expect((await refusal(handleMemoryRoute(ctx("DELETE", `${base}/memories`)))).code).toBe("method_not_allowed");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/memories`, { text: "   " })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/memories`, { text: "ok", scope: "group" })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("PUT", `${base}/memories/a1`, { content: "" })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("POST", `${base}/memories/a1/confirm`, { use: "other" })))).code).toBe("invalid_request");
  expect((await refusal(handleMemoryRoute(ctx("DELETE", `${base}/memories/a1?expectedRevision=abc`)))).code).toBe("invalid_request");
});
