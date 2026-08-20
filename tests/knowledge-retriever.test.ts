import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KnowledgeImportService } from "../src/knowledge/import-service.ts";
import { KnowledgeRetriever } from "../src/knowledge/retriever.ts";
import { tokenize } from "../src/knowledge/tokenizer.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function release(
  root: string,
  buildId: string,
  segments: Array<{ id: string; doc: string; text: string }>,
): string {
  const directory = join(root, buildId);
  mkdirSync(join(directory, "store"), { recursive: true });
  const runtime = JSON.stringify({ schema_version: 1, build_id: buildId });
  const jsonl = `${segments
    .map((item) =>
      JSON.stringify({
        segment_id: item.id,
        segment_set: "section",
        doc_id: item.doc,
        section_id: `section-${item.id}`,
        text: item.text,
        metadata: { source_locator: { normalized_path: `${item.doc}.md` } },
      }),
    )
    .join("\n")}\n`;
  writeFileSync(join(directory, "runtime_manifest.json"), runtime);
  writeFileSync(join(directory, "store", "segments.jsonl"), jsonl);
  writeFileSync(
    join(directory, "release_manifest.json"),
    JSON.stringify({
      schema_version: 2,
      build_id: buildId,
      created_at: "2026-08-21T00:00:00Z",
      payload_checksums: {
        "runtime_manifest.json": sha256(runtime),
        "store/segments.jsonl": sha256(jsonl),
      },
    }),
  );
  return directory;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-retriever-"));
  roots.push(root);
  const store = WorkspaceStore.open({
    workspacesDir: join(root, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  });
  return { root, store, importer: new KnowledgeImportService(store) };
}

test("tokenizes NFKC text, identifiers, Latin terms, and CJK unigrams and bigrams", () => {
  const terms = tokenize("ＶｏｘLoom HTTPServer_v2 café 知识库");
  expect(terms).toContain("voxloom");
  expect(terms).toContain("httpserver_v2");
  expect(terms).toContain("http");
  expect(terms).toContain("server");
  expect(terms).toContain("v2");
  expect(terms).toContain("café");
  expect(terms).toEqual(expect.arrayContaining(["知", "识", "库", "知识", "识库"]));
  expect(new Set(terms).size).toBe(terms.length);
});

test("ranks deterministically with citations, a per-document cap, and evidence budget", () => {
  const value = fixture();
  try {
    value.importer.import({
      releaseDir: release(value.root, "build-a", [
        { id: "a1", doc: "alpha", text: "故障恢复需要先保存 durable receipt。" },
        { id: "a2", doc: "alpha", text: "恢复流程还会检查 durable checkpoint。" },
        { id: "a3", doc: "alpha", text: "第三段 durable 内容不应突破文档上限。" },
        { id: "b1", doc: "beta", text: "普通说明也提到 durable recovery。" },
      ]),
      label: "运行手册",
    });
    const retriever = new KnowledgeRetriever(value.store, {
      maxResults: 5,
      maxPerDocument: 2,
      evidenceCharacters: 90,
      now: () => 123,
    });

    const first = retriever.search("durable 恢复");
    const second = retriever.search("durable 恢复");

    expect(second.hits).toEqual(first.hits);
    expect(first.hits.map((hit) => hit.citation)).toEqual(
      first.hits.map((_, index) => `[K${index + 1}]`),
    );
    expect(first.hits.filter((hit) => hit.docId === "alpha").length).toBeLessThanOrEqual(2);
    expect(first.hits.reduce((sum, hit) => sum + hit.text.length, 0)).toBeLessThanOrEqual(90);
    expect(first.hits[0]).toMatchObject({ bundleLabel: "运行手册", buildId: "build-a" });
    expect(value.store.count("knowledge_queries")).toBe(2);
  } finally {
    value.store.close();
  }
});

test("returns no hit and never reads a disabled or superseded bundle", () => {
  const value = fixture();
  try {
    const oldBundle = value.importer.import({
      releaseDir: release(value.root, "build-old", [
        { id: "old", doc: "old-doc", text: "秘密代号是 oldsecretunique。" },
      ]),
      label: "手册",
    });
    value.importer.import({
      releaseDir: release(value.root, "build-new", [
        { id: "new", doc: "new-doc", text: "当前代号是 NEW-ONLY。" },
      ]),
      label: "手册",
    });
    const retriever = new KnowledgeRetriever(value.store);

    expect(retriever.search("oldsecretunique").hits).toEqual([]);
    expect(retriever.search("完全不存在").hits).toEqual([]);
    expect(value.store.disableStaticBundle(oldBundle.bundleId, oldBundle.revision).status).toBe(
      "disabled",
    );
  } finally {
    value.store.close();
  }
});
