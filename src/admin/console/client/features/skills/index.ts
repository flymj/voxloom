import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, select as selectControl } from "../../ui/dom.ts";
import { confirmCheckbox, dataTable, type MenuItem, describeError, emptyState, errorBar, levelBadge, masterDetail, pageShell, relativeTime, statusBadge, toast } from "../../ui/index.ts";
import { parseAgents } from "../extensions/model.ts";
import { openAddSkillDrawer } from "./add-drawer.ts";
import { createSkillSources } from "./sources-section.ts";
import { LEVEL_TEXT, availability, levelRank, parseOverview, sharedWith, shadowedBy, shortDigest, subtitleOf, visibleTo, type Level, type Overview, type SkillRow } from "./model.ts";

type Row = SkillRow;
const LEVEL_FILTER = [{ value: "", label: "全部" }, { value: "read", label: "读" }, { value: "write", label: "写" }, { value: "high", label: "高" }];
const OVERRIDE_OPTIONS: ReadonlyArray<readonly [string, string]> = [["", "无覆盖（按检查结果）"], ["read", "读"], ["write", "写"], ["high", "高风险"]];
const timeOf = (iso: string | null): string => { const at = iso === null ? NaN : Date.parse(iso); return Number.isFinite(at) ? relativeTime(at) : ""; };

