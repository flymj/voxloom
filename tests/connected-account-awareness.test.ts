import { expect, test } from "bun:test";
import { connectedAccountAwareness, connectedAccountContext } from "../src/accounts/personal-tools/account-awareness.ts";
import type { RunPluginSnapshot } from "../src/accounts/personal-tools/plugin-snapshots.ts";
import type { PersonalAccountView } from "../src/accounts/personal-tools/model.ts";

const snapshot:RunPluginSnapshot={runId:"run",initiatorUserId:"initiator",entries:["a1","dws","github"].map(pluginId=>({ref:{pluginId,version:"1.0.0",digest:"a".repeat(64)},dependencyBindingRef:null,installationGrantGeneration:1,config:{},accountGeneration:99,skillIds:[`${pluginId}:usage`],commandBindings:[],preparation:null}))};

function account(provider: PersonalAccountView["provider"], patch: Partial<PersonalAccountView> = {}): PersonalAccountView {
  return { provider, generation: 99, state: "connected", checkedAt: 123,
    identity: { subjectId: "SECRET-SUBJECT", displayName: "SECRET-NAME", organizationId: "SECRET-ORG" },
    capabilities: (provider === "a1" ? ["a1", "acode"] as const : [provider]).map(id => ({ id, ready: true, reason: null })),
    runtime: { runMode: "unsandboxed", ready: true, reason: null }, ...patch };
}

test("registered services carry builtin docs independently of connection, never private account data", () => {
  const view = connectedAccountAwareness({ snapshot, accounts: [account("dws", { state: "expired", capabilities: [{ id: "dws", ready: false, reason: "SECRET-REASON /private/account" }] })], nativeBridge: false, allowedActionIds: [] });
  expect(view.services.map(row => row.provider)).toEqual(["a1", "dws", "github"]);
  expect(view.services.every(row => row.skill.name === `${row.provider}:usage`)).toBe(true);
  expect(view.services.find(row => row.provider === "dws")).toMatchObject({ connection: "expired", native_cli: null, personal_actions: [] });
  expect(view.services.find(row => row.provider === "github")).toMatchObject({ connection: "not_connected", skill: { reference: "SKILL.md" } });
  const text = connectedAccountContext(view);
  for (const privateText of ["SECRET", "/private/account", "generation", "subjectId", "checkedAt"]) expect(text).not.toContain(privateText);
});

test("native route needs the current bridge, a connected ready account and a ready provider runtime", () => {
  const accounts = [account("github"), account("dws", { runtime: { runMode: "sandboxed", ready: false, reason: "runtime_unavailable" } }), account("a1", { runtime: undefined })];
  const live = connectedAccountAwareness({ snapshot, accounts, nativeBridge: true, allowedActionIds: [] });
  expect(live.services.map(row => [row.provider, row.native_cli])).toEqual([["a1", null], ["dws", null], ["github", "gh"]]);
  expect(connectedAccountAwareness({ snapshot, accounts, nativeBridge: false, allowedActionIds: [] }).services.every(row => row.native_cli === null)).toBe(true);
  for (const state of ["revoking", "expired", "not_connected", "unsupported"] as const) {
    expect(connectedAccountAwareness({ snapshot, accounts: [account("github", { state })], nativeBridge: true, allowedActionIds: [] }).services.find(row => row.provider === "github")!.native_cli).toBeNull();
  }
});

test("legacy entry lists only this run's allowed actions with the matching ready capability", () => {
  const view = connectedAccountAwareness({ snapshot, accounts: [account("a1", { capabilities: [{ id: "a1", ready: true, reason: null }, { id: "acode", ready: false, reason: null }] }), account("dws")], nativeBridge: false,
    allowedActionIds: ["a1.workitem.get", "acode.project.get", "dws.doc.search"] });
  expect(view.services.find(row => row.provider === "a1")!.personal_actions).toEqual(["a1.workitem.get"]);
  expect(view.services.find(row => row.provider === "dws")!.personal_actions).toEqual(["dws.doc.search"]);
  expect(view.services.find(row => row.provider === "github")!.personal_actions).toEqual([]);
});

test("rehearsal never advertises real account execution", () => {
  const view = connectedAccountAwareness({ snapshot, accounts: [account("dws")], nativeBridge: true, allowedActionIds: ["dws.doc.search"], rehearsal: true });
  expect(view.rehearsal).toBe(true);
  expect(view.services.every(row => row.native_cli === null && row.personal_actions.length === 0)).toBe(true);
});


test("missing capture and captured-null never advertise later account routes",()=>{
 expect(connectedAccountAwareness({accounts:[account("github")],nativeBridge:true,allowedActionIds:[]}).services).toEqual([]);
 const old=structuredClone(snapshot);old.entries.forEach(e=>e.accountGeneration=null);
 expect(connectedAccountAwareness({snapshot:old,accounts:[account("github")],nativeBridge:true,allowedActionIds:[]}).services.every(e=>e.native_cli===null)).toBe(true);
});
