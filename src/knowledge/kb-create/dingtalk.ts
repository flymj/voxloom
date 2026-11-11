import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DwsExportError, DWS_SCRATCH, type DwsExportCode, type DwsExportRunner } from "../../accounts/personal-tools/dws-export.ts";
import { JobFailure, type CollectJob, type CollectResult, type DingTalkCollector, type DtNode, type DtNodeType, type DtPreview, type SourceInput } from "./orchestrator.ts";
import { classifyFile, LIMITS, normalizeRelPath, removeSpoolFile, writeSpoolChunk } from "./spool.ts";

/**
 * DWS commands used by the import (pinned CLI 1.0.62). Every call runs as the signed-in user, `--profile` is added by the runner.
 * LIVE-CAPTURE: verified against a signed-in account: wiki node list records carry a boolean hasChildren (folders and
 * adoc leaves alike); doc info omits it, so a document link root keeps the unknown hint and is still listed.
 */
export const DWS_COMMANDS = {
  /** Node metadata and type for an id, a /i/nodes/ URL or a document/edit?dentryKey= URL. Fields read: nodeId, name|title, contentType, extension, nodeType, modified time, version. */
  nodeInfo: (node: string): string[] => ["doc", "info", "--node", node, "--format", "json"],
  /** Space (knowledge base) name for /i/spaces/<id>/overview. */
  spaceInfo: (workspace: string): string[] => ["wiki", "space", "get", "--workspace", workspace, "--format", "json"],
  /** Direct children of a document folder or of a document with child pages (not recursive); next page: --cursor <nextPageToken|nextCursor>. */
  listFolder: (folder: string, cursor: string | null): string[] =>
    ["doc", "+list", "--folder", folder, "--limit", "50", ...(cursor === null ? [] : ["--cursor", cursor]), "--format", "json"],
  /** Direct children of a knowledge-base space root or of one of its folders. */
  listWiki: (workspace: string, folder: string | null, cursor: string | null): string[] =>
    ["wiki", "node", "list", "--workspace", workspace, ...(folder === null ? [] : ["--folder", folder]), "--limit", "50", ...(cursor === null ? [] : ["--cursor", cursor]), "--format", "json"],
  /** Online document (extension adoc) as Markdown. */
  readDoc: (node: string): string[] => ["doc", "read", "--node", node, "--format", "json"],
  /** Drive file metadata (fileSize) when a listing did not carry it. */
  fileInfo: (node: string, spaceId: string | null): string[] => ["drive", "info", "--node", node, ...(spaceId === null ? [] : ["--space-id", spaceId]), "--format", "json"],
  /** Original file into the runner's scratch directory; `ext` keeps the supported extension. */
  download: (node: string, spaceId: string | null, ext: string): string[] =>
    ["drive", "download", "--node", node, "--output", `${DWS_SCRATCH}/download.${ext}`, ...(spaceId === null ? [] : ["--space-id", spaceId])],
} as const;

export const DT_LIMITS = { depth: 10, nodes: 5000, pageMax: 200, fileNameBytes: 200, dirNameBytes: 80, rateBackoffs: 5 } as const;
const DOWNLOAD_EXTENSIONS: ReadonlySet<string> = new Set(["pdf", "doc", "docx", "xlsx", "md", "markdown", "html", "htm", "txt"]);
/** Online tables: skipped as `sheet`. Every other online type (mind map, whiteboard, slides, ...) and audio/video/images: `unsupported`. */
const SHEET_EXTENSIONS: ReadonlySet<string> = new Set(["axls", "able"]);
const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/u;
const FATAL: ReadonlySet<DwsExportCode> = new Set(["dws_login_required", "dws_auth_expired", "dws_not_ready", "dws_busy", "dws_cleanup_pending"]);

type Json = unknown;
const isObject = (value: Json): value is Record<string, Json> => value !== null && typeof value === "object" && !Array.isArray(value);
const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

// ---------------------------------------------------------------------------------------------------------- links

export interface ParsedLink {
  /** Canonical form stored in the manifest. */
  url: string;
  kind: "node" | "space";
  /** What is passed to `--node` (id, or the canonical dentryKey URL for document/edit links). */
  nodeArg: string;
  nodeId: string | null;
  workspaceId: string | null;
}
export type LinkProblem = "invalid_link" | "share_link_unsupported";

