import type { FeatureContext } from "../types.ts";
import { button, el, note } from "../../ui/dom.ts";
import { explain } from "./messages.ts";

/** group-memory-basic: the read-only 群档案 of one installation (the profile entries injected into every run), with retire. */
export interface GroupProfileEntry { candidateId: string; title: string; content: string; activatedAt: number | null }

export function parseGroupProfile(value: unknown): GroupProfileEntry[] {
  const list = typeof value === "object" && value !== null ? (value as { entries?: unknown }).entries : undefined;
  if (!Array.isArray(list)) throw new Error("invalid group profile");
  const out: GroupProfileEntry[] = [];
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = raw as Record<string, unknown>;
    if (typeof row["candidateId"] !== "string" || typeof row["content"] !== "string") continue;
    out.push({ candidateId: row["candidateId"], title: typeof row["title"] === "string" ? row["title"] : "", content: row["content"], activatedAt: typeof row["activatedAt"] === "number" ? row["activatedAt"] : null });
  }
  return out;
}

export function createGroupProfileSection(o: { ctx: FeatureContext; installationId: string; writable: () => boolean; alive: () => boolean }): HTMLElement {
  const { ctx } = o;
  const box = el("div", "vc-group-profile");
  const path = "/installations/" + encodeURIComponent(o.installationId) + "/memory/profile";
  async function load() {
    box.replaceChildren(note("正在读取…"));
    try {
      const entries = parseGroupProfile(await ctx.request(path));
      if (!o.alive()) return;
      const nodes: HTMLElement[] = [note("群档案是每次回复都会带上的常驻规则。成员可在会话里说「记住：…」，查看群记忆、撤销记忆同样在会话中操作。")];
      if (!entries.length) nodes.push(note("还没有群档案。"));
      for (const entry of entries) {
        const card = el("article", "panel");
        card.append(el("h4", "", entry.title || "群规则"), el("pre", "", entry.content));
        if (o.writable()) {
          card.append(button("撤销 " + (entry.title || "群规则"), () => { void retire(entry); }, "button small danger"));
        }
        nodes.push(card);
      }
      box.replaceChildren(...nodes);
    } catch (error) { if (o.alive()) box.replaceChildren(note("群档案读取失败：" + explain(error))); }
  }
  async function retire(entry: GroupProfileEntry) {
    if (!o.alive()) return;
    const yes = await ctx.dialogs.ask("撤销群档案", "撤销后不再注入这条规则：" + (entry.title || entry.content.slice(0, 40)), [["cancel", "取消"], ["yes", "确认撤销"]] as const, "cancel");
    if (yes !== "yes" || !o.alive()) return;
    try { await ctx.request(path + "/" + encodeURIComponent(entry.candidateId) + "/retire", { method: "POST", body: {} }); } catch (error) { if (o.alive()) box.prepend(note("撤销失败：" + explain(error))); return; }
    await load();
  }
  void load();
  return box;
}
