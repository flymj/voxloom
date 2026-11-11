import type { FeatureContext } from "../types.ts";
import { button, check, el, field, input, note } from "../../ui/dom.ts";
import { describeError, drawer, stepper, type Drawer } from "../../ui/index.ts";
import { createPluginAuthPanel, type PluginAuthPanel } from "../personal-account/plugin-auth-panel.ts";
import { parsePluginCatalog } from "../personal-account/plugin-contract.ts";
import { parseAgents, type Agent } from "./model.ts";
import {
  LIMITS, PROBLEM_TEXT, errorCodeOf, errorExtraOf, TYPE_TEXT, classify, countSelection, defaultUploadName, dingtalkDefaultName, formatBytes, listSkipText, parseJob, parsePreview, reasonText, serverPath, totalsOf,
  type DtNode, type FileProblem, type JobView, type PreviewRoot,
} from "./create-model.ts";
import { JOBS, pickedKey, type PickedFile } from "./create-upload.ts";
import { mountProgress, type ProgressHandle } from "./create-progress.ts";

export interface WizardDeps {
  ctx: FeatureContext;
  visible: () => boolean;
  pollMs: number;
  picked: Map<string, PickedFile>;
  onJob: (job: JobView) => void;
  onClosed: () => void;
  /** Append mode: the picked documents go into this knowledge base instead of a new one. */
  target?: { kbId: string; name: string };
}
export interface Wizard { drawer: Drawer; isBusy(): boolean; isDirty(): boolean; dispose(): void }

interface Item extends PickedFile { problem: FileProblem | null }
const SHOWN_ITEMS = 200;
const CREATE_ERRORS: Record<string, string> = {
  job_active: "已有一个知识库正在创建，请等它完成后再新建。",
  insufficient_disk: "服务器磁盘空间不足，暂时无法接收这批文件。",
  limit_exceeded: "超过上限：总量 1 GiB、5000 个文件、单个文件 16 MiB。",
  knowloom_not_found: "目标知识库不存在或已被删除，请刷新列表后重试。",
  no_permission: "没有权限读取其中部分文档，请在钉钉里授权给当前账号后重试。",
  revoke_conflict: "知识库正被其他操作修改，旧版本未能撤销，请稍后重试。",
};