/** Strips query strings and fragments, except for the dentryKey of document/edit|preview links. Unknown shapes are rejected. */
export function normalizeLink(raw: string): ParsedLink | LinkProblem {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return "invalid_link"; }
  if (url.protocol !== "https:" || url.hostname !== "alidocs.dingtalk.com" || url.username !== "" || url.password !== "") return "invalid_link";
  const parts = url.pathname.split("/").filter(Boolean).map(part => { try { return decodeURIComponent(part); } catch { return ""; } });
  if (parts.some(part => part === "")) return "invalid_link";
  if (parts[0] === "i" && parts[1] === "p") return "share_link_unsupported";
  if (parts[0] === "i" && parts[1] === "nodes" && parts.length === 3 && NODE_ID.test(parts[2]!)) {
    const url2 = `https://alidocs.dingtalk.com/i/nodes/${parts[2]}`;
    return { url: url2, kind: "node", nodeArg: parts[2]!, nodeId: parts[2]!, workspaceId: null };
  }
  if (parts[0] === "i" && parts[1] === "spaces" && NODE_ID.test(parts[2] ?? "")) {
    const workspaceId = parts[2]!;
    if (parts.length === 3 || (parts.length === 4 && parts[3] === "overview")) {
      return { url: `https://alidocs.dingtalk.com/i/spaces/${workspaceId}/overview`, kind: "space", nodeArg: workspaceId, nodeId: workspaceId, workspaceId };
    }
    // LIVE-CAPTURE: /i/spaces/<ws>/<segment>/<nodeId> is assumed to address one node inside the space.
    const last = parts[parts.length - 1]!;
    if (parts.length >= 5 && NODE_ID.test(last)) {
      return { url: `https://alidocs.dingtalk.com/i/nodes/${last}`, kind: "node", nodeArg: last, nodeId: last, workspaceId };
    }
    return "invalid_link";
  }
  if (parts[0] === "document" && (parts[1] === "edit" || parts[1] === "preview") && parts.length === 2) {
    const key = url.searchParams.get("dentryKey") ?? "";
    if (!NODE_ID.test(key)) return "invalid_link";
    const canonical = `https://alidocs.dingtalk.com/document/${parts[1]}?dentryKey=${encodeURIComponent(key)}`;
    return { url: canonical, kind: "node", nodeArg: canonical, nodeId: null, workspaceId: null };
  }
  return "invalid_link";
}

// ------------------------------------------------------------------------------------------- output shape helpers

const ID_KEYS = ["nodeId", "fileId", "dentryUuid", "id", "uuid"];
const NAME_KEYS = ["name", "title", "fileName", "dentryName", "docName"];
const MODIFIED_KEYS = ["modifiedTime", "modifyTime", "updateTime", "updatedTime", "gmtModified", "lastModified", "lastEditTime", "editTime", "updatedAt", "modifiedAt"];
const VERSION_KEYS = ["version", "revision", "docVersion", "latestVersion", "versionNumber"];
const SIZE_KEYS = ["fileSize", "size", "contentLength", "sizeBytes"];
const ITEM_KEYS = ["items", "nodes", "nodeList", "dentryList", "files", "list", "children", "records"];
const CURSOR_KEYS = ["nextCursor", "nextPageToken", "nextToken", "pageToken", "cursor"];
const TEXT_KEYS = ["content", "markdown", "md", "text", "body", "data", "result"];

function firstString(record: Record<string, Json>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

/** DWS wraps results in `{success, body|result|data: ...}`; returns the first object that looks like one node. */
export function unwrapRecord(json: Json): Record<string, Json> | null {
  let current: Json = json;
  for (let depth = 0; depth < 4 && isObject(current); depth++) {
    const rec: Record<string, Json> = current;
    if (ID_KEYS.some(key => key in rec) || NAME_KEYS.some(key => key in rec) || "extension" in rec) return rec;
    const next = [rec.body, rec.result, rec.data, rec.node, rec.dentry, rec.info].find(isObject);
    if (next === undefined) return null;
    current = next;
  }
  return null;
}

/** Timestamps arrive as epoch milliseconds, epoch seconds, ISO strings or "YYYY-MM-DD HH:mm:ss" (Asia/Shanghai). */
export function isoOf(value: Json): string | null {
  let ms: number | null = null;
  if (typeof value === "number" && Number.isFinite(value)) ms = value;
  else if (typeof value === "string" && value.trim() !== "") {
    const text = value.trim();
    if (/^\d{9,14}$/u.test(text)) ms = Number(text);
    else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/u.test(text)) ms = Date.parse(`${text.replace(" ", "T")}${text.length === 16 ? ":00" : ""}+08:00`);
    else ms = Date.parse(text);
  }
  if (ms === null || !Number.isFinite(ms)) return null;
  if (ms > 0 && ms < 1e11) ms *= 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2200 ? null : date.toISOString();
}

