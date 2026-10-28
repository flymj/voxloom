import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_HELP, runCli } from "../src/cli.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-agent-config-cli-"));
  roots.push(dataDir);
  const run = (...args: string[]) => runCli(["--data-dir", dataDir, ...args]);
  const created = await run("agent", "add", "--name", "Cfg", "--model", "fixture:a", "--instructions", "v1",
    "--thinking-effort", "medium", "--json");
  expect(created.code).toBe(0);
  const agent = JSON.parse(created.stdout) as { agentId: string; revision: number };
  const show = async () => JSON.parse((await run("agent", "show", "--agent", agent.agentId, "--json")).stdout);
  const audits = () => {
    const db = new Database(join(dataDir, "registry.sqlite"), { readonly: true });
    try {
      return (db.query("SELECT action,detail_json FROM audit WHERE entity_type='agent' ORDER BY created_at,rowid").all() as any[])
        .map(row => ({ action: row.action, detail: JSON.parse(row.detail_json) }));
    } finally { db.close(); }
  };
  return { dataDir, run, agent, show, audits };
}

test("help documents the new agent commands and the confirmation exit code", () => {
  for (const text of ["agent revisions", "agent revision ID REV", "agent restore", "--ack KEY", "--dry-run", "exit 3"]) {
    expect(CLI_HELP).toContain(text);
  }
});

test("update: direct-only change writes immediately and is audited as cli", async () => {
  const { run, agent, show, audits } = await setup();
  const result = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision),
    "--instructions", "v2", "--thinking-effort", "low", "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ instructions: "v2", thinkingEffort: "low", revision: agent.revision + 1 });
  expect((await show()).revision).toBe(agent.revision + 1);
  expect(audits().at(-1)).toMatchObject({ action: "agent.update", detail: { source: "cli", actor: "cli", changedKeys: ["instructions", "thinkingEffort"] } });
});

test("update: confirm-tier change without --ack previews, exits 3 and writes nothing", async () => {
  const { run, agent, show, audits } = await setup();
  const args = ["agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision),
    "--thinking-effort", "high", "--instructions", "v2"];
  const text = await run(...args);
  expect(text.code).toBe(3);
  expect(text.stdout).toBe("");
  expect(text.stderr).toContain("Nothing was written");
  expect(text.stderr).toContain('thinkingEffort (thinkingEffort): "medium" -> "high"');
  expect(text.stderr).toContain("Re-run with: --ack thinkingEffort");
  const json = await run(...args, "--json");
  expect(json.code).toBe(3);
  expect(JSON.parse(json.stdout)).toMatchObject({ written: false, confirmationRequired: true, requiredAcks: ["thinkingEffort"], rerunWith: "--ack thinkingEffort" });
  const current = await show();
  expect(current.revision).toBe(agent.revision);
  expect(current.instructions).toBe("v1");
  expect(audits()).toEqual([]);
});

test("update: --ack writes, partial or unknown acks do not", async () => {
  const { run, agent, show, audits } = await setup();
  const base = ["agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision),
    "--thinking-effort", "high", "--model", "fixture:b"];
  const partial = await run(...base, "--ack", "thinkingEffort");
  expect(partial.code).toBe(3);
  expect(partial.stderr).toContain("--ack modelId");
  const blanket = await run(...base, "--ack", "all");
  expect(blanket.code).toBe(2);
  expect(blanket.stderr).toContain("no blanket ack");
  expect((await show()).revision).toBe(agent.revision);
  const applied = await run(...base, "--ack", "thinkingEffort", "--ack=modelId", "--json");
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.stdout)).toMatchObject({ thinkingEffort: "high", modelId: "fixture:b", revision: agent.revision + 1 });
  expect(audits().at(-1)?.detail).toMatchObject({ source: "cli", changedKeys: ["modelId", "thinkingEffort"] });
});

test("update: --dry-run always previews and never writes", async () => {
  const { run, agent, show, audits } = await setup();
  const direct = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision),
    "--instructions", "v2", "--dry-run", "--json");
  expect(direct.code).toBe(0);
  expect(JSON.parse(direct.stdout)).toMatchObject({ dryRun: true, written: false, requiredAcks: [] });
  const confirm = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision),
    "--thinking-effort", "high", "--ack", "thinkingEffort", "--dry-run");
  expect(confirm.code).toBe(0);
  expect(confirm.stdout).toContain("Dry run: nothing was written");
  expect(confirm.stdout).toContain("No confirmation needed");
  expect((await show()).revision).toBe(agent.revision);
  expect(audits()).toEqual([]);
});

