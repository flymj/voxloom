import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinHost } from "../src/accounts/personal-tools/digital-twin/composition.ts";
import * as composition from "../src/accounts/personal-tools/digital-twin/composition.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const owner = "11111111-1111-4111-8111-111111111111";
test("the owner group facade shows only the current identity without deleting history", async () => {
  const path=realpathSync(mkdtempSync(join(tmpdir(),"twin-host-groups-"))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true}),store=control.digitalTwins();
  const first={ownerAccountId:owner,organizationId:"org",subjectId:"person",generation:1};
  const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error("unused");}},{list:()=>[]});
  try {
    store.saveConfig(owner,{agentId:"own",identity:first},0);
    const [old]=store.saveCandidates(first,[{conversationId:"room",name:"Old"}],1);store.selectGroups(first,[old!.id],2);
    const current={...first,generation:2};store.saveConfig(owner,{agentId:"own",identity:current},1);
    const [next]=store.saveCandidates(current,[{conversationId:"room",name:"New"}],3);store.selectGroups(current,[next!.id],4);
    expect(await host.groups(owner)).toMatchObject([{name:"New"}]);expect(store.listGroups(owner)).toHaveLength(2);
  } finally {await host.stop();host.close();control.close();rmSync(path,{recursive:true,force:true});}
});
test("resource preparation failures become terminal, visible admission refusals", async () => {
  const guard = (composition as any).guardTwinAdmission; expect(typeof guard).toBe("function");
  let calls = 0;
  const admission = guard({ admit: async () => { calls++; return { taskId: "task" }; }, cancel: async () => {}, result: async () => ({ status: "failed", text: null }) }, async () => "unavailable");
  await expect(admission.admit({ group: {}, trigger: {}, context: [] })).rejects.toMatchObject({ reason: "resource_unavailable" });
  expect(calls).toBe(0);
});
test("host derives config identity from connected DWS and starts disabled", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-host-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  try {
    installBuiltinFixture(control, owner, "dws");
    const claim = control.claimProvider(owner, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
    control.activateCandidate(claim, attempt, candidate.generation, { subjectId: "subject", organizationId: "org", displayName: "Owner" }, [{ id: "dws", ready: true, reason: null }]);
    control.releaseClaim(claim);
    const host = new TwinHost(control, { twinAdmissionPort: () => { throw Error("not started"); } }, { list: () => [{ ownerAccountId: owner, agentId: "own", revision: 1, kind: "local" }] });
    expect(await host.saveConfig(owner, { agentId: "own", enabled: false, expectedRevision: 0 })).toEqual({ agentId: "own", enabled: false, revision: 1 });
    expect(control.digitalTwins().getConfig(owner)?.identity).toEqual({ ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: candidate.generation });
    await expect(host.saveConfig(owner, { agentId: "other", enabled: false, expectedRevision: 1 })).rejects.toThrow();
    let release!: () => void, drains = 0; const gate = new Promise<void>(done => { release = done; });
    host.drainOwner = async () => { if (++drains === 1) await gate; };
    const first = host.saveConfig(owner, { agentId: "own", enabled: false, expectedRevision: 1 });
    const second = host.saveConfig(owner, { agentId: "own", enabled: false, expectedRevision: 1 });
    await Bun.sleep(10); expect(drains).toBe(1); release();
    expect((await first).revision).toBe(2); await expect(second).rejects.toThrow();
    await host.stop(); host.close();
  } finally { removeBuiltinFixture(path); control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("account change fences the owner until its final release and revocation prevents stale restart", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-host-fence-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: 1 };
  control.digitalTwins().saveConfig(owner, { agentId: "own", identity }, 0);
  let created = 0;
  const host = new TwinHost(control, { twinAdmissionPort: () => { created++; return { admit: async () => { throw Error("not invoked"); }, cancel: async () => {}, result: async () => ({ status: "cancelled", text: null }) }; } }, { list: () => [] });
  try {
    await host.start(); expect(created).toBe(1);
    const releaseAuth = await host.beginAccountChange(owner, "dws", "authorize");
    const releaseCheck = await host.beginAccountChange(owner, "dws", "check");
    releaseAuth(); await Bun.sleep(10); expect(created).toBe(1);
    releaseCheck(); await Bun.sleep(10); expect(created).toBe(2);
    const old = await host.beginAccountChange(owner, "dws", "authorize");
    const revoke = await host.beginAccountChange(owner, "dws", "revoke");
    old(); revoke(); await Bun.sleep(10); expect(created).toBe(2);
  } finally { await host.stop(); host.close(); control.close(); rmSync(path, { recursive: true, force: true }); }
});
test("shutdown joins an accepted asynchronous resource read before the store can close", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-host-drain-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  let resolve!: (value: { skills: never[]; plugins: never[]; mcp: never[] }) => void;
  const pending = new Promise<{ skills: never[]; plugins: never[]; mcp: never[] }>(done => { resolve = done; });
  const host = new TwinHost(control, { twinAdmissionPort: () => { throw Error("unused"); } }, { list: () => [] }, { catalog: () => pending } as never);
  try {
    const reading = host.catalog(owner); let stopped = false;
    const stopping = host.stop().then(() => { stopped = true; });
    let stoppedAgain = false; const stoppingAgain = host.stop().then(() => { stoppedAgain = true; });
    await Bun.sleep(10); expect(stopped).toBe(false); expect(stoppedAgain).toBe(false);
    resolve({ skills: [], plugins: [], mcp: [] }); await reading; await stopping; await stoppingAgain; expect(stopped).toBe(true); expect(stoppedAgain).toBe(true);
  } finally { host.close(); control.close(); rmSync(path, { recursive: true, force: true }); }
});
