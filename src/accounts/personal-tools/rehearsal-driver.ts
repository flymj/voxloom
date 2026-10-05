import type { PersonalActionDriver, PersonalExecutionEvent } from "./action-driver.ts";
import { catalogAction } from "./control-validation.ts";

/**
 * Rehearsal mode (演练模式): the owner rehearses the whole personal-task flow with no DWS, no credentials and no real
 * operation. The mode is chosen once, when the service is constructed, and never changes afterwards.
 */
export const REHEARSAL_ENV = "VOXLOOM_PERSONAL_REHEARSAL";
export const REHEARSAL_DATA_NOTICE = "演练数据，非真实结果";
export const REHEARSAL_WRITE_NOTICE = "演练：未执行任何真实操作";
/** Fixed text: it never echoes the offending value. */
export const REHEARSAL_INVALID_WARNING = `${REHEARSAL_ENV} 的值无效（只接受 1 或留空），已忽略，演练模式保持关闭。`;

/**
 * Pure. `option` (an explicit host setting) wins over the environment. Only the exact value "1" turns the environment
 * switch on; any other non-empty value is refused with {@link REHEARSAL_INVALID_WARNING} and treated as off.
 */
export function resolvePersonalRehearsal(env: Readonly<Record<string, string | undefined>>, option: boolean | undefined): { enabled: boolean; warning: string | null } {
  if (option !== undefined) return { enabled: option === true, warning: null };
  const value = env[REHEARSAL_ENV];
  if (value === undefined || value === "") return { enabled: false, warning: null };
  if (value === "1") return { enabled: true, warning: null };
  return { enabled: false, warning: REHEARSAL_INVALID_WARNING };
}

function completed(result: Record<string, unknown>): PersonalExecutionEvent {
  return { kind: "completed", payload: { result } } as PersonalExecutionEvent;
}
function sample(actionId: string): Record<string, unknown> {
  const base = { rehearsal: true, notice: REHEARSAL_DATA_NOTICE };
  switch (actionId) {
    case "dws.doc.search": return { ...base, items: [{ title: "示例文档（演练）", url: "https://example.invalid/rehearsal" }] };
    case "dws.doc.fetch": return { ...base, title: "示例文档（演练）", url: "https://example.invalid/rehearsal", content: "这是演练用的示例正文，不是真实文档内容。" };
    case "a1.workitem.get": return { ...base, title: "示例工作项（演练）", status: "示例状态" };
    case "a1.ci.run.get": return { ...base, title: "示例流水线运行（演练）", status: "示例状态" };
    case "acode.project.get": return { ...base, title: "示例代码项目（演练）" };
    default: return base;
  }
}

/**
 * The only driver a rehearsal service has. It handles every catalog action, is pure (no process, no file, no network, no
 * credential, no store access) and never declares `releasesOperation`: the parent port performs the single release itself,
 * which consumes a write's approval and burns the one-shot fence exactly as for a real operation.
 *
 * The parent port calls it only after the normal authorization path (owner approval for a write), so a write that was
 * rejected, expired or never approved never reaches it.
 */
export function createRehearsalActionDriver(): PersonalActionDriver {
  const driver: PersonalActionDriver = {
    async *execute(input) {
      let actionId: string;
      try { actionId = catalogAction(input.action.actionId).actionId; }
      catch { yield { kind: "failed", payload: { error_code: "personal_action_invalid" } } as PersonalExecutionEvent; return; }
      if (input.signal.aborted) { yield { kind: "failed", payload: { error_code: "personal_authorization_aborted" } } as PersonalExecutionEvent; return; }
      yield actionId === "dws.todo.self.create"
        ? completed({ rehearsal: true, executed: false, notice: REHEARSAL_WRITE_NOTICE })
        : completed(sample(actionId));
    },
  };
  return Object.freeze(driver);
}
