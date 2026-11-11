import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { DT_LIMITS, DwsDingTalkCollector, describe as describeNode, isoOf, normalizeLink, pageOf, DWS_COMMANDS } from "../src/knowledge/kb-create/dingtalk.ts";
import { DwsExportError, DWS_SCRATCH, createDwsExportRunner, type DwsExportCode, type DwsExportOptions, type DwsExportRunner } from "../src/accounts/personal-tools/dws-export.ts";
import { JobFailure } from "../src/knowledge/kb-create/orchestrator.ts";
import { classifyFile, LIMITS } from "../src/knowledge/kb-create/spool.ts";
import { fixture, type Fixture } from "./helpers/kb-create-fixture.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { DwsInflightRegistry } from "../src/accounts/personal-tools/dws-inflight.ts";

// ------------------------------------------------------------------------------------------------ fake DWS tree
interface FNode { id: string; name: string; ext?: string; type?: "folder"; modified?: number | string; version?: number; size?: number; content?: string; bytes?: Buffer; fail?: DwsExportCode; children?: FNode[] }
const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const doc = (id: string, name: string, content: string, extra: Partial<FNode> = {}): FNode => ({ id, name, ext: "adoc", modified: 1_790_000_000_000, version: 3, content, ...extra });
const folder = (id: string, name: string, children: FNode[]): FNode => ({ id, name, type: "folder", ext: "folder", children });

class FakeDws implements DwsExportRunner {
  calls: Array<{ user: string; argv: string[]; at: number }> = [];
  open = 0; maxOpen = 0;
  pageSize = 2;
  space: { id: string; name: string; children: FNode[] } | null = null;
  loggedIn: "yes" | "no" | "expired" = "yes";
  /** per node id: number of rate-limit answers before success (Infinity = always) */
  rateLimited = new Map<string, number>();
  onCall: ((argv: string[]) => void) | null = null;
  constructor(public roots: FNode[]) {}

  private all(): Map<string, FNode> {
    const out = new Map<string, FNode>();
    const add = (nodes: FNode[]) => { for (const node of nodes) { out.set(node.id, node); add(node.children ?? []); } };
    add(this.roots);
    if (this.space) add(this.space.children);
    return out;
  }
  private record(node: FNode) {
    return { nodeId: node.id, name: node.name, extension: node.ext ?? "", nodeType: node.type ?? "file", contentType: node.ext === "adoc" || node.ext === "axls" ? "ALIDOC" : "DOCUMENT",
      hasChildren: (node.children?.length ?? 0) > 0,
      ...(node.modified === undefined ? {} : { updateTime: node.modified }), ...(node.version === undefined ? {} : { version: node.version }), ...(node.size === undefined ? {} : { fileSize: node.size }) };
  }
  private page(children: FNode[], argv: string[]) {
    const cursorAt = argv.indexOf("--cursor");
    const start = cursorAt < 0 ? 0 : Number(argv[cursorAt + 1]);
    const limit = Math.min(this.pageSize, 50);
    const slice = children.slice(start, start + limit);
    const more = start + limit < children.length;
    return { success: true, body: { nodes: slice.map(node => this.record(node)), hasMore: more, ...(more ? { nextPageToken: String(start + limit) } : {}) } };
  }
  async run(user: string, argv: readonly string[], options: DwsExportOptions) {
    const args = [...argv];
    this.calls.push({ user, argv: args, at: Date.now() });
    this.onCall?.(args);
    this.open++; this.maxOpen = Math.max(this.maxOpen, this.open);
    try {
      await Promise.resolve();
      if (this.loggedIn === "no") throw new DwsExportError("dws_login_required");
      if (this.loggedIn === "expired") throw new DwsExportError("dws_auth_expired");
      if (options.signal.aborted) throw new DwsExportError("dws_cancelled");
      const nodes = this.all();
      const flag = (name: string) => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1]!; };
      const node = (id: string | null) => { const found = id === null ? undefined : nodes.get(id); if (!found) throw new DwsExportError("dws_no_permission"); if (found.fail) throw new DwsExportError(found.fail); return found; };
      const limited = (id: string) => { const left = this.rateLimited.get(id); if (left === undefined || left <= 0) return; this.rateLimited.set(id, left - 1); throw new DwsExportError("dws_rate_limited"); };
      const [a, b] = args;
      let value: unknown;
      let scratchDir: string | null = null;
      if (a === "doc" && b === "info") { const n = node(flag("--node")); value = { success: true, body: this.record(n) }; }
      else if (a === "wiki" && b === "space") { value = { success: true, result: { workspaceId: this.space!.id, name: this.space!.name } }; }
      else if (a === "wiki" && b === "node") {
        const folderId = flag("--folder");
        value = this.page(folderId === null ? this.space!.children : node(folderId).children ?? [], args);
      }
      else if (a === "doc" && b === "+list") { value = this.page(node(flag("--folder")).children ?? [], args); }
      else if (a === "doc" && b === "read") { const n = node(flag("--node")); limited(n.id); value = { success: true, body: { content: n.content ?? "" } }; }
      else if (a === "drive" && b === "info") { const n = node(flag("--node")); value = { success: true, body: this.record(n) }; }
      else if (a === "drive" && b === "download") {
        const n = node(flag("--node")); limited(n.id);
        scratchDir = mkdtempSync(join(tmpdir(), "fake-dws-scratch-"));
        const out = flag("--output")!.split(DWS_SCRATCH).join(scratchDir);
        writeFileSync(out, n.bytes ?? Buffer.from("x"));
        value = { success: true, body: { localPath: out } };
      } else throw new DwsExportError("dws_exec_failed");
      const dir = scratchDir;
      return { value, scratchDir: dir, dispose: () => { if (dir) rmSync(dir, { recursive: true, force: true }); } };
    } finally { this.open--; }
  }
}

const ACCOUNT = randomUUID();
const noSleep = async () => {};
const collector = (dws: FakeDws, extra: Partial<ConstructorParameters<typeof DwsDingTalkCollector>[0]> = {}) =>
  new DwsDingTalkCollector({ runner: dws, minIntervalMs: 0, sleep: noSleep, backoffMs: [1, 2, 4, 8, 16], ...extra });
const job = (links: string[], excludeNodeIds: string[] = []) => ({ jobId: randomUUID(), accountId: ACCOUNT, name: "kb", links, excludeNodeIds });
const NODE = (id: string) => `https://alidocs.dingtalk.com/i/nodes/${id}`;

const dirs: string[] = [];
const spool = () => { const dir = mkdtempSync(join(tmpdir(), "dt-spool-")); mkdirSync(join(dir, "files")); dirs.push(dir); return dir; };
const live = new AbortController().signal;
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const read = (dir: string, rel: string) => readFileSync(join(dir, "files", ...rel.split("/")));

