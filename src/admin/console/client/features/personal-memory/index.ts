import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, input, note, status } from "../../ui/dom.ts";
import { describeError, emptyState, errorBar, pageShell, relativeTime } from "../../ui/index.ts";
import { actionPath, dreamNowPath, dreamReportPath, dreamSummary, GROUPS, group, listPath, metricsLine, NIGHT_LABEL, PERSON_AGENT, metricsPath, parseAgents, parseDreamReport, parseEntries, parseMetrics, parseSkillCandidates, rememberPath, skillActionPath, skillsPath, trendLine, type DreamItem, type DreamReport, type SkillCandidate, type MemoryAgent, type MemoryEntry, type MemoryMetrics } from "./model.ts";

const agentsPath = "/api/auth/v1/agents";
const generic = describeError(null).message;
/** Known server codes read in Chinese; anything unrecognised keeps the caller's own wording. */
const failText = (error: unknown, fallback: string): string => { const described = describeError(error).message; return described === generic ? fallback : described; };
/** Which Agent was last open survives a remount; per signed-in user. */
const remembered: { owner: string | undefined; agentId: string } = { owner: undefined, agentId: "" };

/** 「记忆」: the person's own memory for one Agent (profile, observations, pending, outcomes), with the same actions as the chat tools. */
export function createPersonalMemoryPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page personal-memory-page"); node.dataset.feature = "personal-memory";
  const owner = ctx.session.user?.userId;
  if (remembered.owner !== owner) { remembered.owner = owner; remembered.agentId = ""; }
  let disposed = false, loading = false, acting = false, epoch = 0, updatedAt: number | null = null, failed = false;
  let metrics: MemoryMetrics | null = null;
  let skills: SkillCandidate[] = [];
  let dream: DreamReport | null = null;
  let agents: MemoryAgent[] = [], entries: MemoryEntry[] | null = null, agentId = remembered.agentId;
  /** Candidate whose 忘记 button waits for its second click. */
  let arming: string | null = null;
  const current = () => !disposed && ctx.isCurrent() && ctx.session.user?.userId === owner;

  const shell = pageShell({ title: "记忆", subtitle: "助手记住的关于你的事。撤销后不再使用；忘记会永久删除内容，不能恢复。记忆只影响之后的对话。",
    refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt } });
  const dreamHost = el("section", "pm-dream"), metricsHost = el("p", "muted pm-metrics"), message = status(), errorHost = el("div", "vm-errors"), picker = el("div", "pm-toolbar"), form = el("div", "pm-remember"), body = el("div", "pm-groups");
  node.append(shell.el, dreamHost, metricsHost, message, errorHost, picker, form, body);

  const select = el("select"); select.id = "pm-agent"; select.setAttribute("aria-label", "Agent");
  select.addEventListener("change", () => { agentId = remembered.agentId = select.value; arming = null; void load(); });
  const text = input("pm-text", ""); text.placeholder = "记住一条，例如：我们用 pnpm"; text.maxLength = 4000;
  const add = button("记住", () => { void remember(); }, "button primary");
  text.addEventListener("keydown", (event: KeyboardEvent) => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void remember(); } });
  picker.append(select);
  // P2-3: ticked, the text is stored in the cross-Agent layer (refused by the server unless it is a name / language / time zone / role / team fact).
  const person = el("input") as HTMLInputElement; person.type = "checkbox"; person.id = "pm-person";
  const personLabel = el("label", "muted", "对所有 Agent 生效"); personLabel.setAttribute("for", "pm-person");
  form.append(text, personLabel, person, add);

  function setBusy(value: boolean) { acting = value; for (const control of node.querySelectorAll("button")) (control as HTMLButtonElement).disabled = value; }
  function fail(error: unknown, fallback: string) { errorHost.replaceChildren(errorBar({ message: failText(error, fallback) })); }

  async function act(candidate: Pick<MemoryEntry, "candidateId" | "revision"> & { person?: true }, action: "retire" | "restore" | "confirm" | "forget", done: string) {
    if (!current() || acting) return;
    setBusy(true); errorHost.replaceChildren(); message.textContent = "";
    try {
      const payload = action === "restore" ? {} : { expectedRevision: candidate.revision };
      await ctx.request(actionPath(candidate.person === true ? PERSON_AGENT : agentId, candidate.candidateId, action), { method: "POST", body: payload });
      if (!current()) return;
      arming = null; message.textContent = done;
      await load(true);
    } catch (error) { if (current()) fail(error, "操作未完成，请刷新后重试。"); }
    finally { if (current()) { setBusy(false); paint(); } }
  }

  /** B4: 「现在整理」: the server admits the run and answers at once; the report shows it running, the owner refreshes for the result. */
  async function dreamNow() {
    if (!current() || acting || agentId === "") return;
    setBusy(true); errorHost.replaceChildren(); message.textContent = "";
    try {
      const result = await ctx.request(dreamNowPath(agentId), { method: "POST", body: {} }) as { state?: string } | null;
      if (!current()) return;
      message.textContent = result?.state === "started" ? "已开始整理，几分钟后点「刷新」查看结果。"
        : result?.state === "already_running" ? "正在整理中，请稍候。" : "今天的手动整理次数已用完。";
      await load(true);
    } catch (error) { if (current()) fail(error, "没能开始整理，请稍后重试。"); }
    finally { if (current()) { setBusy(false); paint(); } }
  }

  function dreamRow(item: DreamItem, kind: "review" | "suggest" | "retired"): HTMLElement {
    const row = el("article", "pm-entry pm-dream-item"); row.dataset.dreamItem = item.candidateId; row.dataset.kind = kind;
    const head = el("div", "pm-entry-head"); head.append(el("span", "muted mono", item.shortCode));
    const actions = el("div", "pm-entry-actions");
    if (kind === "retired") actions.append(button("恢复", () => { void act(item, "restore", "已恢复。"); }, "button small"));
    else {
      if (kind === "suggest") actions.append(button("确认", () => { void act(item, "confirm", "已确认。"); }, "button small"));
      actions.append(button("撤销", () => { void act(item, "retire", "已撤销，之后的对话不再使用它。"); }, "button small"));
    }
    row.append(head, el("p", "pm-excerpt", item.excerpt));
    if (item.contradictedBy !== undefined) row.append(el("p", "muted", `你确认过它，但后来说的是：${item.contradictedBy.excerpt}（${item.contradictedBy.shortCode}）`));
    row.append(actions);
    return row;
  }

  const dreamButton = button("现在整理", () => { void dreamNow(); }, "button small");
  dreamButton.id = "pm-dream-now";

  function paintDream() {
    if (dream === null || failed || agents.length === 0) { dreamHost.hidden = true; dreamHost.replaceChildren(); return; }
    dreamHost.hidden = false;
    const night = dream.night;
    const head = el("div", "pm-entry-head");
    head.append(el("h2", "", "昨晚的整理"), dreamButton);
    const sentence = night === null ? "还没有整理过。每天夜里会整理一次，也可以点「现在整理」。"
      : night.status === "failed" || night.status === "skipped" || night.status === "running"
        ? `${night.day} ${NIGHT_LABEL[night.status]}${night.reason === "" ? "" : `：${night.reason}`}`
        : `${night.day} ${NIGHT_LABEL[night.status]}：${dreamSummary(dream)}`;
    const sections: HTMLElement[] = [head, el("p", "pm-dream-summary", sentence)];
    if (night !== null && (night.status === "failed" || night.status === "skipped") && (dream.learned + dream.merged + dream.retired + dream.superseded) > 0) sections.push(el("p", "muted", dreamSummary(dream)));
    if (!dream.manual.canRun && dream.manual.reason !== null) sections.push(el("p", "muted pm-dream-limit", dream.manual.reason));
    const list = (title: string, hint: string, items: DreamItem[], kind: "review" | "suggest" | "retired") => {
      if (items.length === 0) return;
      const box = el("div", "pm-dream-list"); box.dataset.dream = kind;
      box.append(el("h3", "", `${title}（${items.length}）`), note(hint), ...items.map(item => dreamRow(item, kind)));
      sections.push(box);
    };
    list("请你复核", "这些记忆你确认过，但之后的对话里你说了不一样的。我没有改动它们。", dream.review, "review");
    list("建议确认", "这些观察多次被用到、从没被纠正过；确认后会常驻。", dream.suggestConfirm, "suggest");
    list("昨晚退役的观察", "多次被纠正或一直没用上，已撤下；需要的话可以恢复。", dream.retiredItems, "retired");
    const trend = trendLine(dream.trend);
    if (trend !== "") { const line = el("p", "muted pm-dream-trend", trend); line.setAttribute("aria-label", trend); sections.push(line); }
    dreamButton.disabled = acting || !dream.manual.canRun;
    dreamButton.title = dream.manual.reason ?? "";
    dreamHost.replaceChildren(...sections);
  }

  async function skillAct(candidate: SkillCandidate, action: "promote" | "dismiss" | "revert") {
    if (!current() || acting) return;
    setBusy(true); errorHost.replaceChildren(); message.textContent = "";
    try {
      await ctx.request(skillActionPath(agentId, candidate.candidateId, action), { method: "POST", body: {} });
      if (!current()) return;
      message.textContent = action === "revert" ? `已回退「${candidate.targetSkill}」到修订前的版本。`
        : action === "dismiss" ? "已忽略这份技能候选。"
        : candidate.kind === "revision" ? `已采纳对「${candidate.targetSkill}」的修订；上一版已保留，可以回退。已在运行的对话继续用旧版，下一次运行起生效。`
        : `已装入技能库（${candidate.name}），尚未启用到任何 Agent；请在「技能」页启用。`;
      await load(true);
    } catch (error) { if (current()) fail(error, "操作未完成，请刷新后重试。"); }
    finally { if (current()) { setBusy(false); paint(); } }
  }

  function skillRow(candidate: SkillCandidate): HTMLElement {
    const revision = candidate.kind === "revision";
    const item = el("article", "pm-entry"); item.dataset.skill = candidate.candidateId;
    const head = el("div", "pm-entry-head");
    head.append(el("strong", "", revision ? `修订 ${candidate.targetSkill}` : candidate.name), el("span", "muted mono", candidate.sources.map(code => `#${code}`).join(" ")));
    if (revision) head.append(el("span", "badge", "修订"));
    if (candidate.state === "promoted") head.append(el("span", "badge", "已采纳"));
    const actions = el("div", "pm-entry-actions");
    if (candidate.state === "pending") {
      actions.append(button("采纳", () => { void skillAct(candidate, "promote"); }, "button small"), button("忽略", () => { void skillAct(candidate, "dismiss"); }, "button small"));
    }
    if (revision && candidate.state === "promoted" && candidate.revertible) actions.append(button("回退", () => { void skillAct(candidate, "revert"); }, "button small"));
    if (!revision) {
      const preview = el("pre", "pm-excerpt"); preview.textContent = candidate.body;
      item.append(head, el("p", "muted", candidate.description), preview, actions);
      return item;
    }
    const lines = el("pre", "pm-excerpt pm-diff");
    lines.textContent = candidate.diff === null ? "（暂时无法对比：技能已不在技能库里）" : candidate.diff.lines.map(line => `${line.op} ${line.text}`).join("\n");
    item.append(head, el("p", "muted", `你的纠正：${candidate.reason}`),
      el("p", "muted", candidate.diff === null ? "" : `新增 ${candidate.diff.added} 行，删除 ${candidate.diff.removed} 行`), lines, actions);
    return item;
  }

  async function remember() {
    const value = text.value.trim();
    if (!current() || acting || value === "" || agentId === "") return;
    setBusy(true); errorHost.replaceChildren(); message.textContent = "";
    try {
      const result = await ctx.request(rememberPath(person.checked ? PERSON_AGENT : agentId), { method: "POST", body: { text: value, idempotencyKey: crypto.randomUUID(), ...(person.checked ? { scope: "person" } : {}) } });
      if (!current()) return;
      const reply = result as { kind?: string; shortCode?: string } | null;
      message.textContent = reply?.kind === "setting" ? "已记为回复语言设置。" : `已记下${reply?.shortCode ? `（${reply.shortCode}）` : ""}。`;
      text.value = ""; person.checked = false;
      await load(true);
    } catch (error) { if (current()) fail(error, "没有记下，请稍后重试。"); }
    finally { if (current()) { setBusy(false); paint(); } }
  }

  function row(entry: MemoryEntry): HTMLElement {
    const item = el("article", "pm-entry"); item.dataset.candidate = entry.candidateId;
    if (entry.person === true) item.dataset.layer = "person";
    const head = el("div", "pm-entry-head");
    head.append(el("strong", "", entry.title), el("span", "muted mono", entry.shortCode));
    if (entry.use === "profile" && entry.tier === "confirmed") head.append(el("span", "badge", "常驻"));
    const meta = el("span", "muted", relativeTime(entry.createdAt));
    const actions = el("div", "pm-entry-actions");
    const retire = (): void => void act(entry, "retire", "已撤销，之后的对话不再使用它。");
    if (entry.status === "pending") {
      actions.append(button("确认", () => { void act(entry, "confirm", "已确认。"); }, "button small"), button("撤销", retire, "button small"));
    } else if (entry.status === "retired") {
      actions.append(button("恢复", () => { void act(entry, "restore", "已恢复。"); }, "button small"));
    } else {
      if (entry.tier === "observation" || entry.tier === "legacy_auto") actions.append(button("确认", () => { void act(entry, "confirm", "已确认。"); }, "button small"));
      actions.append(button("撤销", retire, "button small"));
    }
    if (arming === entry.candidateId) {
      actions.append(
        el("span", "pm-warn", "忘记会永久删除这条记忆，不能恢复。"),
        button("确认忘记", () => { void act(entry, "forget", "已忘记。"); }, "button small danger"),
        button("取消", () => { arming = null; paint(); }, "button small"),
      );
    } else actions.append(button("忘记", () => { arming = entry.candidateId; paint(); }, "button small danger"));
    item.append(head, el("p", "pm-excerpt", entry.excerpt), meta, actions);
    return item;
  }

  function paint() {
    if (disposed) return;
    paintDream();
    metricsHost.textContent = metrics === null || failed || entries === null || agents.length === 0 ? "" : metricsLine(metrics);
    select.replaceChildren(...agents.map(agent => { const option = el("option", "", agent.name); option.value = agent.agentId; return option; }));
    select.value = agentId;
    picker.hidden = agents.length === 0;
    form.hidden = agents.length === 0;
    if (agents.length === 0) { body.replaceChildren(emptyState({ message: "你还没有自己的 Agent。创建 Agent 并和它对话后，这里会出现它记住的内容。" })); return; }
    if (failed) { body.replaceChildren(errorBar({ message: "记忆暂时无法读取。", retry: () => { void load(); } })); return; }
    if (entries === null) { body.replaceChildren(note("读取中…")); return; }
    const grouped = group(entries);
    const sections: HTMLElement[] = [];
    for (const [key, label] of GROUPS) {
      const list = grouped.get(key) ?? [];
      if (list.length === 0 && key !== "profile" && key !== "person") continue;
      const section = el("section", "pm-group"); section.dataset.group = key;
      section.append(el("h2", "", `${label}（${list.length}）`));
      if (key === "person") section.append(note("对所有 Agent 都生效的称呼、语言、时区、角色、团队等非敏感信息。"));
      if (list.length === 0) section.append(note(key === "person" ? "还没有。" : "还没有。对助手说「记住……」，或用上面的输入框。"));
      else section.append(...list.map(row));
      sections.push(section);
    }
    // P2-4: only shown when Dream made a draft. Adopting installs into the skill library, never enables it on an Agent.
    if (skills.length > 0) {
      const section = el("section", "pm-group"); section.dataset.group = "skills";
      section.append(el("h2", "", `技能候选（${skills.filter(item => item.state === "pending").length}）`),
        note("你多次提到的做法，已整理成技能草稿；你纠正过的技能做法，会以「修订」草稿列在这里。新草稿采纳后装入你的技能库（不会自动启用到任何 Agent）；修订采纳后替换该技能的现有内容，上一版会保留、可以回退。"), ...skills.map(skillRow));
      sections.push(section);
    }
    body.replaceChildren(...sections);
    if (acting) setBusy(true);
  }

  async function load(keepMessage = false) {
    if (!current() || agentId === "") { paint(); return; }
    const mine = ++epoch; loading = true; failed = false;
    if (!keepMessage) { message.textContent = ""; errorHost.replaceChildren(); }
    try {
      const result = await ctx.request(listPath(agentId));
      if (mine !== epoch || !current()) return;
      // P2-3: the cross-Agent layer is read through the pseudo Agent; an unreadable layer just hides its entries.
      const person = await ctx.request(listPath(PERSON_AGENT)).then(value => parseEntries(value).map((entry): MemoryEntry => ({ ...entry, person: true })), () => [] as MemoryEntry[]);
      if (mine !== epoch || !current()) return;
      entries = [...parseEntries(result), ...person]; updatedAt = Date.now();
      // The metrics line is informational: a failed read just hides it.
      metrics = await ctx.request(metricsPath(agentId)).then(parseMetrics, () => null);
      skills = await ctx.request(skillsPath(agentId)).then(parseSkillCandidates, () => [] as SkillCandidate[]);
      // The Dream block is informational too: an unreadable report just hides it.
      dream = await ctx.request(dreamReportPath(agentId)).then(parseDreamReport, () => null);
      if (mine !== epoch || !current()) return;
    } catch { if (mine === epoch && current()) { failed = true; entries = null; } }
    finally { if (mine === epoch) loading = false; if (current()) paint(); }
  }

  async function refresh() {
    if (!current() || loading) return;
    try {
      const result = await ctx.request(agentsPath);
      if (!current()) return;
      agents = parseAgents(result, owner);
      if (!agents.some(agent => agent.agentId === agentId)) agentId = remembered.agentId = agents[0]?.agentId ?? "";
    } catch { if (current()) { failed = true; agents = []; paint(); return; } }
    await load();
  }

  function dispose() { disposed = true; epoch++; shell.dispose(); node.replaceChildren(); }
  void refresh();
  return {
    node, isDirty: () => text.value.trim() !== "", isBusy: () => acting || loading,
    beforeLeave: async () => !current() || !(acting),
    refresh, dispose,
  };
}
