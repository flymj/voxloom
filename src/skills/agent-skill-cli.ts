import type { AdminService } from "../admin/admin-service.ts";
import { parseOptions, required, success, type CliResult } from "../cli-support.ts";

/** Agent-scoped installation deliberately does not start a shared Runtime. */
export function agentSkillCommand(admin: AdminService, args: readonly string[], json: boolean): CliResult {
  const action = args[0];
  if (action === "list") {
    const options = parseOptions(args.slice(1), ["--agent"]);
    const agentId = required(options, "--agent");
    const skills = admin.listAgentSkills(agentId);
    return success({ agentId, skills, selected: admin.agent(agentId).skills ?? [], skill_count: skills.length }, json);
  }
  if (action === "install") {
    const source = args[1];
    if (source === undefined || source.startsWith("--")) throw new Error("skill install needs a SOURCE path");
    const options = parseOptions(args.slice(2), ["--agent", "--name"], ["--force"]);
    const agentId = required(options, "--agent");
    const name = options.values.get("--name");
    const installed = admin.installAgentSkill(agentId, source, {
      ...(name === undefined ? {} : { name }),
      force: options.flags.has("--force"),
    });
    return success({ agentId, installed }, json);
  }
  if (action === "remove") {
    const name = args[1];
    if (name === undefined || name.startsWith("--")) throw new Error("skill remove needs a NAME");
    const options = parseOptions(args.slice(2), ["--agent"]);
    const agentId = required(options, "--agent");
    admin.removeAgentSkill(agentId, name);
    return success({ agentId, removed: { name } }, json);
  }
  throw new Error("unknown Agent skill command");
}
