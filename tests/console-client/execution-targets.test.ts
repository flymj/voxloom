import { describe, expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { parseTargets, parseTargetEnvelope, parseAssignments, parseBindingEnvelope, targetDraft, targetWrite, validateTargetDraft, canAssign, type TargetBinding, type TargetRecord } from "../../src/admin/console/client/features/execution-targets/model.ts";

const flags = { schemaVersion: 1, executionAvailable: false, manualEffectApprovalAvailable: false };
const agentId = "11111111-1111-4111-8111-111111111111", otherId = "22222222-2222-4222-8222-222222222222";
const fingerprint = "SHA256:" + "A".repeat(43);
const target: TargetRecord = { targetId: "lab", displayName: "Lab reader", transport: "ssh", host: "lab.invalid", user: "reader", port: 22, hostKeyPolicy: "strict", hostKeyFingerprints: [fingerprint], defaultCwd: "/srv", enforcement: "restricted_ro", pathScopes: ["/srv"], limits: { timeoutMs: 30000, maxOutputBytes: 1048576, maxConcurrency: 1 }, attestationIntervalDays: 7, enabled: true, configVersion: 3, createdAt: 1, updatedAt: 2, retiredAt: null, attestationStatus: "missing", enforcementAttestation: null, credentialStatus: "needs_runtime_key_verification" };
const binding: TargetBinding = { bindingId: "33333333-3333-4333-8333-333333333333", agentId, targetId: "lab", enabled: true, revision: 4, createdAt: 1, updatedAt: 2, unboundAt: null };
const agent = { agentId, displayName: "Inspector", instructions: "Inspect safely", modelId: "test", thinkingEffort: null, capabilityPacks: ["exec"], codingExecutionMode: "background", limits: { maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: null, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null }, knowloomKbs: [], discloseKnowledgeSources: false, discloseCodePaths: false, dreamTime: null, kind: "local", qcaAgentId: "", qcaEnvironmentId: "", pzoneAccess: "off", skills: [], enabled: true, revision: 2 };
const publicTarget = () => { const { credentialStatus, ...value } = target; return value; };
const assigned = (value = binding) => ({ ...flags, bindings: [value], eligibility: value.unboundAt === null ? [{ binding: value, target: publicTarget(), eligible: false, reason: "attestation_missing" }] : [] });
const syntheticKey = "-----BEGIN PRIVATE KEY-----\nSYNTHETIC_TEST_ONLY\n-----END PRIVATE KEY-----";

describe("execution target public contract", () => {
  test("accepts exact v1 envelopes and detaches returned public facts", () => {
    const parsed = parseTargets({ ...flags, targets: [target] });
    expect(parsed).toEqual([target]); expect(parsed[0]).not.toBe(target);
    expect(parseTargetEnvelope({ ...flags, target }, "lab")).toEqual(target);
    expect(parseAssignments(assigned(), agentId).bindings).toEqual([binding]);
    expect(parseBindingEnvelope({ ...flags, binding }, agentId, "lab")).toEqual(binding);
  });
  test("rejects secrets, missing facts, invalid limits and invented availability without reflecting input", () => {
    for (const bad of [null, [], {}, { ...flags, schemaVersion: 2, targets: [] }, { ...flags, executionAvailable: "yes", targets: [] }, { ...flags, manualEffectApprovalAvailable: true, targets: [] }, { ...flags, targets: [target, target] }]) expect(() => parseTargets(bad)).toThrow();
    for (const patch of [{ privateKey: syntheticKey }, { knownHosts: "secret" }, { credentialRef: "ssh-target:secret" }, { knownHostsRef: "secret" }, { enabled: undefined }, { credentialStatus: "connected" }, { host: "-oProxyCommand=oops" }, { port: 0 }, { configVersion: 0 }, { pathScopes: [] }, { defaultCwd: "/srv/../root" }, { limits: { ...target.limits, maxConcurrency: 33 } }, { hostKeyFingerprints: ["SHA256:fake"] }, { enforcementAttestation: { privateKey: syntheticKey } }]) {
      expect(() => parseTargets({ ...flags, targets: [{ ...target, ...patch }] })).toThrow();
      try { parseTargets({ ...flags, targets: [{ ...target, ...patch }] }); } catch (error) { expect(String(error)).not.toContain(syntheticKey); }
    }
    expect(() => parseTargetEnvelope({ ...flags, target }, "other")).toThrow();
    expect(() => parseAssignments(assigned(), otherId)).toThrow();
    expect(() => parseAssignments({ ...assigned(), eligibility: [{ ...assigned().eligibility[0], eligible: true }] }, agentId)).toThrow();
    expect(() => parseAssignments({ ...assigned(), bindings: [binding, binding] }, agentId)).toThrow();
    expect(() => parseBindingEnvelope({ ...flags, binding: { ...binding, secret: "x" } }, agentId, "lab")).toThrow();
  });
  test("normalizes no-op edits and sends immutable rotation / versioned recreation explicitly", () => {
    const original = parseTargetEnvelope({ ...flags, target }, "lab"), draft = targetDraft(original);
    expect(targetWrite(original, draft, { privateKey: "", knownHosts: "" })).toBeNull();
    draft.pathScopes = "/srv/\n/srv"; draft.host = "LAB.INVALID";
    expect(targetWrite(original, draft, { privateKey: "", knownHosts: "" })).toBeNull();
    expect(targetWrite(original, draft, { privateKey: syntheticKey, knownHosts: "" })).toEqual({ method: "PATCH", path: "/ops/targets/lab", body: { expectedConfigVersion: 3, privateKey: syntheticKey } });
    draft.displayName = "Renamed";
    expect(targetWrite(original, draft, { privateKey: "", knownHosts: "" })?.body).toEqual({ expectedConfigVersion: 3, displayName: "Renamed" });
    const retired = { ...original, retiredAt: 5, enabled: false, configVersion: 8 };
    expect(targetWrite(retired, targetDraft(retired), { privateKey: syntheticKey, knownHosts: "" })?.body.expectedConfigVersion).toBe(8);
    const fresh = targetDraft(); Object.assign(fresh, { targetId: "new", displayName: "New", host: "lab.invalid", user: "reader", defaultCwd: "/srv", pathScopes: "/srv", hostKeyFingerprints: fingerprint });
    expect(targetWrite(null, fresh, { privateKey: syntheticKey, knownHosts: "" })?.body.expectedConfigVersion).toBe(0);
  });
  test("validates required scopes, strict verification and explicit per-profile TOFU", () => {
    const original = parseTargetEnvelope({ ...flags, target }, "lab"), draft = targetDraft(original), secrets = { privateKey: "", knownHosts: "" };
    draft.pathScopes = ""; expect(validateTargetDraft(original, draft, secrets)).toContain("路径");
    draft.pathScopes = "/srv"; draft.knownHostsAction = "clear"; draft.hostKeyFingerprints = "";
    expect(validateTargetDraft(original, draft, secrets)).toContain("严格");
    draft.hostKeyPolicy = "accept-new";
    expect(() => targetWrite(original, draft, secrets)).toThrow();
    expect(targetWrite(original, draft, secrets, true)?.body.confirmAcceptNew).toBe(true);
    for (const [key, value] of [["port", "65536"], ["timeoutMs", "3600001"], ["maxOutputBytes", "16777217"], ["maxConcurrency", "33"], ["attestationIntervalDays", "366"], ["user", "user@host"], ["host", "999.999.1.1"]]) {
      const changed = targetDraft(original); (changed as any)[key!] = value;
      expect(validateTargetDraft(original, changed, secrets)).not.toBeNull();
    }
  });
  test("bindings require explicit local enabled exec Agent and an enabled nonretired profile", () => {
    const original = parseTargetEnvelope({ ...flags, target }, "lab");
    expect(canAssign(agent as any, original)).toBe(true);
    for (const value of [{ ...agent, enabled: false }, { ...agent, kind: "qca" }, { ...agent, capabilityPacks: ["coding"] }]) expect(canAssign(value as any, original)).toBe(false);
    expect(canAssign(agent as any, { ...original, enabled: false })).toBe(false);
    expect(canAssign(agent as any, { ...original, retiredAt: 3 })).toBe(false);
  });
});

const second = { ...target, targetId: "lab-write", displayName: "Lab writer", user: "writer", defaultCwd: "/srv/jobs", enforcement: "supervised", attestationStatus: "n/a" };
interface FixtureState { targets: any[]; agents: any[]; bindings: any[] }
async function setup(handler?: (path: string, options: any, state: FixtureState) => unknown) {
  const state: FixtureState = { targets: [structuredClone(target), structuredClone(second)], agents: [agent, { ...agent, agentId: otherId, displayName: "Maintainer" }, { ...agent, agentId: "44444444-4444-4444-8444-444444444444", displayName: "Assistant only", capabilityPacks: ["assistant"] }], bindings: [structuredClone(binding), { ...binding, bindingId: "55555555-5555-4555-8555-555555555555", agentId: otherId, targetId: "lab-write", revision: 2 }] };
  const h = await featureHarness("./features/execution-targets/index.ts", "createExecutionTargetsPage", async (path, options = {}) => {
    const custom = await handler?.(path, options, state); if (custom !== undefined) return custom;
    const method = options.method ?? "GET";
    if (path === "/agents") return structuredClone(state.agents);
    if (path === "/ops/targets?includeRetired=true") return { ...flags, targets: structuredClone(state.targets) };
    if (path === "/ops/targets" && method === "POST") {
      const { privateKey, knownHosts, confirmAcceptNew, expectedConfigVersion, ...config } = options.body;
      const previous = state.targets.find(t => t.targetId === config.targetId);
      if ((previous?.configVersion ?? 0) !== expectedConfigVersion || previous?.retiredAt === null) throw { status: 409 };
      const saved = { ...target, ...config, configVersion: expectedConfigVersion + 1, retiredAt: null };
      state.targets = [...state.targets.filter(t => t.targetId !== saved.targetId), saved]; return { ...flags, target: saved };
    }
    const profile = /^\/ops\/targets\/([^?]+)(?:\?includeRetired=true)?$/.exec(path);
    if (profile) {
      const current = state.targets.find(t => t.targetId === profile[1]); if (!current) throw { status: 404 };
      if (method === "GET") return { ...flags, target: structuredClone(current) };
      const { privateKey, knownHosts, confirmAcceptNew, expectedConfigVersion, ...config } = options.body;
      if (expectedConfigVersion !== current.configVersion) throw { status: 409 };
      const saved = { ...current, ...config, configVersion: current.configVersion + 1, ...(method === "DELETE" ? { retiredAt: 10, enabled: false, credentialStatus: "inactive" } : {}) };
      state.targets = state.targets.map(t => t.targetId === saved.targetId ? saved : t); return { ...flags, target: saved };
    }
    const assignment = /^\/ops\/agents\/([^/]+)\/targets(?:\/([^/]+))?$/.exec(path);
    if (assignment) {
      if (method === "GET") {
        const bindings = structuredClone(state.bindings.filter(b => b.agentId === assignment[1]));
        return { ...flags, bindings, eligibility: bindings.filter(b => b.unboundAt === null).flatMap(b => {
          const found = state.targets.find(t => t.targetId === b.targetId && t.retiredAt === null); if (!found) return [];
          const { credentialStatus, ...target } = found; const reason = !target.enabled ? "target_disabled" : !b.enabled ? "binding_disabled" : target.enforcement === "restricted_ro" ? "attestation_missing" : "eligible";
          return [{ binding: b, target, eligible: reason === "eligible", reason }];
        }) };
      }
      const previous = state.bindings.find(b => b.agentId === assignment[1] && b.targetId === assignment[2]);
      if ((previous?.revision ?? 0) !== options.body.expectedRevision) throw { status: 409 };
      const saved = { ...binding, bindingId: previous?.bindingId ?? "66666666-6666-4666-8666-666666666666", agentId: assignment[1], targetId: assignment[2], revision: (previous?.revision ?? 0) + 1, enabled: method === "POST", unboundAt: method === "DELETE" ? 10 : null };
      state.bindings = [...state.bindings.filter(b => !(b.agentId === saved.agentId && b.targetId === saved.targetId)), saved]; return { ...flags, binding: saved };
    }
    throw new Error("Unexpected fixture request");
  });
  return Object.assign(h, { state });
}
type Harness = Awaited<ReturnType<typeof setup>>;
const writes = (h: Harness) => h.calls.filter(call => ["POST", "PATCH", "DELETE"].includes(call.options?.method));
async function open(h: Harness) { await h.page.refresh(); h.button("Lab reader").click(); await flush(); }
async function edit(h: Harness) { await open(h); h.button("编辑配置").click(); await flush(); }
function changeCheck(h: Harness, id: string, checked: boolean) { const input = h.byId(id); input.checked = checked; input.dispatch("change"); }
async function confirmSave(h: Harness) { h.button("保存配置").click(); await flush(); h.button("确认保存").click(); await flush(); }
function fillNew(h: Harness) { for (const [key, value] of Object.entries({ id: "new-lab", name: "New reader", host: "lab.invalid", user: "reader", cwd: "/srv", scopes: "/srv", fingerprints: fingerprint, "private-key": syntheticKey })) h.input("target-" + key, value); }

describe("execution target DOM workflows (synthetic API only)", () => {
  test("dense public facts distinguish configuration, attestation and unavailable execution", async () => {
    const h = await setup(); await open(h); const text = h.page.node.textContent;
    for (const fact of ["Lab reader", "Lab writer", "reader@lab.invalid", "/srv", "restricted_ro", "v3", "needs_runtime_key_verification", "missing", "执行器尚不可用", "探测尚不可用", "配置不代表已连接", "多位 Agent", "r4"]) expect(text).toContain(fact);
    expect(writes(h)).toHaveLength(0); expect(h.document.querySelectorAll("img")).toHaveLength(0); expect(h.document.querySelectorAll("a")).toHaveLength(0);
    expect(h.byId("target-agent-" + agentId).checked).toBe(true); expect(h.byId("target-agent-44444444-4444-4444-8444-444444444444").disabled).toBe(true); h.dispose();
  });
  test("create defaults to strict, requires paths, confirms CAS and clears write-only material", async () => {
    const h = await setup(); await h.page.refresh(); h.button("新建机器配置").click(); await flush();
    expect(h.byId("target-policy").value).toBe("strict"); expect(h.byId("target-enforcement").value).toBe("supervised");
    fillNew(h); h.input("target-enforcement", "restricted_ro", "change"); h.input("target-scopes", ""); h.button("保存配置").click(); await flush();
    expect(h.document.body.textContent).toContain("路径"); expect(writes(h)).toHaveLength(0);
    h.input("target-scopes", "/srv"); const key = h.byId("target-private-key"); expect(key.tagName).toBe("TEXTAREA"); expect(key.getAttribute("autocomplete")).toBe("off");
    h.button("保存配置").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).not.toContain(syntheticKey);
    h.button("确认保存").click(); await flush(); expect(writes(h)[0]?.options.body).toMatchObject({ expectedConfigVersion: 0, targetId: "new-lab", privateKey: syntheticKey, transport: "ssh", hostKeyPolicy: "strict", pathScopes: ["/srv"] });
    expect(key.value).toBe(""); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(h.page.node.textContent).toContain("New reader"); expect(h.notices.join()).not.toContain(syntheticKey); h.dispose();
  });
  test("editing without changes is a local no-op; key rotation sends only the key and current CAS", async () => {
    const h = await setup(); await edit(h); h.button("保存配置").click(); await flush();
    expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).toContain("没有配置变更"); expect(h.byId("target-private-key").value).toBe("");
    h.input("target-private-key", syntheticKey); const key = h.byId("target-private-key"); await confirmSave(h);
    expect(writes(h)[0]?.options.body).toEqual({ expectedConfigVersion: 3, privateKey: syntheticKey }); expect(key.value).toBe(""); expect(h.page.node.textContent).toContain("v4"); h.dispose();
  });
  test("known_hosts replacement is write-only and deliberately removable with a fingerprint", async () => {
    const h = await setup(); await edit(h); h.input("target-known-hosts-action", "replace", "change"); h.input("target-known-hosts", "lab.invalid ssh-ed25519 SYNTHETIC");
    const material = h.byId("target-known-hosts"); h.button("保存配置").click(); await flush(); expect(h.document.body.textContent).not.toContain("SYNTHETIC"); h.button("确认保存").click(); await flush();
    expect(writes(h)[0]?.options.body).toEqual({ expectedConfigVersion: 3, knownHosts: "lab.invalid ssh-ed25519 SYNTHETIC" }); expect(material.value).toBe("");
    h.button("编辑配置").click(); await flush(); h.input("target-known-hosts-action", "clear", "change"); await confirmSave(h); expect(writes(h)[1]?.options.body).toEqual({ expectedConfigVersion: 4, knownHosts: null }); h.dispose();
  });
  test("accept-new needs a fresh explicit TOFU acknowledgement on every changed save", async () => {
    const h = await setup(); await edit(h); h.input("target-policy", "accept-new", "change"); h.button("保存配置").click(); await flush();
    expect(h.document.body.textContent).toContain("首次使用信任"); expect(writes(h)).toHaveLength(0); expect(h.document.querySelectorAll("dialog")).toHaveLength(1);
    changeCheck(h, "target-tofu", true); h.button("保存配置").click(); await flush(); expect(h.document.body.textContent).toContain("不代表已验证主机身份"); h.button("确认保存").click(); await flush();
    expect(writes(h)[0]?.options.body).toMatchObject({ expectedConfigVersion: 3, hostKeyPolicy: "accept-new", confirmAcceptNew: true });
    h.button("编辑配置").click(); await flush(); expect(h.byId("target-tofu").checked).toBe(false); h.input("target-private-key", syntheticKey); h.button("保存配置").click(); await flush(); expect(writes(h)).toHaveLength(1); h.dispose();
  });
  test("failed save preserves the active draft, never reflects errors and permits deliberate retry", async () => {
    let attempts = 0; const h = await setup((path, options) => { if (path === "/ops/targets/lab" && options.method === "PATCH" && ++attempts === 1) throw new Error(syntheticKey); });
    await edit(h); h.input("target-name", "Intended name"); h.input("target-private-key", syntheticKey); await confirmSave(h);
    expect(h.byId("target-name").value).toBe("Intended name"); expect(h.byId("target-private-key").value).toBe(syntheticKey); expect(h.document.body.textContent).not.toContain(syntheticKey); expect(writes(h)).toHaveLength(1);
    await confirmSave(h); expect(writes(h)).toHaveLength(2); expect(writes(h)[1]?.options.body.expectedConfigVersion).toBe(3); h.dispose();
  });
  test("409 preserves draft and blocks replay until reload plus explicit version review", async () => {
    let first = true; const h = await setup((path, options, state) => { if (path === "/ops/targets/lab" && options.method === "PATCH" && first) { first = false; state.targets[0] = { ...state.targets[0], configVersion: 7, host: "changed.invalid" }; throw { status: 409 }; } });
    await edit(h); h.input("target-name", "My draft"); await confirmSave(h); expect(h.byId("target-name").value).toBe("My draft"); expect(h.button("保存配置").disabled).toBe(true);
    h.button("重新读取配置").click(); await flush(); expect(h.document.body.textContent).toContain("changed.invalid"); expect(writes(h)).toHaveLength(1); expect(h.button("保存配置").disabled).toBe(true);
    h.button("接受最新版本并保留草稿").click(); await flush(); expect(h.byId("target-name").value).toBe("My draft"); expect(writes(h)).toHaveLength(1);
    await confirmSave(h); expect(writes(h)[1]?.options.body.expectedConfigVersion).toBe(7); h.dispose();
  });
  test("retirement is confirmed with current config version; recreation uses tombstone CAS", async () => {
    const h = await setup(); await open(h); h.button("退役配置").click(); await flush(); expect(writes(h)).toHaveLength(0); h.button("确认退役").click(); await flush();
    expect(writes(h)[0]?.options).toMatchObject({ method: "DELETE", body: { expectedConfigVersion: 3 } }); expect(h.page.node.textContent).toContain("已退役");
    h.button("重新创建配置").click(); await flush(); expect(h.byId("target-private-key").value).toBe(""); h.input("target-private-key", syntheticKey); await confirmSave(h);
    expect(writes(h)[1]?.path).toBe("/ops/targets"); expect(writes(h)[1]?.options.body.expectedConfigVersion).toBe(4); h.dispose();
  });
  test("independent assignment rows allow shared profiles and preserve the other profile binding", async () => {
    const h = await setup(); await open(h); changeCheck(h, "target-agent-" + otherId, true); expect(writes(h)).toHaveLength(0);
    h.button("保存 Maintainer 分配").click(); await flush(); h.button("确认分配").click(); await flush();
    expect(writes(h)[0]?.path).toBe(`/ops/agents/${otherId}/targets/lab`); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 0, enabled: true });
    expect(h.state.bindings.filter(b => b.unboundAt === null)).toHaveLength(3);
    changeCheck(h, "target-agent-" + agentId, false); h.button("保存 Inspector 分配").click(); await flush(); h.button("确认解除分配").click(); await flush();
    expect(writes(h)[1]?.options).toMatchObject({ method: "DELETE", body: { expectedRevision: 4 } }); expect(h.state.bindings.find(b => b.agentId === otherId && b.targetId === "lab-write")?.revision).toBe(2); h.dispose();
  });
  test("unbound pair reuses tombstone revision; no endpoint silently grants exec capability", async () => {
    const h = await setup(); h.state.bindings[0] = { ...binding, enabled: false, unboundAt: 8, revision: 6 }; await open(h);
    changeCheck(h, "target-agent-" + agentId, true); h.button("保存 Inspector 分配").click(); await flush(); h.button("确认分配").click(); await flush();
    expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 6, enabled: true }); expect(writes(h).every(call => call.path.includes("/targets/"))).toBe(true); h.dispose();
  });
  test("one failed assignment never rolls back confirmed rows or replays remaining intentions", async () => {
    let failure = true; const h = await setup((path, options) => { if (path === `/ops/agents/${otherId}/targets/lab` && options.method === "POST" && failure) { failure = false; throw { status: 409 }; } });
    await open(h); changeCheck(h, "target-agent-" + agentId, false); changeCheck(h, "target-agent-" + otherId, true);
    h.button("保存 Inspector 分配").click(); await flush(); h.button("确认解除分配").click(); await flush();
    h.button("保存 Maintainer 分配").click(); await flush(); h.button("确认分配").click(); await flush();
    expect(writes(h)).toHaveLength(2); expect(h.byId("target-agent-" + otherId).checked).toBe(true); expect(h.byId("target-agent-" + agentId).checked).toBe(false); expect(h.page.node.textContent).toContain("Inspector：已解除分配"); expect(h.page.node.textContent).toContain("未确认");
    expect(h.button("保存 Maintainer 分配").disabled).toBe(true); h.button("接受 Maintainer 最新分配事实").click(); await flush(); expect(writes(h)).toHaveLength(2); h.dispose();
  });
  test("malformed or missing facts fail closed, retaining the last public snapshot as stale", async () => {
    let bad = false; const h = await setup(path => bad && path === "/ops/targets?includeRetired=true" ? { ...flags, targets: [{ ...target, privateKey: syntheticKey }] } : undefined);
    await open(h); bad = true; await h.page.refresh(); expect(h.page.node.textContent).toContain("数据已过期"); expect(h.page.node.textContent).toContain("Lab reader"); expect(h.page.node.textContent).not.toContain(syntheticKey); expect(h.button("编辑配置").disabled).toBe(true); h.dispose();
    const missing = await setup(path => { if (path === "/ops/targets/lab?includeRetired=true") throw { status: 404 }; }); await open(missing); expect(missing.page.node.textContent).toContain("不可用"); expect(writes(missing)).toHaveLength(0); missing.dispose();
  });
  test("busy and scope fences stop duplicate writes and dispose clears detached secret controls", async () => {
    const pending = deferred<unknown>(); const h = await setup((path, options) => path === "/ops/targets/lab" && options.method === "PATCH" ? pending.promise : undefined);
    await edit(h); h.input("target-private-key", syntheticKey); const key = h.byId("target-private-key"), save = h.button("保存配置"); await confirmSave(h); save.click(); await flush();
    expect(writes(h)).toHaveLength(1); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false); expect(h.calls.find(call => call.options?.method === "PATCH")?.options.signal.aborted).toBe(false);
    h.page.dispose(); expect(key.value).toBe(""); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(h.page.node.textContent).toBe(""); expect(h.calls.find(call => call.options?.method === "PATCH")?.options.signal.aborted).toBe(true);
    pending.resolve({ ...flags, target: { ...target, configVersion: 4 } }); await flush(); expect(h.page.node.textContent).toBe(""); expect(h.notices).toHaveLength(0); expect(await h.page.beforeLeave()).toBe(true); h.dispose();
  });
  test("scope changed during confirmation performs no write; delayed selection cannot replace another profile", async () => {
    const h = await setup(); await edit(h); h.input("target-name", "Draft"); h.button("保存配置").click(); await flush(); h.context.guard = () => { throw new DOMException("changed", "AbortError"); }; h.button("确认保存").click(); await flush(); expect(writes(h)).toHaveLength(0); h.dispose();
    const late = deferred<unknown>(); const next = await setup(path => path === "/ops/targets/lab?includeRetired=true" ? late.promise : undefined); await next.page.refresh(); next.button("Lab reader").click(); await flush(); next.button("Lab writer").click(); await flush(); late.resolve({ ...flags, target }); await flush(); expect(next.page.node.querySelector(".targets-detail").textContent).toContain("writer@lab.invalid"); expect(next.page.node.querySelector(".targets-detail").textContent).not.toContain("reader@lab.invalid"); next.dispose();
  });
  test("dirty modal cancel restores focus only after discard, and disposal cancels a pending question", async () => {
    const h = await setup(); await edit(h); h.input("target-name", "Draft"); h.button("关闭编辑").click(); await flush(); h.button("保留草稿").click(); await flush(); expect(h.byId("target-name").value).toBe("Draft");
    h.button("关闭编辑").click(); await flush(); h.button("放弃草稿").click(); await flush(); expect(h.document.querySelectorAll("dialog")).toHaveLength(0);
    h.button("编辑配置").focus(); h.button("编辑配置").click(); await flush(); h.input("target-private-key", syntheticKey); const key = h.byId("target-private-key"); h.button("保存配置").click(); await flush(); h.page.dispose(); await flush(); expect(key.value).toBe(""); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); expect(writes(h)).toHaveLength(0); h.dispose();
  });
});
