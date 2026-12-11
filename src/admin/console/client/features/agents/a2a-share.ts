import { ApiError } from "../../core/errors.ts";
import { button, el, note } from "../../ui/dom.ts";
import { drawer, type Drawer } from "../../ui/index.ts";
import type { AgentRecord } from "./model.ts";

export function openA2aShare(agent: AgentRecord, issue: () => Promise<unknown>, onClose: () => void): Drawer {
  let closed = false;
  const panel = drawer({ title: `分享 A2A · ${agent.displayName}`, width: 440, onClose: () => {
    closed = true;
    panel.body.replaceChildren();
    panel.footer.replaceChildren();
    onClose();
  } });
  const status = el("p", "message", "正在生成邀请…");
  status.setAttribute("role", "status");
  panel.body.append(status);
  const close = button("关闭", () => panel.close());
  panel.footer.append(close);

  void (async () => {
    try {
      const invite = await issue() as { connection: string; qr: string | null; expiresAt: number };
      if (closed) return;
      const { connection } = invite;
      if (invite.qr !== null) {
        const qr = el("img");
        qr.alt = "Flybots A2A 邀请二维码";
        qr.width = 280;
        qr.height = 280;
        qr.src = invite.qr;
        panel.body.prepend(qr);
      }
      panel.body.insertBefore(note("对方可用 Flybots 扫码，也可在 Import Agent 中粘贴连接。"), status);
      status.textContent = `有效至 ${new Date(invite.expiresAt).toLocaleString()}。可在「我的帐号 → 访问 Key」撤销。`;
      const copy = button("复制连接", () => { void copyConnection(); }, "button primary");
      panel.footer.prepend(copy);

      async function copyConnection() {
        try {
          if (!navigator.clipboard) throw new Error();
          await navigator.clipboard.writeText(connection);
          if (!closed) status.textContent = "已复制连接。";
        } catch {
          if (closed) return;
          // The Console also runs on HTTP intranets where Clipboard API is unavailable.
          const value = el("textarea");
          value.readOnly = true;
          value.setAttribute("aria-label", "A2A 连接");
          value.value = connection;
          panel.body.append(value);
          copy.disabled = true;
          value.focus();
          value.select();
          if (document.execCommand?.("copy")) {
            value.remove();
            copy.disabled = false;
            status.textContent = "已复制连接。";
          } else {
            status.textContent = "连接已选中，请按 Ctrl+C 或 ⌘C 复制。";
          }
        }
      }
    } catch (error) {
      if (!closed) status.textContent = error instanceof ApiError ? error.message : "暂时无法生成邀请，请关闭后重试。";
    }
  })();
  return panel;
}