describe("links and shapes", () => {
  test("normalizeLink strips query and fragment, keeps dentryKey, rejects the rest", () => {
    expect(normalizeLink("https://alidocs.dingtalk.com/i/nodes/AbC123?utm_source=x&doc_type=wiki_doc#frag")).toMatchObject({ kind: "node", url: NODE("AbC123"), nodeId: "AbC123", nodeArg: "AbC123" });
    expect(normalizeLink("https://alidocs.dingtalk.com/i/spaces/WS9/overview?x=1")).toMatchObject({ kind: "space", workspaceId: "WS9", url: "https://alidocs.dingtalk.com/i/spaces/WS9/overview" });
    expect(normalizeLink("https://alidocs.dingtalk.com/i/spaces/WS9/overview/")).toMatchObject({ kind: "space" });
    expect(normalizeLink("https://alidocs.dingtalk.com/document/edit?dentryKey=wo1g3x54&utm=1&chInfo=2#a")).toMatchObject({ kind: "node", nodeId: null, nodeArg: "https://alidocs.dingtalk.com/document/edit?dentryKey=wo1g3x54", url: "https://alidocs.dingtalk.com/document/edit?dentryKey=wo1g3x54" });
    expect(normalizeLink("https://alidocs.dingtalk.com/document/preview?cid=1&docKey=2&dentryKey=zzz")).toMatchObject({ url: "https://alidocs.dingtalk.com/document/preview?dentryKey=zzz" });
    expect(normalizeLink("https://alidocs.dingtalk.com/i/p/Y7kmbokZp3pgGLq2")).toBe("share_link_unsupported");
    for (const bad of ["http://alidocs.dingtalk.com/i/nodes/a", "https://evil.example/i/nodes/a", "https://alidocs.dingtalk.com.evil.example/i/nodes/a", "https://alidocs.dingtalk.com/i/nodes/-rf", "https://alidocs.dingtalk.com/document/edit", "https://u:p@alidocs.dingtalk.com/i/nodes/a", "nonsense", "https://alidocs.dingtalk.com/i/nodes/a/b"]) {
      expect(normalizeLink(bad)).toBe("invalid_link");
    }
  });

  test("describe / isoOf / pageOf are defensive about shapes", () => {
    expect(describeNode({ nodeId: "a", name: "x", extension: "adoc" })).toMatchObject({ kind: "doc" });
    expect(describeNode({ fileId: "b", fileName: "r.PDF", type: "file" })).toMatchObject({ kind: "file", ext: "pdf" });
    expect(describeNode({ nodeId: "c", name: "t", extension: "axls" })?.kind).toBe("sheet");
    expect(describeNode({ nodeId: "d", name: "m", extension: "amind" })?.kind).toBe("other");
    expect(describeNode({ nodeId: "e", name: "v.mp4", extension: "mp4" })?.kind).toBe("other");
    expect(describeNode({ nodeId: "f", name: "f", dentryType: "folder" })?.kind).toBe("folder");
    expect(describeNode({ name: "no id" })).toBeNull();
    expect(describeNode({ nodeId: "-bad", name: "x" })).toBeNull();
    expect(isoOf(1_790_000_000_000)).toBe("2026-09-21T14:13:20.000Z");
    expect(isoOf(1_790_000_000)).toBe("2026-09-21T14:13:20.000Z");
    expect(isoOf("2026-08-01 08:00:00")).toBe("2026-08-01T00:00:00.000Z");
    expect(isoOf("2026-08-01T00:00:00Z")).toBe("2026-08-01T00:00:00.000Z");
    expect(isoOf("garbage")).toBeNull();
    expect(isoOf(undefined)).toBeNull();
    expect(pageOf({ success: true, body: { items: [1], hasMore: true, nextCursor: "c2" } })).toEqual({ items: [1], next: "c2", more: true });
    expect(pageOf([1, 2])).toEqual({ items: [1, 2], next: null, more: null });
    expect(pageOf({ nothing: true }).items).toBeNull();
  });

  test("the command table keeps the documented argv", () => {
    expect(DWS_COMMANDS.readDoc("n1")).toEqual(["doc", "read", "--node", "n1", "--format", "json"]);
    expect(DWS_COMMANDS.listWiki("ws", "f", "c")).toEqual(["wiki", "node", "list", "--workspace", "ws", "--folder", "f", "--limit", "50", "--cursor", "c", "--format", "json"]);
    expect(DWS_COMMANDS.download("n", "123", "pdf")).toContain(`${DWS_SCRATCH}/download.pdf`);
  });
});

