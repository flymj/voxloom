import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { t } from "@/lib/i18n";
import { FadeScroller } from "@/components/FadeScroller";
import { JumpToLatestButton } from "@/components/JumpToLatestButton";
import { NewMessagesDivider } from "@/components/NewMessagesDivider";
import { TranscriptAnnouncer } from "@/components/TranscriptAnnouncer";
import { useTranscriptViewport } from "@/hooks/use-transcript-viewport";
import type { TranscriptSnapshot } from "@/lib/transcript-announcer";
import type { SessionAgent, SessionUser, WorkbenchActivityCall } from "../transport/types.ts";
import { conversationBusy, type ConversationState } from "../state/store.ts";
import { OPEN_WINDOW, transcriptRows, type TranscriptRow } from "../state/view-models.ts";
import { ActivityRow } from "./rows/ActivityRow.tsx";
import { ApprovalRow } from "./rows/ApprovalRow.tsx";
import { DateRow } from "./rows/DateRow.tsx";
import { MessageRow } from "./rows/MessageRow.tsx";
import { NoticeRow } from "./rows/NoticeRow.tsx";
import { StatusRow } from "./rows/StatusRow.tsx";
import { StreamRow } from "./rows/StreamRow.tsx";

export interface TranscriptProps {
  conversationId: string;
  conversation: ConversationState;
  agent: SessionAgent;
  activity?: readonly WorkbenchActivityCall[];
  user: SessionUser | null;
  empty: ReactNode;
  onDecide: (approvalId: string, decision: "approve" | "reject") => void;
  onRetry?: (messageId: string) => void;
}

function nextFrame(run: () => void): () => void {
  if (typeof requestAnimationFrame === "function") {
    const id = requestAnimationFrame(run);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(run, 16);
  return () => clearTimeout(id);
}

/** What the end of the transcript holds; a change here while the reader is away from the bottom means news. */
function tailOf(rows: readonly TranscriptRow[]): string {
  const last = rows.at(-1);
  if (!last) return "";
  return last.kind === "stream" ? `${last.key}:${last.content.length}` : last.kind === "status" ? `${last.key}:${last.label}` : last.key;
}

function snapshotOf(conversation: ConversationState, agent: SessionAgent): TranscriptSnapshot {
  const messages = conversation.messages;
  const reply = [...messages].reverse().find((message) => message.direction === "assistant" && message.messageType === "text" && message.text.trim());
  const approval = [...messages].reverse().find((message) => message.card?.state === "pending");
  return {
    busy: conversationBusy(conversation),
    ...(reply ? { reply: { id: reply.messageId, name: reply.actorDisplayName || agent.displayName, text: reply.text } } : {}),
    ...(approval?.card ? { approval: { id: approval.card.approvalId, name: approval.actorDisplayName || agent.displayName } } : {}),
  };
}

export function Transcript({ conversationId, conversation, agent, activity, user, empty, onDecide, onRetry }: TranscriptProps) {
  // A long conversation paints its newest rows first; the rest is inserted above on the next frame.
  const [limit, setLimit] = useState(() => (conversation.messages.length > OPEN_WINDOW ? OPEN_WINDOW : 0));
  const rows = useMemo(() => transcriptRows(conversation, { agent, user, limit, ...(activity ? { activity } : {}) }), [conversation, agent, user, limit, activity]);
  const viewport = useTranscriptViewport({ viewKey: conversationId, pinOn: [rows] });
  const { following, followRef, holdForPrepend } = viewport;
  const [newBelow, setNewBelow] = useState(false);
  const [dividerKey, setDividerKey] = useState<string | null>(null);
  const seen = useRef<{ keys: Set<string>; tail: string } | null>(null);

  useEffect(() => {
    if (limit === 0) return;
    return nextFrame(() => {
      if (!followRef.current) holdForPrepend();
      setLimit(0);
    });
  }, [limit, followRef, holdForPrepend]);

  useEffect(() => {
    const tail = tailOf(rows);
    const before = seen.current;
    if (before && !followRef.current && tail !== before.tail) {
      setNewBelow(true);
      setDividerKey((held) => held ?? rows.find((row) => row.kind !== "date" && !before.keys.has(row.key))?.key ?? null);
    }
    seen.current = { keys: new Set(rows.map((row) => row.key)), tail };
  }, [rows, followRef]);

  useEffect(() => {
    if (!following) return;
    setNewBelow(false);
    setDividerKey(null);
  }, [following]);

  const { jumpToLatest } = viewport;
  useEffect(() => {
    if (conversation.submitting) jumpToLatest();
  }, [conversation.submitting, jumpToLatest]);

  const snapshot = useMemo(() => snapshotOf(conversation, agent), [conversation, agent]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <FadeScroller listRef={viewport.scrollRef} className="overflow-x-hidden overscroll-y-contain px-5 [overflow-anchor:none]" {...viewport.scrollHandlers}>
        <div
          ref={viewport.contentRef}
          role="log"
          aria-live="off"
          aria-label={t("wb.conv.log", { name: agent.displayName })}
          data-transcript=""
          className="chat-column relative flex w-full flex-col gap-4 py-4"
        >
          {rows.length === 0 ? empty : rows.map((row) => (
            <TranscriptItem key={row.key} row={row} divider={dividerKey === row.key} onDecide={onDecide} {...(onRetry ? { onRetry } : {})} />
          ))}
        </div>
      </FadeScroller>
      {!following && newBelow && <JumpToLatestButton onClick={viewport.jumpToLatest} className="bottom-4" />}
      <TranscriptAnnouncer threadKey={conversationId} snapshot={snapshot} />
    </div>
  );
}

function TranscriptItem({ row, divider, onDecide, onRetry }: { row: TranscriptRow; divider: boolean; onDecide: TranscriptProps["onDecide"]; onRetry?: (messageId: string) => void }) {
  const body = (() => {
    switch (row.kind) {
      case "date": return <DateRow row={row} />;
      case "notice": return <NoticeRow row={row} {...(onRetry ? { onRetry } : {})} />;
      case "approval": return <ApprovalRow row={row} onDecide={onDecide} />;
      case "message": return <MessageRow row={row} />;
      case "stream": return <StreamRow row={row} />;
      case "status": return <StatusRow row={row} />;
      case "activity": return <ActivityRow row={row} />;
    }
  })();
  return divider ? <><NewMessagesDivider fading={false} />{body}</> : body;
}
