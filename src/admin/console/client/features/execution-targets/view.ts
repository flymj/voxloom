import { button, el, field, input, note, status, tableScroll } from "../../ui/dom.ts";
import { targetDraft, type TargetLogin, type TargetDraft, type TargetRecord } from "./model.ts";

export function endpoint(target: Pick<TargetRecord, "user" | "host" | "port">): string {
  return `${target.user}@${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`;
}
export function loginLabel(target: TargetRecord, login?: TargetLogin): string {
  if (login?.configVersion === target.configVersion) return { connected: "上次免密登录成功", failed: "上次登录失败", timed_out: "上次连接超时" }[login.status];
  if (!target.enabled) return "已停用";
  if (["missing", "invalid"].includes(target.credentialStatus)) return "请配置密钥";
  return "待测试";
}
export function profileList(targets: TargetRecord[], choose: (target: TargetRecord) => void, logins: ReadonlyMap<string, TargetLogin>, disabled = false): HTMLElement {
  const table = el("table", "agents-table fluid targets-table"), head = el("thead"), headings = el("tr"), body = el("tbody");
  for (const label of ["机器名称", "地址", "登录用户", "免密登录"]) { const cell = el("th", "", label); cell.scope = "col"; headings.append(cell); }
  head.append(headings);
  for (const target of targets) {
    const row = el("tr", "targets-row"), name = el("td");
    const pick = button(target.displayName, () => { if (!disabled) choose(target); }, "name-button"); pick.disabled = disabled;
    pick.setAttribute("aria-haspopup", "dialog"); name.append(pick);
    row.addEventListener("click", event => { if (!disabled && !(event.target as HTMLElement).closest("button")) choose(target); });
    const address = target.host.includes(":") ? `[${target.host}]` : target.host;
    const login = logins.get(target.targetId), state = el("td", "", loginLabel(target, login));
    if (login?.configVersion === target.configVersion) state.title = `测试于 ${new Date(login.checkedAt).toLocaleString()}`;
    row.append(name, el("td", "targets-address", target.port === 22 ? address : `${address}:${target.port}`), el("td", "", target.user), state); body.append(row);
  }
  table.append(head, body); return tableScroll(table);
}
export function profileFacts(target: TargetRecord): HTMLElement {
  const box = el("div", "targets-facts");
  box.append(el("h3", "", target.displayName), note(endpoint(target))); return box;
}