describe("preview", () => {
  test("lists a folder through pagination; sheets, mind maps, media and big files show as not includable", async () => {
    const tree = folder("F1", "产品", [
      doc("d1", "需求", "a"), doc("d2", "设计", "b"), doc("d3", "三", "c"),
      { id: "s1", name: "报表", ext: "axls" }, { id: "m1", name: "脑图", ext: "amind" }, { id: "v1", name: "录音.mp3", ext: "mp3" },
      { id: "p1", name: "合同.pdf", ext: "pdf", size: 1000 }, { id: "p2", name: "巨大.pdf", ext: "pdf", size: LIMITS.fileBytes + 1 },
      folder("F2", "子目录", [doc("d4", "深", "z")]),
    ]);
    const dws = new FakeDws([tree]);
    const preview = await collector(dws).preview(ACCOUNT, [NODE("F1"), "https://alidocs.dingtalk.com/i/p/abc", "bogus"], live);
    expect(preview.roots.map(root => [root.ok, root.error])).toEqual([[true, undefined], [false, "share_link_unsupported"], [false, "invalid_link"]]);
    const node = preview.roots[0]!.node!;
    expect(node).toMatchObject({ nodeId: "F1", type: "folder", includable: true });
    const byId = new Map(node.children!.map(child => [child.nodeId, child]));
    expect(byId.size).toBe(9); // five pages of two, nothing lost
    expect(byId.get("s1")).toMatchObject({ includable: false, skipReason: "sheet" });
    expect(byId.get("m1")).toMatchObject({ includable: false, skipReason: "unsupported" });
    expect(byId.get("v1")).toMatchObject({ includable: false, skipReason: "unsupported" });
    expect(byId.get("p2")).toMatchObject({ includable: false, skipReason: "too_large" });
    expect(byId.get("p1")).toMatchObject({ type: "file", includable: true });
    expect(byId.get("F2")!.children![0]).toMatchObject({ nodeId: "d4", type: "doc", includable: true });
    expect(preview.totals).toEqual({ docs: 5, skipped: 4 });
    expect(dws.calls.filter(call => call.argv[0] === "doc" && call.argv[1] === "+list" && call.argv.includes("--cursor")).length).toBeGreaterThan(0);
  });

  test("a knowledge-base space lists through wiki node list with its workspace; a single doc previews as itself", async () => {
    const dws = new FakeDws([doc("solo", "单篇", "x")]);
    dws.space = { id: "WS1", name: "团队库", children: [folder("W1", "章节", [doc("w2", "二", "y")]), doc("w3", "三", "z")] };
    const preview = await collector(dws).preview(ACCOUNT, ["https://alidocs.dingtalk.com/i/spaces/WS1/overview", NODE("solo")], live);
    expect(preview.roots[0]!.node).toMatchObject({ nodeId: "WS1", title: "团队库", type: "space" });
    expect(preview.roots[0]!.node!.children!.map(child => child.nodeId)).toEqual(["W1", "w3"]);
    expect(dws.calls.some(call => call.argv.join(" ").startsWith("wiki node list --workspace WS1 --folder W1"))).toBe(true);
    expect(preview.roots[1]!.node).toMatchObject({ nodeId: "solo", type: "doc", includable: true });
    expect(preview.totals).toEqual({ docs: 3, skipped: 0 });
  });

  test("no permission on the root is a per-link error; a missing login fails the whole preview", async () => {
    const dws = new FakeDws([doc("ok", "ok", "x")]);
    const preview = await collector(dws).preview(ACCOUNT, [NODE("ghost"), NODE("ok")], live);
    expect(preview.roots.map(root => [root.ok, root.error])).toEqual([[false, "no_permission"], [true, undefined]]);
    dws.loggedIn = "no";
    await expect(collector(dws).preview(ACCOUNT, [NODE("ok")], live)).rejects.toMatchObject({ code: "dws_login_required" });
    dws.loggedIn = "expired";
    await expect(collector(dws).preview(ACCOUNT, [NODE("ok")], live)).rejects.toMatchObject({ code: "dws_auth_expired" });
  });

  test("a runaway tree stops at 5000 nodes and says so", async () => {
    const children = Array.from({ length: DT_LIMITS.nodes + 20 }, (_, i) => doc(`x${i}`, `d${i}`, "c"));
    const dws = new FakeDws([folder("BIG", "big", children)]);
    dws.pageSize = 50;
    const preview = await collector(dws).preview(ACCOUNT, [NODE("BIG")], live);
    expect(preview.roots[0]).toMatchObject({ ok: true, error: "node_limit" });
    expect(preview.roots[0]!.node!.children!.length).toBe(DT_LIMITS.nodes - 1);
    await expect(collector(dws).collect(job([NODE("BIG")]), spool(), () => {}, live)).rejects.toMatchObject({ code: "too_many_nodes" });
  });

  test("a folder deeper than 10 levels is not entered", async () => {
    let inner: FNode = doc("leaf", "leaf", "x");
    for (let level = 13; level >= 1; level--) inner = folder(`L${level}`, `l${level}`, [inner]);
    const dws = new FakeDws([inner]);
    const dir = spool();
    const result = await collector(dws).collect(job([NODE("L1")]), dir, () => {}, live);
    expect(result.files).toEqual([]);
    expect(result.skipped.at(-1)!.reason).toBe("too_deep");
    expect(dws.calls.some(call => call.argv.includes("L12"))).toBe(false);
  });
});

