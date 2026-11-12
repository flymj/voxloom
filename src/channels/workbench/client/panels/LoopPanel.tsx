import { useState } from "react";
import { BUTTON_PRIMARY, FIELD, Hint } from "@/components/field";
import { t } from "@/lib/i18n";
import { LoopCard } from "./LoopCard.tsx";
import { LOOP_GOAL_MAX } from "./loop-model.ts";
import type { Loops } from "./use-loops.ts";

/** The strip under the header: the conversation's continuous tasks and, where the Agent allows it, the form to start one. */
export function LoopPanel({ loops }: { loops: Loops }) {
  const [goal, setGoal] = useState("");
  const [resources, setResources] = useState("");
  const submit = async () => {
    if (await loops.create(goal, resources)) {
      setGoal("");
      setResources("");
    }
  };
  return (
    <section aria-label={t("wb.loop.title")} data-loop-panel="" className="flex max-h-[40dvh] shrink-0 flex-col gap-3 overflow-y-auto border-b border-edge bg-panel px-4 py-3">
      {loops.notice && <Hint live>{loops.notice}</Hint>}
      {loops.items.length > 0 && (
        <div className="flex flex-col gap-2">
          {loops.items.map((loop) => (
            <LoopCard key={loop.loopId} loop={loop} busy={loops.busy} onControl={(action) => { loops.control(loop.loopId, action).catch(() => {}); }} />
          ))}
        </div>
      )}
      {loops.enabled && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submit().catch(() => {});
          }}
          className="flex flex-col gap-2"
        >
          <textarea
            required
            rows={2}
            maxLength={LOOP_GOAL_MAX}
            name="loop-goal"
            aria-label={t("wb.loop.goalLabel")}
            placeholder={t("wb.loop.goalPlaceholder")}
            value={goal}
            onChange={(event) => setGoal(event.target.value)}
            className={FIELD}
          />
          <textarea
            rows={2}
            name="loop-resources"
            aria-label={t("wb.loop.resourcesLabel")}
            placeholder={t("wb.loop.resourcesLabel")}
            value={resources}
            onChange={(event) => setResources(event.target.value)}
            className={FIELD}
          />
          <div>
            <button type="submit" disabled={loops.busy || !goal.trim()} className={BUTTON_PRIMARY}>{t("wb.loop.create")}</button>
          </div>
        </form>
      )}
    </section>
  );
}
