// SDK 1.3.0 bundle surface against a fake fetch: URLs, query encoding, raw bodies, headers, errors, capability check.
import { expect, test } from "bun:test";
import { AgentApiError, BUNDLE_MEDIA_TYPE, createAgentClient, supportsBundles } from "../sdk/agent-client/src/index.ts";

function client(handler: (url: string, init: RequestInit) => Response) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return handler(url, init); }) as unknown as typeof fetch;
  return { seen, api: createAgentClient({ origin: "http://h:1/", token: "vlu_tok", fetch: fetchImpl }) };
}

test("exportBundle asks for the modes, returns the bytes and the headers", async () => {
  const { seen, api } = client(() => new Response(new Uint8Array([1, 2, 3]), { headers: { "x-voxloom-bundle-id": "id1", "x-voxloom-bundle-sha256": "ab".repeat(32), "content-disposition": 'attachment; filename="helper.vxagent"' } }));
  const out = await api.exportBundle!({ ownerAccountId: "o 1", agentId: "a/1" }, { memory: "agent+person", knowledge: "describe" });
  expect(seen[0]!.url).toBe("http://h:1/api/agent/v1/agents/o%201/a%2F1/bundle?memory=agent%2Bperson&knowledge=describe");
  expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer vlu_tok");
  expect([...out.bytes]).toEqual([1, 2, 3]);
  expect(out).toMatchObject({ bundleId: "id1", sha256: "ab".repeat(32), filename: "helper.vxagent" });
  const plain = client(() => new Response(new Uint8Array(1), { headers: { "x-voxloom-bundle-id": "i", "x-voxloom-bundle-sha256": "s" } }));
  await plain.api.exportBundle!({ ownerAccountId: "o", agentId: "a" });
  expect(plain.seen[0]!.url).toBe("http://h:1/api/agent/v1/agents/o/a/bundle");
  const bad = client(() => new Response(new Uint8Array(1)));
  await expect(bad.api.exportBundle!({ ownerAccountId: "o", agentId: "a" })).rejects.toMatchObject({ code: "internal_error" });
});

test("previewBundle and importBundle send the raw bytes with the bundle media type and the options as query", async () => {
  const plan = { agent: { displayName: "x" }, confirm: "c".repeat(64) };
  const { seen, api } = client(url => url.includes("/preview") ? Response.json({ plan }) : Response.json({ imported: { agent: { ref: "o/a" } } }, { status: 201 }));
  const bytes = new Uint8Array([9, 8, 7]);
  expect(await api.previewBundle!(bytes, { model: "m:1", knowledge: { 0: "kb_a", 2: "p:k/kb_b" } })).toEqual(plan as never);
  expect(seen[0]!.url).toBe("http://h:1/api/agent/v1/bundles/preview?model=m%3A1&kb.0=kb_a&kb.2=p%3Ak%2Fkb_b");
  expect(seen[0]!.init).toMatchObject({ method: "POST" });
  expect((seen[0]!.init.headers as Record<string, string>)["content-type"]).toBe(BUNDLE_MEDIA_TYPE);
  expect([...(seen[0]!.init.body as Uint8Array)]).toEqual([9, 8, 7]);
  expect((await api.importBundle!(bytes, { confirm: "c".repeat(64) })).agent.ref).toBe("o/a");
  expect(seen[1]!.url).toBe(`http://h:1/api/agent/v1/bundles/import?confirm=${"c".repeat(64)}`);
});

test("server verdicts become AgentApiError with their code", async () => {
  const { api } = client(() => Response.json({ code: "confirmation_mismatch", message: "changed" }, { status: 409 }));
  const error = await api.importBundle!(new Uint8Array(1), { confirm: "x" }).catch(e => e);
  expect(error).toBeInstanceOf(AgentApiError);
  expect(error).toMatchObject({ code: "confirmation_mismatch", status: 409 });
  const scope = await client(() => Response.json({ code: "scope_required", message: "m" }, { status: 403 })).api.previewBundle!(new Uint8Array(1)).catch(e => e);
  expect(scope.code).toBe("scope_required");
});

test("supportsBundles reads the capability or the revision", () => {
  const meta = (revision: number, capabilities: Record<string, unknown> = {}) => ({ product: "voxloom", version: "x", api: { agent: { major: 1, revision } }, capabilities }) as never;
  expect(supportsBundles(meta(3))).toBe(true);
  expect(supportsBundles(meta(2, { bundles: true }))).toBe(true);
  expect(supportsBundles(meta(2))).toBe(false);
});