describe("collect", () => {
  const TREE = () => folder("ROOT", "产品/资料", [
    doc("d1", "需求: 方案?", "# 需求\n正文", { modified: "2026-08-01 08:00:00", version: 7 }),
    doc("d2", "需求: 方案?", "另一篇同名"),
    doc("d3", ".隐藏", "dot"),
    doc("d4", "x".repeat(300), "long title"),
    doc("d5", "无权限", "x", { fail: "dws_no_permission" }),
    doc("d6", "空白", "   \n"),
    { id: "s1", name: "表格", ext: "axls" },
    { id: "w1", name: "白板", ext: "adraw" },
    { id: "p1", name: "合同.pdf", ext: "pdf", size: 4, modified: 1_790_000_000_000, bytes: Buffer.from("%PDF") },
    { id: "p2", name: "大.pdf", ext: "pdf", size: LIMITS.fileBytes + 5 },
    { id: "t1", name: "笔记", ext: "txt", modified: 1_790_000_000_000, bytes: Buffer.from("plain") },
    { id: "z1", name: "包.zip", ext: "zip", size: 3 },
    folder("F2", "子:目录", [doc("d7", "深", "deep")]),
    folder("F3", "子:目录", [doc("d8", "深", "deep2")]),
  ]);

  test("writes docs with the source header, drive files byte for byte, and one manifest row per node", async () => {
    const dws = new FakeDws([TREE()]);
    const dir = spool();
    const progress: Array<[number, number]> = [];
    const result = await collector(dws).collect(job([NODE("ROOT")]), dir, (done, total) => progress.push([done, total]), live);

    const byNode = new Map(result.sources.map(row => [row.nodeId, row]));
    const d1 = byNode.get("d1")!;
    expect(d1.relPath).toBe("产品_资料/需求_ 方案_.md");
    const text = read(dir, d1.relPath).toString("utf8");
    const [header, ...rest] = text.split("\n");
    const body = rest.join("\n");
    expect(header).toBe(`<!-- source: ${NODE("d1")} · modified: 2026-08-01T00:00:00.000Z · version: 7 · sha256: ${sha(body)} -->`);
    expect(body).toBe("# 需求\n正文");
    expect(d1).toMatchObject({ nodeId: "d1", url: NODE("d1"), rootNodeId: "ROOT", title: "需求: 方案?", nodeType: "doc", remoteModifiedAt: "2026-08-01T00:00:00.000Z", remoteVersion: "7", contentSha256: sha(body), sizeBytes: Buffer.byteLength(text), state: "active", skipReason: null });
    expect(d1.fetchedAt).toBeGreaterThan(0);

    // de-duplication in one directory, hidden and over-long names
    expect(byNode.get("d2")!.relPath).toBe("产品_资料/需求_ 方案_ (2).md");
    expect(byNode.get("d3")!.relPath).toBe("产品_资料/_隐藏.md");
    const long = byNode.get("d4")!.relPath.split("/").pop()!;
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(DT_LIMITS.fileNameBytes);
    expect(long.endsWith(".md")).toBe(true);
    expect(byNode.get("d7")!.relPath).toBe("产品_资料/子_目录/深.md");
    expect(byNode.get("d8")!.relPath).toBe("产品_资料/子_目录 (2)/深.md");

    // drive files keep their extension; the signature is over the bytes
    expect(read(dir, byNode.get("p1")!.relPath).toString()).toBe("%PDF");
    expect(byNode.get("p1")!).toMatchObject({ relPath: "产品_资料/合同.pdf", nodeType: "file", contentSha256: sha("%PDF"), sizeBytes: 4, remoteModifiedAt: "2026-09-21T14:13:20.000Z", state: "active" });
    expect(byNode.get("t1")!.relPath).toBe("产品_资料/笔记.txt");

    // skip reasons
    const skipped = Object.fromEntries(result.sources.filter(row => row.state === "skipped").map(row => [row.nodeId, row.skipReason]));
    expect(skipped).toEqual({ d5: "no_permission", d6: "empty", s1: "sheet", w1: "unsupported", p2: "too_large", z1: "unsupported" });
    expect(result.skipped.map(item => item.reason).sort()).toEqual(Object.values(skipped).map(String).sort());
    for (const row of result.sources.filter(item => item.state === "skipped")) expect(row).toMatchObject({ contentSha256: null, sizeBytes: 0 });

    // every file passes the packer's path rules and exists with the reported size
    expect(result.files.length).toBe(result.sources.filter(row => row.state === "active").length);
    for (const file of result.files) { expect(classifyFile(file.relPath)).toBeNull(); expect(read(dir, file.relPath).length).toBe(file.size); }
    expect(progress[0]).toEqual([0, 11]);
    expect(progress.at(-1)).toEqual([11, 11]);
  });

  test("excluded node ids drop a document or a whole folder subtree", async () => {
    const dws = new FakeDws([TREE()]);
    const result = await collector(dws).collect(job([NODE("ROOT")], ["F2", "d1", "s1"]), spool(), () => {}, live);
    const ids = result.sources.map(row => row.nodeId);
    expect(ids).not.toContain("d1");
    expect(ids).not.toContain("d7");
    expect(ids).not.toContain("s1");
    expect(ids).toContain("d8");
    expect(dws.calls.some(call => call.argv.includes("F2") && call.argv[1] === "+list")).toBe(false);
    expect(dws.calls.some(call => call.argv.includes("d7"))).toBe(false);
  });

  test("a document with child pages is walked depth-first and every document is collected", async () => {
    const tree = doc("P1", "总览", "root", { children: [
      doc("C1", "子一", "c1", { children: [doc("G1", "孙一", "g1")] }),
      doc("C2", "子二", "c2"),
      { id: "CS", name: "子表", ext: "axls" },
      { id: "CP", name: "附件.pdf", ext: "pdf", size: 4, bytes: Buffer.from("%PDF") },
    ] });
    const dws = new FakeDws([tree]);
    const dir = spool();
    const result = await collector(dws).collect(job([NODE("P1")]), dir, () => {}, live);
    const byNode = new Map(result.sources.map(row => [row.nodeId, row]));
    expect(byNode.get("P1")).toMatchObject({ relPath: "总览.md", state: "active" });
    expect(byNode.get("C1")).toMatchObject({ relPath: "总览/子一.md", state: "active" });
    expect(byNode.get("G1")).toMatchObject({ relPath: "总览/子一/孙一.md", state: "active" });
    expect(byNode.get("C2")).toMatchObject({ relPath: "总览/子二.md", state: "active" });
    expect(byNode.get("CP")).toMatchObject({ relPath: "总览/附件.pdf", state: "active" });
    expect(byNode.get("CS")).toMatchObject({ state: "skipped", skipReason: "sheet" });
    expect(result.sources.map(row => row.nodeId)).toEqual(["P1", "C1", "G1", "C2", "CS", "CP"]);
    expect(dws.calls.some(call => call.argv[0] === "doc" && call.argv[1] === "+list" && call.argv.includes("C1"))).toBe(true);
    for (const file of result.files) expect(read(dir, file.relPath).length).toBe(file.size);
  });

  test("preview shows the child pages under their parent document; excluding the parent drops them", async () => {
    const tree = doc("P1", "总览", "root", { children: [doc("C1", "子一", "c1", { children: [doc("G1", "孙一", "g1")] }), doc("C2", "子二", "c2")] });
    const dws = new FakeDws([tree]);
    const preview = await collector(dws).preview(ACCOUNT, [NODE("P1")], live);
    const node = preview.roots[0]!.node!;
    expect(node).toMatchObject({ nodeId: "P1", type: "doc", includable: true });
    expect(node.children!.map(child => child.nodeId)).toEqual(["C1", "C2"]);
    expect(node.children![0]!.children![0]).toMatchObject({ nodeId: "G1", type: "doc", includable: true });
    expect(preview.totals).toEqual({ docs: 4, skipped: 0 });
    const listedDuringPreview = dws.calls.filter(call => call.argv[0] === "doc" && call.argv[1] === "+list").length;
    const result = await collector(dws).collect(job([NODE("P1")], ["P1"]), spool(), () => {}, live);
    expect(result.sources).toEqual([]);
    expect(dws.calls.filter(call => call.argv[0] === "doc" && call.argv[1] === "+list").length).toBe(listedDuringPreview);
  });

  test("child pages inside a wiki space are listed with the workspace", async () => {
    const dws = new FakeDws([]);
    dws.space = { id: "WS1", name: "团队库", children: [doc("W1", "章", "w1", { children: [doc("W2", "节", "w2", { children: [doc("W3", "深", "w3")] })] })] };
    const result = await collector(dws).collect(job(["https://alidocs.dingtalk.com/i/spaces/WS1/overview"]), spool(), () => {}, live);
    expect(result.sources.map(row => [row.relPath, row.rootNodeId])).toEqual([["团队库/章.md", "WS1"], ["团队库/章/节.md", "WS1"], ["团队库/章/节/深.md", "WS1"]]);
    expect(dws.calls.some(call => call.argv.join(" ").startsWith("wiki node list --workspace WS1 --folder W2"))).toBe(true);
  });

  test("a failing child listing keeps the parent document and reports the lost subtree once", async () => {
    const dws = new FakeDws([doc("P1", "总览", "root", { children: [doc("C1", "子一", "c1")] })]);
    const original = dws.run.bind(dws);
    dws.run = async (user, argv, options) => {
      if (argv[0] === "doc" && argv[1] === "+list" && argv.includes("P1")) throw new DwsExportError("dws_no_permission");
      return original(user, argv, options);
    };
    const result = await collector(dws).collect(job([NODE("P1")]), spool(), () => {}, live);
    expect(result.sources.map(row => [row.nodeId, row.state, row.skipReason])).toEqual([["P1", "active", null]]);
    expect(result.skipped).toEqual([{ path: "总览.md", reason: "no_permission" }]);
  });

  test("preview keeps a too-large document's children and surfaces the failed listing as listSkip", async () => {
    const tree = doc("P1", "大文档", "root", { size: LIMITS.fileBytes + 1, children: [doc("C1", "子一", "c1"), doc("C2", "子二", "c2", { children: [doc("G1", "孙一", "g1")] })] });
    const dws = new FakeDws([tree]);
    const wrap = (fake: FakeDws) => {
      const original = fake.run.bind(fake);
      fake.run = async (user, argv, options) => {
        if (argv[0] === "doc" && argv[1] === "+list" && argv.includes("C2")) throw new DwsExportError("dws_output_too_large");
        if (argv[0] === "doc" && argv[1] === "+list" && argv.includes("Q2")) throw new DwsExportError("dws_rate_limited");
        return original(user, argv, options);
      };
    };
    wrap(dws);
    const preview = await collector(dws).preview(ACCOUNT, [NODE("P1")], live);
    const node = preview.roots[0]!.node!;
    expect(node).toMatchObject({ nodeId: "P1", type: "doc", includable: false, skipReason: "too_large" });
    expect(node.children!.map(child => child.nodeId)).toEqual(["C1", "C2"]);
    expect(node.children![1]).toMatchObject({ includable: true, listSkip: "too_large" });
    expect(preview.totals).toEqual({ docs: 2, skipped: 2 });

    const listingFails = new FakeDws([tree, folder("Q1", "总览", [doc("Q2", "子文档", "q2", { children: [doc("K1", "子一", "k1")] })])]);
    wrap(listingFails);
    const second = await collector(listingFails).preview(ACCOUNT, [NODE("P1"), NODE("Q1")], live);
    expect(second.roots[1]!.node!.children![0]).toMatchObject({ nodeId: "Q2", includable: true, listSkip: "rate_limited" });
    expect(second.totals).toEqual({ docs: 3, skipped: 3 });
    const collected = await collector(listingFails).collect(job([NODE("Q1")]), spool(), () => {}, live);
    expect(collected.sources.map(row => [row.nodeId, row.state])).toEqual([["Q2", "active"]]);
    expect(collected.skipped).toEqual([{ path: "总览/子文档.md", reason: "rate_limited" }]);
  });

  test("a root document whose listing fails is a per-link preview error, like a root folder", async () => {
    const dws = new FakeDws([doc("R1", "根文档", "root", { children: [doc("C1", "子一", "c1")] })]);
    const original = dws.run.bind(dws);
    dws.run = async (user, argv, options) => {
      if (argv[0] === "doc" && argv[1] === "+list" && argv.includes("R1")) throw new DwsExportError("dws_no_permission");
      return original(user, argv, options);
    };
    const preview = await collector(dws).preview(ACCOUNT, [NODE("R1")], live);
    expect(preview.roots.map(root => [root.ok, root.error])).toEqual([[false, "no_permission"]]);
    const result = await collector(dws).collect(job([NODE("R1")]), spool(), () => {}, live);
    expect(result.sources.map(row => [row.nodeId, row.state])).toEqual([["R1", "active"]]);
    expect(result.skipped).toEqual([{ path: "根文档.md", reason: "no_permission" }]);
  });

  test("numeric hasChildren 0/1 count as a leaf/parent hint", async () => {
    const dws = new FakeDws([doc("P1", "总览", "root", { children: [doc("C1", "子一", "c1")] }), doc("L1", "叶子", "leaf")]);
    const original = dws.run.bind(dws);
    dws.run = async (user, argv, options) => {
      const out = await original(user, argv, options);
      const numeric = (record: Record<string, unknown> | undefined) => { if (record && typeof record.hasChildren === "boolean") record.hasChildren = record.hasChildren ? 1 : 0; };
      const body = (out.value as { body?: Record<string, unknown> & { nodes?: Array<Record<string, unknown>> } }).body;
      if (body?.nodes) for (const record of body.nodes) numeric(record);
      else numeric(body);
      return out;
    };
    const result = await collector(dws).collect(job([NODE("P1"), NODE("L1")]), spool(), () => {}, live);
    expect(result.sources.map(row => row.relPath)).toEqual(["总览.md", "总览/子一.md", "叶子.md"]);
    expect(dws.calls.some(call => call.argv[1] === "+list" && call.argv.includes("L1"))).toBe(false);
  });

  test("hasChildren=true with an empty listing produces no phantom directory", async () => {
    const tree = doc("P1", "总览", "root", { children: [doc("C1", "子一", "c1")] });
    const dws = new FakeDws([tree]);
    const original = dws.run.bind(dws);
    dws.run = async (user, argv, options) => {
      if (argv[0] === "doc" && argv[1] === "+list" && argv.includes("P1")) return { value: { success: true, body: { nodes: [], hasMore: false } }, scratchDir: null, dispose: () => {} };
      return original(user, argv, options);
    };
    const dir = spool();
    const result = await collector(dws).collect(job([NODE("P1")]), dir, () => {}, live);
    expect(result.files.map(file => file.relPath)).toEqual(["总览.md"]);
    expect(readdirSync(join(dir, "files"))).toEqual(["总览.md"]);
    const preview = await collector(dws).preview(ACCOUNT, [NODE("P1")], live);
    expect(preview.roots[0]!.node!.children).toBeUndefined();
  });

  test("listings without hasChildren still discover child pages; hasChildren=false leaves are not listed", async () => {
    const dws = new FakeDws([doc("P1", "总览", "root", { children: [doc("C1", "子一", "c1"), doc("C2", "子二", "c2")] })]);
    const original = dws.run.bind(dws);
    const strip = (value: unknown): void => {
      const body = (value as { body?: { nodes?: Array<Record<string, unknown>> } }).body;
      if (body?.nodes) for (const node of body.nodes) delete node.hasChildren;
      const record = (value as { body?: Record<string, unknown> }).body;
      if (record && !Array.isArray(record)) delete record.hasChildren;
    };
    dws.run = async (user, argv, options) => {
      const out = await original(user, argv, options);
      if (argv[1] === "info" || argv[1] === "+list" || argv[1] === "node") strip(out.value);
      return out;
    };
    const result = await collector(dws).collect(job([NODE("P1")]), spool(), () => {}, live);
    expect(result.sources.map(row => row.relPath)).toEqual(["总览.md", "总览/子一.md", "总览/子二.md"]);

    const leaf = new FakeDws([doc("L", "叶子", "x")]);
    await collector(leaf).collect(job([NODE("L")]), spool(), () => {}, live);
    expect(leaf.calls.some(call => call.argv[1] === "+list")).toBe(false);
  });

  test("a single document link lands at the top level; the same node twice is imported once", async () => {
    const dws = new FakeDws([doc("solo", "单篇", "hello")]);
    const result = await collector(dws).collect(job([NODE("solo"), `${NODE("solo")}?x=1`, "https://alidocs.dingtalk.com/i/p/zzz"]), spool(), () => {}, live);
    expect(result.files.map(file => file.relPath)).toEqual(["单篇.md"]);
    expect(result.sources).toHaveLength(1);
    expect(result.skipped).toEqual([{ path: "https://alidocs.dingtalk.com/i/p/zzz", reason: "share_link_unsupported" }]);
  });

  test("a space link is rooted at the space name and keeps the workspace as root id", async () => {
    const dws = new FakeDws([]);
    dws.space = { id: "WS1", name: "团队库", children: [folder("W1", "章", [doc("w2", "二", "y")]), doc("w3", "三", "z")] };
    const result = await collector(dws).collect(job(["https://alidocs.dingtalk.com/i/spaces/WS1/overview"]), spool(), () => {}, live);
    expect(result.sources.map(row => [row.relPath, row.rootNodeId])).toEqual([["团队库/章/二.md", "WS1"], ["团队库/三.md", "WS1"]]);
  });

  test("a document whose listing lacks metadata is looked up with doc info", async () => {
    const dws = new FakeDws([folder("R", "r", [{ id: "n1", name: "无元数据", ext: "adoc", content: "x" }])]);
    const original = dws.run.bind(dws);
    // listing records carry no time; doc info does (the fake returns the same record, so give it one only on info)
    dws.run = async (user, argv, options) => {
      const out = await original(user, argv, options);
      if (argv[0] === "doc" && argv[1] === "info" && argv.includes("n1")) (out.value as any).body.updateTime = 1_790_000_000_000;
      return out;
    };
    const result = await collector(dws).collect(job([NODE("R")]), spool(), () => {}, live);
    expect(result.sources[0]!.remoteModifiedAt).toBe("2026-09-21T14:13:20.000Z");
    expect(result.sources[0]!.remoteVersion).toBeNull();
  });

  test("unknown output shapes skip the node instead of crashing", async () => {
    const dws = new FakeDws([folder("R", "r", [doc("a", "a", "x"), doc("b", "b", "x")])]);
    const original = dws.run.bind(dws);
    dws.run = async (user, argv, options) => {
      const out = await original(user, argv, options);
      if (argv[1] === "read" && argv.includes("b")) return { ...out, value: { success: true, body: { weird: [1, 2] } } };
      return out;
    };
    const result = await collector(dws).collect(job([NODE("R")]), spool(), () => {}, live);
    expect(result.sources.map(row => [row.nodeId, row.state, row.skipReason])).toEqual([["a", "active", null], ["b", "skipped", "unsupported"]]);
  });

  for (const mode of ["preview", "collect"] as const) test(`sparse doc.list.v1 child records resolve metadata before ${mode}`, async () => {
    const dws = new FakeDws([folder("R", "Root", [doc("A", "Child", "child", { children: [doc("B", "Grandchild", "grandchild")] }), { id: "S", name: "Sheet", ext: "axls" }])]);
    const original = dws.run.bind(dws);
    dws.run = async (user, argv, options) => {
      const out = await original(user, argv, options);
      if (argv[1] === "+list") {
        const body = (out.value as any).body;
        out.value = { contractVersion: "doc.list.v1", nodes: body.nodes.map((r: any) => ({ nodeId: r.nodeId, name: r.name, nodeType: r.nodeType })), hasMore: body.hasMore, nextCursor: body.nextCursor };
      }
      return out;
    };
    if (mode === "preview") {
      const result = await collector(dws).preview(ACCOUNT, [NODE("R")], live);
      expect(result.totals).toEqual({ docs: 2, skipped: 1 });
      expect(result.roots[0]!.node!.children![0]).toMatchObject({ nodeId: "A", type: "doc", includable: true, children: [{ nodeId: "B", type: "doc", includable: true }] });
      expect(result.roots[0]!.node!.children![1]).toMatchObject({ nodeId: "S", skipReason: "sheet" });
    } else {
      const dir = spool(), result = await collector(dws).collect(job([NODE("R")]), dir, () => {}, live);
      expect(result.files.map(f => f.relPath)).toEqual(["Root/Child.md", "Root/Child/Grandchild.md"]);
      expect(result.skipped).toEqual([{ path: "Root/Sheet.axls", reason: "sheet" }]);
      expect(read(dir, "Root/Child/Grandchild.md").toString()).toContain("grandchild");
    }
  });

  for (const failure of ["denied", "wrong_id", "expired"] as const) test(`sparse child metadata ${failure} is not accepted as a supported document`, async () => {
    const dws = new FakeDws([folder("R", "Root", [doc("A", "Child", "child")])]);
    const original = dws.run.bind(dws);
    dws.run = async (user, argv, options) => {
      if (argv[1] === "info" && argv.includes("A")) {
        if (failure === "denied") throw new DwsExportError("dws_no_permission");
        if (failure === "expired") throw new DwsExportError("dws_auth_expired");
        return { value: { nodeId: "WRONG", name: "Wrong", extension: "adoc" }, scratchDir: null, dispose() {} };
      }
      const out = await original(user, argv, options);
      if (argv[1] === "+list") for (const r of (out.value as any).body.nodes) { delete r.extension; delete r.contentType; }
      return out;
    };
    if (failure === "expired") await expect(collector(dws).preview(ACCOUNT, [NODE("R")], live)).rejects.toThrow("dws_auth_expired");
    else {
      const result = await collector(dws).preview(ACCOUNT, [NODE("R")], live);
      expect(result.roots[0]!.node!.children![0]).toMatchObject({ nodeId: "A", includable: false, skipReason: failure === "denied" ? "no_permission" : "unsupported" });
    }
    expect(dws.calls.some(c => c.argv[1] === "read")).toBe(false);
  });
});

