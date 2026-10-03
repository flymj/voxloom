import type { FeatureContext } from "../types.ts";
import { responseError } from "../../core/errors.ts";
import { button, el, note, sectionHeading, status } from "../../ui/dom.ts";

type Identity = { clientId: string; corpId: string; subjectKind: "staff" | "open"; subjectId: string; displayName: string };
type Binding = { bindingId: string; identity: Identity; createdAt: number };
type Challenge = { challengeId: string; createdAt: number; expiresAt: number; status: "waiting" | "observed" | "confirmed" | "cancelled" | "expired"; identity: Identity | null; bindingId: string | null };
type Snapshot = { challenge: Challenge | null; bindings: Binding[] };
const root = "/api/auth/v1/dingtalk";
const scope = "仅建立身份关联，不代表 a1/DWS 已授权，也不会开启 Agent 执行权限。";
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
  if (!Number.isFinite(result) || !Number.isFinite(new Date(result).getTime())) throw new Error("Invalid binding time");
  return result;
}
function parseIdentity(value: unknown): Identity {
  const data = object(value);
  if (data.subjectKind !== "staff" && data.subjectKind !== "open") throw new Error("Invalid identity kind");
  return { clientId: text(data.clientId), corpId: text(data.corpId, true), subjectKind: data.subjectKind, subjectId: text(data.subjectId), displayName: text(data.displayName, true) };
}
function parseBinding(value: unknown): Binding {
  const data = object(value);
  return { bindingId: text(data.bindingId), identity: parseIdentity(data.identity), createdAt: timestamp(data.createdAt) };
}
function parseChallenge(value: unknown): Challenge {
  const data = object(value), state = data.status;
  if (state !== "waiting" && state !== "observed" && state !== "confirmed" && state !== "cancelled" && state !== "expired") throw new Error("Invalid challenge state");
  const identity = data.identity === null ? null : parseIdentity(data.identity);
  if (state === "observed" && !identity) throw new Error("Missing observed identity");
  const createdAt = timestamp(data.createdAt), expiresAt = timestamp(data.expiresAt);
  if (expiresAt <= createdAt) throw new Error("Invalid challenge expiry");
  return { challengeId: text(data.challengeId), createdAt, expiresAt, status: state, identity, bindingId: data.bindingId === null ? null : text(data.bindingId) };
}
function parseSnapshot(value: unknown): Snapshot {
  const data = object(value);
  if (!Array.isArray(data.bindings)) throw new Error("Missing bindings");
  const bindings = data.bindings.map(parseBinding);
  if (new Set(bindings.map(binding => binding.bindingId)).size !== bindings.length) throw new Error("Duplicate binding");
  return { challenge: data.challenge === null ? null : parseChallenge(data.challenge), bindings };
}
function identityText(identity: Identity): string {
  return `${identity.displayName || "未提供姓名"} · 组织：${identity.corpId || "未提供组织（按应用区分）"} · 应用：${identity.clientId} · ID 种类：${identity.subjectKind} · ID：${identity.subjectId}`;
}
function sameIdentity(a: Identity, b: Identity): boolean {
  return a.clientId === b.clientId && a.corpId === b.corpId && a.subjectKind === b.subjectKind && a.subjectId === b.subjectId;
}
const active = (challenge: Challenge) => (challenge.status === "waiting" || challenge.status === "observed") && challenge.expiresAt > Date.now();

