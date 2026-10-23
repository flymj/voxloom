import { z } from "zod";

export const installationRunPolicySchema = z.object({
  extraPrompt: z.string().max(16_000),
  skillMode: z.enum(["inherit", "selected", "none"]),
  /** QA lane (spec §4): `auto` (default) answers knowledge questions to a KB-bound Agent directly; `never` keeps every message on the general run. */
  qaLane: z.enum(["auto", "never"]).optional(),
  skills: z.array(z.string().min(1).max(256).refine(name => name === name.trim() && !/[\u0000-\u001f]/u.test(name))).max(256),
}).strict().superRefine((p, ctx) => {
  if (new Set(p.skills).size !== p.skills.length || (p.skillMode === "selected" ? p.skills.length === 0 : p.skills.length !== 0)) {
    ctx.addIssue({ code: "custom", path: ["skills"], message: "指定技能需要至少选择一项；继承或禁用模式不可携带技能列表" });
  }
});
export type InstallationRunPolicy = z.infer<typeof installationRunPolicySchema>;
export function normalizeRunPolicy(value: unknown): InstallationRunPolicy {
  return installationRunPolicySchema.parse(value === undefined ? { extraPrompt: "", skillMode: "inherit", skills: [] } : value);
}
export function filterRunSkills<T extends { name: string }>(skills: readonly T[], policy: InstallationRunPolicy): T[] {
  return skills.filter(skill => policy.skillMode === "inherit" || (policy.skillMode === "selected" && policy.skills.includes(skill.name)));
}
export function runPolicyInstruction(policy: InstallationRunPolicy): string | null {
  return policy.extraPrompt.trim() ? `## 本接入的附加指令\n以下指令只作用于当前接入，不改变 Agent 的其他会话，也不改变身份授权或结果投递边界。\n${policy.extraPrompt}` : null;
}


/** Frozen host-owned envelope for local descendants; it is never accepted from task HTTP input. */
export const installationRunContextSchema = z.object({
  policy: installationRunPolicySchema,
  webAccessEnabled: z.boolean(),
  restricted: z.boolean(),
  bindingEpoch: z.number().int().positive(),
  installation: z.object({ installationId: z.string().min(1).max(512), hostAccountId: z.string().min(1).max(128) }).strict(),
}).strict();
export type InstallationRunContext = z.infer<typeof installationRunContextSchema>;


export const INGRESS_WEB_OFF_INSTRUCTION = "本接入关闭了公共网页搜索和抓取。不要改用 Bash/curl、浏览器或联网 Skill 做同类公共检索；需要外网资料时说明需要开启本接入的网页访问，或请用户提供资料，不得伪造检索结果。已授权的 DWS、A1、GitHub 等业务工具，以及普通 Bash 和本地文件处理不受此开关影响。";
