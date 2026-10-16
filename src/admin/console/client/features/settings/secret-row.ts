import { button, el } from "../../ui/dom.ts";
import { relativeTime } from "../../ui/time.ts";

/** Safe view of one write-only credential (spec 2026-10-16 §5.3). `last4` and `updatedAt` appear only when the API exposes them. */
export interface SecretState { configured: boolean; last4?: string | undefined; updatedAt?: number | undefined }

/** Reads `<key>Configured` and, when the API provides them, `<key>Last4` / `<key>UpdatedAt`. Never reads a value. */
export function secretState(data: Record<string, unknown>, key: string): SecretState {
  const last4 = data[key + "Last4"], updatedAt = data[key + "UpdatedAt"];
  return {
    configured: data[key + "Configured"] === true,
    ...(typeof last4 === "string" && /^[A-Za-z0-9_-]{4}$/u.test(last4) ? { last4 } : {}),
    ...(typeof updatedAt === "number" && Number.isFinite(updatedAt) ? { updatedAt } : {}),
  };
}

/** 「已配置 · 末4位 · 更新时间」 when exposed, else 「已配置」 / 「未配置」. */
export function secretText(state: SecretState): string {
  if (!state.configured) return "未配置";
  return ["已配置", ...(state.last4 ? ["末 4 位 " + state.last4] : []), ...(state.updatedAt !== undefined ? ["更新于 " + relativeTime(state.updatedAt)] : [])].join(" · ");
}

/** One line per credential: label, status text and the buttons that make sense for it.
 *  Unconfigured shows only [配置]; configured shows [轮换][清除]. */
export function secretRow(options: { key: string; label: string; state: SecretState; disabled?: boolean; detail?: string; setLabel?: string; clearLabel?: string; onSet(): void; onClear(): void }): HTMLElement {
  const row = el("div", "acct-secret-row"); row.dataset.secretRow = options.key;
  const text = el("span", "acct-secret-text", secretText(options.state) + (options.state.configured && options.detail ? " · " + options.detail : "")); text.dataset.secretStatus = options.key;
  const actions = el("span", "acct-secret-actions");
  const set = button(options.state.configured ? options.setLabel ?? "轮换" : "配置", options.onSet, "button"); set.dataset.secretAction = "set"; set.disabled = options.disabled === true;
  actions.append(set);
  if (options.state.configured) { const clear = button(options.clearLabel ?? "清除", options.onClear, "button"); clear.dataset.secretAction = "clear"; clear.disabled = options.disabled === true; actions.append(clear); }
  row.append(el("strong", "acct-secret-label", options.label), text, actions);
  return row;
}
