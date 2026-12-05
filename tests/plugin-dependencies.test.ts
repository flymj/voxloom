import {offlineMigrateControlForTest} from './helpers/offline-control-migration.ts';
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPluginAdminStore, SCHEMA_V19 } from "../src/accounts/personal-tools/control-store.ts";
import { parsePluginDefinition } from "../src/plugins/manifest.ts";
import { stagePluginPackage } from "../src/plugins/package-store.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
const roots:string[]=[]; const handles:Array<{close():void}>=[];
function fixture() {const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-dependencies-")));roots.push(root);const admin=openPluginAdminStore(root);handles.push(admin);return {root,...admin};}
function source(root:string,id="fourth",version="1.0.0") {
  const path=writePluginPackage(root,{id,version,files:{"adapter.ts":"throw new Error('never load');"}});
  const manifest=JSON.parse(readFileSync(join(path,"plugin.json"),"utf8"));
  manifest.dependencies=[{id:"cli",source:"deployment",executable:true,verification:"sha256"},{id:"support",source:"deployment",executable:false,verification:"sha256"}];
  manifest.commands=[{alias:"fourth-cli",adapter:"adapter.ts",executable:"cli",platforms:[process.platform]}];
  writeFileSync(join(path,"plugin.json"),JSON.stringify(manifest));return path;
}
function bindings(root:string,suffix="") {
  const asset=(name:string,executable:boolean)=>{const path=join(root,name+suffix);const bytes=`fixture ${name}${suffix}`;writeFileSync(path,bytes,{mode:executable?0o700:0o600});return {source:"external" as const,path,sha256:createHash("sha256").update(bytes).digest("hex"),executable,platform:process.platform,arch:process.arch};};
  return {cli:asset("cli",true),support:asset("support",false)};
}
afterEach(()=>{for(const h of handles.splice(0))h.close();for(const root of roots.splice(0)){function writable(path:string){chmodSync(path,0o700);for(const e of readdirSync(path,{withFileTypes:true}))if(e.isDirectory())writable(join(path,e.name));}writable(root);rmSync(root,{recursive:true,force:true});}});
test("deployment slots are strict and independent of host bindings",async()=>{
  const {root,registry}=fixture();const dir=source(root);const definition=JSON.parse(readFileSync(join(dir,"plugin.json"),"utf8"));
  expect(()=>parsePluginDefinition(definition)).not.toThrow();
  for(const extra of [{path:"bin/cli"},{sha256:"a".repeat(64)},{extra:true}]) expect(()=>parsePluginDefinition({...definition,dependencies:[{...definition.dependencies[0],...extra}]})).toThrow();
  const pkg=await registry.installDirectory(dir);const first=registry.bind(pkg.ref,bindings(root),0);const next=registry.bind(pkg.ref,bindings(root,"2"),1);
  expect(first.dependencyBindingRef).not.toEqual(next.dependencyBindingRef);expect((await registry.installDirectory(dir)).ref).toEqual(pkg.ref);
});
test("documents admit without dependencies; null capture never borrows a later binding",async()=>{
  const {root,registry}=fixture();const pkg=await registry.installDirectory(source(root));
  expect(registry.list()[0]).toMatchObject({enabled:false,documentsAdmitted:false});expect(registry.capture("fourth")).toBeNull();
  expect(await registry.admitDocuments(pkg.ref,0)).toMatchObject({enabled:false,documentsAdmitted:true});
  const captured=registry.capture("fourth")!;expect(captured.selection.dependencyBindingRef).toBeNull();expect(captured.commandsReady).toBe(false);
  await expect(registry.activate(pkg.ref,1)).rejects.toThrow(/dependency/);
  registry.bind(pkg.ref,bindings(root),0);await registry.activate(pkg.ref,1);
  expect(()=>registry.resolveDependencies(captured.selection)).toThrow(/dependency/);
  registry.disable("fourth",2);expect(registry.capture("fourth")).toBeNull();
});
test("invalid bindings and failed binding CAS keep the exact old selection",async()=>{
  const {root,registry}=fixture();const pkg=await registry.installDirectory(source(root));const valid=bindings(root);const first=registry.bind(pkg.ref,valid,0);
  const invalid=[{...valid,cli:{...valid.cli,path:"relative"}},{...valid,extra:valid.support},{cli:valid.cli},{...valid,cli:{...valid.cli,arch:"wrong"}},{...valid,cli:{...valid.cli,executable:false}}];
  for(const input of invalid)expect(()=>registry.bind(pkg.ref,input,1)).toThrow();
  expect(()=>registry.bind(pkg.ref,bindings(root,"2"),0)).toThrow(/revision/);
  expect(registry.store.selectedDependencyBinding(pkg.ref)).toEqual(first);
  const second=await registry.installDirectory(source(root,"other"));
  expect(()=>registry.store.selectDependencyBinding(second.ref,first.dependencyBindingRef!,0)).toThrow(/package/);
});
test("old resources survive restart and global maintenance, and changed external bytes stay usable",async()=>{
  const {root,registry,references}=fixture();const pkg=await registry.installDirectory(source(root));const old=bindings(root);registry.bind(pkg.ref,old,0);await registry.activate(pkg.ref,0);
  const selection=registry.capture("fourth")!.selection;references.retainResourceSelection({kind:"run",id:"old"},selection);
  registry.bind(pkg.ref,bindings(root,"new"),1);registry.disable("fourth",1);registry.remove("fourth",2);
  const other=openPluginAdminStore(root);handles.push(other);
  expect(other.registry.resolveDependencies(selection).cli?.path).toBe(old.cli.path);
  expect(await other.references.collectUnreferencedPluginPackages()).toEqual([]);
  // The recorded digest identifies the binding; it never re-gates a still safe, executable binary.
  writeFileSync(old.cli.path,"modified");expect(()=>other.registry.resolveDependencies(selection)).not.toThrow();
  other.references.releasePluginRefs({kind:"run",id:"old"});expect(await references.collectUnreferencedPluginPackages()).toEqual([pkg.ref]);
  expect(existsSync(old.cli.path)).toBe(true);expect(registry.store.dependencyBinding(selection.dependencyBindingRef!)).toBeDefined();
});
test("resource retention and binding selection roll back across the shared database",async()=>{
  const {root,registry,references}=fixture();const pkg=await registry.installDirectory(source(root));const selected=registry.bind(pkg.ref,bindings(root),0);
  const other=openPluginAdminStore(root);handles.push(other);const selection={ref:pkg.ref,dependencyBindingRef:selected.dependencyBindingRef};
  expect(()=>registry.store.transaction(()=>{references.retainResourceSelection({kind:"auth",id:"rollback"},selection);registry.bind(pkg.ref,bindings(root,"2"),1);throw new Error("rollback");})).toThrow("rollback");
  expect(other.registry.store.selectedDependencyBinding(pkg.ref)).toEqual(selected);
  expect(other.registry.store.bindingRetained(selected.dependencyBindingRef!)).toBe(false);
});
test("external assets reject links and writable files or ancestors",async()=>{
  const {root,registry}=fixture();const pkg=await registry.installDirectory(source(root));const valid=bindings(root);
  const link=join(root,"linked");symlinkSync(valid.cli.path,link);expect(()=>registry.bind(pkg.ref,{...valid,cli:{...valid.cli,path:link}},0)).toThrow();
  chmodSync(valid.cli.path,0o722);expect(()=>registry.bind(pkg.ref,valid,0)).toThrow();chmodSync(valid.cli.path,0o700);
  chmodSync(root,0o777);expect(()=>registry.bind(pkg.ref,valid,0)).toThrow();chmodSync(root,0o700);
});
test("bootstrap stages once and commits admission, marker and cleanup retention atomically",async()=>{
  const {root,registry,references}=fixture();const pkg=await stagePluginPackage(source(root),registry.store.packagesRoot);
  expect(()=>registry.bootstrap(pkg,{backfill:selection=>{references.retainResourceSelection({kind:"account_cleanup",id:"legacy"},selection);throw new Error("rollback");}})).toThrow("rollback");
  expect(registry.list()).toEqual([]);expect(registry.store.bootstrapState("fourth")).toBeNull();
  expect(registry.bootstrap(pkg,{backfill:selection=>references.retainResourceSelection({kind:"account_cleanup",id:"legacy"},selection)})).toBe("introduced");
  expect(registry.capture("fourth")?.commandsReady).toBe(false);
  registry.disable("fourth",1);expect(registry.bootstrap(pkg)).toBe("introduced");expect(registry.capture("fourth")).toBeNull();
  registry.remove("fourth",2);expect(registry.bootstrap(pkg)).toBe("introduced");expect(registry.list()).toEqual([]);expect(await references.collectUnreferencedPluginPackages()).toEqual([]);
});
test("any administrator history suppresses defaults, including a saved-only package",async()=>{
  const {root,registry}=fixture();const pkg=await registry.installDirectory(source(root));
  expect(registry.bootstrap(pkg)).toBe("suppressed");expect(registry.capture("fourth")).toBeNull();
  registry.remove("fourth",0);expect(registry.bootstrap(pkg)).toBe("suppressed");expect(registry.list()).toEqual([]);
});
test("partial candidates cannot be selected and unknown resource retention is atomic",async()=>{
  const {root,registry,references}=fixture();const pkg=await registry.installDirectory(source(root));const input=bindings(root);
  const candidate=registry.store.saveDependencyBinding(pkg.ref,{cli:input.cli});
  expect(()=>registry.store.selectDependencyBinding(pkg.ref,candidate.ref,0)).toThrow(/dependency/);
  expect(()=>references.retainResourceSelection({kind:"run",id:"unknown"},{ref:pkg.ref,dependencyBindingRef:"0".repeat(64)})).toThrow(/Unknown/);
  expect(registry.store.retained(pkg.ref)).toBe(false);
});
test("documents-only selection enforces credential and alias compatibility without loading adapters",async()=>{
  const {root,registry}=fixture();const pkg=await registry.installDirectory(source(root));await registry.admitDocuments(pkg.ref,0);
  const conflict=await registry.installDirectory(source(root,"different"));await expect(registry.admitDocuments(conflict.ref,0)).rejects.toThrow(/alias/);
  const path=source(root,"fourth","2.0.0");const manifest=JSON.parse(readFileSync(join(path,"plugin.json"),"utf8"));manifest.credentialFormat="v2";writeFileSync(join(path,"plugin.json"),JSON.stringify(manifest));
  const incompatible=await registry.installDirectory(path);await expect(registry.admitDocuments(incompatible.ref,1)).rejects.toThrow(/credential/);
  expect(registry.capture("fourth")?.selection.ref).toEqual(pkg.ref);
});
test("bootstrap with valid pins activates and asynchronous backfill cannot escape its transaction",async()=>{
  const {root,registry}=fixture();const pkg=await stagePluginPackage(source(root),registry.store.packagesRoot);
  expect(()=>registry.bootstrap(pkg,{backfill:async()=>{}})).toThrow(/synchronous/);
  expect(registry.list()).toEqual([]);expect(registry.store.bootstrapState("fourth")).toBeNull();
  registry.bootstrap(pkg,{bindings:bindings(root)});expect(registry.capture("fourth")?.commandsReady).toBe(true);
});

test("v19 migration preserves explicit selection and tombstones and suppresses bootstrap defaults",async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-v19-")));roots.push(root);
  mkdirSync(join(root,"control"),{mode:0o700});const path=join(root,"control/personal-tools.sqlite");const db=new Database(path);handles.push(db);db.exec(SCHEMA_V19);chmodSync(path,0o600);
  const pkg=await stagePluginPackage(writePluginPackage(root,{id:"legacy"}),join(root,"plugins/packages"));
  db.query("INSERT INTO plugin_versions VALUES (?,?,?,?,1,1)").run(pkg.ref.pluginId,pkg.ref.version,pkg.ref.digest,JSON.stringify(pkg.definition));
  db.query("INSERT INTO plugin_active VALUES (?,?,?,1,7)").run(pkg.ref.pluginId,pkg.ref.version,pkg.ref.digest);
  offlineMigrateControlForTest(root);const admin=openPluginAdminStore(root);handles.push(admin);
  expect(admin.registry.list()[0]).toMatchObject({enabled:true,documentsAdmitted:true,revision:7});
  expect(admin.registry.bootstrap(pkg)).toBe("suppressed");
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);expect(db.query("PRAGMA user_version").get()).toEqual({user_version:38});
});
test("v19 dependency migration failure rolls back columns, history and version before retry",()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-v19-fail-")));roots.push(root);
  mkdirSync(join(root,"control"),{mode:0o700});const path=join(root,"control/personal-tools.sqlite");const db=new Database(path);handles.push(db);db.exec(SCHEMA_V19);chmodSync(path,0o600);
  db.exec("CREATE TABLE plugin_bootstrap(sentinel TEXT)");const before=db.query("SELECT * FROM sqlite_master ORDER BY name").all();
  expect(()=>offlineMigrateControlForTest(root)).toThrow();expect(db.query("SELECT * FROM sqlite_master ORDER BY name").all()).toEqual(before);
  expect(db.query("PRAGMA user_version").get()).toEqual({user_version:19});db.exec("DROP TABLE plugin_bootstrap");
  offlineMigrateControlForTest(root);const admin=openPluginAdminStore(root);handles.push(admin);expect(db.query("PRAGMA user_version").get()).toEqual({user_version:38});
});
test("binding identity ignores key order and rejects a valid foreign target at selection",async()=>{
  const {root,registry}=fixture();const pkg=await registry.installDirectory(source(root));const input=bindings(root);
  const first=registry.store.saveDependencyBinding(pkg.ref,input);
  const second=registry.store.saveDependencyBinding(pkg.ref,{support:input.support,cli:input.cli});expect(first.ref).toBe(second.ref);
  const foreign=registry.store.saveDependencyBinding(pkg.ref,{...input,cli:{...input.cli,platform:process.platform==="linux"?"darwin":"linux"}});
  expect(()=>registry.store.selectDependencyBinding(pkg.ref,foreign.ref,0)).toThrow(/target/);
  expect(registry.store.selectedDependencyBinding(pkg.ref)).toEqual({dependencyBindingRef:null,revision:0});
});
test("explicit invalid bootstrap bindings roll back everything while missing bindings allow documents",async()=>{
  const {root,registry}=fixture();const pkg=await stagePluginPackage(source(root),registry.store.packagesRoot);const input=bindings(root);
  expect(()=>registry.bootstrap(pkg,{bindings:{...input,cli:{...input.cli,platform:process.platform==="linux"?"darwin":"linux"}}})).toThrow(/dependency/);
  expect(registry.list()).toEqual([]);expect(registry.store.bootstrapState("fourth")).toBeNull();expect(registry.store.hasLifecycleHistory("fourth")).toBe(false);
  expect(registry.bootstrap(pkg)).toBe("introduced");expect(registry.capture("fourth")).toMatchObject({commandsReady:false,selection:{dependencyBindingRef:null}});
});
test("fixed package dependencies resolve to absolute host paths with an explicit null deployment binding",async()=>{
  const {root,registry}=fixture();const path=writePluginPackage(root,{id:"fixed",files:{"bin/cli":"fixture"}});chmodSync(join(path,"bin/cli"),0o700);
  const manifest=JSON.parse(readFileSync(join(path,"plugin.json"),"utf8"));manifest.dependencies=[{id:"cli",source:"package",path:"bin/cli",executable:true,sha256:createHash("sha256").update("fixture").digest("hex")}];writeFileSync(join(path,"plugin.json"),JSON.stringify(manifest));
  const pkg=await registry.installDirectory(path);
  expect(registry.resolveDependencies({ref:pkg.ref,dependencyBindingRef:null}).cli).toMatchObject({source:"package",path:join(pkg.root,"bin/cli")});
});
test("retention-only restoration and cleanup backfill preserve removal and roll back with the bootstrap marker",async()=>{
  const {root,registry,references}=fixture();const path=source(root);const pkg=await registry.installDirectory(path);
  registry.remove("fourth",0);await references.collectUnreferencedPluginPackages();expect(existsSync(pkg.root)).toBe(false);
  const restored=await stagePluginPackage(path,registry.store.packagesRoot);const selection={ref:restored.ref,dependencyBindingRef:null};
  const backfill=()=>{registry.bootstrap(restored);registry.store.saveForRetention(restored);references.retainResourceSelection({kind:"account_cleanup",id:"legacy-hidden"},selection);};
  expect(()=>registry.store.transaction(()=>{backfill();throw new Error("rollback");})).toThrow("rollback");
  expect(registry.store.bootstrapState("fourth")).toBeNull();expect(registry.store.version(pkg.ref).available).toBe(false);expect(registry.store.retained(pkg.ref)).toBe(false);
  registry.store.transaction(backfill);
  expect(registry.store.bootstrapState("fourth")).toBe("suppressed");expect(registry.list()).toEqual([]);expect(registry.store.active("fourth")).toMatchObject({version:null,enabled:0,documents_admitted:0,revision:1});
  expect(await references.collectUnreferencedPluginPackages()).toEqual([]);expect(await registry.resolve(pkg.ref)).toEqual(restored);
});
test("first hidden cleanup registration never changes the administrator's selected version or visibility",async()=>{
  const {root,registry,references}=fixture();const current=await registry.installDirectory(source(root,"fourth","2.0.0"));await registry.admitDocuments(current.ref,0);
  const historical=await stagePluginPackage(source(root),registry.store.packagesRoot);
  registry.store.transaction(()=>{registry.bootstrap(historical);registry.store.saveForRetention(historical);references.retainResourceSelection({kind:"account_cleanup",id:"old-version"},{ref:historical.ref,dependencyBindingRef:null});});
  expect(registry.list()).toHaveLength(1);expect(registry.list()[0]).toMatchObject({ref:current.ref,documentsAdmitted:true,revision:1});
  expect(registry.store.version(historical.ref)).toMatchObject({visible:false,available:true});expect(await references.collectUnreferencedPluginPackages()).toEqual([]);
  registry.store.saveForRetention(current);expect(registry.list()[0]).toMatchObject({ref:current.ref,documentsAdmitted:true,revision:1});
});
test.each(["async","bound async","proxy"])("bootstrap rejects %s backfill before it can start or mutate after a microtask",async(kind)=>{
  const {root,registry}=fixture();await registry.installDirectory(writePluginPackage(root,{id:"existing"}));
  const pkg=await stagePluginPackage(source(root),registry.store.packagesRoot);
  let started=false;let proxyInvoked=false;
  const callback=async()=>{started=true;await Promise.resolve();registry.disable("existing",0);};
  const backfill=kind==="bound async"?callback.bind(null):kind==="proxy"?new Proxy(callback,{apply(target,thisArg,args){proxyInvoked=true;return Reflect.apply(target,thisArg,args);}}):callback;
  expect(()=>registry.bootstrap(pkg,{backfill})).toThrow(/synchronous/);
  await Promise.resolve();await Promise.resolve();
  expect(started).toBe(false);expect(proxyInvoked).toBe(false);
  expect(registry.store.active("existing")?.revision).toBe(0);
  expect(registry.store.bootstrapState("fourth")).toBeNull();expect(registry.store.hasLifecycleHistory("fourth")).toBe(false);
});
test("bootstrap rejects an ordinary callback's native rejected promise without an unhandled rejection",async()=>{
  const {root}=fixture();const path=source(root);
  const controlModule=new URL("../src/accounts/personal-tools/control-store.ts",import.meta.url).pathname;
  const packageModule=new URL("../src/plugins/package-store.ts",import.meta.url).pathname;
  const script=`import {openPluginAdminStore} from ${JSON.stringify(controlModule)};
    import {stagePluginPackage} from ${JSON.stringify(packageModule)};
    process.on("unhandledRejection",()=>{process.exitCode=9;});
    const admin=openPluginAdminStore(process.argv[1]);
    const pkg=await stagePluginPackage(process.argv[2],admin.registry.store.packagesRoot);
    let rejected=false;
    try {admin.registry.bootstrap(pkg,{backfill:()=>Promise.reject(new Error("invalid asynchronous backfill"))});}
    catch(error) {rejected=/synchronous/.test(error.message);}
    await new Promise(resolve=>setTimeout(resolve,25));
    if(!rejected || admin.registry.store.bootstrapState("fourth")!==null || admin.registry.list().length!==0) process.exitCode=8;
    admin.close();`;
  const child=Bun.spawn([process.execPath,"-e",script,root,path],{stdout:"pipe",stderr:"pipe"});
  expect(await child.exited).toBe(0);expect(await new Response(child.stderr).text()).toBe("");
});