describe("rate limits, throttle, login and abort", () => {
  test("a rate-limited document backs off and then succeeds; an always-limited one is skipped after 5 retries", async () => {
    const dws = new FakeDws([folder("R", "r", [doc("a", "a", "x"), doc("b", "b", "y"), doc("c", "c", "z")])]);
    dws.rateLimited.set("a", 3);
    dws.rateLimited.set("b", Infinity);
    const sleeps: number[] = [];
    const result = await collector(dws, { sleep: async ms => { sleeps.push(ms); } }).collect(job([NODE("R")]), spool(), () => {}, live);
    expect(result.sources.map(row => [row.nodeId, row.state, row.skipReason])).toEqual([["a", "active", null], ["b", "skipped", "rate_limited"], ["c", "active", null]]);
    expect(sleeps).toEqual([1, 2, 4, 1, 2, 4, 8, 16]);
    expect(dws.calls.filter(call => call.argv[1] === "read" && call.argv.includes("b"))).toHaveLength(6);
    expect(result.skipped).toEqual([{ path: "r/b.md", reason: "rate_limited" }]);
  });

  test("at most two calls per second per user: the next call waits for its slot", async () => {
    let clock = 10_000;
    const dws = new FakeDws([folder("R", "r", [doc("a", "a", "x"), doc("b", "b", "y")])]);
    const waits: number[] = [];
    const c = collector(dws, { minIntervalMs: 500, now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; } });
    await c.collect(job([NODE("R")]), spool(), () => {}, live);
    expect(dws.calls.length).toBe(4);
    expect(waits.length).toBe(dws.calls.length - 1);
    expect(waits.every(ms => ms === 500)).toBe(true);
  });

  test("missing login and expired login fail the collection with their codes", async () => {
    const dws = new FakeDws([doc("a", "a", "x")]);
    dws.loggedIn = "no";
    await expect(collector(dws).collect(job([NODE("a")]), spool(), () => {}, live)).rejects.toMatchObject({ code: "dws_login_required" });
    dws.loggedIn = "expired";
    const error = await collector(dws).collect(job([NODE("a")]), spool(), () => {}, live).catch(e => e);
    expect(error).toBeInstanceOf(JobFailure);
    expect(error.code).toBe("dws_auth_expired");
    // expiry in the middle of the job
    const mid = new FakeDws([folder("R", "r", [doc("a", "a", "x"), doc("b", "b", "y")])]);
    mid.onCall = argv => { if (argv[1] === "read" && argv.includes("b")) mid.loggedIn = "expired"; };
    await expect(collector(mid).collect(job([NODE("R")]), spool(), () => {}, live)).rejects.toMatchObject({ code: "dws_auth_expired" });
  });

  test("calls never overlap and the abort signal is honoured between calls", async () => {
    const dws = new FakeDws([folder("R", "r", Array.from({ length: 6 }, (_, i) => doc(`n${i}`, `n${i}`, "x")))]);
    const controller = new AbortController();
    let reads = 0;
    dws.onCall = argv => { if (argv[1] === "read" && ++reads === 2) controller.abort(); };
    await expect(collector(dws).collect(job([NODE("R")]), spool(), () => {}, controller.signal)).rejects.toThrow("aborted");
    expect(reads).toBe(2);
    expect(dws.maxOpen).toBe(1);
    await expect(collector(dws).preview(ACCOUNT, [NODE("R")], controller.signal)).rejects.toThrow("aborted");
  });
});

