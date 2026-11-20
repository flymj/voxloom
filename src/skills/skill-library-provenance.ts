import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SkillProvenanceRecord {
  /** Digest of the installed package this record belongs to; a record for any other digest is ignored. */
  digest: string;
  /** Directory of the skill inside the resolved source ("." for the source root). */
  path: string;
  /** What the user pasted, so an update can resolve it again. */
  input: { source: string; ref?: string; subdirectory?: string; localPath?: string };
  provenance: { kind: "git" | "archive" | "raw" | "local"; source: string; ref?: string; commit?: string; sha256?: string };
  /** Result of the last "check for updates". */
  latest?: { commit?: string; sha256?: string; checkedAt: number };
}

/** `<library root>/provenance.json`: where each library skill came from, for update checks. Atomic, 0600. */
export class SkillProvenance {
  readonly #file: string;
  constructor(private readonly libraryRoot: string) { this.#file = join(libraryRoot, "provenance.json"); }

  all(): Record<string, SkillProvenanceRecord> {
    try {
      const value = JSON.parse(readFileSync(this.#file, "utf8")) as unknown;
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, SkillProvenanceRecord> : {};
    } catch { return {}; }
  }

  /** The record for `name` only while it still describes the installed `digest`. */
  get(name: string, digest: string): SkillProvenanceRecord | null {
    const record = this.all()[name];
    return record !== undefined && record.digest === digest ? record : null;
  }

  set(name: string, record: SkillProvenanceRecord): void {
    const all = this.all();
    all[name] = record;
    this.#write(all);
  }

  remove(name: string): void {
    const all = this.all();
    if (!(name in all)) return;
    delete all[name];
    this.#write(all);
  }

  #write(all: Record<string, SkillProvenanceRecord>): void {
    mkdirSync(this.libraryRoot, { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.${randomUUID()}`;
    try { writeFileSync(temporary, JSON.stringify(all), { mode: 0o600 }); renameSync(temporary, this.#file); }
    finally { rmSync(temporary, { force: true }); }
  }
}

/** True when the record says a newer version exists; null when unknown (never checked, or not checkable). */
export function updateAvailableOf(record: SkillProvenanceRecord | null): boolean | null {
  if (record === null || record.latest === undefined) return null;
  if (record.provenance.kind === "git") return record.latest.commit === undefined || record.provenance.commit === undefined ? null : record.latest.commit !== record.provenance.commit;
  if (record.provenance.kind === "raw") return record.latest.sha256 === undefined || record.provenance.sha256 === undefined ? null : record.latest.sha256 !== record.provenance.sha256;
  return null;
}
