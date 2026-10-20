import type { FeatureContext } from "../types.ts";
import { responseError } from "../../core/errors.ts";
import { button, el, note, status } from "../../ui/dom.ts";

type Identity = { clientId: string; corpId: string; subjectKind: "staff" | "open"; subjectId: string; displayName: string };
type Binding = { bindingId: string; identity: Identity; createdAt: number; kind: "auto" | "linked" | "legacy" };
type Snapshot = { bindings: Binding[]; robots: string[] };
export type AccountInfo = { origin: "console" | "dingtalk"; hasPassword: boolean };
const root = "/api/auth/v1/dingtalk";
/** The only way to attach an existing account to a DingTalk identity: it starts in the robot's private chat. */
export const LINK_INSTRUCTION = "在钉钉里私聊机器人，发送「关联已有帐号」，按链接用这个帐号的密码登录一次即可关联。";
const KIND_TEXT = { auto: "自动", linked: "已关联", legacy: "已关联" } as const;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid binding response");
  return value as Record<string, unknown>;
}
function text(value: unknown, empty = false): string {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > 2048) throw new Error("Invalid identity field");
  return value;
}
function timestamp(value: unknown): number {
  const result = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Date.parse(value) : NaN;
  if (!Number.isFinite(result)) throw new Error("Invalid binding time");
  return result;
}
function parseBinding(value: unknown): Binding {
  const data = object(value), identity = object(data.identity);
  if (identity.subjectKind !== "staff" && identity.subjectKind !== "open") throw new Error("Invalid identity kind");
  const kind = data.kind === "auto" || data.kind === "linked" ? data.kind : "legacy";
  return {
    bindingId: text(data.bindingId), createdAt: timestamp(data.createdAt), kind,
    identity: { clientId: text(identity.clientId), corpId: text(identity.corpId, true), subjectKind: identity.subjectKind, subjectId: text(identity.subjectId), displayName: text(identity.displayName, true) },
  };
}
function parseSnapshot(value: unknown): Snapshot {
  const data = object(value);
  if (!Array.isArray(data.bindings)) throw new Error("Missing bindings");
  const bindings = data.bindings.map(parseBinding);
  if (new Set(bindings.map(binding => binding.bindingId)).size !== bindings.length) throw new Error("Duplicate binding");
  const robots = Array.isArray(data.robots) ? data.robots.filter((name): name is string => typeof name === "string" && name.trim() !== "").slice(0, 10) : [];
  return { bindings, robots };
}

/**
 * 我的账号 → 钉钉身份: the identities this account answers to. DingTalk-created rows (自动) are never removable here; linked and
 * legacy rows can be released (the server still refuses the last identity of a DingTalk-created account). Linking is not
 * started here: with no identity the section only says how to do it in the robot's private chat.
 */
export function createDingtalkIdentities(ctx: FeatureContext, canAct: () => boolean, onAccount: (info: AccountInfo | null) => void = () => {}) {
  const node = el("section", "account-binding"), message = status();
  node.id = "dingtalk-identities";
  const account = ctx.session.user?.userId;
  let disposed = false, working = false, epoch = 0, snapshot: Snapshot | null = null, feedback = "尚未读取钉钉身份。";

  function dispose() {
    if (disposed) return;
    disposed = true; epoch++; working = false; snapshot = null; feedback = ""; message.textContent = ""; node.replaceChildren();
  }
  function current(ticket?: number): boolean {
    if (disposed) return false;
    if (!ctx.isCurrent() || !account || account !== ctx.session.user?.userId || ctx.session.operator) { dispose(); return false; }
    return ticket === undefined || ticket === epoch;
  }
  function guard(ticket: number) {
    ctx.guard(); if (!current(ticket)) throw new DOMException("钉钉身份区已失效", "AbortError");
  }
  function render() {
    if (disposed) return;
    node.replaceChildren(el("strong", "acct-secret-label", "钉钉身份"));
    message.textContent = feedback;
    if (!snapshot) { node.append(message); return; }
    if (!snapshot.bindings.length) {
      node.append(note(LINK_INSTRUCTION));
      if (snapshot.robots.length) node.append(note("机器人：" + snapshot.robots.join("、")));
      node.append(message);
      return;
    }
    const list = el("ul", "binding-list");
    for (const binding of snapshot.bindings) {
      const item = el("li"), copy = el("div", "grow");
      copy.append(
        el("strong", "", (binding.identity.displayName || "未提供姓名") + " · " + KIND_TEXT[binding.kind]),
        el("small", "", `企业：${binding.identity.corpId || "未提供"} · 连接：${binding.identity.clientId}`),
        el("small", "", "关联于 " + new Date(binding.createdAt).toLocaleString()),
      );
      item.append(copy);
      if (binding.kind !== "auto") {
        const release = button("解除", () => { if (current() && !working && canAct()) void unbind(binding); });
        release.disabled = working; item.append(release);
      }
      list.append(item);
    }
    node.append(list, message);
  }
  async function run(read: boolean, action: (ticket: number) => Promise<void>) {
    if (!current() || working) return;
    working = true; const ticket = ++epoch;
    feedback = read ? "正在读取钉钉身份…" : "正在处理，请等待返回结果…"; render();
    try { await action(ticket); }
    catch (error) {
      if (!current(ticket)) return;
      const fields = error !== null && typeof error === "object" ? Object.getOwnPropertyDescriptors(error) : {};
      const code: unknown = fields.code?.value, httpStatus: unknown = fields.status?.value;
      const known = typeof code === "string" && typeof httpStatus === "number"
        && ["BINDING_NOT_FOUND", "BINDING_OPERATION_FAILED", "last_identity"].includes(code);
      // Only local allowlisted text is displayed; never echo an error body or identity.
      if (read) { snapshot = null; feedback = "钉钉身份读取失败，请稍后重新读取。"; }
      else feedback = known ? responseError(httpStatus as number, { code }).message : "操作结果未确认，请刷新后核对；不会自动重发。";
    } finally {
      if (current(ticket)) { working = false; render(); }
    }
  }
  async function refresh() {
    await run(true, async ticket => {
      guard(ticket); const result = await ctx.request(root); guard(ticket);
      snapshot = parseSnapshot(result); feedback = "";
      const data = object(result);
      onAccount(data.accountOrigin === "dingtalk" || data.accountOrigin === "console"
        ? { origin: data.accountOrigin, hasPassword: data.hasPassword !== false } : null);
    });
  }
  async function unbind(binding: Binding) {
    if (!snapshot?.bindings.includes(binding)) return;
    await run(false, async ticket => {
      guard(ticket);
      const answer = await ctx.dialogs.ask("解除钉钉身份", `解除 ${binding.identity.displayName || "该身份"}（企业 ${binding.identity.corpId || "未提供"}）？解除后这个钉钉身份在机器人私聊里将不再对应本帐号；不会登出 a1/DWS，也不会更改 Agent 执行权限。`, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel");
      guard(ticket);
      if (answer !== "yes") { feedback = "已取消，未解除。"; return; }
      await ctx.request(root + "/bindings/" + encodeURIComponent(binding.bindingId), { method: "DELETE" }); guard(ticket);
      snapshot = { ...snapshot!, bindings: snapshot!.bindings.filter(item => item.bindingId !== binding.bindingId) };
      feedback = "已解除。";
    });
  }
  render();
  return { node, refresh, isBusy: () => working, dispose };
}
