import type { FeatureContext } from "../types.ts";
import { button, el, field, input, note, select } from "../../ui/dom.ts";
import { describeError, drawer, errorBar, fieldError, levelBadge, stepper } from "../../ui/index.ts";
import { detectLink, formatBytes, parseInstallResult, parsePreview, shortDigest, sourceSummary, type InstallResult, type Overview, type Preview } from "./model.ts";

const UPLOAD_MODES: ReadonlyArray<readonly [string, string]> = [["archive", "压缩包（.zip / .tar.gz / .tgz）"], ["folder", "文件夹"], ["skill_md", "单个 SKILL.md"]];
const STEPS = ["填写", "预览", "安装"];
const HAS_CJK = /[㐀-鿿]/u;
type Tab = "link" | "upload";

export interface AddDrawerOptions {
  ctx: FeatureContext;
  /** `""` or `?owner=…` style query for the library owner (operator only). */
  ownerQuery(): string;
  /** 「账号库」 or 「平台库」. */
  libraryLabel: string;
  overview(): Overview | null;
  /** Called after an install that put at least one Skill into the library. */
  onInstalled(names: string[]): void;
  onClose?(): void;
}

/** The add flow of spec §4.5: 填写 → 预览 → 安装, in one right-side drawer. */
export function openAddSkillDrawer(options: AddDrawerOptions): { close(): void } {
  const { ctx } = options;
  const panel = drawer({ title: "添加 Skill", width: 600, onClose: () => { closed = true; options.onClose?.(); } });
  let closed = false, busy = false, step = 0, tab: Tab = "link", preview: Preview | null = null, redo: (() => Promise<void>) | null = null;
  const selected = new Map<string, { on: boolean; overwrite: boolean }>();
  const steps = stepper(STEPS);
  const banner = el("div", "vs-banner");
  const formHost = el("div"), previewHost = el("div"), resultHost = el("div");
  panel.body.append(steps.el, banner, formHost, previewHost, resultHost);

  // --- step 0: form ---------------------------------------------------------------------------------------------
  const tabs = el("div", "vs-tabs"); tabs.setAttribute("role", "tablist");
  const tabLink = button("链接", () => setTab("link"), "vs-tab"), tabUpload = button("上传", () => setTab("upload"), "vs-tab");
  tabLink.setAttribute("role", "tab"); tabUpload.setAttribute("role", "tab");
  tabs.append(tabLink, tabUpload);

  const linkBox = el("div"), uploadBox = el("div");
  const source = input("skill-add-source", "", "url"); source.placeholder = "https://github.com/owner/repo/tree/main/skills";
  const sourceRow = field("链接", source, "支持仓库、目录（tree）、SKILL.md（blob / raw）和 .zip / .tar.gz 链接；仅限公开仓库。");
  const ref = input("skill-add-ref", ""), subdirectory = input("skill-add-subdirectory", "");
  const refRow = field("分支或版本（可选）", ref, "留空使用默认分支。"), subRow = field("子目录（可选）", subdirectory, "只导入仓库中的某个目录时填写。");
  const detected = note("", "hint vs-detected");
  linkBox.append(sourceRow, detected, refRow, subRow);
  function syncLink() {
    const found = detectLink(source.value);
    detected.textContent = found?.hint ?? ""; detected.hidden = found === null;
    refRow.hidden = subRow.hidden = found !== null;
    fieldError(source, "");
  }
  source.addEventListener("input", syncLink);

  const mode = select("skill-add-mode", UPLOAD_MODES, "archive");
  const picker = input("skill-add-file", "", "file");
  function configurePicker() {
    picker.value = "";
    if (mode.value === "folder") picker.setAttribute("webkitdirectory", ""); else picker.removeAttribute("webkitdirectory");
    picker.setAttribute("accept", mode.value === "archive" ? ".zip,.tar.gz,.tgz" : mode.value === "skill_md" ? ".md" : "");
  }
  mode.addEventListener("change", configurePicker);
  const fileRow = field("选择文件", picker, "单次上传最大 512 MiB。同名 Skill 在预览中逐项选择是否覆盖。");
  uploadBox.append(field("上传方式", mode), fileRow);

  const targetBox = el("fieldset", "vs-target");
  targetBox.append(el("legend", "", "安装到"));
  const mkRadio = (value: string, label: string, checked: boolean, disabled = false, title = "") => {
    const row = el("label", "check-row"); const radio = el("input"); radio.type = "radio"; radio.name = "skill-add-target"; radio.value = value; radio.checked = checked; radio.disabled = disabled;
    if (title) { row.title = title; radio.title = title; }
    row.append(radio, el("span", "", label)); return row;
  };
  targetBox.append(mkRadio("library", options.libraryLabel + "（默认，所有 Agent 可用）", true), mkRadio("agent", "仅此 Agent（下一版本支持）", false, true, "下一版本支持"));
  configurePicker(); syncLink();
  formHost.append(tabs, linkBox, uploadBox, targetBox);

  function setTab(next: Tab) {
    if (busy) return;
    tab = next;
    linkBox.hidden = tab !== "link"; uploadBox.hidden = tab !== "upload";
    tabLink.setAttribute("aria-selected", String(tab === "link")); tabUpload.setAttribute("aria-selected", String(tab === "upload"));
    tabLink.className = "vs-tab" + (tab === "link" ? " active" : ""); tabUpload.className = "vs-tab" + (tab === "upload" ? " active" : "");
    banner.replaceChildren();
  }

  // --- helpers ------------------------------------------------------------------------------------------------------
  const live = () => !closed && ctx.isCurrent();
  const q = () => options.ownerQuery();
  function showError(error: unknown, extra?: { action?: { label: string; onClick: () => void } }) {
    const described = describeError(error);
    const bar = errorBar({ code: described.code, message: described.message });
    if (extra?.action) bar.append(button(extra.action.label, extra.action.onClick, "button small"));
    banner.replaceChildren(bar);
    return described;
  }
  function setBusy(value: boolean) { busy = value; panel.setBusy(value); if (!value) footer(); }

  // --- footer / steps -----------------------------------------------------------------------------------------------
  function footer() {
    panel.footer.replaceChildren();
    if (step === 0) {
      panel.footer.append(button("取消", () => panel.close()), button("解析并预览", () => { void runPreview(); }, "button primary"));
    } else if (step === 1) {
      const count = [...selected.values()].filter(item => item.on).length;
      const install = button(count ? `安装所选（${count}）` : "安装所选", () => { void runInstall(); }, "button primary"); install.disabled = count === 0;
      panel.footer.append(button("上一步", () => goto(0)), install);
    } else panel.footer.append(button("完成", () => panel.close(), "button primary"));
  }
  function goto(next: number) {
    step = next; steps.set(next);
    formHost.hidden = next !== 0; previewHost.hidden = next !== 1; resultHost.hidden = next !== 2;
    footer();
  }

  // --- step 0 → 1 -----------------------------------------------------------------------------------------------------
  async function runPreview() {
    if (busy || !live()) return;
    banner.replaceChildren();
    let request: () => Promise<unknown>;
    if (tab === "link") {
      const url = source.value.trim();
      if (!url) { fieldError(source, "请先填写链接。"); return; }
      fieldError(source, "");
      const found = detectLink(url);
      const body = { source: url, ...(found === null && ref.value.trim() ? { ref: ref.value.trim() } : {}), ...(found === null && subdirectory.value.trim() ? { subdirectory: subdirectory.value.trim() } : {}) };
      request = () => ctx.request("/skill-library/import/preview" + q(), { method: "POST", body });
    } else {
      const files = Array.from((picker as unknown as { files?: ArrayLike<File> }).files ?? []);
      if (!files.length) { fieldError(picker, "请先选择要上传的文件。"); return; }
      fieldError(picker, "");
      const form = new FormData();
      if (mode.value === "folder") for (const file of files) {
        form.append("files", file, file.name);
        form.append("paths", (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name);
      } else {
        if (files.length !== 1) { fieldError(picker, "请只选择一个文件。"); return; }
        form.append(mode.value === "skill_md" ? "skill_md" : "archive", files[0]!, files[0]!.name);
      }
      request = () => ctx.request("/skill-library/import/preview" + q(), { method: "POST", form });
    }
    redo = () => doPreview(request);
    await doPreview(request);
  }
  async function doPreview(request: () => Promise<unknown>) {
    if (busy || !live()) return;
    setBusy(true);
    try {
      const value = await request(); if (!live()) return;
      const parsed = parsePreview(value);
      if (parsed === null) { showError({ code: "request_failed" }); setBusy(false); goto(0); return; }
      preview = parsed; selected.clear();
      for (const skill of parsed.skills) selected.set(skill.path, { on: skill.valid && skill.conflict === null, overwrite: false });
      renderPreview(); setBusy(false); goto(1);
    } catch (error) {
      if (!live()) return;
      setBusy(false); goto(0);
      const described = describeError(error);
      const linkProblem = tab === "link" && (described.code === "skill_link_invalid" || described.code === "skill_link_not_skill_md" || described.code === "skill_ref_not_found");
      if (linkProblem) {
        const target = described.code === "skill_ref_not_found" && !refRow.hidden ? ref : source;
        fieldError(target, described.message);
      } else showError(error, described.code === "skill_source_unreachable" ? { action: { label: "改用上传", onClick: () => setTab("upload") } } : undefined);
    }
  }

  // --- step 1: checklist ---------------------------------------------------------------------------------------------
  function conflictText(skill: Preview["skills"][number]): string {
    if (skill.conflict === null) return "";
    const where = skill.conflict.where === "library" ? `与${options.libraryLabel}同名` : (() => {
      const id = skill.conflict.where.replace(/^agent:/u, "");
      const name = options.overview()?.agents.find(agent => agent.agentId === id)?.displayName;
      return name ? `与 ${name} 的专属 Skill 同名` : "与某个 Agent 的专属 Skill 同名";
    })();
    return `${where} · 已有 ${shortDigest(skill.conflict.digest)}`;
  }
  function renderPreview() {
    previewHost.replaceChildren();
    if (preview === null) return;
    previewHost.append(el("p", "vs-source", "来源：" + sourceSummary(preview.source)));
    if (!preview.skills.length) { previewHost.append(note("没有在来源中找到 Skill（需要包含 SKILL.md 的目录）。")); return; }
    previewHost.append(note(`找到 ${preview.skills.length} 个 Skill；勾选要安装的项目。预览 5 分钟内有效。`));
    const list = el("ul", "vs-checklist");
    for (const skill of preview.skills) {
      const state = selected.get(skill.path)!;
      const libraryConflict = skill.conflict?.where === "library";
      const item = el("li", "vs-check" + (skill.valid ? "" : " invalid")); item.dataset.path = skill.path;
      const pick = el("input"); pick.type = "checkbox"; pick.checked = state.on; pick.disabled = !skill.valid || libraryConflict;
      pick.setAttribute("aria-label", "选择 " + skill.name);
      pick.addEventListener("change", () => { state.on = pick.checked; footer(); });
      const head = el("div", "vs-check-head");
      head.append(pick, el("strong", "", skill.name || skill.path), levelBadge(skill.level), el("span", "muted", [formatBytes(skill.sizeBytes), skill.files ? `${skill.files} 个文件` : ""].filter(Boolean).join(" · ")));
      item.append(head);
      if (skill.path && skill.path !== skill.name) item.append(el("div", "muted mono vs-path", skill.path));
      if (skill.description) item.append(el("div", "muted", skill.description));
      if (!skill.valid) item.append(el("div", "vs-problem", "无法安装：" + (HAS_CJK.test(skill.problem) ? skill.problem : "SKILL.md 不合法，请检查 name 与 description。")));
      if (skill.conflict !== null) {
        const line = el("div", "vs-conflict"); line.append(el("span", "", conflictText(skill)));
        if (libraryConflict && skill.valid) {
          const over = el("input"); over.type = "checkbox"; over.checked = state.overwrite; over.setAttribute("aria-label", "覆盖 " + skill.name);
          over.addEventListener("change", () => { state.overwrite = over.checked; state.on = over.checked; pick.checked = over.checked; footer(); });
          const label = el("label", "check-row"); label.append(over, el("span", "", "覆盖")); line.append(label);
        } else if (!libraryConflict) line.append(el("span", "muted", "安装后该 Agent 仍以专属版本为准"));
        item.append(line);
      }
      list.append(item);
    }
    previewHost.append(list);
  }

  // --- step 1 → 2 -----------------------------------------------------------------------------------------------------
  async function runInstall() {
    if (busy || !live() || preview === null) return;
    const chosen = preview.skills.filter(skill => selected.get(skill.path)?.on).map(skill => ({ path: skill.path, ...(selected.get(skill.path)!.overwrite ? { overwrite: true } : {}) }));
    if (!chosen.length) return;
    banner.replaceChildren(); setBusy(true);
    try {
      const value = await ctx.request("/skill-library/import" + q(), { method: "POST", body: { token: preview.token, select: chosen } }); if (!live()) return;
      const result = parseInstallResult(value);
      renderResult(result); setBusy(false); goto(2);
      if (result.installed.length) options.onInstalled(result.installed.map(item => item.name));
    } catch (error) {
      if (!live()) return;
      setBusy(false);
      const described = describeError(error);
      if (described.code === "preview_expired" || described.code === "preview_changed") showError(error, { action: { label: "重新预览", onClick: () => { void redo?.(); } } });
      else showError(error);
    }
  }
  function renderResult(result: InstallResult) {
    resultHost.replaceChildren();
    const list = el("ul", "vs-results");
    for (const item of result.installed) {
      const row = el("li", "vs-result ok"); row.append(el("strong", "", item.name), el("span", "", "已安装"));
      if (item.level) row.append(levelBadge(item.level));
      list.append(row);
    }
    for (const failure of result.failures) {
      const described = describeError({ code: failure.code ?? undefined, status: 400, message: failure.message });
      const row = el("li", "vs-result fail"); row.append(el("strong", "", failure.name || failure.path || "未命名"), el("span", "", "未安装：" + described.message));
      list.append(row);
    }
    if (!result.installed.length && !result.failures.length) list.append(el("li", "vs-result", "未收到明确的安装结果，请刷新列表确认。"));
    resultHost.append(note(result.installed.length ? `已安装 ${result.installed.length} 个${result.failures.length ? `，${result.failures.length} 个未安装` : ""}；新运行立即可用，正在运行的任务不受影响。` : "没有 Skill 被安装。"), list);
  }

  setTab("link"); goto(0);
  return { close: () => panel.close() };
}
