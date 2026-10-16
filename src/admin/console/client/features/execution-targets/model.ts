import { ApiError } from "../../core/errors.ts";
import type { AgentRecord } from "../agents/model.ts";

export interface PublicTarget {
  targetId: string; displayName: string; transport: "ssh"; host: string; user: string; port: number;
  hostKeyPolicy: "strict" | "accept-new"; hostKeyFingerprints: string[]; defaultCwd: string;
  enforcement: "restricted_ro" | "supervised"; pathScopes: string[];
  limits: { timeoutMs: number; maxOutputBytes: number; maxConcurrency: number };
  attestationIntervalDays: number; enabled: boolean; configVersion: number;
  createdAt: number; updatedAt: number; retiredAt: number | null;
  attestationStatus: "fresh" | "stale" | "failed" | "missing" | "n/a";
  enforcementAttestation: { targetId: string; configVersion: number; probedAt: number; verifier: string; probes: { path: string; result: "write_denied" | "write_succeeded" | "error" }[] } | null;
}
export interface TargetRecord extends PublicTarget { credentialStatus: "configured" | "needs_runtime_key_verification" | "missing" | "invalid" | "inactive" }
export interface TargetLogin { targetId: string; configVersion: number; status: "connected" | "failed" | "timed_out"; checkedAt: number }
export interface TargetBinding { bindingId: string; agentId: string; targetId: string; enabled: boolean; revision: number; createdAt: number; updatedAt: number; unboundAt: number | null }
export interface TargetEligibility { binding: TargetBinding; target: PublicTarget; eligible: boolean; reason: string }
export interface Assignments { bindings: TargetBinding[]; eligibility: TargetEligibility[] }
export interface TargetDraft {
  targetId: string; displayName: string; host: string; user: string; port: string; defaultCwd: string;
  hostKeyPolicy: "strict" | "accept-new"; hostKeyFingerprints: string; knownHostsAction: "keep" | "replace" | "clear";
  enforcement: "restricted_ro" | "supervised"; pathScopes: string; timeoutMs: string; maxOutputBytes: string;
  maxConcurrency: string; attestationIntervalDays: string; enabled: boolean;
}
/** These values are read from the active form only; never part of a public draft or preview. */
export interface TargetSecrets { privateKey: string; knownHosts: string }
const controls = /[\u0000-\u001f\u007f-\u009f]/u;
const targetId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const fingerprint = /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=?$/u;
export const targetBounds = { port: 65535, timeoutMs: 3600000, maxOutputBytes: 16777216, maxConcurrency: 32, attestationIntervalDays: 365 } as const;
const publicKeys = ["targetId", "displayName", "transport", "host", "user", "port", "hostKeyPolicy", "hostKeyFingerprints", "defaultCwd", "enforcement", "pathScopes", "limits", "attestationIntervalDays", "enabled", "configVersion", "createdAt", "updatedAt", "retiredAt", "attestationStatus", "enforcementAttestation"];
function invalid(): never { throw new ApiError(502, "invalid_response", "机器资源数据格式异常；操作已禁用，请重新读取。"); }
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) return invalid();
  return record;
}
function int(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number { return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max; }
function text(value: unknown, max: number, pattern?: RegExp): value is string { return typeof value === "string" && value.length > 0 && value.length <= max && !controls.test(value) && (!pattern || pattern.test(value)); }
function nullableTime(value: unknown) { return value === null || int(value); }
function pathValid(value: unknown): value is string { return text(value, 4096) && value.startsWith("/") && !value.includes("\\") && !value.split("/").includes(".."); }
function hostValid(value: unknown): value is string {
  if (!text(value, 253, /^[A-Za-z0-9:.-]+$/u)) return false;
  if (value.includes(":")) { try { new URL(`http://[${value}]/`); return true; } catch { return false; } }
  if (/^[0-9.]+$/u.test(value)) return value.split(".").length === 4 && value.split(".").every(part => /^(0|[1-9][0-9]{0,2})$/u.test(part) && Number(part) <= 255);
  return value.replace(/\.$/u, "").split(".").every(part => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u.test(part));
}
function array<T>(value: unknown, parse: (item: unknown) => T, max = 10000): T[] { if (!Array.isArray(value) || value.length > max) return invalid(); return value.map(parse); }
function strings(value: unknown, valid: (item: unknown) => item is string, max: number): string[] { const result = array(value, item => valid(item) ? item : invalid(), max); if (new Set(result).size !== result.length) return invalid(); return result; }
function envelope(value: unknown, keys: string[]) {
  const root = exact(value, ["schemaVersion", "executionAvailable", "manualEffectApprovalAvailable", ...keys]);
  // executionAvailable is read, not pinned: the host advertises real execution
  // wiring once its worker is connected, and machine configuration must keep
  // working either way. manualEffectApprovalAvailable has no host port yet, so a
  // claim of true is invented and refused.
  if (root.schemaVersion !== 1 || typeof root.executionAvailable !== "boolean" || root.manualEffectApprovalAvailable !== false) return invalid();
  return root;
}
function parsePublic(value: unknown, credentials: boolean): PublicTarget {
  const v = exact(value, credentials ? [...publicKeys, "credentialStatus"] : publicKeys);
  if (!text(v.targetId, 128, targetId) || !text(v.displayName, 120) || !v.displayName.trim() || v.transport !== "ssh" || !hostValid(v.host) || !text(v.user, 65, /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}\$?$/u) || !int(v.port, 1, targetBounds.port) || !pathValid(v.defaultCwd) || !["strict", "accept-new"].includes(String(v.hostKeyPolicy)) || !["restricted_ro", "supervised"].includes(String(v.enforcement)) || typeof v.enabled !== "boolean" || !int(v.configVersion, 1) || !int(v.createdAt) || !int(v.updatedAt) || v.updatedAt < v.createdAt || !nullableTime(v.retiredAt) || !int(v.attestationIntervalDays, 1, 365)) return invalid();
  strings(v.hostKeyFingerprints, (item): item is string => text(item, 51, fingerprint), 32);
  const scopes = strings(v.pathScopes, pathValid, 64);
  if (v.enforcement === "restricted_ro" && !scopes.length) return invalid();
  const limits = exact(v.limits, ["timeoutMs", "maxOutputBytes", "maxConcurrency"]);
  for (const key of ["timeoutMs", "maxOutputBytes", "maxConcurrency"] as const) if (!int(limits[key], 1, targetBounds[key])) return invalid();
  if (!["fresh", "stale", "failed", "missing", "n/a"].includes(String(v.attestationStatus)) || (v.enforcement === "supervised") !== (v.attestationStatus === "n/a")) return invalid();
  if (v.enforcementAttestation !== null) {
    const a = exact(v.enforcementAttestation, ["targetId", "configVersion", "probedAt", "probes", "verifier"]);
    if (!text(a.targetId, 128, targetId) || !int(a.configVersion, 1) || !int(a.probedAt) || !text(a.verifier, 128, /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/u)) return invalid();
    if (!array(a.probes, item => { const p = exact(item, ["path", "result"]); if (!pathValid(p.path) || !["write_denied", "write_succeeded", "error"].includes(String(p.result))) return invalid(); return p; }, 512).length) return invalid();
  } else if (v.attestationStatus === "fresh") return invalid();
  if (credentials && !["configured", "needs_runtime_key_verification", "missing", "invalid", "inactive"].includes(String(v.credentialStatus))) return invalid();
  return structuredClone(v) as unknown as PublicTarget;
}
export function parseTargets(value: unknown): TargetRecord[] {
  const targets = array(envelope(value, ["targets"]).targets, item => parsePublic(item, true) as TargetRecord);
  if (new Set(targets.map(item => item.targetId)).size !== targets.length) return invalid();
  return targets;
}
export function parseTargetEnvelope(value: unknown, id: string): TargetRecord {
  const target = parsePublic(envelope(value, ["target"]).target, true) as TargetRecord;
  if (target.targetId !== id) return invalid(); return target;
}
function parseBinding(value: unknown, agentId: string, id?: string): TargetBinding {
  const v = exact(value, ["bindingId", "agentId", "targetId", "enabled", "revision", "createdAt", "updatedAt", "unboundAt"]);
  if (!text(v.bindingId, 36, uuid) || v.agentId !== agentId || !text(v.targetId, 128, targetId) || (id !== undefined && v.targetId !== id) || typeof v.enabled !== "boolean" || !int(v.revision, 1) || !int(v.createdAt) || !int(v.updatedAt) || !nullableTime(v.unboundAt) || (v.unboundAt !== null && v.enabled)) return invalid();
  return structuredClone(v) as unknown as TargetBinding;
}
export function parseBindingEnvelope(value: unknown, agentId: string, id: string): TargetBinding { return parseBinding(envelope(value, ["binding"]).binding, agentId, id); }
export function parseAssignments(value: unknown, agentId: string): Assignments {
  if (!uuid.test(agentId)) return invalid();
  const root = envelope(value, ["bindings", "eligibility"]), bindings = array(root.bindings, item => parseBinding(item, agentId));
  if (new Set(bindings.map(item => item.targetId)).size !== bindings.length || new Set(bindings.map(item => item.bindingId)).size !== bindings.length) return invalid();
  const eligibility = array(root.eligibility, item => {
    const v = exact(item, ["binding", "target", "eligible", "reason"]), target = parsePublic(v.target, false), binding = parseBinding(v.binding, agentId, target.targetId);
    const known = bindings.find(item => item.targetId === target.targetId);
    if (!known || JSON.stringify(known) !== JSON.stringify(binding) || binding.unboundAt !== null || target.retiredAt !== null || typeof v.eligible !== "boolean" || !["eligible", "agent_missing", "agent_disabled", "binding_disabled", "target_disabled", "attestation_missing", "attestation_stale", "attestation_failed"].includes(String(v.reason)) || v.eligible !== (v.reason === "eligible")) return invalid();
    if (v.eligible && (!target.enabled || !binding.enabled || !["fresh", "n/a"].includes(target.attestationStatus))) return invalid();
    return { binding, target, eligible: v.eligible, reason: v.reason as string };
  });
  if (new Set(eligibility.map(item => item.target.targetId)).size !== eligibility.length) return invalid();
  return { bindings, eligibility };
}
// Machine identifiers are nonsecret; getRandomValues also works on ordinary HTTP.
function newMachineId(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return `machine-${crypto.randomUUID()}`;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return "machine-" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
export function targetDraft(value?: TargetRecord | null): TargetDraft {
  return { targetId: value?.targetId ?? newMachineId(), displayName: value?.displayName ?? "", host: value?.host ?? "", user: value?.user ?? "", port: String(value?.port ?? 22), defaultCwd: value?.defaultCwd ?? "/", hostKeyPolicy: value?.hostKeyPolicy ?? "accept-new", hostKeyFingerprints: value?.hostKeyFingerprints.join("\n") ?? "", knownHostsAction: "keep", enforcement: value?.enforcement ?? "supervised", pathScopes: value?.pathScopes.join("\n") ?? "", timeoutMs: String(value?.limits.timeoutMs ?? 30000), maxOutputBytes: String(value?.limits.maxOutputBytes ?? 1048576), maxConcurrency: String(value?.limits.maxConcurrency ?? 1), attestationIntervalDays: String(value?.attestationIntervalDays ?? 7), enabled: value?.retiredAt != null ? true : value?.enabled ?? true };
}
export function parseTargetLogin(value: unknown, target: TargetRecord): TargetLogin {
  const login = exact(envelope(value, ["login"]).login, ["targetId", "configVersion", "status", "checkedAt"]);
  if (login.targetId !== target.targetId || login.configVersion !== target.configVersion || !["connected", "failed", "timed_out"].includes(String(login.status)) || !int(login.checkedAt)) return invalid();
  return { ...login } as unknown as TargetLogin;
}
const lines = (text: string) => text.split("\n").map(value => value.trim()).filter(Boolean);
const normalizedPath = (path: string) => "/" + path.split("/").filter(part => part && part !== ".").join("/");
const unique = (items: string[]) => [...new Set(items)].sort();
function configuration(draft: TargetDraft) {
  return { targetId: draft.targetId.trim(), displayName: draft.displayName.trim() || `${draft.user.trim()}@${draft.host.trim().toLowerCase()}`.slice(0, 120), transport: "ssh", host: draft.host.trim().toLowerCase(), user: draft.user.trim(), port: Number(draft.port), defaultCwd: normalizedPath(draft.defaultCwd.trim()), hostKeyPolicy: draft.hostKeyPolicy, hostKeyFingerprints: unique(lines(draft.hostKeyFingerprints).map(value => value.replace(/=$/u, ""))), enforcement: draft.enforcement, pathScopes: unique(lines(draft.pathScopes).map(normalizedPath)), limits: { timeoutMs: Number(draft.timeoutMs), maxOutputBytes: Number(draft.maxOutputBytes), maxConcurrency: Number(draft.maxConcurrency) }, attestationIntervalDays: Number(draft.attestationIntervalDays), enabled: draft.enabled };
}
export function validateTargetDraft(original: TargetRecord | null, draft: TargetDraft, secrets: TargetSecrets): string | null {
  if (!text(draft.targetId.trim(), 128, targetId) || (original && draft.targetId !== original.targetId)) return "请填写稳定的配置 ID（字母、数字、点、短横线或下划线，最多 128 字符）。";
  if (draft.displayName.length > 120 || controls.test(draft.displayName)) return "名称最多 120 字符。";
  if (!hostValid(draft.host.trim()) || !text(draft.user.trim(), 65, /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}\$?$/u)) return "请检查主机地址与执行账号；不要填写 SSH 选项。";
  if (!pathValid(draft.defaultCwd.trim()) || lines(draft.pathScopes).some(path => !pathValid(path)) || lines(draft.pathScopes).length > 64) return "工作目录与路径范围必须为绝对 POSIX 路径，不能包含上级路径；范围最多 64 项。";
  if (!["restricted_ro", "supervised"].includes(draft.enforcement) || (draft.enforcement === "restricted_ro" && !lines(draft.pathScopes).length)) return "restricted_ro 必须填写路径范围。";
  for (const key of Object.keys(targetBounds) as (keyof typeof targetBounds)[]) if (!/^[0-9]+$/u.test(draft[key]) || !int(Number(draft[key]), 1, targetBounds[key])) return `请检查 ${key}：应为 1–${targetBounds[key]} 的整数。`;
  if (!["strict", "accept-new"].includes(draft.hostKeyPolicy) || !["keep", "replace", "clear"].includes(draft.knownHostsAction) || typeof draft.enabled !== "boolean") return "配置选项无效。";
  const fingerprints = lines(draft.hostKeyFingerprints);
  if (fingerprints.length > 32 || fingerprints.some(value => !fingerprint.test(value))) return "请填写 OpenSSH SHA256 指纹，每行一个，最多 32 项。";
  if ((original === null || original.retiredAt !== null) && !secrets.privateKey.trim()) return "新建或重新创建配置需要写入私钥。";
  if (new TextEncoder().encode(secrets.privateKey).length > 8192 || new TextEncoder().encode(secrets.knownHosts).length > 4096) return "私钥最多 8192 字节，known_hosts 最多 4096 字节。";
  if (draft.knownHostsAction === "replace" && !secrets.knownHosts.trim()) return "请选择并填写要写入的 known_hosts 内容。";
  // The API deliberately does not reveal whether stored known_hosts exists.
  // An unchanged strict profile can retain hidden material; the server revalidates it.
  const retainingStrict = original?.retiredAt === null && original.hostKeyPolicy === "strict" && draft.knownHostsAction === "keep";
  if (draft.hostKeyPolicy === "strict" && !fingerprints.length && draft.knownHostsAction !== "replace" && !retainingStrict) return "严格主机验证需要 known_hosts 或 SHA256 指纹。";
  return null;
}
/** Only the transport payload contains secret values. Confirmation text uses public field names, not this object. */
export function targetWrite(original: TargetRecord | null, draft: TargetDraft, secrets: TargetSecrets, confirmAcceptNew = false): { method: "POST" | "PATCH"; path: string; body: Record<string, unknown> } | null {
  const error = validateTargetDraft(original, draft, secrets); if (error) throw new ApiError(0, "invalid_request", error);
  const creating = !original || original.retiredAt !== null, config = configuration(draft), body: Record<string, unknown> = { expectedConfigVersion: original?.configVersion ?? 0 };
  const freshEndpoint = !creating && (config.host !== original.host || config.port !== original.port) && draft.knownHostsAction !== "replace";
  if (freshEndpoint) { config.hostKeyPolicy = "accept-new"; config.hostKeyFingerprints = []; body.knownHosts = null; }
  for (const [key, value] of Object.entries(config)) if (creating || (key !== "targetId" && JSON.stringify(value) !== JSON.stringify(original[key as keyof TargetRecord]))) body[key] = value;
  if (secrets.privateKey.trim()) body.privateKey = secrets.privateKey;
  if (draft.knownHostsAction === "replace") body.knownHosts = secrets.knownHosts;
  if (draft.knownHostsAction === "clear") body.knownHosts = null;
  if (Object.keys(body).length === 1) return null;
  // Every non-no-op accept-new save asks again for this profile, even if the
  // backend can retain its earlier consent for a non-identity config change.
  if (config.hostKeyPolicy === "accept-new") { if (!confirmAcceptNew) throw new ApiError(0, "invalid_request", "必须明确确认此配置的首次使用信任（TOFU）。"); body.confirmAcceptNew = true; }
  return { method: creating ? "POST" : "PATCH", path: creating ? "/ops/targets" : `/ops/targets/${encodeURIComponent(config.targetId)}`, body };
}
export function canAssign(agent: AgentRecord, target: TargetRecord): boolean { return agent.kind === "local" && agent.enabled && agent.capabilityPacks.includes("exec") && target.enabled && target.retiredAt === null; }

export function parseTargetLogins(value: unknown, targets: TargetRecord[]): TargetLogin[] {
  const root = envelope(value, ["logins"]);
  const records = array(root.logins, item => {
    const login = item as Record<string, unknown>;
    const target = targets.find(t => t.targetId === login?.targetId);
    if (!target) return invalid();
    return parseTargetLogin({ schemaVersion: 1, executionAvailable: root.executionAvailable, manualEffectApprovalAvailable: false, login }, target);
  });
  if (new Set(records.map(v => v.targetId)).size !== records.length) return invalid();
  return records;
}
