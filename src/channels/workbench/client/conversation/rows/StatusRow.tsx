import { memo } from "react";
import { StatusActivityRow } from "@/components/StatusActivityRow";
import { taskLabel, type StatusRowModel } from "../../state/view-models.ts";
import { useClock } from "../use-clock.ts";
import { noteRender } from "./render-probe.ts";
import { sameRow } from "./same-row.ts";
import { SenderLine } from "./SenderLine.tsx";

function StatusRowView({ row }: { row: StatusRowModel }) {
  noteRender(row.key);
  const { task } = row;
  const now = useClock(task?.state === "running");
  const running = task?.state === "running";
  return (
    <article data-row="status" className="flex w-full flex-col items-start">
      <SenderLine actorId={row.actorId} name={row.name} />
      <StatusActivityRow
        label={task ? taskLabel(task, now) : row.label}
        {...(running && task?.step ? { step: task.step } : {})}
        {...(running && task?.recent ? { recent: task.recent.slice(0, 3) } : {})}
      />
    </article>
  );
}

export const StatusRow = memo(StatusRowView, (previous, next) => sameRow(previous.row, next.row));
