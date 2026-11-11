import { memo } from "react";
import { DaySeparator } from "@/components/DaySeparator";
import type { DateRowModel } from "../../state/view-models.ts";
import { noteRender } from "./render-probe.ts";
import { sameRow } from "./same-row.ts";

function DateRowView({ row }: { row: DateRowModel }) {
  noteRender(row.key);
  return <DaySeparator label={row.label} />;
}

export const DateRow = memo(DateRowView, (previous, next) => sameRow(previous.row, next.row));