type Kind = "doc" | "folder" | "file" | "sheet" | "other";
interface Item { nodeId: string; title: string; kind: Kind; ext: string; modifiedAt: string | null; version: string | null; size: number | null; spaceId: string | null }

/** `hasChildren` from a listing record: false proves a leaf, true proves children, absent stays unknown. */
function childHintOf(record: Record<string, Json> | null): boolean | undefined {
  if (record === null) return undefined;
  const value = record.hasChildren;
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return undefined;
}

/** Classifies one DWS node record. Unknown shapes become `other` (reported `unsupported`), never an exception. */
export function describe(record: Record<string, Json>): Item | null {
  const nodeId = firstString(record, ID_KEYS);
  if (nodeId === null || !NODE_ID.test(nodeId)) return null;
  const title = firstString(record, NAME_KEYS) ?? nodeId;
  let ext = (firstString(record, ["extension", "fileType", "ext"]) ?? "").toLowerCase().replace(/^\./u, "");
  if (ext === "") {
    const suffix = /\.([A-Za-z0-9]{1,8})$/u.exec(title);
    if (suffix !== null) ext = suffix[1]!.toLowerCase();
  }
  const typeText = (firstString(record, ["nodeType", "type", "dentryType", "category"]) ?? "").toLowerCase();
  const contentType = (firstString(record, ["contentType"]) ?? "").toLowerCase();
  const folder = record.isFolder === true || ["folder", "directory", "dir", "1"].includes(typeText) || ext === "folder" || contentType === "folder";
  let kind: Kind;
  if (folder) kind = "folder";
  else if (ext === "adoc") kind = "doc";
  else if (SHEET_EXTENSIONS.has(ext)) kind = "sheet";
  else if (DOWNLOAD_EXTENSIONS.has(ext) && contentType !== "alidoc") kind = "file";
  else kind = "other";
  const sizeRaw = SIZE_KEYS.map(key => record[key]).find(value => typeof value === "number" || (typeof value === "string" && /^\d+$/u.test(value)));
  const size = sizeRaw === undefined ? null : Number(sizeRaw);
  let modifiedAt: string | null = null;
  for (const key of MODIFIED_KEYS) { modifiedAt = isoOf(record[key]); if (modifiedAt !== null) break; }
  const spaceId = firstString(record, ["spaceId"]);
  return { nodeId, title, kind, ext, modifiedAt, version: firstString(record, VERSION_KEYS), size: size !== null && Number.isFinite(size) ? size : null, spaceId: spaceId !== null && /^\d{1,20}$/u.test(spaceId) ? spaceId : null };
}

interface Page { items: Json[] | null; next: string | null; more: boolean | null }
export function pageOf(json: Json): Page {
  let items: Json[] | null = null;
  let next: string | null = null;
  let more: boolean | null = null;
  let current: Json = json;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth++) {
    if (Array.isArray(current)) { items ??= current; break; }
    if (!isObject(current)) break;
    for (const key of ITEM_KEYS) if (items === null && Array.isArray(current[key])) items = current[key] as Json[];
    for (const key of CURSOR_KEYS) {
      const value = current[key];
      if (next === null && typeof value === "string" && value !== "") next = value;
      else if (next === null && typeof value === "number") next = String(value);
    }
    if (more === null && typeof current.hasMore === "boolean") more = current.hasMore;
    current = current.body ?? current.result ?? current.data;
  }
  return { items, next, more };
}

export function markdownOf(json: Json, depth = 0): string | null {
  if (typeof json === "string") return json;
  if (depth > 3 || !isObject(json)) return null;
  for (const key of TEXT_KEYS) {
    const value = json[key];
    if (typeof value === "string") return value;
    if (isObject(value)) { const nested = markdownOf(value, depth + 1); if (nested !== null) return nested; }
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ file names

function sanitizeName(raw: string, maxBytes: number, reserve = 0): string {
  // eslint-disable-next-line no-control-regex
  let name = raw.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, "_").trim().replace(/^\.+/u, match => "_".repeat(match.length)).replace(/[. ]+$/u, "");
  if (name === "") name = "untitled";
  let out = "";
  let bytes = 0;
  for (const ch of name) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > maxBytes - reserve) break;
    out += ch; bytes += size;
  }
  return out.trim() === "" ? "untitled" : out.trim();
}

