/** The authenticated caller of a control-plane tool, whatever transport (MCP bearer, worker header, in-chat) carried it. */
export interface ControlPrincipal {
  userId: string;
  displayName: string;
  /** Explicit credential authority; legacy/missing rows are management. */
  preset?: "usage" | "management";
  /** No personal token: read-only discovery of published Agents; every stateful operation requires authentication. */
  anonymous?: true;
  /** A recoverable anonymous task session, admitted only through an entry's explicit anonymous execution grant. */
  guest?: true;
  /** Where the call entered; absent means "mcp". */
  channel?: "mcp" | "chat";
}

export type McpPrincipal = ControlPrincipal;
