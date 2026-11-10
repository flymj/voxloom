import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, statSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { personalMemoryIdentity } from "../src/knowledge/personal-memory.ts";
import { inventoryWorkspaces, writeInventoryManifest } from "../src/workspaces/workspace-inventory.ts";
const roots: string[] = [];
const spawnSync = Bun.spawnSync;
let spawn: ReturnType<typeof spyOn>;
beforeEach(() => {
    // Host-installed filters (for example system Git LFS) intentionally make
    // inventory refuse Git status. Only each fixture's local config applies.
    // Pass env explicitly: Bun's default spawn environment can retain startup values.
    spawn = spyOn(Bun, "spawnSync").mockImplementation(((command: string[], options: NonNullable<Parameters<typeof Bun.spawnSync>[1]> = {}) => spawnSync(command, command[0] === "git" ? {
        ...options, env: { ...process.env, ...options.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    } : options)) as typeof Bun.spawnSync);
});
function fixture() { const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-inventory-"))); roots.push(root); const platformRoot = join(root, "platform"), executorRoot = join(root, "executor"); mkdirSync(join(platformRoot, "control"), { recursive: true }); mkdirSync(join(executorRoot, "workspaces", "personal"), { recursive: true }); return { root, platformRoot, executorRoot }; }
afterEach(() => {
    try { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); }
    finally {
        spawn.mockRestore();
    }
});
test("session and schedule provenance identifies candidates without copying prompts or adopting", () => {
    const f = fixture(), scope = "scope-one", sessionKey = createHash("sha256").update(scope + ":2").digest("hex");
    const db = new Database(join(f.platformRoot, "control", "channel-tasks.sqlite"));
    db.exec("CREATE TABLE sessions(scope_key TEXT,user_id TEXT,agent_owner_id TEXT,agent_id TEXT,epoch INTEGER); CREATE TABLE intake(request_id TEXT,scope_key TEXT,user_id TEXT,agent_owner_id TEXT,agent_id TEXT);");
    db.query("INSERT INTO sessions VALUES(?,?,?,?,?)").run(scope, "user-a", "owner-a", "agent-a", 2);
    db.query("INSERT INTO intake VALUES(?,?,?,?,?)").run("request-one", scope, "user-a", "owner-a", "agent-a");
    db.close();
    const p = new Database(join(f.platformRoot, "control", "personal-tools.sqlite"));
    p.exec("CREATE TABLE personal_schedules(schedule_id TEXT,user_id TEXT,owner_account_id TEXT,agent_id TEXT,created_from_request_id TEXT,message TEXT); CREATE TABLE personal_schedule_runs(schedule_id TEXT,request_id TEXT,scheduled_for INTEGER); CREATE TABLE personal_requests(request_id TEXT,user_id TEXT,source_json TEXT,agent_json TEXT,runtime_json TEXT);");
    p.query("INSERT INTO personal_schedules VALUES(?,?,?,?,?,?)").run("schedule-one", "user-a", "owner-a", "agent-a", "request-one", "SECRET PROMPT");
    p.exec("ALTER TABLE personal_schedules ADD COLUMN destination_json TEXT");
    p.query("UPDATE personal_schedules SET destination_json=?").run(JSON.stringify({ kind: "conversation", hostAccountId: "host", installationId: "install", conversationKind: "group", recipient: { subjectId: "SECRET RECIPIENT" }, robotCode: "SECRET ROBOT" }));
    p.query("INSERT INTO personal_requests VALUES(?,?,?,?,?)").run("request-one", "user-a", JSON.stringify({ provider: "dingtalk", connectionScope: "channel", conversationId: "conversation", ingressContext: { bindingEpoch: 4, extraPrompt: "SECRET INGRESS PROMPT" }, password: "SECRET PASSWORD" }), JSON.stringify({ ownerAccountId: "owner-a", agentId: "agent-a", token: "SECRET TOKEN" }), JSON.stringify({ runtimeRunId: "runtime-one", secret: "SECRET RUNTIME" }));
    p.close();
    const dir = join(f.executorRoot, "workspaces", "personal", "s-" + sessionKey);
    mkdirSync(dir);
    writeFileSync(join(dir, "baseline.json"), '{"last":123}');
    const report = inventoryWorkspaces(f);
    expect(report.directories[0]!.owners).toEqual([{ accountId: "user-a", agentOwnerId: "owner-a", agentId: "agent-a" }]);
    expect(report.schedules[0]!.candidateDirectories).toEqual([dir]);
    expect(report.directories[0]!.adoption).toBe("candidate_only");
    expect(JSON.stringify(report)).not.toContain("SECRET");
    expect(report.metadata.find(m => m.table === "personal_requests")!.rows[0]!.source).toMatchObject({ connectionScope: "channel", conversationId: "conversation", ingressContext: { bindingEpoch: 4 } });
    expect(report.directories[0]!.files[0]!.sha256).toHaveLength(64);
});
test("rejects symlink roots/ancestors and does not follow linked trees or traversal metadata", () => {
    const f = fixture();
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "private"), "secret");
    symlinkSync(outside, join(f.executorRoot, "workspaces", "personal", "linked"));
    const d = join(f.executorRoot, "workspaces", "personal", "unowned");
    mkdirSync(d);
    symlinkSync(outside, join(d, "escape"));
    const report = inventoryWorkspaces(f);
    expect(report.directories).toHaveLength(1);
    expect(report.directories[0]!.adoption).toBe("unresolved");
    expect(report.directories[0]!.files).toEqual([]);
    expect(report.directories[0]!.issues).toContain("symlink_skipped");
    expect(() => inventoryWorkspaces({ ...f, executorRoot: join(f.executorRoot, "workspaces", "personal", "linked") })).toThrow();
    expect(() => inventoryWorkspaces({ ...f, executorRoot: f.executorRoot + "/../executor" })).toThrow();
});
test("preserves dirty repository and baseline bytes; bounds scan and writes private manifest exclusively", () => {
    const f = fixture(), dir = join(f.executorRoot, "workspaces", "personal", "old-run");
    mkdirSync(dir);
    Bun.spawnSync(["git", "init", "-q", dir]);
    writeFileSync(join(dir, "baseline"), "old-state");
    Bun.spawnSync(["git", "-C", dir, "add", "baseline"]);
    writeFileSync(join(dir, "baseline"), "dirty-state");
    const before = readFileSync(join(dir, ".git", "index")), baseline = readFileSync(join(dir, "baseline"));
    const report = inventoryWorkspaces(f);
    expect(report.directories[0]!.git?.dirty).toBe(true);
    expect(readFileSync(join(dir, ".git", "index"))).toEqual(before);
    expect(readFileSync(join(dir, "baseline"))).toEqual(baseline);
    expect(report.directories[0]!.files.find(x => x.path === "baseline")!.sha256).toBe(createHash("sha256").update(baseline).digest("hex"));
    expect(inventoryWorkspaces({ ...f, maxEntries: 1 }).complete).toBe(false);
    const out = join(f.root, "manifest.json");
    writeInventoryManifest(out, report);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(() => writeInventoryManifest(out, report)).toThrow();
});
test("ambiguous session ownership never becomes an adoption candidate", () => {
    const f = fixture(), db = new Database(join(f.platformRoot, "control", "channel-tasks.sqlite"));
    db.exec("CREATE TABLE sessions(scope_key TEXT,user_id TEXT,agent_owner_id TEXT,agent_id TEXT,epoch INTEGER); CREATE TABLE intake(request_id TEXT,scope_key TEXT,user_id TEXT,agent_owner_id TEXT,agent_id TEXT);");
    db.query("INSERT INTO sessions VALUES(?,?,?,?,?)").run("same", "a", "a", "agent", 1);
    db.query("INSERT INTO sessions VALUES(?,?,?,?,?)").run("same", "b", "b", "agent", 1);
    db.close();
    const key = createHash("sha256").update("same:1").digest("hex");
    mkdirSync(join(f.executorRoot, "workspaces", "personal", "s-" + key));
    const report = inventoryWorkspaces(f);
    expect(report.directories[0]!.adoption).toBe("ambiguous");
    expect(report.directories[0]!.owners).toHaveLength(2);
});
test("existing memory UUID databases and old session epochs stay unchanged", () => {
    const f = fixture(), accountId = "user-a", agentId = "agent-a";
    const identity = personalMemoryIdentity(accountId, agentId);
    const directory = join(f.platformRoot, "resource-workspaces", "personal-memory", accountId, agentId, identity.workspaceId);
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "workspace.sqlite");
    const db = new Database(file);
    db.exec("CREATE TABLE old_memory(value TEXT); INSERT INTO old_memory VALUES('preserved'); PRAGMA user_version=7");
    db.close();
    const before = readFileSync(file);
    const channels = new Database(join(f.platformRoot, "control", "channel-tasks.sqlite"));
    channels.exec("CREATE TABLE sessions(scope_key TEXT,user_id TEXT,agent_owner_id TEXT,agent_id TEXT,epoch INTEGER)");
    channels.query("INSERT INTO sessions VALUES(?,?,?,?,?)").run("scope", accountId, accountId, agentId, 3);
    channels.close();
    mkdirSync(join(f.executorRoot, "workspaces", "personal", "s-" + createHash("sha256").update("scope:1").digest("hex")));
    const report = inventoryWorkspaces(f);
    expect(report.memory[0]!.identity).toEqual(identity);
    expect(readFileSync(file)).toEqual(before);
    expect(report.directories[0]!.provenance).toContain("session:scope:epoch:1");
});
test("repository-configured filters are never executed by inventory", () => {
    const f = fixture(), dir = join(f.executorRoot, "workspaces", "personal", "repo"), marker = join(f.root, "filter-executed");
    mkdirSync(dir);
    Bun.spawnSync(["git", "init", "-q", dir]);
    writeFileSync(join(dir, ".gitattributes"), "baseline filter=trap\n");
    writeFileSync(join(dir, "baseline"), "baseline");
    Bun.spawnSync(["git", "-C", dir, "config", "filter.trap.clean", `touch '${marker}'; cat`]);
    const report = inventoryWorkspaces(f);
    expect(report.directories[0]!.git).toBeNull();
    expect(report.directories[0]!.issues).toContain("git_status_unavailable");
    expect(existsSync(marker)).toBe(false);
});
test("file budget exhaustion retains later root identities and schedule candidates",()=>{
 const f=fixture(),early=join(f.executorRoot,"workspaces","personal","a-large");mkdirSync(early);writeFileSync(join(early,"one"),"one");writeFileSync(join(early,"two"),"two");
 const db=new Database(join(f.platformRoot,"control","channel-tasks.sqlite"));db.exec("CREATE TABLE sessions(scope_key TEXT,user_id TEXT,agent_owner_id TEXT,agent_id TEXT,epoch INTEGER)");db.query("INSERT INTO sessions VALUES(?,?,?,?,?)").run("scope","user","user","agent",3);db.close();const later=join(f.executorRoot,"workspaces","personal","s-"+createHash("sha256").update("scope:3").digest("hex"));mkdirSync(later);
 const report=inventoryWorkspaces({...f,maxEntries:1});expect(report.directories).toHaveLength(2);expect(report.directories.find(d=>d.path===later)!.owners).toEqual([{accountId:"user",agentOwnerId:"user",agentId:"agent"}]);expect(report.complete).toBe(false);
});
