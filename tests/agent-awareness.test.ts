import { expect, test } from "bun:test";
import type { inProcess } from "@aerie/agent-core";
import { commonAgentAwareness } from "../src/runtime/agent-awareness.ts";

const subject = { subject_id: "private-agent-id", subject_revision: 4 };
const binding = (provider_id: string, operations: string[]): inProcess.HostCapabilityBinding => ({
  schema_version: "flyclaw.runtime.host-capability-binding.v1", ...subject, grants: [{ provider_id, operations }],
});

test("an unprivileged Agent knows builtin abilities and how to consult product docs without management grants", () => {
  const text = commonAgentAwareness({});
  for (const concept of ["定时", "技能", "能力边界", "voxloom-product-guide", "voxloom-self-management", "skill.load", "当前运行", "后续", "回执", "使用中文"])
    expect(text).toContain(concept);
  expect(text).toContain("本轮管理工具入口：无");
  expect(text).not.toContain("private-agent-id");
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

test("skill operation subset and forwarded source limit are retained without paths or subject IDs", () => {
  const text = commonAgentAwareness({
    hostSkillBinding: { schema_version: "flyclaw.runtime.host-skill-binding.v1", ...subject, allowed_operations: ["info", "list"] },
    skillSources: "git",
  });
  expect(text).toContain("本轮管理工具入口：host_skills.info、host_skills.list");
  expect(text).not.toContain("host_skills.install");
  expect(text).toContain("HTTPS/SSH Git");
  expect(text).not.toContain(subject.subject_id);
});

test("tool-free chat ignores even supplied management bindings and uses embedded read-only documents", () => {
  const text = commonAgentAwareness({ mode: "chat", hostCapabilityBinding: binding("voxloom.agent-self", ["schedule_create"]) });
  expect(text).toContain("本轮管理工具入口：无");
  expect(text).toContain("只读");
  expect(text).toContain("voxloom-product-guide");
  expect(text).not.toContain("skill.load");
  expect(text).not.toContain("agent_self.schedule_create");
});

test("external awareness transmits concepts but no local loader or authority claims", () => {
  const text = commonAgentAwareness({ mode: "external", modelId: "private-model", skillNames: ["private-skill"], hostCapabilityBinding: binding("voxloom.agent-self", ["schedule_create"]) });
  expect(text).toContain("不会随任务消息传递");
  expect(text).toContain("当前执行环境");
  expect(text).not.toMatch(/private-|skill\.load|agent_self\.schedule_create/);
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
