import { expect, test } from "bun:test";
import { connectedAccountAwareness, connectedAccountContext } from "../src/accounts/personal-tools/account-awareness.ts";
import type { PersonalAccountView } from "../src/accounts/personal-tools/model.ts";

function account(provider: PersonalAccountView["provider"], patch: Partial<PersonalAccountView> = {}): PersonalAccountView {
  return { provider, generation: 99, state: "connected", checkedAt: 123,
    identity: { subjectId: "SECRET-SUBJECT", displayName: "SECRET-NAME", organizationId: "SECRET-ORG" },
    capabilities: (provider === "a1" ? ["a1", "acode"] as const : [provider]).map(id => ({ id, ready: true, reason: null })),
    runtime: { runMode: "unsandboxed", ready: true, reason: null }, ...patch };
}

test("registered services carry builtin docs independently of connection, never private account data", () => {
  const view = connectedAccountAwareness({ accounts: [account("dws", { state: "expired", capabilities: [{ id: "dws", ready: false, reason: "SECRET-REASON /private/account" }] })], nativeBridge: false, allowedActionIds: [] });
  expect(view.services.map(row => row.provider)).toEqual(["a1", "dws", "github"]);
  expect(view.services.every(row => row.skill.name === "voxloom-connected-accounts")).toBe(true);
  expect(view.services.find(row => row.provider === "dws")).toMatchObject({ connection: "expired", native_cli: null, personal_actions: [] });
  expect(view.services.find(row => row.provider === "github")).toMatchObject({ connection: "not_connected", skill: { reference: "references/github.md" } });
  const text = connectedAccountContext(view);
  for (const privateText of ["SECRET", "/private/account", "generation", "subjectId", "checkedAt"]) expect(text).not.toContain(privateText);
});

test("native route needs the current bridge, a connected ready account and a ready provider runtime", () => {
  const accounts = [account("github"), account("dws", { runtime: { runMode: "sandboxed", ready: false, reason: "runtime_unavailable" } }), account("a1", { runtime: undefined })];
  const live = connectedAccountAwareness({ accounts, nativeBridge: true, allowedActionIds: [] });
  expect(live.services.map(row => [row.provider, row.native_cli])).toEqual([["a1", null], ["dws", null], ["github", "gh"]]);
  expect(connectedAccountAwareness({ accounts, nativeBridge: false, allowedActionIds: [] }).services.every(row => row.native_cli === null)).toBe(true);
  for (const state of ["revoking", "expired", "not_connected", "unsupported"] as const) {
    expect(connectedAccountAwareness({ accounts: [account("github", { state })], nativeBridge: true, allowedActionIds: [] }).services.find(row => row.provider === "github")!.native_cli).toBeNull();
  }
});

test("legacy entry lists only this run's allowed actions with the matching ready capability", () => {
  const view = connectedAccountAwareness({ accounts: [account("a1", { capabilities: [{ id: "a1", ready: true, reason: null }, { id: "acode", ready: false, reason: null }] }), account("dws")], nativeBridge: false,
    allowedActionIds: ["a1.workitem.get", "acode.project.get", "dws.doc.search"] });
  expect(view.services.find(row => row.provider === "a1")!.personal_actions).toEqual(["a1.workitem.get"]);
  expect(view.services.find(row => row.provider === "dws")!.personal_actions).toEqual(["dws.doc.search"]);
  expect(view.services.find(row => row.provider === "github")!.personal_actions).toEqual([]);
});

test("rehearsal never advertises real account execution", () => {
  const view = connectedAccountAwareness({ accounts: [account("dws")], nativeBridge: true, allowedActionIds: ["dws.doc.search"], rehearsal: true });
  expect(view.rehearsal).toBe(true);
  expect(view.services.every(row => row.native_cli === null && row.personal_actions.length === 0)).toBe(true);
});
