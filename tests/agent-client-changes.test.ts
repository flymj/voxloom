// SDK 1.4.1: Changes and host approvals (Agent API revision 4) against a fake fetch, pinned to the generated contract.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AgentApiError, createAgentClient, supportsChanges, supportsHostApprovals, supportsManagement, type ChangeInfo, type Meta, type RunArtifact } from "../sdk/agent-client/src/index.ts";
import { AGENT_API_CHANGES } from "../src/agents/api/contract.ts";

const contract = JSON.parse(readFileSync(join(resolve(import.meta.dir, ".."), "docs/contracts/voxloom-agent-api.v1.json"), "utf8"));
const change: ChangeInfo = { changeId: "c1", origin: "app", tool: "update_agent", summary: "s", items: [], fields: [], tier: "confirm", state: "pending", digest: "d".repeat(64), createdAt: 1, expiresAt: 2, undoable: false, undoneAt: null, outcome: null };

function client(reply: (url: URL, init: RequestInit) => Response) {
  const seen: Array<{ method: string; path: string; body: unknown; auth: string | null }> = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    seen.push({ method: init.method ?? "GET", path: url.pathname + url.search, body: init.body === undefined ? undefined : JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") });
    return reply(url, init);
  }) as unknown as typeof fetch;
  return { seen, api: createAgentClient({ origin: "http://h:1", token: "vlu_tok", fetch: fetchImpl }) };
}

test("create, list, get, decide and undo call the contract routes with the documented bodies", async () => {
  const { api, seen } = client(() => Response.json({ change, changes: [change], result: { revision: 2 }, agentRevision: 3 }));
  expect(await api.createChange!({ tool: "update_agent", args: { ref: "o/a" } })).toMatchObject({ change, result: { revision: 2 } });
  expect(await api.createChange!({ tool: "remove_mcp_server" }).then(() => seen[1]!.body)).toEqual({ tool: "remove_mcp_server", args: {} });
  expect(await api.listChanges!({ state: "pending", limit: 5 })).toEqual([change]);
  expect(await api.listChanges!()).toEqual([change]);
  expect(await api.getChange!("c/1")).toEqual(change);
  expect(await api.decideChange!("c1", { decision: "approve", digest: change.digest })).toEqual(change);
  expect(await api.undoChange!("c1")).toMatchObject({ change, agentRevision: 3 });
  expect(seen.map(call => `${call.method} ${call.path}`)).toEqual([
    "POST /api/agent/v1/changes", "POST /api/agent/v1/changes", "GET /api/agent/v1/changes?state=pending&limit=5", "GET /api/agent/v1/changes",
    "GET /api/agent/v1/changes/c%2F1", "POST /api/agent/v1/changes/c1", "POST /api/agent/v1/changes/c1/undo",
  ]);
  expect(seen[5]!.body).toEqual({ decision: "approve", digest: change.digest });
  expect(seen[6]!.body).toBeUndefined();
  expect(new Set(seen.map(call => call.auth))).toEqual(new Set(["Bearer vlu_tok"]));
  // Every path the SDK used is a route of the contract.
  const routes = new Set(contract.routes.map((route: { method: string; path: string }) => `${route.method} ${route.path}`));
  for (const route of ["POST /changes", "GET /changes", "GET /changes/:id", "POST /changes/:id", "POST /changes/:id/undo"]) expect(routes.has(route)).toBe(true);
});

test("server refusals surface as AgentApiError with the contract code", async () => {
  const { api } = client(() => Response.json({ code: "confirmation_mismatch", message: "digest does not match" }, { status: 409 }));
  const error = await api.decideChange!("c1", { decision: "approve", digest: "x" }).catch(e => e);
  expect(error).toBeInstanceOf(AgentApiError);
  expect([error.code, error.status]).toEqual(["confirmation_mismatch", 409]);
});

test("capability helpers read the capabilities, never the revision alone", () => {
  const meta = (capabilities: Record<string, unknown>, revision = 4): Meta => ({ product: "voxloom", version: "x", api: { agent: { major: 1, revision } }, capabilities });
  expect(supportsChanges(meta({ changes: true }))).toBe(true);
  expect(supportsChanges(meta({}))).toBe(false);
  expect(supportsChanges(meta({}, 9))).toBe(false); // A later revision without the capability still does not support Changes.
  expect(supportsHostApprovals(meta({ hostApprovals: true }))).toBe(true);
  expect(supportsHostApprovals(meta({ management: true }))).toBe(false);
  expect(supportsManagement(meta({ management: true }))).toBe(true);
});

test("the contract's Change vocabulary matches the server constants and the SDK type", () => {
  expect(contract.capabilities).toMatchObject({ changes: true, hostApprovals: true });
  expect(contract.changes.states).toEqual([...AGENT_API_CHANGES.states]);
  expect(contract.changes.keys).toEqual(Object.keys(change).sort());
  expect(contract.changes.decideFields).toEqual(["decision", "digest", "fields", "placement"]);
  expect(contract.runViewOptionalKeys).toContain("changes");
});

test("getRun preserves Changes when the response also carries published artifacts", async () => {
  const artifact: RunArtifact = {
    artifactId: "a1", revisionId: "ar1", name: "report.md", mediaType: "text/markdown",
    sizeBytes: 3, sha256: "a".repeat(64), kind: "file", createdAt: 1,
  };
  const { api } = client(() => Response.json({ run: { taskId: "r1", changes: [change], artifacts: [artifact] } }));
  const run = await api.getRun("r1");
  expect(run.changes).toEqual([change]);
  expect(run.artifacts).toEqual([artifact]);
});
