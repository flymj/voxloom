import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PluginPreparationReceipt, StoredPluginPackage } from "../plugins/model.ts";
import { verifyPluginPackageSync } from "../plugins/package-store.ts";
import { buildPluginSkillProjection, preflightPluginSkillScope } from "../skills/plugin-skill-projection.ts";
import { PLUGIN_MAX_FILE_BYTES, PLUGIN_MAX_PACKAGES, PLUGIN_MAX_RESOURCE_BYTES, pluginPrepareParamsSchema, pluginPrepareResultSchema, pluginResourceTransferSchema, type PluginResourceDeclaration, type PluginResourceTransfer } from "./plugin-contract.ts";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const compare = (a: string,b: string) => a < b ? -1 : a > b ? 1 : 0;
function fail(): never { throw new Error("plugin_resources_invalid"); }
function unique(values: readonly string[]): void { if(new Set(values).size!==values.length) fail(); }
function expectedPaths(d: PluginResourceDeclaration): string[] { return [...new Set([...d.skills.flatMap(s=>[s.entry,...s.resources]),...d.scripts])].sort(compare); }
/** Fixed-field JSON, UTF-8 SHA-256; excludes package identity and Base64 encoding. */
export function pluginResourcesDigest(declaration: PluginResourceDeclaration, files: readonly {path:string;sha256:string}[]): string {
  return sha(JSON.stringify({declaration:{skills:[...declaration.skills].sort((a,b)=>compare(a.id,b.id)).map(s=>({id:s.id,description:s.description,entry:s.entry,resources:[...s.resources].sort(compare)})),scripts:[...declaration.scripts].sort(compare)},files:[...files].sort((a,b)=>compare(a.path,b.path)).map(f=>({path:f.path,sha256:f.sha256}))}));
}
/** Reads regular, single-link files without following links, including ancestor links. */
function readRegular(path: string): Buffer {
  const before=lstatSync(path);
  if(!before.isFile() || before.nlink!==1 || realpathSync(path)!==path) fail();
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const opened=fstatSync(fd);
    if(!opened.isFile() || opened.nlink!==1 || opened.ino!==before.ino || opened.dev!==before.dev) fail();
    const bytes=readFileSync(fd); const after=fstatSync(fd); const current=lstatSync(path);
    if(after.size!==bytes.length || after.mtimeMs!==opened.mtimeMs || after.ctimeMs!==opened.ctimeMs || current.ino!==opened.ino || current.dev!==opened.dev || current.nlink!==1 || realpathSync(path)!==path) fail();
    return bytes;
  } finally { closeSync(fd); }
}
/** Only immutable, verified store packages may supply a transfer. No host account/config reads. */
export async function buildPluginResourceTransfer(pkg: StoredPluginPackage): Promise<PluginResourceTransfer> {
  verifyPluginPackageSync(pkg);
  const d=pkg.definition;
  const declaration: PluginResourceDeclaration={skills:d.skills.map(s=>({id:`${pkg.ref.pluginId}:${s.name}`,description:s.description,entry:s.entry,resources:[...s.resources]})),scripts:[...d.scripts]};
  const privatePaths=new Set(["plugin.json",...d.commands.map(c=>c.adapter),...(d.auth?[d.auth.adapter]:[]),...(d.taskConnector?[d.taskConnector.adapter]:[]),...d.dependencies.flatMap(dep=>dep.source==="deployment"?[]:[dep.path])]);
  const files=expectedPaths(declaration).map(path=>{
    if([...privatePaths].some(p=>path===p || path.startsWith(`${p}/`) || p.startsWith(`${path}/`))) fail();
    const bytes=readRegular(join(pkg.root,path));
    return {path,sha256:sha(bytes),contentBase64:bytes.toString("base64")};
  });
  const transfer={ref:{...pkg.ref},resourcesDigest:pluginResourcesDigest(declaration,files),declaration,files,skillIds:declaration.skills.map(s=>s.id)};
  validatePluginResourceTransfers([transfer]);
  // Detect a package changed during collection as well as prior to collection.
  verifyPluginPackageSync(pkg);
  return transfer;
}
export async function buildPluginResourceTransfers(packages: readonly StoredPluginPackage[]): Promise<PluginResourceTransfer[]> {
  if(packages.length>PLUGIN_MAX_PACKAGES) fail();
  const transfers=[]; for(const pkg of packages) transfers.push(await buildPluginResourceTransfer(pkg));
  return validatePluginResourceTransfers(transfers);
}
/** Checks the complete request before any receiver filesystem publication. */
export function validatePluginResourceTransfers(input: unknown): PluginResourceTransfer[] {
  if(!Array.isArray(input) || input.length>PLUGIN_MAX_PACKAGES) fail();
  const packages=input.map(p=>pluginResourceTransferSchema.parse(p)); let total=0;
  unique(packages.map(p=>p.ref.pluginId));
  for(const p of packages) {
    unique(p.skillIds); unique(p.declaration.skills.map(s=>s.id)); unique(p.declaration.scripts); unique(p.files.map(f=>f.path));
    for(const skill of p.declaration.skills) { if(!skill.id.startsWith(`${p.ref.pluginId}:`)) fail(); unique(skill.resources); }
    if(JSON.stringify([...p.skillIds].sort(compare))!==JSON.stringify(p.declaration.skills.map(s=>s.id).sort(compare))) fail();
    if(JSON.stringify(expectedPaths(p.declaration))!==JSON.stringify(p.files.map(f=>f.path).sort(compare))) fail();
    for(const f of p.files) {
      if(!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(f.contentBase64)) fail();
      const length=f.contentBase64.length/4*3-(f.contentBase64.endsWith("==")?2:f.contentBase64.endsWith("=")?1:0);
      total+=length; if(length>PLUGIN_MAX_FILE_BYTES || total>PLUGIN_MAX_RESOURCE_BYTES) fail();
      const bytes=Buffer.from(f.contentBase64,"base64");
      if(bytes.length!==length || bytes.toString("base64")!==f.contentBase64 || sha(bytes)!==f.sha256) fail();
    }
    if(pluginResourcesDigest(p.declaration,p.files)!==p.resourcesDigest) fail();
  }
  return packages;
}
/** Caller owns authenticated session/preparationId correlation. Receipts confer no authority. */
export function validatePluginPreparationReceipts(expected: readonly PluginResourceTransfer[], input: unknown): PluginPreparationReceipt[] {
  const receipts=pluginPrepareResultSchema.parse(input); const trusted=validatePluginResourceTransfers(expected);
  if(receipts.length!==trusted.length) fail(); unique(receipts.map(r=>r.ref.pluginId));
  for(const p of trusted) {
    const r=receipts.find(r=>r.ref.pluginId===p.ref.pluginId);
    if(!r || r.ref.version!==p.ref.version || r.ref.digest!==p.ref.digest || r.resourcesDigest!==p.resourcesDigest || (r.documentsReady && r.reason!==null)) fail();
  }
  return receipts;
}

