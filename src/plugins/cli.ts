import { mkdirSync } from "node:fs";
import { openPluginAdminStore } from "../accounts/personal-tools/control-store.ts";
import { type VoxLoomPaths } from "../config/paths.ts";
import { parseOptions, required, success, type CliResult } from "../cli-support.ts";
import { pluginIdSchema } from "./model.ts";

export async function pluginCommand(paths: VoxLoomPaths, args: readonly string[], json: boolean): Promise<CliResult> {
  const [command,operand,...rest]=args;
  if(!["install","list","enable","disable","remove"].includes(command??"")) throw new Error("unknown plugin command");
  const options=parseOptions(command==="list"?args.slice(1):rest,command==="enable"?["--version","--expected-revision"]:command==="disable"||command==="remove"?["--expected-revision"]:[]);
  if(command!=="list" && (!operand || operand.startsWith("--"))) throw new Error("plugin command requires a directory or ID");
  let expected=0;
  if(command==="enable" || command==="disable" || command==="remove") {
    pluginIdSchema.parse(operand);
    const raw=required(options,"--expected-revision"); expected=Number(raw);
    if(!/^\d+$/.test(raw) || !Number.isSafeInteger(expected) || expected<0) throw new Error("--expected-revision must be a nonnegative integer");
  }
  if(command==="enable") required(options,"--version");
  mkdirSync(paths.root,{recursive:true,mode:0o700});
  const admin=openPluginAdminStore(paths.root);
  try {
    if(command==="list") return success(admin.registry.list(),json);
    if(command==="install") return success(await admin.registry.installDirectory(operand!),json);
    if(command==="enable") {
      const version=required(options,"--version");
      const selected=admin.registry.list().find(plugin=>plugin.ref.pluginId===operand && plugin.ref.version===version);
      if(!selected) throw new Error("Unknown installed plugin version");
      return success(await admin.registry.activate(selected.ref,expected),json);
    }
    if(command==="disable") return success(admin.registry.disable(operand!,expected),json);
    admin.registry.remove(operand!,expected); return success({removed:true,pluginId:operand},json);
  } finally {admin.close();}
}
