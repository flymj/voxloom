import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { writeSharedProvisionsRoot, type SharedKnowledgeProvision } from "../src/config/provisions.ts";
import { answerFromBoundKnowloomKbs } from "../src/knowledge/kb-answers.ts";
import type { FetchLike } from "../src/knowledge/knowloom-bridge.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("generic QA uses only current host p entitlements and denies legacy, revoked and replaced sources", async () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-kb-answer-authority-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const cached: SharedKnowledgeProvision = {
    knowledgeId: "platform", label: "Platform", url: "http://127.0.0.1:49153/mcp/", token: "p".repeat(40), kbIds: ["manual"],
  };
  writeSharedProvisionsRoot(root, { schemaVersion: 1, revision: 1, providers: [], channels: [], knowledge: [cached] });
  const credentials = CredentialStore.open(paths.credentialsFile);
  const calls: Array<{ authorization: string; kb: string }> = [];
  let entitlements: SharedKnowledgeProvision[] = [cached];
  let revokeOnInitialize = false;
  const fetchFn: FetchLike = async (_url, init) => {
    const payload = JSON.parse(init.body) as { id?: number; method: string; params?: { arguments: Record<string, unknown> } };
    const json = (result: unknown, status = 200) => ({
      ok: status < 400, status,
      headers: { get: (name: string) => name.toLowerCase() === "content-type" ? "application/json" : name.toLowerCase() === "mcp-session-id" ? "session" : null },
      text: async () => status === 202 ? "" : JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }),
    });
    if (payload.method === "initialize") {
      if (revokeOnInitialize) entitlements = [];
      return json({ protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "knowloom", version: "1" } });
    }
    if (payload.id === undefined) return json(null, 202);
    calls.push({ authorization: String(init.headers.authorization ?? init.headers.Authorization), kb: String(payload.params!.arguments.kb) });
    return json({ content: [{ type: "text", text: "authorized answer" }], isError: false });
  };
  const ctx = { paths, credentials, fetchFn };
  const ref = "p:platform/manual";

  expect(await answerFromBoundKnowloomKbs(ctx, [ref], "question")).toEqual({ answers: [], failed: [], unresolved: [ref] });
  expect(calls).toEqual([]);

  const hosted = { ...ctx, entitlements: () => entitlements };
  const allowed = await answerFromBoundKnowloomKbs(hosted, [ref], "question");
  expect(allowed.answers).toEqual([{ ref, text: "authorized answer" }]);
  expect(allowed.unresolved).toEqual([]);
  expect(calls).toEqual([{ authorization: `Bearer ${cached.token}`, kb: "manual" }]);

  entitlements = [];
  expect(await answerFromBoundKnowloomKbs(hosted, [ref], "question")).toEqual({ answers: [], failed: [], unresolved: [ref] });
  entitlements = [{ ...cached, kbIds: ["replacement"] }];
  expect(await answerFromBoundKnowloomKbs(hosted, [ref], "question")).toEqual({ answers: [], failed: [], unresolved: [ref] });
  expect(calls).toHaveLength(1);

  // Revocation after the initial source resolution but during the MCP handshake
  // must still stop the protected query itself.
  entitlements = [cached];
  revokeOnInitialize = true;
  expect(await answerFromBoundKnowloomKbs(hosted, [ref], "question")).toEqual({ answers: [], failed: [ref], unresolved: [] });
  expect(calls).toHaveLength(1);
});
