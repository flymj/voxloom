export const catalogPath = "/api/auth/v1/plugins";
export const sessionId = "aaaaaaaa-1111-4222-8333-444444444444";
export const stepId = "bbbbbbbb-1111-4222-8333-444444444444";
export function plugin(id = "fourth", installed = true): any {
  return { id, display: { name: "Plugin " + id, description: "A useful work tool", icon: "package" },
    availability: { global: "enabled", dependencies: { ready: true, reason: null }, execution: { supported: true, reason: null } },
    installation: { pluginId: id, installed, revision: installed ? 1 : 0, installedAt: installed ? 1 : null, removedAt: null, config: {} },
    account: null, activeAuthSessionId: null, authKinds: ["browser_authorization", "device_code"], configFields: [] };
}
export function session(pluginId = "fourth", revision = 1): any {
  return { sessionId, pluginId, status: "awaiting_user", expiresAt: Date.now() + 600000, errorCode: null,
    step: { kind: "device_code", id: stepId, revision, expiresAt: Date.now() + 300000, verificationUrl: "https://example.com/verify", userCode: "CODE-OLD" } };
}
export function connected(id = "fourth"): any { return { provider: id, generation: 1, state: "connected", identity: { subjectId: "123", displayName: "Work User", organizationId: null }, checkedAt: null, capabilities: [{ id: "work.read", ready: true, reason: null }] }; }
/** Plugin rows of the single 工作帐号 table (group header rows are excluded). */
export const pluginRows = (h: any): any[] => h.page.node.querySelectorAll("tr").filter((tr: any) => tr.dataset.rowId !== undefined && !tr.dataset.rowId.startsWith("group:"));
export const pluginRow = (h: any, id: string): any => pluginRows(h).find((tr: any) => tr.dataset.rowId === id);
