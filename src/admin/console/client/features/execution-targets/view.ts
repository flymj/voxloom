import { button, check, el, field, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { targetBounds, targetDraft, type TargetDraft, type TargetRecord } from "./model.ts";

export function endpoint(target: Pick<TargetRecord, "user" | "host" | "port">): string {
  return `${target.user}@${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`;
}
export function profileList(targets: TargetRecord[], selected: string, choose: (target: TargetRecord) => void): HTMLElement {
  const table = el("table", "agents-table fluid dense targets-table"), head = el("thead"), headings = el("tr"), body = el("tbody");
  for (const label of ["机器配置 / 版本", "主机 / 账号 / 工作目录", "约束 / 启用", "凭据配置", "只读证明"]) { const cell = el("th", "", label); cell.scope = "col"; headings.append(cell); }
  head.append(headings);
  for (const target of targets) {
    const row = el("tr", target.targetId === selected ? "selected" : ""), name = el("td"), address = el("td"), policy = el("td");
    const pick = button(target.displayName, () => choose(target), "name-button"); pick.setAttribute("aria-pressed", String(target.targetId === selected));
    name.append(pick, el("span", "secondary", `${target.targetId} · v${target.configVersion}`));
    address.append(el("span", "targets-address", endpoint(target)), el("span", "secondary", target.defaultCwd));
    policy.append(el("span", "", target.enforcement), el("span", "secondary", target.retiredAt !== null ? "已退役" : target.enabled ? "配置已启用" : "配置已停用"));
    row.append(name, address, policy, el("td", "targets-fact", target.credentialStatus), el("td", "targets-fact", target.attestationStatus)); body.append(row);
  }
  table.append(head, body); return tableScroll(table);
}
export function profileFacts(target: TargetRecord): HTMLElement {
  const box = el("div", "targets-facts");
  box.append(el("h2", "", target.displayName), note(`${endpoint(target)} · ${target.defaultCwd}`, "targets-address"));
  const facts = el("dl");
  for (const [label, value] of [["配置版本", `v${target.configVersion}`], ["状态", target.retiredAt !== null ? "已退役" : target.enabled ? "配置已启用" : "配置已停用"], ["约束", target.enforcement], ["主机验证", target.hostKeyPolicy], ["凭据状态", target.credentialStatus], ["只读证明", target.attestationStatus], ["路径范围", target.pathScopes.join(" · ") || "未设置（工作目录不是沙箱）"], ["资源限制", `${target.limits.timeoutMs} ms / ${target.limits.maxOutputBytes} B / 并发 ${target.limits.maxConcurrency}`], ["证明有效期", `${target.attestationIntervalDays} 天`]]) facts.append(el("dt", "", label), el("dd", "", value));
  box.append(facts);
  if (target.enforcement === "restricted_ro") box.append(note("restricted_ro 读工具需要当前配置的 fresh 只读证明；路径范围和配置本身不是 OS 权限证明。本版本没有证明通道（也没有 read/collect 工具），因此该目标不会被任何授权选中。", "hint"));
  if (target.hostKeyPolicy === "accept-new") box.append(note("accept-new：首次使用信任（TOFU），不代表已验证主机身份。", "warning"));
  return box;
}

/** Native modal + shared DOM primitives. Only these two DOM controls own the
 * sensitive draft; no autosave, form serialization, preview or local storage. */
export function profileEditor(original: TargetRecord | null, alive: () => boolean, save: () => void, cancel: () => void) {
  const initial = targetDraft(original), dialog = el("dialog", "confirm-dialog targets-editor"), form = el("form"), fields = el("fieldset"), message = status(), recovery = el("div", "targets-recovery"), actions = el("div", "dialog-actions");
  const heading = el("h2", "", original?.retiredAt != null ? "重新创建机器配置" : original ? "编辑机器配置" : "新建机器配置"); heading.id = "target-editor-heading"; dialog.setAttribute("aria-labelledby", heading.id);
  const previousFocus = document.activeElement as HTMLElement | null;
  const draft = { ...initial }; let closed = false;
  const current = () => !closed && alive();
  const changeable = () => current() && !fields.disabled;
  const intro = el("div", "edit-head"); intro.append(heading, note("仅保存配置，不连接 SSH，不执行命令。私钥与 known_hosts 只写入，不会回显。"));
  if (original) intro.append(note(`当前配置 v${original.configVersion}${original.retiredAt !== null ? " · 使用退役版本重新创建；不会恢复原分配" : " · 留空私钥表示保留已有密钥"}`, "hint"));
  const identity = el("div", "targets-form-grid");
  function textField(key: keyof TargetDraft, id: string, label: string, maximum: number, hint = "", numeric = false) {
    const control = input("target-" + id, String(draft[key]), numeric ? "number" : "text"); control.maxLength = maximum;
    if (numeric && key in targetBounds) { control.min = "1"; control.max = String(targetBounds[key as keyof typeof targetBounds]); control.step = "1"; }
    control.addEventListener("input", () => { if (changeable()) (draft as unknown as Record<string, unknown>)[key] = control.value; });
    return { node: field(label, control, hint), control };
  }
  const id = textField("targetId", "id", "配置 ID", 128, "稳定标识；同一主机的不同账号或工作目录应使用不同配置。"); id.control.readOnly = original !== null;
  identity.append(id.node, textField("displayName", "name", "配置名称", 120).node, textField("host", "host", "主机地址", 253, "DNS / IPv4 / 不带方括号的 IPv6；不填 SSH 选项。").node, textField("user", "user", "执行账号", 65).node, textField("port", "port", "SSH 端口", 5, "", true).node, textField("defaultCwd", "cwd", "默认工作目录", 4096, "绝对 POSIX 路径；工作目录不是安全边界。").node);
  fields.append(identity);
  const security = el("div", "targets-form-grid");
  const policy = select("target-policy", [["strict", "严格验证（默认）"], ["accept-new", "accept-new · 首次使用信任（TOFU）"]], draft.hostKeyPolicy);
  const enforcement = select("target-enforcement", [["supervised", "supervised · 受监督执行"], ["restricted_ro", "restricted_ro · 受限只读（本版本无证明通道，无法被授权）"]], draft.enforcement);
  const knownAction = select("target-known-hosts-action", [["keep", original?.retiredAt === null ? "保留已有材料（内容不回显）" : "不写入 known_hosts · 使用指纹"], ["replace", "写入 / 替换 known_hosts"], ["clear", "移除 known_hosts · 仍需验证材料"]], "keep");
  const privateKey = el("textarea"), knownHosts = el("textarea");
  for (const [control, id, max] of [[privateKey, "private-key", 8192], [knownHosts, "known-hosts", 4096]] as const) {
    control.id = "target-" + id; control.maxLength = max; control.rows = 4; control.spellcheck = false;
    control.setAttribute("autocomplete", "off"); control.setAttribute("autocapitalize", "off"); control.setAttribute("data-private", "true");
  }
  const knownField = field("known_hosts（只写入）", knownHosts, "最多 4096 字节。仅支持匹配本配置主机/端口的普通明文主机条目，不支持散列主机名、通配符或证书。"); knownField.hidden = true;
  const tofu = check("target-tofu", "我明确确认此配置使用首次使用信任（TOFU）；第一次见到的密钥不代表已验证主机身份。", false, () => {}); tofu.hidden = draft.hostKeyPolicy !== "accept-new";
  const tofuInput = tofu.querySelector<HTMLInputElement>("input")!;
  policy.addEventListener("change", () => { if (!changeable()) return; draft.hostKeyPolicy = policy.value as TargetDraft["hostKeyPolicy"]; tofu.hidden = policy.value !== "accept-new"; tofuInput.checked = false; });
  enforcement.addEventListener("change", () => { if (changeable()) draft.enforcement = enforcement.value as TargetDraft["enforcement"]; });
  knownAction.addEventListener("change", () => { if (!changeable()) return; draft.knownHostsAction = knownAction.value as TargetDraft["knownHostsAction"]; knownField.hidden = knownAction.value !== "replace"; if (knownField.hidden) knownHosts.value = ""; tofuInput.checked = false; });
  for (const control of [privateKey, knownHosts]) control.addEventListener("input", () => { if (changeable()) tofuInput.checked = false; });
  function multiline(key: "pathScopes" | "hostKeyFingerprints", id: string, label: string, hint: string) {
    const control = el("textarea"); control.id = "target-" + id; control.value = draft[key]; control.rows = 3; control.maxLength = key === "pathScopes" ? 262208 : 1664; control.spellcheck = false;
    control.addEventListener("input", () => { if (changeable()) { draft[key] = control.value; tofuInput.checked = false; } }); return field(label, control, hint);
  }
  security.append(field("主机密钥验证策略", policy, "严格验证需 known_hosts 或 SHA256 指纹；仅指纹配置仍需运行时验证，不代表已连接。"), field("执行约束", enforcement, "supervised 使用执行账号的 OS / 网络权限，不自动授予 root。"), multiline("hostKeyFingerprints", "fingerprints", "主机 SHA256 指纹", "每行一个 OpenSSH SHA256 指纹，最多 32 项。"), multiline("pathScopes", "scopes", "路径范围", "restricted_ro 必填，每行一个绝对路径，最多 64 项。读工具还需要 fresh 只读证明。"));
  fields.append(security, field("私钥（只写入）", privateKey, "新建必填；编辑留空保留，填写即明确轮换。仅支持未加密 PEM / OpenSSH 私钥，最多 8192 字节。"), field("known_hosts 操作", knownAction), knownField, tofu);
  const limits = el("div", "targets-form-grid");
  for (const [key, label] of [["timeoutMs", "超时（毫秒）"], ["maxOutputBytes", "最大输出（字节）"], ["maxConcurrency", "最大并发"], ["attestationIntervalDays", "只读证明有效期（天）"]] as const) limits.append(textField(key, key, label, 10, `1–${targetBounds[key]}`, true).node);
  fields.append(limits, check("target-enabled", "启用此配置（不是连接状态或任务授权）", draft.enabled, value => { if (changeable()) draft.enabled = value; }));
  const saveButton = button("保存配置", () => { if (current() && !saveButton.disabled) save(); }, "button primary"), closeButton = button("关闭编辑", () => { if (current() && !closeButton.disabled) cancel(); });
  actions.append(closeButton, saveButton); form.append(intro, fields, message, recovery, actions); dialog.append(form);
  form.addEventListener("submit", event => { event.preventDefault(); if (current() && !saveButton.disabled) save(); });
  dialog.addEventListener("cancel", event => { event.preventDefault(); if (current() && !fields.disabled) cancel(); });
  const clearSecrets = () => { privateKey.value = ""; knownHosts.value = ""; tofuInput.checked = false; };
  return {
    node: dialog, message, recovery, saveButton,
    mount(host: HTMLElement) { host.append(dialog); dialog.showModal(); (original ? identity.querySelector<HTMLInputElement>("#target-name")! : id.control).focus(); },
    draft: () => ({ ...draft }), secrets: () => ({ privateKey: privateKey.value, knownHosts: knownHosts.value }), tofuConfirmed: () => tofuInput.checked,
    isDirty: () => current() && (JSON.stringify(draft) !== JSON.stringify(initial) || privateKey.value !== "" || knownHosts.value !== ""),
    setBusy(busy: boolean, blocked = false) { fields.disabled = busy; saveButton.disabled = busy || blocked; closeButton.disabled = busy; for (const control of recovery.querySelectorAll<HTMLButtonElement>("button")) control.disabled = busy || control.dataset.unavailable === "true"; },
    clearSecrets,
    dispose() { if (closed) return; closed = true; clearSecrets(); if (dialog.open) dialog.close(); dialog.remove(); if (previousFocus?.isConnected) previousFocus.focus(); },
  };
}
