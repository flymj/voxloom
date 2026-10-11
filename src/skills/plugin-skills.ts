/** Host-only prepared document view. Serialized snapshots alone never grant filesystem reads. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { z } from "zod";
import type { RunPluginSnapshot } from "../accounts/personal-tools/plugin-snapshots.ts";
import type { PreparedPluginRunResources } from "../executor/plugin-resources.ts";
import { pluginRelativePathSchema, type PluginSkillId } from "../plugins/model.ts";

export const PLUGIN_DOCUMENT_MAX_BYTES = 256 * 1024;
export const PLUGIN_CHAT_MAX_BYTES = 512 * 1024;
export const pluginAwarenessSchema = z.object({ plugins: z.array(z.object({
  pluginId: z.string(), installed: z.boolean(), connection: z.enum(["connected", "not_connected", "not_required"]),
  documentsReady: z.boolean(), commands: z.array(z.string()), reason: z.string().nullable(),
}).strict()).max(64) }).strict();
export type PluginAwareness = z.infer<typeof pluginAwarenessSchema>;
type Resource = { root: string; path: string; sha256: string };
type View = { index: Array<{name: PluginSkillId; description: string}>; files: Map<string, Resource>; canExecute: boolean; usable?: () => boolean };
const views = new WeakMap<RunPluginSnapshot, View>();
const sameRef = (a: {pluginId:string;version:string;digest:string}, b: typeof a) => a.pluginId===b.pluginId && a.version===b.version && a.digest===b.digest;

/** Only trusted preparation owners call this; the copy is separate from immutable persisted capture. */
export function bindRunPluginResources(snapshot: RunPluginSnapshot, resources: PreparedPluginRunResources, options: {canExecute?:boolean; usable?:()=>boolean} = {}): RunPluginSnapshot {
  const result=structuredClone(snapshot), view:View={index:[],files:new Map(),canExecute:options.canExecute===true,...(options.usable?{usable:options.usable}:{})};
  for(const entry of result.entries) {
    const transfer=resources.transfers.find(t=>sameRef(t.ref,entry.ref));
    const pkg=resources.packages.find(p=>sameRef(p.ref,entry.ref)&&p.resourcesDigest===transfer?.resourcesDigest);
    const receipt=resources.receipts.find(r=>sameRef(r.ref,entry.ref)&&r.resourcesDigest===transfer?.resourcesDigest&&r.documentsReady);
    if(!transfer || !pkg || !receipt) { entry.preparation=null; continue; }
    entry.preparation=structuredClone(receipt);
    for(const skill of transfer.declaration.skills) {
      if(!entry.skillIds.includes(skill.id))continue;
      view.index.push({name:skill.id,description:skill.description});
      for(const path of new Set([skill.entry,...skill.resources,...transfer.declaration.scripts])) {
        const file=transfer.files.find(f=>f.path===path);if(!file)continue;
        const resource={root:pkg.root,path,sha256:file.sha256};
        view.files.set(`${skill.id}\0references/package/${path}`,resource);
        const name=path===skill.entry?"SKILL.md":relative(dirname(skill.entry),path).split("\\").join("/");
        if(!pluginRelativePathSchema.safeParse(name).success)continue;
        view.files.set(`${skill.id}\0${name}`,{root:pkg.root,path,sha256:file.sha256});
      }
    }
  }
  views.set(result,view);return result;
}
/** The executor's accepted resources describe only this run's installed selection. */
export function preparedPluginSkillSnapshot(resources: PreparedPluginRunResources): RunPluginSnapshot {
  return bindRunPluginResources({runId:resources.preparationId,initiatorUserId:"",entries:resources.transfers.map(t=>({
    ref:t.ref,dependencyBindingRef:null,installationGrantGeneration:0,config:{},accountGeneration:null,
    skillIds:t.skillIds,commandBindings:[],preparation:null,
  }))},resources);
}
export function pluginSkillIndex(snapshot: RunPluginSnapshot): readonly {name:PluginSkillId;description:string}[] {
  const view=views.get(snapshot);if(view?.usable && !view.usable())return [];
  return view?.index.map(s=>({...s})) ?? snapshot.entries.flatMap(e=>e.skillIds.map(name=>({name,description:e.skillDescriptions?.[name]??"Installed plugin documentation; preparation required."})));
}
export function pluginAwareness(snapshot: RunPluginSnapshot, options: {canExecute?:boolean} = {}): PluginAwareness {
  const view=views.get(snapshot),usable=!view?.usable || view.usable();
  return {plugins:snapshot.entries.map(e=>{
    const ready=usable && e.preparation?.documentsReady===true;
    const connected=e.authentication==="none"?"not_required":e.accountGeneration===null?"not_connected":"connected";
    const commands=ready&&(view?.canExecute??options.canExecute===true)&&connected!=="not_connected"?e.commandBindings.map(b=>b.alias):[];
    return {pluginId:e.ref.pluginId,installed:usable,connection:connected,documentsReady:ready,commands,
      reason:!usable?"plugin_installation_revoked":!ready?"plugin_documents_unavailable":commands.length?null:connected==="not_connected"?"plugin_account_missing":"plugin_commands_unavailable"};
  })};
}
export async function readRunPluginResource(
  snapshot: RunPluginSnapshot,
  skillId: PluginSkillId,
  relativePath: string,
  options: { signal?: AbortSignal; maxBytes?: number } = {},
): Promise<string | null> {
  const view = views.get(snapshot), signal = options.signal;
  const usable = () => !signal?.aborted && (!view?.usable || view.usable());
  if (!view || !usable() || !pluginRelativePathSchema.safeParse(relativePath).success) return null;
  const resource = view.files.get(`${skillId}\0${relativePath}`);
  if (!resource) return null;
  const limit = Math.min(options.maxBytes ?? PLUGIN_DOCUMENT_MAX_BYTES, PLUGIN_DOCUMENT_MAX_BYTES);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (await realpath(resource.root) !== resource.root) return null;
    let path = resource.root;
    const parts = resource.path.split("/");
    for (const [index, part] of parts.entries()) {
      if (!usable()) return null;
      path = join(path, part);
      const node = await lstat(path);
      if (node.isSymbolicLink()) return null;
      if (index === parts.length - 1 ? !node.isFile() : !node.isDirectory()) return null;
    }
    if (!usable()) return null;
    // A regular leaf can be replaced after lstat. O_NONBLOCK prevents a raced
    // FIFO/device from occupying a filesystem worker before we validate the fd.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat(), current = await lstat(path);
    if (!usable() || !before.isFile() || before.nlink !== 1 || before.size > limit
      || before.ino !== current.ino || before.dev !== current.dev || await realpath(path) !== path) return null;
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      if (!usable()) return null;
      const { bytesRead } = await handle.read(bytes, offset, Math.min(16384, bytes.length - offset), offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const after = await handle.stat(), latest = await lstat(path);
    if (!usable() || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || latest.ino !== before.ino || latest.dev !== before.dev
      || latest.nlink !== 1 || await realpath(path) !== path
      || createHash("sha256").update(bytes).digest("hex") !== resource.sha256) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}
