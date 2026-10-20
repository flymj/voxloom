import type { ConversationInstallation } from "../domain.ts";
import type { PendingShareItem } from "../share-source.ts";
import type { ChannelTaskLedger } from "./personal-tools/channel-ledger.ts";

/** A staff identity of the DingTalk chat the person is reachable in. */
export interface ShareNoticeIdentity { clientId: string; corpId: string; subjectId: string }

/** Tells the source account (whose identity a group borrows) what changed, in its DingTalk private chat. Best effort: never throws, skips when unreachable. */
export interface ShareNotice {
  /** Items an operator asked to share under `accountId`'s identity that wait for its confirmation. */
  pending(installation: ConversationInstallation, accountId: string, items: readonly PendingShareItem[]): void;
  /** Confirmed write items fell back to read because the shared server changed. */
  invalidated(installation: ConversationInstallation, accountId: string, items: readonly string[]): void;
}

export interface ShareNoticeDeps {
  /** The group's display name (falls back to the conversation id). */
  conversationName(installation: ConversationInstallation): string;
  /** DingTalk staff identities bound to the account (empty = unreachable, skip). */
  identities(accountId: string): ShareNoticeIdentity[];
  /** Queues one private message; false when there is nowhere to send it. */
  notify(identity: ShareNoticeIdentity, dedupeKey: string, text: string): boolean;
  /** A one-time Console sign-in link for the account (null when the Console origin is unknown). */
  loginLink?: ((accountId: string, identity: ShareNoticeIdentity) => string | null) | undefined;
}

const LEVEL_LABEL = { read: "只读", write: "写", high: "高危" } as const;

/** `mcp:<server>/<tool>` -> `server/tool（写）`; `plugin:<id>` -> `插件 id（写）`. */
export function shareItemLabel(item: string, level: keyof typeof LEVEL_LABEL): string {
  const name = item.startsWith("mcp:") ? item.slice(4) : item.startsWith("plugin:") ? `插件 ${item.slice(7)}` : item;
  return `${name}（${LEVEL_LABEL[level]}）`;
}

export function sharePendingText(groupName: string, items: readonly { item: string; level: keyof typeof LEVEL_LABEL }[], link: string | null): string {
  const list = items.map((entry) => shareItemLabel(entry.item, entry.level)).join("、");
  return `群「${groupName}」的管理员希望用你的身份执行写操作：${list}。同意后群里任何成员都能以你的身份执行这些操作，不会再逐次问你。`
    + `${link === null ? "请登录管理台「共享给群」确认或拒绝" : `打开管理台「共享给群」确认或拒绝：${link}`}`;
}

export function shareInvalidatedText(groupName: string, items: readonly string[]): string {
  return `你共享给群「${groupName}」的 ${items.map((item) => item.replace(/^(mcp|plugin):/u, "")).join("、")} 配置发生了变化，写权限已回落为只读；如需恢复请重新确认。`;
}

export function createShareNotice(deps: ShareNoticeDeps): ShareNotice {
  const send = (accountId: string, key: string, text: (identity: ShareNoticeIdentity) => string): void => {
    let identities: ShareNoticeIdentity[] = [];
    try { identities = deps.identities(accountId); } catch { return; }
    for (const identity of identities) {
      try { deps.notify(identity, `${key}:${identity.subjectId}`, text(identity)); } catch { /* unreachable: the Console page still shows it */ }
    }
  };
  return {
    pending(installation, accountId, items) {
      const name = deps.conversationName(installation);
      const key = `share_pending:${installation.installationId}:${installation.revision}`;
      send(accountId, key, (identity) => {
        let link: string | null = null;
        try { link = deps.loginLink?.(accountId, identity) ?? null; } catch { link = null; }
        return sharePendingText(name, items, link);
      });
    },
    invalidated(installation, accountId, items) {
      const name = deps.conversationName(installation);
      send(accountId, `share_invalidated:${installation.installationId}:${installation.revision}`, () => shareInvalidatedText(name, items));
    },
  };
}

/** The ledger half of `ChannelTaskCoordinator.notifyIdentity`, for hosts without a coordinator (the serve process): queue a DM on the person's newest intake. */
export function ledgerIdentityNotify(ledger: Pick<ChannelTaskLedger, "latestIntakeOfStaff" | "enqueueDelivery">): ShareNoticeDeps["notify"] {
  return (identity, dedupeKey, text) => {
    try {
      const anchor = ledger.latestIntakeOfStaff(identity);
      if (anchor === null) return false;
      ledger.enqueueDelivery({ intakeId: anchor.intakeId, dedupeKey, kind: "notice", audience: "initiator", targetKind: "direct", text });
      return true;
    } catch { return false; }
  };
}

/** Staff identities of an account's DingTalk bindings. */
export function staffIdentitiesOf(bindings: { status(userId: string): { bindings: Array<{ identity: { clientId: string; corpId: string; subjectKind: string; subjectId: string } }> } }, accountId: string): ShareNoticeIdentity[] {
  return bindings.status(accountId).bindings
    .filter((binding) => binding.identity.subjectKind === "staff" && binding.identity.corpId.trim() !== "")
    .map((binding) => ({ clientId: binding.identity.clientId, corpId: binding.identity.corpId, subjectId: binding.identity.subjectId }));
}
