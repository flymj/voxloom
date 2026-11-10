/** The final-delivery model receives the checked answer rather than the task transcript. */
export function checkedDeliveryAnswer(messages: readonly { role?: unknown; content?: unknown }[], tools: readonly unknown[] = []): string | null {
  if (tools.length !== 0) return null;
  const last = messages.findLast(message => message.role === "user");
  if (typeof last?.content !== "string") return null;
  try {
    const value = JSON.parse(last.content);
    return typeof value?.checked_task_answer === "string" ? value.checked_task_answer : null;
  } catch { return null; }
}
