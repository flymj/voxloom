import { mkdirSync, readFileSync, statSync } from "node:fs";
import { openPluginAdminStore } from "../accounts/personal-tools/control-store.ts";
import { type VoxLoomPaths } from "../config/paths.ts";
import { parseOptions, required, success, type CliResult } from "../cli-support.ts";
import { pluginIdSchema } from "./model.ts";

export async function pluginCommand(paths: VoxLoomPaths, args: readonly string[], json: boolean): Promise<CliResult> {
  const [command,operand,...rest]=args;
  if(!["install","list","enable","disable","remove","bind"].includes(command??"")) throw new Error("unknown plugin command");
  const options=parseOptions(command==="list"?args.slice(1):rest,command==="bind"?["--version","--bindings","--expected-revision"]:command==="enable"?["--version","--expected-revision"]:command==="disable"||command==="remove"?["--expected-revision"]:[],command==="enable"?["--documents-only"]:[]);
  if(command!=="list" && (!operand || operand.startsWith("--"))) throw new Error("plugin command requires a directory or ID");
  let expected=0;
  if(command==="bind" || command==="enable" || command==="disable" || command==="remove") {
    pluginIdSchema.parse(operand);
    const raw=required(options,"--expected-revision"); expected=Number(raw);
    if(!/^\d+$/.test(raw) || !Number.isSafeInteger(expected) || expected<0) throw new Error("--expected-revision must be a nonnegative integer");
  }
  if(command==="enable" || command==="bind") required(options,"--version");
  if(command==="bind") required(options,"--bindings");
  mkdirSync(paths.root,{recursive:true,mode:0o700});
  const admin=openPluginAdminStore(paths.root);
  try {
    if(command==="list") return success(admin.registry.list(),json);
    if(command==="install") return success(await admin.registry.installDirectory(operand!),json);
    if(command==="enable" || command==="bind") {
      const version=required(options,"--version");
      const selected=admin.registry.list().find(plugin=>plugin.ref.pluginId===operand && plugin.ref.version===version);
      if(!selected) throw new Error("Unknown installed plugin version");
      if(command==="bind") {
        const file=required(options,"--bindings");
        if(statSync(file).size>1024*1024) throw new Error("Binding file exceeds 1 MiB");
        const binding=admin.registry.bind(selected.ref,JSON.parse(readFileSync(file,"utf8")),expected);
        return success({ref:selected.ref,dependencyBindingRef:binding.dependencyBindingRef,bindingRevision:binding.revision},json);
      }
      return success(await (options.flags.has("--documents-only")?admin.registry.admitDocuments(selected.ref,expected):admin.registry.activate(selected.ref,expected)),json);
    }
    if(command==="disable") return success(admin.registry.disable(operand!,expected),json);
    admin.registry.remove(operand!,expected); return success({removed:true,pluginId:operand},json);
  } finally {admin.close();}
}
