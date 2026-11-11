// Adapted from OpenMausBot src/components/RichTable.tsx @acb1159, Apache-2.0. See omb/UPSTREAM.md.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

import { copyText } from "@/lib/copy-text";
import { t } from "@/lib/i18n";

export type TableAlign = "left" | "center" | "right";
export interface TableCell { text: string; content?: ReactNode; align?: TableAlign | undefined }
export type TableColumn = TableCell;

export interface RichTableProps {
  columns: TableColumn[];
  rows: TableCell[][];
  name?: string;
  direction?: "rtl" | "ltr" | undefined;
}

function csvOf(columns: TableColumn[], rows: TableCell[][]): string {
  const quote = (value: string) => (/[",\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
  return [columns.map((column) => column.text), ...rows.map((row) => row.map((cell) => cell.text))].map((line) => line.map(quote).join(",")).join("\n");
}

/** A reply's table drawn as a card: horizontal scroll inside the bubble, hairline rows, and a copy action as CSV. */
export function RichTable({ columns, rows, name = t("table.title"), direction = "ltr" }: RichTableProps) {
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copy === "idle") return;
    const timer = setTimeout(() => setCopy("idle"), 2500);
    return () => clearTimeout(timer);
  }, [copy]);
  const csv = useMemo(() => csvOf(columns, rows), [columns, rows]);
  const label = copy === "failed" ? t("table.copyFailed") : t("table.copyPlain");
  return (
    <div className="chat-table">
      <div data-table-card="" className="group/table relative w-fit min-w-[min(100%,20rem)] max-w-full overflow-hidden rounded-[18px] bg-card text-ink touch:pt-11" dir="ltr">
        <div className="absolute end-1.5 top-1.5 z-20 flex items-center gap-0.5 rounded-full bg-composer p-0.5 opacity-0 ring-[0.5px] ring-ink/10 transition-opacity focus-within:opacity-100 group-hover/table:opacity-100 touch:end-1 touch:top-0 touch:bg-transparent touch:p-0 touch:opacity-100 touch:ring-0">
          <button
            type="button"
            title={label}
            aria-label={label}
            onClick={() => void copyText(csv).then((result) => { if (result !== "empty") setCopy(result); })}
            className="inline-flex size-7 touch:size-10 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {copy === "copied" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </button>
        </div>
        <div
          tabIndex={0}
          role="region"
          aria-label={name}
          className="overflow-auto overscroll-x-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/70"
        >
          <table dir={direction} aria-label={name} className="w-full table-auto border-separate border-spacing-0 text-[14px] leading-5">
            <thead className="sticky top-0 z-10 bg-card">
              <tr>
                {columns.map((column, index) => (
                  <th key={index} scope="col" className="px-4 py-2.5 align-bottom font-semibold" style={{ textAlign: column.align ?? (direction === "rtl" ? "right" : "left") }}>
                    <div className="break-words [overflow-wrap:anywhere]" dir="auto">{column.content ?? (column.text || t("table.column", { number: index + 1 }))}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {columns.map((column, index) => {
                    const cell = row[index];
                    return (
                      <td key={index} className="border-t-[0.5px] border-ink/[0.07] px-4 py-2.5 align-top tabular-nums" style={{ textAlign: cell?.align ?? column.align ?? (direction === "rtl" ? "right" : "left") }}>
                        <div dir="auto" className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{cell?.content ?? cell?.text}</div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && <p className="p-8 text-center text-sm text-ink-secondary">{t("table.empty")}</p>}
        </div>
      </div>
    </div>
  );
}
