import { ERROR_CODES } from "./constants.ts";

/** A failed call. `code` is one of ERROR_CODES for anything the server sent, or CLIENT_ERROR_CODES for what the SDK raised itself; unknown codes pass through. */
export class AgentApiError extends Error {
  code: string;
  /** The HTTP status; 0 when no response was received (network failure, lost event stream). */
  status: number;
  /** The tool's own machine code when a tool refused a Change (`default_model_unavailable`, ...): match on this, not on a message prefix. */
  toolCode?: string;
  /** Numbers the server attached to a refusal (SDK 1.4.21: `received` on `offset_mismatch`, `size`, `maxFileBytes`, `usedBytes`, `quotaBytes` on file refusals). */
  details?: Record<string, unknown>;
  constructor(code: string, message: string, status: number, toolCode?: string, details?: Record<string, unknown>) {
    super(message);
    if (details !== undefined) this.details = details;
    if (toolCode !== undefined) this.toolCode = toolCode;
    this.name = "AgentApiError";
    this.code = code;
    this.status = status;
  }
}

/** Non-2xx bodies are `{code, message}`; anything else becomes `internal_error`. */
export async function errorFromResponse(response: Response): Promise<AgentApiError> {
  let code = "internal_error";
  let message = `The server answered ${response.status}.`;
  let toolCode: string | undefined;
  let extra: Record<string, unknown> | undefined;
  try {
    const body: unknown = JSON.parse(await response.text());
    if (typeof body === "object" && body !== null) {
      const record = body as Record<string, unknown>;
      if (typeof record.code === "string" && record.code !== "") {
        code = record.code;
        if (typeof record.message === "string") message = record.message;
        const details = record.details;
        if (typeof details === "object" && details !== null && typeof (details as { toolCode?: unknown }).toolCode === "string") { toolCode = (details as { toolCode: string }).toolCode; extra = details as Record<string, unknown>; }
      }
    }
  } catch { /* unparseable: keep the defaults */ }
  return new AgentApiError(code, message, response.status, toolCode, extra);
}

export const isKnownErrorCode = (code: string): boolean => (ERROR_CODES as readonly string[]).includes(code);
