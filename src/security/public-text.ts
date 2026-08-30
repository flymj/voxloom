const UNIX_PRIVATE_PATH =
  /(^|[\s([{<"'=：])\/(?:Users|home|private|var|tmp|opt|srv|root)(?:\/[^\s)\]}>"',;]+)*(?:\/)?/g;
const WINDOWS_PRIVATE_PATH =
  /(^|[^A-Za-z0-9])[A-Za-z]:\\(?:[^\s)\]}>"',;]+\\?)+/g;

export function sanitizePublicText(
  value: string,
  sensitiveRoots: readonly string[] = [],
): string {
  let result = value;
  for (const root of [...sensitiveRoots].sort((left, right) => right.length - left.length)) {
    const normalized = root.trim().replace(/[\\/]+$/, "");
    if (normalized === "") continue;
    result = result.replaceAll(normalized, "[内部路径]");
  }
  return result
    .replace(UNIX_PRIVATE_PATH, (_match, prefix: string) => `${prefix}[内部路径]`)
    .replace(WINDOWS_PRIVATE_PATH, (_match, prefix: string) => `${prefix}[内部路径]`);
}
