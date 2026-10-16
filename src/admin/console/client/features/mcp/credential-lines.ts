import { button, el } from "../../ui/dom.ts";
import { fmtDate, type CredentialPart, type McpServer } from "./model.ts";

export type CredentialPartRef = { kind: "bearer" } | { kind: "header"; name: string } | { kind: "oauth" };
export interface CredentialActions { rotate(part: CredentialPartRef): void; clear(part: CredentialPartRef): void }

const detailText = (part: { last4: string | null; updatedAt: number | null }): string[] =>
  [part.last4 ? "…" + part.last4 : "", part.updatedAt !== null ? fmtDate(part.updatedAt) + " 更新" : ""].filter(Boolean);

function line(ref: string, text: string, actions: HTMLElement[]): HTMLElement {
  const row = el("div", "vm-cred-line"); row.dataset.part = ref;
  row.append(el("span", "vm-cred-text", text), ...actions);
  return row;
}
const small = (label: string, onClick: () => void): HTMLButtonElement => button(label, onClick, "button small");

/** §5.3 credential display: «Bearer · 已配置 · …k3x9 · 10-16 更新 [轮换][清除]». Never carries a value. */
export function credentialLines(s: McpServer, actions: CredentialActions | null): HTMLElement {
  const root = el("div", "vm-cred");
  const add = (ref: string, label: string, part: CredentialPart | null, partRef: CredentialPartRef, noun = "已配置") => {
    const done = part?.configured === true;
    const text = [label, done ? noun : "缺失", ...(done ? detailText(part!) : [])].join(" · ");
    root.append(line(ref, text, actions ? done ? [small("轮换", () => actions.rotate(partRef)), small("清除", () => actions.clear(partRef))] : [small("配置", () => actions.rotate(partRef))] : []));
  };
  if (s.auth.kind === "none") root.append(line("none", "无需认证", []));
  if (s.auth.kind === "bearer") add("bearer", "Bearer", s.credential.bearer, { kind: "bearer" });
  if (s.auth.kind === "oauth") {
    const o = s.credential.oauth, done = o?.configured === true;
    root.append(line("oauth", ["OAuth", done ? "已授权" : "未授权", ...(done && o!.updatedAt !== null ? [fmtDate(o!.updatedAt) + " 更新"] : [])].join(" · "),
      actions ? [small(done ? "重新授权" : "开始授权", () => actions.rotate({ kind: "oauth" }))] : []));
  }
  if (s.auth.kind === "bearer" || s.auth.kind === "headers") {
    const names = s.secretHeaderNames.length ? s.secretHeaderNames : s.credential.headers.map(h => h.name);
    for (const name of names) add("header:" + name, name, s.credential.headers.find(h => h.name === name) ?? null, { kind: "header", name });
    if (s.auth.kind === "headers" && names.length === 0) root.append(line("headers-none", "密钥请求头 · 未配置", actions ? [small("配置", () => actions.rotate({ kind: "header", name: "" }))] : []));
  }
  return root;
}
