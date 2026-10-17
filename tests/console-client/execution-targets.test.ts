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
    const fresh = targetDraft(); Object.assign(fresh, { targetId: "new", displayName: "New", host: "lab.invalid", user: "reader", defaultCwd: "/srv", pathScopes: "/srv", hostKeyFingerprints: fingerprint, hostKeyPolicy: "strict" });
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
interface FixtureState { targets: any[] }
async function setup(handler?: (path: string, options: any, state: FixtureState) => unknown) {
  const state: FixtureState = { targets: [structuredClone(target), structuredClone(second)] };
  const h = await featureHarness("./features/execution-targets/index.ts", "createExecutionTargetsPage", async (path, options = {}) => {
    const custom = await handler?.(path, options, state); if (custom !== undefined) return custom;
    const method = options.method ?? "GET";
    if (path === "/ops/targets/test-logins") return { ...flags, logins: [] };
    if (path === "/ops/targets" && method === "GET") return { ...flags, targets: structuredClone(state.targets.filter(t => t.retiredAt === null)) };
    if (path === "/ops/targets" && method === "POST") {
      const { privateKey, knownHosts, confirmAcceptNew, expectedConfigVersion, ...config } = options.body;
      const saved = { ...target, ...config, configVersion: 1, retiredAt: null, credentialStatus: "configured", attestationStatus: "n/a" };
      state.targets.push(saved); return { ...flags, target: saved };
    }
    const profile = /^\/ops\/targets\/([^/?]+)(?:\?includeRetired=true)?$/.exec(path);
    if (profile) {
      const current = state.targets.find(t => t.targetId === profile[1]); if (!current) throw { status: 404 };
      if (method === "GET") return { ...flags, target: structuredClone(current) };
      const { privateKey, knownHosts, confirmAcceptNew, expectedConfigVersion, ...config } = options.body;
      if (expectedConfigVersion !== current.configVersion) throw { status: 409 };
      const saved = { ...current, ...config, configVersion: current.configVersion + 1, ...(method === "DELETE" ? { retiredAt: 10, enabled: false, credentialStatus: "inactive" } : {}) };
      state.targets = state.targets.map(t => t.targetId === saved.targetId ? saved : t); return { ...flags, target: saved };
    }
    if (path === "/ops/targets/lab/test-login") return { ...flags, login: { targetId: "lab", configVersion: 3, checkedAt: 100, status: "connected" } };
    throw new Error("Unexpected fixture request");
  });
  return Object.assign(h, { state });
}
type Harness = Awaited<ReturnType<typeof setup>>;
const writes = (h: Harness) => h.calls.filter(call => ["POST", "PATCH", "DELETE"].includes(call.options?.method));
const rowOf = (h: Harness, name = "Lab reader") => h.page.node.querySelectorAll("tr").find((tr: any) => tr.dataset.rowId !== undefined && tr.textContent.includes(name));
async function openRow(h: Harness, name = "Lab reader") { rowOf(h, name).click(); await flush(); h.button("编辑配置").click(); await flush(); }
async function edit(h: Harness) { await h.page.refresh(); await openRow(h); }
async function save(h: Harness) { h.button("保存").click(); await flush(); }
async function chooseKey(h: Harness, value = syntheticKey) {
  const control = h.byId("target-key-file"); (control as any).files = [new File([value], "fixture-key")];
  control.dispatch("change"); await flush(); return control;
}
async function pasteKey(h: Harness, value = syntheticKey) {
  const control = h.byId("target-private-key"), event = control.dispatch("paste", { clipboardData: { getData: () => value } });
  expect(event.defaultPrevented).toBe(true); await flush(); return control;
}

