import { ERROR_CODES } from "./constants.ts";

/** A failed call. `code` is one of ERROR_CODES for anything the server sent, or CLIENT_ERROR_CODES for what the SDK raised itself; unknown codes pass through. */
export class AgentApiError extends Error {
  code: string;
  /** The HTTP status; 0 when no response was received (network failure, lost event stream). */
  status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "AgentApiError";
    this.code = code;
    this.status = status;
  }
}

/** Non-2xx bodies are `{code, message}`; anything else becomes `internal_error`. */
export async function errorFromResponse(response: Response): Promise<AgentApiError> {
  let code = "internal_error";
  let message = `The server answered ${response.status}.`;
  try {
    const body: unknown = JSON.parse(await response.text());
    if (typeof body === "object" && body !== null) {
      const record = body as Record<string, unknown>;
      if (typeof record.code === "string" && record.code !== "") {
        code = record.code;
        if (typeof record.message === "string") message = record.message;
      }
    }
  } catch { /* unparseable: keep the defaults */ }
  return new AgentApiError(code, message, response.status);
}

export const isKnownErrorCode = (code: string): boolean => (ERROR_CODES as readonly string[]).includes(code);
