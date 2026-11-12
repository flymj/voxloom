import { memo } from "react";
import { cn } from "@/lib/cn";
import { ChatMarkdown } from "@/components/ChatMarkdown";
import { joinedCorners, SIMPLE_BOT_BUBBLE, SIMPLE_BUBBLE_MAX, SIMPLE_STACKED } from "@/components/chat-bubble";
import type { StreamRowModel } from "../../state/view-models.ts";
import { noteRender } from "./render-probe.ts";
import { sameRow } from "./same-row.ts";
import { SenderLine } from "./SenderLine.tsx";

function StreamRowView({ row }: { row: StreamRowModel }) {
  noteRender(row.key);
  return (
    <article data-row="stream" aria-busy="true" className={cn("flex w-full flex-col items-start", row.merged && SIMPLE_STACKED)}>
      {row.showSender && <SenderLine actorId={row.actorId} name={row.name} />}
      <div data-chat-bubble="simple" className={cn("turn-answer w-fit", SIMPLE_BUBBLE_MAX, SIMPLE_BOT_BUBBLE, joinedCorners("start", { above: row.merged, below: false }))}>
        <ChatMarkdown text={row.content} />
      </div>
    </article>
  );
}

export const StreamRow = memo(StreamRowView, (previous, next) => sameRow(previous.row, next.row));
