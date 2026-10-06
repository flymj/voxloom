import { button, el, note } from "../../ui/dom.ts";
import { oneOf, record } from "../personal-account/metadata.ts";
import type { TaskView } from "./model.ts";

export type PublishTarget = "conversation" | "robot";
export type PublishTargetState = "available" | "queued" | "sent" | "failed";
export interface PublishState { available: boolean; digest: string | null; targets: { target: PublishTarget; state: PublishTargetState }[] }
/** Reads and sends the explicit publication of a private result; `alive` ends the view's reads when the detail is gone. */
export interface PublishInput {
  alive(): boolean;
  load(): Promise<unknown>;
  /** Shows the exact text and the target; true only when the owner confirmed. */
  confirm(target: PublishTarget, text: string): Promise<boolean>;
  send(target: PublishTarget, digest: string): Promise<unknown>;
}

/** Strict read of GET /personal-tasks/:id/publish. A malformed answer is an error, never a guess. */
export function publishState(value: unknown): PublishState {
  const row = record(value);
  if (typeof row.available !== "boolean") throw new Error("Invalid publish state");
  const digest = row.digest === null ? null : typeof row.digest === "string" && /^[a-f0-9]{64}$/.test(row.digest) ? row.digest : (() => { throw new Error("Invalid publish state"); })();
  if (!Array.isArray(row.targets) || row.targets.length > 2) throw new Error("Invalid publish state");
  const targets = row.targets.map(item => { const target = record(item); return { target: oneOf(target.target, ["conversation", "robot"] as const), state: oneOf(target.state, ["available", "queued", "sent", "failed"] as const) }; });
  return { available: row.available, digest, targets };
}

const targetLabels: Record<PublishTarget, [string, string]> = { conversation: ["发布到群", "群"], robot: ["发布到机器人", "机器人"] };
const stateLabels: Record<Exclude<PublishTargetState, "available">, string> = { queued: "已排队", sent: "已发送", failed: "发送失败" };

/** 「发布结果」: only for a completed task whose result was kept private; state is read once, and a failed read shows nothing. */
export function publishSection(task: TaskView, input: PublishInput | undefined): HTMLElement | null {
  if (!input || task.state !== "completed" || task.result === null) return null;
  const text = task.result.text, box = el("section", "operations publish-result");
  box.hidden = true;
  let busy = false;
  const render = (state: PublishState) => {
    const shown = state.targets.filter(item => item.state !== "available" || (state.available && state.digest !== null));
    box.replaceChildren(); box.hidden = shown.length === 0;
    if (!shown.length) return;
    box.append(el("h3", "", "发布结果"), note("此任务使用了个人数据，结果已保留为仅本人可见。只有你确认后，才会把这份结果原文发到群或机器人。"));
    const row = el("div", "task-actions");
    for (const item of shown) {
      if (item.state !== "available") { row.append(el("span", "publish-state", targetLabels[item.target][1] + "：" + stateLabels[item.state])); continue; }
      row.append(button(targetLabels[item.target][0], () => { void publish(item.target, state.digest!); }, "button"));
    }
    box.append(row);
  };
  const publish = async (target: PublishTarget, digest: string) => {
    if (busy || !input.alive()) return;
    busy = true;
    try {
      if (!await input.confirm(target, text) || !input.alive()) return;
      const next = publishState(await input.send(target, digest));
      if (input.alive()) render(next);
    } catch { if (input.alive()) box.append(note("发布没有完成，请稍后重试。")); } finally { busy = false; }
  };
  void input.load().then(value => { if (input.alive()) render(publishState(value)); }, () => { /* No state, no section. */ }).catch(() => { /* A malformed state shows nothing. */ });
  return box;
}
