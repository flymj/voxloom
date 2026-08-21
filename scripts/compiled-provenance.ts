export interface CompiledProvenanceReport {
  binaryMode?: unknown;
  voxloomSourceRevision?: unknown;
  voxloomSourceDirty?: unknown;
  runtimeSourceRevision?: unknown;
  runtimeSourceDirty?: unknown;
}

export function assertCompiledProvenance(
  report: CompiledProvenanceReport,
  expectedVoxLoomRevision: string,
  expectedRuntimeRevision: string,
): void {
  if (report.binaryMode !== "compiled") {
    throw new Error("compiled provenance requires compiled binary mode");
  }
  if (report.voxloomSourceRevision !== expectedVoxLoomRevision) {
    throw new Error("compiled provenance has a stale VoxLoom revision");
  }
  if (report.runtimeSourceRevision !== expectedRuntimeRevision) {
    throw new Error("compiled provenance has a stale Runtime revision");
  }
  if (
    report.voxloomSourceDirty !== false ||
    report.runtimeSourceDirty !== false
  ) {
    throw new Error("compiled provenance is dirty");
  }
}
