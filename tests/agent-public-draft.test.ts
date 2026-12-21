import { agentRun } from "@aerie/agent-core";
import { HOST_LANGUAGE_RULE } from "../src/runtime/agent-awareness.ts";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicDraft, publicSkillGuidance } from "../src/agents/api/public-draft.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { agentCreateSchema, type AgentDefinition } from "../src/domain.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";

const signal = new AbortController().signal;
const agentId = "00000000-0000-4000-8000-000000000003";
const agent: AgentDefinition = { ...agentCreateSchema.parse({ displayName: "internal-name", modelId: "configured-model",
  instructions: "private-owner-instructions", skills: [{ name: "weathering", digest: "a".repeat(64) }] }), agentId, enabled: true, revision: 1 };

test("runs only the selected public model completion and honors the Agent's peer profile", async () => {
  let current = agent;
  const draft = createPublicDraft({ load: () => current, modelAvailable: () => true, publicSkills: async (_, id, refs) => {
    expect(id).toBe(agentId);
    expect(refs.length).toBe(current.serviceProfile.cardFacts === "profile" ? 0 : 1);
    return refs.length ? ["curated public field guide"] : [];
  }, complete: async (owner, input) => {
    expect(owner).toBe("owner");
    expect(input).toMatchObject({ modelId: "configured-model", signal, message: "public question" });
    for (const field of ["history", "tools", "workspace", "attachments", "conversation"]) expect(input).not.toHaveProperty(field);
    expect(input.systemPrompt).not.toContain("private-owner-instructions");
    expect(input.systemPrompt.split(agentRun.AGENT_VOICE_INSTRUCTIONS)).toHaveLength(2);
    expect(input.systemPrompt.split(HOST_LANGUAGE_RULE)).toHaveLength(2);
    expect(input.systemPrompt).not.toContain("internal-name");
    expect(input.systemPrompt).not.toContain("# Bot 与团队设计方法论");
    expect(input.systemPrompt.includes("weathering")).toBe(current.serviceProfile.cardFacts !== "profile");
    expect(input.systemPrompt.includes("curated public field guide")).toBe(current.serviceProfile.cardFacts !== "profile");
    return "public answer";
  } });
  expect(await draft("owner", agentId, "public question", signal)).toEqual({ text: "public answer" });
  current = { ...agent, serviceProfile: { ...agent.serviceProfile, cardFacts: "profile" } };
  expect(await draft("owner", agentId, "public question", signal)).toEqual({ text: "public answer" });
});

test("a disabled Agent, an absent model and a changed revision invalidate a draft", async () => {
  let current = { ...agent, enabled: false };
  let available = false;
  let calls = 0;
  const draft = createPublicDraft({ load: () => current, modelAvailable: () => available, publicSkills: async () => [],
    complete: async () => { calls++; current = { ...current, revision: 2 }; return "stale"; } });
  await expect(draft("owner", agentId, "public", signal)).rejects.toMatchObject({ code: "not_found" });
  current = agent;
  await expect(draft("owner", agentId, "public", signal)).rejects.toMatchObject({ toolCode: "no_model" });
  available = true;
  await expect(draft("owner", agentId, "public", signal)).rejects.toMatchObject({ code: "revision_conflict" });
  expect(calls).toBe(1);
});

test("only the pinned skill's intentionally public excerpt enters a draft", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "draft-skill-"));
  try {
    const src = join(root, "weathering");
    mkdirSync(src);
    const manifest = "---\nname: weathering\ndescription: confidential label\nmetadata:\n  voxloom-public-guidance: Study the stone's color.\n---\nprivate skill instructions";
    writeFileSync(join(src, "SKILL.md"), manifest);
    const store = new AgentSkillStore(join(root, "tenant"));
    const { name, digest } = store.install(agentId, src);
    const { snapshotsDir } = store.locations(agentId);
    expect(await publicSkillGuidance(snapshotsDir, [{ name, digest }], signal)).toEqual(["Study the stone's color."]);
    writeFileSync(join(snapshotsDir, digest, name, "SKILL.md"), manifest.replace("stone", "secret"));
    expect(await publicSkillGuidance(snapshotsDir, [{ name, digest }], signal)).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the owner-only route checks the credential again before returning text", async () => {
  let account = "owner";
  let preset: "management" | "usage" = "usage";
  let calls = 0;
  const api = new AgentApiHttp({ authenticate: () => ({ userId: account, displayName: "", preset }), service: {} as never, context: () => { throw Error("not a task"); },
    publicDraft: async () => { calls++; account = "revoked"; return { text: "draft" }; } });
  const request = (owner: string, body: unknown = { message: "preview" }) => new Request(`http://engine/api/agent/v1/agents/${owner}/agent/public-draft`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await api.handle(request("owner")))?.status).toBe(403);
  preset = "management";
  expect((await api.handle(request("other")))?.status).toBe(404);
  expect((await api.handle(request("owner", { message: "preview", history: ["private"] })))?.status).toBe(400);
  expect((await api.handle(request("owner")))?.status).toBe(401);
  expect(calls).toBe(1);
});
