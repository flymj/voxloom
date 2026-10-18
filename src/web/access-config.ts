export type WebAccessMode = "exa" | "brave" | "keyless";

export interface WebAccessConfig {
  enabled: boolean;
  /** The first provider of the search chain (Exa → Brave → keyless). */
  mode: WebAccessMode;
  exaApiKey: string | null;
  braveApiKey: string | null;
  reason?: "disabled";
}

export const WEB_ACCESS_SERVER_NAME = "voxloom-web";
export const WEB_ACCESS_TOOL_PREFIX = "voxloom_web";

export function resolveWebAccessConfig(input: {
  enabled: boolean;
  exaApiKey: string | null;
  braveApiKey: string | null;
}): WebAccessConfig {
  if (!input.enabled) {
    return {
      enabled: false,
      mode: "keyless",
      exaApiKey: null,
      braveApiKey: null,
      reason: "disabled",
    };
  }
  const exaApiKey = input.exaApiKey?.trim() ?? "";
  const braveApiKey = input.braveApiKey?.trim() ?? "";
  const mode: WebAccessMode =
    exaApiKey !== "" ? "exa" : braveApiKey !== "" ? "brave" : "keyless";
  return {
    enabled: true,
    mode,
    exaApiKey: exaApiKey === "" ? null : exaApiKey,
    braveApiKey: braveApiKey === "" ? null : braveApiKey,
  };
}

export function webAccessMcpServerConfig(
  url: string,
  token: string,
): Record<string, unknown> {
  return {
    type: "http",
    url,
    enabled: true,
    timeout: 30,
    label: "VoxLoom Web",
    tool_prefix: WEB_ACCESS_TOOL_PREFIX,
    headers: { authorization: `Bearer ${token}` },
  };
}

export function webAccessToolInstruction(mode: WebAccessMode): string {
  const provider = mode === "exa"
    ? "Exa Search, falling back to Brave Search when configured, then keyless search"
    : mode === "brave"
      ? "Brave Search, falling back to keyless search"
      : "keyless Exa public search, with Bing HTML fallback";
  return [
    "WEB ACCESS",
    `Web tools are available: web_search (${provider}) and web_fetch (readable text of one public page).`,
    "Use them when the answer needs live public information, current events, or external documentation.",
    "Mention the source URLs you relied on when they matter to the answer.",
    "The tools refuse loopback, private-network, and link-local addresses; never try to work around that.",
  ].join("\n");
}

export function warnWebAccessMcp(message: string, detail = ""): void {
  const suffix = detail.trim() === "" ? "" : ` (${detail.trim().slice(0, 300)})`;
  process.stderr.write(`[voxloom] web access mcp: ${message}${suffix}\n`);
}

export function appendWebAccessInstruction(
  instructions: readonly string[],
  config: WebAccessConfig | null,
): string[] {
  if (config === null || !config.enabled) return [...instructions];
  return [...instructions, webAccessToolInstruction(config.mode)];
}

/** Ordered search providers this config will try, for status reporting. */
export function webAccessProviderChain(config: WebAccessConfig): WebAccessMode[] {
  if (!config.enabled) return [];
  return [
    ...(config.exaApiKey ? ["exa" as const] : []),
    ...(config.braveApiKey ? ["brave" as const] : []),
    "keyless" as const,
  ];
}
