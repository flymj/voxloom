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
  /** Host-set only: the account is listed in the platform `operatorAccounts` setting. Never read from a request or from tool arguments. */
  operator?: true;
  /** Host-set only: the MCP access token's expiry (ms epoch), for `server_info.credential`. */
  credentialExpiresAt?: number;
  /** Host-set only: the call came from the parent over the trusted worker channel. */
  worker?: true;
  /** Where the call entered; absent means "mcp". `chat` is a model in a conversation, `app` the owner's own app through a Change. */
  channel?: "mcp" | "chat" | "app";
  /** Host-set only: the parent re-runs a frozen call the owner approved (tenant tools). A worker honours it only with its private token. */
  ownerConfirmed?: true;
  /** Host-set only: the parent runs in personal host-env mode and allows canonical localPath skill imports. Honoured only with the worker token. */
  allowLocalSkillPath?: true;
}

export type McpPrincipal = ControlPrincipal;
