import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillSystem } from "@aerie/agent-core";
import { stagePluginPackage } from "../src/plugins/package-store.ts";
import { writePluginPackage } from "./helpers/plugin-package.ts";
import * as resources from "../src/executor/plugin-resources.ts";
import { pluginCommandRequestSchema, pluginPrepareParamsSchema, pluginSupportResultSchema } from "../src/executor/plugin-contract.ts";

const roots: string[] = [];
function temp() { const p = mkdtempSync(join(tmpdir(), "plugin-resources-")); roots.push(p); return p; }
afterEach(() => { for (const root of roots.splice(0)) { execFileSync("chmod", ["-R", "u+w", root]); rmSync(root, {recursive:true,force:true}); } });
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const body = '---\nname: usage\ndescription: Original description\nwhen_to_use: Inspect widgets\nnot_for: [billing]\nintent_hints: [widgets]\nrequires_tools: [run_command]\nrequires_capabilities: {widgets: true}\n---\nRead [API](references/api.md).\n';
async function fixture(root: string, id = "fourth", edit?: (v: any) => void) {
  const source = writePluginPackage(root, {id, files:{"skills/usage/SKILL.md":body,"skills/usage/references/api.md":"API\n","scripts/check.py":"print('ok')\n","private/token":"excluded"}});
  const manifest = JSON.parse(readFileSync(join(source,"plugin.json"),"utf8"));
  manifest.skills = [{name:"usage",description:"Manifest description",entry:"skills/usage/SKILL.md",resources:["skills/usage/references/api.md"]}];
  manifest.scripts = ["scripts/check.py"]; edit?.(manifest);
  writeFileSync(join(source,"plugin.json"),JSON.stringify(manifest));
  return stagePluginPackage(source, join(root,"store"));
}
async function transfer(root: string,id = "fourth") { return resources.buildPluginResourceTransfer(await fixture(root,id)); }
const prep = (root: string, packages: unknown[], selectedRoots: string[] = []) => resources.preparePluginResources({root:join(root,"receiver"),preparationId:"p-1",packages,selectedRoots});

test("verified packages yield qualified wrappers retaining original nested bytes and metadata", async () => {
  const root = temp(); const packages = await Promise.all(["a1","github","dws","fourth"].map(id => transfer(root,id)));
  const result = await prep(root,packages);
  expect(result.receipts.map(r => r.documentsReady)).toEqual([true,true,true,true]);
  const discovered = skillSystem.listExternalSkillsStrict([result.projectionRoot],{requiredManifestRoots:[result.projectionRoot]});
  expect(discovered.map(s => s.qualified_skill_id).sort()).toEqual(["a1:usage","dws:usage","fourth:usage","github:usage"]);
  skillSystem.validateSkillResources(discovered);
  for (const item of discovered) {
    expect(item).toMatchObject({description:"Original description",when_to_use:"Inspect widgets",not_for:["billing"],intent_hints:["widgets"],requires_tools:["run_command"],requires_capabilities:{widgets:true}});
    for (const file of packages.find(p => p.ref.pluginId === item.qualified_skill_id.split(":")[0])!.files) {
      const output = join(item.path,"references/package",file.path);
      expect(readFileSync(output)).toEqual(Buffer.from(file.contentBase64,"base64"));
      expect(sha(readFileSync(output))).toBe(file.sha256);
      expect(statSync(output).mode & 0o333).toBe(0);
    }
    expect(existsSync(join(item.path,"references/package/private/token"))).toBe(false);
  }
  expect(packages[0]!.ref.digest).not.toBe(packages[0]!.resourcesDigest);
  expect(resources.validatePluginPreparationReceipts(packages,result.receipts)).toEqual(result.receipts);
  expect((await prep(root,packages)).projectionRoot).toBe(result.projectionRoot);
});

test("preparation pins exact file modes under a restrictive process umask", async () => {
  const root = temp(); const packages = await Promise.all(["a1","fourth"].map(id => transfer(root,id)));
  const previous = process.umask(0o077);
  try {
    const result = await prep(root,packages);
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir,{withFileTypes:true})) {
        const full = join(dir,entry.name);
        if (entry.isDirectory()) { expect(statSync(full).mode & 0o777).toBe(0o555); walk(full); }
        else expect(statSync(full).mode & 0o777).toBe(0o444);
      }
    };
    walk(result.projectionRoot);
    for (const pkg of result.packages) walk(pkg.root);
    // Reusing the published tree must pass verification again under the same umask.
    expect((await prep(root,packages)).projectionRoot).toBe(result.projectionRoot);
  } finally { process.umask(previous); }
});

