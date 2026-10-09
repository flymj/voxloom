import { el } from "../../ui/dom.ts";
import { confirmText, describeChange, fieldLabel, formatValue, keyLabel, definitionFields, type ChangeItem } from "./model.ts";

const tier = (item: ChangeItem): HTMLElement => {
  const badge = el("span", item.tier === "confirm" ? "tag assistant-tier confirm" : "tag scope assistant-tier", item.tier === "confirm" ? "需要确认" : "直接生效");
  return badge;
};
function changeBody(item: ChangeItem): HTMLElement {
  const change = describeChange(item), body = el("div", "assistant-change");
  switch (change.kind) {
    case "inline": {
      body.append(el("span", "assistant-before", change.before), el("span", "assistant-arrow", " → "), el("span", "assistant-after", change.after));
      break;
    }
    case "lines": {
      const pre = el("div", "assistant-diff"); pre.setAttribute("role", "group"); pre.setAttribute("aria-label", "逐行差异");
      for (const line of change.lines) {
        if (line.kind === "same") continue;
        pre.append(el("div", "assistant-line " + line.kind, (line.kind === "add" ? "+ " : "- ") + line.text));
      }
      if (pre.children.length === 0) pre.append(el("div", "assistant-line", "（无文字变化）"));
      body.append(pre);
      break;
    }
    case "elements": {
      for (const name of change.added) body.append(el("div", "assistant-line add", "+ " + name));
      for (const name of change.removed) body.append(el("div", "assistant-line del", "- " + name));
      break;
    }
    case "keys": {
      for (const entry of change.changes) body.append(el("div", "assistant-line", `${entry.key}：${entry.before} → ${entry.after}`));
      break;
    }
  }
  return body;
}
/** Set items read better as one phrase than as `null -> x`. */
function setBody(item: ChangeItem): HTMLElement | null {
  const set = /^[A-Za-z]+([+\-~]):(.*)$/.exec(item.key);
  if (!set) return null;
  const body = el("div", "assistant-change");
  if (set[1] === "+") body.append(el("div", "assistant-line add", "+ 新增 " + set[2]));
  else if (set[1] === "-") body.append(el("div", "assistant-line del", "- 移除 " + set[2]));
  else body.append(el("div", "assistant-line", `变更 ${set[2]}：${formatValue(item.before)} → ${formatValue(item.after)}`));
  return body;
}

export interface ItemListOptions { idPrefix: string; checked: ReadonlySet<string>; toggle(key: string, value: boolean): void; disabled?: boolean }
/** One row per item: Chinese label, before -> after, tier badge, and (confirm tier) a checkbox whose text the client generates. */
export function renderItems(items: readonly ChangeItem[], options: ItemListOptions): HTMLElement {
  const list = el("ul", "assistant-items");
  items.forEach((item, index) => {
    const row = el("li", "assistant-item"), head = el("div", "assistant-item-head");
    head.append(el("strong", "", keyLabel(item.key)), tier(item));
    row.append(head, setBody(item) ?? changeBody(item));
    if (item.tier === "confirm") {
      const text = confirmText(item), label = el("label", "check-row"), box = el("input"); box.type = "checkbox"; box.id = `${options.idPrefix}-confirm-${index}`; box.name = box.id;
      box.checked = options.checked.has(item.key); box.disabled = options.disabled === true; box.setAttribute("aria-label", text); box.dataset.key = item.key;
      box.addEventListener("change", () => options.toggle(item.key, box.checked));
      label.append(box, el("span", "", text)); row.append(label);
    }
    list.append(row);
  });
  return list;
}
export function renderSkipped(skipped: readonly string[]): HTMLElement | null {
  if (skipped.length === 0) return null;
  const box = el("div", "assistant-skipped"); box.append(el("strong", "", "未包含的字段"));
  const list = el("ul");
  for (const field of skipped) list.append(el("li", "", `${fieldLabel(field)}：需在 Agent 编辑器中修改`));
  box.append(list);
  return box;
}
/** Read-only definition of one revision as a properties list. */
export function renderDefinition(definition: Record<string, unknown>): HTMLElement {
  const list = el("dl", "properties wide");
  for (const field of definitionFields) {
    if (!Object.hasOwn(definition, field)) continue;
    const value = definition[field];
    list.append(el("dt", "", fieldLabel(field)));
    if (field === "limits" && value !== null && typeof value === "object") {
      const dd = el("dd");
      for (const [name, amount] of Object.entries(value as Record<string, unknown>)) dd.append(el("div", "", `${keyLabel("limits." + name)}：${formatValue(amount, "limits")}`));
      list.append(dd);
    } else if (field === "serviceProfile" && value !== null && typeof value === "object") {
      const dd = el("dd"), profile = value as Record<string, unknown>;
      for (const name of ["specialty", "tagline", "intro", "example"]) if (typeof profile[name] === "string" && profile[name] !== "") dd.append(el("div", "", String(profile[name])));
      if (!dd.children.length) dd.textContent = "（空）";
      list.append(dd);
    } else {
      const dd = el("dd", field === "instructions" ? "assistant-pre" : "", field === "enabled" ? (value ? "已启用" : "已停用") : formatValue(value, field));
      list.append(dd);
    }
  }
  return list;
}