test("version pins validate but never gate execution", async () => {
  const { root, registry } = fixture();
  const dir = source(root);
  const definition = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
  const pinned = (versions: unknown) => { const copy = structuredClone(definition); copy.dependencies[0].versions = versions; return copy; };
  expect(() => parsePluginDefinition(pinned(["0.2.72"]))).not.toThrow();
  expect(() => parsePluginDefinition(pinned(["1.0.62", "1.0.67"]))).not.toThrow();
  expect(() => parsePluginDefinition(structuredClone(definition))).not.toThrow();
  // Rejects: empty allow-list, a v-prefix, a partial number, duplicates, over the cap and a non-semver token.
  for (const bad of [[], ["v0.2.72"], ["0.2"], ["0.2.72", "0.2.72"], ["1.2.3.4"], Array.from({ length: 17 }, (_, i) => `1.0.${i}`)])
    expect(() => parsePluginDefinition(pinned(bad))).toThrow();
  // Only deployment slots carry a build contract; in-package assets are pinned by their own digest.
  const packageArm = structuredClone(definition);
  packageArm.dependencies[0] = { id: "cli", source: "package", path: "adapter.ts", sha256: "a".repeat(64), executable: true, versions: ["1.0.0"] };
  expect(() => parsePluginDefinition(packageArm)).toThrow();

  // Advisory only: a pin naming builds no CLI reports still binds, activates and resolves.
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(pinned(["0.2.72", "9.9.9"])));
  const pkg = await registry.installDirectory(dir);
  expect(pkg.definition.dependencies[0]).toMatchObject({ id: "cli", versions: ["0.2.72", "9.9.9"] });
  expect(await registry.admitDocuments(pkg.ref, 0)).toMatchObject({ documentsAdmitted: true });
  registry.bind(pkg.ref, bindings(root), 0);
  await registry.activate(pkg.ref, 1);
  const captured = registry.capture("fourth")!;
  expect(captured.commandsReady).toBe(true);
  expect(Object.keys(registry.resolveDependencies(captured.selection)).sort()).toEqual(["cli", "support"]);
});