// ----------------------------------------------------------------------------------- the real runner, fake binary
const USER = "11111111-1111-4111-8111-111111111111";
const identity = { subjectId: "user1", organizationId: "corp1", displayName: "Lin" };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
const runtimes: Array<{ shutdown(): Promise<void> }> = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeAccountTestRoot(path);
});
function fakeScript(dir: string): string {
  return `#!/bin/sh
D="${dir}"
printf '%s\\n' "$*" >> "$D/argv.log"
MODE=$(cat "$D/mode" 2>/dev/null || echo ok)
case "$MODE" in
  expired) echo "Error: not logged in, token expired. Run dws auth login" >&2; exit 1 ;;
  limited) echo "429 Too Many Requests" >&2; exit 1 ;;
  denied) echo '{"success":false,"error":"forbidden.accessDenied"}' ; exit 0 ;;
  big) printf '{"success":true,"body":{"content":"'; head -c 2500000 /dev/zero | tr '\\0' a; printf '"}}' ; exit 0 ;;
  download) OUT=""; PREV=""; for a in "$@"; do [ "$PREV" = "--output" ] && OUT="$a"; PREV="$a"; done; printf 'PDFDATA' > "$OUT"; echo '{"success":true}'; exit 0 ;;
  slow) sleep 5; echo '{"success":true}'; exit 0 ;;
esac
echo '{"success":true,"body":{"content":"hello","access_token":"SECRET"}}'
`;
}
function realRunner(connected = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dws-export-"))); roots.push(root);
  const fake = join(root, "fake"); mkdirSync(fake, { mode: 0o755 });
  const binary = join(fake, "dws"); writeFileSync(binary, fakeScript(fake)); chmodSync(binary, 0o755);
  const digest = createHash("sha256").update(fakeScript(fake)).digest("hex");
  const env = { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: digest };
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
  bootstrapBuiltinPlugins(store, env);
  store.installations().setInstalled(USER, "dws", { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
  if (connected) {
    const claim = store.claimProvider(USER, "dws", "auth");
    const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt);
    store.activateCandidate(claim, attempt, candidate.generation, identity, [{ id: "dws", ready: true, reason: null }]);
    store.releaseClaim(claim);
    createPersonalCredentialDirs(root).ensureGenerationDir(USER, "dws", candidate.generation);
  }
  const runtime = createDwsProviderRuntime({ platformRoot: root, store, env }); runtimes.push(runtime);
  const runner = createDwsExportRunner({ store, runtime, inflight: new DwsInflightRegistry() });
  const open = () => {
    const db = new Database(join(root, "control", "personal-tools.sqlite"), { readonly: true });
    try {
      return { intents: (db.query("SELECT count(*) AS n FROM personal_process_intents WHERE closed_at IS NULL").get() as { n: number }).n,
        claims: (db.query("SELECT count(*) AS n FROM personal_provider_claims WHERE released_at IS NULL").get() as { n: number }).n };
    } finally { db.close(); }
  };
  const argvLog = () => (existsSync(join(fake, "argv.log")) ? readFileSync(join(fake, "argv.log"), "utf8").split("\n").filter(Boolean) : []);
  return { runner, store, mode: (value: string) => writeFileSync(join(fake, "mode"), value), open, argvLog };
}

describe("DWS export runner (fake binary)", () => {
  test("runs one command under the user's profile, takes up to 16 MiB of output, strips credential keys and releases the provider", async () => {
    const f = realRunner();
    const first = await f.runner.run(USER, ["doc", "read", "--node", "n1", "--format", "json"], { signal: live });
    expect(first.value).toEqual({ success: true, body: { content: "hello" } });
    expect(f.argvLog()).toEqual(["--profile corp1:user1 doc read --node n1 --format json"]);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
    f.mode("big");
    const big = await f.runner.run(USER, ["doc", "read", "--node", "n2"], { signal: live });
    expect((big.value as any).body.content.length).toBe(2_500_000);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });

  test("the provider is free between calls: a chat-side claim can be taken right after each one", async () => {
    const f = realRunner();
    for (let i = 0; i < 3; i++) {
      await f.runner.run(USER, ["doc", "read", "--node", `n${i}`], { signal: live });
      const claim = f.store.claimProvider(USER, "dws", "operation");
      f.store.releaseClaim(claim);
    }
  });

  test("a busy provider is waited for, then dws_busy", async () => {
    const f = realRunner();
    const held = f.store.claimProvider(USER, "dws", "operation");
    await expect(f.runner.run(USER, ["doc", "read", "--node", "n1"], { signal: live, claimWaitMs: 30 })).rejects.toMatchObject({ code: "dws_busy" });
    f.store.releaseClaim(held);
    expect(f.argvLog()).toEqual([]);
  });

  test("a resident twin stream no longer blocks export: the doc read runs beside it", async () => {
    const f = realRunner();
    const generation = f.store.accounts(USER).find(item => item.provider === "dws")!.generation;
    const twinIdentity = { ownerAccountId: USER, organizationId: identity.organizationId, subjectId: identity.subjectId, generation };
    const twins = f.store.digitalTwins();
    twins.saveConfig(USER, { agentId: "agent", identity: twinIdentity }, 0);
    const [candidate] = twins.saveCandidates(twinIdentity, [{ conversationId: "room", name: "Room" }], Date.now());
    const [group] = twins.selectGroups(twinIdentity, [candidate!.id], Date.now());
    twins.updateGroup(USER, group!.id, { enabled: true }, group!.revision);
    twins.saveConfig(USER, { agentId: "agent", identity: twinIdentity, enabled: true }, 1);
    const stream = f.store.claimTwinStream(USER, generation);
    const result = await f.runner.run(USER, ["doc", "read", "--node", "n1"], { signal: live });
    expect(result.value).toEqual({ success: true, body: { content: "hello" } });
    expect(f.argvLog()).toEqual(["--profile corp1:user1 doc read --node n1"]);
    expect(f.open().claims).toBe(2);
    f.store.releaseTwinStream(stream);
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });

  test("login missing, auth expiry, throttling and access errors map to fixed codes", async () => {
    const none = realRunner(false);
    await expect(none.runner.run(USER, ["doc", "read", "--node", "n"], { signal: live })).rejects.toMatchObject({ code: "dws_login_required" });
    const f = realRunner();
    f.mode("expired");
    await expect(f.runner.run(USER, ["doc", "read", "--node", "n"], { signal: live })).rejects.toMatchObject({ code: "dws_auth_expired" });
    f.mode("limited");
    await expect(f.runner.run(USER, ["doc", "read", "--node", "n"], { signal: live })).rejects.toMatchObject({ code: "dws_rate_limited" });
    f.mode("denied");
    await expect(f.runner.run(USER, ["doc", "read", "--node", "n"], { signal: live })).rejects.toMatchObject({ code: "dws_no_permission" });
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });

  test("a scratch directory is substituted into argv, lives under the user's DWS tmp and is removed by dispose", async () => {
    const f = realRunner();
    f.mode("download");
    const result = await f.runner.run(USER, ["drive", "download", "--node", "n", "--output", `${DWS_SCRATCH}/download.pdf`], { signal: live, scratch: true });
    expect(result.scratchDir).not.toBeNull();
    expect(result.scratchDir!).toContain("/tmp/kbx-");
    expect(readdirSync(result.scratchDir!)).toEqual(["download.pdf"]);
    expect(readFileSync(join(result.scratchDir!, "download.pdf"), "utf8")).toBe("PDFDATA");
    result.dispose();
    expect(existsSync(result.scratchDir!)).toBe(false);
  });

  test("an aborted call is cancelled and leaves nothing open", async () => {
    const f = realRunner();
    f.mode("slow");
    const controller = new AbortController();
    const running = f.runner.run(USER, ["doc", "read", "--node", "n"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    await expect(running).rejects.toMatchObject({ code: "dws_cancelled" });
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
});

// ---------------------------------------------------------------------------------------- orchestrator end to end
describe("orchestrator with the DWS collector", () => {
  const open: Fixture[] = [];
  afterEach(async () => { for (const f of open.splice(0)) await f.close(); });

  test("the manifest keeps links, signatures and timestamps and is backfilled with the KnowLoom document ids", async () => {
    const dws = new FakeDws([folder("ROOT", "产品", [
      doc("d1", "需求", "# 需求\n内容", { modified: "2026-08-01 08:00:00", version: 7 }),
      doc("d2", "设计", "设计稿"),
      { id: "s1", name: "表", ext: "axls" },
      { id: "p1", name: "合同.pdf", ext: "pdf", size: 20, bytes: Buffer.from("%PDF-1.4 fake pdf!!!!") },
    ])]);
    const f = fixture({ service: { collector: collector(dws) } }); open.push(f);
    const view = f.service.create(f.accountId, { name: "钉钉库", source: { kind: "dingtalk", links: [NODE("ROOT")], excludeNodeIds: ["d2"] } });
    const done = await f.waitFor(view.jobId);
    expect(done.error).toBeNull();
    expect(done.state).toBe("succeeded");
    expect(done.report.skipped).toEqual([{ path: "产品/表.axls", reason: "sheet" }]);
    const rows = f.service.internals.store.sources(f.accountId, done.kbId);
    expect(rows.map(row => [row.nodeId, row.state, row.skipReason]).sort()).toEqual([["d1", "active", null], ["p1", "active", null], ["s1", "skipped", "sheet"]]);
    const d1 = rows.find(row => row.nodeId === "d1")!;
    expect(d1).toMatchObject({ url: NODE("d1"), rootNodeId: "ROOT", relPath: "产品/需求.md", remoteModifiedAt: "2026-08-01T00:00:00.000Z", remoteVersion: "7", nodeType: "doc" });
    expect(d1.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d1.documentId).not.toBeNull();
    expect(d1.versionId).not.toBeNull();
    expect(rows.find(row => row.nodeId === "p1")!.documentId).not.toBeNull();
    expect(rows.find(row => row.nodeId === "s1")!.documentId).toBeNull();
  });

  test("a missing DWS login fails the job with dws_login_required in the collect phase; preview answers 409", async () => {
    const dws = new FakeDws([doc("a", "a", "x")]);
    dws.loggedIn = "no";
    const f = fixture({ service: { collector: collector(dws) } }); open.push(f);
    const view = f.service.create(f.accountId, { name: "kb", source: { kind: "dingtalk", links: [NODE("a")] } });
    const done = await f.waitFor(view.jobId);
    expect(done).toMatchObject({ state: "failed", error: { code: "dws_login_required", phase: "collect" } });
    await expect(f.service.preview(f.accountId, { links: [NODE("a")] }, live)).rejects.toMatchObject({ status: 409, code: "dws_login_required" });
    dws.loggedIn = "expired";
    await expect(f.service.preview(f.accountId, { links: [NODE("a")] }, live)).rejects.toMatchObject({ status: 409, code: "dws_auth_expired" });
  });
});