/** Imported key text stays in this closure, never in DOM values or drafts. */
export function profileEditor(original: TargetRecord | null, alive: () => boolean, save: () => void, cancel: () => void, test: () => void, remove: () => void) {
  let initial = targetDraft(original), record = original;
  const draft = { ...initial }, controls = new Map<keyof TargetDraft, HTMLInputElement>(), dialog = el("dialog", "confirm-dialog targets-editor"), form = el("form"), fields = el("fieldset", "targets-fields"), message = status(), recovery = el("div", "targets-recovery"), actions = el("div", "dialog-actions");
  const heading = el("h2", "", original ? "配置机器" : "添加机器"); heading.id = "target-editor-heading"; dialog.setAttribute("aria-labelledby", heading.id);
  const previousFocus = document.activeElement as HTMLElement | null; let closed = false;
  let privateKeyValue = "", keyReadVersion = 0, keyReading = false, keyInvalid = false, busy = false, blocked = false;
  const current = () => !closed && alive();
  const changeable = () => current() && !fields.disabled;
  const intro = el("div", "edit-head"); intro.append(heading, note("使用你的 SSH 登录用户和密钥。机器上的操作受该用户自身权限控制。"));
  function textField(key: "displayName" | "host" | "user" | "port", id: string, label: string, maximum: number, hint = "") {
    const control = input("target-" + id, draft[key], key === "port" ? "number" : "text"); control.maxLength = maximum;
    if (key === "host" || key === "user") control.required = true;
    if (key === "port") { control.min = "1"; control.max = "65535"; control.step = "1"; }
    control.addEventListener("input", () => { if (changeable()) draft[key] = control.value; });
    controls.set(key, control);
    return { node: field(label, control, hint), control };
  }
  const name = textField("displayName", "name", "名称（可选）", 120, "留空使用 用户@地址。"), host = textField("host", "host", "机器地址", 253), user = textField("user", "user", "登录用户", 65);
  const identity = el("div", "targets-form-grid"); identity.append(host.node, user.node);
  const privateKey = input("target-private-key", "", "password"), keyFile = input("target-key-file", "", "file");
  const maskedKey = "********", keySource = el("span", "hint targets-key-source");
  const keyImportFailure = "无法导入私钥，请粘贴完整私钥或选择不超过 8 KB 的文本私钥文件。", keyPasteHint = "请粘贴完整私钥，或从文件导入。";
  privateKey.placeholder = "粘贴完整私钥"; privateKey.maxLength = maskedKey.length; privateKey.spellcheck = false;
  privateKey.setAttribute("autocomplete", "off"); privateKey.setAttribute("autocapitalize", "off"); privateKey.setAttribute("data-private", "true");
  privateKey.required = !original;
  keyFile.hidden = true;
  const keyField = field("SSH 私钥", privateKey, original ? "已保存的密钥不显示。留空保留，粘贴或导入则替换。" : "粘贴不带口令的 SSH 私钥。对应公钥需已配置在该机器上。");
  const importKeyButton = button("从文件导入", () => { if (changeable()) keyFile.click(); }, "button small");
  const clearKeyButton = button("清除选择", () => { if (changeable()) clearSecrets(); }, "button small"); clearKeyButton.hidden = true;
  const keyActions = el("div", "targets-key-actions"); keyActions.append(importKeyButton, clearKeyButton, keySource); keyField.append(keyFile, keyActions);
  privateKey.addEventListener("paste", event => {
    event.preventDefault(); if (!changeable()) return; clearSecrets();
    try { acceptKey(event.clipboardData?.getData("text/plain") ?? "", "已粘贴私钥"); } catch { rejectKey(); }
  });
  privateKey.addEventListener("input", event => {
    if (changeable() && ((event as InputEvent).inputType?.startsWith("delete") || privateKey.value === "")) clearSecrets();
    else { privateKey.value = privateKeyValue ? maskedKey : ""; if (changeable()) message.textContent = keyPasteHint; }
  });
  privateKey.addEventListener("drop", event => { event.preventDefault(); });
  keyFile.addEventListener("change", () => { if (changeable()) void readKey(); });
  fields.append(name.node, identity, keyField);
  const options = el("details", "targets-options"); options.append(el("summary", "", "连接选项"), textField("port", "port", "SSH 端口", 5, "默认 22。").node); fields.append(options);
  fields.append(note("首次连接新地址时记录主机密钥，之后密钥变化会拒绝连接。", "hint"));
  const saveButton = button("保存", () => { if (current() && !saveButton.disabled) save(); }, "button primary"), closeButton = button("取消", () => { if (current() && !closeButton.disabled) cancel(); });
  const testButton = button("测试免密登录", () => { if (current() && !testButton.disabled) test(); }), removeButton = button("移除机器", () => { if (current() && !removeButton.disabled) remove(); }, "button danger");
  if (original) actions.append(removeButton, testButton);
  actions.append(closeButton, saveButton); form.append(intro, fields, message, recovery, actions); dialog.append(form);
  form.addEventListener("submit", event => { event.preventDefault(); if (current() && !saveButton.disabled) save(); });
  dialog.addEventListener("cancel", event => { event.preventDefault(); if (current() && !fields.disabled) cancel(); });
  function updateActions() {
    fields.disabled = busy; saveButton.disabled = busy || blocked || keyReading || keyInvalid; closeButton.disabled = busy;
    testButton.disabled = busy || blocked || keyReading || keyInvalid || record?.enabled !== true; removeButton.disabled = busy || blocked;
    clearKeyButton.hidden = !keyReading && !keyInvalid && privateKeyValue === ""; clearKeyButton.disabled = busy; importKeyButton.disabled = busy;
    for (const control of recovery.querySelectorAll<HTMLButtonElement>("button")) control.disabled = busy || control.dataset.unavailable === "true";
  }
  function clearKeyMessage() { if (message.textContent === keyImportFailure || message.textContent === keyPasteHint) message.textContent = ""; }
  function clearSecrets() { keyReadVersion++; privateKeyValue = ""; privateKey.value = ""; keyFile.value = ""; keySource.textContent = ""; keyReading = false; keyInvalid = false; clearKeyMessage(); updateActions(); }
  function acceptKey(value: string, source: string) {
    if (!value.trim() || new TextEncoder().encode(value).byteLength > 8192) throw new Error("key size");
    privateKeyValue = value; privateKey.value = maskedKey; keySource.textContent = source; keyReading = false; keyInvalid = false; clearKeyMessage(); updateActions();
  }
  function rejectKey() {
    privateKeyValue = ""; privateKey.value = ""; keyFile.value = ""; keySource.textContent = ""; keyInvalid = true;
    message.textContent = keyImportFailure; updateActions();
  }
  async function readKey() {
    const version = ++keyReadVersion, file = keyFile.files?.[0]; privateKeyValue = ""; privateKey.value = ""; keyInvalid = false;
    if (!file) { clearSecrets(); return; }
    keyReading = true; keySource.textContent = "正在读取…"; updateActions();
    try {
      if (keyFile.files?.length !== 1 || file.size < 1 || file.size > 8192) throw new Error("key size");
      const value = await file.text();
      if (!current() || version !== keyReadVersion) return;
      acceptKey(value, file.name);
    } catch {
      if (!current() || version !== keyReadVersion) return;
      rejectKey();
    } finally { if (current() && version === keyReadVersion) { keyReading = false; updateActions(); } }
  }
  return {
    node: dialog, message, recovery, saveButton,
    mount(parent: HTMLElement) { parent.append(dialog); dialog.showModal(); (original ? name.control : host.control).focus(); },
    draft: (): TargetDraft => ({ ...draft }), secrets: () => ({ privateKey: privateKeyValue, knownHosts: "" }),
    rebase(value: TargetRecord) {
      const next = targetDraft(value);
      for (const key of controls.keys()) if (draft[key] !== initial[key]) Reflect.set(next, key, draft[key]);
      initial = targetDraft(value); record = value; Object.assign(draft, next);
      for (const [key, control] of controls) control.value = String(draft[key]);
    },
    isDirty: () => current() && (JSON.stringify(draft) !== JSON.stringify(initial) || privateKeyValue !== "" || keyReading),
    setBusy(value: boolean, unavailable = false) { busy = value; blocked = unavailable; updateActions(); },
    clearSecrets,
    dispose() { if (closed) return; closed = true; clearSecrets(); if (dialog.open) dialog.close(); dialog.remove(); if (previousFocus?.isConnected) previousFocus.focus(); },
  };
}
