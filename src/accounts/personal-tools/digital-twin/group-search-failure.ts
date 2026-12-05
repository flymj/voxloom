// The public DWS CLI may put diagnostics on either stream. Inspect only a bounded error
// envelope (or a failing CLI diagnostic), then discard everything except a fixed code.
export type DwsSearchFailure = "twin_dws_search_auth_rejected" | "twin_dws_search_network_unavailable" | "twin_dws_command_failed";
const auth = "twin_dws_search_auth_rejected", network = "twin_dws_search_network_unavailable", unknown = "twin_dws_command_failed";
const object = (v:unknown):v is Record<string,unknown> => !!v && typeof v==="object" && !Array.isArray(v);
const field = (v:unknown):string => typeof v==="string" && v.length<=16_384?v:"";
function code(value:unknown):DwsSearchFailure|null {
  switch(value) {
    case "invalidParameter.authCode.notFound": case "AUTH_TOKEN_EXPIRED": case "AUTH_NOT_CONFIGURED": return auth;
    case "NETWORK_TIMEOUT": case "NETWORK_UNREACHABLE": return network;
    default: return null;
  }
}
function message(value:unknown):DwsSearchFailure|null {
  const text=field(value);
  // The OAuth exchange may itself fail due to transport. Only the exact rejection identifies auth.
  if(/\bMCP token exchange failed:\s*invalidParameter\.authCode\.notFound(?=$|[\s,;:)\]])/u.test(text))return auth;
  const tag=/^\s*(?:Error:\s*)?\[(AUTH_TOKEN_EXPIRED|AUTH_NOT_CONFIGURED|NETWORK_TIMEOUT|NETWORK_UNREACHABLE)\](?:\s|$)/u.exec(text);
  if(tag)return code(tag[1]);
  // Go transport errors can be wrapped by "resolve access token" without carrying a DWS code.
  if(/(?:^|:\s*)(?:context deadline exceeded(?:\s*\(|$)|net\/http: TLS handshake timeout\b|dial (?:tcp|udp)(?:4|6)?(?::\s+| )[^\n]{1,1024}: (?:i\/o timeout|connect: (?:connection refused|network is unreachable)|(?:no such host|server misbehaving))\b)/u.test(text))return network;
  return null;
}
function inspect(raw:string, failed:boolean):DwsSearchFailure|null {
  if(typeof raw!=="string" || !raw || Buffer.byteLength(raw)>65_536)return null;
  const text=raw.trim();
  let parsed:unknown;
  try {parsed=JSON.parse(text);}catch {
    // Do not scan arbitrary JSON fragments, group titles, CLI logs, or successful stderr warnings.
    if(!failed || !/^(?:Error:\s*|\[(?:AUTH_|NETWORK_)|resolve access token\b|MCP token exchange failed:|dial (?:tcp|udp)\b|context deadline exceeded\b)/u.test(text))return null;
    return message(text);
  }
  if(!object(parsed))return null;
  const e=object(parsed.error)?parsed.error:undefined;
  // Standalone error envelopes from this command only. A result row never supplies an error class.
  if(e) {
    if(Array.isArray(parsed.chats) || Array.isArray(parsed.groups) || parsed.success===true)return unknown;
    return code(e.server_error_code) ?? code(e.reason) ?? code(e.code) ?? message(e.message) ?? message(e.cause) ?? unknown;
  }
  if(parsed.success===false)return code(parsed.code) ?? message(parsed.message) ?? unknown;
  return null;
}
export function classifyDwsSearchFailure(stdout:string,stderr:string,failed:boolean):DwsSearchFailure|null {
  const out=inspect(stdout,failed);
  const err=failed?inspect(stderr,true):null;
  return out && out!==unknown?out:err ?? out ?? (failed?unknown:null);
}
