import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import type { Conversation, Installation } from "./model.ts";
import { shareSourceApplies } from "./share-source.ts";

interface Failure { status: number; code: string; message: string; extra?: Record<string, unknown> }
const failure = (error: unknown): Failure | null => {
  const r = error as Partial<Failure> | null;
  return r && typeof r === "object" && typeof r.status === "number" && typeof r.code === "string" ? { status: r.status, code: r.code, message: String(r.message ?? ""), ...(r.extra ? { extra: r.extra } : {}) } : null;
};
type Item = { kind: "skill"; name: string } | { kind: "skill_library"; all: true };
export interface SkillGrant { grantId: string; revision: number; status: "active" | "suspended"; accountId: string; items: Item[] }
interface Candidate { accountId: string; displayName: string }

export interface SharedSkillsSectionOptions {
  item: Installation; conversation?: Conversation | undefined; operator: boolean;
  request: (path: string, init?: { method: string; body?: unknown }) => Promise<unknown>;
  writable: () => boolean; isCurrent: () => boolean;
}
export const SKILL_GRANT_STATUS_LABELS = { active: "生效", suspended: "已暂停（来源账号停用或群已重新绑定）" } as const;

/** Tolerant read of `GET /grants?family=skill&audience=installation:ID`: revoked and malformed rows are dropped. */
export function parseSkillGrants(value: unknown): SkillGrant[] {
  const list = (value as { grants?: unknown } | null)?.grants;
  if (!Array.isArray(list)) return [];
  return list.flatMap((raw: Record<string, unknown>): SkillGrant[] => {
    const principal = raw?.principal as { kind?: unknown; accountId?: unknown } | undefined;
    if (!raw || raw.family !== "skill" || typeof raw.grantId !== "string" || typeof raw.revision !== "number" || (raw.status !== "active" && raw.status !== "suspended") ||
      principal?.kind !== "account" || typeof principal.accountId !== "string" || !Array.isArray(raw.items)) return [];
    const items = raw.items.flatMap((i: Record<string, unknown>): Item[] => i?.kind === "skill_library" ? [{ kind: "skill_library", all: true }] : i?.kind === "skill" && typeof i.name === "string" ? [{ kind: "skill", name: i.name }] : []);
    return items.length ? [{ grantId: raw.grantId, revision: raw.revision, status: raw.status, accountId: principal.accountId, items }] : [];
  });
}
export const grantDescription = (grant: SkillGrant): string =>
  grant.items.some(i => i.kind === "skill_library") ? "整个 Skill 库（含以后新增）" : "指定 Skill：" + grant.items.flatMap(i => i.kind === "skill" ? [i.name] : []).join("、");

