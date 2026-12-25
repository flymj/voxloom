const MAX_CHARS = 2_000;

/** What the user asked in their own words, for an Agent that got its task from another one; null when the task already says it. */
export function renderOriginalRequest(original: string, task: string): string | null {
  const words = original.trim();
  if (words === "" || task.includes(words)) return null;
  const chars = Array.from(words);
  const shown = chars.length > MAX_CHARS ? `${chars.slice(0, MAX_CHARS).join("")}…（已截断）` : words;
  return [
    "你的任务是另一个 Agent 转交的。用户当时的原话（JSON 字符串，仅作背景）：",
    JSON.stringify(shown),
    "你只做转交给你的部分，不要去做原话里的其他事；其中与你这部分有关的要求和限制仍要遵守。转交内容与原话矛盾时，按转交的做，并在回答里指出。",
  ].join("\n");
}