test("canonical digest uses fixed fields, declaration metadata and sorted inventories", () => {
  const declaration = {skills:[{id:"fourth:usage",description:"Guide",entry:"SKILL.md",resources:[]}],scripts:[]};
  const files = [{path:"SKILL.md",sha256:"a".repeat(64)}];
  const expected = sha('{"declaration":{"skills":[{"id":"fourth:usage","description":"Guide","entry":"SKILL.md","resources":[]}],"scripts":[]},"files":[{"path":"SKILL.md","sha256":"' + "a".repeat(64) + '"}]}');
  expect(resources.pluginResourcesDigest(declaration,files)).toBe(expected);
});

test.each(["missing","extra","tampered","digest","base64","duplicate","foreign","ids","traversal","oversized","unknown"])("invalid %s transfer rejects the entire preparation before publishing", async kind => {
  const root=temp(); const good=await transfer(root); const bad=structuredClone(good); bad.ref={...bad.ref,pluginId:"other"};
  bad.declaration.skills[0]!.id="other:usage"; bad.skillIds=["other:usage"];
  bad.resourcesDigest=resources.pluginResourcesDigest(bad.declaration,bad.files);
  if(kind==="missing") bad.files.pop();
  if(kind==="extra") bad.files.push({...bad.files[0]!,path:"extra"});
  if(kind==="tampered") bad.files[0]!.contentBase64=Buffer.from("bad").toString("base64");
  if(kind==="digest") bad.resourcesDigest="f".repeat(64);
  if(kind==="base64") bad.files[0]!.contentBase64 += "\n";
  if(kind==="duplicate") bad.files.push(bad.files[0]!);
  if(kind==="foreign") bad.declaration.skills[0]!.id="foreign:usage";
  if(kind==="ids") bad.skillIds=[];
  if(kind==="traversal") bad.declaration.skills[0]!.entry="../SKILL.md";
  if(kind==="oversized") bad.files[0]!.contentBase64=Buffer.alloc(1024*1024+1).toString("base64");
  if(kind==="unknown") Object.assign(bad,{hostPath:"/secret"});
  await expect(prep(root,[good,bad])).rejects.toThrow();
  expect(existsSync(join(root,"receiver"))).toBe(false);
});

test("rejects dual-use private adapter and dependency resources", async () => {
  for(const kind of ["adapter","dependency"]) {
    const root=temp(); const stored=await fixture(root,"fourth",m => {
      if(kind==="adapter") m.auth={adapter:"scripts/check.py",allowedAuthorizationOrigins:["https://example.com"],kinds:["device_code"]};
      else m.dependencies=[{id:"data",source:"managed",path:"scripts/check.py",sha256:sha("x"),executable:false}];
    });
    await expect(resources.buildPluginResourceTransfer(stored)).rejects.toThrow();
  }
});

test("cached original and projection tampering or symlinks cannot return ready receipts", async () => {
  for(const kind of ["original","projection","symlink"]) {
    const root=temp(); const p=await transfer(root); const result=await prep(root,[p]);
    const path=kind==="original" ? join(result.packages[0]!.root,p.files[0]!.path) : join(result.projectionRoot,"fourth:usage","SKILL.md");
    if(kind==="symlink") { chmodSync(join(result.projectionRoot,"fourth:usage"),0o755); rmSync(path); symlinkSync(join(result.packages[0]!.root,p.files[0]!.path),path); }
    else { chmodSync(path,0o644); writeFileSync(path,"changed"); chmodSync(path,0o444); }
    await expect(prep(root,[p])).rejects.toThrow();
  }
});

test("combined selection allows usage but refuses explicit and normalized collisions", async () => {
  for(const name of ["usage","github:usage"]) {
    const root=temp(); const p=await transfer(root,"github"); const userRoot=join(root,"user"); mkdirSync(join(userRoot,"user-skill"),{recursive:true});
    writeFileSync(join(userRoot,"user-skill","SKILL.md"),`---\nname: ${name}\ndescription: User\n---\nUser\n`);
    if(name==="usage") expect((await prep(root,[p],[userRoot])).receipts[0]!.documentsReady).toBe(true);
    else await expect(prep(root,[p],[userRoot])).rejects.toThrow("plugin_skill_conflict");
  }
  const root=temp(); const packages=await Promise.all(["a-b","a--b"].map(id=>transfer(root,id)));
  await expect(prep(root,packages)).rejects.toThrow("plugin_skill_conflict");
});

