import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  registerPersonalInspection, preparePersonalActionPolicy,
} from "@aerie/agent-core/general-personal-tools";
import { listPersonalActions, preparePersonalAction } from "../src/accounts/personal-tools/actions.ts";
import { catalogAction } from "../src/accounts/personal-tools/control-validation.ts";
import { PERSONAL_ACTION_CATALOG_REVISION, type PersonalActionId } from "../src/accounts/personal-tools/model.ts";
import {
  canonicalJson, defaultPersonalTaskPolicy, generalPolicyInput, personalAdapterDefinition,
  personalInspectionCatalog, personalInspectionMethods, registerVoxPersonalInspection,
  type PersonalReadinessReader,
} from "../src/accounts/personal-tools/runtime-catalog.ts";

const IDS = listPersonalActions().map((a) => a.actionId);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const noop = async () => ({ state: "connected", capabilityReady: true, reason: null }) as const;
const context = (over: Record<string, unknown> = {}) => ({
  provider_id: "personal-inspection", subject_id: "subject-x", subject_revision: 1, session_id: "session-1",
  run_id: "run-1", client_request_id: "client-1", origin_client_request_id: "client-0", call_id: "call-1",
  signal: new AbortController().signal, ...over,
}) as never;

describe("personal inspection catalog", () => {
  test("covers all seven actions 1:1 with catalogAction", () => {
    const catalog = personalInspectionCatalog();
    expect(catalog.revision).toBe(String(PERSONAL_ACTION_CATALOG_REVISION));
    expect(catalog.actions.map((a) => a.semantic.actionId)).toEqual(IDS);
    expect(IDS.length).toBe(7);
    for (const action of catalog.actions) {
      const id = action.semantic.actionId as PersonalActionId;
      expect(action.semantic).toEqual(JSON.parse(JSON.stringify(catalogAction(id))));
      expect(action.executable).toEqual({
        actionId: id, adapterId: "voxloom.personal-actions", adapterRevision: `catalog-${PERSONAL_ACTION_CATALOG_REVISION}`,
        requiredCapability: catalogAction(id).requiredCapability, implementationDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    }
  });

  test("passes Runtime registerPersonalInspection validation", () => {
    const token = registerVoxPersonalInspection({ readiness: noop });
    expect(token.kind).toBe("personal-inspection.v1");
    expect(registerPersonalInspection({ catalog: personalInspectionCatalog(), readiness: async () => ({}), preview: async () => ({}) }).kind)
      .toBe("personal-inspection.v1");
  });

  test("catalog is JSON-only and returns fresh copies", () => {
    const first = personalInspectionCatalog();
    expect(JSON.parse(JSON.stringify(first))).toEqual(first);
    (first.actions[0]!.semantic as Record<string, unknown>).title = "mutated";
    expect(personalInspectionCatalog().actions[0]!.semantic.title).not.toBe("mutated");
  });

  test("digest is stable, distinct per action, and equals SHA-256 of canonical definition JSON", () => {
    const a = personalInspectionCatalog().actions.map((x) => x.executable.implementationDigest);
    expect(personalInspectionCatalog().actions.map((x) => x.executable.implementationDigest)).toEqual(a);
    expect(new Set(a).size).toBe(7);
    IDS.forEach((id, i) => expect(a[i]).toBe(sha(canonicalJson(personalAdapterDefinition(id)))));
  });

  test("digest changes when the argv template or target rules change (modified copy, actions.ts untouched)", () => {
    const original = personalInspectionCatalog().actions;
    for (const [index, id] of IDS.entries()) {
      const base = original[index]!.executable.implementationDigest;
      const argvChanged = structuredClone(personalAdapterDefinition(id));
      argvChanged.probes[0]!.argv.push("--extra");
      expect(sha(canonicalJson(argvChanged))).not.toBe(base);
      const targetChanged = structuredClone(personalAdapterDefinition(id));
      targetChanged.probes[0]!.targetSummary += "!";
      expect(sha(canonicalJson(targetChanged))).not.toBe(base);
    }
    // Injected preparer simulating an edited template yields a different definition.
    const edited = personalAdapterDefinition("dws.doc.fetch", (id, args) => {
      const prepared = preparePersonalAction(id, args);
      return { ...prepared, argv: [...prepared.argv.slice(0, -2), "-f", "yaml"] };
    });
    expect(sha(canonicalJson(edited))).not.toBe(original[IDS.indexOf("dws.doc.fetch")]!.executable.implementationDigest);
  });

  test("definition excludes user data, credentials and per-machine paths", () => {
    const text = canonicalJson(IDS.map((id) => personalAdapterDefinition(id)));
    expect(text).not.toMatch(/\/home\/|\/workspace\/|token|secret|password|cookie/i);
  });

  test("canonicalJson sorts keys deterministically", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

describe("generalPolicyInput and default policy", () => {
  test("default policy lists every catalog action at the current revision", () => {
    expect(defaultPersonalTaskPolicy()).toEqual({ revision: 1, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds: [...IDS].sort() });
  });

  test("maps the three modes; writes only in controlled_write", () => {
    const policy = defaultPersonalTaskPolicy();
    expect(generalPolicyInput(policy)).toEqual({ mode: "general", revision: "1", allowedActionIds: policy.actionIds, writeActionIds: [] });
    expect(generalPolicyInput(policy, "read_only").writeActionIds).toEqual([]);
    expect(generalPolicyInput(policy, "read_only").mode).toBe("read_only");
    expect(generalPolicyInput(policy, "controlled_write")).toEqual({
      mode: "controlled_write", revision: "1", allowedActionIds: policy.actionIds, writeActionIds: ["dws.todo.self.create"] });
  });

  test("controlled_write lists only writes that policy allows", () => {
    const reads = { revision: 7, catalogRevision: PERSONAL_ACTION_CATALOG_REVISION, actionIds: ["dws.doc.search"] as PersonalActionId[] };
    expect(generalPolicyInput(reads, "controlled_write")).toEqual({
      mode: "controlled_write", revision: "7", allowedActionIds: ["dws.doc.search"], writeActionIds: [] });
  });

  test("all three modes are accepted by Runtime preparePersonalActionPolicy", () => {
    const inspection = registerVoxPersonalInspection({ readiness: noop });
    for (const mode of ["general", "read_only", "controlled_write"] as const) {
      expect(preparePersonalActionPolicy({ policy: generalPolicyInput(defaultPersonalTaskPolicy(), mode), inspection }).kind)
        .toBe("personal-action-policy.v1");
    }
  });
});

describe("inspection methods", () => {
  test("preview returns only preparePersonalAction summaries and is JSON-safe", async () => {
    const methods = personalInspectionMethods({ readiness: noop });
    const out = await methods.preview(context(), { actionId: "dws.todo.self.create", arguments: { title: "Ship it", dueAt: "2026-10-04T09:30:00+08:00" } });
    const prepared = preparePersonalAction("dws.todo.self.create", { title: "Ship it", dueAt: "2026-10-04T09:30:00+08:00" });
    expect(out).toEqual({ valid: true, actionId: "dws.todo.self.create", effect: "write", approvalClass: "caller_exact",
      targetSummary: prepared.targetSummary, effectSummary: prepared.effectSummary });
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
    expect(JSON.stringify(out)).not.toContain("--task");
  });

  test("preview uses only the preparer and never anything else; invalid arguments fail safely", async () => {
    const calls: unknown[] = [];
    const methods = personalInspectionMethods({ readiness: noop, preview: (id, args) => { calls.push([id, args]); return preparePersonalAction(id, args); } });
    await methods.preview(context(), { actionId: "dws.doc.search", arguments: { query: "x" } });
    expect(calls).toEqual([["dws.doc.search", { query: "x" }]]);
    const bad = await methods.preview(context(), { actionId: "dws.doc.search", arguments: { query: "" } });
    expect(bad).toEqual({ valid: false, actionId: "dws.doc.search", reason: "invalid_arguments" });
    await expect(methods.preview(context(), { actionId: "not.an.action", arguments: {} })).rejects.toThrow("personal_inspection_invalid");
  });

  test("readiness reader receives only the trusted run identity and ignores model-supplied identity", async () => {
    const seen: unknown[] = [];
    const reader: PersonalReadinessReader = async (trusted, actionId) => {
      seen.push([trusted, actionId]);
      return { state: "not_connected", capabilityReady: false, reason: "account_not_connected" };
    };
    const methods = personalInspectionMethods({ readiness: reader });
    const out = await methods.readiness(context(), { actionId: "dws.doc.fetch", userId: "victim", runId: "other", clientRequestId: "other", subject_id: "victim" });
    expect(seen).toEqual([[{ runId: "run-1", clientRequestId: "client-1", originClientRequestId: "client-0" }, "dws.doc.fetch"]]);
    expect(out).toEqual({ actionId: "dws.doc.fetch", provider: "dws", state: "not_connected", capabilityReady: false, reason: "account_not_connected" });
    expect(JSON.stringify(out)).not.toContain("victim");
  });

  test("readiness output keeps only known fields (no credentials leak from the reader)", async () => {
    const leaky = (async () => ({ state: "connected", capabilityReady: true, reason: null, accessToken: "tok-secret", identity: { subjectId: "u" } })) as unknown as PersonalReadinessReader;
    const out = await personalInspectionMethods({ readiness: leaky }).readiness(context(), { actionId: "a1.workitem.get" });
    expect(out).toEqual({ actionId: "a1.workitem.get", provider: "a1", state: "connected", capabilityReady: true, reason: null });
    expect(JSON.stringify(out)).not.toContain("tok-secret");
  });

  test("readiness rejects unknown actions and malformed reader results without echoing detail", async () => {
    const methods = personalInspectionMethods({ readiness: noop });
    await expect(methods.readiness(context(), { actionId: "nope" })).rejects.toThrow("personal_inspection_invalid");
    const bad = personalInspectionMethods({ readiness: (async () => ({ state: "weird" })) as unknown as PersonalReadinessReader });
    await expect(bad.readiness(context(), { actionId: "a1.workitem.get" })).rejects.toThrow("personal_inspection_invalid");
  });
});

 test("production catalog omits legacy actions without an execution driver", () => {
 const c=personalInspectionCatalog(["dws.doc.fetch", "dws.doc.search", "dws.todo.self.create"]);
 expect(c.actions.map(a=>a.semantic.actionId).sort()).toEqual(["dws.doc.fetch", "dws.doc.search", "dws.todo.self.create"]);
 });
