import { expect, test } from "bun:test";
import { autoRoleName, publicCapabilitySummary } from "../../src/admin/console/client/features/agents/capability.ts";
import { publicCapabilitySummary as serverSummary, autoRoleName as serverRole } from "../../src/accounts/agent-capability.ts";
import { agentDraft, emptyAgentDraft, parseAgent, saveAgent, validateAgentDraft } from "../../src/admin/console/client/features/agents/model.ts";

const empty = { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" };
const profile = { portrait: "project", specialty: "项目协作", tagline: "明确下一步", intro: "梳理风险与未决问题。", example: "整理本周进展。" };
const legacy = () => ({ ...emptyAgentDraft(), agentId: "legacy", revision: 4, enabled: true, displayName: "Legacy", instructions: "Internal", modelId: "m" });

test("service profile adapter normalizes legacy records and isolates mutable drafts", () => {
  const payload: Record<string, unknown> = legacy(); delete payload.serviceProfile;
  const parsed = parseAgent(payload); expect(parsed).toHaveProperty("serviceProfile", empty);
  const draft: any = agentDraft(parsed); draft.serviceProfile.intro = "Edited";
  expect(parsed).toHaveProperty("serviceProfile.intro", "");
});

test("service profile adapter sends only changed nested profile and returns safe readback", async () => {
  const original = parseAgent(legacy()); const calls: unknown[] = [];
  const saved = await saveAgent(async (path, options) => { calls.push({ path, options }); return { ...original, revision: 5, serviceProfile: profile }; }, original, { ...agentDraft(original), serviceProfile: profile } as any);
  expect(calls).toEqual([{ path: "/agents/legacy", options: { method: "PATCH", body: { expectedRevision: 4, serviceProfile: profile } } }]);
  expect(saved).toHaveProperty("serviceProfile", profile);
});

test("service profile adapter rejects malformed text and unknown nested response fields", () => {
  for (const invalid of [{ ...profile, intro: "a\u000bb" }, { ...profile, example: "\uD800" }, { ...profile, intro: "<img src=x>" }, { ...profile, specialty: "s".repeat(61) }, { ...profile, instructions: "private" }, null]) {
    expect(validateAgentDraft({ ...emptyAgentDraft(), displayName: "Valid", modelId: "m", serviceProfile: invalid } as any, true)).toBeString();
    expect(() => parseAgent({ ...legacy(), serviceProfile: invalid })).toThrow();
  }
});

test("service profile adapter never returns an undefined profile from an explicit malformed response", () => {
  expect(() => parseAgent({ ...legacy(), serviceProfile: undefined })).toThrow();
});

test("service profile adapter supports paragraph intro and enforces single-line companion fields", () => {
  expect(validateAgentDraft({ ...emptyAgentDraft(), displayName: "Valid", modelId: "m", serviceProfile: { ...profile, intro: "First\nSecond\r\n\tDetails" } } as any, true)).toBeNull();
  for (const field of ["specialty", "tagline", "example"]) expect(validateAgentDraft({ ...emptyAgentDraft(), displayName: "Valid", modelId: "m", serviceProfile: { ...profile, [field]: "a\nb" } } as any, true)).toBeString();
});

 test("additional avatar presets survive validation and readback", () => {
  for (const portrait of ["panda", "fox", "cat", "robot"] as const) {
    const serviceProfile = { ...empty, portrait };
    expect(validateAgentDraft({ ...emptyAgentDraft(), displayName: "Valid", modelId: "m", serviceProfile } as any, true)).toBeNull();
    expect(parseAgent({ ...legacy(), serviceProfile }).serviceProfile.portrait).toBe(portrait);
  }
});

test("the client capability helpers follow the server rules exactly", () => {
  const cases = [{ intro: "  介绍 ", tagline: "标语", specialty: "方向" }, { intro: " ", tagline: "标语", specialty: "方向" }, { specialty: "方向" }, {}, { intro: null, tagline: "", specialty: "\t" }];
  for (const item of cases) expect(publicCapabilitySummary(item)).toBe(serverSummary(item));
  expect(publicCapabilitySummary(null)).toBe("");
  for (const [name, taken] of [["研究员", []], ["研究员", ["研究员"]], [" 研究员 ", ["研究员", "研究员 2"]], ["x".repeat(80), ["x".repeat(60)]], ["Ab", ["aB"]]] as const) expect(autoRoleName(name, taken)).toBe(serverRole(name, taken));
});
