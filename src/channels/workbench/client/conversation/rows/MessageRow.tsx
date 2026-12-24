import { memo } from "react";
import { cn } from "@/lib/cn";
import { ChatMarkdown } from "@/components/ChatMarkdown";
import { joinedCorners, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_STACKED, SIMPLE_USER_BUBBLE } from "@/components/chat-bubble";
import { MessageActions } from "@/components/MessageActions";
import { useMentionNames } from "../mention-names.ts";
import { clockText, type MessageRowModel } from "../../state/view-models.ts";
import { noteRender } from "./render-probe.ts";
import { sameRow } from "./same-row.ts";
import { SenderLine } from "./SenderLine.tsx";

function MessageRowView({ row }: { row: MessageRowModel }) {
  noteRender(row.key);
  const mentions = useMentionNames();
  const { message } = row;
  const own = row.variant === "own";
  const bubble = cn(
    "w-fit",
    SIMPLE_BUBBLE_MAX,
    own ? SIMPLE_USER_BUBBLE : SIMPLE_BOT_BUBBLE,
    joinedCorners(own ? "end" : "start", { above: row.merged, below: row.joinBelow }),
  );
  return (
    <article data-row="message" data-variant={row.variant} className={cn("group flex w-full flex-col", own ? "animate-msg-in items-end" : "items-start", row.merged && SIMPLE_STACKED)}>
      {row.variant === "forwarded" && <p data-forwarded-label="" className="mb-1 px-0.5 text-[12px] font-medium text-ink-secondary">{row.name}</p>}
      {row.variant === "other" && row.showSender && <SenderLine actorId={row.actorId} name={row.name} isAgent={row.isAgent} at={row.at} />}
      <div className={cn("flex w-full items-center gap-1.5", own ? "justify-end" : "justify-start")}>
        {own && <MessageActions text={message.text} />}
        <div data-chat-bubble="simple" className={bubble} title={row.at ? new Date(row.at).toLocaleString() : undefined}>
          <ChatMarkdown text={message.text} mentions={mentions} />
        </div>
        {!own && <MessageActions text={message.text} />}
      </div>
      {own && row.at > 0 && <time className="shrink-0 tabular-nums leading-[18px] mt-0.5 px-1 text-[12px] text-ink-tertiary">{clockText(row.at)}</time>}
    </article>
  );
}

export const MessageRow = memo(MessageRowView, (previous, next) => sameRow(previous.row, next.row));
