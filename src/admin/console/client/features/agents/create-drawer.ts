import { button, check, el, field, input, note, select } from "../../ui/dom.ts";
import { describeError, drawer, errorBar } from "../../ui/index.ts";
import { createKbPicker, mergeVisibleCatalog, parseOperatorInstallationVisibleKbs, parseVisibleCatalog, staleVisibleCatalog, type KbPicker, type VisibleCatalog } from "../../ui/kb-picker.ts";
import { servicePortrait } from "./service-profile.ts";
import { emptyAgentDraft, emptyServiceProfile, KB_QA_INSTRUCTIONS, validateAgentDraft, validateKnowledgeSelection, type AgentDraft, type AgentPreset, type ModelChoices } from "./model.ts";

const portraits = [["engineering", "研发协作"], ["project", "项目协作"], ["research", "资料研究"], ["panda", "熊猫"], ["fox", "狐狸"], ["cat", "猫咪"], ["robot", "机器人"]] as const;
type Portrait = typeof portraits[number][0];

/**
 * 创建 Agent drawer (spec §6.2): name, avatar, model, 指令. `create` performs the POST and resolves once the new
 * Agent exists; the host then navigates to its editor. Errors stay in the drawer and keep the input.
 */
export function openCreateAgentDrawer(options: {
  catalog(): ModelChoices; modelMessage(): string;
  create(draft: AgentDraft): Promise<void>; onClose(): void;
  /** GET /knowledge/visible for the 「知识库问答」 preset's KB selection; absent means a manual list only. */
  loadKbs?(): Promise<unknown>;
  /** Participant saves require fresh proof; the operator keeps its independent legacy editor path. */
  requireKnowledgeConfirmation?: boolean;
}): { close(): void; refreshModels(): void } {
  const personalKnowledge = options.requireKnowledgeConfirmation === true;
  const draft = emptyAgentDraft();
  draft.serviceProfile = emptyServiceProfile();
  const panel = drawer({ title: "创建 Agent", width: 520, onClose: options.onClose });
  const form = el("div", "va-create");
  const name = input("create-displayName", ""); name.maxLength = 120; name.required = true;
  name.addEventListener("input", () => { draft.displayName = name.value; });
  const portrait = select("create-portrait", portraits, draft.serviceProfile.portrait);
  const preview = el("div", "va-avatar-preview");
  const paintPortrait = () => preview.replaceChildren(servicePortrait(draft.serviceProfile!.portrait));
  portrait.addEventListener("change", () => {
    const value = portraits.find(([id]) => id === portrait.value)?.[0] as Portrait | undefined;
    if (value) { draft.serviceProfile = { ...draft.serviceProfile!, portrait: value }; paintPortrait(); }
  });
  paintPortrait();
  const model = select("create-modelId", [], ""), manual = input("create-modelId-manual", ""), modelNote = note("", "hint warning");
  const manualRow = field("手动填写模型标识", manual, "模型目录为空时，可填写 provider:model 标识；不会自动选择或调用模型。");
  function paintModels() {
    const catalog = options.catalog();
    model.replaceChildren();
    for (const [id, label] of [["", "请选择模型"], ...catalog.options.map(item => [item.id, item.label] as const)]) { const option = el("option", "", label); option.value = id; model.append(option); }
    model.value = catalog.options.some(item => item.id === draft.modelId) ? draft.modelId : "";
    const empty = catalog.options.length === 0;
    manualRow.hidden = !empty; model.hidden = empty; manual.value = draft.modelId;
    modelNote.textContent = options.modelMessage() || catalog.modelMessage || (empty ? "模型目录为空。可手动填写模型标识，或到设置配置模型后刷新。" : "");
    modelNote.hidden = !modelNote.textContent;
  }
  model.addEventListener("change", () => { draft.modelId = model.value; });
  manual.addEventListener("input", () => { draft.modelId = manual.value.trim(); });
  paintModels();
  // Presets: 「通用」 is the plain Agent; 「知识库问答」 binds knowledge bases and applies an editable instruction template. Whether a conversation only answers is its task mode (「仅问答」), not an Agent role.
  let preset: AgentPreset = "general";
  const presetSelect = select("create-preset", [["general", "通用"], ["kb", "知识库问答"]], preset);
  const presetNote = note("", "hint");
  const kbSection = el("div", "va-create-kb"); kbSection.id = "create-kb"; kbSection.hidden = true;
  const kbNote = note("", "hint warning");
  const refreshKbs = button("刷新知识库", () => { kbLoaded = false; void loadKbs(); }, "button small");
  let kbPicker: KbPicker | null = null, kbLoaded = false, kbCatalog: VisibleCatalog | null = null, kbLastRefreshSucceeded = false;
  const manualKbs = el("textarea"); manualKbs.id = "create-knowloomKbs"; manualKbs.rows = 3; manualKbs.placeholder = "每行一个知识库标识";
  manualKbs.addEventListener("input", () => { draft.knowloomKbs = manualKbs.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean); });
  kbSection.append(el("h3", "", "知识库"), kbNote);
  function syncKnowledgeConfirmation() {
    if (!personalKnowledge || !draft.knowloomKbs.length) { delete draft.knowledgeConfirmation; return; }
    draft.knowledgeConfirmation = {
      confirmed: kbLastRefreshSucceeded,
      freshRefs: kbCatalog?.kbs.filter(row => !row.stale).map(row => row.ref) ?? [],
    };
  }
  function mountPicker() {
    if (!kbPicker) kbPicker = createKbPicker([], draft.knowloomKbs, refs => { draft.knowloomKbs = refs; syncKnowledgeConfirmation(); }, { stale: true, allowManual: false });
    kbSection.replaceChildren(el("h3", "", "知识库"), refreshKbs, kbPicker.node, kbNote);
  }
  async function loadKbs() {
    if (kbLoaded || closed) return;
    if (!personalKnowledge) {
      kbLoaded = true;
      try {
        const rows = options.loadKbs ? parseOperatorInstallationVisibleKbs(await options.loadKbs()) : null;
        if (closed) return;
        if (rows === null) throw new Error("no listing");
        kbPicker = createKbPicker(rows, draft.knowloomKbs, refs => { draft.knowloomKbs = refs; });
        kbSection.replaceChildren(el("h3", "", "知识库"), kbPicker.node, kbNote);
      } catch {
        if (closed) return;
        kbLoaded = false;
        kbNote.textContent = "知识库列表读取失败，可在下面手动填写知识库标识。";
        kbSection.replaceChildren(el("h3", "", "知识库"), manualKbs, kbNote);
      }
      return;
    }
    if (!options.loadKbs) { mountPicker(); kbNote.textContent = "知识库目录不可用；不能手动新增标识。"; return; }
    kbLoaded = true; refreshKbs.disabled = true; mountPicker();
    try {
      const parsed = parseVisibleCatalog(await options.loadKbs());
      if (closed) return;
      if (!parsed) throw new Error("invalid catalog");
      kbCatalog = mergeVisibleCatalog(kbCatalog, parsed); kbLastRefreshSucceeded = true;
      const stale = kbCatalog.sources.some(source => source.stale);
      kbPicker?.setCatalog(kbCatalog.kbs); kbPicker?.setStale(stale);
      kbNote.textContent = stale ? "部分知识来源读取失败；历史快照不能用于新增绑定。" : "";
      syncKnowledgeConfirmation();
    } catch {
      if (closed) return;
      kbLoaded = false; kbLastRefreshSucceeded = false;
      if (kbCatalog) kbCatalog = staleVisibleCatalog(kbCatalog);
      kbPicker?.setCatalog(kbCatalog?.kbs ?? []); kbPicker?.setStale(true);
      kbNote.textContent = "知识库列表读取失败；已有选择保留为历史快照，可取消选择。请点击刷新知识库重试，不能手动新增标识。";
      syncKnowledgeConfirmation();
    } finally {
      if (!closed) refreshKbs.disabled = false;
    }
  }
  const instructions = el("textarea", "instructions-input"); instructions.id = "create-instructions"; instructions.name = "create-instructions"; instructions.rows = 8; instructions.maxLength = 64000;
  instructions.placeholder = "留空使用默认指令";
  instructions.addEventListener("input", () => { draft.instructions = instructions.value; });
  presetSelect.addEventListener("change", () => {
    const next: AgentPreset = presetSelect.value === "kb" ? "kb" : "general";
    if (next === preset) return;
    // The template is a convenience, never overwrites what the person typed.
    if (next === "kb" && instructions.value.trim() === "") { instructions.value = KB_QA_INSTRUCTIONS; draft.instructions = KB_QA_INSTRUCTIONS; }
    if (next === "general" && instructions.value.trim() === KB_QA_INSTRUCTIONS) { instructions.value = ""; draft.instructions = ""; }
    preset = next;
    kbSection.hidden = next !== "kb";
    presetNote.textContent = next === "kb" ? "知识库问答 Agent：绑定知识库并使用问答指令模板。知识问题会直接按资料作答；要让某个群或私聊只答不干，在该会话的任务模式里选择「仅问答」。" : "";
    presetNote.hidden = !presetNote.textContent;
    if (next === "kb") void loadKbs();
  });
  presetNote.hidden = true;
  const errors = el("div", "va-create-errors");
  const avatarRow = field("头像", portrait); avatarRow.append(preview);
  form.append(field("预设", presetSelect), presetNote, kbSection, field("名称", name), avatarRow, field("使用的模型", model), manualRow, modelNote,
    note("Agent 在自己的工作目录里读写；网络和投递权限仍由会话与宿主控制。"),
    field("指令", instructions, "创建后可继续在编辑页完善 Skill、MCP、知识库和工作目录。"), errors);
  panel.body.append(form);
  let closed = false, busy = false;
  const cancel = button("取消", () => panel.close());
  const submit = button("创建 Agent", () => { void run(); }, "button primary");
  panel.footer.append(cancel, submit);
  async function run() {
    if (closed || busy) return;
    errors.replaceChildren();
    syncKnowledgeConfirmation();
    const problem = validateAgentDraft(draft, true) ?? validateKnowledgeSelection(draft, null, personalKnowledge);
    if (problem) { errors.append(errorBar({ message: problem })); return; }
    busy = true; panel.setBusy(true);
    try { await options.create(structuredClone(draft)); }
    catch (error) { if (!closed) { const described = describeError(error); errors.replaceChildren(errorBar({ code: described.detail, message: /[㐀-鿿]/u.test((error as { message?: string })?.message ?? "") ? (error as { message: string }).message : described.message })); } }
    finally { busy = false; if (!closed) panel.setBusy(false); }
  }
  return { close() { closed = true; panel.close(); }, refreshModels: paintModels };
}