export function createSharedSkillsSection(o: SharedSkillsSectionOptions): HTMLElement | null {
  if (!o.operator || !shareSourceApplies(o.item, o.conversation)) return null;
  const section = el("div", "form-section"), currentBox = el("div"), editBox = el("div"), reviewBox = el("div"), msg = status();
  section.dataset.section = "shared-skills";
  let candidates: Candidate[] = [], grants: SkillGrant[] = [], source = "", pickMode: "all" | "pick" = "all";
  let library: string[] | null = null, libraryError = "";
  const picked = new Set<string>();
  let preview = "", ack = false, busy = false;
  const alive = () => o.isCurrent();
  const name = (id: string) => candidates.find(c => c.accountId === id)?.displayName ?? id;
  const existing = () => grants.find(g => g.accountId === source);
  const items = (): Item[] => pickMode === "all" ? [{ kind: "skill_library", all: true }] : [...picked].sort().map(n => ({ kind: "skill", name: n }));
  const valid = () => source !== "" && (pickMode === "all" || picked.size > 0);
  let saveButton: HTMLButtonElement;
  const path = "/grants";
  const fail = (error: unknown, fallback: string) => { const e = failure(error); msg.textContent = e && e.code !== "request_failed" ? e.message : fallback; };

  function sync() {
    const disabled = busy || !o.writable();
    saveButton.disabled = disabled || !valid() || (preview !== "" && !ack);
    for (const c of section.querySelectorAll<HTMLInputElement>("input,select,button")) if (c !== saveButton) c.disabled = disabled;
  }
  function resetReview() { preview = ""; ack = false; }
  function renderCurrent() {
    currentBox.replaceChildren();
    if (!grants.length) { currentBox.append(note("本群目前没有来自账号的 Skill 共享。")); return; }
    for (const g of grants) {
      const row = el("div", "check-row"), line = el("span", "", `${name(g.accountId)}：${grantDescription(g)}`);
      const state = el("span", "tag", SKILL_GRANT_STATUS_LABELS[g.status]); state.dataset.status = g.status;
      row.append(line, state, button("撤销", () => { void revoke(g); }, "button small"));
      currentBox.append(row);
    }
  }
  function renderEdit() {
    editBox.replaceChildren();
    const pick = select("shared-skills-source", [["", "请选择来源账号"], ...candidates.map(c => [c.accountId, c.displayName] as [string, string])], source);
    pick.addEventListener("change", () => { if (busy) return; source = pick.value; resetReview(); void chooseSource(); });
    editBox.append(field("来源账号", pick, "把该账号自己的 Skill 库分享给本群所有成员（含外部成员）。账号会在「我的能力被共享到」看到并可随时撤回。"));
    if (source === "") return;
    const radios = el("div", "check-row");
    for (const [value, label] of [["all", "全部"], ["pick", "选择"]] as const) {
      const row = el("label", "check-row"), radio = input("shared-skills-mode-" + value, value, "radio");
      radio.name = "shared-skills-mode"; radio.checked = pickMode === value;
      radio.addEventListener("change", () => { if (!radio.checked || busy) return; pickMode = value; resetReview(); renderEdit(); renderReview(); sync(); });
      row.append(radio, el("span", "", label)); radios.append(row);
    }
    editBox.append(radios);
    if (pickMode === "pick") {
      if (libraryError) editBox.append(note(libraryError));
      else if (library === null) editBox.append(note("正在读取该账号的 Skill 库…"));
      else if (!library.length) editBox.append(note("该账号的 Skill 库还是空的。"));
      for (const n of library ?? []) editBox.append(check("shared-skills-name-" + n, n, picked.has(n), on => { if (busy) return; if (on) picked.add(n); else picked.delete(n); resetReview(); renderReview(); sync(); }));
    }
  }
  function renderReview() {
    reviewBox.replaceChildren();
    if (preview) reviewBox.append(el("pre", "hint", preview), check("shared-skills-ack", "我已了解", ack, v => { ack = v; sync(); }));
  }
  function renderAll() { renderCurrent(); renderEdit(); renderReview(); sync(); }
  async function chooseSource() {
    picked.clear(); library = null; libraryError = ""; pickMode = "all";
    const g = existing();
    if (g) { if (!g.items.some(i => i.kind === "skill_library")) { pickMode = "pick"; for (const i of g.items) if (i.kind === "skill") picked.add(i.name); } }
    renderAll();
    if (source === "") return;
    const asked = source;
    try {
      const value = await o.request("/skill-library?owner=" + encodeURIComponent("account:" + asked)); if (!alive() || asked !== source) return;
      const entries = (value as { entries?: unknown } | null)?.entries;
      library = (Array.isArray(entries) ? entries : []).flatMap((e: Record<string, unknown>) => e && typeof e.name === "string" ? [e.name] : []);
    } catch { if (alive() && asked === source) libraryError = "读取该账号的 Skill 库失败。"; }
    if (alive() && asked === source) renderAll();
  }
  async function loadGrants() {
    try {
      const value = await o.request(path + "?family=skill&audience=" + encodeURIComponent("installation:" + o.item.installationId)); if (!alive()) return;
      grants = parseSkillGrants(value);
    } catch { if (alive()) msg.textContent = "读取 Skill 共享失败，请重新打开。"; }
  }
  async function loadCandidates() {
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/group-sharing/candidates"); if (!alive()) return;
      const raw = (value as { candidates?: unknown } | null)?.candidates;
      candidates = (Array.isArray(raw) ? raw : []).flatMap((c: Record<string, unknown>): Candidate[] => c && typeof c.accountId === "string" ? [{ accountId: c.accountId, displayName: typeof c.displayName === "string" && c.displayName ? c.displayName : c.accountId }] : []);
    } catch { candidates = []; }
  }
  async function save() {
    if (busy || !o.writable() || !valid() || (preview !== "" && !ack)) return;
    busy = true; sync(); msg.textContent = "";
    const g = existing(), acknowledged = preview !== "" && ack ? ["grant:skill"] : undefined;
    try {
      const value = g
        ? await o.request(path + "/" + encodeURIComponent(g.grantId), { method: "PUT", body: { items: items(), expectedRevision: g.revision, ...(acknowledged ? { acknowledged } : {}) } })
        : await o.request(path, { method: "POST", body: { family: "skill", principal: "account:" + source, audience: { kind: "installation_members", installationId: o.item.installationId }, items: items(), ...(acknowledged ? { acknowledged } : {}) } });
      if (!alive()) return;
      const saved = (value as { grant?: { grantId?: unknown } } | null)?.grant;
      if (typeof saved?.grantId !== "string") throw new Error("bad receipt");
      resetReview(); await loadGrants(); if (!alive()) return;
      source = ""; picked.clear(); library = null; msg.textContent = "Skill 共享已保存。";
    } catch (error) {
      if (!alive()) return;
      const e = failure(error);
      if (e?.status === 409 && e.code === "confirmation_required" && typeof e.extra?.preview === "string") {
        preview = e.extra.preview; ack = false; msg.textContent = "保存前需要确认共享的影响。";
      } else if (e?.code === "grant_revision_conflict" || e?.code === "revision_conflict") {
        await loadGrants(); resetReview(); msg.textContent = "该共享已被修改，已重新读取，请核对后再保存。";
      } else fail(error, "保存失败，请重新读取后重试。");
    } finally { busy = false; if (alive()) renderAll(); }
  }
  async function revoke(g: SkillGrant) {
    if (busy || !o.writable()) return;
    busy = true; sync(); msg.textContent = "";
    try {
      await o.request(path + "/" + encodeURIComponent(g.grantId) + "?expectedRevision=" + g.revision, { method: "DELETE", body: {} }); if (!alive()) return;
      await loadGrants(); if (!alive()) return;
      if (source === g.accountId) { source = ""; picked.clear(); library = null; }
      resetReview(); msg.textContent = "已撤销该 Skill 共享。";
    } catch (error) {
      if (!alive()) return;
      await loadGrants();
      fail(error, "撤销失败；列表已重新读取。");
    } finally { busy = false; if (alive()) renderAll(); }
  }
  saveButton = button("保存共享 Skill", () => { void save(); }, "button primary");
  section.append(el("h4", "", "共享 Skill"),
    note("把某个账号 Skill 库里的 Skill（全部，或选定几个）分享给本群所有成员。Skill 只是文字和脚本内容，不会借用该账号的凭据；本群每次运行都会看到它们。"),
    currentBox, editBox, reviewBox, saveButton, msg);
  renderAll();
  void (async () => { await Promise.all([loadCandidates(), loadGrants()]); if (alive()) renderAll(); })();
  return section;
}
