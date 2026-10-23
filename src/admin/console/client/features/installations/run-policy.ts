import type { FeatureContext } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { createFeatureForm, type FormValues } from "../../ui/feature-form.ts";
import { parseInstallationMutation, type Installation, type InstallationRunPolicy } from "./model.ts";

export function createRunPolicyEditor(o: { ctx: FeatureContext; item: Installation; alive(): boolean; writable(): boolean; onConflict(): void; onSaved(): void | Promise<void> }) {
  const node = el("div"), message = status(), slot = el("div"); node.append(message, slot);
  let form: ReturnType<typeof createFeatureForm> | null = null, disposed = false, loading = false;
  const alive = () => !disposed && o.alive();
  const saved: InstallationRunPolicy = o.item.runPolicy ?? { extraPrompt: "", skillMode: "inherit", skills: [] };
  const wanted = (v: FormValues): InstallationRunPolicy => ({ extraPrompt: String(v.extraPrompt ?? ""), skillMode: v.skillMode as InstallationRunPolicy["skillMode"], skills: v.skillMode === "selected" ? JSON.parse(String(v.skills || "[]")) as string[] : [], ...(v.qaLane === "never" ? { qaLane: "never" as const } : {}) });
  const refresh = button("刷新可选技能", () => { void load(); }, "button small"); node.replaceChildren(refresh, message, slot);
  async function load() {
    if (!alive() || loading) return;
    if (form?.isDirty() || form?.isBusy()) { message.textContent = "请先保存或放弃当前草稿，再刷新技能列表。"; return; }
    loading = true; refresh.disabled = true; message.textContent = "正在读取本接入可用的技能…";
    let names = [...saved.skills];
    try {
      const raw = await o.ctx.request("/installations/" + encodeURIComponent(o.item.installationId) + "/skill-choices") as { skills?: unknown };
      if (!alive()) return;
      if (!Array.isArray(raw?.skills)) throw new Error("invalid choices");
      names = [...new Set([...names, ...raw.skills.flatMap(s => s && typeof s === "object" && typeof s.name === "string" ? [s.name] : [])])].sort();
      message.textContent = "仅从已授权能力中选择；选择技能不会增加权限。";
    } catch { if (alive()) message.textContent = "技能列表读取失败，已保存的选择仍保留；不会自动改为全部启用。"; }
    finally { loading = false; if (alive()) refresh.disabled = false; }
    if (!alive()) return;
    form?.dispose();
    form = createFeatureForm({ ...o.ctx, isCurrent: () => alive() && o.writable() }, {
      id: "installation-policy", title: "本接入的指令与技能", autoScroll: false,
      fields: [
        { key: "extraPrompt", label: "附加指令", kind: "textarea", disabled: !o.writable(), hint: "仅叠加到本接入，不修改 Agent；不能改变共享身份、权限和结果回原群的规则。" },
        { key: "skillMode", label: "技能范围", kind: "select", disabled: !o.writable(), options: [["inherit", "继承现有技能"], ["selected", "仅使用所选技能"], ["none", "禁用自定义技能"]] },
        { key: "skills", label: "所选技能", kind: "multiselect", disabled: !o.writable(), options: names.map(n => [n,n]), hint: "只在“仅使用所选技能”时生效。覆盖 Agent、账号库和群共享技能；平台内置操作说明保留。" },
        { key: "qaLane", label: "问答通道", kind: "select", disabled: !o.writable(), options: [["auto", "自动：绑定知识库的知识问题直接作答"], ["never", "关闭：所有消息都走带工具的通用运行"]], hint: "直答通道只根据知识库资料回答，速度更快；模型判断需要操作时会自动升级为通用运行。" },
      ],
      initial: { extraPrompt: saved.extraPrompt, skillMode: saved.skillMode, skills: JSON.stringify(saved.skills), qaLane: saved.qaLane ?? "auto" }, saveLabel: "保存接入配置",
      validate(v) { try { const p = wanted(v); return p.extraPrompt.length > 16_000 ? "附加指令最多 16000 字符。" : p.skillMode === "selected" && p.skills.length === 0 ? "请至少选择一个技能，或明确选择禁用。" : null; } catch { return "技能选择无效，请重新读取。"; } },
      async submit(v) {
        if (!alive() || !o.writable()) throw new Error("当前接入不可编辑。");
        const runPolicy = wanted(v);
        try {
          const value = await o.ctx.request("/installations/" + encodeURIComponent(o.item.installationId) + "/run-policy", { method: "POST", body: { expectedRevision: o.item.revision, runPolicy } });
          if (!alive()) throw new Error("页面已切换，请重新读取保存状态。");
          return parseInstallationMutation(value, { installationId: o.item.installationId, revision: o.item.revision, connectionId: o.item.connectionId, conversationId: o.item.conversationId, fields: { agentId: o.item.agentId, runPolicy } });
        } catch (error) { if (alive() && (error as { status?: number }).status === 409) o.onConflict(); throw error; }
      }, onSaved: o.onSaved,
    });
    slot.replaceChildren(note("这些设置属于当前接入；同一 Agent 的其他群、单聊和工作台不受影响。本机子任务继承配置；配置了额外规则时，暂不转交无法继承规则的远端 Agent。"), form.node);
  }
  void load();
  return { node, isDirty: () => form?.isDirty() ?? false, isBusy: () => form?.isBusy() ?? false, beforeLeave: () => form?.beforeLeave() ?? Promise.resolve(true), dispose() { disposed = true; form?.dispose(); node.replaceChildren(); } };
}
