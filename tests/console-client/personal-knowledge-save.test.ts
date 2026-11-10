import { expect, test } from "bun:test";
import { agentDraft, emptyAgentDraft, parseAgent, saveAgent, type AgentRecord } from "../../src/admin/console/client/features/agents/model.ts";
import type { ApiOptions } from "../../src/admin/console/client/core/api.ts";

function record(patch: Partial<AgentRecord> = {}): AgentRecord {
  return parseAgent({
    ...emptyAgentDraft(),
    agentId: "agent-personal",
    displayName: "Reader",
    instructions: "Use the current manuals",
    modelId: "fixture:model",
    enabled: true,
    revision: 3,
    ...patch,
  });
}

function validDraft(refs: string[]) {
  return { ...emptyAgentDraft(), displayName: "Reader", modelId: "fixture:model", knowloomKbs: refs };
}

test("personal saves reject missing, stale and incomplete current-catalog proof before any write", async () => {
  let calls = 0;
  const request = async (_path: string, _options?: ApiOptions): Promise<unknown> => { calls++; return record(); };
  const drafts = [
    validDraft(["kb-new"]),
    { ...validDraft(["kb-new"]), knowledgeConfirmation: { confirmed: false, freshRefs: ["kb-new"] } },
    { ...validDraft(["kb-new", "kb-other"]), knowledgeConfirmation: { confirmed: true, freshRefs: ["kb-new"] } },
    // A manually typed identifier is not proof that the current catalog returned it.
    { ...validDraft(["kb-manual"]), knowledgeConfirmation: { confirmed: true, freshRefs: [], allowManual: true } },
  ];
  for (const draft of drafts) {
    await expect(saveAgent(request, null, draft, { requireKnowledgeConfirmation: true })).rejects.toMatchObject({ code: "invalid_request" });
  }
  expect(calls).toBe(0);
});

test("personal create requires every added ref in fresh proof and never serializes editor metadata", async () => {
  const draft = {
    ...validDraft(["kb-new", "p:docs/shared"]),
    knowledgeConfirmation: { confirmed: true, freshRefs: ["kb-new", "p:docs/shared", "u:mine/unselected"] },
  };
  const bodies: Array<Record<string, unknown> | undefined> = [];
  const saved = await saveAgent(async (_path, options) => {
    bodies.push(options?.body as Record<string, unknown>);
    return record({ ...draft, instructions: "Use the current manuals", agentId: "created", revision: 1 });
  }, null, draft, { requireKnowledgeConfirmation: true });
  expect(saved.agentId).toBe("created");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]?.knowloomKbs).toEqual(["kb-new", "p:docs/shared"]);
  expect(bodies[0]).not.toHaveProperty("knowledgeConfirmation");
});

test("personal removal and unrelated edits still save with CAS while the catalog is stale", async () => {
  const original = record({ knowloomKbs: ["kb-old", "kb-keep"] });
  const draft = {
    ...agentDraft(original),
    displayName: "Renamed",
    knowloomKbs: ["kb-keep"],
    knowledgeConfirmation: { confirmed: false, freshRefs: [] },
  };
  const calls: Array<{ path: string; options?: ApiOptions }> = [];
  await saveAgent(async (path, options) => {
    calls.push({ path, ...(options === undefined ? {} : { options }) });
    return record({ ...original, ...(options?.body as Record<string, unknown>), revision: 4 });
  }, original, draft, { requireKnowledgeConfirmation: true });
  expect(calls).toEqual([{ path: "/agents/agent-personal", options: { method: "PATCH", body: {
    expectedRevision: 3,
    displayName: "Renamed",
    knowloomKbs: ["kb-keep"],
  } } }]);
  expect(calls[0]?.options?.body).not.toHaveProperty("knowledgeConfirmation");
});

test("the independent operator save path does not require personal catalog proof", async () => {
  const draft = validDraft(["operator-raw-ref"]);
  const saved = await saveAgent(async () => record({ ...draft, instructions: "Use the current manuals", revision: 1 }), null, draft);
  expect(saved.knowloomKbs).toEqual(["operator-raw-ref"]);
});
