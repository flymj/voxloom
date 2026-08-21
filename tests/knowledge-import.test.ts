import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  KnowledgeImportService,
  type KnowledgeImportServiceOptions,
} from "../src/knowledge/import-service.ts";
import { MAX_SEGMENT_LINE_BYTES } from "../src/knowledge/knowloom-release.ts";
import { WorkspaceStore } from "../src/workspaces/workspace-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "voxloom-knowledge-import-"));
  roots.push(value);
  return value;
}

function digest(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function segment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    segment_id: "seg-1",
    segment_set: "section",
    doc_id: "doc-1",
    section_id: "section-1",
    page_range: null,
    block_ids: [],
    text: "VoxLoom 的静态知识来自经过校验的 KnowLoom 发布包。",
    token_count: 12,
    parent_segment_id: null,
    strategy: "segment.heading_section",
    metadata: {
      source_locator: { normalized_path: "guide.md", line_start: 1, line_end: 2 },
    },
    ...overrides,
  };
}

function writeRelease(
  directory: string,
  options: {
    buildId?: string;
    runtimeBuildId?: string;
    segments?: Array<Record<string, unknown>>;
    extra?: Record<string, string>;
  } = {},
): string {
  const buildId = options.buildId ?? "build-test-1";
  mkdirSync(join(directory, "store"), { recursive: true });
  const files: Record<string, string> = {
    "runtime_manifest.json": JSON.stringify({ schema_version: 1, build_id: options.runtimeBuildId ?? buildId }),
    "store/segments.jsonl": `${(options.segments ?? [segment()]).map((item) => JSON.stringify(item)).join("\n")}\n`,
    ...(options.extra ?? {}),
  };
  for (const [relative, content] of Object.entries(files)) {
    const path = join(directory, ...relative.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content, { mode: 0o600 });
  }
  writeFileSync(
    join(directory, "release_manifest.json"),
    JSON.stringify({
      schema_version: 2,
      build_id: buildId,
      payload_checksums: Object.fromEntries(
        Object.entries(files).map(([path, content]) => [path, digest(content)]),
      ),
      created_at: "2026-08-21T00:00:00Z",
    }),
    { mode: 0o600 },
  );
  return directory;
}

function fixture(options: KnowledgeImportServiceOptions = {}) {
  const base = root();
  const store = WorkspaceStore.open({
    workspacesDir: join(base, "workspaces"),
    workspaceId: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
  });
  const release = writeRelease(join(base, "release"));
  return {
    base,
    store,
    release,
    service: new KnowledgeImportService(store, options),
  };
}

test("verifies, privately copies, publishes, and idempotently re-imports a release", () => {
  const value = fixture();
  try {
    const first = value.service.import({ releaseDir: value.release, label: "产品手册" });
    const second = value.service.import({ releaseDir: value.release, label: "产品手册" });

    expect(second).toEqual(first);
    expect(first).toMatchObject({
      label: "产品手册",
      buildId: "build-test-1",
      revision: 1,
      segmentCount: 1,
      active: true,
    });
    expect(value.store.count("static_bundles")).toBe(1);
    expect(value.store.count("static_segments")).toBe(1);
    expect(lstatSync(first.releasePath).isDirectory()).toBe(true);
    expect(lstatSync(first.releasePath).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(first.bundlePath, "import_manifest.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(first.releasePath, "store", "segments.jsonl"), "utf8")).toContain(
      "KnowLoom",
    );
  } finally {
    value.store.close();
  }
});

test("rejects unsafe inventory paths without writing outside the workspace", () => {
  const value = fixture();
  try {
    const manifestPath = join(value.release, "release_manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      payload_checksums: Record<string, string>;
    };
    manifest.payload_checksums = { "../outside": "a".repeat(64) };
    writeFileSync(manifestPath, JSON.stringify(manifest));

    expect(() => value.service.import({ releaseDir: value.release, label: "bad" })).toThrow(
      "unsafe payload path",
    );
    expect(value.store.count("static_bundles")).toBe(0);
    expect(readdirSync(value.store.paths.staticKnowledge)).toHaveLength(0);
  } finally {
    value.store.close();
  }
});

test("ignores extra sidecar files such as traces and does not copy them", () => {
  const value = fixture();
  try {
    mkdirSync(join(value.release, "traces"));
    writeFileSync(join(value.release, "traces", "build_events.jsonl"), "sidecar\n");
    writeFileSync(join(value.release, "untracked.txt"), "extra");
    const imported = value.service.import({ releaseDir: value.release, label: "with-sidecars" });
    expect(imported.segmentCount).toBe(1);
    expect(existsSync(join(imported.releasePath, "store", "segments.jsonl"))).toBe(true);
    expect(existsSync(join(imported.releasePath, "traces", "build_events.jsonl"))).toBe(false);
    expect(existsSync(join(imported.releasePath, "untracked.txt"))).toBe(false);
  } finally {
    value.store.close();
  }
});

test("rejects source roots and declared payloads that are symlinks", () => {
  const value = fixture();
  try {
    const linkedRoot = join(value.base, "linked-release");
    symlinkSync(value.release, linkedRoot, "dir");
    expect(() => value.service.import({ releaseDir: linkedRoot, label: "linked" })).toThrow(
      "symlink",
    );

    const target = join(value.base, "target.txt");
    writeFileSync(target, "payload");
    rmSync(join(value.release, "runtime_manifest.json"));
    symlinkSync(target, join(value.release, "runtime_manifest.json"));
    expect(() => value.service.import({ releaseDir: value.release, label: "linked-file" })).toThrow(
      "symlink",
    );
  } finally {
    value.store.close();
  }
});

test("rejects missing inventory, checksum, and runtime build identity mismatches", () => {
  for (const kind of ["inventory", "checksum", "build"] as const) {
    const value = fixture();
    try {
      if (kind === "inventory") rmSync(join(value.release, "store", "segments.jsonl"));
      if (kind === "checksum") writeFileSync(join(value.release, "runtime_manifest.json"), "tampered");
      if (kind === "build") {
        writeRelease(value.release, { runtimeBuildId: "other-build" });
      }
      expect(() => value.service.import({ releaseDir: value.release, label: kind })).toThrow(
        kind === "build" ? "runtime build id" : kind,
      );
      expect(value.store.count("static_bundles")).toBe(0);
    } finally {
      value.store.close();
    }
  }
});

test("rejects oversized segment sources before publication", () => {
  const value = fixture();
  try {
    writeRelease(value.release, {
      segments: [segment({ text: "x".repeat(MAX_SEGMENT_LINE_BYTES) })],
    });
    expect(() => value.service.import({ releaseDir: value.release, label: "huge" })).toThrow(
      "segment line",
    );
    expect(value.store.count("static_bundles")).toBe(0);
  } finally {
    value.store.close();
  }
});

test("rolls staging back when publication is interrupted", () => {
  const value = fixture({ beforePublish: () => { throw new Error("injected interruption"); } });
  try {
    expect(() => value.service.import({ releaseDir: value.release, label: "rollback" })).toThrow(
      "injected interruption",
    );
    expect(value.store.count("static_bundles")).toBe(0);
    expect(readdirSync(value.store.paths.staticKnowledge)).toHaveLength(0);
  } finally {
    value.store.close();
  }
});
