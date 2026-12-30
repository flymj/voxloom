/**
 * Host control-plane helpers for symmetric A2A import, preview, card refresh, and invite management.
 * Keeps `bearerToken` out of tool args, receipts, logs, and worker IPC; validates URLs, TLS pins,
 * and private-LAN opt-ins consistently before any Agent record is written.
 */
import type { A2aInviteMetadata } from "../accounts/store.ts";
import { A2aPreviewError, type A2aPreviewResult, validateCardUrl } from "../accounts/personal-tools/a2a-client.ts";
import { normalizeCertPin } from "../accounts/personal-tools/a2a-tls.ts";
import { parseP2pA2aUrl, p2pA2aCardUrl } from "../p2p/a2a-card.ts";
import { normalizeRelayCertPin, normalizeRelayUrl } from "../p2p/crypto.ts";
import { isPublicKey } from "../groups/identity.ts";
import { ok, optionalBoolean, optionalString, parseAgentRef, requireString, toolError, type McpPrincipal, type ToolOutcome } from "./catalog.ts";
import type { ControlProposal } from "./execute.ts";
import { scrubOwnerFields } from "./owner-field-redaction.ts";

export interface A2aAdminPort {
  preview(input: { cardUrl: string; token?: string; certPin?: string; allowPrivate?: boolean; peerPublicKey?: string; relayUrl?: string; relayCertPin?: string }): Promise<A2aPreviewResult>;
  importAgent(principal: McpPrincipal, input: {
    name: string;
    cardUrl: string;
    auth: "none" | "bearer";
    certPin?: string;
    allowPrivate?: boolean;
    peerPublicKey?: string;
    relayUrl?: string;
    relayCertPin?: string;
    description?: string;
    skills?: string[];
    bearerToken?: string;
  }): Promise<{
    agentId: string;
    revision: number;
    ref: string;
    name: string;
    kind: "a2a";
    auth: "none" | "bearer";
    host: string;
    pinned: boolean;
    allowPrivate: boolean;
    skills: string[];
  }>;
  refreshAgent(principal: McpPrincipal, input: { agentId: string; expectedRevision?: number }): Promise<{
    agentId: string;
    revision: number;
    ref: string;
    name: string;
    skills: string[];
    description: string;
  }>;
  listInvites(userId: string, agentRef?: string): A2aInviteMetadata[];
  revokeInvite(userId: string, tokenId: string): boolean;
}

export interface CheckedImportA2aArgs {
  name: string;
  cardUrl: string;
  certPin?: string;
  allowPrivate: boolean;
  peerPublicKey?: string;
  relayUrl?: string;
  relayCertPin?: string;
  description?: string;
  skills?: string[];
}

export const A2A_CONTROL_TOOLS: ReadonlySet<string> = new Set([
  "preview_a2a_agent",
  "import_a2a_agent",
  "import_a2a_agent_with_key",
  "refresh_a2a_agent",
  "list_a2a_invites",
  "revoke_a2a_invite",
]);

const IMPORT_ALLOWED_KEYS = ["name", "cardUrl", "certPin", "allowPrivate", "peerPublicKey", "relayUrl", "relayCertPin", "description", "skills"];
const clip = (value: string, max: number): string => {
  const chars = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim());
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : chars.join("");
};
const bad = (message: string): { ok: false; error: ToolOutcome } => ({ ok: false, error: toolError("invalid_arguments", message) });

