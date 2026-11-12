export function parseWorkbenchMention(
  text: string,
): { token: string; rest: string } | null {
  const match = text.trim().match(/^@([^\s@]+)\s+([\s\S]+)$/u);
  if (match === null) return null;
  const rest = match[2]!.trim();
  if (rest === "") return null;
  return { token: match[1]!, rest };
}
