import { expect, test } from "bun:test";
import { agentRun, type inProcess } from "@aerie/agent-core";
import { CONTROL_TOOLS } from "../src/control/catalog.ts";
import { answerLaneAwareness, commonAgentAwareness, directorySkillNames } from "../src/runtime/agent-awareness.ts";
import { builtinSkillIndex, readBuiltinSkill } from "../src/skills/host-skills.ts";

const subject = { subject_id: "private-agent-id", subject_revision: 4 };
const binding = (provider_id: string, operations: string[]): inProcess.HostCapabilityBinding => ({
  schema_version: "flyclaw.runtime.host-capability-binding.v1", ...subject, grants: [{ provider_id, operations }],
});

test("every turn names the host, a short directory of builtin documents and the rule for secrets", () => {
  const text = commonAgentAwareness();
  for (const concept of ["默认的简体中文", "本轮管理工具入口：无", "宿主不是用户正在询问的产品", "你运行在 VoxLoom 里", "Flybots", "能力目录", "skill.load", "说明不增加权限", "不要在对话里索要", "问的是其他产品时不要读这些说明"])
    expect(text).toContain(concept);
  expect(text).not.toContain("private-agent-id");
});

test("the directory names exactly the embedded documents and stays an index, not their descriptions", () => {
  const index = builtinSkillIndex();
  expect([...directorySkillNames()].sort()).toEqual(index.map(skill => skill.name).sort());
  const text = commonAgentAwareness();
  for (const skill of index) {
    expect(text).toContain(`：${skill.name}`);
    expect(text).not.toContain(skill.description);
  }
  const lines = text.split("\n").filter(line => line.startsWith("- "));
  expect(lines).toHaveLength(index.length);
  for (const line of lines) expect(line.length).toBeLessThan(80);
});

test("the connect-services document names only tools that exist", () => {
  const document = readBuiltinSkill("voxloom-connect-services")!;
  const names = new Set(CONTROL_TOOLS.map(tool => tool.name));
  const mentioned = [...document.matchAll(/`(?:voxloom_admin\.)?((?:add|test|list|rotate|start|update|connect)_[a-z_]+)`/gu)].map(match => match[1]!);
  expect(mentioned).toContain("add_mcp_server_with_token");
  expect(mentioned).toContain("connect_account");
  expect(mentioned.filter(name => !names.has(name) && name !== "update_config")).toEqual([]);
});

test("runtime awareness lists only bound management entries and distinguishes the two scheduling APIs", () => {
  const personal = commonAgentAwareness({ hostCapabilityBinding: binding("voxloom.agent-self", ["describe", "schedule_list"]) });
  expect(personal).toContain("本轮管理工具入口：agent_self.describe、agent_self.schedule_list");
  expect(personal).toContain("agent_self.describe");
  expect(personal).toContain("宿主仍会逐次校验");
  expect(personal).not.toContain("agent_self.schedule_create");
  const conversation = commonAgentAwareness({ hostCapabilityBinding: binding("voxloom.routines", ["list", "create"]) });
  expect(conversation).toContain("本轮管理工具入口：schedule.list、schedule.create");
  expect(conversation).not.toContain("agent_self.schedule_list");
});

test("skill operation subset: without install there is no source text, with it the forwarded sources (links, or a workspace folder uploaded by the executor) are stated without paths or subject IDs", () => {
  const text = commonAgentAwareness({
    hostSkillBinding: { schema_version: "flyclaw.runtime.host-skill-binding.v1", ...subject, allowed_operations: ["info", "list"] },
    skillSources: "git",
  });
  expect(text).toContain("本轮管理工具入口：host_skills.info、host_skills.list");
  expect(text).not.toContain("host_skills.install");
  expect(text).not.toContain("工作目录里的一个文件夹");
  expect(text).toContain("本轮没有技能安装入口");
  expect(text).toContain("永远不会被加载");
  const installing = commonAgentAwareness({
    hostSkillBinding: { schema_version: "flyclaw.runtime.host-skill-binding.v1", ...subject, allowed_operations: ["info", "list", "install", "enable"] },
    skillSources: "git",
  });
  expect(installing).toContain("Git 仓库或 https 压缩包链接，或你本轮工作目录里的一个文件夹");
  expect(installing).not.toContain(subject.subject_id);
  expect(text).not.toContain("本地路径不可达");
  expect(text).not.toContain(subject.subject_id);
});

test("tool-free chat ignores management bindings and reads the documents through the host's protocol", () => {
  const text = commonAgentAwareness({ mode: "chat", hostCapabilityBinding: binding("voxloom.agent-self", ["schedule_create"]) });
  expect(text).toContain("本轮管理工具入口：无");
  expect(text).toContain("只读");
  expect(text).toContain("voxloom-product-guide");
  expect(text).not.toContain("skill.load");
  expect(text).not.toContain("agent_self.schedule_create");
});

test("external awareness transmits boundaries but no directory: the receiver cannot load these documents", () => {
  const text = commonAgentAwareness({ mode: "external", modelId: "private-model", skillNames: ["private-skill"], hostCapabilityBinding: binding("voxloom.agent-self", ["schedule_create"]) });
  expect(text).toContain("不会随任务消息传递");
  expect(text).toContain("当前执行环境");
  expect(text).not.toContain("能力目录");
  expect(text).not.toMatch(/private-|skill\.load|agent_self\.schedule_create|voxloom-product-guide/);
});

