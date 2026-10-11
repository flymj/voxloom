import { skillSystem } from "@aerie/agent-core";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { PluginResourceTransfer } from "../executor/plugin-contract.ts";

function invalid(): never { throw new Error("plugin_skill_invalid"); }
function conflict(): never { throw new Error("plugin_skill_conflict"); }
/** Deterministic projection bytes, separate from the untouched original transfer digest. */
export function buildPluginSkillProjection(packages: readonly PluginResourceTransfer[]): {files:Map<string,Buffer>;skillIds:string[]} {
  const files=new Map<string,Buffer>();const skillIds:string[]=[];
  let totalBytes=0; const entries=new Set<string>();
  const add=(path:string,bytes:Buffer):void=>{
    totalBytes+=bytes.length; entries.add(path);
    let parent=dirname(path);while(parent!=="." && parent!=="skills") { entries.add(parent);parent=dirname(parent); }
    if(totalBytes>128*1024*1024 || entries.size>16384) invalid();
    files.set(path,bytes);
  };
  for(const pkg of packages) {
    const originals=new Map(pkg.files.map(f=>[f.path,Buffer.from(f.contentBase64,"base64")]));
    for(const skill of pkg.declaration.skills) {
      const bytes=originals.get(skill.entry);if(!bytes) invalid();
      const manifest=bytes.toString("utf8");if(!Buffer.from(manifest).equals(bytes)) invalid();
      const metadata=skillSystem.validateSkillPackageInput({manifest,directoryName:skill.id,resources:[{relativePath:"SKILL.md",size:bytes.length}]});
      const frontmatter={id:skill.id,name:skill.id,display_name:`${pkg.ref.pluginId}: ${metadata.name}`,version:pkg.ref.version,description:metadata.description||skill.description,when_to_use:metadata.when_to_use,not_for:metadata.not_for,intent_hints:metadata.intent_hints,requires_tools:metadata.requires_tools,requires_capabilities:metadata.requires_capabilities};
      const text=`---\n${Object.entries(frontmatter).map(([key,value])=>`${key}: ${JSON.stringify(value)}`).join("\n")}\n---\n\n${skill.description}\n\nBefore using this plugin, load its original instructions with skill.list_resources using qualified ID ${skill.id} and prefix references/package/${dirname(skill.entry)==="."?"":`${dirname(skill.entry)}/`}. Follow pagination, then pass the returned resource_ref for references/package/${skill.entry} to skill.read_resource. Prefer its returned digest reference.\n\nResolve relative links against the original document's package-relative directory, then prefix references/package/. Read only paths in the returned inventory; reject paths outside this package or the declared resources. Original entry: ${skill.entry}.\n\nScripts are reference data only. Use the current run's declared command alias/binding for operations.\n`;
      const prefix=`skills/${skill.id}/`;const wrapper=Buffer.from(text);add(`${prefix}SKILL.md`,wrapper);skillIds.push(skill.id);
      const inventory=[{relativePath:"SKILL.md",size:wrapper.length}];
      for(const path of new Set([skill.entry,...skill.resources,...pkg.declaration.scripts])) {
        const content=originals.get(path);if(!content) invalid();
        const relativePath=`references/package/${path}`;inventory.push({relativePath,size:content.length});add(`${prefix}${relativePath}`,content);
      }
      skillSystem.validateSkillPackageInput({manifest:text,directoryName:skill.id,resources:inventory});
    }
  }
  if(new Set(skillIds).size!==skillIds.length) conflict();
  return {files,skillIds};
}
/** Public Runtime discovery + the same tree/byte validators used by Runtime freezing.
 * Runtime still freezes/revalidates this complete roots selection at run admission. */
export function preflightPluginSkillScope(pluginRoot:string,selectedRoots:readonly string[]=[],expectedPluginIds:readonly string[]=[]) {
  const roots=[pluginRoot,...selectedRoots];if(roots.length>64) invalid();
  const canonical=new Set<string>();const all:skillSystem.DiscoveredSkill[]=[];
  for(const root of roots) {
    if(!isAbsolute(root) || !lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) invalid();
    const real=realpathSync(root);if(canonical.has(real)) conflict();canonical.add(real);
    let count=0;
    for(const entry of readdirSync(root,{withFileTypes:true})) {
      if(entry.isSymbolicLink()) invalid();
      if(entry.isDirectory()) { if(!lstatSync(join(root,entry.name,"SKILL.md")).isFile()) invalid();count++; }
    }
    const discovered=skillSystem.listExternalSkillsStrict([root],{requiredManifestRoots:[root],onDiagnostic:invalid});
    if(discovered.length!==count) conflict();
    if(root===pluginRoot) {
      if(discovered.length!==expectedPluginIds.length) conflict();
      for(const id of expectedPluginIds) if(!discovered.some(s=>s.qualified_skill_id===id && s.path===join(root,id))) conflict();
    }
    all.push(...discovered);
  }
  if(new Set(all.map(s=>s.skill_id)).size!==all.length || new Set(all.map(s=>s.qualified_skill_id)).size!==all.length) conflict();
  const combined=skillSystem.listExternalSkillsStrict(roots,{requiredManifestRoots:roots,onDiagnostic:invalid});
  if(combined.length!==all.length) conflict();
  skillSystem.validateSkillResources(combined);
  return combined;
}
