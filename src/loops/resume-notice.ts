/**
 * Host notice appended to the first cycle after an owner resumes a blocked continuous task.
 * The retained reason is host-written English; only known reasons map to a fixed Chinese phrase, and anything else
 * (including `Channel admission failed: <untrusted detail>`) collapses to a generic phrase so no raw text reaches the model.
 */
const KNOWN: ReadonlyArray<readonly [string, string]> = [
  ["Run outcome requires reconciliation", "上一轮运行的结果无法确认"],
  ["Run admission requires reconciliation", "上一轮的启动结果无法确认"],
  ["Run ended without a wait or completion intent", "上一轮结束时没有给出等待或完成的结论"],
  ["Execution authority revoked", "执行授权曾被撤销"],
];
export function blockReasonPhrase(reason: string): string {
  const known = KNOWN.find(([english]) => reason === english);
  if (known) return known[1];
  if (reason.startsWith("Channel admission failed")) return "上一轮未能通过渠道准入";
  return "上一轮异常中断";
}
export function loopResumeNotice(reason: string | null): string {
  return reason === null ? "" : `\n\n【系统提示】上一轮未能确认结果（原因：${blockReasonPhrase(reason)}）。继续之前，先核对上一轮可能已经执行的外部操作，不要重复已生效的动作。`;
}