test("R12: runtime awareness carries the git rules in one line; chat and external awareness do not", () => {
  const runtime = commonAgentAwareness({});
  expect(runtime).toContain("projects/<主机>/<组织>/<仓库>");
  expect(runtime).toContain("shell 没有 git 凭据");
  expect(runtime).toContain("acode / gh");
  expect(runtime).toContain("不使用 --force");
  expect(runtime.split("\n").filter((line) => line.includes("git 仓库"))).toHaveLength(1);
  expect(commonAgentAwareness({ mode: "chat" })).not.toContain("projects/<主机>");
  expect(commonAgentAwareness({ mode: "external" })).not.toContain("projects/<主机>");
});


test.each(["runtime", "chat", "external"] as const)("%s awareness separates the host from the subject and the user's environment", mode => {
  const text = commonAgentAwareness({ mode });
  expect(text).toContain("宿主不是用户正在询问的产品");
  expect(text).toContain("服务器配置不能当作用户环境");
  expect(text).toContain("被问产品");
});

test("the self-Skill rule appears only where host_skills.install is actually granted", () => {
  const bindingWith = (operations: Array<"info" | "list" | "install" | "enable">): inProcess.HostSkillBinding => ({
    schema_version: "flyclaw.runtime.host-skill-binding.v1", ...subject, allowed_operations: operations,
  });
  const full = commonAgentAwareness({ hostSkillBinding: bindingWith(["info", "list", "install", "enable"]) });
  expect(full).toContain("技能自建");
  expect(full).toContain("host_skills.install");
  expect(full).toContain("host_skills.enable");
  expect(full.match(/技能自建/gu)).toHaveLength(1);
  expect(commonAgentAwareness({ hostSkillBinding: bindingWith(["info", "list"]) })).not.toContain("技能自建");
  expect(commonAgentAwareness({ hostSkillBinding: bindingWith(["info", "list", "install"]) })).toContain("技能自建");
  expect(commonAgentAwareness({ mode: "chat", hostSkillBinding: bindingWith(["info", "list", "install", "enable"]) })).not.toContain("技能自建");
  expect(commonAgentAwareness({ mode: "external", hostSkillBinding: bindingWith(["info", "list", "install", "enable"]) })).not.toContain("技能自建");
});

test("the skill-revision rule appears only for a runtime run that holds propose_skill_revision", () => {
  const on = commonAgentAwareness({ skillRevisionTool: true });
  expect(on).toContain("技能修订：");
  expect(on.match(/技能修订：/gu)).toHaveLength(1);
  expect(on).toContain("propose_skill_revision");
  expect(on).toContain("绝不自己覆盖该技能");
  expect(on.split("\n").filter(line => line.startsWith("技能修订："))).toHaveLength(1);
  expect(commonAgentAwareness()).not.toContain("技能修订");
  expect(commonAgentAwareness({ skillRevisionTool: false })).not.toContain("技能修订");
  expect(commonAgentAwareness({ mode: "chat", skillRevisionTool: true })).not.toContain("技能修订");
  expect(commonAgentAwareness({ mode: "external", skillRevisionTool: true })).not.toContain("技能修订");
  // independent of the self-skill rule
  expect(on).not.toContain("技能自建");
});

test("every runtime run is told to search the existing skills first", () => {
  const bindingWith = (operations: Array<"info" | "list" | "install" | "enable">): inProcess.HostSkillBinding => ({
    schema_version: "flyclaw.runtime.host-skill-binding.v1", ...subject, allowed_operations: operations,
  });
  for (const input of [
    {},
    { hostSkillBinding: bindingWith(["info", "list"]) },
    { hostSkillBinding: bindingWith(["info", "list", "install", "enable"]) },
  ]) {
    const text = commonAgentAwareness(input);
    expect(text).toContain("技能先查");
    expect(text).toContain("Agent 已选、账号级库、群共享、内置说明");
    expect(text).not.toContain("skill.search");
    expect(text.match(/技能先查/gu)).toHaveLength(1);
  }
  expect(commonAgentAwareness({ mode: "chat" })).not.toContain("技能先查");
  expect(commonAgentAwareness({ mode: "external" })).not.toContain("技能先查");
});

test("a coding task is pointed at the delivery document", () => {
  expect(commonAgentAwareness({ codingTask: true })).toContain("本轮是代码改动任务");
  expect(commonAgentAwareness()).not.toContain("本轮是代码改动任务");
});

test("a runtime run adds no narration rule and no second voice; the completion lanes include the Runtime's voice once", () => {
  const voice = agentRun.AGENT_VOICE_INSTRUCTIONS;
  const runtime = commonAgentAwareness({});
  expect(runtime).not.toContain("进展旁白");
  expect(runtime).not.toContain(voice);
  expect(commonAgentAwareness({ mode: "external" })).not.toContain("进展旁白");
  expect(commonAgentAwareness({ mode: "chat" }).split(voice)).toHaveLength(2);
  expect(answerLaneAwareness({ modelId: "m", revision: 1 }).split(voice)).toHaveLength(2);
});
