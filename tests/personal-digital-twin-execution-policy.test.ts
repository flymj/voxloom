import { expect, test } from "bun:test";
import { allowsTrustedTwinHostExecution } from "../src/accounts/personal-tools/digital-twin/execution-policy.ts";

test("personal host execution requires consent, nonroot local mode and a live owner pin or explicit multi-user opt-in", () => {
  const allowed = { owner: "alice", soleOwner: "alice", multiUser: false, authorized: true, uid: 501, euid: 501, executorMode: "local" as const, dedicated: false, inProcess: false, rehearsal: false };
  expect(allowsTrustedTwinHostExecution(allowed)).toBe(true);
  for (const change of [{ authorized: false }, { uid: 0 }, { uid: null }, { euid: 0 }, { euid: null }, { executorMode: "isolated" as const }, { dedicated: true }, { inProcess: true }, { rehearsal: true }, { soleOwner: "bob" }, { soleOwner: null }]) expect(allowsTrustedTwinHostExecution({ ...allowed, ...change })).toBe(false);
  expect(allowsTrustedTwinHostExecution({ ...allowed, soleOwner: null, multiUser: true })).toBe(true);
});

test('explicit operator owner pin authorizes only that owner even with multiple accounts', () => {
 const base={owner:'alice',soleOwner:null,multiUser:false,authorized:true,uid:501,euid:501,executorMode:'local' as const,dedicated:false,inProcess:false,rehearsal:false,explicitOwner:'alice'};
 expect(allowsTrustedTwinHostExecution(base)).toBe(true);
 expect(allowsTrustedTwinHostExecution({...base,owner:'bob'})).toBe(false);
 expect(allowsTrustedTwinHostExecution({...base,authorized:false})).toBe(false);
});
