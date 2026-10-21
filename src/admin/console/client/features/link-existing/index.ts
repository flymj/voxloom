import { button, el, field, input, note, status } from "../../ui/dom.ts";

/** R4 / spec 5.6: `#account/link?lid=<link id>` is where the one-time `link_existing` link lands. */
const HASH = /^#account\/link\?lid=([0-9a-fA-F-]{36})$/u;
export const LINK_EXISTING_BANNER = "用你已有帐号的密码登录，即可把当前钉钉身份关联到它";

export function linkExistingIdOf(hash: string): string | null {
  const match = HASH.exec(hash);
  return match === null ? null : match[1]!.toLowerCase();
}

export interface LinkExistingDeps {
  fetch: (path: string, init: RequestInit) => Promise<Response>;
  /** Leaves the page once the identity is linked (the Console reloads with the password account's session). */
  navigate: (url: string) => void;
}

async function errorText(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json() as { code?: unknown; message?: unknown };
    // The 409 text is a fixed Chinese sentence from the server; every other failure keeps the generic wording below.
    if (response.status === 409 && typeof body.message === "string" && body.message !== "") return body.message;
  } catch { /* the generic text below */ }
  return fallback;
}

/** The login form with the banner; on a successful password login it asks the server to move the DingTalk identity to that account. */
export function mountLinkExisting(root: HTMLElement, linkId: string, deps: LinkExistingDeps): { dispose(): void } {
  let disposed = false, busy = false, loginAttempted = false;
  root.replaceChildren();
  const screen = el("section", "auth-screen"), panel = el("div", "auth-panel panel");
  const form = el("form"); form.id = "auth-form";
  const fields = el("fieldset");
  const username = input("auth-username", ""); username.autocomplete = "username"; username.required = true;
  const password = input("auth-password", "", "password"); password.required = true; password.autocomplete = "current-password";
  const submit = el("button", "button primary", "登录并关联"); submit.type = "submit";
  const message = status(); message.hidden = true;
  fields.append(field("用户名", username), field("密码", password), submit);
  form.append(fields);
  const show = (text: string) => { message.textContent = text; message.hidden = text === ""; };
  const showLinked = (name: string) => {
    if (disposed) return;
    panel.replaceChildren(el("div", "brand", "VoxLoom"), el("h1", "", "已绑定"),
      note(`你的钉钉身份已绑定到帐号「${name}」，无需重复操作。已有任务和数据均已保留。`),
      button("进入管理台", () => { if (!disposed) deps.navigate("/?via=link#home"); }));
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (disposed || busy) return;
    const values = { username: username.value.trim(), password: password.value };
    password.value = "";
    if (values.username === "" || values.password === "") { show("请填写用户名和密码。"); return; }
    busy = true; loginAttempted = true; fields.disabled = true; show("正在确认登录…");
    void (async () => {
      try {
        const login = await deps.fetch("/api/auth/v1/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(values) });
        if (!login.ok) { show("用户名或密码不正确。"); return; }
        const accountId = ((await login.json()) as { user?: { userId?: unknown } }).user?.userId;
        if (typeof accountId !== "string" || accountId === "") { show("无法确认登录身份，请重试。"); return; }
        const linked = await deps.fetch("/api/auth/v1/dingtalk/link-existing", { method: "POST",
          headers: { "content-type": "application/json", "x-voxloom-account-id": accountId }, body: JSON.stringify({ linkId }) });
        if (!linked.ok) { show(await errorText(linked, "链接已失效，请回钉钉重新发送「关联已有帐号」。")); return; }
        const result = await linked.json() as { alreadyLinked?: boolean; username?: string };
        if (result.alreadyLinked === true && typeof result.username === "string") { showLinked(result.username); return; }
        show("已关联。正在进入管理台…");
        if (!disposed) deps.navigate("/?via=link#home");
      } catch {
        show("暂时无法完成，请稍后重试。");
      } finally {
        if (!disposed) { busy = false; fields.disabled = false; }
      }
    })();
  });
  panel.append(el("div", "brand", "VoxLoom"), el("h1", "", "关联已有帐号"), note(LINK_EXISTING_BANNER), form,
    button("没有已有帐号，直接使用", () => { if (!disposed && !busy) deps.navigate("/?via=link#home"); }), message);
  screen.append(panel); root.append(screen);
  void (async () => {
    try {
      const response = await deps.fetch(`/api/auth/v1/dingtalk/link-existing?linkId=${encodeURIComponent(linkId)}`, { method: "GET" });
      if (!response.ok || disposed || loginAttempted) return;
      const result = await response.json() as { linked?: boolean; username?: string };
      if (!disposed && !loginAttempted && result.linked === true && typeof result.username === "string") showLinked(result.username);
    } catch { /* An expired browser session still gets the password form. */ }
  })();
  return { dispose() { disposed = true; } };
}
