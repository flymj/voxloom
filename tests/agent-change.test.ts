import { expect, test } from "bun:test";
import {
  ASSISTANT_FIELDS, classifyAgentChange, patchFromDefinition, type AgentLike,
} from "../src/admin/agent-change.ts";

const digest = "a".repeat(64);
const base: AgentLike = {
  displayName: "A", serviceProfile: { portrait: "engineering", specialty: "", tagline: "", intro: "", example: "" },
  instructions: "do", dreamTime: null, modelId: "m:1", memoryModelId: null, thinkingEffort: "medium",
  limits: { maxConcurrentTasks: 4, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: 600, maxChildRuntimeSeconds: null, maxToolCallsPerTask: 50 },
  skills: [{ name: "alpha", digest }], knowloomKbs: ["kb1"], capabilityPacks: ["assistant"],
  discloseKnowledgeSources: false, discloseCodePaths: false, pzoneAccess: "registered",
  codingExecutionMode: "background", a2aPublished: false,
  workspaceDirectories: [{ kind: "home", path: "", access: "read_write", isDefault: true }],
  mcpServers: [],
  kind: "local", qcaAgentId: "", qcaEnvironmentId: "", a2aCardUrl: "", a2aAuth: "none", a2aSkills: [], enabled: true,
};
const tiers = (after: Partial<AgentLike>, before: AgentLike = base) =>
  Object.fromEntries(classifyAgentChange(before, { ...before, ...after }).items.map(item => [item.key, item.tier]));

test("no change yields no items", () => {
  expect(classifyAgentChange(base, { ...base })).toEqual({ items: [], forbidden: [] });
});

test("always-direct fields", () => {
  expect(tiers({ displayName: "B", instructions: "x", dreamTime: "03:00", serviceProfile: { ...base.serviceProfile, tagline: "t" } }))
    .toEqual({ displayName: "direct", instructions: "direct", dreamTime: "direct", serviceProfile: "direct" });
});

test("knowloomKbs, capabilityPacks and skills: add confirms, remove is direct", () => {
  expect(tiers({ knowloomKbs: ["kb1", "src:kb2"] })).toEqual({ "knowloomKbs+:src:kb2": "confirm" });
  expect(tiers({ knowloomKbs: [] })).toEqual({ "knowloomKbs-:kb1": "direct" });
  expect(tiers({ capabilityPacks: ["assistant", "coding"] })).toEqual({ "capabilityPacks+:coding": "confirm" });
  expect(tiers({ capabilityPacks: ["coding"] })).toEqual({ "capabilityPacks+:coding": "confirm", "capabilityPacks-:assistant": "direct" });
  expect(tiers({ skills: [...base.skills, { name: "beta", digest }] })).toEqual({ "skills+:beta": "confirm" });
  expect(tiers({ skills: [] })).toEqual({ "skills-:alpha": "direct" });
  expect(tiers({ skills: [{ name: "alpha", digest: "b".repeat(64) }] })).toEqual({ "skills~:alpha": "confirm" });
});

test("model ids and coding mode always confirm", () => {
  expect(tiers({ modelId: "m:2" })).toEqual({ modelId: "confirm" });
  expect(tiers({ memoryModelId: "m:3" })).toEqual({ memoryModelId: "confirm" });
  expect(tiers({ codingExecutionMode: "foreground" })).toEqual({ codingExecutionMode: "confirm" });
  expect(tiers({ codingExecutionMode: "background" }, { ...base, codingExecutionMode: "foreground" })).toEqual({ codingExecutionMode: "confirm" });
});

test("thinkingEffort: raise confirms, lower is direct, null is lowest and auto highest", () => {
  expect(tiers({ thinkingEffort: "high" })).toEqual({ thinkingEffort: "confirm" });
  expect(tiers({ thinkingEffort: "low" })).toEqual({ thinkingEffort: "direct" });
  expect(tiers({ thinkingEffort: null })).toEqual({ thinkingEffort: "direct" });
  expect(tiers({ thinkingEffort: "none" }, { ...base, thinkingEffort: null })).toEqual({ thinkingEffort: "confirm" });
  expect(tiers({ thinkingEffort: "auto" })).toEqual({ thinkingEffort: "confirm" });
  expect(tiers({ thinkingEffort: "ultra" }, { ...base, thinkingEffort: "auto" })).toEqual({ thinkingEffort: "direct" });
});

