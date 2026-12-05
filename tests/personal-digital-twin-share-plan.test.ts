import { expect, test } from "bun:test";
import { TwinSharePlanner } from "../src/accounts/personal-tools/digital-twin/share-plan.ts";
import { TwinResourceAuthority } from "../src/accounts/personal-tools/digital-twin/resource-authority.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("confirmation is bound to current owner, group revision and actual resource evidence", async () => {
  let version = "v1", revision = 1;
  const scope = { plugins: [{ pluginId: "dws", requestedLevel: "write" as const, confirmedLevel: "write" as const }], mcp: [], skills: { items: [], maxLevel: "read" as const }, confirmations: [] };
  const planner = new TwinSharePlanner({ snapshot: () => ({ configRevision: 1, groupRevision: revision, identity: "bound", agentRevision: 1, knowledgeFingerprint: "knowledge-v1" }),
    prepare: async () => ({ scope, proof: version, preview: ["DWS · 写"] }), current: (_owner, _group, proof) => proof === version,
    commit: (_owner, _group, expected, value) => { if (expected !== revision) throw Error("stale"); revision++; return value; }, now: () => 100 });
  const plan = await planner.plan("owner", "group", { plugins: [{ id: "dws", level: "write" }], skills: [], mcp: [] });
  expect(plan.preview).toEqual(["DWS · 写"]);
  await expect(planner.confirm("other", "group", plan.token)).rejects.toThrow();
  version = "v2"; await expect(planner.confirm("owner", "group", plan.token)).rejects.toThrow();
  const fresh = await planner.plan("owner", "group", { plugins: [{ id: "dws", level: "write" }], skills: [], mcp: [] });
  expect(await planner.confirm("owner", "group", fresh.token)).toEqual(scope);
  await expect(planner.confirm("owner", "group", fresh.token)).rejects.toThrow();
});
test("missing server resource evidence denies a nonempty scope while an empty scope remains usable", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-resource-")));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  try {
    const authority = new TwinResourceAuthority(control, resolvePaths(root), { list: () => [], tools: async () => ({ ok: false, reason: "unknown_server" }) } as never);
    const empty = { plugins: [], mcp: [], confirmations: [], skills: { items: [], maxLevel: "read" as const }, fingerprint: "x" };
    expect(authority.current("owner", empty)).toBe(true);
    expect(authority.current("owner", { ...empty, plugins: [{ pluginId: "dws", confirmedLevel: "read" }] })).toBe(false);
    expect(authority.issue("owner", { ...empty, plugins: [{ pluginId: "dws", confirmedLevel: "read" }] })).toBe("changed");
  } finally { control.close(); rmSync(root, { recursive: true, force: true }); }
});

test("DWS sharing fingerprints follow the connected identity of this twin across changes to the default account", async () => {
  const {Database} = await import("bun:sqlite"), {randomUUID} = await import("node:crypto");
  const {installBuiltinFixture, removeBuiltinFixture} = await import("./helpers/plugin-builtins.ts");
  const {newDwsSlot} = await import("../src/accounts/personal-tools/dws-connections.ts");
  const root=realpathSync(mkdtempSync(join(tmpdir(),"twin-share-profiles-"))), owner=randomUUID(), other=newDwsSlot();
  const control=PersonalControlStore.open(root,{isUserEnabled:()=>true}), db=new Database(join(root,"control/personal-tools.sqlite"));
  try {
    installBuiltinFixture(control,owner,"dws");
    const connect=(slot:string,organizationId:string)=>{
      const handle=control.claimProvider(owner,slot,"auth"), attempt=randomUUID(), {generation}=control.beginCandidate(handle,attempt);
      control.activateCandidate(handle,attempt,generation,{subjectId:"engineer",organizationId,displayName:"Engineer"},[{id:"dws",ready:true,reason:null}]);
      control.releaseClaim(handle); return {ownerAccountId:owner,organizationId,subjectId:"engineer",generation};
    };
    const a=connect("dws","org-a"), b=connect(other,"org-b");
    const authority=new TwinResourceAuthority(control,resolvePaths(root),{list:()=>[],tools:async()=>({ok:false as const,reason:"unknown_server" as const})} as never);
    const request={plugins:[{id:"dws",level:"read" as const}],skills:[],mcp:[]};
    const sa=await authority.prepare(owner,request,a), sb=await authority.prepare(owner,request,b);
    expect(sa.proof).not.toBe(sb.proof);
    const scope={...sb.scope,fingerprint:"test"};
    expect(authority.current(owner,scope,a)).toBe(false);
    expect(authority.current(owner,scope,b)).toBe(true);
    db.query("DELETE FROM personal_accounts WHERE user_id=? AND provider=?").run(owner,"dws");
    expect(authority.current(owner,scope,b)).toBe(true);
    db.query("DELETE FROM personal_accounts WHERE user_id=? AND provider=?").run(owner,other);
    expect(authority.current(owner,scope,b)).toBe(false);
  } finally { db.close();control.close();removeBuiltinFixture(root); }
});
