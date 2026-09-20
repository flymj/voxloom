export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface ParsedOptions {
  values: Map<string, string>;
  flags: Set<string>;
}

export type { ParsedOptions };

export function optionName(token: string): string {
  return token.split("=", 1)[0] ?? token;
}

export function parseOptions(
  args: readonly string[],
  valueNames: readonly string[],
  flagNames: readonly string[] = [],
  emptyValueNames: readonly string[] = [],
): ParsedOptions {
  const allowedValues = new Set(valueNames);
  const allowedFlags = new Set(flagNames);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith("--")) throw new Error(`unexpected argument ${token}`);
    const name = optionName(token);
    if (allowedFlags.has(name)) {
      if (token.includes("=")) throw new Error(`${name} does not accept a value`);
      flags.add(name);
      continue;
    }
    if (!allowedValues.has(name)) throw new Error(`unknown option ${name}`);
    if (values.has(name)) throw new Error(`duplicate option ${name}`);
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : null;
    const value = inline ?? args[++index];
    if (value === undefined || value.startsWith("--") || (value === "" && !emptyValueNames.includes(name))) {
      throw new Error(`${name} requires a value`);
    }
    values.set(name, value);
  }
  return { values, flags };
}

export function required(options: ParsedOptions, name: string): string {
  const value = options.values.get(name)?.trim() ?? "";
  if (value === "") throw new Error(`${name} is required`);
  return value;
}

export function success(value: unknown, json: boolean, stderr = ""): CliResult {
  return {
    code: 0,
    stdout:
      typeof value === "string" && !json
        ? value
        : JSON.stringify(value, null, json ? 0 : 2),
    stderr,
  };
}