describe("machine table and login workflows", () => {
  test("private key file contents never enter a page control or visible text", async () => {
    const h = await setup(); await edit(h);
    const control = h.byId("target-key-file");
    expect(control.type).toBe("file"); expect(h.byId("target-private-key").type).toBe("password");
    expect(h.document.querySelectorAll("textarea")).toHaveLength(0);
    (control as any).files = [new File([syntheticKey], "fixture-key")]; control.dispatch("change"); await flush();
    expect(control.value).not.toContain(syntheticKey);
    expect(h.document.body.textContent).not.toContain(syntheticKey);
    await save(h); expect(writes(h)[0]?.options.body.privateKey).toBe(syntheticKey); h.dispose();
  });
  test("private key reads are bounded and report only static failures", async () => {
    const h = await setup(); await edit(h); const control = h.byId("target-key-file"); let reads = 0;
    (control as any).files = [{ size: 8193, text() { reads++; return Promise.resolve(syntheticKey); } }];
    control.dispatch("change"); await flush(); await save(h);
    expect(reads).toBe(0); expect(writes(h)).toHaveLength(0);
    (control as any).files = [{ size: 100, text() { return Promise.reject(new Error(syntheticKey)); } }];
    control.dispatch("change"); await flush(); await save(h);
    expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).not.toContain(syntheticKey); h.dispose();
  });
  test("a pending private key read blocks saving and an older selection cannot replace a newer one", async () => {
    const h = await setup(); await edit(h); const control = h.byId("target-key-file");
    const first = deferred<string>(), second = deferred<string>();
    (control as any).files = [{ size: 100, text: () => first.promise }]; control.dispatch("change");
    expect(h.button("保存").disabled).toBe(true); await save(h); expect(writes(h)).toHaveLength(0);
    (control as any).files = [{ size: 100, text: () => second.promise }]; control.dispatch("change");
    second.resolve(syntheticKey); await flush(); first.resolve("STALE_SYNTHETIC_KEY"); await flush();
    await save(h); expect(writes(h)[0]?.options.body.privateKey).toBe(syntheticKey); h.dispose();
  });
  test("closing an account page discards a private key read that finishes later", async () => {
    const h = await setup(); await edit(h); const control = h.byId("target-key-file"), pending = deferred<string>();
    (control as any).files = [{ size: 100, text: () => pending.promise }]; control.dispatch("change");
    h.page.dispose(); pending.resolve(syntheticKey); await flush();
    expect(control.value).toBe(""); expect(writes(h)).toHaveLength(0); expect(h.document.body.textContent).not.toContain(syntheticKey); h.dispose();
  });
  test("password-style paste keeps multiline key bytes intact without putting them in the DOM", async () => {
    const h = await setup(); await edit(h); const control = await pasteKey(h);
    expect(control.type).toBe("password"); expect(control.value).not.toContain(syntheticKey);
    expect(control.value).not.toContain("BEGIN"); expect(h.document.body.textContent).not.toContain(syntheticKey);
    await save(h); expect(writes(h)[0]?.options.body.privateKey).toBe(syntheticKey); expect(control.value).toBe(""); h.dispose();
  });
  test("pasting cancels a pending file import and clearing prevents its late result from restoring the key", async () => {
    const h = await setup(); await edit(h); const control = h.byId("target-key-file"), pending = deferred<string>();
    (control as any).files = [{ size: 100, text: () => pending.promise }]; control.dispatch("change");
    await pasteKey(h); pending.resolve("STALE_SYNTHETIC_KEY"); await flush();
    h.button("清除选择").click(); h.input("target-name", "No key rotation"); await save(h);
    expect(writes(h)[0]?.options.body).toEqual({ expectedConfigVersion: 3, displayName: "No key rotation" }); h.dispose();
  });
  test("oversized pasted keys block saving until the selection is cleared", async () => {
    const h = await setup(); await edit(h); await pasteKey(h, syntheticKey.repeat(200));
    expect(h.button("保存").disabled).toBe(true); expect(h.document.body.textContent).not.toContain(syntheticKey);
    h.button("清除选择").click(); expect(h.button("保存").disabled).toBe(false); await save(h);
    expect(writes(h)).toHaveLength(0); h.dispose();
  });
  test("a successful replacement clears a previous key-import error", async () => {
    const h = await setup(); await edit(h); await pasteKey(h, syntheticKey.repeat(200));
    expect(h.document.body.textContent).toContain("无法导入私钥");
    await pasteKey(h); expect(h.document.body.textContent).not.toContain("无法导入私钥");
    await save(h); expect(writes(h)[0]?.options.body.privateKey).toBe(syntheticKey); h.dispose();
  });
  test("selecting a machine row shows its detail without opening the editor, probing or reading Agents", async () => {
    const h = await setup(); await h.page.refresh();
    expect(h.page.node.querySelectorAll("tr")).toHaveLength(3);
    h.page.node.querySelectorAll("td")[1].click(); await flush();
    expect(h.document.querySelectorAll("dialog")).toHaveLength(0);
    expect(h.page.node.textContent).toContain("reader@lab.invalid:22"); expect(h.button("测试 SSH")).toBeTruthy();
    expect(h.calls.map(call => call.path)).toEqual(["/ops/targets", "/ops/targets/test-logins"]);
    h.button("编辑配置").click(); await flush();
    expect(h.byId("target-host").value).toBe("lab.invalid"); expect(h.byId("target-user").value).toBe("reader");
    expect(h.document.querySelectorAll("dialog")).toHaveLength(1);
    expect(h.document.querySelectorAll("input")).toHaveLength(6);
    expect(h.document.querySelectorAll("textarea")).toHaveLength(0);
    expect(h.calls.map(call => call.path)).toEqual(["/ops/targets", "/ops/targets/test-logins", "/ops/targets/lab"]);
    expect(writes(h)).toHaveLength(0); h.dispose();
  });
  test("page uses the shared skeleton: title, primary 添加机器, four-column table with status badges", async () => {
    const h = await setup(); await h.page.refresh();
    const node = h.page.node;
    expect(node.classList.contains("vl-page")).toBe(true); expect(node.querySelector("h1").textContent).toBe("执行机器");
    expect(node.querySelector(".vl-page-actions").querySelector(".primary").textContent).toBe("添加机器");
    expect(node.querySelectorAll("th").map((n: any) => n.textContent).filter(Boolean)).toEqual(["机器", "主机", "状态", "最近检查"]);
    expect(node.querySelectorAll(".vl-badge").map((n: any) => n.textContent)).toEqual(["未检查", "未检查"]);
    expect(node.querySelector(".vl-page-subtitle").textContent).toBe("2 台机器");
    expect(node.textContent).not.toContain("机器管理"); h.dispose();
  });
  test("detail 测试 SSH uses the saved version, flips the badge to 可连接 and shows when it was checked", async () => {
    const h = await setup(); await h.page.refresh(); rowOf(h).click(); await flush();
    h.button("测试 SSH").click(); await flush();
    expect(writes(h)[0]).toMatchObject({ path: "/ops/targets/lab/test-login", options: { body: { expectedConfigVersion: 3 } } });
    expect(rowOf(h).textContent).toContain("可连接"); expect(h.page.node.textContent).toContain("SSH 免密登录成功");
    h.dispose();
  });
  test("failed SSH test reads 不可连接 in Chinese and never leaks the exception", async () => {
    const h = await setup(path => path === "/ops/targets/lab/test-login" ? { ...flags, login: { targetId: "lab", configVersion: 3, checkedAt: 100, status: "failed" } } : undefined);
    await h.page.refresh(); rowOf(h).click(); await flush(); h.button("测试 SSH").click(); await flush();
    expect(rowOf(h).textContent).toContain("不可连接"); expect(h.page.node.textContent).toContain("无法免密登录"); h.dispose();
  });
  test("an empty list shows a sentence and 添加机器 instead of a bare table head", async () => {
    const h = await setup(); h.state.targets = []; await h.page.refresh();
    expect(h.page.node.textContent).toContain("还没有机器"); expect(h.page.node.querySelector(".vl-empty").querySelector(".primary").textContent).toBe("添加机器");
    h.dispose();
  });
  test("HTTP without randomUUID can open and save a new machine", async () => {
    const h = await setup(); await h.page.refresh();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const webCrypto = globalThis.crypto;
    try {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: { getRandomValues: webCrypto.getRandomValues.bind(webCrypto) } });
      h.button("添加机器").click(); await flush();
      expect(h.document.querySelectorAll("dialog")[0]?.open).toBe(true);
      h.input("target-host", "http.invalid"); h.input("target-user", "reader"); await pasteKey(h); await save(h);
      const id = writes(h)[0]?.options.body.targetId;
      expect(id).toMatch(/^machine-[a-f0-9-]+$/);
      expect(h.document.querySelectorAll("dialog")).toHaveLength(0);
    } finally { if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor); h.dispose(); }
  });
  test("failed modal opening shows a safe error and allows retry", async () => {
    const h = await setup(); await h.page.refresh();
    const create = h.document.createElement;
    let fail = true;
    h.document.createElement = (tag: string) => {
      const node = create(tag);
      if (tag === "dialog" && fail) node.showModal = () => { throw new Error(syntheticKey); };
      return node;
    };
    try {
      h.button("添加机器").click(); await flush();
      expect(h.page.node.textContent).toContain("无法打开机器配置，请重试或刷新页面。");
      expect(h.page.node.textContent).not.toContain(syntheticKey);
      expect(h.document.querySelectorAll("dialog")).toHaveLength(0);
      expect(h.button("添加机器").disabled).toBe(false);
      fail = false; h.button("添加机器").click(); await flush();
      expect(h.document.querySelectorAll("dialog")[0]?.open).toBe(true);
      expect(h.page.node.textContent).not.toContain("无法打开机器配置");
    } finally { h.dispose(); }
  });
  test("minimal creation chooses defaults and clears the private key after a confirmed response", async () => {
    const h = await setup(); await h.page.refresh(); h.button("添加机器").click(); await flush();
    h.input("target-host", "lab.invalid"); h.input("target-user", "developer"); await pasteKey(h);
    const key = h.byId("target-private-key"); await save(h);
    expect(writes(h)[0]?.options.body).toMatchObject({ expectedConfigVersion: 0, host: "lab.invalid", user: "developer", displayName: "developer@lab.invalid", privateKey: syntheticKey, port: 22, hostKeyPolicy: "accept-new", confirmAcceptNew: true, enforcement: "supervised", pathScopes: [] });
    expect(key.value).toBe(""); expect(h.document.querySelectorAll("dialog")).toHaveLength(0);
    expect(h.page.node.textContent).toContain("developer@lab.invalid"); expect(h.page.node.textContent).not.toContain("免密登录成功"); h.dispose();
  });
  test("unchanged edits are a no-op; replacing a key preserves legacy configuration", async () => {
    const h = await setup(); await edit(h); await save(h); expect(writes(h)).toHaveLength(0);
    expect(h.document.querySelectorAll("dialog")).toHaveLength(0);
    await openRow(h);
    const key = await chooseKey(h); await save(h);
    expect(writes(h)[0]?.options.body).toEqual({ expectedConfigVersion: 3, privateKey: syntheticKey }); expect(key.value).toBe(""); h.dispose();
  });
  test("editing a machine address prepares fresh trust for the new endpoint", async () => {
    const h = await setup(); await edit(h); h.input("target-host", "other.invalid"); await save(h);
    expect(writes(h)[0]?.options.body).toMatchObject({ host: "other.invalid", hostKeyPolicy: "accept-new", hostKeyFingerprints: [], knownHosts: null, confirmAcceptNew: true }); h.dispose();
  });
  test("a failed save preserves its draft and never displays sensitive exceptions", async () => {
    let attempts = 0; const h = await setup((path, options) => { if (path === "/ops/targets/lab" && options.method === "PATCH" && ++attempts === 1) throw new Error(syntheticKey); });
    await edit(h); h.input("target-name", "Intended name"); await chooseKey(h); await save(h);
    expect(h.byId("target-name").value).toBe("Intended name"); expect(h.byId("target-private-key").value).not.toContain(syntheticKey);
    expect(h.document.body.textContent).not.toContain(syntheticKey); await save(h); expect(writes(h)).toHaveLength(2);
    expect(writes(h)[1]?.options.body.privateKey).toBe(syntheticKey); h.dispose();
  });
  test("a version conflict keeps the draft and requires review before retrying", async () => {
    let first = true; const h = await setup((path, options, state) => { if (path === "/ops/targets/lab" && options.method === "PATCH" && first) { first = false; state.targets[0] = { ...state.targets[0], configVersion: 7, host: "changed.invalid" }; throw { status: 409 }; } });
    await edit(h); h.input("target-name", "My draft"); await save(h); expect(h.button("保存").disabled).toBe(true);
    h.button("重新读取配置").click(); await flush(); expect(h.document.body.textContent).toContain("changed.invalid"); expect(writes(h)).toHaveLength(1);
    h.button("接受最新版本并保留草稿").click(); await flush(); expect(h.byId("target-name").value).toBe("My draft");
    await save(h); expect(writes(h)[1]?.options.body.expectedConfigVersion).toBe(7); h.dispose();
  });
  test("accepting a new machine version updates untouched visible and hidden fields before retry", async () => {
    let first = true;
    const h = await setup((path, options, state) => {
      if (path === "/ops/targets/lab" && options.method === "PATCH" && first) {
        first = false; state.targets[0] = { ...state.targets[0], configVersion: 7, host: "changed.invalid", pathScopes: ["/other"], limits: { ...target.limits, timeoutMs: 1000 } }; throw { status: 409 };
      }
    });
    await edit(h); h.input("target-name", "My draft"); await save(h);
    h.button("重新读取配置").click(); await flush(); h.button("接受最新版本并保留草稿").click(); await flush();
    expect(h.byId("target-host").value).toBe("changed.invalid"); expect(h.byId("target-name").value).toBe("My draft");
    await save(h); expect(writes(h)[1]?.options.body).toEqual({ expectedConfigVersion: 7, displayName: "My draft" }); h.dispose();
  });
  test("login testing is explicit, uses the saved version and invalidates success after editing", async () => {
    const h = await setup(); await edit(h); h.input("target-name", "Draft"); h.button("测试免密登录").click(); await flush(); expect(writes(h)).toHaveLength(0);
    h.input("target-name", "Lab reader"); h.button("测试免密登录").click(); await flush();
    expect(writes(h)[0]?.options.body).toEqual({ expectedConfigVersion: 3 }); expect(h.document.body.textContent).toContain("免密登录成功");
    h.input("target-name", "Changed"); await save(h); expect(h.page.node.textContent).not.toContain("免密登录成功"); h.dispose();
  });
  test("unmatched or malformed test receipts cannot claim successful login", async () => {
    const h = await setup(path => path.endsWith("/test-login") ? { ...flags, login: { targetId: "lab", configVersion: 2, checkedAt: 100, status: "connected" } } : undefined);
    await edit(h); h.button("测试免密登录").click(); await flush(); expect(h.document.body.textContent).not.toContain("免密登录成功"); h.dispose();
  });
  test("reading a newer machine updates the table and clears the old successful login", async () => {
    const h = await setup(); await edit(h); h.button("测试免密登录").click(); await flush(); h.button("取消").click(); await flush();
    expect(h.page.node.textContent).toContain("免密登录成功");
    h.state.targets[0] = { ...h.state.targets[0], host: "new.invalid", configVersion: 4 };
    await openRow(h);
    expect(h.byId("target-host").value).toBe("new.invalid");
    expect(h.page.node.querySelector("table").textContent).toContain("new.invalid");
    expect(h.page.node.querySelector("table").textContent).not.toContain("免密登录成功"); h.dispose();
  });
  test("removal is confirmed and removes only the chosen row", async () => {
    const h = await setup(); await edit(h); h.button("移除机器").click(); await flush(); expect(writes(h)).toHaveLength(0);
    h.button("确认移除").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedConfigVersion: 3 });
    expect(h.page.node.querySelectorAll("tr")).toHaveLength(2); expect(h.page.node.textContent).toContain("Lab writer"); h.dispose();
  });
  test("failed reads preserve visible facts but prevent edits and never expose secrets", async () => {
    let bad = false; const h = await setup(path => bad && path === "/ops/targets" ? { ...flags, targets: [{ ...target, privateKey: syntheticKey }] } : undefined);
    await h.page.refresh(); bad = true; await h.page.refresh(); expect(h.page.node.textContent).toContain("数据已过期");
    rowOf(h).click(); await flush(); expect(h.button("编辑配置").disabled).toBe(true); expect(h.document.body.textContent).not.toContain(syntheticKey); h.dispose();
  });
  test("busy and account-scope fences prevent duplicate writes and clear detached secrets", async () => {
    const pending = deferred<unknown>(); const h = await setup((path, options) => path === "/ops/targets/lab" && options.method === "PATCH" ? pending.promise : undefined);
    await edit(h); const key = await chooseKey(h), button = h.button("保存"); await save(h); button.click(); await flush();
    expect(writes(h)).toHaveLength(1); expect(await h.page.beforeLeave()).toBe(false);
    h.page.dispose(); expect(key.value).toBe(""); expect(writes(h)[0]?.options.signal.aborted).toBe(true);
    pending.resolve({ ...flags, target: { ...target, configVersion: 4 } }); await flush(); expect(h.page.node.textContent).toBe(""); expect(h.notices).toHaveLength(0); h.dispose();
  });
  test("discarding a dirty modal clears its key while keeping drafts until explicitly discarded", async () => {
    const h = await setup(); await edit(h); const key = await chooseKey(h);
    h.button("取消").click(); await flush(); h.button("保留草稿").click(); await flush(); expect(h.page.isDirty()).toBe(true); expect(key.value).not.toContain(syntheticKey);
    h.button("取消").click(); await flush(); h.button("放弃草稿").click(); await flush(); expect(key.value).toBe(""); expect(h.document.querySelectorAll("dialog")).toHaveLength(0); h.dispose();
  });
});

test("refresh restores a saved login receipt without executing a login test", async () => {
  const h = await setup(path => path === "/ops/targets/test-logins" ? { ...flags, logins: [{ targetId: "lab", configVersion: 3, checkedAt: 100, status: "connected" }] } : undefined);
  await h.page.refresh();
  expect(rowOf(h).textContent).toContain("可连接");
  expect(writes(h)).toHaveLength(0); h.dispose();
});
