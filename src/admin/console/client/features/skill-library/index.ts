import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status, tableScroll } from "../../ui/dom.ts";

const PATH = "/skill-library";
export interface SkillEntry { name: string; description: string; digest: string; source: string; installedAt: string }
export interface SkillAudit { at: string; actor: string; action: "install" | "remove"; name: string }
export interface SkillLibraryView { owner: string; entries: SkillEntry[]; audit: SkillAudit[] }
const text = (value: unknown) => typeof value === "string" ? value : "";

/** Tolerant read: a malformed entry is dropped rather than shown. */
export function parseSkillLibrary(value: unknown): SkillLibraryView {
  const root = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const entries = (Array.isArray(root.entries) ? root.entries : []).flatMap((raw: Record<string, unknown>): SkillEntry[] =>
    raw && typeof raw.name === "string" && raw.name !== "" ? [{ name: raw.name, description: text(raw.description), digest: text(raw.digest), source: text(raw.source), installedAt: text(raw.installedAt) }] : []);
  const audit = (Array.isArray(root.audit) ? root.audit : []).flatMap((raw: Record<string, unknown>): SkillAudit[] =>
    raw && typeof raw.name === "string" && (raw.action === "install" || raw.action === "remove") ? [{ at: text(raw.at), actor: text(raw.actor), action: raw.action, name: raw.name }] : []);
  return { owner: text(root.owner), entries, audit };
}
const MODES: ReadonlyArray<readonly [string, string]> = [["archive", "压缩包（.zip / .tar.gz / .tgz）"], ["folder", "文件夹"], ["skill_md", "单个 SKILL.md"]];
const timeLabel = (iso: string) => { const at = Date.parse(iso); return Number.isFinite(at) ? new Date(at).toLocaleString("zh-CN", { hour12: false }) : iso; };
/** `platform` or `account:<id>` as the query value. */
const ownerQuery = (owner: string) => owner === "" ? "" : "owner=" + encodeURIComponent(owner);
const sourceLabel = (source: string) => source.startsWith("upload:folder:") ? "上传文件夹 " + source.slice(14) : source.startsWith("upload:") ? "上传 " + source.slice(7) : source.startsWith("path:") ? "本机目录" : source;

