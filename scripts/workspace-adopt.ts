/** Operator utility. Explicit manifest only; never chooses roots from an inventory automatically. */
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { adoptWorkspaceManifest } from "../src/workspaces/workspace-adoption.ts";
let descriptor: number | null = null;
try {
    const args = process.argv.slice(2); let manifestPath: string | null = null, apply = false, servicesStopped = false;
    for (let i = 0; i < args.length; i++) {
        const value = args[i];
        if (value === "--manifest" && manifestPath === null && args[i + 1]) manifestPath = args[++i]!;
        else if (value === "--apply" && !apply) apply = true;
        else if (value === "--services-stopped" && !servicesStopped) servicesStopped = true;
        else throw new Error("workspace_adoption_manifest_invalid");
    }
    if (manifestPath === null) throw new Error("workspace_adoption_manifest_invalid");
    descriptor = openSync(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error("workspace_adoption_manifest_invalid");
    const manifest: unknown = JSON.parse(readFileSync(descriptor, "utf8"));
    process.stdout.write(JSON.stringify(adoptWorkspaceManifest(manifest, { apply, servicesStopped })) + "\n");
} catch (error) {
    const code = error instanceof Error && /^workspace_adoption_[a-z_]+$/u.test(error.message) ? error.message : "workspace_adoption_manifest_invalid";
    process.stderr.write(JSON.stringify({ code }) + "\n"); process.exitCode = 1;
} finally { if (descriptor !== null) closeSync(descriptor); }