/** The 新建知识库 drawer: choose a source, name it (and optionally pick Agents), then watch the progress view. */
export function openCreateWizard(deps: WizardDeps): Wizard {
  const { ctx, target } = deps;
  let disposed = false, epoch = 0, tab: "dingtalk" | "upload" = "dingtalk", step = 0, creating = false;
  let discoverable = false;
  let linkText = "", roots: PreviewRoot[] | null = null, excluded = new Set<string>(), previewing = false, previewError = "", loginHost: HTMLElement | null = null, loginPanel: PluginAuthPanel | null = null;
  let items: Item[] = [], addError = "";
  let name = target?.name ?? "", nameTouched = false, nameError = "", createError = "";
  let agents: Agent[] | null = null, agentsFailed = false;
  const chosen = new Set<string>();
  let handle: ProgressHandle | null = null;
  const live = () => !disposed && ctx.isCurrent() && deps.visible();
  const guarded = () => { const scope = epoch; return () => { ctx.guard(); if (!live() || scope !== epoch) throw new DOMException("Stale wizard scope", "AbortError"); }; };

  const panel: Drawer = drawer({
    title: target === undefined ? "新建知识库" : "追加文档到「" + target.name + "」", width: 560,
    confirmClose: async () => {
      if (handle) {
        if (!handle.isBusy()) return true;
        try { return (await ctx.dialogs.ask("关闭窗口", "正在上传或关联，关闭会中断。上传可稍后在列表里「重新选择文件继续」。", [["stay", "继续等待"], ["close", "关闭"]] as const, "stay")) === "close"; } catch { return false; }
      }
      if (!dirty()) return true;
      try { return (await ctx.dialogs.ask("放弃新建", "已填写的内容不会保存。", [["stay", "继续编辑"], ["discard", "放弃"]] as const, "stay")) === "discard"; } catch { return false; }
    },
    onClose: () => { if (!disposed) { disposed = true; epoch++; teardown(); deps.onClosed(); } },
  });
  const steps = stepper(target === undefined ? ["选择来源", "名称与关联"] : ["选择来源"]);
  const body = panel.body, footer = panel.footer;
  const dirty = () => handle === null && (linkText.trim() !== "" || items.length > 0 || roots !== null || (nameTouched && name.trim() !== ""));
  function teardown() { handle?.dispose(); handle = null; loginPanel?.dispose(); loginPanel = null; loginHost = null; }

  // --- DingTalk ------------------------------------------------------------------------------------------------
  const links = () => linkText.split(/\r?\n/u).map(l => l.trim()).filter(Boolean);
  async function preview() {
    const list = links();
    if (previewing || list.length === 0 || !live()) return;
    previewing = true; previewError = ""; roots = null; excluded = new Set(); render();
    const scope = ++epoch, ok = () => { ctx.guard(); if (!live() || scope !== epoch) throw new DOMException("Stale wizard scope", "AbortError"); };
    try {
      const parsed = parsePreview(await ctx.request("/knowledge/dingtalk/preview", { method: "POST", body: { links: list } })); ok();
      previewing = false;
      if (parsed === null) previewError = "解析结果无法识别，请重试。"; else roots = parsed;
    } catch (error) {
      try { ok(); } catch { return; }
      previewing = false;
      if (errorCodeOf(error) === "dws_login_required") previewError = "login";
      else previewError = describeError(error).message;
    }
    render();
  }
  async function mountLogin(host: HTMLElement) {
    const scope = epoch;
    try {
      const catalog = parsePluginCatalog(await ctx.request("/api/auth/v1/plugins"));
      if (disposed || scope !== epoch || !host.isConnected) return;
      const item = catalog.find(p => p.id === "dws");
      if (item && item.installation.installed) {
        loginPanel?.dispose();
        loginPanel = createPluginAuthPanel(ctx, item);
        host.replaceChildren(loginPanel.node, button("已登录，重新解析", () => { void preview(); }, "button primary")); await loginPanel.refresh(); return;
      }
    } catch { /* fall through to the plain message */ }
    if (disposed || !host.isConnected) return;
    host.replaceChildren(note("请先在「个人资源 → 账号与插件」安装并连接钉钉（DWS），然后回到这里重新解析。"), button("去连接钉钉", () => { panel.close(); ctx.navigate("#personal/accounts/plugins/dws"); }));
  }
  function nodeRow(node: DtNode, depth: number): HTMLElement {
    const row = el("div", "vk-node" + (node.includable ? "" : " vk-grey")); row.style.paddingLeft = depth * 18 + "px"; row.dataset.nodeId = node.nodeId;
    const control = input("kb-node-" + node.nodeId, "", "checkbox"); control.className = "vk-node-box";
    control.checked = node.includable && !excluded.has(node.nodeId); control.disabled = !node.includable;
    control.setAttribute("aria-label", node.title);
    control.addEventListener("change", () => { if (control.checked) excluded.delete(node.nodeId); else excluded.add(node.nodeId); renderFooter(); renderSummary(); });
    const label = el("span", "vk-node-title", node.title); label.title = node.title;
    row.append(control, label, el("span", "muted", TYPE_TEXT[node.type] ?? "其他"));
    if (!node.includable) row.append(el("span", "vk-reason", reasonText(node.skipReason ?? "unsupported")));
    if (node.listSkip !== undefined) row.append(el("span", "vk-reason", listSkipText(node.listSkip) + "，子页未导入"));
    return row;
  }
  function walkNodes(node: DtNode, depth: number, out: HTMLElement[]) { out.push(nodeRow(node, depth)); for (const child of node.children ?? []) walkNodes(child, depth + 1, out); }
  const summaryLine = el("p", "vk-summary"); summaryLine.setAttribute("role", "status");
  function renderSummary() {
    if (!roots) { summaryLine.textContent = ""; return; }
    const { included, skipped } = countSelection(roots, excluded);
    summaryLine.textContent = "将收录 " + included + " 篇，跳过 " + skipped + " 项";
  }
  const includedDocs = () => roots ? countSelection(roots, excluded).included : 0;
  function dingtalkTab(host: HTMLElement) {
    const text = el("textarea"); text.id = "kb-create-links"; text.name = text.id; text.value = linkText; text.rows = 4;
    text.placeholder = "每行一个钉钉文档、文件夹或知识库链接";
    text.addEventListener("input", () => { linkText = text.value; renderFooter(); });
    const parse = button(previewing ? "解析中…" : "解析", () => { void preview(); }, "button"); parse.disabled = previewing;
    host.append(field("钉钉链接", text, "每行一条；只能读取你本人有权限的内容。"), parse);
    if (previewError === "login") {
      loginHost = el("div", "vk-login"); loginHost.dataset.part = "login";
      host.append(note("需要先登录钉钉（DWS），登录后点「重新解析」。"), loginHost);
      void mountLogin(loginHost);
    } else if (previewError) { const line = el("p", "vk-fail", previewError); line.setAttribute("role", "alert"); host.append(line); }
    if (roots) {
      const tree = el("div", "vk-tree");
      for (const root of roots) {
        if (!root.ok || !root.node) { const bad = el("div", "vk-node vk-grey"); bad.append(el("span", "vk-node-title", root.link), el("span", "vk-reason", root.error ? reasonText(root.error) : "无法解析")); tree.append(bad); continue; }
        const rows: HTMLElement[] = []; walkNodes(root.node, 0, rows); tree.append(...rows);
      }
      host.append(tree, summaryLine); renderSummary();
    }
  }

  // --- Upload ----------------------------------------------------------------------------------------------------
  function addPicked(list: Array<{ relPath: string; file: File }>) {
    addError = "";
    const byPath = new Map(items.map(i => [i.relPath, i]));
    for (const { relPath, file } of list) {
      const rel = serverPath(relPath);
      byPath.set(rel, { relPath: rel, size: file.size, file, problem: classify(rel, file.size) });
    }
    items = [...byPath.values()];
    if (!nameTouched) name = defaultUploadName(items.filter(i => i.problem === null).map(i => i.relPath));
    render();
  }
  function fromInput(control: HTMLInputElement) {
    const files = (control as unknown as { files?: ArrayLike<File & { webkitRelativePath?: string }> }).files;
    const out: Array<{ relPath: string; file: File }> = [];
    for (let i = 0; i < (files?.length ?? 0); i++) { const f = files![i]!; out.push({ relPath: f.webkitRelativePath || f.name, file: f }); }
    addPicked(out);
  }
  async function fromDrop(data: DataTransfer | null) {
    if (!data) return;
    const out: Array<{ relPath: string; file: File }> = [];
    type Entry = { isFile: boolean; isDirectory: boolean; fullPath: string; file?: (ok: (f: File) => void, no: () => void) => void; createReader?: () => { readEntries(ok: (e: Entry[]) => void, no: () => void): void } };
    const walk = async (entry: Entry): Promise<void> => {
      if (entry.isFile && entry.file) { const file = await new Promise<File | null>(ok => entry.file!(ok, () => ok(null))); if (file) out.push({ relPath: entry.fullPath.replace(/^\//u, ""), file }); return; }
      if (entry.isDirectory && entry.createReader) {
        const reader = entry.createReader();
        for (;;) {
          const batch = await new Promise<Entry[]>(ok => reader.readEntries(ok, () => ok([])));
          if (batch.length === 0) break;
          for (const child of batch) await walk(child);
        }
      }
    };
    const entries = Array.from(data.items ?? []).map(i => (i as unknown as { webkitGetAsEntry?: () => Entry | null }).webkitGetAsEntry?.() ?? null);
    if (entries.length > 0 && entries.every(Boolean)) for (const entry of entries) await walk(entry!);
    else for (let i = 0; i < data.files.length; i++) { const f = data.files[i]!; out.push({ relPath: f.name, file: f }); }
    if (live()) addPicked(out);
  }
  const uploadTotals = () => totalsOf(items);
  function filePicker(id: string, label: string, folder = false): HTMLElement {
    const control = el("input"); control.type = "file"; control.id = id; control.hidden = true;
    if (folder) control.setAttribute("webkitdirectory", ""); else control.multiple = true;
    control.addEventListener("change", () => { fromInput(control); (control as unknown as { value: string }).value = ""; });
    const wrap = el("span"); wrap.append(control, button(label, () => control.click()));
    return wrap;
  }
  function uploadTab(host: HTMLElement) {
    const zone = el("div", "vk-drop"); zone.setAttribute("role", "group"); zone.setAttribute("aria-label", "拖入文件、文件夹或 ZIP");
    zone.addEventListener("dragover", e => { e.preventDefault(); zone.classList.add("vk-drop-over"); });
    zone.addEventListener("dragleave", () => { zone.classList.remove("vk-drop-over"); });
    zone.addEventListener("drop", e => { e.preventDefault(); zone.classList.remove("vk-drop-over"); void fromDrop((e as DragEvent).dataTransfer); });
    const zip = el("input"); zip.type = "file"; zip.id = "kb-create-zip"; zip.hidden = true; zip.setAttribute("accept", ".zip,application/zip");
    zip.addEventListener("change", () => { fromInput(zip); (zip as unknown as { value: string }).value = ""; });
    const buttons = el("div", "vk-drop-actions");
    buttons.append(filePicker("kb-create-files", "选择文件"), filePicker("kb-create-folder", "选择文件夹", true), zip, button("选择 ZIP", () => zip.click()));
    zone.append(el("p", "", "把文件、文件夹或 ZIP 拖到这里，或："), buttons, note("支持 PDF、Word、Excel、Markdown、HTML、纯文本和代码文件；单个文件不超过 16 MiB。"));
    host.append(zone);
    if (addError) host.append(el("p", "vk-fail", addError));
    const totals = uploadTotals();
    if (items.length > 0) {
      const list = el("ul", "vk-files");
      for (const item of items.slice(0, SHOWN_ITEMS)) {
        const row = el("li", "vk-file" + (item.problem ? " vk-grey" : "")); row.dataset.relPath = item.relPath;
        row.append(el("span", "vk-file-path", item.relPath), el("span", "muted", formatBytes(item.size)));
        if (item.problem) row.append(el("span", "vk-reason", PROBLEM_TEXT[item.problem]));
        const remove = button("×", () => { items = items.filter(i => i !== item); render(); }, "vl-icon-button"); remove.setAttribute("aria-label", "移除 " + item.relPath); row.append(remove);
        list.append(row);
      }
      host.append(list);
      if (items.length > SHOWN_ITEMS) host.append(note("另有 " + (items.length - SHOWN_ITEMS) + " 项未列出。"));
      host.append(button("清空", () => { items = []; render(); }, "button small"));
    }
    const line = el("p", "vk-summary", "已选 " + totals.files + " 个文件 · " + formatBytes(totals.bytes) + "（上限 " + LIMITS.jobFiles + " 个 / 1 GiB）" + (totals.skipped ? "，跳过 " + totals.skipped + " 项" : ""));
    line.setAttribute("role", "status");
    host.append(line);
    if (totals.overFiles || totals.overBytes) { const over = el("p", "vk-fail", totals.overFiles ? "文件数超过 5000 个上限，请减少后再试。" : "总量超过 1 GiB 上限，请减少后再试。"); over.setAttribute("role", "alert"); host.append(over); }
  }

  // --- Frame -----------------------------------------------------------------------------------------------------
  const sourceReady = () => tab === "dingtalk" ? includedDocs() > 0 : (() => { const t = uploadTotals(); return t.files > 0 && !t.overFiles && !t.overBytes; })();
  function tabs(): HTMLElement {
    const bar = el("div", "vk-tabs"); bar.setAttribute("role", "tablist");
    for (const [key, label] of [["dingtalk", "钉钉文档"], ["upload", "上传"]] as const) {
      const b = button(label, () => { if (tab !== key) { tab = key; render(); } }, "vk-tab" + (tab === key ? " active" : ""));
      b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(tab === key)); bar.append(b);
    }
    return bar;
  }
  function renderFooter() {
    footer.replaceChildren();
    if (handle) return;
    if (step === 0) {
      const next = button(target === undefined ? "下一步" : creating ? "追加中…" : "追加", () => {
        if (!sourceReady()) return;
        if (target !== undefined) { void submit(); return; }
        if (!nameTouched && tab === "dingtalk") name = dingtalkDefaultName(roots ?? []);
        step = 1; render(); void loadAgents();
      }, "button primary");
      next.disabled = !sourceReady() || creating;
      footer.append(button("取消", () => { void panel.close(); }), next);
    } else {
      const create = button(creating ? "创建中…" : "创建", () => { void submit(); }, "button primary"); create.disabled = creating;
      const back = button("上一步", () => { step = 0; render(); }); back.disabled = creating;
      footer.append(back, create);
    }
  }
  function render() {
    if (disposed || handle) return;
    loginPanel?.dispose(); loginPanel = null;
    body.replaceChildren(); steps.set(step);
    body.append(steps.el);
    if (step === 0) {
      body.append(tabs());
      const host = el("div", "vk-tab-body"); if (tab === "dingtalk") dingtalkTab(host); else uploadTab(host); body.append(host);
    } else stepTwo();
    renderFooter();
  }

  // --- Step 2 ----------------------------------------------------------------------------------------------------
  async function loadAgents() {
    if (agents !== null || agentsFailed || !live()) return;
    const ok = guarded();
    try { const list = parseAgents(await ctx.request("/agents")); ok(); agents = list.filter(a => a.kind === "local"); }
    catch { try { ok(); } catch { return; } agentsFailed = true; }
    if (step === 1) render();
  }
  function stepTwo() {
    const nameBox = input("kb-create-name", name); nameBox.maxLength = 100; nameBox.placeholder = "例如：产品 FAQ";
    nameBox.addEventListener("input", () => { name = nameBox.value; nameTouched = true; nameError = ""; });
    body.append(field("知识库名称", nameBox, "必填，100 字以内。"));
    if (target === undefined) body.append(check("kb-create-discoverable", "愿意共享", discoverable, on => { discoverable = on; }),
      note("允许管理员发现此知识库并选择共享给群；不会自动绑定到任何群，也不共享你的其他个人资料。"));
    if (nameError) { const e = el("p", "vk-fail", nameError); e.setAttribute("role", "alert"); body.append(e); }
    const box = el("section", "vk-agents"); box.append(el("h3", "", "创建后关联到 Agent（可选）"));
    if (agentsFailed) box.append(note("暂时读不到 Agent 列表；可以稍后在知识库详情里关联。"));
    else if (agents === null) box.append(note("正在读取 Agent…"));
    else if (agents.length === 0) box.append(note("还没有本地 Agent。"));
    else for (const agent of agents) box.append(check("kb-create-agent-" + agent.agentId, agent.displayName, chosen.has(agent.agentId), on => { if (on) chosen.add(agent.agentId); else chosen.delete(agent.agentId); }));
    body.append(box);
    if (createError) { const e = el("p", "vk-fail", createError); e.setAttribute("role", "alert"); body.append(e); }
  }
  async function submit() {
    if (creating || !live()) return;
    const trimmed = name.trim();
    if (!trimmed) { nameError = "请填写知识库名称"; render(); return; }
    if (trimmed.length > 100) { nameError = "名称不能超过 100 个字"; render(); return; }
    creating = true; createError = ""; nameError = ""; renderFooter();
    const ok = guarded();
    const sendable = items.filter(i => i.problem === null);
    const source = tab === "dingtalk" ? { kind: "dingtalk", links: links(), excludeNodeIds: [...excluded] } : { kind: "upload", files: sendable.map(i => ({ relPath: i.relPath, size: i.size })) };
    try {
      const job = parseJob(await ctx.request(JOBS, { method: "POST", body: { name: trimmed, source, agentIds: [...chosen], ...(target === undefined ? { discoverable } : { targetKbId: target.kbId }) } })); ok();
      creating = false;
      if (!job) { createError = "服务返回格式异常，请到列表里确认是否已创建。"; render(); return; }
      if (tab === "upload") for (const item of sendable) deps.picked.set(pickedKey(item.relPath, item.size), item);
      deps.onJob(job);
      body.replaceChildren(); footer.replaceChildren();
      const heading = panel.root.querySelector("h2"); if (heading) heading.textContent = target === undefined ? "创建进度" : "追加进度";
      handle = mountProgress({ ctx, body, footer, visible: deps.visible, pollMs: deps.pollMs, picked: deps.picked, onJob: deps.onJob, close: () => { void panel.close(); } }, job);
    } catch (error) {
      try { ok(); } catch { return; }
      creating = false;
      if (errorCodeOf(error) === "unsupported_type") {
        const bad = new Map(((errorExtraOf(error)["details"] ?? []) as Array<{ relPath: string; reason: string }>).map(d => [d.relPath, d.reason]));
        items = items.map(i => bad.has(i.relPath) && i.problem === null ? { ...i, problem: "unsupported_format" as FileProblem } : i);
        step = 0; addError = "服务器不接受部分文件的格式，已标灰；其余文件可继续。";
      } else createError = CREATE_ERRORS[errorCodeOf(error)] ?? describeError(error).message;
      render();
    }
  }

  render();
  return {
    drawer: panel,
    isBusy: () => creating || previewing || (handle?.isBusy() ?? false),
    isDirty: dirty,
    dispose() { if (!disposed) { disposed = true; epoch++; teardown(); } panel.close(); },
  };
}

/** The progress view of an existing job (list row click), in its own drawer. */
export function openJobDrawer(deps: Omit<WizardDeps, "onClosed"> & { onClosed: () => void }, job: JobView): { drawer: Drawer; isBusy(): boolean; dispose(): void } {
  const { ctx } = deps;
  let handle: ProgressHandle | null = null, disposed = false;
  const panel: Drawer = drawer({
    title: "创建进度", width: 520,
    confirmClose: async () => {
      if (!handle?.isBusy()) return true;
      try { return (await ctx.dialogs.ask("关闭窗口", "正在上传或关联，关闭会中断。", [["stay", "继续等待"], ["close", "关闭"]] as const, "stay")) === "close"; } catch { return false; }
    },
    onClose: () => { handle?.dispose(); handle = null; if (!disposed) { disposed = true; deps.onClosed(); } },
  });
  handle = mountProgress({ ctx, body: panel.body, footer: panel.footer, visible: deps.visible, pollMs: deps.pollMs, picked: deps.picked, onJob: deps.onJob, close: () => { void panel.close(); } }, job);
  return { drawer: panel, isBusy: () => handle?.isBusy() ?? false, dispose() { disposed = true; panel.close(); } };
}
