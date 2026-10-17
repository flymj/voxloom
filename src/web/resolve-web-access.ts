/** The per-conversation switch. `inherit` follows the operator setting (settings.json `webAccessEnabled`). */
export type InstallationWebAccess = "inherit" | "on" | "off";

export type WebAccessSource = "installation" | "settings" | "host_unsupported" | "binding_inactive";

export interface WebAccessResolution {
  effective: boolean;
  source: WebAccessSource;
}

export function isInstallationWebAccess(value: unknown): value is InstallationWebAccess {
  return value === "inherit" || value === "on" || value === "off";
}

/**
 * The single decision point for public web tools on a run. Evaluated when a run is prepared, never cached:
 * a binding that is not active or a host without the web MCP always wins; then an explicit installation
 * `on`/`off`; otherwise the operator setting. `installation: null` means the run has no conversation
 * installation (local workbench, scheduler) and follows the operator setting.
 */
export function resolveWebAccess(input: {
  settingsEnabled: boolean;
  installation: InstallationWebAccess | null;
  hostSupports: boolean;
  bindingActive: boolean;
}): WebAccessResolution {
  if (!input.bindingActive) return { effective: false, source: "binding_inactive" };
  if (!input.hostSupports) return { effective: false, source: "host_unsupported" };
  if (input.installation === "on" || input.installation === "off") {
    return { effective: input.installation === "on", source: "installation" };
  }
  return { effective: input.settingsEnabled, source: "settings" };
}
