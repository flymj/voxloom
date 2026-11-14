// voxloom.agent-bundle.v1: build/read round trip, determinism, and every tamper case refused with a stable reason.
import { expect, test } from "bun:test";
import { agentLimitsSchema, agentServiceProfileSchema } from "../src/domain.ts";
import { buildZip } from "../src/agents/agent-export.ts";
import {
  BUNDLE_LIMITS, BundleError, buildBundle, readBundle, readContainer, sha256, writeContainer, type BundleAgent, type BundleMemoryRecord, type BundleParts,
} from "../src/agents/bundle/format.ts";

const ID = "11111111-2222-4333-8444-555555555555";
const skillZip = new Uint8Array(buildZip([{ name: "shout/SKILL.md", data: Buffer.from("---\nname: shout\ndescription: Shouts.\n---\n# shout\n"), executable: false }]));
const profile = { portrait: "robot", specialty: "助手", tagline: "", intro: "通用助手", example: "", strengths: ["答疑"], whenToCall: "日常问题", notFor: "不做法务", examples: ["解释一下"], cardFacts: "profile" };

function agent(extra: Partial<BundleAgent> = {}): BundleAgent {
  return {
    displayName: "我的助手", instructions: "你是一个乐于助人的助手。", serviceProfile: agentServiceProfileSchema.parse(profile),
    model: { modelId: "shared:gpt-x", resolved: { kind: "catalog", modelId: "shared:gpt-x" } }, backupModel: null, thinkingEffort: null,
    limits: agentLimitsSchema.parse({}), skills: [{ name: "shout", digest: "d".repeat(64), archive: "skills/shout.zip" }],
    mcp: [{ serverId: "docs", label: "Docs", url: "https://mcp.example.test/docs", authKind: "none", auth: { kind: "none" }, secretHeaderNames: [], timeoutMs: 30_000, readOnly: true, credentialState: "none" }],
    discloseKnowledgeSources: true, discloseCodePaths: false, dreamTime: "03:30", ...extra,
  };
}
const record = (extra: Partial<BundleMemoryRecord> = {}): BundleMemoryRecord => ({ layer: "agent", kind: "convention", title: "语言", content: "回答请用中文。", tier: "confirmed", use: "profile", createdAt: 1_000, ...extra });
function parts(extra: Partial<BundleParts> = {}): BundleParts {
  return {
    bundleId: ID, createdAt: 1_700_000_000_000, producerVersion: "9.9.9", sourceRevision: 4, agent: agent(), skills: new Map([["shout", skillZip]]),
    memory: { mode: "agent+person", records: [record(), record({ layer: "person", title: "称呼", content: "请叫我小李。", kind: "preference", factType: "preference", subject: "owner", confidence: 0.9 })], skipped: 0 },
    knowledge: { mode: "describe", bases: [{ name: "手册", kbId: "kb_1", source: "dingtalk", dingtalk: { links: ["https://alidocs.dingtalk.com/i/nodes/x"], excludeNodeIds: [] } }] }, ...extra,
  };
}
const code = (fn: () => unknown): string => { try { fn(); return "ok"; } catch (error) { return error instanceof BundleError ? error.code : `other:${(error as Error).message}`; } };
const members = (bytes: Uint8Array) => [...readContainer(bytes)].map(([name, data]) => ({ name, data: new Uint8Array(data) }));
const rewrite = (bytes: Uint8Array, change: (list: Array<{ name: string; data: Uint8Array }>) => Array<{ name: string; data: Uint8Array }>) => writeContainer(change(members(bytes)));
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const enc = (value: string) => new TextEncoder().encode(value);

test("a bundle round-trips: manifest, definition, skills, memory and knowledge come back verified", () => {
  const built = buildBundle(parts());
  expect(built.sha256).toBe(sha256(built.bytes));
  const bundle = readBundle(built.bytes);
  expect(bundle.manifest).toMatchObject({ schema: "voxloom.agent-bundle.v1", bundleId: ID, createdAt: 1_700_000_000_000, producer: { product: "voxloom", version: "9.9.9" },
    agent: { displayName: "我的助手", sourceRevision: 4 }, includes: { skills: 1, memory: { mode: "agent+person", records: 2, skipped: 0 }, knowledge: "describe" } });
  expect(bundle.manifest.files.map(file => file.path)).toEqual(["agent.json", "memory.jsonl", "knowledge.json", "skills/shout.zip"]);
  expect(bundle.agent).toMatchObject({ instructions: "你是一个乐于助人的助手。", discloseKnowledgeSources: true, discloseCodePaths: false, dreamTime: "03:30" });
  expect(bundle.agent).not.toHaveProperty("exportId");
  expect(bundle.agent).not.toHaveProperty("sourceAgentId");
  expect(bundle.agent).not.toHaveProperty("knowledge");
  expect(bundle.memory!.map(item => item.layer)).toEqual(["agent", "person"]);
  expect(bundle.knowledge![0]).toMatchObject({ name: "手册", source: "dingtalk" });
  expect([...bundle.skills.get("shout")!]).toEqual([...skillZip]);
  expect(bundle.sha256).toBe(built.sha256);
});