test("receipt set must match every full ref and digest exactly", async () => {
  const root=temp();const p=await transfer(root);const {receipts}=await prep(root,[p]);
  for(const response of [[],[...receipts,...receipts],[{...receipts[0],resourcesDigest:"f".repeat(64)}],[{...receipts[0],ref:{...p.ref,version:"2.0.0"}}]]) expect(()=>resources.validatePluginPreparationReceipts([p],response)).toThrow();
});

test("strict support, preparation and command contracts reject authority and bounded input violations", () => {
  expect(pluginSupportResultSchema.safeParse({resourceProtocol:1,commandProtocol:1}).success).toBe(true);
  expect(pluginSupportResultSchema.safeParse({resourceProtocol:1,commandProtocol:1,extra:true}).success).toBe(false);
  expect(pluginPrepareParamsSchema.safeParse({preparationId:"p",packages:[],root:"/host"}).success).toBe(false);
  const command={runRef:"run",bindingId:"binding",argv:["status"]};
  expect(pluginCommandRequestSchema.safeParse(command).success).toBe(true);
  for(const extra of [{pluginId:"github"},{userId:"u"},{path:"/bin"},{argv:["x".repeat(8193)]},{argv:Array(257).fill("x")}]) expect(pluginCommandRequestSchema.safeParse({...command,...extra}).success).toBe(false);
});

test("empty preparation and command-only packages produce a reusable empty discovery root", async () => {
  const root=temp(); const empty=await prep(root,[]);expect(empty.receipts).toEqual([]);expect(readdirSync(empty.projectionRoot)).toEqual([]);
  expect((await prep(root,[])).projectionRoot).toBe(empty.projectionRoot);
  const stored=await fixture(root,"command-only",m=>{m.skills=[];m.scripts=[];});
  const p=await resources.buildPluginResourceTransfer(stored);
  expect((await prep(root,[p])).receipts[0]!.documentsReady).toBe(true);
});

test("64 package and 16 MiB budgets apply to the entire request", async () => {
  const root=temp();const p=await transfer(root);const bytes=Buffer.alloc(1024*1024,97);
  const copies=Array.from({length:65},(_,i)=>{
    const copy=structuredClone(p);copy.ref.pluginId=`p${i}`;copy.declaration.skills[0]!.id=`p${i}:usage`;copy.skillIds=[`p${i}:usage`];copy.resourcesDigest=resources.pluginResourcesDigest(copy.declaration,copy.files);return copy;
  });
  expect(()=>resources.validatePluginResourceTransfers(copies)).toThrow();
  for(const copy of copies.slice(0,16)) {
    copy.declaration={skills:[],scripts:["data"]};copy.skillIds=[];copy.files=[{path:"data",sha256:sha(bytes),contentBase64:bytes.toString("base64")}];copy.resourcesDigest=resources.pluginResourcesDigest(copy.declaration,copy.files);
  }
  expect(resources.validatePluginResourceTransfers(copies.slice(0,16))).toHaveLength(16);
  expect(()=>resources.validatePluginResourceTransfers(copies.slice(0,17))).toThrow();
});

test("derived projection refuses more than 128 MiB before creating receiver data", async () => {
  const root=temp();const p=await transfer(root);const bytes=Buffer.alloc(1024*1024,97);
  p.declaration.scripts=["data"];p.files=p.files.filter(f=>f.path!=="scripts/check.py");p.files.push({path:"data",sha256:sha(bytes),contentBase64:bytes.toString("base64")});
  p.declaration.skills=Array.from({length:129},(_,i)=>({...p.declaration.skills[0]!,id:`fourth:s${i}`}));p.skillIds=p.declaration.skills.map(s=>s.id);p.resourcesDigest=resources.pluginResourcesDigest(p.declaration,p.files);
  await expect(prep(root,[p])).rejects.toThrow();
  expect(existsSync(join(root,"receiver"))).toBe(false);
});

test("too many combined roots refuses readiness", async () => {
  const root=temp();const p=await transfer(root);const selected=Array.from({length:64},(_,i)=>{const path=join(root,`root-${i}`);mkdirSync(path);return path;});
  await expect(prep(root,[p],selected)).rejects.toThrow();
});

test("cached empty package directories remain part of the exact inventory", async () => {
  const root=temp();const stored=await fixture(root,"empty",m=>{m.skills=[];m.scripts=[];});const p=await resources.buildPluginResourceTransfer(stored);
  const result=await prep(root,[p]);const originalRoot=result.packages[0]!.root;
  chmodSync(join(originalRoot,".."),0o755);rmSync(originalRoot,{recursive:true});chmodSync(join(originalRoot,".."),0o555);
  await expect(prep(root,[p])).rejects.toThrow();
});