/** Collisions are decided case-insensitively within one directory. */
class NameBook {
  private readonly used = new Map<string, Set<string>>();
  unique(dir: string, base: string, ext: string, maxBytes: number): string {
    const set = this.used.get(dir) ?? new Set<string>();
    this.used.set(dir, set);
    const extBytes = Buffer.byteLength(ext);
    let name = `${sanitizeName(base, maxBytes, extBytes)}${ext}`;
    for (let n = 2; set.has(name.toLowerCase()); n++) name = `${sanitizeName(base, maxBytes, extBytes + 8)} (${n})${ext}`;
    set.add(name.toLowerCase());
    return name;
  }
}

// ---------------------------------------------------------------------------------------------------- tree

interface WNode extends Item {
  parentWorkspace: string | null;
  depth: number;
  /** `space` roots only. */
  isSpace: boolean;
  /** Listing metadata: false means the node is a leaf and needs no child listing; undefined means unknown. */
  childHint: boolean | undefined;
  skip?: string;
  /** A document whose child listing failed: the document itself is still collected. */
  listSkip?: string;
  children?: WNode[];
  relPath: string;
}

export interface DwsCollectorOptions {
  runner: DwsExportRunner;
  /** Minimum spacing between two DWS calls of one user. Default 500 ms (2 calls/s). */
  minIntervalMs?: number;
  /** Waits before retries 1..5 after a rate-limit answer. */
  backoffMs?: readonly number[];
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const realSleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) return reject(new DwsExportError("dws_cancelled"));
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); reject(new DwsExportError("dws_cancelled")); };
  signal.addEventListener("abort", onAbort, { once: true });
});

/** Reason recorded when a single node cannot be fetched (never fails the job). */
function skipReasonOf(code: DwsExportCode): string {
  switch (code) {
    case "dws_no_permission": return "no_permission";
    case "dws_rate_limited": return "rate_limited";
    case "dws_timeout": return "timeout";
    case "dws_output_too_large": return "too_large";
    case "dws_output_unparsed": return "unsupported";
    default: return "failed";
  }
}

interface Ctx {
  accountId: string;
  signal: AbortSignal;
  excluded: ReadonlySet<string>;
  mode: "preview" | "collect";
  count: number;
  truncated: boolean;
  listErrors: Map<WNode, DwsExportCode>;
}

export class DwsDingTalkCollector implements DingTalkCollector {
  private readonly next = new Map<string, number>();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly interval: number;
  private readonly backoff: readonly number[];

  constructor(private readonly options: DwsCollectorOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
    this.interval = options.minIntervalMs ?? 500;
    this.backoff = options.backoffMs ?? [1000, 2000, 4000, 8000, 16_000];
  }

