// Adapted from OpenMausBot src/lib/transcript-announcer.ts @acb1159, Apache-2.0. See omb/UPSTREAM.md.
// The transcript is not a live region: a polite log would re-read every ticking timer and chip.
import { t } from "./i18n";

export interface TranscriptSnapshot {
  busy: boolean;
  reply?: { id: string; name: string; text: string } | undefined;
  approval?: { id: string; name: string } | undefined;
}

export interface AnnouncerMemory {
  replyId?: string | undefined;
  approvalId?: string | undefined;
  sawBusy: boolean;
}

export function announcerBaseline(snapshot: TranscriptSnapshot): AnnouncerMemory {
  return {
    replyId: snapshot.reply?.id,
    approvalId: snapshot.approval?.id,
    sawBusy: snapshot.busy,
  };
}

export function nextAnnouncement(
  snapshot: TranscriptSnapshot,
  memory: AnnouncerMemory,
): { memory: AnnouncerMemory; text?: string } {
  const next: AnnouncerMemory = {
    ...memory,
    approvalId: snapshot.approval?.id,
    sawBusy: memory.sawBusy || snapshot.busy,
  };
  const said: string[] = [];
  if (snapshot.approval && snapshot.approval.id !== memory.approvalId) {
    said.push(t("chat.announce.approval", { name: snapshot.approval.name }));
  }
  if (!snapshot.busy && next.sawBusy) {
    next.sawBusy = false;
    const reply = snapshot.reply;
    if (reply && reply.id !== memory.replyId) {
      next.replyId = reply.id;
      const summary = replySummary(reply.text);
      said.push(summary
        ? t("chat.announce.replied", { name: reply.name, text: summary })
        : t("chat.announce.repliedEmpty", { name: reply.name }));
    }
  }
  return said.length ? { memory: next, text: said.join(" ") } : { memory: next };
}

const SUMMARY_LIMIT = 120;

export function replySummary(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`#>~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // ASCII stops need a following space ("1.2" stays whole); Arabic and CJK stops do not.
  const sentence = /^(.+?(?:[.!?](?=\s|$)|[؟。！？]))/u.exec(plain)?.[1] ?? plain;
  if (sentence.length <= SUMMARY_LIMIT) return sentence;
  const cut = sentence.slice(0, SUMMARY_LIMIT);
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
