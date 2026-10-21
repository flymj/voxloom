/** Operator only: bun scripts/workspace-inventory.ts --platform-root /real/platform --executor-root /real/executor [--output /private/manifest.json] */
import { inventoryWorkspaces, writeInventoryManifest } from "../src/workspaces/workspace-inventory.ts";
const args = process.argv.slice(2), values = new Map<string, string>();
try {
    for (let i = 0; i < args.length; i += 2) {
        const key = args[i]!, value = args[i + 1];
        if (!["--platform-root", "--executor-root", "--output", "--max-entries", "--max-hash-bytes"].includes(key) || value === undefined || values.has(key))
            throw new Error("usage");
        values.set(key, value);
    }
    const platformRoot = values.get("--platform-root"), executorRoot = values.get("--executor-root");
    if (!platformRoot || !executorRoot)
        throw new Error("usage");
    const maxEntries = values.has("--max-entries") ? Number(values.get("--max-entries")) : undefined, maxHashBytes = values.has("--max-hash-bytes") ? Number(values.get("--max-hash-bytes")) : undefined;
    const report = inventoryWorkspaces({ platformRoot, executorRoot, ...(maxEntries === undefined ? {} : { maxEntries }), ...(maxHashBytes === undefined ? {} : { maxHashBytes }) });
    const output = values.get("--output");
    if (output)
        writeInventoryManifest(output, report);
    // Deliberately no paths, identifiers, prompts, file names or raw errors on stdout/stderr.
    process.stdout.write(JSON.stringify({ operatorOnly: true, complete: report.complete, directories: report.directories.length, files: report.directories.reduce((n, d) => n + d.files.length, 0), repositories: report.directories.reduce((n, d) => n + d.detectedRepositories.length, 0), candidateDirectories: report.directories.filter(d => d.adoption === "candidate_only").length, ambiguousDirectories: report.directories.filter(d => d.adoption === "ambiguous").length, schedules: report.schedules.length, unresolvedSchedules: report.schedules.filter(s => s.adoption !== "candidate_only").length, memoryDatabases: report.memory.length, manifestWritten: !!output, issueCodes: report.issues }) + "\n");
    if (!report.complete)
        process.exitCode = 2;
}
catch {
    process.stderr.write("Inventory failed; use canonical non-symlink roots and a new output file outside those roots. Usage: --platform-root PATH --executor-root PATH [--output PATH] [--max-entries N] [--max-hash-bytes N]\n");
    process.exitCode = 1;
}