  // ---- one DWS call: ≤2 calls/s per user, rate-limit backoff up to 5 times, every error as DwsExportError
  private async call(accountId: string, argv: readonly string[], signal: AbortSignal, opts: { scratch?: boolean; timeoutMs?: number } = {}) {
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new DwsExportError("dws_cancelled");
      const slot = Math.max(this.now(), this.next.get(accountId) ?? 0);
      this.next.set(accountId, slot + this.interval);
      if (slot > this.now()) await this.sleep(slot - this.now(), signal);
      try {
        return await this.options.runner.run(accountId, argv, { signal, ...opts });
      } catch (error) {
        if (!(error instanceof DwsExportError)) throw new DwsExportError("dws_exec_failed");
        if (error.code !== "dws_rate_limited" || attempt >= DT_LIMITS.rateBackoffs) throw error;
        await this.sleep(this.backoff[Math.min(attempt, this.backoff.length - 1)] ?? 1000, signal);
      }
    }
  }
  private async json(accountId: string, argv: readonly string[], signal: AbortSignal): Promise<Json> {
    const result = await this.call(accountId, argv, signal);
    result.dispose();
    return result.value;
  }
  private asFailure(error: unknown): never {
    if (error instanceof JobFailure) throw error;
    if (error instanceof DwsExportError) {
      if (error.code === "dws_cancelled") throw new Error("aborted");
      if (FATAL.has(error.code)) throw new JobFailure(error.code);
    }
    throw error;
  }

  // ---- tree
  private async loadRoot(link: ParsedLink, ctx: Ctx): Promise<WNode> {
    const base = { parentWorkspace: link.workspaceId, depth: 0, relPath: "", childHint: undefined };
    if (link.kind === "space") {
      const record = unwrapRecord(await this.json(ctx.accountId, DWS_COMMANDS.spaceInfo(link.workspaceId!), ctx.signal));
      const title = record === null ? link.workspaceId! : (firstString(record, ["name", "title", "workspaceName"]) ?? link.workspaceId!);
      return { ...base, nodeId: link.workspaceId!, title, kind: "folder", ext: "", modifiedAt: null, version: null, size: null, spaceId: null, isSpace: true };
    }
    const record = unwrapRecord(await this.json(ctx.accountId, DWS_COMMANDS.nodeInfo(link.nodeArg), ctx.signal));
    const item = record === null ? null : describe(record);
    if (item === null) {
      if (link.nodeId === null) throw new DwsExportError("dws_output_unparsed");
      return { ...base, nodeId: link.nodeId, title: link.nodeId, kind: "other", ext: "", modifiedAt: null, version: null, size: null, spaceId: null, isSpace: false };
    }
    return { ...base, ...item, isSpace: false, childHint: childHintOf(record) };
  }

  private async listChildren(parent: WNode, ctx: Ctx): Promise<WNode[]> {
    const out: WNode[] = [];
    const seenCursor = new Set<string>();
    let cursor: string | null = null;
    for (let pages = 0; pages < DT_LIMITS.pageMax; pages++) {
      const argv = parent.isSpace ? DWS_COMMANDS.listWiki(parent.nodeId, null, cursor)
        : parent.parentWorkspace !== null ? DWS_COMMANDS.listWiki(parent.parentWorkspace, parent.nodeId, cursor)
          : DWS_COMMANDS.listFolder(parent.nodeId, cursor);
      const page = pageOf(await this.json(ctx.accountId, argv, ctx.signal));
      if (page.items === null) throw new DwsExportError("dws_output_unparsed");
      for (const raw of page.items) {
        const record = isObject(raw) ? unwrapRecord(raw) : null;
        let item = record === null ? null : describe(record);
        if (item === null) continue; // an element without a usable id cannot be fetched; reported through the count mismatch only
        if (ctx.excluded.has(item.nodeId)) continue;
        if (ctx.count >= DT_LIMITS.nodes) { ctx.truncated = true; return out; }
        ctx.count++;
        let childHint = childHintOf(record), skip: string | undefined;
        // doc.list.v1 can omit extension/contentType even for ordinary adoc
        // children. Resolve missing metadata before rejecting or traversing it.
        if (item.kind === "other" && item.ext === "") {
          try {
            const detail = unwrapRecord(await this.json(ctx.accountId, DWS_COMMANDS.nodeInfo(item.nodeId), ctx.signal));
            const resolved = detail === null ? null : describe(detail);
            if (resolved === null || resolved.nodeId !== item.nodeId) throw new DwsExportError("dws_output_unparsed");
            item = resolved;
            childHint = childHintOf(detail) ?? childHint;
          } catch (error) {
            if (!(error instanceof DwsExportError)) throw error;
            if (FATAL.has(error.code) || error.code === "dws_cancelled") this.asFailure(error);
            skip = skipReasonOf(error.code);
          }
        }
        out.push({ ...item, parentWorkspace: parent.parentWorkspace ?? (parent.isSpace ? parent.nodeId : null), depth: parent.depth + 1, isSpace: false, relPath: "", childHint, ...(skip === undefined ? {} : { skip }) });
      }
      if (page.more === false || page.next === null || seenCursor.has(page.next)) break;
      seenCursor.add(page.next);
      cursor = page.next;
    }
    return out;
  }

  private async expand(node: WNode, ctx: Ctx): Promise<void> {
    if (node.kind !== "folder" && node.kind !== "doc") return;
    if (node.kind === "doc" && node.childHint === false) return;
    // An excluded document drops its child pages with it, so the listing is never fetched.
    if (node.kind === "doc" && ctx.excluded.has(node.nodeId)) return;
    if (node.depth >= DT_LIMITS.depth) {
      if (node.kind === "doc") node.listSkip = "too_deep";
      else node.skip = "too_deep";
      return;
    }
    try {
      node.children = await this.listChildren(node, ctx);
    } catch (error) {
      if (!(error instanceof DwsExportError)) throw error;
      if (FATAL.has(error.code) || error.code === "dws_cancelled") this.asFailure(error);
      if (ctx.mode === "preview" && node.depth === 0) throw error;
      if (node.kind === "doc") node.listSkip = skipReasonOf(error.code);
      else node.skip = skipReasonOf(error.code);
      ctx.listErrors.set(node, error.code);
      return;
    }
    for (const child of node.children) {
      if (ctx.count >= DT_LIMITS.nodes && ctx.truncated) break;
      await this.expand(child, ctx);
    }
  }

  private async tree(link: ParsedLink, ctx: Ctx): Promise<WNode | null> {
    try {
      const root = await this.loadRoot(link, ctx);
      if (ctx.excluded.has(root.nodeId)) return null;
      ctx.count++;
      await this.expand(root, ctx);
      return root;
    } catch (error) { return this.asFailure(error); }
  }

  // ---- preview
  async preview(accountId: string, links: string[], signal: AbortSignal): Promise<DtPreview> {
    const roots: DtPreview["roots"] = [];
    const totals = { docs: 0, skipped: 0 };
    for (const raw of links) {
      const link = normalizeLink(raw);
      if (typeof link === "string") { roots.push({ link: raw, ok: false, error: link }); continue; }
      const ctx: Ctx = { accountId, signal, excluded: new Set(), mode: "preview", count: 0, truncated: false, listErrors: new Map() };
      try {
        const root = await this.tree(link, ctx);
        if (root === null) { roots.push({ link: raw, ok: false, error: "failed" }); continue; }
        const node = toDtNode(root, totals);
        roots.push({ link: raw, ok: true, node, ...(ctx.truncated ? { error: "node_limit" } : {}) });
      } catch (error) {
        if (error instanceof JobFailure || (error instanceof Error && error.message === "aborted")) throw error;
        const code = error instanceof DwsExportError ? error.code : "dws_exec_failed";
        roots.push({ link: raw, ok: false, error: code === "dws_no_permission" ? "no_permission" : code === "dws_rate_limited" ? "rate_limited" : code === "dws_output_unparsed" ? "unsupported" : "failed" });
      }
    }
    return { roots, totals };
  }

  // ---- collect
  async collect(job: CollectJob, spoolDir: string, onProgress: (done: number, total: number) => void, signal: AbortSignal): Promise<CollectResult> {
    const result: CollectResult = { files: [], skipped: [], sources: [] };
    const excluded = new Set(job.excludeNodeIds);
    const names = new NameBook();
    const seenNodes = new Set<string>();
    const leaves: Array<{ node: WNode; rootNodeId: string }> = [];
    let truncated = false;

    for (const raw of job.links) {
      const link = normalizeLink(raw);
      if (typeof link === "string") { result.skipped.push({ path: raw, reason: link }); continue; }
      const ctx: Ctx = { accountId: job.accountId, signal, excluded, mode: "collect", count: 0, truncated: false, listErrors: new Map() };
      let root: WNode | null;
      try { root = await this.tree(link, ctx); }
      catch (error) {
        if (error instanceof DwsExportError) { result.skipped.push({ path: raw, reason: skipReasonOf(error.code) }); continue; }
        throw error;
      }
      if (ctx.truncated) truncated = true;
      if (root === null) continue;
      const rootDir = root.kind === "folder" ? names.unique("", root.title, "", DT_LIMITS.dirNameBytes) : "";
      this.layout(root, rootDir, names, leaves, link.kind === "space" ? link.workspaceId! : root.nodeId, seenNodes);
    }
    // A job that would silently drop part of the tree is refused instead.
    if (truncated) throw new JobFailure("too_many_nodes", "collect");

    const total = leaves.filter(leaf => leaf.node.kind === "doc" || leaf.node.kind === "file").filter(leaf => leaf.node.skip === undefined).length;
    let done = 0;
    let bytes = 0;
    onProgress(0, total);
    for (const { node, rootNodeId } of leaves) {
      if (signal.aborted) throw new Error("aborted");
      const row = (patch: Partial<SourceInput>): SourceInput => ({
        nodeId: node.nodeId, url: `https://alidocs.dingtalk.com/i/nodes/${node.nodeId}`, rootNodeId, relPath: node.relPath, title: node.title,
        nodeType: node.kind === "doc" || node.kind === "file" ? node.kind : node.kind === "sheet" ? "sheet" : "other",
        remoteModifiedAt: node.modifiedAt, remoteVersion: node.version, contentSha256: null, sizeBytes: 0, fetchedAt: this.now(), state: "skipped", skipReason: null, ...patch,
      });
      const skip = (reason: string) => {
        result.skipped.push({ path: node.relPath, reason });
        result.sources.push(row({ state: "skipped", skipReason: reason }));
      };
      // A document whose child listing failed keeps its own content; the lost subtree is reported once, without a second source row.
      if (node.listSkip !== undefined) result.skipped.push({ path: node.relPath, reason: node.listSkip });
      const preset = node.skip ?? (node.kind === "sheet" ? "sheet" : node.kind === "other" || node.kind === "folder" ? "unsupported" : null);
      if (preset !== null) { skip(preset); continue; }
      const problem = node.kind === "doc" || node.kind === "file" ? classifyFile(node.relPath) : "unsupported_format";
      if (problem !== null) { skip("unsupported"); continue; }
      if (node.size !== null && node.size > LIMITS.fileBytes) { skip("too_large"); done++; onProgress(done, total); continue; }
      try {
        const written = node.kind === "doc" ? await this.fetchDoc(job.accountId, node, spoolDir, signal) : await this.fetchFile(job.accountId, node, spoolDir, signal);
        if (typeof written === "string") skip(written);
        else {
          bytes += written.size;
          if (bytes > LIMITS.jobBytes) throw new JobFailure("too_large", "collect");
          result.files.push({ relPath: node.relPath, size: written.size });
          result.sources.push(row({ state: "active", contentSha256: written.sha256, sizeBytes: written.size, remoteModifiedAt: written.modifiedAt, remoteVersion: written.version }));
        }
      } catch (error) {
        if (error instanceof DwsExportError) {
          if (FATAL.has(error.code)) throw new JobFailure(error.code, "collect");
          if (error.code === "dws_cancelled") throw new Error("aborted");
          skip(skipReasonOf(error.code));
        } else throw error;
      }
      done++;
      onProgress(done, total);
    }
    return result;
  }

  /** Walks the tree in a stable order, assigning unique relative paths. */
  private layout(node: WNode, dir: string, names: NameBook, leaves: Array<{ node: WNode; rootNodeId: string }>, rootKey: string, seen: Set<string>): void {
    if (node.kind === "doc") {
      this.place(node, dir, names, leaves, rootKey, seen);
      if ((node.children?.length ?? 0) > 0) this.layoutChildren(node, this.childDir(node, dir, names), names, leaves, rootKey, seen);
      return;
    }
    if (node.kind !== "folder") { this.place(node, dir, names, leaves, rootKey, seen); return; }
    this.layoutChildren(node, dir, names, leaves, rootKey, seen);
    // A folder that could not be listed (permission, rate limit, depth) is reported once, under its own path.
    if (node.skip !== undefined) leaves.push({ node: { ...node, relPath: dir === "" ? sanitizeName(node.title, DT_LIMITS.dirNameBytes) : dir }, rootNodeId: rootKey });
  }

  private layoutChildren(node: WNode, dir: string, names: NameBook, leaves: Array<{ node: WNode; rootNodeId: string }>, rootKey: string, seen: Set<string>): void {
    for (const child of node.children ?? []) {
      if (child.kind === "folder") this.layout(child, this.childDir(child, dir, names), names, leaves, rootKey, seen);
      else this.layout(child, dir, names, leaves, rootKey, seen);
    }
  }

  /** Children of a document live in a directory named after it, next to its own exported file. */
  private childDir(node: WNode, dir: string, names: NameBook): string {
    const name = names.unique(dir, node.title, "", DT_LIMITS.dirNameBytes);
    return dir === "" ? name : `${dir}/${name}`;
  }

  private place(node: WNode, dir: string, names: NameBook, leaves: Array<{ node: WNode; rootNodeId: string }>, rootKey: string, seen: Set<string>): void {
    if (seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    const ext = node.kind === "doc" ? ".md" : node.ext !== "" && node.kind !== "other" ? `.${node.ext}` : "";
    let base = node.title;
    if (ext !== "" && node.kind !== "doc" && base.toLowerCase().endsWith(ext)) base = base.slice(0, base.length - ext.length);
    const name = names.unique(dir, base, ext, DT_LIMITS.fileNameBytes);
    node.relPath = dir === "" ? name : `${dir}/${name}`;
    const normal = normalizeRelPath(node.relPath);
    if (!normal.ok) node.skip = "unsupported";
    leaves.push({ node, rootNodeId: rootKey });
  }

  private async fetchDoc(accountId: string, node: WNode, spoolDir: string, signal: AbortSignal): Promise<{ size: number; sha256: string; modifiedAt: string | null; version: string | null } | string> {
    let modifiedAt = node.modifiedAt;
    let version = node.version;
    if (modifiedAt === null) {
      try {
        const record = unwrapRecord(await this.json(accountId, DWS_COMMANDS.nodeInfo(node.nodeId), signal));
        const info = record === null ? null : describe(record);
        if (info !== null) { modifiedAt = info.modifiedAt; version = version ?? info.version; }
      } catch (error) {
        if (error instanceof DwsExportError && !FATAL.has(error.code) && error.code !== "dws_cancelled" && error.code !== "dws_no_permission") { /* metadata is optional */ }
        else throw error;
      }
    }
    const markdown = markdownOf(await this.json(accountId, DWS_COMMANDS.readDoc(node.nodeId), signal));
    if (markdown === null) return "unsupported";
    if (markdown.trim() === "") return "empty";
    const body = Buffer.from(markdown, "utf8");
    const digest = sha256(body);
    const header = `<!-- source: https://alidocs.dingtalk.com/i/nodes/${node.nodeId} · modified: ${modifiedAt ?? "-"} · version: ${version ?? "-"} · sha256: ${digest} -->\n`;
    const data = Buffer.concat([Buffer.from(header, "utf8"), body]);
    if (data.length > LIMITS.fileBytes) return "too_large";
    this.write(spoolDir, node.relPath, data);
    return { size: data.length, sha256: digest, modifiedAt, version };
  }

  private async fetchFile(accountId: string, node: WNode, spoolDir: string, signal: AbortSignal): Promise<{ size: number; sha256: string; modifiedAt: string | null; version: string | null } | string> {
    let modifiedAt = node.modifiedAt;
    let size = node.size;
    if (size === null || modifiedAt === null) {
      try {
        const record = unwrapRecord(await this.json(accountId, DWS_COMMANDS.fileInfo(node.nodeId, node.spaceId), signal));
        const info = record === null ? null : describe(record);
        if (info !== null) { size = size ?? info.size; modifiedAt = modifiedAt ?? info.modifiedAt; }
      } catch (error) {
        if (error instanceof DwsExportError && !FATAL.has(error.code) && error.code !== "dws_cancelled" && error.code !== "dws_no_permission") { /* metadata is optional */ }
        else throw error;
      }
      if (size !== null && size > LIMITS.fileBytes) return "too_large";
    }
    const result = await this.call(accountId, DWS_COMMANDS.download(node.nodeId, node.spaceId, node.ext), signal, { scratch: true, timeoutMs: 300_000 });
    try {
      const dir = result.scratchDir;
      if (dir === null) return "failed";
      let file = join(dir, `download.${node.ext}`);
      try { if (!lstatSync(file).isFile()) return "failed"; }
      catch {
        // DWS may have named the file itself; accept a single regular file.
        const entries = readdirSync(dir).filter(entry => { try { return lstatSync(join(dir, entry)).isFile(); } catch { return false; } });
        if (entries.length !== 1) return "failed";
        file = join(dir, entries[0]!);
      }
      const stat = lstatSync(file);
      if (stat.size > LIMITS.fileBytes) return "too_large";
      if (stat.size === 0) return "empty";
      const data = readFileSync(file);
      this.write(spoolDir, node.relPath, data);
      return { size: data.length, sha256: sha256(data), modifiedAt, version: node.version };
    } finally { result.dispose(); }
  }

  private write(spoolDir: string, relPath: string, data: Uint8Array): void {
    removeSpoolFile(spoolDir, relPath);
    writeSpoolChunk(spoolDir, relPath, 0, data);
  }
}