function directories(files: Map<string,Buffer>, emptyDirectories: readonly string[]): Set<string> {
  const dirs=new Set(["", ...emptyDirectories]);
  for(const path of files.keys()) { let d=dirname(path); while(d!==".") { dirs.add(d);d=dirname(d); } }
  return dirs;
}
function verifyTree(root: string, files: Map<string,Buffer>, emptyDirectories: readonly string[]): void {
  const dirs=directories(files, emptyDirectories); const seen=new Set<string>(); const seenDirectories=new Set<string>();
  function walk(path:string) {
    const full=join(root,path);const stat=lstatSync(full);
    if(!stat.isDirectory() || realpathSync(full)!==full || (stat.mode&0o7777)!==0o555 || !dirs.has(path)) fail();
    seenDirectories.add(path);
    for(const name of readdirSync(full)) {
      const relative=path?`${path}/${name}`:name;const child=join(root,relative);const s=lstatSync(child);
      if(s.isDirectory()) walk(relative);
      else { const expected=files.get(relative);if(!expected || (s.mode&0o7777)!==0o444 || !readRegular(child).equals(expected)) fail();seen.add(relative); }
    }
  }
  walk(""); if(seen.size!==files.size || seenDirectories.size!==dirs.size) fail();
}
/** root and selectedRoots are trusted local executor paths, never wire fields. */
export async function preparePluginResources(input: {root:string;preparationId:string;packages:unknown;selectedRoots?:readonly string[]}) {
  const request=pluginPrepareParamsSchema.parse({preparationId:input.preparationId,packages:input.packages});
  const packages=validatePluginResourceTransfers(request.packages);
  const projection=buildPluginSkillProjection(packages);
  const emptyDirectories=["skills",...(packages.length?["packages",...packages.map(p=>`packages/${p.ref.pluginId}`)]:[])];
  const files=new Map<string,Buffer>(projection.files);
  for(const p of packages) for(const file of p.files) files.set(`packages/${p.ref.pluginId}/${file.path}`,Buffer.from(file.contentBase64,"base64"));
  // One atomic object covers the entire request, including all generated wrappers.
  const key=sha(JSON.stringify({format:1,packages:packages.map(p=>({ref:p.ref,resourcesDigest:p.resourcesDigest})).sort((a,b)=>compare(a.ref.pluginId,b.ref.pluginId)),files:[...files].sort(([a],[b])=>compare(a,b)).map(([path,bytes])=>({path,sha256:sha(bytes)}))}));
  mkdirSync(input.root,{recursive:true,mode:0o700});
  if(!lstatSync(input.root).isDirectory() || lstatSync(input.root).isSymbolicLink()) fail();
  const root=realpathSync(input.root);const destination=join(root,key);
  if(!existsSync(destination)) {
    const staging=mkdtempSync(join(root,".prepare-"));
    try {
      // writeFileSync modes pass through the process umask (the executor unit uses 0077), so pin the
      // exact modes verifyTree expects instead of relying on the requested creation mode.
      for(const [path,bytes] of files) { const full=join(staging,path);mkdirSync(dirname(full),{recursive:true,mode:0o700});writeFileSync(full,bytes,{flag:"wx",mode:0o444});chmodSync(full,0o444); }
      // Empty selections still expose one usable discovery container.
      for(const path of emptyDirectories) mkdirSync(join(staging,path),{recursive:true,mode:0o700});
      const freeze=(dir:string):void=>{for(const e of readdirSync(dir,{withFileTypes:true})) if(e.isDirectory()) freeze(join(dir,e.name));chmodSync(dir,0o555);};
      for(const e of readdirSync(staging,{withFileTypes:true})) if(e.isDirectory()) freeze(join(staging,e.name));
      preflightPluginSkillScope(join(staging,"skills"),input.selectedRoots??[],projection.skillIds);
      // Freeze the top-level directory only after rename: macOS <= 26.3 rejects renaming a 0o555 directory with EACCES.
      let published=false;
      try { renameSync(staging,destination); published=true; }
      catch(error) { if(!existsSync(destination)) throw error; }
      if(published) chmodSync(destination,0o555);
    } finally {
      if(existsSync(staging)) {
        const thaw=(dir:string):void=>{chmodSync(dir,0o700);for(const e of readdirSync(dir,{withFileTypes:true})) if(e.isDirectory()&&!e.isSymbolicLink()) thaw(join(dir,e.name));};
        thaw(staging);rmSync(staging,{recursive:true,force:true});
      }
    }
  }
  verifyTree(destination,files,emptyDirectories);
  const projectionRoot=join(destination,"skills");
  const catalog=preflightPluginSkillScope(projectionRoot,input.selectedRoots??[],projection.skillIds);
  return {preparationId:request.preparationId,projectionRoot,catalog,packages:packages.map(p=>({ref:p.ref,resourcesDigest:p.resourcesDigest,root:join(destination,"packages",p.ref.pluginId)})),receipts:packages.map(p=>({ref:p.ref,resourcesDigest:p.resourcesDigest,documentsReady:true,reason:null} satisfies PluginPreparationReceipt))};
}

/** Host-only preparation view; the authenticated executor keeps roots and original declarations off wire. */
export type PreparedPluginRunResources = Awaited<ReturnType<typeof preparePluginResources>> & {
  transfers: readonly PluginResourceTransfer[];
};
