/** Operator-only evidence collection. Never adopts, moves, opens a WorkspaceStore, or migrates a database. */
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, opendirSync, readdirSync, readSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { personalMemoryIdentity } from "../knowledge/personal-memory.ts";
type Row = Record<string, unknown>;
export interface InventoryOwner {
    accountId: string;
    agentOwnerId: string;
    agentId: string;
}
interface FileEvidence {
    path: string;
    size: number;
    sha256: string | null;
}
interface DirectoryEvidence {
    path: string;
    kind: "personal" | "general";
    owners: InventoryOwner[];
    provenance: string[];
    adoption: "candidate_only" | "ambiguous" | "unresolved";
    files: FileEvidence[];
    issues: string[];
    git: {
        dirty: boolean;
        statusSha256: string;
        entries: number;
    } | null;
    detectedRepositories: string[];
    repositories: Array<{
        path: string;
        dirty: boolean;
        statusSha256: string;
        entries: number;
    }>;
    complete: boolean;
}
export interface WorkspaceInventory {
    version: 1;
    operatorOnly: true;
    consistency: "live_best_effort";
    platformRoot: string;
    executorRoot: string;
    complete: boolean;
    issues: string[];
    metadata: Array<{
        database: string;
        table: string;
        rows: Row[];
    }>;
    directories: DirectoryEvidence[];
    schedules: Array<{
        scheduleId: string;
        accountId: string;
        requestIds: string[];
        candidateDirectories: string[];
        adoption: "candidate_only" | "ambiguous" | "unresolved";
    }>;
    memory: Array<{
        path: string;
        accountId: string | null;
        agentId: string | null;
        identity: ReturnType<typeof personalMemoryIdentity> | null;
        sha256: string | null;
        size: number;
    }>;
}
export interface WorkspaceInventoryOptions {
    platformRoot: string;
    executorRoot: string;
    maxEntries?: number;
    maxFileBytes?: number;
    maxHashBytes?: number;
    maxRows?: number;
}
const segment = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(x) && x !== "." && x !== "..";
const str = (x: unknown): string => typeof x === "string" ? x : "";
const object = (x: unknown): Row => x !== null && typeof x === "object" && !Array.isArray(x) ? x as Row : {};
function json(x: unknown): Row { try {
    return object(JSON.parse(str(x)));
}
catch {
    return {};
} }
const hash = (x: string | Uint8Array) => createHash("sha256").update(x).digest("hex");
/** Reject symlinks in every existing component, including ancestors above the selected root. */
function safePath(path: string): void {
    const absolute = resolve(path);
    let current: string = sep;
    for (const part of absolute.split(sep).filter(Boolean)) {
        current = join(current, part);
        if (!existsSync(current)) {
            try {
                if (lstatSync(current).isSymbolicLink())
                    throw new Error("symlink_path");
            }
            catch (error) {
                if (error instanceof Error && error.message === "symlink_path")
                    throw error;
            }
            continue;
        }
        if (lstatSync(current).isSymbolicLink())
            throw new Error("symlink_path");
    }
}
function rootPath(path: string): string { if (!isAbsolute(path) || resolve(path) !== path || /[\u0000-\u001f\u007f]/u.test(path))
    throw new Error("inventory_root_invalid"); safePath(path); if (!lstatSync(path).isDirectory())
    throw new Error("inventory_root_invalid"); return path; }