test("revisions, revision and restore with confirmation", async () => {
  const { run, agent, show, audits } = await setup();
  const id = agent.agentId;
  // rev 2: direct edit; rev 3: raise effort (cli, acked); rev 4: lower effort.
  expect((await run("agent", "update", "--agent", id, "--expected-revision", "1", "--instructions", "v2")).code).toBe(0);
  expect((await run("agent", "update", "--agent", id, "--expected-revision", "2", "--thinking-effort", "high", "--ack", "thinkingEffort")).code).toBe(0);
  expect((await run("agent", "update", "--agent", id, "--expected-revision", "3", "--thinking-effort", "low")).code).toBe(0);

  const listed = await run("agent", "revisions", id, "--json");
  expect(listed.code).toBe(0);
  const rows = JSON.parse(listed.stdout).revisions as Array<{ revision: number; source: string; changedKeys: string[] }>;
  expect(rows.map(row => row.revision)).toEqual([4, 3, 2, 1]);
  expect(rows[1]).toMatchObject({ source: "cli", changedKeys: ["thinkingEffort"] });
  const table = await run("agent", "revisions", id, "--limit", "2");
  expect(table.stdout.split("\n")[0]).toContain("REVISION");
  expect(table.stdout.split("\n")[1]).toMatch(/^4 .* CLI .*thinkingEffort/);
  expect(table.stdout.split("\n")).toHaveLength(3);

  const shown = await run("agent", "revision", id, "3", "--json");
  expect(JSON.parse(shown.stdout)).toMatchObject({ revision: 3, thinkingEffort: "high", instructions: "v2" });
  expect((await run("agent", "revision", id, "99")).code).toBe(2);

  const before = (await show()).revision;
  const auditCount = audits().length;
  const preview = await run("agent", "restore", id, "3");
  expect(preview.code).toBe(3);
  expect(preview.stderr).toContain("Re-run with: --ack thinkingEffort");
  const previewJson = await run("agent", "restore", id, "3", "--json");
  expect(previewJson.code).toBe(3);
  expect(JSON.parse(previewJson.stdout)).toMatchObject({ written: false, requiredAcks: ["thinkingEffort"] });
  expect((await show()).revision).toBe(before);
  expect(audits().length).toBe(auditCount);

  const stale = await run("agent", "restore", id, "3", "--expected-revision", "2", "--ack", "thinkingEffort");
  expect(stale.code).toBe(2);
  expect(stale.stderr).toContain("revision conflict");

  const restored = await run("agent", "restore", id, "3", "--ack", "thinkingEffort", "--json");
  expect(restored.code).toBe(0);
  expect(JSON.parse(restored.stdout)).toMatchObject({ written: true, skipped: [], agent: { thinkingEffort: "high", revision: 5 } });
  expect(audits().at(-1)).toMatchObject({ action: "agent.restore", detail: { source: "restore", restoredFrom: 3 } });
  const again = await run("agent", "restore", id, "3");
  expect(again.code).toBe(0);
  expect(again.stdout).toContain("nothing written");
});

test("restore reports forbidden fields it skipped", async () => {
  const { run, agent, show } = await setup();
  const id = agent.agentId;
  expect((await run("agent", "update", "--agent", id, "--expected-revision", "1", "--instructions", "v2")).code).toBe(0);
  expect((await run("agent", "disable", "--agent", id, "--expected-revision", "2")).code).toBe(0);
  const rev = (await show()).revision as number;
  const restored = await run("agent", "restore", id, "1");
  expect(restored.code).toBe(0);
  expect(restored.stdout).toContain("Skipped forbidden fields (not restored): enabled");
  const after = await show();
  expect(after.instructions).toBe("v1");
  expect(after.enabled).toBe(false);
  expect(after.revision).toBe(rev + 1);
});

test("--mcp-server mounts configured servers: unknown refused, add is confirm-tier, removal direct, catalog never exposes it", async () => {
  const { dataDir, run, agent, show } = await setup();
  const added = await run("mcp", "add", "--id", "quotes", "--label", "Quotes", "--url", "https://mcp.example.com/mcp", "--json");
  expect(added.code).toBe(0);
  expect(CLI_HELP).toContain("--mcp-server");

  const unknown = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision), "--mcp-server", "nope", "--ack", "mcpServers+:nope", "--json");
  expect(unknown.code).not.toBe(0);
  expect((await show()).mcpServers).toEqual([]);

  const preview = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision), "--mcp-server", "quotes", "--json");
  expect(preview.code).toBe(3);
  expect(preview.stdout).toContain("mcpServers+:quotes");
  expect((await show()).mcpServers).toEqual([]);

  const applied = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision), "--mcp-server", "quotes", "--ack", "mcpServers+:quotes", "--json");
  expect(applied.code).toBe(0);
  const mounted = await show();
  expect(mounted.mcpServers).toEqual(["quotes"]);

  const catalog = await import("../src/accounts/agent-catalog.ts");
  const { resolvePaths } = await import("../src/config/paths.ts");
  const rows = new catalog.AgentCatalog(resolvePaths(dataDir), { listUsers: () => [], getUser: () => null }).rows();
  expect(JSON.stringify(rows)).not.toContain("mcpServers");

  const removed = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(mounted.revision), "--mcp-server", "none", "--json");
  expect(removed.code).toBe(0);
  expect((await show()).mcpServers).toEqual([]);
});

test("continuous task capability is revisioned and explicitly acknowledged through the CLI", async () => {
  const { run, agent, show } = await setup();
  expect((await show()).continuousTask).toEqual({ enabled: false });
  const args = ["agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision), "--continuous-task", "true", "--json"];
  const preview = await run(...args);
  expect(preview.code).toBe(3);
  expect(JSON.parse(preview.stdout).requiredAcks).toEqual(["continuousTask"]);
  expect((await show()).continuousTask).toEqual({ enabled: false });
  const applied = await run(...args, "--ack", "continuousTask");
  expect(applied.code).toBe(0);
  expect((await show()).continuousTask).toEqual({ enabled: true });
  const disabled = await run("agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision + 1), "--continuous-task", "false", "--json");
  expect(disabled.code).toBe(0);
  expect((await show()).continuousTask).toEqual({ enabled: false });
});
