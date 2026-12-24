import { PLATFORM_DEFAULT_MODEL_ID } from "../config/managed-model-selection.ts";

export const DEFAULT_AGENT_NAME = "Assistant";

async function api(origin: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${origin}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(init.headers as Record<string, string> | undefined) } });
}

/** The name of the account's Agent, creating the default one (through the MCP `create_agent` tool) when there is none. */
export async function ensureDefaultAgent(origin: string, token: string, ownerAccountId: string, modelIsReady: boolean): Promise<string | null> {
  const listed = await api(origin, token, "/api/agent/v1/agents");
  if (listed.status !== 200) return null; // never create a second Agent because a listing failed
  {
    const agents = ((await listed.json()) as { agents?: Array<Record<string, any>> }).agents ?? [];
    const own = agents.find(agent => agent.ownerAccountId === ownerAccountId);
    if (own !== undefined) return String(own.name ?? own.displayName ?? own.agentId);
  }
  // Omitting the model takes the platform default; without a shared model that is refused, so name the sentinel: the Agent
  // follows the default once it exists and its runs fail with `personal_model_unavailable` until then.
  const args: Record<string, unknown> = { idempotencyKey: crypto.randomUUID(), name: DEFAULT_AGENT_NAME, ...(modelIsReady ? {} : { model: PLATFORM_DEFAULT_MODEL_ID }) };
  const response = await api(origin, token, "/api/mcp/v1", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: args } }) });
  const result = ((await response.json().catch(() => null)) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } } | null)?.result;
  if (response.status !== 200 || result === undefined || result.isError === true) return null;
  try { return String((JSON.parse(result.content?.[0]?.text ?? "{}") as { name?: string }).name ?? DEFAULT_AGENT_NAME); } catch { return DEFAULT_AGENT_NAME; }
}