function directories(path: string): string[] { if (!existsSync(path))
    return []; safePath(path); const result: string[] = []; const handle = opendirSync(path); try {
    for (let n = 0;; n++) {
        const entry = handle.readSync();
        if (entry === null)
            break;
        if (n >= 100000)
            throw new Error("inventory_directory_limit");
        if (entry.isDirectory() && !entry.isSymbolicLink())
            result.push(entry.name);
    }
}
finally {
    handle.closeSync();
} return result.sort(); }
function owner(row: Row): InventoryOwner | null { return segment(row.user_id) && segment(row.agent_owner_id) && segment(row.agent_id) ? { accountId: row.user_id, agentOwnerId: row.agent_owner_id, agentId: row.agent_id } : null; }
const COLUMNS: Record<string, string[]> = {
    app_users: ["user_id", "enabled"], users: ["user_id", "enabled"], agents: ["agent_id", "revision", "enabled", "workspace_directories_json"], installations: ["installation_id", "workspace_id", "agent_id", "revision", "enabled", "group_share_mode", "share_source_account_id", "binding_epoch", "provider", "connection_id", "conversation_id"],
    personal_requests: ["request_id", "user_id", "source_json", "agent_json", "runtime_json", "runtime_run_id"], personal_schedules: ["schedule_id", "user_id", "owner_account_id", "agent_id", "created_from_request_id", "destination_json", "enabled", "revision", "next_run_at", "last_fired_at"], personal_schedule_runs: ["schedule_id", "request_id", "scheduled_for", "outcome"], sessions: ["scope_key", "user_id", "agent_owner_id", "agent_id", "epoch", "connection_scope", "conversation_id"], intake: ["intake_id", "request_id", "scope_key", "user_id", "agent_owner_id", "agent_id", "installation_id", "conversation_id", "conversation_kind"],
};
// JSON blobs contain no prompts in the current schema, but project explicit identifiers only: future additions must not leak credentials.
function projectRow(table: string, row: Row): Row {
    if (table === "agents") {
        const { workspace_directories_json, ...rest } = row;
        let configured: unknown = [];
        try { configured = JSON.parse(str(workspace_directories_json)); } catch { /* Old schemas may not have this field. */ }
        return { ...rest, workspaceDirectories: Array.isArray(configured) ? configured.map(value => {
            const item = object(value);
            return { ...pick(item, ["kind", "path", "access"]), ...(typeof item.isDefault === "boolean" ? { isDefault: item.isDefault } : {}) };
        }) : [] };
    }
    if (table === "personal_schedules") {
    const { destination_json, ...rest } = row;
    const destination = json(destination_json);
    return { ...rest, destination: { ...pick(destination, ["kind", "provider", "hostAccountId", "installationId", "connectionId", "conversationId", "conversationKind", "connectionScope", "deliveryTarget", "ownerAccountId", "agentId"]), executionBinding: pick(object(destination.executionBinding), ["epoch", "mode", "shareSourceAccountId"]) } };
} if (table !== "personal_requests")
    return row; const source = json(row.source_json), agent = json(row.agent_json), runtime = json(row.runtime_json); const { source_json: _s, agent_json: _a, runtime_json: _r, ...rest } = row; return { ...rest, source: { ...pick(source, ["provider", "connectionScope", "conversationId"]), ingressContext: pick(object(source.ingressContext), ["bindingEpoch"]), installation: pick(object(source.installation), ["hostAccountId", "installationId", "conversationKind"]), schedule: pick(object(source.schedule), ["scheduleId", "scheduledFor"]) }, agent: pick(agent, ["ownerAccountId", "agentId", "revision"]), runtime: pick(runtime, ["runtimeRunId", "executionRunId", "processGeneration", "runRef"]) }; }
