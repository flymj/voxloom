import { button, check, el, field, input, note, select } from "../../ui/dom.ts";
import { describeError, drawer, errorBar } from "../../ui/index.ts";
import { servicePortrait } from "./service-profile.ts";
import { emptyAgentDraft, emptyServiceProfile, validateAgentDraft, type AgentDraft, type ModelChoices } from "./model.ts";

const portraits = [["engineering", "研发协作"], ["project", "项目协作"], ["research", "资料研究"], ["panda", "熊猫"], ["fox", "狐狸"], ["cat", "猫咪"], ["robot", "机器人"]] as const;
type Portrait = typeof portraits[number][0];

/**
 * 创建 Agent drawer (spec §6.2): name, avatar, model, 能力范围, 指令. `create` performs the POST and resolves once the new
 * Agent exists; the host then navigates to its editor. Errors stay in the drawer and keep the input.
 */
export function openCreateAgentDrawer(options: {
  catalog(): ModelChoices; modelMessage(): string;
  create(draft: AgentDraft): Promise<void>; onClose(): void;
}): { close(): void; refreshModels(): void } {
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
  const capabilities = el("div", "agent-capability-checks");
  for (const [pack, label] of [["assistant", "问答与协作"], ["coding", "编程任务"], ["exec", "执行任务"]] as const) {
    capabilities.append(check("create-capability-" + pack, label, draft.capabilityPacks.includes(pack), checked => {
      draft.capabilityPacks = checked ? [...draft.capabilityPacks.filter(value => value !== pack), pack] : draft.capabilityPacks.filter(value => value !== pack);
    }));
  }
  const instructions = el("textarea", "instructions-input"); instructions.id = "create-instructions"; instructions.name = "create-instructions"; instructions.rows = 8; instructions.maxLength = 64000;
  instructions.placeholder = "留空使用默认指令";
  instructions.addEventListener("input", () => { draft.instructions = instructions.value; });
  const errors = el("div", "va-create-errors");
  const avatarRow = field("头像", portrait); avatarRow.append(preview);
  form.append(field("名称", name), avatarRow, field("使用的模型", model), manualRow, modelNote,
    el("h3", "", "能力范围"), capabilities, note("能力不等于授权；具体仓库、网络和投递权限仍由会话与宿主控制。"),
    field("指令", instructions, "创建后可继续在编辑页完善 Skill、MCP、知识库和工作目录。"), errors);
  panel.body.append(form);
  let closed = false, busy = false;
  const cancel = button("取消", () => panel.close());
  const submit = button("创建 Agent", () => { void run(); }, "button primary");
  panel.footer.append(cancel, submit);
  async function run() {
    if (closed || busy) return;
    errors.replaceChildren();
    const problem = validateAgentDraft(draft, true);
    if (problem) { errors.append(errorBar({ message: problem })); return; }
    busy = true; panel.setBusy(true);
    try { await options.create(structuredClone(draft)); }
    catch (error) { if (!closed) { const described = describeError(error); errors.replaceChildren(errorBar({ code: described.detail, message: /[㐀-鿿]/u.test((error as { message?: string })?.message ?? "") ? (error as { message: string }).message : described.message })); } }
    finally { busy = false; if (!closed) panel.setBusy(false); }
  }
  return { close() { closed = true; panel.close(); }, refreshModels: paintModels };
}