// ------------------------------------------------------------------------------------------------- preview shape

function toDtNode(node: WNode, totals: { docs: number; skipped: number }): DtNode {
  const base = { nodeId: node.nodeId, title: node.title };
  const children = (node.children ?? []).map(child => toDtNode(child, totals));
  const subtree = children.length > 0 ? { children } : {};
  if (node.kind === "folder") {
    if (node.skip !== undefined) {
      totals.skipped++;
      return { ...base, type: node.isSpace ? "space" : "folder", includable: false, skipReason: node.skip === "no_permission" ? "no_permission" : "unsupported", ...subtree };
    }
    return { ...base, type: node.isSpace ? "space" : "folder", includable: true, ...subtree };
  }
  const type: DtNodeType = node.kind === "doc" ? "doc" : node.kind === "file" ? "file" : "other";
  const listSkip = node.listSkip === undefined ? {} : { listSkip: node.listSkip };
  if (node.listSkip !== undefined) totals.skipped++;
  if (node.kind === "sheet") { totals.skipped++; return { ...base, type, includable: false, skipReason: "sheet", ...listSkip, ...subtree }; }
  if (node.kind === "other") { totals.skipped++; return { ...base, type, includable: false, skipReason: node.skip === "no_permission" ? "no_permission" : "unsupported", ...listSkip, ...subtree }; }
  if (node.size !== null && node.size > LIMITS.fileBytes) { totals.skipped++; return { ...base, type, includable: false, skipReason: "too_large", ...listSkip, ...subtree }; }
  totals.docs++;
  return { ...base, type, includable: true, ...listSkip, ...subtree };
}