test("limits: raising (including to unlimited) confirms, lowering is direct", () => {
  expect(tiers({ limits: { ...base.limits, maxConcurrentTasks: 8 } })).toEqual({ "limits.maxConcurrentTasks": "confirm" });
  expect(tiers({ limits: { ...base.limits, maxConcurrentTasks: 2 } })).toEqual({ "limits.maxConcurrentTasks": "direct" });
  expect(tiers({ limits: { ...base.limits, maxTaskRuntimeSeconds: null } })).toEqual({ "limits.maxTaskRuntimeSeconds": "confirm" });
  expect(tiers({ limits: { ...base.limits, maxChildAgentsPerTask: 3 } })).toEqual({ "limits.maxChildAgentsPerTask": "direct" });
});

test("pzoneAccess: widening confirms, narrowing is direct", () => {
  expect(tiers({ pzoneAccess: "public" })).toEqual({ pzoneAccess: "confirm" });
  expect(tiers({ pzoneAccess: "registered" }, { ...base, pzoneAccess: "off" })).toEqual({ pzoneAccess: "confirm" });
  expect(tiers({ pzoneAccess: "off" })).toEqual({ pzoneAccess: "direct" });
  expect(tiers({ pzoneAccess: "registered" }, { ...base, pzoneAccess: "public" })).toEqual({ pzoneAccess: "direct" });
});

test("booleans: turning on confirms, turning off is direct", () => {
  for (const field of ["a2aPublished", "discloseKnowledgeSources", "discloseCodePaths"] as const) {
    expect(tiers({ [field]: true })).toEqual({ [field]: "confirm" });
    expect(tiers({ [field]: false }, { ...base, [field]: true })).toEqual({ [field]: "direct" });
  }
});

test("forbidden fields are detected and never become items", () => {
  const result = classifyAgentChange(base, {
    ...base, kind: "a2a", qcaAgentId: "agent_x", qcaEnvironmentId: "env_x", a2aCardUrl: "https://x", a2aAuth: "bearer", a2aSkills: ["s"], enabled: false,
  });
  expect(result.items).toEqual([]);
  expect(result.forbidden).toEqual(["kind", "qcaAgentId", "qcaEnvironmentId", "a2aCardUrl", "a2aAuth", "a2aSkills", "enabled"]);
});

test("patchFromDefinition restores only differing allowed fields and lists skipped forbidden ones", () => {
  const old: AgentLike = { ...base, instructions: "old", modelId: "m:0", knowloomKbs: [], kind: "qca", enabled: false };
  const { patch, skipped } = patchFromDefinition(old, base);
  expect(patch).toEqual({ instructions: "old", modelId: "m:0", knowloomKbs: [] });
  expect(skipped).toEqual(["kind", "enabled"]);
  expect(Object.keys(patch).every(key => (ASSISTANT_FIELDS as readonly string[]).includes(key))).toBe(true);
  expect(patchFromDefinition(base, { ...base })).toEqual({ patch: {}, skipped: [] });
});

test("workspaceDirectories: added confirms, widened or newly default confirms, narrowed and removed are direct", () => {
  const home = { kind: "home" as const, path: "", access: "read_write" as const, isDefault: true };
  const repo = { kind: "path" as const, path: "/srv/repo", access: "read_only" as const, isDefault: false };
  expect(ASSISTANT_FIELDS).toContain("workspaceDirectories");
  expect(tiers({ workspaceDirectories: [home, repo] })).toEqual({ "workspaceDirectories+:/srv/repo": "confirm" });
  const withRepo = { ...base, workspaceDirectories: [home, repo] };
  expect(tiers({ workspaceDirectories: [home, { ...repo, access: "read_write" }] }, withRepo))
    .toEqual({ "workspaceDirectories~:/srv/repo": "confirm" });
  expect(tiers({ workspaceDirectories: [{ ...home, isDefault: false }, { ...repo, isDefault: true }] }, withRepo))
    .toEqual({ "workspaceDirectories~:home": "direct", "workspaceDirectories~:/srv/repo": "confirm" });
  expect(tiers({ workspaceDirectories: [{ ...home, access: "read_only" }, repo] }, withRepo))
    .toEqual({ "workspaceDirectories~:home": "direct" });
  expect(tiers({ workspaceDirectories: [home] }, withRepo)).toEqual({ "workspaceDirectories-:/srv/repo": "direct" });
  const writable = { ...base, workspaceDirectories: [home, { ...repo, access: "read_write" as const }] };
  expect(tiers({ workspaceDirectories: [home, repo] }, writable)).toEqual({ "workspaceDirectories~:/srv/repo": "direct" });
});