/** The Skill page (spec §4.3): library Skills, Agent-level Skills and group sharing in one list, with a detail pane. */
export function createSkillsPage(ctx: FeatureContext): FeaturePage {
  const operator = ctx.session.operator === true;
  const node = el("section", "feature-page vl-page vs-page"); node.dataset.feature = "skills";
  let disposed = false, busy = false, epoch = 0, updatedAt: number | null = null;
  let overview: Overview | null = null, owner = operator ? "platform" : "";
  let search = "", levelFilter = "", accessFilter = "";
  let highlight = new Set<string>(), selectedId: string | null = null, tableSignature = "";
  let table: ReturnType<typeof dataTable<Row>> | null = null;
  let accountsLoaded = false;
  let addPanel: { close(): void } | null = null;
  const current = () => !disposed && ctx.isCurrent();
  const libraryLabel = () => operator && owner === "platform" ? "平台库" : "账号库";
  const ownerQuery = () => operator && owner ? "?owner=" + encodeURIComponent(owner) : "";
  const withOwner = (path: string) => path + ownerQuery();

  const shell = pageShell({
    title: "Skill", subtitle: "",
    primary: { label: "添加 Skill", onClick: () => openAdd() },
    secondary: { label: "检查更新", onClick: () => { void checkUpdates(); } },
    refresh: { onClick: () => { highlight = new Set(); void load(); }, updatedAt: () => updatedAt },
  });
  const errorHost = el("div", "vs-errors");
  const ownerRow = el("div", "vs-owner"); ownerRow.hidden = !operator;
  const ownerSelect = selectControl("skill-owner", [["platform", "平台"]], "platform");
  ownerSelect.setAttribute("aria-label", "库的归属");
  ownerSelect.addEventListener("change", () => { if (busy) { ownerSelect.value = owner; return; } owner = ownerSelect.value; selectedId = null; void load(); });
  const ownerLabel = el("label", "", "库的归属");
  ownerLabel.htmlFor = ownerSelect.id;
  ownerRow.append(ownerLabel, ownerSelect);
  const listHost = el("div", "vl-fill vs-list"); listHost.append(note("正在读取 Skill…"));
  const detailHost = el("div", "vs-detail");
  const md = masterDetail({ list: listHost, detail: detailHost, minListWidth: 520, drawerTitle: "Skill 详情" });
  // Operator only: allow-listed source hosts and shared discovery roots. Account users never get the section.
  const sources = operator ? createSkillSources(ctx) : null;
  node.append(shell.el, ownerRow, ...(sources ? [sources.el] : []), errorHost, md.el);
  let sourcesLoaded = false;
  md.onSelect(id => { selectedId = id; renderDetail(); });

  // --- data -------------------------------------------------------------------------------------------------------
  const rowById = (id: string | null): Row | null => id === null || overview === null ? null : overview.rows.find(row => row.id === id) ?? null;
  async function loadAccounts() {
    if (!operator || accountsLoaded) return;
    try {
      const users = await ctx.request("/users"); if (!current() || !Array.isArray(users)) return;
      accountsLoaded = true;
      const choices: Array<[string, string]> = [["platform", "平台"]];
      for (const user of users as Array<Record<string, unknown>>) if (user && typeof user.userId === "string") choices.push(["account:" + user.userId, "账号 " + (String(user.displayName || user.username || user.userId))]);
      ownerSelect.replaceChildren();
      for (const [key, label] of choices) { const option = el("option", "", label); option.value = key; ownerSelect.append(option); }
      ownerSelect.value = choices.some(([key]) => key === owner) ? owner : "platform";
    } catch { /* The platform library still works without the account list. */ }
  }
  async function load(): Promise<void> {
    if (!current()) return;
    const mine = ++epoch;
    try {
      await loadAccounts(); if (!current() || mine !== epoch) return;
      const value = await ctx.request(withOwner("/skill-library/overview")); if (!current() || mine !== epoch) return;
      overview = parseOverview(value); updatedAt = Date.now(); errorHost.replaceChildren();
      sources?.setVisible(owner === "platform");
      if (sources && !sourcesLoaded) { sourcesLoaded = true; void sources.load(); }
      paint();
    } catch (error) {
      if (!current() || mine !== epoch) return;
      const described = describeError(error);
      errorHost.replaceChildren(errorBar({ code: described.code, message: described.message, retry: () => { void load(); } }));
    }
    shell.tick();
  }

  // --- list -------------------------------------------------------------------------------------------------------
  function levelCell(row: Row): string { return row.kind === "library" ? libraryLabel() : row.agentName ?? "Agent"; }
  function visibleRows(): Row[] {
    if (overview === null) return [];
    const needle = search.trim().toLowerCase();
    return overview.rows.filter(row => {
      if (needle && !(row.name + " " + row.description + " " + levelCell(row) + " " + row.sourceDisplay).toLowerCase().includes(needle)) return false;
      if (levelFilter === "library" && row.kind !== "library") return false;
      if (levelFilter === "shared" && sharedWith(overview!, row).length === 0) return false;
      if (levelFilter.startsWith("agent:") && row.agentId !== levelFilter.slice(6)) return false;
      if (accessFilter && row.level !== accessFilter) return false;
      return true;
    });
  }
  function attention(row: Row): boolean { return overview !== null && (availability(overview, row).warn || row.updateAvailable === true); }
  function countsText(rows: Row[]): string {
    const total = overview?.rows.length ?? 0, need = rows.filter(attention).length;
    return (rows.length === total ? `${total} 个` : `${rows.length} / ${total} 个`) + (need ? ` · ${need} 需处理` : "");
  }
  function buildTable() {
    const agents = overview?.agents ?? [];
    const signature = agents.map(agent => agent.agentId + "=" + agent.displayName).join("|") + "#" + libraryLabel();
    if (table !== null && signature === tableSignature) return;
    tableSignature = signature;
    const levelOptions = [{ value: "", label: "全部" }, { value: "library", label: libraryLabel() }, ...agents.map(agent => ({ value: "agent:" + agent.agentId, label: agent.displayName })), { value: "shared", label: "共享给群" }];
    if (!levelOptions.some(option => option.value === levelFilter)) levelFilter = "";
    table = dataTable<Row>({
      columns: [
        { key: "name", label: "名称", render: row => {
          const cell = el("span", "vs-name"); cell.append(el("span", "", row.name));
          if (row.updateAvailable === true) { const badge = statusBadge("warn", "有更新 ●"); badge.title = "来源有新版本"; cell.append(" ", badge); }
          return cell;
        } },
        { key: "level", label: "层级", render: levelCell },
        { key: "access", label: "权限", width: "64px", render: row => levelBadge(row.level) },
        { key: "source", label: "来源", render: row => row.sourceDisplay },
        { key: "use", label: "可用于", render: row => { const use = availability(overview!, row); const span = el("span", use.warn ? "vs-warn" : "", use.text); return span; } },
      ],
      rows: visibleRows(), rowId: row => row.id,
      onSelect: id => md.select(id),
      rowMenu: row => menuFor(row),
      empty: emptyState({ message: "还没有 Skill。添加后，它们会出现在你的每次运行里。" }),
      filterBar: {
        search: { placeholder: "搜索名称、说明或来源", onChange: value => { search = value; repaint(); } },
        filters: [
          { key: "level", label: "层级", options: levelOptions, onChange: value => { levelFilter = value; repaint(); } },
          { key: "access", label: "权限", options: LEVEL_FILTER, onChange: value => { accessFilter = value; repaint(); } },
        ],
        counts: "",
      },
    });
    listHost.replaceChildren(table.el);
    const levelSelect = table.el.querySelector('select[data-filter="level"]') as HTMLSelectElement | null; if (levelSelect) levelSelect.value = levelFilter;
    const accessSelect = table.el.querySelector('select[data-filter="access"]') as HTMLSelectElement | null; if (accessSelect) accessSelect.value = accessFilter;
    const searchBox = table.el.querySelector("input") as HTMLInputElement | null; if (searchBox) searchBox.value = search;
  }
  function repaint() {
    if (table === null) return;
    const rows = visibleRows();
    table.setRows(rows); table.setCounts(countsText(rows));
    for (const tr of table.el.querySelectorAll("tr")) {
      if (tr.dataset.rowId && highlight.has(tr.dataset.rowId)) tr.dataset.new = "1"; else if (tr.dataset.rowId) delete tr.dataset.new;
    }
    table.select(selectedId !== null && rows.some(row => row.id === selectedId) ? selectedId : null);
  }
  function paint() {
    if (overview === null) return;
    shell.setSubtitle(subtitleOf(overview, libraryLabel()));
    buildTable();
    if (selectedId !== null && rowById(selectedId) === null) { md.select(null); }
    repaint(); renderDetail();
  }

  function menuFor(row: Row): MenuItem[] {
    const items: MenuItem[] = [{ label: "查看", onClick: () => { md.select(row.id); table?.select(row.id); } }];
    if (row.kind === "agent") items.push({ label: row.enabled ? "停用" : "启用", onClick: () => { void toggleEnabled(row); } });
    if (row.kind === "library" && row.updateAvailable === true) items.push({ label: "更新到最新", onClick: () => { void updateSkill(row); } });
    items.push({ label: "调整权限", onClick: () => { md.select(row.id); table?.select(row.id); overrideControl?.focus(); } });
    return [...items, { label: "删除", onClick: () => { void removeSkill(row); }, danger: true }];
  }

  // --- detail -------------------------------------------------------------------------------------------------------
  let overrideControl: HTMLSelectElement | null = null;
  function renderDetail() {
    detailHost.replaceChildren(); overrideControl = null;
    const row = rowById(selectedId);
    if (row === null || overview === null) { detailHost.append(note("选择左侧的 Skill 查看权限、生效范围和共享情况。")); return; }
    const view = overview;
    const head = el("div", "vs-detail-head");
    head.append(el("h2", "", row.name), levelBadge(row.level));
    if (row.updateAvailable === true) head.append(statusBadge("warn", "有更新 ●"));
    detailHost.append(head);
    if (row.description) detailHost.append(el("p", "muted", row.description));
    const meta = [row.kind === "library" ? libraryLabel() : `${row.agentName} · Agent 专属`, row.digest ? "版本 " + shortDigest(row.digest) : "", row.installedAt ? "安装于 " + timeOf(row.installedAt) : ""].filter(Boolean);
    detailHost.append(el("p", "vs-meta", meta.join(" · ")), el("p", "vs-meta", "来源：" + row.sourceDisplay));

    // access
    const access = el("section", "vs-block"); access.append(el("h3", "", "权限"));
    if (row.access === null) access.append(el("p", "", `当前级别：${LEVEL_TEXT[row.level]}`));
    else {
      const a = row.access;
      const declared = el("p"); declared.append("声明：", a.declared ? levelBadge(a.declared) : "未声明（按「写」处理）");
      const detected = el("p"); detected.append("检查结果：", levelBadge(a.detectedLevel));
      access.append(declared, detected);
      if (a.evidence.length) { const list = el("ul", "vs-evidence"); for (const item of a.evidence) list.append(el("li", "", item)); access.append(list); }
      else access.append(note("未发现写入、执行命令或对外发送的证据。"));
      const mine = el("div", "vs-override");
      const picker = selectControl("skill-override", OVERRIDE_OPTIONS, a.override ?? ""); picker.setAttribute("aria-label", "你的覆盖");
      overrideControl = picker;
      const confirmHost = el("div"); confirmHost.hidden = true;
      const saveOverride = button("保存", () => { void applyOverride(row, picker.value, lowering()); }, "button small primary"); saveOverride.disabled = true;
      const confirm = confirmCheckbox("我确认此 Skill 不会写文件、执行命令或对外发送", () => sync());
      confirmHost.append(confirm.el);
      const baseline = (): Level => { const declaredLevel = a.declared ?? "write"; return levelRank(declaredLevel) >= levelRank(a.detectedLevel) ? declaredLevel : a.detectedLevel; };
      const target = (): Level => picker.value === "" ? baseline() : picker.value as Level;
      const lowering = () => levelRank(target()) < levelRank(a.effective);
      function sync() {
        const changed = picker.value !== (a.override ?? "");
        confirmHost.hidden = !(changed && lowering());
        saveOverride.disabled = busy || !changed || (lowering() && !confirm.checked());
      }
      picker.addEventListener("change", sync);
      const line = el("label", "vs-override-line"); line.append("你的覆盖：", picker, saveOverride);
      mine.append(line, confirmHost);
      access.append(mine, note(`当前生效：${LEVEL_TEXT[a.effective]}。调低需要确认；调高无需确认。`));
    }
    detailHost.append(access);

    // effect
    const effect = el("section", "vs-block"); effect.append(el("h3", "", "生效"));
    if (row.kind === "agent") {
      effect.append(el("p", "", row.enabled ? `已启用：${row.agentName} 的运行可见。` : `未启用：启用后 ${row.agentName} 的运行才可见。`));
      if (view.rows.some(other => other.kind === "library" && other.name === row.name)) effect.append(note(`${libraryLabel()}中有同名 Skill；启用后 ${row.agentName} 使用本专属版本，同名的${libraryLabel()}版本被遮蔽。`));
    } else if (view.agentsUnavailable) effect.append(note(`${libraryLabel()} Skill 对该库下的所有 Agent 自动可见（此处无法读取各 Agent 的详情）。`));
    else {
      const seen = visibleTo(view, row), hidden = shadowedBy(view, row);
      effect.append(el("p", "", `${libraryLabel()} Skill 对该库下的所有 Agent 自动可见。`));
      effect.append(el("p", "", seen.length ? "当前可见：" + seen.join("、") : view.agents.length ? "当前没有 Agent 可见它。" : "还没有 Agent。"));
      if (hidden.length) effect.append(el("p", "vs-warn", `被同名 Agent 专属版本遮蔽：${hidden.join("、")}（这些 Agent 使用自己的专属版本）。`));
    }
    detailHost.append(effect);

    if (row.kind === "library") {
      const groups = sharedWith(view, row), share = el("section", "vs-block"); share.append(el("h3", "", "共享给群"));
      if (view.sharedUnavailable) share.append(note("无法读取共享信息。"));
      else if (!groups.length) share.append(note("未共享给任何群。"));
      else { const list = el("ul"); for (const group of groups) list.append(el("li", "", group.label + (group.all ? "（整个 Skill 库）" : ""))); share.append(list); }
      detailHost.append(share);
    }

    const actions = el("div", "vs-actions");
    if (row.kind === "agent") actions.append(button(row.enabled ? "停用" : "启用", () => { void toggleEnabled(row); }, "button"));
    if (row.kind === "library" && row.updateAvailable === true) actions.append(button("更新到最新", () => { void updateSkill(row); }, "button primary"));
    actions.append(button("删除", () => { void removeSkill(row); }, "button danger"));
    detailHost.append(actions);
  }

  // --- actions ------------------------------------------------------------------------------------------------------
  async function guarded(label: string, work: () => Promise<void>) {
    if (busy || !current()) return;
    busy = true;
    try { await work(); }
    catch (error) { if (current()) { const described = describeError(error); toast("error", `${label}：${described.message}`); } }
    finally { busy = false; if (current()) renderDetail(); }
  }
  async function applyOverride(row: Row, value: string, lowering: boolean) {
    await guarded("调整权限失败", async () => {
      const path = row.kind === "agent" ? `/agents/${encodeURIComponent(row.agentId!)}/skills/${encodeURIComponent(row.name)}/access` : withOwner(`/skill-library/${encodeURIComponent(row.name)}/access`);
      try {
        await ctx.request(path, { method: "PUT", body: { override: value === "" ? null : value, ...(lowering ? { acknowledged: ["skill_level:" + row.name] } : {}) } });
      } catch (error) {
        if ((error as { status?: number } | null)?.status === 409 && (error as { code?: string }).code === "confirmation_required") throw Object.assign(new Error(), { code: "skill_level_confirmation", message: "降低权限需要先勾选「我确认此 Skill 不会写文件、执行命令或对外发送」。" });
        throw error;
      }
      if (!current()) return;
      toast("ok", `已调整 ${row.name} 的权限。`); await load();
    });
  }
  async function toggleEnabled(row: Row) {
    if (row.kind !== "agent" || row.agentId === null) return;
    await guarded(row.enabled ? "停用失败" : "启用失败", async () => {
      const agents = parseAgents(await ctx.request("/agents")); if (!current()) return;
      const agent = agents.find(item => item.agentId === row.agentId);
      if (!agent) throw Object.assign(new Error(), { code: "not_found", status: 404, message: "" });
      const kept = agent.skills.filter(ref => ref.name !== row.name);
      const retained = row.enabled ? kept : [...kept, { name: row.name, digest: row.digest }];
      await ctx.request(`/agents/${encodeURIComponent(agent.agentId)}/skills/apply`, { method: "POST", body: { expectedRevision: agent.revision, sources: [], retained, agentPatch: {} } });
      if (!current()) return;
      toast("ok", row.enabled ? `已停用 ${row.name}，下一次运行生效。` : `已启用 ${row.name}，下一次运行生效。`); await load();
    });
  }
  async function updateSkill(row: Row) {
    await guarded("更新失败", async () => {
      const result = await ctx.request(withOwner(`/skill-library/${encodeURIComponent(row.name)}/update`), { method: "POST", body: {} }); if (!current()) return;
      const changed = (result as { changed?: unknown } | null)?.changed === true;
      toast(changed ? "ok" : "neutral", changed ? `已把 ${row.name} 更新到最新版本，新运行使用新版本。` : `${row.name} 已经是最新版本。`);
      await load();
    });
  }
  async function checkUpdates() {
    await guarded("检查更新失败", async () => {
      toast("neutral", "正在检查来源是否有新版本…", { ttlMs: 1500 });
      const value = await ctx.request(withOwner("/skill-library/check-updates"), { method: "POST", body: {} }); if (!current() || overview === null) return;
      const entries = (Array.isArray((value as { entries?: unknown } | null)?.entries) ? (value as { entries: unknown[] }).entries : []) as Array<Record<string, unknown>>;
      let updates = 0, failed = 0;
      for (const entry of entries) {
        const row = overview.rows.find(item => item.kind === "library" && item.name === entry.name); if (!row) continue;
        row.updateAvailable = entry.updateAvailable === true ? true : entry.updateAvailable === false ? false : null;
        if (entry.updateAvailable === true) updates++;
        if (typeof entry.error === "string") failed++;
      }
      paint();
      toast(updates ? "warn" : "ok", `已检查 ${entries.length} 个${updates ? `，${updates} 个有更新` : "，都是最新"}${failed ? `；${failed} 个来源暂时无法访问` : ""}。`);
    });
  }
  async function removeSkill(row: Row) {
    if (busy || !current() || overview === null) return;
    const view = overview;
    let used: string;
    if (row.kind === "library") {
      const agents = visibleTo(view, row), groups = sharedWith(view, row).map(group => group.label);
      used = agents.length || groups.length ? `仍被使用：${[agents.length ? "Agent " + agents.join("、") : "", groups.length ? "已共享给群 " + groups.join("、") : ""].filter(Boolean).join("；")}。` : "目前没有 Agent 或群在使用它。";
    } else used = row.enabled ? `${row.agentName} 已启用它；请先停用再删除。` : "它没有被启用。";
    const answer = await ctx.dialogs.ask("删除 Skill", `删除 ${row.name}？${used}删除后新运行不再可见；正在运行的任务不受影响。`, [["no", "取消"], ["yes", "确认删除"]], "no");
    if (!current() || answer !== "yes") return;
    await guarded("删除失败", async () => {
      const path = row.kind === "agent" ? `/agents/${encodeURIComponent(row.agentId!)}/skills/${encodeURIComponent(row.name)}` : withOwner(`/skill-library/${encodeURIComponent(row.name)}`);
      await ctx.request(path, { method: "DELETE", body: {} }); if (!current()) return;
      if (selectedId === row.id) md.select(null);
      toast("ok", `已删除 ${row.name}。`); await load();
    });
  }

  function openAdd() {
    if (busy || !current() || addPanel) return;
    addPanel = openAddSkillDrawer({
      ctx, ownerQuery, libraryLabel: libraryLabel(), overview: () => overview,
      onInstalled: names => { highlight = new Set(names.map(name => "lib:" + name)); void load().then(() => { if (current() && names[0] && rowById("lib:" + names[0])) { md.select("lib:" + names[0]); table?.select("lib:" + names[0]); } }); },
      onClose: () => { addPanel = null; },
    });
  }

  renderDetail();
  void load();
  return {
    node, isDirty: () => false, isBusy: () => busy || Boolean(sources?.isBusy()),
    beforeLeave: async () => !(busy || sources?.isBusy()) || !current(),
    refresh: load,
    dispose() { disposed = true; epoch++; sources?.dispose(); shell.dispose(); md.dispose(); addPanel?.close(); addPanel = null; listHost.replaceChildren(); detailHost.replaceChildren(); },
  };
}
