import { memo } from "react";
import { t } from "@/lib/i18n";
import { ApprovalCard, type ApprovalLine } from "@/components/ApprovalCard";
import type { ApprovalRowModel } from "../../state/view-models.ts";
import { useClock } from "../use-clock.ts";
import { noteRender } from "./render-probe.ts";
import { sameRow } from "./same-row.ts";

const text = (value: unknown): string => (typeof value === "string" ? value : value === undefined || value === null ? "" : String(value));

/** The card's lines: each changed item with its tier, or the target and effect of a summary. Every value is host data shown as text. */
function linesOf(card: ApprovalRowModel["card"]): ApprovalLine[] {
  if (Array.isArray(card["items"]) && card["items"].length > 0) {
    return card["items"].map((raw: unknown) => {
      const item = (raw ?? {}) as Record<string, unknown>;
      const confirm = item["tier"] === "confirm";
      return {
        label: text(item["label"]),
        tag: { text: confirm ? t("wb.approval.tierConfirm") : t("wb.approval.tierDirect"), strong: confirm },
        detail: `${text(item["before"])} → ${text(item["after"])}`,
      };
    });
  }
  const summary = card["summary"] as Record<string, unknown> | undefined;
  return summary && typeof summary === "object"
    ? [{ label: t("wb.approval.target"), detail: text(summary["target"]) }, { label: t("wb.approval.effect"), detail: text(summary["effect"]) }]
    : [];
}

export function countdownText(expiresAt: number, now: number): string {
  const left = Math.floor((Number(expiresAt) - now) / 1000);
  if (!(left > 0)) return t("wb.approval.timeUp");
  const seconds = left % 60;
  return t("wb.approval.countdown", { time: `${Math.floor(left / 60)}:${seconds < 10 ? "0" : ""}${seconds}` });
}

const OUTCOME = { approved: "wb.approval.approved", rejected: "wb.approval.rejected", expired: "wb.approval.expired" } as const;

function ApprovalRowView({ row, onDecide }: { row: ApprovalRowModel; onDecide: (approvalId: string, decision: "approve" | "reject") => void }) {
  noteRender(row.key);
  const { card } = row;
  const pending = card.state === "pending";
  const live = pending && Number(card.expiresAt) > Date.now();
  const now = useClock(live);
  const open = pending && Number(card.expiresAt) > now;
  return (
    <article data-row="approval" className="flex w-full flex-col items-start">
      <p className="mb-1 px-0.5 text-[13px] font-medium text-ink-secondary">{row.sender}</p>
      <ApprovalCard
        id={card.approvalId}
        title={t("wb.approval.heading")}
        lines={linesOf(card)}
        status={card.state}
        outcome={pending ? "" : t(card.state === "pending" ? "wb.approval.expired" : OUTCOME[card.state])}
        {...(pending ? { countdown: countdownText(card.expiresAt, now) } : {})}
        disabled={!open || row.submitting}
        {...(row.submitting ? { progress: t("wb.approval.submitting") } : {})}
        approveLabel={t("wb.approval.approve")}
        rejectLabel={t("wb.approval.reject")}
        onDecide={(decision) => onDecide(card.approvalId, decision)}
      />
    </article>
  );
}

export const ApprovalRow = memo(ApprovalRowView, (previous, next) => sameRow(previous.row, next.row) && previous.onDecide === next.onDecide);