export function checkImportA2aArgs(args: Record<string, unknown>): { ok: true; value: CheckedImportA2aArgs } | { ok: false; error: ToolOutcome } {
  const unknown = Object.keys(args).find(key => !IMPORT_ALLOWED_KEYS.includes(key));
  if (unknown !== undefined) return bad(`${clip(unknown, 40)} is not an argument of this tool.`);
  if (typeof args.name !== "string" || args.name.trim() === "" || Array.from(args.name.trim()).length > 120) {
    return bad("name must be 1-120 characters.");
  }
  const name = args.name.trim();
  if (typeof args.cardUrl !== "string" || args.cardUrl.trim() === "" || args.cardUrl.trim().length > 2048) {
    return bad("cardUrl must be 1-2048 characters.");
  }
  const rawUrl = args.cardUrl.trim();
  if (args.allowPrivate !== undefined && typeof args.allowPrivate !== "boolean") {
    return bad("allowPrivate must be true or false.");
  }
  const allowPrivate = args.allowPrivate === true;
  const parsedP2p = parseP2pA2aUrl(rawUrl);
  let canonicalCardUrl: string;
  let certPin: string | undefined;
  let peerPublicKey: string | undefined;
  let relayUrl: string | undefined;
  let relayCertPin: string | undefined;

  if (parsedP2p !== null) {
    if (typeof args.certPin === "string" && args.certPin.trim() !== "") {
      return bad("certPin must not be set for a vxp2p Agent Card URL.");
    }
    const rawKey = typeof args.peerPublicKey === "string" ? args.peerPublicKey.trim() : "";
    const normalizedRelay = normalizeRelayUrl(args.relayUrl);
    if (!isPublicKey(rawKey) || normalizedRelay === null) {
      return bad("A vxp2p Agent requires valid peerPublicKey and relayUrl.");
    }
    const rawRelayPin = typeof args.relayCertPin === "string" ? args.relayCertPin.trim() : "";
    if (rawRelayPin !== "") {
      const normalized = normalizeRelayCertPin(rawRelayPin);
      if (normalized === undefined) return bad("relayCertPin must be a 64-character SHA-256 hex fingerprint.");
      relayCertPin = normalized;
    }
    canonicalCardUrl = p2pA2aCardUrl(parsedP2p.engineId, parsedP2p.agentId);
    peerPublicKey = rawKey;
    relayUrl = normalizedRelay;
  } else {
    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch { return bad("cardUrl must be an http, https, or vxp2p URL."); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return bad("cardUrl must be an http or https URL.");
    if (parsed.username !== "" || parsed.password !== "") return bad("cardUrl must not contain credentials.");
    if (validateCardUrl(rawUrl, { allowPrivate }) === null) {
      return bad(allowPrivate
        ? "cardUrl resolves to a disallowed special or link-local address."
        : "Private LAN A2A URLs require allowPrivate: true.");
    }
    if (args.certPin !== undefined) {
      if (typeof args.certPin !== "string") return bad("certPin must be a 64-character SHA-256 hex string.");
      const trimmedPin = args.certPin.trim();
      if (trimmedPin !== "") {
        const normalized = normalizeCertPin(trimmedPin);
        if (normalized === null) return bad("certPin must be a 64-character SHA-256 hex fingerprint.");
        if (parsed.protocol !== "https:") return bad("certPin requires an https cardUrl.");
        certPin = normalized;
      }
    }
    canonicalCardUrl = parsed.href;
  }
  let description: string | undefined;
  if (args.description !== undefined) {
    if (typeof args.description !== "string" || Array.from(args.description.trim()).length > 600) {
      return bad("description must be at most 600 characters.");
    }
    if (args.description.trim() !== "") description = args.description.trim();
  }
  let skills: string[] | undefined;
  if (args.skills !== undefined) {
    if (!Array.isArray(args.skills) || args.skills.length > 64) return bad("skills must be an array of at most 64 items.");
    const cleaned: string[] = [];
    for (const item of args.skills) {
      if (typeof item !== "string" || item.trim() === "" || item.trim().length > 200) {
        return bad("each skill must be a non-empty string of at most 200 characters.");
      }
      cleaned.push(item.trim());
    }
    skills = [...new Set(cleaned)];
  }
  return {
    ok: true,
    value: {
      name,
      cardUrl: canonicalCardUrl,
      ...(certPin === undefined ? {} : { certPin }),
      allowPrivate,
      ...(peerPublicKey === undefined ? {} : { peerPublicKey }),
      ...(relayUrl === undefined ? {} : { relayUrl }),
      ...(relayCertPin === undefined ? {} : { relayCertPin }),
      ...(description === undefined ? {} : { description }),
      ...(skills === undefined ? {} : { skills }),
    },
  };
}

export function importA2aProposal(value: CheckedImportA2aArgs, withKey: boolean): ControlProposal {
  const isP2p = parseP2pA2aUrl(value.cardUrl) !== null;
  let displayUrl = value.cardUrl;
  if (isP2p) {
    let relayHost = "P2P";
    if (value.relayUrl) { try { relayHost = new URL(value.relayUrl).host; } catch { /* fallback */ } }
    displayUrl = `P2P 中转（${relayHost}）`;
  } else {
    try { const url = new URL(value.cardUrl); displayUrl = `${url.origin}${url.pathname}`; } catch { /* fallback */ }
  }
  const items: ControlProposal["items"] = [
    { key: "agent", label: "外部 A2A Agent", before: "无", after: clip(value.name, 60) },
    { key: "cardUrl", label: "远端地址", before: "无", after: clip(displayUrl, 200) },
    ...(isP2p ? [] : [{ key: "tlsPin", label: "TLS 证书指纹", before: "—", after: value.certPin ? "已固定 SHA-256 指纹" : "未固定（系统信任证书）" }]),
    ...(!isP2p && value.allowPrivate ? [{ key: "allowPrivate", label: "局域网/私网地址", before: "不允许", after: "允许访问私网/局域网地址（请确认目标可信）" }] : []),
    ...(withKey ? [{ key: "bearerToken", label: "A2A 访问密钥", before: "—", after: "由你在确认时填写（不会显示，也不会保存在这条记录里）" }] : []),
  ];
  return {
    tool: withKey ? "import_a2a_agent_with_key" : "import_a2a_agent",
    args: { ...value },
    summary: `导入外部 A2A Agent ${clip(value.name, 60)}${withKey ? "（带密钥）" : ""}`,
    items,
  };
}

function mapPreviewError(error: unknown, ownerFields?: Readonly<Record<string, string>>): ToolOutcome {
  if (error instanceof A2aPreviewError) {
    const code = error.code === "private_address_denied" ? "private_address_denied"
      : error.code === "pin_mismatch" ? "pin_mismatch"
      : error.code === "cert_expired" ? "cert_expired"
      : error.code === "redirect_refused" ? "redirect_refused"
      : error.code === "invalid_request" ? "invalid_arguments"
      : "unavailable";
    return toolError(code, scrubOwnerFields(error.message, ownerFields), error.isPrivateAddress ? { isPrivateAddress: true } : undefined);
  }
  const msg = error instanceof Error ? error.message : "The A2A operation could not be completed.";
  if (/revision_conflict/i.test(msg)) return toolError("revision_conflict", "The Agent changed; reload before refreshing.");
  if (/not_found/i.test(msg)) return toolError("not_found", "Agent not found.");
  return toolError("invalid_arguments", scrubOwnerFields(msg, ownerFields).slice(0, 300));
}

export async function executeA2aControlTool(
  name: string,
  args: Record<string, unknown>,
  principal: McpPrincipal,
  port: A2aAdminPort | undefined,
  options: { ownerConfirmed?: true; ownerFields?: Readonly<Record<string, string>> } = {},
): Promise<ToolOutcome> {
  if (principal.anonymous === true || principal.guest === true || principal.userId === "") {
    return toolError("auth_required", "An authenticated personal account is required.");
  }
  if (port === undefined) return toolError("unavailable", "A2A management is unavailable.");
  switch (name) {
    case "preview_a2a_agent": {
      const cardUrl = requireString(args.cardUrl, "cardUrl", 1, 2048);
      const certPin = optionalString(args.certPin, "certPin", 1, 128);
      const peerPublicKey = optionalString(args.peerPublicKey, "peerPublicKey", 1, 128);
      const relayUrl = optionalString(args.relayUrl, "relayUrl", 1, 512);
      const relayCertPin = optionalString(args.relayCertPin, "relayCertPin", 1, 128);
      const allowPrivate = optionalBoolean(args.allowPrivate, "allowPrivate") ?? false;
      try {
        return ok(await port.preview({
          cardUrl,
          ...(certPin === undefined ? {} : { certPin }),
          ...(peerPublicKey === undefined ? {} : { peerPublicKey }),
          ...(relayUrl === undefined ? {} : { relayUrl }),
          ...(relayCertPin === undefined ? {} : { relayCertPin }),
          allowPrivate,
        }));
      } catch (error) {
        return mapPreviewError(error);
      }
    }
    case "import_a2a_agent": {
      const checked = checkImportA2aArgs(args);
      if (!checked.ok) return checked.error;
      try {
        return ok(await port.importAgent(principal, { ...checked.value, auth: "none" }));
      } catch (error) {
        return mapPreviewError(error);
      }
    }
    case "import_a2a_agent_with_key": {
      if (options.ownerConfirmed !== true || options.ownerFields === undefined) {
        return toolError("fields_required", "This operation needs a value only the owner can supply; finish it in the app.");
      }
      const checked = checkImportA2aArgs(args);
      if (!checked.ok) return checked.error;
      const token = options.ownerFields.bearerToken?.trim();
      if (token === undefined || token === "") {
        return toolError("fields_required", "bearerToken is required.");
      }
      try {
        return ok(await port.importAgent(principal, { ...checked.value, auth: "bearer", bearerToken: token }));
      } catch (error) {
        return mapPreviewError(error, options.ownerFields);
      }
    }
    case "refresh_a2a_agent": {
      const ref = parseAgentRef(args.ref);
      if (ref === null) return toolError("invalid_arguments", "ref must be `<ownerAccountId>/<agentId>`.");
      if (ref.ownerAccountId !== principal.userId) return toolError("not_found", "Agent not found or not owned by this principal.");
      const expectedRevision = args.expectedRevision === undefined ? undefined : Number(args.expectedRevision);
      if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
        return toolError("invalid_arguments", "expectedRevision must be a positive integer.");
      }
      try {
        return ok(await port.refreshAgent(principal, {
          agentId: ref.agentId,
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
        }));
      } catch (error) {
        return mapPreviewError(error);
      }
    }
    case "list_a2a_invites": {
      const filterRef = args.agentRef === undefined ? undefined : parseAgentRef(args.agentRef);
      if (args.agentRef !== undefined && filterRef === null) {
        return toolError("invalid_arguments", "agentRef must be `<ownerAccountId>/<agentId>`.");
      }
      const refString = filterRef === null || filterRef === undefined ? undefined : `${filterRef.ownerAccountId}/${filterRef.agentId}`;
      return ok({ invites: port.listInvites(principal.userId, refString) });
    }
    case "revoke_a2a_invite": {
      const tokenId = requireString(args.tokenId, "tokenId", 1, 128);
      const revoked = port.revokeInvite(principal.userId, tokenId);
      if (!revoked) return toolError("not_found", "A2A invite not found.");
      return ok({ tokenId, revoked: true });
    }
    default:
      return toolError("unknown_tool", `Unknown tool: ${name}`);
  }
}
