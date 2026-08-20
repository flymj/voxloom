import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants } from "node:fs";
import { dirname, join } from "node:path";

import type {
  StaticBundleRecord,
  WorkspaceStore,
} from "../workspaces/workspace-store.ts";
import {
  verifyKnowLoomRelease,
  type VerifiedKnowLoomRelease,
} from "./knowloom-release.ts";
import { tokenize } from "./tokenizer.ts";

export interface KnowledgeImportServiceOptions {
  now?: () => number;
  beforePublish?: () => void;
}

export interface KnowledgeImportInput {
  releaseDir: string;
  label: string;
}

export interface ImportedKnowledgeBundle extends StaticBundleRecord {
  bundlePath: string;
  releasePath: string;
}

function requireLabel(value: string): string {
  const label = value.trim();
  if (label === "" || label.length > 200) throw new Error("knowledge label is invalid");
  return label;
}

function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`knowledge destination is not a private directory: ${path}`);
  }
  chmodSync(path, 0o700);
}

function paths(root: string, bundleId: string): { bundlePath: string; releasePath: string } {
  const bundlePath = join(root, bundleId);
  return { bundlePath, releasePath: join(bundlePath, "release") };
}

export class KnowledgeImportService {
  readonly #store: WorkspaceStore;
  readonly #now: () => number;
  readonly #beforePublish: (() => void) | undefined;

  constructor(store: WorkspaceStore, options: KnowledgeImportServiceOptions = {}) {
    this.#store = store;
    this.#now = options.now ?? Date.now;
    this.#beforePublish = options.beforePublish;
  }

  import(input: KnowledgeImportInput): ImportedKnowledgeBundle {
    const label = requireLabel(input.label);
    const verified = verifyKnowLoomRelease(input.releaseDir);
    const existing = this.#store.findStaticBundle(label, verified.releaseDigest);
    if (existing !== null) {
      const existingPaths = paths(this.#store.paths.staticKnowledge, existing.bundleId);
      if (!existsSync(existingPaths.releasePath)) {
        throw new Error("imported knowledge bundle payload is unavailable");
      }
      return { ...existing, ...existingPaths };
    }

    const now = this.#now();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new Error("knowledge import clock must return a nonnegative integer");
    }
    const bundleId = crypto.randomUUID();
    const stagingPath = join(
      this.#store.paths.staticKnowledge,
      `.${bundleId}.${crypto.randomUUID()}.staging`,
    );
    const stagingRelease = join(stagingPath, "release");
    const finalPaths = paths(this.#store.paths.staticKnowledge, bundleId);
    let published = false;
    try {
      privateDirectory(stagingPath);
      privateDirectory(stagingRelease);
      this.#copyRelease(verified, stagingRelease);
      const copied = verifyKnowLoomRelease(stagingRelease);
      if (
        copied.releaseDigest !== verified.releaseDigest ||
        copied.buildId !== verified.buildId
      ) {
        throw new Error("copied KnowLoom release identity mismatch");
      }
      const revision = this.#store.nextStaticBundleRevision(label);
      const bundle: StaticBundleRecord = {
        bundleId,
        label,
        buildId: verified.buildId,
        releaseDigest: verified.releaseDigest,
        status: "active",
        revision,
        segmentCount: copied.segments.length,
        importedAt: now,
        active: true,
      };
      writeFileSync(
        join(stagingPath, "import_manifest.json"),
        `${JSON.stringify({
          schemaVersion: 1,
          bundleId,
          workspaceId: this.#store.identity().workspaceId,
          buildId: copied.buildId,
          releaseDigest: copied.releaseDigest,
          revision,
          segmentCount: copied.segments.length,
          tokenizerProfile: "voxloom.lexical.v1",
          importedAt: now,
        })}\n`,
        { mode: 0o600 },
      );
      chmodSync(join(stagingPath, "import_manifest.json"), 0o600);
      this.#beforePublish?.();
      renameSync(stagingPath, finalPaths.bundlePath);
      published = true;
      const documentIdsByTerm = new Map<string, Set<string>>();
      const segmentTerms = copied.segments.map((segment) => ({
        segment,
        terms: tokenize(segment.text),
      }));
      for (const { segment, terms } of segmentTerms) {
        for (const term of terms) {
          const documents = documentIdsByTerm.get(term) ?? new Set<string>();
          documents.add(segment.docId);
          documentIdsByTerm.set(term, documents);
        }
      }
      const stored = this.#store.importStaticBundle(
        bundle,
        copied.segments,
        segmentTerms.flatMap(({ segment, terms }) =>
          terms.map((term) => ({
            term,
            segmentId: segment.segmentId,
            documentFrequency: documentIdsByTerm.get(term)!.size,
          })),
        ),
      );
      return { ...stored, ...finalPaths };
    } catch (error) {
      rmSync(stagingPath, { recursive: true, force: true });
      if (published) rmSync(finalPaths.bundlePath, { recursive: true, force: true });
      throw error;
    }
  }

  #copyRelease(release: VerifiedKnowLoomRelease, destination: string): void {
    const copy = (relative: string): void => {
      const source = join(release.sourceDir, ...relative.split("/"));
      const target = join(destination, ...relative.split("/"));
      privateDirectory(dirname(target));
      const descriptor = openSync(
        source,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        writeFileSync(target, readFileSync(descriptor), { mode: 0o600 });
      } finally {
        closeSync(descriptor);
      }
      chmodSync(target, 0o600);
    };
    copy("release_manifest.json");
    for (const relative of Object.keys(release.payloadChecksums).sort()) copy(relative);
  }
}
