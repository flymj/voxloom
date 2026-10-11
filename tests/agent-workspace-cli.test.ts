import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_HELP, runCli } from "../src/cli.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function setup(capabilities = "assistant,coding") {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-agent-workspace-cli-"));
  roots.push(dataDir);
  const run = (...args: string[]) => runCli(["--data-dir", dataDir, ...args]);
  const created = await run("agent", "add", "--name", "Ws", "--model", "fixture:a", "--capabilities", capabilities, "--json");
  expect(created.code).toBe(0);
  const agent = JSON.parse(created.stdout) as { agentId: string; revision: number };
  const show = async () => JSON.parse((await run("agent", "show", "--agent", agent.agentId, "--json")).stdout);
  return { dataDir, run, agent, show };
}

test("help documents the workspace commands, flags and ack rules", () => {
  for (const text of [
    "agent workspace list --agent ID",
    "agent workspace add --agent ID --path PATH",
    "agent workspace set --agent ID (--path PATH | --home)",
    "agent workspace remove --agent ID --path PATH",
    "--workspace-dirs JSON",
    "--workspace-write true|false] [--ack workspaceWrite]",
    "--workspace-write-without-sandbox true|false [--ack workspace-write-without-sandbox]",
    "workspaceDirectories+:PATH",
  ]) expect(CLI_HELP).toContain(text);
});

test("list shows the automatic home and agent show carries workspaceStatus", async () => {
  const { run, agent, show } = await setup();
  const text = await run("agent", "workspace", "list", "--agent", agent.agentId);
  expect(text.code).toBe(0);
  expect(text.stdout).toContain("默认工作目录");
  expect(text.stdout).toContain("read_write→read_only");
  expect(text.stdout).toContain("[默认]");
  const json = JSON.parse((await run("agent", "workspace", "list", "--agent", agent.agentId, "--json")).stdout);
  expect(json.directories[0]).toMatchObject({ kind: "home", isDefault: true, configuredAccess: "read_write" });
  const shown = await show();
  expect(shown.agentId).toBe(agent.agentId);
  expect(shown.workspaceStatus.directories.length).toBe(1);
  expect(shown.workspaceStatus.sandbox).toBeDefined();
});

test("add previews with exit 3, then writes with the exact ack and creates the directory", async () => {
  const { dataDir, run, agent, show } = await setup();
  const dir = join(dataDir, "projects", "nested", "repo-a");
  const args = ["agent", "workspace", "add", "--agent", agent.agentId, "--path", dir, "--expected-revision", String(agent.revision)];
  const preview = await run(...args);
  expect(preview.code).toBe(3);
  expect(preview.stderr).toContain(`--ack workspaceDirectories+:${dir}`);
  expect(existsSync(dir)).toBe(false);
  expect((await show()).revision).toBe(agent.revision);
  const dry = await run(...args, "--dry-run", "--json");
  expect(dry.code).toBe(0);
  expect(JSON.parse(dry.stdout)).toMatchObject({ written: false, dryRun: true });
  const wrong = await run(...args, "--ack", "workspaceDirectories+:/nope");
  expect(wrong.code).toBe(2);
  const done = await run(...args, "--ack", `workspaceDirectories+:${dir}`);
  expect(done.code).toBe(0);
  expect(existsSync(dir)).toBe(true);
  const after = await show();
  expect(after.revision).toBe(agent.revision + 1);
  expect(after.workspaceDirectories.map((d: { path: string }) => d.path)).toEqual(["", dir]);
});

test("remove is direct, set --home --access read_only is direct", async () => {
  const { dataDir, run, agent, show } = await setup();
  const dir = join(dataDir, "projects", "repo-b");
  const added = await run("agent", "workspace", "add", "--agent", agent.agentId, "--path", dir, "--access", "read_only",
    "--expected-revision", String(agent.revision), "--ack", `workspaceDirectories+:${dir}`);
  expect(added.code).toBe(0);
  const homeRo = await run("agent", "workspace", "set", "--agent", agent.agentId, "--home", "--access", "read_only",
    "--expected-revision", String(agent.revision + 1), "--json");
  expect(homeRo.code).toBe(0);
  expect((await show()).workspaceDirectories[0]).toMatchObject({ kind: "home", access: "read_only" });
  const removed = await run("agent", "workspace", "remove", "--agent", agent.agentId, "--path", dir,
    "--expected-revision", String(agent.revision + 2));
  expect(removed.code).toBe(0);
  expect((await show()).workspaceDirectories.length).toBe(1);
  const widen = await run("agent", "workspace", "set", "--agent", agent.agentId, "--home", "--access", "read_write",
    "--expected-revision", String(agent.revision + 3));
  expect(widen.code).toBe(3);
  expect(widen.stderr).toContain("--ack workspaceDirectories~:home");
});

test("routine workspace-write needs --ack workspaceWrite", async () => {
  const { run, agent } = await setup();
  const added = await run("routine", "add", "--name", "R", "--agent", agent.agentId, "--message", "hi", "--every-seconds", "3600", "--json");
  expect(added.code).toBe(0);
  const routine = JSON.parse(added.stdout) as { routineId: string; revision: number; workspaceWrite: boolean };
  expect(routine.workspaceWrite).toBe(false);
  const args = ["routine", "update", "--routine", routine.routineId, "--expected-revision", String(routine.revision), "--workspace-write", "true"];
  const preview = await run(...args);
  expect(preview.code).toBe(3);
  expect(preview.stderr).toContain("定时任务将获得 Agent 工作目录写权限");
  expect(JSON.parse((await run("routine", "show", "--routine", routine.routineId, "--json")).stdout).workspaceWrite).toBe(false);
  const done = await run(...args, "--ack", "workspaceWrite", "--json");
  expect(done.code).toBe(0);
  expect(JSON.parse(done.stdout).workspaceWrite).toBe(true);
  const created = await run("routine", "add", "--name", "R2", "--agent", agent.agentId, "--message", "hi", "--every-seconds", "3600", "--workspace-write", "true");
  expect(created.code).toBe(3);
});

test("config set --workspace-write-without-sandbox needs its ack; disabling is direct", async () => {
  const { run } = await setup();
  const preview = await run("config", "set", "--workspace-write-without-sandbox", "true");
  expect(preview.code).toBe(3);
  expect(preview.stderr).toContain("可访问该账号能访问的一切");
  expect(JSON.parse((await run("config", "show", "--json")).stdout).workspaceWriteWithoutSandbox).toBe(false);
  const on = await run("config", "set", "--workspace-write-without-sandbox", "true", "--ack", "workspace-write-without-sandbox", "--json");
  expect(on.code).toBe(0);
  const shown = JSON.parse((await run("config", "show", "--json")).stdout);
  expect(shown.workspaceWriteWithoutSandbox).toBe(true);
  expect(shown.workspaceSandbox).toBeDefined();
  const off = await run("config", "set", "--workspace-write-without-sandbox", "false", "--json");
  expect(off.code).toBe(0);
  expect(JSON.parse(off.stdout).workspaceWriteWithoutSandbox).toBe(false);
});

test("agent update --workspace-dirs replaces the list under the same ack rule", async () => {
  const { dataDir, run, agent } = await setup();
  const dir = join(dataDir, "projects", "repo-c");
  const args = ["agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision),
    "--workspace-dirs", JSON.stringify([{ path: dir, access: "read_only" }])];
  expect((await run(...args)).code).toBe(3);
  expect((await run(...args, "--ack", `workspaceDirectories+:${dir}`)).code).toBe(0);
});
