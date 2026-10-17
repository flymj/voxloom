import { AccountError, LoginLinkReplayedError, type AccountStore, type LoginLinkIdentity } from "./store.ts";
import type { AccountHttp } from "./http.ts";
import type { PersonalAuthSessionView } from "./personal-tools/http-contract.ts";

/**
 * R4 `GET /login/link/:token` (spec 5.5): the landing of a one-time login link a DingTalk staff member received in a private chat.
 * Public (the token is the credential), same-origin only (no CORS headers), never cached, never leaks a referrer. The token lives
 * in the URL and in the DM card only; nothing here logs it, and a failure says nothing about why (unknown, expired and used links
 * look alike to the visitor).
 */
export const LOGIN_LINK_PATH = /^\/login\/link\/([A-Za-z0-9_-]{1,128})$/u;
export const LOGIN_LINK_INVALID_TEXT = "链接无效、已过期或已被使用";
export const LOGIN_LINK_REPLAY_DM = "有人尝试重复使用你的管理台登录链接，如果不是你本人操作，请联系管理员。";
const CONNECT_PROVIDERS = new Set(["a1", "github", "dws"]);

export interface LoginLinkRoutePorts {
  store: AccountStore;
  auth: AccountHttp;
  /** Starts the work-account connection of `connect:<provider>`: the Console's "connect" action, run for the signed-in link owner. */
  authorize?: (userId: string, provider: string) => Promise<PersonalAuthSessionView>;
  /** A second use of a link: tell the person it was issued to (a DM). Never throws into the response. */
  onReplay?: (event: { userId: string; linkId: string; identity: LoginLinkIdentity }) => void;
  /** The caller's address for the used_* record. Informational only. */
  clientIp?: (request: Request) => string | null;
}

const HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
} as const;

const escapeHtml = (value: string): string => value.replace(/[&<>"']/gu, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(status: number, title: string, body: string, extra: Record<string, string | string[]> = {}): Response {
  const headers = new Headers({ ...HEADERS, "content-type": "text/html; charset=utf-8" });
  for (const [name, value] of Object.entries(extra)) for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
  return new Response(html, { status, headers });
}

function redirect(location: string, cookie: string): Response {
  const headers = new Headers({ ...HEADERS, location });
  headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

const invalid = (status = 401): Response => page(status, LOGIN_LINK_INVALID_TEXT, "<p>请回到钉钉，向机器人重新发送「登录」获取新的链接。</p>");

function devicePage(provider: string, step: Extract<NonNullable<PersonalAuthSessionView["step"]>, { kind: "github_device" | "dws_device" }>, cookie: string): Response {
  const url = step.kind === "dws_device" ? step.verificationCompleteUrl : step.verificationUrl;
  const body = `<p>在授权页面输入验证码</p><p><strong>${escapeHtml(step.userCode)}</strong></p>`
    + `<p><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">打开授权页面</a></p>`
    + "<p>完成验证后回钉钉继续；也可以在管理台「个人资源 → 工作帐号」查看连接状态。</p>";
  return page(200, `连接 ${provider}`, body, { "set-cookie": cookie });
}

export class LoginLinkHttp {
  constructor(private readonly ports: LoginLinkRoutePorts) {}

  async handle(request: Request): Promise<Response | null> {
    const match = LOGIN_LINK_PATH.exec(new URL(request.url).pathname);
    if (match === null) return null;
    if (request.method !== "GET") return page(405, "不支持的请求", "", { allow: "GET" });
    const ip = this.ports.clientIp?.(request) ?? undefined;
    const agent = request.headers.get("user-agent") ?? undefined;
    let consumed: ReturnType<AccountStore["consumeLoginLink"]>;
    try {
      consumed = this.ports.store.consumeLoginLink(match[1]!, { ...(agent === undefined ? {} : { agent }), ...(ip === undefined ? {} : { ip }) });
    } catch (error) {
      if (error instanceof LoginLinkReplayedError) {
        try { this.ports.onReplay?.({ userId: error.userId, linkId: error.linkId, identity: error.identity }); } catch { /* the warning is best effort */ }
        return invalid();
      }
      return invalid(error instanceof AccountError && error.code === "LINK_INVALID" ? 401 : 500);
    }
    const cookie = this.ports.auth.adoptSession(request, consumed.session);
    const purpose = consumed.purpose;
    if (purpose === "login") return redirect("/?via=link#home", cookie);
    if (purpose === "link_existing") return redirect(`/#account/link?lid=${encodeURIComponent(consumed.linkId)}`, cookie);
    const provider = purpose.slice("connect:".length);
    const fallback = (): Response => page(200, "暂时无法发起连接",
      `<p>请在管理台「个人资源 → 工作帐号」连接你的 ${escapeHtml(provider)} 帐号。</p><p><a href="/?via=link#personal/accounts">打开管理台</a></p>`, { "set-cookie": cookie });
    if (!CONNECT_PROVIDERS.has(provider) || this.ports.authorize === undefined) return fallback();
    try {
      const view = await this.ports.authorize(consumed.user.userId, provider);
      const step = view.step;
      if (step === null) return fallback();
      if (step.kind === "a1_callback") return redirect(step.authorizationUrl, cookie);
      return devicePage(provider, step, cookie);
    } catch {
      return fallback();
    }
  }
}