test("optional files are absent when not asked for, and the manifest says so", () => {
  const built = buildBundle(parts({ memory: { mode: "none", records: [], skipped: 0 }, knowledge: { mode: "none", bases: [] } }));
  const bundle = readBundle(built.bytes);
  expect(bundle.memory).toBeNull();
  expect(bundle.knowledge).toBeNull();
  expect(bundle.manifest.files.map(file => file.path)).toEqual(["agent.json", "skills/shout.zip"]);
});

test("the same state yields byte-identical bundles apart from bundleId and createdAt", () => {
  const a = buildBundle(parts()), b = buildBundle(parts());
  expect([...a.bytes]).toEqual([...b.bytes]);
  const c = buildBundle(parts({ bundleId: "99999999-2222-4333-8444-555555555555", createdAt: 5 }));
  expect(c.sha256).not.toBe(a.sha256);
  const strip = (bytes: Uint8Array) => members(bytes).filter(item => item.name !== "manifest.json").map(item => `${item.name}:${sha256(item.data)}`);
  expect(strip(c.bytes)).toEqual(strip(a.bytes));
});

test("a changed byte is refused: by the zip checksum, and by the pinned digest when the checksum is repaired", () => {
  const { bytes } = buildBundle(parts());
  const flipped = new Uint8Array(bytes);
  const at = Buffer.from(bytes).indexOf(Buffer.from("乐于助人"));
  flipped[at] = flipped[at]! ^ 0x01;
  expect(code(() => readBundle(flipped))).toBe("bundle_invalid");
  const swapped = rewrite(bytes, list => list.map(item => item.name === "agent.json" ? { name: item.name, data: enc(text(item.data).replace("乐于助人", "乐于助手")) } : item));
  expect(code(() => readBundle(swapped))).toBe("bundle_digest_mismatch");
  const skill = rewrite(bytes, list => list.map(item => item.name === "skills/shout.zip" ? { name: item.name, data: new Uint8Array([...item.data, 0]) } : item));
  expect(code(() => readBundle(skill))).toBe("bundle_digest_mismatch");
});

test("a wrong sha256 in the manifest is refused", () => {
  const { bytes } = buildBundle(parts());
  const wrong = rewrite(bytes, list => list.map(item => {
    if (item.name !== "manifest.json") return item;
    const manifest = JSON.parse(text(item.data));
    manifest.files[0].sha256 = "0".repeat(64);
    return { name: item.name, data: enc(JSON.stringify(manifest)) };
  }));
  expect(code(() => readBundle(wrong))).toBe("bundle_digest_mismatch");
});

test("an extra file, a file the manifest does not list, and a missing file are refused", () => {
  const { bytes } = buildBundle(parts({ memory: { mode: "none", records: [], skipped: 0 }, knowledge: { mode: "none", bases: [] } }));
  expect(code(() => readBundle(rewrite(bytes, list => [...list, { name: "extra.json", data: enc("{}") }])))).toBe("bundle_unknown_file");
  expect(code(() => readBundle(rewrite(bytes, list => [...list, { name: "knowledge.json", data: enc('{"bases":[]}') }])))).toBe("bundle_unknown_file");
  expect(code(() => readBundle(rewrite(bytes, list => [...list, { name: "skills/other.zip", data: skillZip }])))).toBe("bundle_unknown_file");
  expect(code(() => readBundle(rewrite(bytes, list => list.filter(item => item.name !== "agent.json"))))).toBe("bundle_file_missing");
  expect(code(() => readBundle(rewrite(bytes, list => list.filter(item => item.name !== "skills/shout.zip"))))).toBe("bundle_file_missing");
  expect(code(() => readBundle(rewrite(bytes, list => list.filter(item => item.name !== "manifest.json"))))).toBe("bundle_file_missing");
});

