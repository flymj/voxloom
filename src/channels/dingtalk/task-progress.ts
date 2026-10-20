/** Five stable native fields; these never enter the streaming Markdown body. */
export function taskProgressParams(lines: readonly string[]): Record<string, string> {
  if (lines.length > 5 || lines.some(line => line.length > 120)) throw new Error("invalid_task_progress");
  return Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`progressLine${i + 1}`, lines[i] ?? ""]));
}
