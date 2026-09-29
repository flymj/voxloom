/**
 * L8 query order (plan 2.10.2, fixed by 2.10.1 C3): the only way to map a
 * runtimeRunId to its source forget epoch.
 *
 *   1. registry runtime_run_lineage (foreground Runs);
 *   2. workspace coding run records (coding tasks and delegation);
 *   3. otherwise undeterminable (null).
 *
 * The lookup short-circuits on the first hit and never falls back to the
 * current epoch, a session row or an observer pass.
 */
export interface SourceEpochSources {
  lineage(runtimeRunId: string): { installationId: string; sourceForgetEpoch: number } | null;
  codingRun(runtimeRunId: string): number | null | undefined;
}

export function resolveSourceEpoch(
  sources: SourceEpochSources,
  installationId: string,
  runtimeRunId: string,
): number | null {
  const lineage = sources.lineage(runtimeRunId);
  if (lineage !== null) return lineage.installationId === installationId ? lineage.sourceForgetEpoch : null;
  const coding = sources.codingRun(runtimeRunId);
  if (coding !== undefined) return coding;
  return null;
}

/** Standard wiring over a Registry and the installation's WorkspaceStore. */
export function sourceEpochSources(
  registry: { getRunLineage(runtimeRunId: string): { installationId: string; sourceForgetEpoch: number } | null },
  workspace: { codingRunSourceForgetEpoch(runtimeRunId: string): number | null | undefined },
): SourceEpochSources {
  return {
    lineage: (runtimeRunId) => registry.getRunLineage(runtimeRunId),
    codingRun: (runtimeRunId) => workspace.codingRunSourceForgetEpoch(runtimeRunId),
  };
}