export function createSkillLibraryPage(ctx: FeatureContext): FeaturePage {
  const operator = ctx.session.operator === true;
  const node = el("section", "feature-page skill-library"); node.dataset.design = "v2"; node.dataset.feature = "skill-library";
  const header = el("header", "page-head"), title = el("div"), message = status(), listBox = el("div", "object-list"), auditBox = el("div"), importBox = el("div", "form-section"), linkBox = el("div"), uploadBox = el("div");
  title.append(el("h1", "", "Skill 库"), note(operator
    ? "平台或某个账号自己的 Skill 库。库里的 Skill 会出现在该账号的每次运行里，也可以在「Agent 会话 → 群共享 → 共享 Skill」中分享给钉钉群。"
    : "你自己的 Skill 库：这里的 Skill 会出现在你的每次运行里，也可以由管理员分享给钉钉群（你可在「我的能力被共享到」撤回）。"));
  const reload = button("重新读取", () => { void refresh(); });
  header.append(title, reload);
  let owner = operator ? "platform" : "", accountsLoaded = false;
  const ownerSelect = select("skill-library-owner", [["platform", "平台"]], "platform");
  const ownerRow = field("库的归属", ownerSelect, "平台库供全平台的运行使用；账号库只属于该账号。");
  ownerRow.hidden = !operator;
  ownerSelect.addEventListener("change", () => { if (busy) { ownerSelect.value = owner; return; } owner = ownerSelect.value; void refresh(); });
  const mode = select("skill-library-mode", MODES, "archive");
  const picker = input("skill-library-file", "", "file");
  const source = input("skill-library-source", "", "url");
  source.placeholder = "https://code.alibaba-inc.com/ai-committee/skills/";
  const ref = input("skill-library-ref", "");
  const subdirectory = input("skill-library-subdirectory", "");
  const force = check("skill-library-force", "覆盖同名", false, () => {});
  const importButton = button("链接导入", () => { void importLink(); }, "button primary");
  const uploadButton = button("上传", () => { void upload(); }, "button primary");
  mode.addEventListener("change", configurePicker);
  linkBox.append(el("h3", "", "链接导入"),
    field("仓库链接", source, "例如：https://code.alibaba-inc.com/ai-committee/skills/"),
    note("私有仓库需要服务器具备访问权限；无法访问时，可以下载仓库 ZIP 后上传压缩包。"),
    field("分支或版本（可选）", ref, "留空使用仓库的默认分支。"),
    field("子目录（可选）", subdirectory, "只导入仓库中的某个目录时填写。"), importButton);
  uploadBox.append(el("h3", "", "上传压缩包"),
    note("压缩包或文件夹可以包含一个或多个 Skill，每个 Skill 目录中需有 SKILL.md；也支持上传单个 SKILL.md。上传最大 64 MiB，同名 Skill 需勾选「覆盖同名」。"),
    field("上传方式", mode), field("选择文件", picker), uploadButton);
  importBox.append(el("h2", "", "导入 Skill"), note(operator
    ? "导入到所选账号的 Skill 库；选择平台时导入平台库。下一次运行生效。"
    : "导入到你的账号 Skill 库，下一次运行生效。"), force, linkBox, uploadBox);
  node.append(header, ownerRow, message, listBox, importBox, auditBox);
  let disposed = false, busy = false, epoch = 0;
  const current = () => !disposed && ctx.isCurrent();
  const suffix = () => { const q = ownerQuery(operator ? owner : ""); return q === "" ? "" : "?" + q; };

  function configurePicker() {
    picker.value = "";
    if (mode.value === "folder") picker.setAttribute("webkitdirectory", ""); else picker.removeAttribute("webkitdirectory");
    picker.setAttribute("accept", mode.value === "archive" ? ".zip,.tar.gz,.tgz" : mode.value === "skill_md" ? ".md" : "");
  }
  function syncControls() {
    for (const control of [source, ref, subdirectory, importButton, mode, picker, uploadButton, reload, ownerSelect]) control.disabled = busy;
    const boxes = force.querySelectorAll("input"); for (const box of boxes) box.disabled = busy;
  }
  function render(view: SkillLibraryView) {
    listBox.replaceChildren();
    if (!view.entries.length) listBox.append(note("这个库还没有 Skill。"));
    else {
      const table = el("table", "agents-table fluid dense"), head = el("tr"), body = el("tbody");
      for (const label of ["名称", "说明", "版本", "来源", "安装时间", "操作"]) head.append(el("th", "", label));
      const thead = el("thead"); thead.append(head);
      for (const entry of view.entries) {
        const tr = el("tr"), act = el("td");
        act.append(button("删除", () => { void remove(entry); }, "button small"));
        const digest = el("td", "", entry.digest.slice(0, 12)); digest.title = entry.digest;
        tr.append(el("td", "", entry.name), el("td", "", entry.description), digest, el("td", "", sourceLabel(entry.source)), el("td", "", timeLabel(entry.installedAt)), act);
        body.append(tr);
      }
      table.append(thead, body); listBox.append(tableScroll(table));
    }
    auditBox.replaceChildren();
    if (view.audit.length) {
      auditBox.append(el("h3", "", "最近操作"));
      for (const row of view.audit) auditBox.append(el("div", "hint", `${timeLabel(row.at)} · ${row.actor === "operator" ? "管理员" : row.actor.startsWith("account:") ? "本人" : row.actor} · ${row.action === "install" ? "安装" : "移除"} ${row.name}`));
    }
  }
  async function loadAccounts() {
    if (!operator || accountsLoaded) return;
    try {
      const value = await ctx.request("/users"); if (!current()) return;
      if (!Array.isArray(value)) return;
      accountsLoaded = true;
      const keep = ownerSelect.value;
      ownerSelect.replaceChildren();
      const choices: Array<[string, string]> = [["platform", "平台"], ...value.flatMap((u: Record<string, unknown>): Array<[string, string]> => u && typeof u.userId === "string" ? [["account:" + u.userId, `账号 ${text(u.displayName) || text(u.username) || u.userId}`]] : [])];
      for (const [key, label] of choices) { const option = el("option", "", label); option.value = key; ownerSelect.append(option); }
      ownerSelect.value = choices.some(([key]) => key === keep) ? keep : "platform";
    } catch { /* The platform library still works without the account list. */ }
  }
  async function refresh() {
    if (!current()) return; const e = ++epoch;
    try {
      await loadAccounts(); if (!current() || e !== epoch) return;
      const value = await ctx.request(PATH + suffix()); if (!current() || e !== epoch) return;
      render(parseSkillLibrary(value)); message.textContent = "";
    } catch (error) { if (current() && e === epoch) message.textContent = failure(error, "读取失败；请重新读取。"); }
  }
  const failure = (error: unknown, fallback: string) => {
    const e = error as { code?: unknown; message?: unknown } | null;
    return e && typeof e.code === "string" && e.code !== "request_failed" && typeof e.message === "string" ? e.message : fallback;
  };
  function importResult(value: unknown): string {
    const result = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    const entries = parseSkillLibrary(result).entries;
    const failures = Array.isArray(result.failures) ? result.failures : [];
    const legacyName = text((result.entry as { name?: unknown } | null)?.name);
    const count = entries.length || (legacyName ? 1 : 0);
    if (failures.length) {
      const details = failures.map(raw => {
        const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        return (text(item.name) ? text(item.name) + "：" : "") + (text(item.message) || "导入失败");
      });
      return `导入结果：成功 ${count} 个，失败 ${failures.length} 个。${count ? "已导入的 Skill 下一次运行生效。" : ""}${details.join("；")}`;
    }
    if (!count) return "未收到明确的导入结果，请重新读取确认结果后再操作。";
    return legacyName && !entries.length ? `已安装 ${legacyName}，下一次运行生效。` : `导入成功 ${count} 个 Skill，下一次运行生效。`;
  }
  async function importLink() {
    if (busy || !current()) return;
    if (!source.value.trim()) { message.textContent = "请先填写仓库链接。"; return; }
    const body = {
      source: source.value.trim(),
      ...(ref.value.trim() ? { ref: ref.value.trim() } : {}),
      ...(subdirectory.value.trim() ? { subdirectory: subdirectory.value.trim() } : {}),
      force: force.querySelector("input")?.checked === true,
    };
    busy = true; syncControls(); message.textContent = "正在导入…";
    try {
      const value = await ctx.request(PATH + "/import" + suffix(), { method: "POST", body }); if (!current()) return;
      await refresh();
      if (current()) message.textContent = importResult(value);
    } catch (error) { if (current()) message.textContent = failure(error, "导入结果未确认，请重新读取确认结果后再操作。"); }
    finally { busy = false; if (current()) syncControls(); }
  }
  async function upload() {
    if (busy || !current()) return;
    const files = Array.from((picker as unknown as { files?: ArrayLike<File> }).files ?? []);
    if (!files.length) { message.textContent = "请先选择要上传的文件。"; return; }
    const form = new FormData();
    if (mode.value === "folder") for (const file of files) {
      form.append("files", file, file.name);
      form.append("paths", (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name);
    } else {
      if (files.length !== 1) { message.textContent = "请只选择一个文件。"; return; }
      form.append(mode.value === "skill_md" ? "skill_md" : "archive", files[0]!, files[0]!.name);
    }
    const query = [operator ? ownerQuery(owner) : "", "force=" + (force.querySelector("input")?.checked ? "true" : "false")].filter(Boolean).join("&");
    busy = true; syncControls(); message.textContent = "正在上传…";
    try {
      const value = await ctx.request(PATH + "/upload?" + query, { method: "POST", form }); if (!current()) return;
      picker.value = ""; await refresh();
      if (current()) message.textContent = importResult(value);
    } catch (error) { if (current()) message.textContent = failure(error, "上传失败，结果未确认；请重新读取确认结果后再操作。"); }
    finally { busy = false; if (current()) syncControls(); }
  }
  async function remove(entry: SkillEntry) {
    if (busy || !current()) return;
    const answer = await ctx.dialogs.ask("删除 Skill", `从库中删除 ${entry.name}？已分享给群的授权里若包含它，下次运行起将不再可用；已在运行的任务不受影响。`, [["no", "取消"], ["yes", "确认删除"]], "no");
    if (!current() || answer !== "yes") return;
    busy = true; syncControls();
    try {
      await ctx.request(PATH + "/" + encodeURIComponent(entry.name) + suffix(), { method: "DELETE", body: {} }); if (!current()) return;
      busy = false; await refresh();
      if (current()) message.textContent = `已删除 ${entry.name}。`;
    } catch (error) { if (current()) { busy = false; await refresh(); if (current()) message.textContent = failure(error, "删除失败；列表已重新读取。"); } }
    finally { busy = false; if (current()) syncControls(); }
  }
  configurePicker();
  void refresh();
  return { node, isDirty: () => false, isBusy: () => busy, beforeLeave: async () => !busy || !current(), refresh, dispose() { disposed = true; epoch++; listBox.replaceChildren(); auditBox.replaceChildren(); message.textContent = ""; } };
}
