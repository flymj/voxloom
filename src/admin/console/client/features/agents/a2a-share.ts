import { ApiError } from "../../core/errors.ts";
import { button, el, note } from "../../ui/dom.ts";
import { drawer, type Drawer } from "../../ui/index.ts";
import type { AgentRecord } from "./model.ts";

export interface ParsedA2aConnection {
  agentUrl: string | null;
  prettyJson: string;
}

export function parseA2aConnection(raw: string): ParsedA2aConnection {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const url = (parsed as Record<string, unknown>).agentUrl;
      return {
        agentUrl: typeof url === "string" && url.trim() !== "" ? url.trim() : null,
        prettyJson: `${JSON.stringify(parsed, null, 2)}\n`,
      };
    }
  } catch {
    // Keep raw string when the server returns a non-JSON connection string.
  }
  return { agentUrl: null, prettyJson: raw };
}

export function connectionFilename(displayName: string): string {
  const cleaned = displayName
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 60);
  return `${cleaned || "agent"}-a2a-connection.json`;
}

function selectAll(control: HTMLInputElement | HTMLTextAreaElement): void {
  control.focus();
  control.select();
  try {
    control.setSelectionRange?.(0, control.value.length);
  } catch {
    // Some synthetic DOM implementations omit setSelectionRange.
  }
}

function execCopyFrom(control: HTMLInputElement | HTMLTextAreaElement): boolean {
  selectAll(control);
  try {
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  }
}

export function openA2aShare(agent: AgentRecord, issue: () => Promise<unknown>, onClose: () => void): Drawer {
  let closed = false;
  const panel = drawer({ title: `分享 A2A · ${agent.displayName}`, width: 480, onClose: () => {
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
      const parsed = parseA2aConnection(connection);
      const bodyItems: HTMLElement[] = [];

      if (invite.qr !== null) {
        const qrWrap = el("div", "a2a-share-qr");
        const qr = el("img");
        qr.alt = "Flybots A2A 邀请二维码";
        qr.width = 240;
        qr.height = 240;
        qr.src = invite.qr;
        qrWrap.append(qr);
        bodyItems.push(qrWrap);
      }

      bodyItems.push(note("对方可用 Flybots 扫码，也可复制下方连接或下载 JSON 文件，在 Import Agent 中导入。"));

      const copyWithFeedback = (
        text: string,
        control: HTMLInputElement | HTMLTextAreaElement,
        label: string,
      ): void => {
        const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
        if (clipboard && typeof clipboard.writeText === "function") {
          void clipboard.writeText(text).then(
            () => { if (!closed) status.textContent = `已复制${label}。`; },
            () => {
              if (closed) return;
              status.textContent = execCopyFrom(control)
                ? `已复制${label}。`
                : `${label}已选中，请按 Ctrl+C 或 ⌘C 复制，或点击「下载 JSON」。`;
            },
          );
          return;
        }
        // HTTP intranets do not expose navigator.clipboard: run execCommand synchronously inside the click gesture.
        status.textContent = execCopyFrom(control)
          ? `已复制${label}。`
          : `${label}已选中，请按 Ctrl+C 或 ⌘C 复制，或点击「下载 JSON」。`;
      };

      if (parsed.agentUrl !== null) {
        const linkSection = el("div", "a2a-share-field");
        const linkLabel = el("label", "a2a-share-label", "Agent 链接");
        linkLabel.htmlFor = "a2a-share-url";
        const linkRow = el("div", "a2a-share-link-row");
        const linkInput = el("input", "a2a-share-url");
        linkInput.id = "a2a-share-url";
        linkInput.type = "text";
        linkInput.readOnly = true;
        linkInput.value = parsed.agentUrl;
        linkInput.setAttribute("aria-label", "Agent 链接");
        linkInput.addEventListener("click", () => selectAll(linkInput));
        const copyLink = button("复制链接", () => { copyWithFeedback(parsed.agentUrl!, linkInput, "链接"); }, "button small");
        linkRow.append(linkInput, copyLink);
        linkSection.append(linkLabel, linkRow);
        bodyItems.push(linkSection);
      }

      const jsonSection = el("div", "a2a-share-field");
      const jsonLabel = el("label", "a2a-share-label", "连接信息（JSON）");
      jsonLabel.htmlFor = "a2a-share-connection";
      const connectionBox = el("textarea", "a2a-share-json");
      connectionBox.id = "a2a-share-connection";
      connectionBox.readOnly = true;
      connectionBox.rows = 5;
      connectionBox.spellcheck = false;
      connectionBox.setAttribute("aria-label", "A2A 连接");
      connectionBox.value = connection;
      connectionBox.addEventListener("click", () => selectAll(connectionBox));
      jsonSection.append(jsonLabel, connectionBox);
      bodyItems.push(jsonSection);

      for (const item of bodyItems) panel.body.insertBefore(item, status);
      status.textContent = `有效至 ${new Date(invite.expiresAt).toLocaleString()}。可在「我的帐号 → 访问 Key」撤销。`;

      const downloadJson = (): void => {
        if (closed) return;
        const filename = connectionFilename(agent.displayName);
        const blob = new Blob([parsed.prettyJson], { type: "application/json;charset=utf-8" });
        const href = URL.createObjectURL(blob);
        try {
          const anchor = el("a");
          anchor.href = href;
          anchor.download = filename;
          anchor.style.display = "none";
          document.body.append(anchor);
          anchor.click();
          anchor.remove();
          status.textContent = `已下载 ${filename}。`;
        } finally {
          setTimeout(() => { URL.revokeObjectURL(href); }, 1_000);
        }
      };

      const copy = button("复制连接", () => { copyWithFeedback(connection, connectionBox, "连接"); }, "button primary");
      const download = button("下载 JSON", () => { downloadJson(); }, "button");
      panel.footer.prepend(copy, download);
    } catch (error) {
      if (!closed) status.textContent = error instanceof ApiError ? error.message : "暂时无法生成邀请，请关闭后重试。";
    }
  })();
  return panel;
}