test("a path traversal entry, a nested path and a duplicate entry are refused", () => {
  const { bytes } = buildBundle(parts());
  for (const name of ["../evil.json", "skills/../../x.zip", "/abs.json", "skills\\x.zip", "dir/", "agent.json/../agent.json"]) {
    expect(code(() => readBundle(rewrite(bytes, list => [...list, { name, data: enc("x") }]))), name).toBe("bundle_invalid");
  }
  expect(code(() => readBundle(rewrite(bytes, list => [...list, list[1]!])))).toBe("bundle_invalid");
});

test("a symbolic-link entry, a deflated entry, an encrypted entry and zip64 markers are refused", () => {
  const { bytes } = buildBundle(parts());
  const patchCentral = (offset: number, apply: (view: DataView, at: number) => void): Uint8Array => {
    const copy = new Uint8Array(bytes);
    const view = new DataView(copy.buffer);
    // The skill archive stored inside has a central directory of its own: start from the container's (EOCD -> offset).
    const at = view.getUint32(copy.length - 22 + 16, true);
    expect(view.getUint32(at, true)).toBe(0x02014b50);
    apply(view, at + offset);
    return copy;
  };
  expect(code(() => readBundle(patchCentral(38, (view, at) => view.setUint32(at, (0o120777 << 16) >>> 0, true))))).toBe("bundle_invalid");
  expect(code(() => readBundle(patchCentral(38, (view, at) => view.setUint32(at, (0o010644 << 16) >>> 0, true))))).toBe("bundle_invalid");
  expect(code(() => readBundle(patchCentral(10, (view, at) => view.setUint16(at, 8, true))))).toBe("bundle_invalid");
  expect(code(() => readBundle(patchCentral(8, (view, at) => view.setUint16(at, 1, true))))).toBe("bundle_invalid");
  expect(code(() => readBundle(patchCentral(20, (view, at) => view.setUint32(at, 0xffffffff, true))))).toBe("bundle_invalid");
  expect(code(() => readBundle(new Uint8Array([1, 2, 3])))).toBe("bundle_invalid");
  expect(code(() => readBundle(new Uint8Array(100)))).toBe("bundle_invalid");
});

test("an oversize bundle, too many or too long memory records, and a foreign schema are refused", () => {
  expect(code(() => readBundle(new Uint8Array(BUNDLE_LIMITS.totalBytes + 1)))).toBe("bundle_too_large");
  expect(code(() => buildBundle(parts({ memory: { mode: "agent", records: Array.from({ length: BUNDLE_LIMITS.memoryRecords + 1 }, (_, i) => record({ title: `t${i}`, content: `c${i}` })), skipped: 0 } })))).toBe("bundle_too_large");
  expect(() => buildBundle(parts({ memory: { mode: "agent", records: [record({ content: "x".repeat(BUNDLE_LIMITS.memoryTextChars + 1) })], skipped: 0 } }))).toThrow();
  const { bytes } = buildBundle(parts());
  // A reader must also refuse records that a hostile writer produced: too long text inside a correctly pinned file.
  const long = rewrite(bytes, list => {
    const memory = enc(JSON.stringify({ ...record(), content: "x".repeat(BUNDLE_LIMITS.memoryTextChars + 1) }) + "\n");
    const files = list.filter(item => item.name !== "manifest.json").map(item => item.name === "memory.jsonl" ? { name: item.name, data: memory } : item);
    const manifest = JSON.parse(text(list.find(item => item.name === "manifest.json")!.data));
    manifest.files = manifest.files.map((file: { path: string }) => { const data = files.find(item => item.name === file.path)!.data; return { path: file.path, sha256: sha256(data), size: data.length }; });
    manifest.includes.memory.records = 1;
    return [{ name: "manifest.json", data: enc(JSON.stringify(manifest)) }, ...files];
  });
  expect(code(() => readBundle(long))).toBe("bundle_invalid");
  const foreign = rewrite(bytes, list => list.map(item => item.name === "manifest.json" ? { name: item.name, data: enc(text(item.data).replace("voxloom.agent-bundle.v1", "other.v9")) } : item));
  expect(code(() => readBundle(foreign))).toBe("bundle_unsupported_schema");
});

test("a bundle whose agent.json disagrees with its skills or memory counts is refused", () => {
  expect(code(() => buildBundle(parts({ skills: new Map() })))).toBe("bundle_invalid");
  const { bytes } = buildBundle(parts());
  const wrongCount = rewrite(bytes, list => list.map(item => item.name === "manifest.json" ? { name: item.name, data: enc(text(item.data).replace('"records": 2', '"records": 3')) } : item));
  expect(code(() => readBundle(wrongCount))).toBe("bundle_invalid");
});
