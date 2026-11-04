import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note } from "../../ui/dom.ts";
import { pageShell, toast } from "../../ui/index.ts";
import { createAccessKeys } from "./access-keys.ts";
import { scrub } from "./metadata.ts";
import { createDingtalkIdentities, type AccountInfo } from "./dingtalk-identities.ts";
import { createAccountOrigin } from "./account-origin.ts";
import { createMyExportsSection } from "../agents/my-exports.ts";

/** 我的账号 (spec §6.6): identity line, 访问 Key and one 钉钉身份 row. Personal integrations (QCA / Exa / Brave) live in 设置. */
export function createPersonalAccountPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page participant-account"), identityPanel = el("section", "account-identity"), message = el("p", "message");
  node.dataset.design = "v2";
  message.setAttribute("role", "status");
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, updatedAt: number | null = null, refreshing = false;
  const shell = pageShell({
    title: "我的账号", subtitle: operator ? "平台模式只显示当前身份。" : "登录、访问 Key 与钉钉身份用来识别你是谁；用户组决定可用的 Agent，a1 / DWS 授权在「个人资源」。",
    ...(operator ? {} : { secondary: { label: "回到任务", onClick: () => { if (current()) ctx.navigate("#tasks"); } }, refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt } }),
  });
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || identity !== ctx.session.user?.userId || operator !== ctx.session.operator || (!operator && !identity)) { dispose(); return false; }
    return true;
  }
  let dingtalk: ReturnType<typeof createDingtalkIdentities> | undefined;
  const origin = createAccountOrigin({ ...ctx, isCurrent: current });
  const panelAvailable = () => current() && !refreshing && !dingtalk?.isBusy();
  const keys = createAccessKeys({ ...ctx, isCurrent: current }, panelAvailable);
  const twinEntry=el("section","acct-section");twinEntry.append(el("h2","","数字分身"),note("在同一页管理 Agent、钉钉连接、群触发与共享能力。"),button("配置数字分身",()=>{if(current())ctx.navigate("#personal/digital-twin");}));
  const bindingBox = el("section", "account-dingtalk acct-section");
  /** The identities section is rebuilt after a leave so an old control can never come back. */
  function mountBinding() {
    if (operator || dingtalk) return;
    dingtalk = createDingtalkIdentities({ ...ctx, isCurrent: current }, () => current() && !refreshing && !keys.isBusy(), (info: AccountInfo | null) => { if (current()) origin.show(info); });
    bindingBox.replaceChildren(dingtalk.node);
  }
  mountBinding();
  node.append(shell.el, message, identityPanel);
  const exportsSection = createMyExportsSection({ ...ctx, isCurrent: current });
  if (!operator) node.append(origin.node, keys.node, bindingBox, twinEntry, exportsSection.node);

  function dispose() {
    if (disposed) return;
    disposed = true; refreshing = false;
    dingtalk?.dispose(); dingtalk = undefined; origin.dispose(); keys.dispose(); exportsSection.dispose(); shell.dispose(); scrub(node);
  }
  function renderIdentity() {
    const user = ctx.session.user, name = operator ? "平台操作者" : user?.displayName || user?.username || "当前账号";
    const avatar = el("span", "avatar", Array.from(name)[0] ?? ""), copy = el("div", "grow"), line = el("p", "account-identity-line");
    line.textContent = operator ? name + " · 平台模式" : [name, user?.username || "", "个人账号"].filter(Boolean).join(" · ");
    if (!operator && identity) line.title = "账号 ID：" + identity;
    copy.append(line);
    if (operator) copy.append(note("平台模式不能管理个人授权，请退出平台模式后使用个人账号登录"));
    else if (identity) {
      const copyId = button("复制账号 ID", () => {
        if (!current()) return;
        void Promise.resolve().then(() => navigator.clipboard.writeText(identity)).then(() => toast("ok", "已复制账号 ID"), () => toast("warn", "无法复制，请手动选择账号 ID：" + identity));
      }, "text-btn");
      copyId.title = "账号 ID：" + identity; copy.append(copyId);
    }
    scrub(identityPanel); identityPanel.replaceChildren(avatar, copy);
  }
  async function refresh() {
    if (!current() || operator || refreshing || keys.isBusy() || dingtalk?.isBusy()) return;
    refreshing = true;
    mountBinding(); renderIdentity();
    try { await Promise.allSettled([keys.refresh(), dingtalk?.refresh(), exportsSection.refresh()]); if (current()) { updatedAt = Date.now(); shell.tick(); } }
    finally { refreshing = false; }
  }
  renderIdentity();
  return {
    node, refresh, dispose, isBusy: () => current() && (refreshing || keys.isBusy() || !!dingtalk?.isBusy()), isDirty: () => false,
    async beforeLeave() {
      if (!current()) return true;
      if (refreshing || keys.isBusy() || dingtalk?.isBusy()) return false;
      await keys.beforeLeave(); dingtalk?.dispose(); dingtalk = undefined; bindingBox.replaceChildren(); return true;
    },
  };
}
