import type { FeatureContext } from "../types.ts";
import { button, el, field, input, note } from "../../ui/dom.ts";
import { drawer, errorBar, toast } from "../../ui/index.ts";
import { serverPath } from "./actions.ts";
import { credentialLines } from "./credential-lines.ts";
import { describeMcpError } from "./messages.ts";
import type { McpServer } from "./model.ts";

/** 凭证 drawer: bearer / secret headers / OAuth flows. Values are write-only: fields are cleared after every attempt. */
export function openCredentialDrawer(options: { ctx: FeatureContext; server: McpServer; alive: () => boolean; onDone: () => void; autoBegin?: boolean }): void {
  const { ctx, server: s } = options;
  let flowId = "";
  const panel = drawer({ title: "凭证 · " + s.label, width: 520 });
  const errors = el("div"), body = panel.body;
  body.append(errors);
  const fail = (error: unknown) => { const d = describeMcpError(error); errors.replaceChildren(errorBar({ code: d.detail, message: d.message })); };
  const say = (message: string) => { errors.replaceChildren(errorBar({ message })); };
  const clearFields = () => { for (const node of body.querySelectorAll("input")) if (node.type === "password" || node.dataset.secret === "1") node.value = ""; };
  async function post(payload: Record<string, unknown>, path = "/credential", done = "凭据已保存"): Promise<boolean> {
    errors.replaceChildren(); panel.setBusy(true);
    try {
      await ctx.request(serverPath(s.serverId) + path, { method: "POST", body: payload });
      if (!options.alive()) return false;
      clearFields(); toast("ok", done); panel.close(); options.onDone(); return true;
    } catch (error) {
      clearFields();
      if (options.alive()) { if ((error as { code?: unknown } | null)?.code === "flow_expired") flowId = ""; fail(error); }
      return false;
    } finally { panel.setBusy(false); }
  }
  const section = (title: string): HTMLElement => { const box = el("section", "vm-cred-section"); box.append(el("h3", "", title)); body.append(box); return box; };

  body.append(credentialLines(s, null));
  if (s.auth.kind === "bearer") {
    const box = section("Bearer 令牌");
    const secret = input("mcp-cred-bearer", "", "password"); secret.autocomplete = "off";
    box.append(field("令牌", secret, "仅保存在服务端，保存后清空；留空表示不修改。"));
    box.append(button("保存令牌", () => { if (!secret.value.trim()) { say("请先填写内容。"); return; } void post({ bearer: secret.value.trim() }); }, "button primary small"));
  }
  if ((s.auth.kind === "bearer" || s.auth.kind === "headers") && s.secretHeaderNames.length) {
    const box = section("密钥请求头");
    const fields = s.secretHeaderNames.map(name => { const f = input("mcp-cred-header-" + name, "", "password"); f.autocomplete = "off"; box.append(field(name, f)); return [name, f] as const; });
    box.append(button("保存请求头", () => {
      const values = Object.fromEntries(fields.flatMap(([name, f]) => f.value.trim() ? [[name, f.value.trim()]] : []));
      if (!Object.keys(values).length) { say("请先填写内容。"); return; }
      void post({ secretHeaders: values });
    }, "button primary small"));
  }
  if (s.auth.kind === "oauth") {
    const box = section("OAuth 授权");
    const code = input("mcp-cred-code", "", "password"); code.autocomplete = "off";
    if (s.auth.headless) {
      box.append(field("一次性授权码", code, "由服务方提供，只能使用一次，保存后清空。"));
      box.append(button("保存授权码", () => { if (!code.value.trim()) { say("请先填写内容。"); return; } void post({ code: code.value.trim() }); }, "button primary small"));
    } else {
      const flow = note("", "hint");
      const begin = async () => {
        errors.replaceChildren();
        try {
          const raw = await ctx.request(serverPath(s.serverId) + "/oauth/begin", { method: "POST", body: {} }) as { flowId?: unknown; url?: unknown } | null;
          if (!options.alive() || typeof raw?.flowId !== "string" || typeof raw.url !== "string") return;
          flowId = raw.flowId;
          const link = el("a", "", "打开授权页面"); link.setAttribute("href", raw.url); link.setAttribute("target", "_blank"); link.setAttribute("rel", "noopener noreferrer");
          flow.replaceChildren("请在浏览器中完成授权，然后把授权码或完整回跳地址粘贴到下方：", el("br"), link, el("br"), el("span", "mono", raw.url));
        } catch (error) { if (options.alive()) fail(error); }
      };
      box.append(button("开始授权", () => { void begin(); }, "button small"), flow, field("授权码或回跳地址", code));
      box.append(button("完成授权", () => {
        if (!flowId) { say("请先点击「开始授权」。"); return; }
        if (!code.value.trim()) { say("请先填写内容。"); return; }
        void post({ flowId, code: code.value.trim() }, "/oauth/finish", "授权完成");
      }, "button primary small"));
      if (options.autoBegin) void begin();
    }
  }
  if (s.auth.kind === "none") body.append(note("该服务无需认证，没有凭据可配置。"));
  if (s.credential.state === "configured" || s.credential.state === "partial") {
    panel.footer.append(button("清除全部凭据", () => {
      void (async () => {
        const yes = await ctx.dialogs.ask("清除凭据", "清除「" + s.label + "」已保存的全部凭据后，需要重新配置才能使用。", [["cancel", "取消"], ["yes", "确认清除"]] as const, "cancel");
        if (yes === "yes" && options.alive()) await post({ clear: true }, "/credential", "凭据已清除");
      })();
    }, "button danger"));
  }
  panel.footer.append(button("关闭", () => panel.close(), "button"));
}
