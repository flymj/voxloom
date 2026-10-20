import { responseError } from "../core/errors.ts";
import { button, el } from "./dom.ts";

/** emptyState({message,action?,learnMore?}): one sentence + one primary button
 *  (+ optional 「了解更多」 link). Never an empty table head (spec §3). */
export function emptyState(options: { message: string; action?: { label: string; onClick: () => void }; learnMore?: string }): HTMLElement {
  const root = el("div", "vl-empty");
  root.append(el("p", "vl-empty-text", options.message));
  if (options.action) root.append(button(options.action.label, options.action.onClick, "button primary"));
  if (options.learnMore) {
    const link = el("a", "vl-empty-more", "了解更多"); link.setAttribute("href", options.learnMore);
    link.setAttribute("target", "_blank"); link.setAttribute("rel", "noopener noreferrer");
    root.append(link);
  }
  return root;
}

export interface DescribedError { message: string; code: string | null; detail: string }
const FALLBACK = "操作失败，请重试";
const HAS_CJK = /[㐀-鿿]/u;
/** describeError(error): always user-facing Chinese. A code known to
 *  core/errors.ts uses its message; an already-Chinese ApiError message is
 *  kept; anything else (English exceptions, request_failed, network errors)
 *  becomes 「操作失败，请重试」 with the code kept in `detail` (used as tooltip). */
export function describeError(error: unknown): DescribedError {
  const row = (error !== null && typeof error === "object" ? error : {}) as { code?: unknown; status?: unknown; message?: unknown };
  const code = typeof row.code === "string" && row.code ? row.code : null;
  const status = typeof row.status === "number" ? row.status : 400;
  const text = typeof row.message === "string" ? row.message : "";
  if (code && code !== "request_failed") {
    const mapped = responseError(status, { code });
    if (mapped.code !== "request_failed") return { message: mapped.message, code, detail: code };
    if (HAS_CJK.test(text)) return { message: text, code, detail: code };
  }
  return { message: FALLBACK, code, detail: code ?? "request_failed" };
}

/** errorBar({code,message,retry?}): page-level bar (role=alert) at the top of
 *  a page. `code` is only a tooltip; `message` should come from describeError. */
export function errorBar(options: { code?: string | null; message: string; retry?: () => void }): HTMLElement {
  const root = el("div", "vl-bar vl-bar-error");
  root.setAttribute("role", "alert");
  if (options.code) root.title = options.code;
  root.append(el("span", "vl-bar-text", options.message));
  if (options.retry) root.append(button("重试", options.retry, "button small"));
  return root;
}

/** conflictBar({onView,onReload}): revision-conflict bar (spec §3), replaces
 *  the old 「接受最新状态」 button: 「内容已在别处更新 [查看差异] [载入最新]」. */
export function conflictBar(options: { onView: () => void; onReload: () => void }): HTMLElement {
  const root = el("div", "vl-bar vl-bar-warn");
  root.setAttribute("role", "alert");
  root.append(el("span", "vl-bar-text", "内容已在别处更新"), button("查看差异", options.onView, "button small"), button("载入最新", options.onReload, "button small primary"));
  return root;
}

/** toast(kind, message, {retry?}): operation-level notice stacked bottom-right
 *  (host = `.vl-toasts` in document.body, created on demand). Errors stay until
 *  dismissed or retried; other kinds auto-dismiss after 4s. Returns dismiss(). */
export function toast(kind: "ok" | "warn" | "error" | "neutral", message: string, options: { retry?: () => void; host?: HTMLElement; ttlMs?: number } = {}): () => void {
  let host = options.host ?? (document.body.querySelector(".vl-toasts") as HTMLElement | null);
  if (!host) { host = el("div", "vl-toasts"); host.setAttribute("aria-live", "polite"); document.body.append(host); }
  const node = el("div", `vl-toast vl-toast-${kind}`);
  node.setAttribute("role", kind === "error" ? "alert" : "status");
  const dismiss = () => node.remove();
  node.append(el("span", "vl-bar-text", message));
  if (options.retry) { const retry = options.retry; node.append(button("重试", () => { dismiss(); retry(); }, "button small")); }
  node.append(button("×", dismiss, "vl-icon-button"));
  host.append(node);
  const ttl = options.ttlMs ?? (kind === "error" ? 0 : 4000);
  if (ttl > 0) setTimeout(dismiss, ttl);
  return dismiss;
}
