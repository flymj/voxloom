import { memo } from "react";
import { t } from "@/lib/i18n";
import { ChatErrorBanner } from "@/components/ChatErrorBanner";
import type { NoticeRowModel } from "../../state/view-models.ts";
import { noteRender } from "./render-probe.ts";
import { sameRow } from "./same-row.ts";

function NoticeRowView({ row, onRetry }: { row: NoticeRowModel; onRetry?: (messageId: string) => void }) {
  noteRender(row.key);
  return (
    <div data-row="notice" className="flex w-full justify-center">
      <ChatErrorBanner
        message={row.text}
        {...(onRetry && row.retryText !== "" ? { action: <button type="button" data-retry={row.messageId} onClick={() => onRetry(row.messageId)} className="ui-button ui-button-sm shrink-0">{t("wb.conv.retry")}</button> } : {})}
      />
    </div>
  );
}

export const NoticeRow = memo(NoticeRowView, (previous, next) => sameRow(previous.row, next.row) && previous.onRetry === next.onRetry);
