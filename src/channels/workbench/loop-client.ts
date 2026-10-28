/** This factory is serialized into the Workbench browser bundle; keep all runtime helpers inside it. */
export interface WorkbenchLoopView {
  loopId: string; goal: string; status: string; revision: number; nextWakeAt: number | null;
  summary: string; updatedAt: number; lastError?: string | null; resources?: string[];
}
interface LoopNode {
  ownerDocument: LoopDocument; textContent: string | null; className: string; hidden: boolean;
  dataset: Record<string, string>; replaceChildren(...nodes: LoopNode[]): void;
  append(...nodes: LoopNode[]): void; remove(): void; setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: (event: { preventDefault(): void }) => void): void;
}
interface LoopDocument {
  createElement(tag: "textarea"): LoopNode & { name: string; rows: number; maxLength: number; required: boolean; placeholder: string; value: string };
  createElement(tag: "button"): LoopNode & { type: string; disabled: boolean };
  createElement(tag: "a"): LoopNode & { href: string; target: string; rel: string };
  createElement(tag: string): LoopNode;
}
export interface WorkbenchLoopPanelOptions {
  container: LoopNode;
  request(path: string, options?: { method: string; body: Record<string, unknown> }): Promise<unknown>;
  delay?(callback: () => void, ms: number): unknown;
  cancel?(timer: unknown): void;
}
export function createWorkbenchLoopPanel(options: WorkbenchLoopPanelOptions) {
  const host = options.container, document = host.ownerDocument;
  const delay = options.delay ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const cancel = options.cancel ?? ((timer: unknown) => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>));
  const nodes = new Map<string, LoopNode>(), records = new Map<string, WorkbenchLoopView>();
  const labels: Record<string, string> = { active: "执行中", running: "正在检查", queued: "排队中", sleeping: "等待下次检查", waiting: "等待下次检查", waiting_for_input: "等待你回答", waiting_for_approval: "等待你批准", pausing: "正在暂停", paused: "已暂停", stopping: "正在停止", stopped: "已停止", completed: "已完成", blocked: "需要处理", failed: "执行失败" };
  let conversation: string | null = null, generation = 0, timer: unknown = null, disposed = false, busy = false;
  const title = document.createElement("strong"); title.textContent = "持续任务";
  const notice = document.createElement("p"); notice.className = "hint"; notice.setAttribute("role", "status");
  const cards = document.createElement("div"); cards.className = "loop-cards";
  const form = document.createElement("form"); form.className = "loop-create"; form.hidden = true;
  const goal = document.createElement("textarea"); goal.name = "loop-goal"; goal.rows = 2; goal.maxLength = 8192; goal.required = true; goal.placeholder = "交给 Agent 一个持续目标，例如持续跟进项目 issue"; goal.setAttribute("aria-label", "持续任务目标");
  const start = document.createElement("button"); start.type = "submit"; start.className = "quiet-btn"; start.textContent = "创建持续任务";
  form.append(goal, start); host.replaceChildren(title, notice, cards, form); host.hidden = true;
  const base = () => "/conversations/" + encodeURIComponent(conversation!) + "/loops";
  const live = (epoch: number) => !disposed && generation === epoch && conversation !== null;
  function schedule(epoch: number) {
    if (timer !== null) cancel(timer);
    if (live(epoch)) timer = delay(() => { timer = null; void refresh(); }, 5000);
  }
  function text(tag: string, value: string) { const node = document.createElement(tag); node.textContent = value; return node; }
  function valid(value: unknown): value is WorkbenchLoopView {
    if (!value || typeof value !== "object") return false;
    const row = value as WorkbenchLoopView;
    return typeof row.loopId === "string" && typeof row.goal === "string" && typeof row.status === "string"
      && Number.isSafeInteger(row.revision) && row.revision > 0 && typeof row.summary === "string"
      && (row.nextWakeAt === null || Number.isFinite(row.nextWakeAt));
  }
  function render(row: WorkbenchLoopView) {
    const previous = records.get(row.loopId); if (previous && previous.revision > row.revision) return;
    records.set(row.loopId, row);
    let card = nodes.get(row.loopId);
    if (!card) { card = document.createElement("article"); card.className = "loop-card"; card.dataset.loopId = row.loopId; nodes.set(row.loopId, card); cards.append(card); }
    const copy = [text("strong", row.goal), text("p", labels[row.status] ?? row.status)];
    if (row.summary) copy.push(text("p", row.summary));
    if (row.nextWakeAt !== null) copy.push(text("small", "下次检查：" + new Date(row.nextWakeAt).toLocaleString()));
    if (row.lastError) copy.push(text("p", "需要处理：" + row.lastError));
    if (Array.isArray(row.resources)) for (const resource of row.resources) {
      try { const url = new URL(resource); if (url.protocol !== "https:" && url.protocol !== "http:") continue; const link = document.createElement("a"); link.href = url.href; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = resource; copy.push(link); } catch { /* plain context is kept in the goal */ }
    }
    const controls = document.createElement("div"); controls.className = "loop-controls";
    const terminal = ["completed", "stopped"].includes(row.status);
    const actions = terminal ? [] : row.status === "blocked" || row.status === "failed" ? [["stop", "停止"]] : row.status === "paused" ? [["resume", "继续"], ["stop", "停止"]] : [["wake", "立即检查"], ["pause", "暂停"], ["stop", "停止"]];
    for (const [action, label] of actions) {
      const button = document.createElement("button"); button.type = "button"; button.className = "quiet-btn"; button.textContent = label!; button.dataset.loopAction = action!;
      button.disabled = busy || row.status === "stopping" || row.status === "pausing";
      button.addEventListener("click", () => { void control(row.loopId, action!); }); controls.append(button);
    }
    card.replaceChildren(...copy, controls);
  }
  function fail(error: unknown) { notice.textContent = error instanceof Error ? error.message : "持续任务暂不可用，请稍后重试。"; }
  async function refresh() {
    const epoch = generation; if (!live(epoch)) return;
    try {
      const payload = await options.request(base()) as { loops?: unknown[]; enabled?: boolean };
      if (!live(epoch)) return;
      if (!Array.isArray(payload?.loops) || payload.loops.some(row => !valid(row))) throw Error("持续任务返回格式异常。");
      const keep = new Set<string>();
      for (const row of payload.loops as WorkbenchLoopView[]) { keep.add(row.loopId); render(row); }
      for (const [id, node] of nodes) if (!keep.has(id)) { node.remove(); nodes.delete(id); records.delete(id); }
      host.hidden = false; form.hidden = payload.enabled !== true; notice.textContent = payload.loops.length ? "" : payload.enabled ? "Agent 自主决定检查与处理方式，你可以随时暂停或停止。" : "该 Agent 尚未开启持续任务能力。";
    } catch (error) {
      if (!live(epoch)) return;
      if ([401, 403, 404].includes((error as { status?: number })?.status ?? 0)) { cards.replaceChildren(); nodes.clear(); records.clear(); form.hidden = true; }
      host.hidden = false; fail(error);
    } finally { if (live(epoch)) schedule(epoch); }
  }
  async function control(id: string, action: string) {
    const epoch = generation, row = records.get(id); if (!row || !live(epoch) || busy) return;
    busy = true; render(row);
    try {
      const result = await options.request(base() + "/" + encodeURIComponent(id) + "/" + action, { method: "POST", body: { expectedRevision: row.revision } }) as { loop?: unknown };
      if (!live(epoch)) return;
      if (!valid(result?.loop)) throw Error("持续任务返回格式异常。");
      render(result.loop); notice.textContent = "";
    } catch (error) { if (live(epoch)) { fail(error); void refresh(); } }
    finally { if (live(epoch)) { busy = false; const current = records.get(id); if (current) render(current); } }
  }
  form.addEventListener("submit", (event: { preventDefault(): void }) => {
    event.preventDefault(); const epoch = generation, target = goal.value.trim(); if (!target || !live(epoch) || busy || form.hidden) return;
    busy = true; start.disabled = true;
    void (async () => {
      try {
        const result = await options.request(base(), { method: "POST", body: { goal: target } }) as { loop?: unknown };
        if (!live(epoch)) return;
        if (!valid(result?.loop)) throw Error("持续任务返回格式异常。");
        render(result.loop); goal.value = ""; notice.textContent = "";
      } catch (error) { if (live(epoch)) fail(error); }
      finally { if (live(epoch)) { busy = false; start.disabled = false; } }
    })();
  });
  return {
    async select(id: string | null) {
      generation++; if (timer !== null) cancel(timer); timer = null;
      conversation = id; busy = false; start.disabled = false; goal.value = ""; notice.textContent = "";
      nodes.clear(); records.clear(); cards.replaceChildren(); form.hidden = true; host.hidden = id === null;
      if (id !== null) await refresh();
    },
    refresh,
    dispose() { disposed = true; generation++; conversation = null; if (timer !== null) cancel(timer); nodes.clear(); records.clear(); host.replaceChildren(); host.hidden = true; },
  };
}
export const workbenchLoopBrowserSource = "(" + createWorkbenchLoopPanel.toString() + ")";
