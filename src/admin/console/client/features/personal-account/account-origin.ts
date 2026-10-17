import type { FeatureContext } from "../types.ts";
import { button, el, field, input, note, status } from "../../ui/dom.ts";
import { toast } from "../../ui/index.ts";
import type { AccountInfo } from "../settings/dingtalk-binding.ts";

const ORIGIN_TEXT = { dingtalk: "钉钉自动创建", console: "控制台注册" } as const;
const endpoint = "/api/auth/v1/password";

/**
 * 帐号来源 line of 我的账号, and for a password-less (DingTalk-provisioned) account the optional 「设置密码」 form.
 * The info comes from the DingTalk status read; nothing here is shown before it arrived or when the server is older.
 */
export function createAccountOrigin(ctx: FeatureContext) {
  const node = el("section", "account-origin acct-section"), message = status();
  let disposed = false, working = false, info: AccountInfo | null = null, field_: HTMLInputElement | undefined;
  const owner = ctx.session.user?.userId;
  function current() { return !disposed && ctx.isCurrent() && owner === ctx.session.user?.userId && !ctx.session.operator; }
  function clear() { if (field_) field_.value = ""; field_ = undefined; }
  function render() {
    clear(); node.replaceChildren();
    if (!info) { node.hidden = true; return; }
    node.hidden = false;
    node.append(el("p", "account-origin-line", "帐号来源：" + ORIGIN_TEXT[info.origin]));
    if (info.hasPassword) return;
    const form = el("div", "account-password");
    const password = input("account-set-password", "", "password"); password.autocomplete = "new-password"; field_ = password;
    form.append(el("strong", "", "设置密码（可选）"),
      note("此帐号由钉钉身份自动创建，无需密码即可使用；设置后也可以在控制台用用户名和密码登录。10–256 个字符，设置后只能由平台操作者重置。"),
      field("新密码", password));
    const save = button("设置密码", () => { void submit(password, save); });
    form.append(save, message);
    node.append(form);
  }
  async function submit(password: HTMLInputElement, save: HTMLButtonElement) {
    if (!current() || working) return;
    const value = password.value;
    if (value.length < 10 || value.length > 256) { message.textContent = "密码须为 10–256 个字符。"; return; }
    working = true; save.disabled = true; message.textContent = "正在设置…";
    try {
      await ctx.request(endpoint, { method: "POST", body: { password: value } });
      if (!current()) return;
      info = { ...info!, hasPassword: true }; message.textContent = ""; render(); toast("ok", "密码已设置");
    } catch {
      if (current()) { message.textContent = "设置失败：密码未保存或帐号已有密码，请刷新后重试。"; save.disabled = false; }
    } finally { working = false; password.value = ""; }
  }
  render();
  return {
    node,
    show(next: AccountInfo | null) { if (current() && !working) { info = next; render(); } },
    dispose() { disposed = true; clear(); node.replaceChildren(); },
  };
}