/** An independent, account-scoped panel; never owns the API-key form's drafts. */
export function createDingtalkBinding(ctx: FeatureContext, canAct: () => boolean) {
  const node = el("section", "panel"), message = status(), commandSlot = el("div");
  node.id = "dingtalk-binding";
  const account = ctx.session.user?.userId;
  let disposed = false, working = false, epoch = 0, viewEpoch = 0;
  let snapshot: Snapshot | null = null, feedback = "尚未读取绑定状态。";
  let commandNode: HTMLElement | undefined;

  function clearCommand() {
    // Scrub the detached node too: old DOM references must not retain the code.
    if (commandNode) commandNode.textContent = "";
    commandNode = undefined; commandSlot.replaceChildren();
  }
  function dispose() {
    if (disposed) return;
    disposed = true; epoch++; viewEpoch++; working = false; clearCommand(); snapshot = null; feedback = "";
    message.textContent = ""; node.replaceChildren();
  }
  function current(ticket?: number): boolean {
    if (disposed) return false;
    if (!ctx.isCurrent() || !account || account !== ctx.session.user?.userId || ctx.session.operator) { dispose(); return false; }
    return ticket === undefined || ticket === epoch;
  }
  function guard(ticket: number) {
    ctx.guard(); if (!current(ticket)) throw new DOMException("绑定面板已失效", "AbortError");
  }
  function control(label: string, action: () => void, enabled = true, primary = false) {
    const view = viewEpoch;
    const result = button(label, () => {
      if (!current() || view !== viewEpoch || working || !canAct() || !enabled) return;
      action();
    }, primary ? "button primary" : "button");
    result.disabled = working || !enabled; return result;
  }
  function render() {
    clearCommand(); viewEpoch++;
    const title = el("div", "panel-title"), body = el("div", "detail-body"); title.append(el("h2", "", "钉钉身份绑定"));
    message.textContent = feedback;
    body.append(note(scope), note("生成短时绑定码 → 复制完整指令，私聊已接入的钉钉机器人 → 重新读取并核对真实身份 → 本人确认绑定。"), message);
    node.replaceChildren(title, body);
    if (snapshot) {
      if (!snapshot.bindings.length) body.append(note("尚未绑定钉钉身份。"));
      else {
        body.append(sectionHeading("已绑定的钉钉身份"));
        for (const binding of snapshot.bindings) {
          const row = el("div");
          row.append(note(identityText(binding.identity)), note("绑定时间：" + new Date(binding.createdAt).toLocaleString()), control("解绑", () => { void unbind(binding); })); body.append(row);
        }
      }
      const challenge = snapshot.challenge;
      if (challenge) {
        const expired = challenge.status === "expired" || ((challenge.status === "waiting" || challenge.status === "observed") && !active(challenge));
        const label = expired ? "本次绑定已过期，请重新生成绑定码。" : ({ waiting: "等待机器人收到私聊指令，尚未观察到钉钉身份。", observed: "已观察到钉钉身份，待本人确认。", confirmed: "本次绑定已确认。", cancelled: "本次绑定已取消。", expired: "本次绑定已过期。" } as const)[challenge.status];
        body.append(sectionHeading("本次绑定"), note(label), note("截止时间：" + new Date(challenge.expiresAt).toLocaleString() + "（绑定码有效 10 分钟）"));
        if (challenge.status === "observed" && challenge.identity) body.append(note("请核对：" + identityText(challenge.identity)));
        if (active(challenge)) {
          const actions = el("div", "table-toolbar");
          if (challenge.status === "observed") actions.append(control("确认绑定", () => { void confirmBinding(challenge); }, true, true));
          actions.append(control("取消本次绑定", () => { void cancel(challenge); })); body.append(actions);
        }
      }
    }
    body.append(commandSlot);
    const tools = el("div", "table-toolbar");
    tools.append(control("生成绑定码", () => { void generate(); }, snapshot !== null, true), control("重新读取绑定状态", () => { void refresh(); }));
    body.append(tools, note("完整指令仅生成成功时显示一次；重新读取或离开后不再回显。请勿发到群聊。需要新指令时重新生成，频繁生成可能受限。"));
  }
  async function run(kind: "read" | "write", action: (ticket: number) => Promise<string | void>) {
    if (!current() || working) return;
    working = true; const ticket = ++epoch;
    feedback = kind === "read" ? "正在读取绑定状态…" : "正在处理，请等待返回结果…"; render();
    let command: string | void = undefined;
    try { command = await action(ticket); }
    catch (error) {
      if (!current(ticket)) return;
      snapshot = null;
      const fields = error !== null && typeof error === "object" ? Object.getOwnPropertyDescriptors(error) : {};
      const code: unknown = fields.code?.value, httpStatus: unknown = fields.status?.value;
      const known = typeof code === "string" && typeof httpStatus === "number"
        && ["CHALLENGE_NOT_FOUND", "CHALLENGE_UNAVAILABLE", "BINDING_NOT_FOUND", "BINDING_CONFLICT", "ISSUE_RATE_LIMITED", "BINDING_OPERATION_FAILED"].includes(code);
      // Only local allowlisted text is displayed; never echo an error body or identity.
      feedback = kind === "read" ? "绑定状态读取失败，无法确认是否已绑定。请重新读取绑定状态。" : known
        ? responseError(httpStatus as number, { code }).message + " 请重新读取绑定状态；不会自动重发。"
        : "操作结果未确认，请重新读取绑定状态并核对；不会自动重发。";
    } finally {
      if (current(ticket)) {
        working = false; render();
        if (command) {
          commandNode = el("pre", "mono", command);
          commandSlot.append(note("选中并复制以下完整指令，仅私聊已接入的钉钉机器人："), commandNode);
        }
      }
      command = undefined;
    }
  }
  async function refresh() {
    await run("read", async ticket => {
      guard(ticket); const result = await ctx.request(root); guard(ticket);
      snapshot = parseSnapshot(result); feedback = "";
    });
  }
  async function generate() {
    if (!snapshot) return;
    await run("write", async ticket => {
      guard(ticket); const result = object(await ctx.request(root + "/challenges", { method: "POST", body: {} })); guard(ticket);
      const challenge = parseChallenge(result.challenge);
      if (challenge.status !== "waiting" || !active(challenge) || typeof result.code !== "string" || !/^vlb_[A-Za-z0-9_-]{22}$/u.test(result.code) || result.command !== "绑定 " + result.code) throw new Error("Invalid issued command");
      snapshot = { challenge, bindings: snapshot!.bindings }; feedback = "绑定码已生成，本次绑定尚未确认。";
      return result.command as string;
    });
  }
  async function ask(ticket: number, title: string, impact: string) {
    guard(ticket);
    const answer = await ctx.dialogs.ask(title, impact, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel");
    guard(ticket); return answer === "yes";
  }
  async function confirmBinding(challenge: Challenge) {
    if (!snapshot || snapshot.challenge !== challenge || challenge.status !== "observed" || !challenge.identity) return;
    if (!active(challenge)) { feedback = "本次绑定已过期，请重新读取绑定状态。"; render(); return; }
    const identity = challenge.identity;
    await run("write", async ticket => {
      if (!await ask(ticket, "确认钉钉身份绑定", `确认这是本人钉钉身份，并关联到当前帐号？${identityText(identity)}。${scope}`)) { feedback = "已取消确认，未提交绑定。"; return; }
      if (!active(challenge)) { feedback = "本次绑定已过期，请重新读取绑定状态。"; return; }
      guard(ticket);
      const result = await ctx.request(root + "/challenges/" + encodeURIComponent(challenge.challengeId) + "/confirm", { method: "POST", body: {} }); guard(ticket);
      const binding = parseBinding(object(result).binding);
      if (!sameIdentity(identity, binding.identity)) throw new Error("Binding identity changed");
      snapshot = { challenge: { ...challenge, status: "confirmed", bindingId: binding.bindingId }, bindings: [...snapshot!.bindings.filter(item => item.bindingId !== binding.bindingId), binding] };
      feedback = "身份关联已确认。";
    });
  }
  async function cancel(challenge: Challenge) {
    if (!snapshot || snapshot.challenge !== challenge || !active(challenge)) { if (current()) render(); return; }
    await run("write", async ticket => {
      guard(ticket); await ctx.request(root + "/challenges/" + encodeURIComponent(challenge.challengeId) + "/cancel", { method: "POST", body: {} }); guard(ticket);
      snapshot = { challenge: { ...challenge, status: "cancelled" }, bindings: snapshot!.bindings }; feedback = "本次绑定已取消。";
    });
  }
  async function unbind(binding: Binding) {
    if (!snapshot?.bindings.includes(binding)) return;
    await run("write", async ticket => {
      if (!await ask(ticket, "确认解绑钉钉身份", `解绑 ${identityText(binding.identity)}？仅删除身份映射，不会登出 a1/DWS，也不会更改 Agent 执行权限。`)) { feedback = "已取消解绑，未删除身份映射。"; return; }
      guard(ticket); await ctx.request(root + "/bindings/" + encodeURIComponent(binding.bindingId), { method: "DELETE" }); guard(ticket);
      const challenge = snapshot!.challenge;
      const cancelled = challenge !== null && (challenge.bindingId === binding.bindingId || (challenge.identity !== null && sameIdentity(challenge.identity, binding.identity)));
      snapshot = { challenge: cancelled ? { ...challenge, status: "cancelled", bindingId: null } : challenge, bindings: snapshot!.bindings.filter(item => item.bindingId !== binding.bindingId) };
      feedback = "解绑完成，已删除身份映射。";
    });
  }
  render();
  return { node, refresh, clearCommand, isBusy: () => working, dispose };
}
