import { expect, test } from "bun:test";
import type { inProcess } from "@aerie/agent-core";
import { answerLaneAwareness, commonAgentAwareness } from "../src/runtime/agent-awareness.ts";

const subject = { subject_id: "private-agent-id", subject_revision: 4 };
const binding = (provider_id: string, operations: string[]): inProcess.HostCapabilityBinding => ({
  schema_version: "flyclaw.runtime.host-capability-binding.v1", ...subject, grants: [{ provider_id, operations }],
});

test("an ordinary turn does not advertise builtin product skills or the capability essay", () => {
  const text = commonAgentAwareness({ message: "蚀刻工艺的选择比怎么计算？" });
  expect(text).toContain("使用中文");
  expect(text).toContain("本轮管理工具入口：无");
  expect(text).toContain("宿主不是用户正在询问的产品");
  for (const concept of ["VoxLoom 通用能力与能力边界", "voxloom-product-guide", "voxloom-self-management", "voxloom-connected-accounts", "voxloom-coding-delivery", "skill.load"])
    expect(text).not.toContain(concept);
  expect(text).not.toContain("private-agent-id");
});

test("an explicit VoxLoom question still lists builtin product skills without management grants", () => {
  const text = commonAgentAwareness({ message: "VoxLoom 怎么配置定时任务和技能？" });
  for (const concept of ["定时", "技能", "能力边界", "voxloom-product-guide", "voxloom-self-management", "voxloom-connected-accounts", "voxloom-coding-delivery", "skill.load", "当前运行", "后续", "回执", "使用中文"])
    expect(text).toContain(concept);
  expect(text).toContain("本轮管理工具入口：无");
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

test("tool-free chat ignores management bindings and withholds product docs unless the message asks for them", () => {
  const ordinary = commonAgentAwareness({ mode: "chat", message: "薄膜沉积的原理是什么？", hostCapabilityBinding: binding("voxloom.agent-self", ["schedule_create"]) });
  expect(ordinary).toContain("本轮管理工具入口：无");
  expect(ordinary).toContain("只读");
  expect(ordinary).not.toContain("voxloom-product-guide");
  expect(ordinary).not.toContain("skill.load");
  expect(ordinary).not.toContain("agent_self.schedule_create");
  const product = commonAgentAwareness({ mode: "chat", message: "如何在 VoxLoom 里绑定钉钉并安装技能？" });
  expect(product).toContain("只读");
  expect(product).toContain("voxloom-product-guide");
  expect(product).not.toContain("skill.load");
});

test("external awareness transmits boundaries but not the product essay unless the task asks about VoxLoom", () => {
  const text = commonAgentAwareness({ mode: "external", message: "比较两份工艺记录", modelId: "private-model", skillNames: ["private-skill"], hostCapabilityBinding: binding("voxloom.agent-self", ["schedule_create"]) });
  expect(text).toContain("不会随任务消息传递");
  expect(text).toContain("当前执行环境");
  expect(text).not.toContain("VoxLoom 通用能力与能力边界");
  expect(text).not.toMatch(/private-|skill\.load|agent_self\.schedule_create|voxloom-product-guide/);
  const product = commonAgentAwareness({ mode: "external", message: "说明 VoxLoom 的定时任务怎么配置" });
  expect(product).toContain("VoxLoom 通用能力与能力边界");
  expect(product).not.toContain("voxloom-product-guide");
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
  const text = commonAgentAwareness({ mode, message: "光刻胶厚度要求是多少？" });
  expect(text).toContain("宿主不是用户正在询问的产品");
  expect(text).toContain("服务器配置不能当作用户环境");
  expect(text).toContain("被问产品");
  expect(text).not.toContain("voxloom-product-guide");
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

test("a coding task may name the delivery skill without opening the product guide", () => {
  const text = commonAgentAwareness({ codingTask: true, message: "给仓库补一个回归测试" });
  expect(text).toContain("voxloom-coding-delivery");
  expect(text).not.toContain("voxloom-product-guide");
  expect(text).not.toContain("VoxLoom 通用能力与能力边界");
});

test("the progress narration rule is rendered for runtime runs only, before the management entries", () => {
  const runtime = commonAgentAwareness({});
  expect(runtime).toContain("进展旁白：");
  expect(runtime.match(/进展旁白：/gu)).toHaveLength(1);
  expect(runtime.indexOf("进展旁白：")).toBeLessThan(runtime.indexOf("本轮管理工具入口"));
  expect(commonAgentAwareness({ mode: "runtime", message: "VoxLoom 怎么配置定时任务？" })).toContain("进展旁白：");
  expect(commonAgentAwareness({ mode: "chat" })).not.toContain("进展旁白");
  expect(commonAgentAwareness({ mode: "external" })).not.toContain("进展旁白");
  expect(answerLaneAwareness({ modelId: "m", revision: 1 })).not.toContain("进展旁白");
});