function pick(row: Row, keys: string[]): Row { return Object.fromEntries(keys.filter(k => typeof row[k] === "string" || typeof row[k] === "number").map(k => [k, row[k]])); }
export function inventoryWorkspaces(options: WorkspaceInventoryOptions): WorkspaceInventory {
    const platformRoot = rootPath(options.platformRoot), executorRoot = rootPath(options.executorRoot);
    const maxEntries = options.maxEntries ?? 50000, maxFileBytes = options.maxFileBytes ?? 128 * 1024 * 1024, maxHashBytes = options.maxHashBytes ?? 1024 * 1024 * 1024, maxRows = options.maxRows ?? 100000;
    for (const n of [maxEntries, maxFileBytes, maxHashBytes, maxRows])
        if (!Number.isSafeInteger(n) || n < 1)
            throw new Error("inventory_limit_invalid");
    const report: WorkspaceInventory = { version: 1, operatorOnly: true, consistency: "live_best_effort", platformRoot, executorRoot, complete: true, issues: [], metadata: [], directories: [], schedules: [], memory: [] };
    let entries = 0, hashed = 0, epochChecks = 0;
    const issue = (code: string) => { report.complete = false; if (!report.issues.includes(code))
        report.issues.push(code); };
    const rows = (path: string, tables: string[]) => {
        if (!existsSync(path))
            return;
        let db: Database | null = null;
        try {
            safePath(path);
            db = new Database(path, { readonly: true, strict: true });
            db.exec("BEGIN");
            for (const table of tables) {
                const columns = db.query<{
                    name: string;
                }, [
                ]>(`PRAGMA table_info(${table})`).all().map(c => c.name);
                const selected = COLUMNS[table]!.filter(c => columns.includes(c));
                if (!selected.length)
                    continue;
                const found = db.query(`SELECT ${selected.join(",")} FROM ${table} LIMIT ?`).all(maxRows + 1) as Row[];
                if (found.length > maxRows)
                    issue("metadata_row_limit");
                report.metadata.push({ database: path, table, rows: found.slice(0, maxRows).map(r => projectRow(table, r)) });
            }
            db.exec("COMMIT");
        }
        catch {
            issue("metadata_unavailable");
        }
        finally {
            db?.close();
        }
    };
    const tenantRoots = [platformRoot, ...directories(join(platformRoot, "users")).filter(segment).map(id => join(platformRoot, "users", id))];
    for (const tenant of tenantRoots)
        rows(join(tenant, "registry.sqlite"), ["app_users", "users", "agents", "installations"]);
    rows(join(platformRoot, "control", "personal-tools.sqlite"), ["personal_requests", "personal_schedules", "personal_schedule_runs"]);
    rows(join(platformRoot, "control", "channel-tasks.sqlite"), ["sessions", "intake"]);
    const all = (table: string) => report.metadata.filter(m => m.table === table).flatMap(m => m.rows);
    const sessions = all("sessions"), intakes = all("intake"), requests = all("personal_requests");
    const fingerprints = (path: string): FileEvidence => {
        safePath(path);
        const st = lstatSync(path);
        const result = { path, size: st.size, sha256: null as string | null };
        if (!st.isFile())
            throw new Error("not_file");
        if (st.size > maxFileBytes || hashed + st.size > maxHashBytes) {
            issue("hash_byte_limit");
            return result;
        }
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const before = fstatSync(fd);
            if (before.ino !== st.ino || before.dev !== st.dev || !before.isFile())
                throw new Error("file_changed");
            const digest = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
            let read = 0;
            for (;;) {
                const n = readSync(fd, buffer, 0, Math.min(buffer.length, maxFileBytes - read + 1), null);
                if (!n)
                    break;
                read += n;
                hashed += n;
                if (read > maxFileBytes || hashed > maxHashBytes)
                    throw new Error("hash_byte_limit");
                digest.update(buffer.subarray(0, n));
            }
            const after = fstatSync(fd);
            if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || read !== before.size)
                throw new Error("file_changed");
            result.sha256 = digest.digest("hex");
            return result;
        }
        finally {
            closeSync(fd);
        }
    };
    const git = (path: string) => { try {
        safePath(join(path, ".git"));
        if (!lstatSync(join(path, ".git")).isDirectory())
            return null;
        const filters = Bun.spawnSync(["git", "-C", path, "config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"], { timeout: 10000, maxBuffer: 64 * 1024 });
        if (filters.exitCode !== 1)
            return null;
        const proc = Bun.spawnSync(["git", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-C", path, "status", "--porcelain=v1", "-z", "--untracked-files=normal"], { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, timeout: 10000, maxBuffer: 1024 * 1024 });
        if (proc.exitCode !== 0)
            return null;
        return { dirty: proc.stdout.length > 0, statusSha256: hash(proc.stdout), entries: proc.stdout.toString().split("\0").filter(Boolean).length };
    }
    catch {
        return null;
    } };
    const sessionEvidence = new Map<string, Array<{ session: Row; prior: number }>>();
    for (const session of sessions) {
        const epoch = Number(session.epoch);
        if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch > 10000) { issue("session_epoch_limit"); continue; }
        for (let prior = 1; prior <= epoch; prior++) {
            if (++epochChecks > maxRows) { issue("session_epoch_limit"); break; }
            const name = `s-${hash(str(session.scope_key) + ":" + prior)}`;
            const matches = sessionEvidence.get(name) ?? []; matches.push({ session, prior }); sessionEvidence.set(name, matches);
        }
    }
    for (const kind of ["personal", "general"] as const)
        for (const name of directories(join(executorRoot, "workspaces", kind))) {

            const path = join(executorRoot, "workspaces", kind, name);
            const evidence: DirectoryEvidence = { path, kind, owners: [], provenance: [], adoption: "unresolved", files: [], issues: [], git: null, detectedRepositories: [], repositories: [], complete: true };
            const add = (o: InventoryOwner | null, provenance: string) => { if (!o)
                return; if (!evidence.owners.some(x => JSON.stringify(x) === JSON.stringify(o)))
                evidence.owners.push(o); if (!evidence.provenance.includes(provenance))
                evidence.provenance.push(provenance); };
            if (kind === "personal") for (const { session, prior } of sessionEvidence.get(name) ?? []) {
                add(owner(session), `session:${str(session.scope_key)}:epoch:${prior}`);
                for (const intake of intakes.filter(i => i.scope_key === session.scope_key)) add(owner(intake), `intake:${str(intake.intake_id)}:scope:${str(session.scope_key)}`);
            }
            // Only an explicitly stored runRef is evidence. runtimeRunId/executionRunId are different identities.
            for (const request of requests)
                if (kind === "personal" && object(request.runtime).runRef === name) {
                    const agent = object(request.agent);
                    add(owner({ user_id: request.user_id, agent_owner_id: agent.ownerAccountId, agent_id: agent.agentId }), `request:${str(request.request_id)}:explicit_run_ref`);
                }
            evidence.adoption = evidence.owners.length === 1 ? "candidate_only" : evidence.owners.length > 1 ? "ambiguous" : "unresolved";
            const walk = (dir: string, depth: number) => { if (depth > 64) {
                evidence.issues.push("depth_limit");
                evidence.complete = false;
                return;
            } try {
                safePath(dir);
                for (const child of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
                    if (++entries > maxEntries) {
                        issue("entry_limit");
                        evidence.complete = false;
                        return;
                    }
                    const file = join(dir, child.name), suffix = relative(path, file);
                    if (child.isSymbolicLink()) {
                        evidence.issues.push("symlink_skipped");
                        evidence.complete = false;
                        continue;
                    }
                    if (child.name === ".git" && (child.isDirectory() || child.isFile())) evidence.detectedRepositories.push(relative(path, dir) || ".");
                    if (child.isDirectory()) {
                        if (child.name === "node_modules" || (child.name === "objects" && dir.endsWith(`${sep}.git`))) {
                            evidence.issues.push("excluded_generated_tree");
                            continue;
                        }
                        if (child.name === ".git") {
                            const state = git(dir);
                            if (state) {
                                evidence.repositories.push({ path: relative(path, dir) || ".", ...state });
                                if (dir === path)
                                    evidence.git = state;
                            }
                            else {
                                evidence.issues.push("git_status_unavailable");
                                evidence.complete = false;
                            }
                        }
                        walk(file, depth + 1);
                    }
                    else if (child.isFile()) {
                        try {
                            const info = fingerprints(file);
                            evidence.files.push({ ...info, path: suffix });
                            if (info.sha256 === null)
                                evidence.complete = false;
                        }
                        catch {
                            evidence.issues.push("file_unavailable_or_changed");
                            evidence.complete = false;
                        }
                    }
                    else {
                        evidence.issues.push("special_file_skipped");
                        evidence.complete = false;
                    }
                }
            }
            catch {
                evidence.issues.push("directory_unavailable");
                evidence.complete = false;
            } };
            if (entries >= maxEntries) { issue("entry_limit"); evidence.issues.push("entry_limit"); evidence.complete = false; } else walk(path, 0);
            evidence.issues = [...new Set(evidence.issues)];
            if (!evidence.complete)
                report.complete = false;
            report.directories.push(evidence);
        }
    for (const schedule of all("personal_schedules")) {
        const requestIds = [...new Set([str(schedule.created_from_request_id), ...all("personal_schedule_runs").filter(r => r.schedule_id === schedule.schedule_id).map(r => str(r.request_id))].filter(Boolean))];
        const scopeKeys = new Set(intakes.filter(i => requestIds.includes(str(i.request_id))).map(i => str(i.scope_key)).filter(Boolean));
        const candidates = report.directories.filter(d => d.provenance.some(p => [...scopeKeys].some(s => p.startsWith(`session:${s}:epoch:`)) || requestIds.some(id => p === `request:${id}:explicit_run_ref`)));
        report.schedules.push({ scheduleId: str(schedule.schedule_id), accountId: str(schedule.user_id), requestIds, candidateDirectories: candidates.map(c => c.path), adoption: candidates.length === 1 && candidates[0]!.owners.length === 1 && candidates[0]!.owners[0]!.accountId === schedule.user_id && candidates[0]!.owners[0]!.agentOwnerId === schedule.owner_account_id && candidates[0]!.owners[0]!.agentId === schedule.agent_id ? "candidate_only" : candidates.length ? "ambiguous" : "unresolved" });
    }
    // Enumerate existing memory stores only; never open WorkspaceStore (which creates/migrates).
    for (const tenant of tenantRoots) {
        const memoryRoot = join(tenant, "resource-workspaces", "personal-memory");
        for (const accountId of directories(memoryRoot).filter(segment))
            for (const agentId of directories(join(memoryRoot, accountId)).filter(segment)) {
                const identity = personalMemoryIdentity(accountId, agentId);
                const database = join(memoryRoot, accountId, agentId, identity.workspaceId, "workspace.sqlite");
                if (existsSync(database))
                    try {
                        report.memory.push({ ...fingerprints(database), accountId, agentId, identity });
                    }
                    catch {
                        issue("memory_unavailable");
                    }
            }
        for (const id of directories(join(tenant, "workspaces")).filter(segment)) {
            const database = join(tenant, "workspaces", id, "workspace.sqlite");
            if (existsSync(database))
                try {
                    report.memory.push({ ...fingerprints(database), accountId: null, agentId: null, identity: null });
                }
                catch {
                    issue("memory_unavailable");
                }
        }
    }
    return report;
}
/** Exclusive private output; never overwrites a previous migration/evidence manifest. */
export function writeInventoryManifest(path: string, report: WorkspaceInventory): void { const output = resolve(path); safePath(output); for (const root of [report.platformRoot, report.executorRoot]) {
    const suffix = relative(root, output);
    if (suffix === "" || (!suffix.startsWith(`..${sep}`) && suffix !== ".." && !isAbsolute(suffix)))
        throw new Error("manifest_must_be_outside_inventory_roots");
} writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" }); }
