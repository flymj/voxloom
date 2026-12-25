import {migrateOccupiedControlFixture,removeMultiTwinFixtureSchema} from './helpers/offline-control-migration.ts';
import { installAccountTestPlugin } from "./helpers/plugin-account.ts";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPluginAdminStore, PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
const roots: string[] = [];
const handles: Array<{close(): void}> = [];
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-registry-"))); roots.push(root);
  const admin = openPluginAdminStore(root); handles.push(admin);
  return { root, ...admin };
}
function change(source: string, patch: Record<string, unknown>) {
  const file = join(source, "plugin.json"); writeFileSync(file, JSON.stringify({...JSON.parse(readFileSync(file, "utf8")), ...patch}));
}
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const root of roots.splice(0)) {
    // Packages are intentionally immutable; test teardown is explicit owner cleanup.
    function writable(path: string) { chmodSync(path,0o700); for (const entry of readdirSync(path,{withFileTypes:true})) if(entry.isDirectory()) writable(join(path,entry.name)); }
    writable(root); rmSync(root,{recursive:true,force:true});
  }
});
test("same version cannot change digest; install saves without enabling", async () => {
  const {root, registry} = fixture();
  const source = writePluginPackage(root,{id:"example"});
  const v1 = await registry.installDirectory(source);
  expect(registry.list()).toEqual([{ref:v1.ref, enabled:false, documentsAdmitted:false, dependencyBindingRef:null, bindingRevision:0, revision:0, readiness:{ready:true,reason:null}}]);
  writeFileSync(join(source,"skills/guide/SKILL.md"),"changed");
  await expect(registry.installDirectory(source)).rejects.toThrow(/digest/);
  expect(registry.list()).toHaveLength(1);
});
test("failed dependency and incompatible activation keep old version", async () => {
  const {root, registry} = fixture();
  const v1 = await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  await registry.activate(v1.ref,0);
  const source = writePluginPackage(root,{id:"example",version:"2.0.0"});
  change(source,{dependencies:[{id:"cli",source:"managed",path:"bin/cli",sha256:"a".repeat(64),executable:true}]});
  const v2 = await registry.installDirectory(source);
  await expect(registry.activate(v2.ref,1)).rejects.toThrow(/dependency/);
  expect(registry.list()[0]?.ref).toEqual(v1.ref);
  const source3 = writePluginPackage(root,{id:"example",version:"3.0.0"}); change(source3,{credentialFormat:"v2"});
  const v3 = await registry.installDirectory(source3);
  await expect(registry.activate(v3.ref,1)).rejects.toThrow(/credential/);
  expect(registry.list()[0]).toMatchObject({ref:v1.ref,enabled:true,revision:1});
});
test("retained package survives remove and reopen; released package is collected", async () => {
  const {root, registry, references} = fixture();
  const pkg = await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  await registry.activate(pkg.ref,0);
  references.retainPluginRef({kind:"run",id:"run-1"},pkg.ref);
  registry.remove("example",1);
  const other = openPluginAdminStore(root); handles.push(other);
  expect(other.registry.list()).toEqual([]);
  expect(await other.references.collectUnreferencedPluginPackages()).not.toContainEqual(pkg.ref);
  expect(existsSync(pkg.root)).toBe(true);
  other.references.releasePluginRefs({kind:"run",id:"run-1"});
  expect(await references.collectUnreferencedPluginPackages()).toContainEqual(pkg.ref);
  expect(existsSync(pkg.root)).toBe(false);
  expect(() => other.references.retainPluginRef({kind:"auth",id:"later"},pkg.ref)).toThrow();
});
test("admin open does not expire live auth and exposes no account authority", () => {
  const {root} = fixture();
  const personal = PersonalControlStore.open(root,{isUserEnabled:()=>true}); handles.push(personal);
  const user = "11111111-1111-4111-8111-111111111111";
  installAccountTestPlugin(personal, user, "dws");
  const {session} = personal.reserveAuthSession(user,"dws",60000,1000);
  const admin = openPluginAdminStore(root); handles.push(admin); admin.registry.list();
  expect(Object.keys(admin).sort()).toEqual(["close","references","registry"]);
  expect(personal.readAuthSession(user,session.sessionId,1001).status).toBe("active");
});
test("cleanup references prevent incompatible reinstallation after removal", async () => {
  const {root,registry,references} = fixture();
  const v1 = await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  references.retainPluginRef({kind:"account_cleanup",id:"account-1"},v1.ref);
  registry.remove("example",0);
  const source = writePluginPackage(root,{id:"example",version:"2.0.0"}); change(source,{credentialFormat:"v2"});
  const v2 = await registry.installDirectory(source);
  await expect(registry.activate(v2.ref,1)).rejects.toThrow(/credential/);
});
test("concurrent activation uses compare-and-swap across connections", async () => {
  const {root,registry} = fixture(); const other = openPluginAdminStore(root); handles.push(other);
  const v1 = await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  const results = await Promise.allSettled([registry.activate(v1.ref,0),other.registry.activate(v1.ref,0)]);
  expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
  expect(other.registry.list()[0]?.revision).toBe(1);
  expect(()=>registry.disable("missing",0)).toThrow(/Unknown/);
});
test("corrupt retained assets fail exact lookup and cannot be replaced by the current version", async () => {
  const {root,registry,references}=fixture();
  const old=await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  references.retainPluginRef({kind:"auth",id:"auth-1"},old.ref);
  const next=await registry.installDirectory(writePluginPackage(root,{id:"example",version:"2.0.0"}));
  await registry.activate(next.ref,0);
  chmodSync(join(old.root,"skills/guide/SKILL.md"),0o644);
  writeFileSync(join(old.root,"skills/guide/SKILL.md"),"corrupt");
  await expect(registry.resolve(old.ref)).rejects.toThrow();
  expect(()=>references.retainPluginRef({kind:"run",id:"new"},old.ref)).toThrow(/corrupt/);
  expect(registry.list().find(item=>item.ref.version==="1.0.0")?.readiness.ready).toBe(false);
});
test("reference retention rolls back with a surrounding shared DB transaction", async()=>{
  const {root,registry,references}=fixture();
  const pkg=await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  expect(()=>registry.store.transaction(()=>{references.retainPluginRef({kind:"run",id:"failed"},pkg.ref);throw new Error("state failed");})).toThrow("state failed");
  registry.remove("example",0);
  expect(await references.collectUnreferencedPluginPackages()).toContainEqual(pkg.ref);
});
test("collection and retention agree across independent connections", async()=>{
  const {root,registry,references}=fixture(); const other=openPluginAdminStore(root);handles.push(other);
  const pkg=await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  registry.remove("example",0);
  other.references.retainPluginRef({kind:"run",id:"winner"},pkg.ref);
  expect(await references.collectUnreferencedPluginPackages()).toEqual([]);
  other.references.releasePluginRefs({kind:"run",id:"winner"});
  const collected=references.collectUnreferencedPluginPackages();
  expect(()=>other.references.retainPluginRef({kind:"run",id:"loser"},pkg.ref)).toThrow();
  expect(await collected).toEqual([pkg.ref]);
});
test("managed dependencies require real matching executable files; active aliases are exclusive", async()=>{
  const {root,registry}=fixture();
  const bytes="#!/bin/sh\nexit 0\n"; const sha256=createHash("sha256").update(bytes).digest("hex");
  const dependency={id:"cli",source:"managed",path:"bin/cli",sha256,executable:true};
  const command={alias:"example-cli",adapter:"adapter.ts",executable:"cli",platforms:[process.platform]};
  const source=writePluginPackage(root,{id:"example",files:{"adapter.ts":"throw new Error('must never execute');"}});
  change(source,{dependencies:[dependency],commands:[command]});
  const pkg=await registry.installDirectory(source);
  expect(registry.list()[0]?.readiness.ready).toBe(false);
  const bin=join(registry.store.managedRoot,"bin");mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,"cli"),"wrong",{mode:0o700});
  await expect(registry.activate(pkg.ref,0)).rejects.toThrow(/dependency/);
  writeFileSync(join(bin,"cli"),bytes);chmodSync(join(bin,"cli"),0o600);
  await expect(registry.activate(pkg.ref,0)).rejects.toThrow(/dependency/);
  chmodSync(join(bin,"cli"),0o700);
  expect((await registry.activate(pkg.ref,0)).enabled).toBe(true);
  const conflicting=writePluginPackage(root,{id:"second",files:{"adapter.ts":"throw new Error('must never execute');"}});
  change(conflicting,{dependencies:[dependency],commands:[command]});
  const second=await registry.installDirectory(conflicting);
  await expect(registry.activate(second.ref,0)).rejects.toThrow(/alias/);
  registry.disable("example",1);
  expect((await registry.activate(second.ref,0)).enabled).toBe(true);
});
test("collected version identity and revision cannot be reset by reinstall",async()=>{
  const {root,registry,references}=fixture();
  const source=writePluginPackage(root,{id:"example"}); const pkg=await registry.installDirectory(source);
  registry.remove("example",0);await references.collectUnreferencedPluginPackages();
  const original=readFileSync(join(source,"skills/guide/SKILL.md"));
  writeFileSync(join(source,"skills/guide/SKILL.md"),"changed");
  await expect(registry.installDirectory(source)).rejects.toThrow(/digest/);
  expect(registry.list()).toEqual([]);
  writeFileSync(join(source,"skills/guide/SKILL.md"),original);
  expect((await registry.installDirectory(source)).ref).toEqual(pkg.ref);
  expect(registry.list()[0]?.revision).toBe(1);
});
test("v17 admin migration preserves live auth rows and shared foreign keys",()=>{
  const {root}=fixture();
  const personal=PersonalControlStore.open(root,{isUserEnabled:()=>true});handles.push(personal);
  const user="11111111-1111-4111-8111-111111111111";
  installAccountTestPlugin(personal, user, "dws");
  const {session}=personal.reserveAuthSession(user,"dws",60000,1000);
  const raw=new Database(join(root,"control/personal-tools.sqlite"));
  try {
    removeMultiTwinFixtureSchema(raw);
    raw.exec("DROP TRIGGER personal_capture_eligibility_immutable; DROP TRIGGER personal_consumer_claim_insert; DROP TRIGGER personal_consumer_claim_bind; DROP TRIGGER personal_consumer_intent_immutable; DROP TRIGGER personal_consumer_intent_insert; DROP INDEX personal_claim_consumer; DROP INDEX personal_intent_consumer; ALTER TABLE personal_requests DROP COLUMN plugin_capture_eligible; ALTER TABLE personal_provider_claims DROP COLUMN consumer_request_id; ALTER TABLE personal_provider_claims DROP COLUMN consumer_runtime_ticket; ALTER TABLE personal_process_intents DROP COLUMN consumer_request_id; DROP TABLE personal_plugin_preparations; DROP TABLE personal_plugin_snapshots; DROP TABLE personal_plugin_claim_resources; DROP TABLE personal_plugin_binding_resources; DROP TABLE personal_plugin_commands; DROP TABLE personal_plugin_installations; DROP TABLE plugin_dependency_references; DROP TABLE plugin_dependency_selections; DROP TABLE plugin_dependency_bindings; DROP TABLE plugin_bootstrap; DROP TABLE plugin_lifecycle_history; DROP TABLE plugin_references; DROP TABLE plugin_active; DROP TABLE plugin_versions; DROP TABLE twin_resource_notices; DROP TABLE twin_drafts; DROP TABLE twin_owner_replies; DROP TABLE twin_result_facts; DROP TABLE twin_trigger_history; DROP TABLE twin_active_tasks; DROP TABLE twin_mcp_audit; DROP TABLE twin_triggers; DROP TABLE twin_context; DROP TABLE twin_events; DROP TABLE twin_candidates; DROP TABLE twin_groups; DROP TABLE IF EXISTS twin_self_catchup; DROP TABLE twin_configs; DROP TABLE personal_twin_stream_subscriptions; DROP TABLE personal_twin_stream_owners; DROP TABLE personal_twin_stream_fences; DROP INDEX personal_twin_stream_occupation; DROP TRIGGER personal_claim_kind_immutable; DROP INDEX personal_provider_occupation; ALTER TABLE personal_provider_claims DROP COLUMN stream_slot; ALTER TABLE personal_provider_claims DROP COLUMN claim_kind; CREATE UNIQUE INDEX personal_provider_occupation ON personal_provider_claims(user_id,provider) WHERE released_at IS NULL; PRAGMA user_version=17;");
    migrateOccupiedControlFixture(raw,root);
    const admin=openPluginAdminStore(root);handles.push(admin);
    expect(raw.query("PRAGMA user_version").get()).toEqual({user_version:38});
    expect(raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(personal.readAuthSession(user,session.sessionId,1001).status).toBe("active");
  } finally {raw.close();}
});
test("activation cannot publish a removed/collected asset after asynchronous verification",async()=>{
  const {root,registry,references}=fixture();
  const pkg=await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  const activation=registry.activate(pkg.ref,0).then(()=>({ok:true}),()=>({ok:false}));
  registry.remove("example",0); await references.collectUnreferencedPluginPackages();
  expect(await activation).toEqual({ok:false});expect(registry.list()).toEqual([]);
});
test("install racing GC never publishes a missing package",async()=>{
  const {root,registry,references}=fixture();
  const source=writePluginPackage(root,{id:"example"}); const pkg=await registry.installDirectory(source);
  registry.remove("example",0);
  const installed=registry.installDirectory(source);
  await references.collectUnreferencedPluginPackages();
  const result=await Promise.allSettled([installed]);
  if(result[0]?.status==="fulfilled") {expect(await registry.resolve(pkg.ref)).toEqual(result[0].value);expect(registry.list()).toHaveLength(1);}
  else expect(registry.list()).toEqual([]);
});
test("retention is serialized with GC in a separate process",async()=>{
  const {root,registry}=fixture(); const pkg=await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  registry.remove("example",0);
  const modulePath=new URL("../src/accounts/personal-tools/control-store.ts",import.meta.url).pathname;
  const script=`import {openPluginAdminStore} from ${JSON.stringify(modulePath)};console.log('starting');const admin=openPluginAdminStore(process.argv[1]);console.log(JSON.stringify(await admin.references.collectUnreferencedPluginPackages()));admin.close();`;
  const raw=new Database(join(root,"control/personal-tools.sqlite"));
  // Every product connection waits; without this the commit fails when the child happens to be reading the schema.
  raw.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
  const child=Bun.spawn([process.execPath,"-e",script,root],{stdout:"pipe",stderr:"pipe"});
  try {
    const reader=child.stdout.getReader(); const first=await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("starting");
    raw.query("INSERT INTO plugin_references VALUES ('run','process-test',?,?,?)").run(pkg.ref.pluginId,pkg.ref.version,pkg.ref.digest);
    raw.exec("COMMIT");
    let output="";for(;;){const part=await reader.read();if(part.done)break;output+=new TextDecoder().decode(part.value);}
    expect(await child.exited).toBe(0);expect(output.trim()).toBe("[]");expect(existsSync(pkg.root)).toBe(true);
  } finally {if(raw.inTransaction)raw.exec("ROLLBACK");raw.close();child.kill();}
});
test("failed registry save leaves no visible package or active pointer",async()=>{
  const {root,registry}=fixture();
  const raw=new Database(join(root,"control/personal-tools.sqlite"));
  try {
    raw.exec("CREATE TRIGGER fail_plugin_save BEFORE INSERT ON plugin_active BEGIN SELECT RAISE(ABORT,'injected save failure'); END;");
    await expect(registry.installDirectory(writePluginPackage(root,{id:"example"}))).rejects.toThrow(/save failure/);
    expect(registry.list()).toEqual([]);
    expect(raw.query("SELECT * FROM plugin_versions").all()).toEqual([]);
  } finally {raw.close();}
});
test("unsupported host versions are rejected before installation",async()=>{
  const {root,registry}=fixture();const source=writePluginPackage(root,{id:"example"});change(source,{hostApiVersion:2});
  await expect(registry.installDirectory(source)).rejects.toThrow();expect(registry.list()).toEqual([]);
});
test("GC refuses an enclosing transaction that could restore released references on rollback",async()=>{
  const {root,registry,references}=fixture();const pkg=await registry.installDirectory(writePluginPackage(root,{id:"example"}));
  references.retainPluginRef({kind:"run",id:"outer"},pkg.ref);registry.remove("example",0);
  let result:Promise<unknown>|undefined;
  expect(()=>registry.store.transaction(()=>{
    references.releasePluginRefs({kind:"run",id:"outer"});
    result=references.collectUnreferencedPluginPackages().then(()=>({ok:true}),()=>({ok:false}));
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(await result).toEqual({ok:false});
  expect(await registry.resolve(pkg.ref)).toEqual(pkg);
});
test("disabling saved-only versions preserves no selection and allows first activation with another credential format", async () => {
  const {root, registry} = fixture();
  const v1 = await registry.installDirectory(writePluginPackage(root, {id:"example"}));
  const source = writePluginPackage(root, {id:"example", version:"2.0.0"});
  change(source, {credentialFormat:"v2"});
  const v2 = await registry.installDirectory(source);

  expect(registry.disable("example", 0)).toMatchObject({ref:v1.ref, enabled:false, revision:1});
  expect(registry.store.active("example")).toMatchObject({version:null, digest:null, enabled:0, revision:1});
  expect(await registry.activate(v2.ref, 1)).toMatchObject({ref:v2.ref, enabled:true, revision:2});
});
