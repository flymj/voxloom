import type { FeatureContext } from "../types.ts";
import { button, el, input, note } from "../../ui/dom.ts";
import { foldSection } from "../../ui/index.ts";
import { createSkillRoots, type SkillRoots } from "../extensions/skill-roots.ts";

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;
const MAX_HOSTS = 32;
function parseHosts(value: unknown): string[] {
  const hosts = value && typeof value === "object" ? (value as { skillSourceHosts?: unknown }).skillSourceHosts : undefined;
  if (!Array.isArray(hosts) || hosts.some(host => typeof host !== "string")) throw new Error("Invalid Skill source hosts");
  return hosts as string[];
}

/**
 * Operator-only 「来源与发现目录」 (spec §4.1 / U5): the allow-list of hosts Skills may be imported from and the shared
 * discovery roots. The operator may see absolute root paths here; account users never get this section.
 */
export function createSkillSources(ctx: FeatureContext): { el: HTMLElement; load(): Promise<void>; setVisible(visible: boolean): void; isBusy(): boolean; dispose(): void } {
  let hosts: string[] | null = null, message = "", busy = false, disposed = false, epoch = 0;
  const roots: SkillRoots = createSkillRoots(ctx, { onStateChange: () => fold.refresh(), onSaved: () => fold.refresh() });
  const fold = foldSection({ title: "来源与发现目录", summary: () => hosts === null ? "读取中…" : `${hosts.length} 个来源主机 · ${roots.count()} 个发现目录` });
  fold.el.dataset.section = "skill-sources";
  const hostsBox = el("section", "panel skill-hosts-panel"), list = el("div", "skill-hosts-list"), feedback = el("p", "hint");
  const field = input("skill-source-host", ""); field.placeholder = "例如 github.com"; field.setAttribute("aria-label", "来源主机");
  const add = button("添加主机", () => { void addHost(); }, "button primary");
  const current = () => !disposed && ctx.isCurrent();
  hostsBox.append(el("h3", "", "来源主机"), note("只有这些主机上的链接可以导入 Skill；账号用户不能修改。"), list, field, add, feedback);
  fold.body.append(hostsBox, roots.node);
  function renderHosts() {
    list.replaceChildren();
    for (const host of hosts ?? []) {
      const row = el("div", "skill-host-row"); row.append(el("span", "mono", host));
      const remove = button("删除主机 " + host, () => { void save((hosts ?? []).filter(item => item !== host)); }, "button small"); remove.disabled = busy; row.append(remove); list.append(row);
    }
    if (hosts !== null && hosts.length === 0) list.append(note("尚未配置来源主机，所有链接导入都会被拒绝。"));
    add.disabled = busy || hosts === null; feedback.textContent = message; fold.refresh();
  }
  async function save(next: string[]) {
    if (!current() || busy || hosts === null) return;
    busy = true; const mine = ++epoch; message = "正在保存来源主机…"; renderHosts();
    try {
      const result = parseHosts(await ctx.request("/settings", { method: "PATCH", body: { skillSourceHosts: next } }));
      if (!current() || mine !== epoch) return;
      hosts = result; message = "来源主机已保存。";
    } catch (error) {
      if (!current() || mine !== epoch) return;
      const status = error && typeof error === "object" ? (error as { status?: number }).status : undefined;
      message = status === 400 ? "来源主机未保存：请检查主机名格式。" : status === 403 ? "只有 operator 可以修改来源主机。" : "来源主机未保存，请刷新后核对。";
    } finally { if (current() && mine === epoch) { busy = false; renderHosts(); } }
  }
  async function addHost() {
    const host = field.value.trim().toLowerCase();
    if (!HOST.test(host)) { message = "请输入主机名，例如 github.com（不含协议和路径）。"; renderHosts(); return; }
    if ((hosts ?? []).includes(host)) { message = "该主机已经存在。"; renderHosts(); return; }
    if ((hosts ?? []).length >= MAX_HOSTS) { message = `最多配置 ${MAX_HOSTS} 个来源主机。`; renderHosts(); return; }
    field.value = ""; await save([...(hosts ?? []), host]);
  }
  async function load() {
    if (!current()) return;
    const mine = ++epoch;
    try {
      const value = parseHosts(await ctx.request("/settings"));
      if (!current() || mine !== epoch) return;
      hosts = value; message = "";
    } catch { if (current() && mine === epoch) { hosts = null; message = "来源主机读取失败，请刷新后重试。"; } }
    renderHosts();
    await roots.load(); if (current()) fold.refresh();
  }
  renderHosts();
  return {
    el: fold.el, load,
    setVisible(visible) { fold.el.hidden = !visible; },
    isBusy: () => busy || roots.isBusy(),
    dispose() { disposed = true; epoch++; roots.dispose(); list.replaceChildren(); },
  };
}
