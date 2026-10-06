import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderChannelAccess, renderLocalExecution, renderTaskMode, runChannelAccess, runLocalExecution, runTaskMode, RESTART_NOTE } from "../src/accounts/personal-tools/channel-access-cli.ts";
import { TaskModeApprovals } from "../src/accounts/personal-tools/task-mode-approvals.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings } from "../src/config/settings.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const setup = () => { const r = mkdtempSync(join(tmpdir(), "access-cli-")); roots.push(r); return resolvePaths(r, {}); };
const U = "22222222-2222-4222-8222-222222222222";

test("channel-access: default allowlist; set writes only the setting, shows gate state and the restart note", () => {
  const paths = setup();
  expect(runChannelAccess({ paths, action: "show" })).toMatchObject({ mode: "allowlist", gates: null, restartRequired: false });
  const set = runChannelAccess({ paths, action: "set", mode: "bound_users" });
  expect(readSettings(paths).channelTaskAccess).toBe("bound_users");
  expect(readSettings(paths).localExecution).toBe("allowed");
  expect(set.gates).toMatchObject({ localExecution: "allowed", pool: { reason: null, entries: [] }, approvals: { count: 0, reason: null } });
  const text = renderChannelAccess(set);
  expect(text).toContain("bound_users");
  expect(text).toContain("local_execution_enabled");
  expect(text).toContain(RESTART_NOTE);
  expect(renderChannelAccess(runChannelAccess({ paths, action: "show" }))).not.toContain(RESTART_NOTE);
  expect(() => runChannelAccess({ paths, action: "set", mode: "everyone" })).toThrow("--mode");
  runChannelAccess({ paths, action: "set", mode: "allowlist" });
  expect(readSettings(paths).channelTaskAccess).toBe("allowlist");
});

test("local-execution: set writes the setting; the text warns about restart and what disabled turns off", () => {
  const paths = setup();
  expect(runLocalExecution({ paths, action: "show" })).toEqual({ localExecution: "allowed", restartRequired: false });
  const report = runLocalExecution({ paths, action: "set", mode: "disabled" });
  expect(readSettings(paths).localExecution).toBe("disabled");
  const text = renderLocalExecution(report);
  expect(text).toContain("重启");
  expect(text).toContain("编码任务");
  expect(text).toContain("带写权限的对话");
  expect(() => runLocalExecution({ paths, action: "set", mode: "off" })).toThrow("--mode");
});

test("task-mode: list/revoke effects and argument refusals; approve needs an existing registry", () => {
  const paths = setup();
  expect(renderTaskMode(runTaskMode({ paths, action: "list" }))).toContain("没有任务模式批准");
  new TaskModeApprovals(paths.root).approve({ hostAccountId: U, installationId: "i1", agentId: "a", agentRevision: 2 });
  const listed = runTaskMode({ paths, action: "list" });
  expect(listed).toMatchObject({ approvals: [{ hostAccountId: U, installationId: "i1", agentRevision: 2 }] });
  expect(renderTaskMode(listed)).toContain("revision=2");
  expect(() => runTaskMode({ paths, action: "revoke", account: "nope", installation: "i1" })).toThrow("--account");
  expect(() => runTaskMode({ paths, action: "approve", account: U, installation: "i1" })).toThrow("account registry not found");
  expect(runTaskMode({ paths, action: "revoke", account: U, installation: "i1" })).toMatchObject({ removed: true });
  expect(renderTaskMode(runTaskMode({ paths, action: "revoke", account: U, installation: "i1" }))).toContain("没有找到");
});

test("task-mode approve against a REAL tenant registry: pins the current Agent revision, prints name/revision/digest, list and revoke; refuses missing, disabled and conversation-mode installations", () => {
  const paths = setup();
  const T = "33333333-3333-4333-8333-333333333333";
  const dir = join(paths.root, "users", T);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "registry.sqlite");
  const instructions = "Tenant instructions for the digest.";
  const registry = Registry.open(file);
  registry.createConnection({ provider: "dingtalk", connectionId: "tc1", displayName: "DingTalk", clientId: "app-tenant", robotCode: "robot", secretRef: "dingtalk/tc1", secretGeneration: 1 });
  const created = registry.createAgent({ displayName: "Tenant Helper", modelId: "fixture.model", instructions });
  const agent = registry.updateAgent(created.agentId, created.revision, { instructions });
  const bind = (id: string) => {
    registry.discover({ provider: "dingtalk", connectionId: "tc1", conversationId: id, conversationKind: "group", displayName: id, seenAt: 1 });
    return registry.bindGroup("tc1", id, agent.agentId, null, {});
  };
  const task = bind("g-task"); registry.setInstallationTaskMode(task.installationId, "private_task", task.revision);
  const off = bind("g-off"); registry.setInstallationTaskMode(off.installationId, "private_task", off.revision);
  const conv = bind("g-conv");
  registry.close();
  const raw = new Database(file); raw.query("UPDATE installations SET enabled=0 WHERE installation_id=?").run(off.installationId); raw.close();

  const report = runTaskMode({ paths, action: "approve", account: T, installation: task.installationId });
  expect(report).toMatchObject({ action: "approve", hostAccountId: T, installationId: task.installationId, agentId: agent.agentId, agentRevision: agent.revision, displayName: "Tenant Helper", instructionsSha256: createHash("sha256").update(instructions).digest("hex").slice(0, 12) });
  const text = renderTaskMode(report);
  expect(text).toContain("Tenant Helper");
  expect(text).toContain(String(agent.revision));
  expect(text).toContain(createHash("sha256").update(instructions).digest("hex").slice(0, 12));
  expect(runTaskMode({ paths, action: "list" })).toMatchObject({ approvals: [{ hostAccountId: T, installationId: task.installationId, agentId: agent.agentId, agentRevision: agent.revision }] });
  expect(new TaskModeApprovals(paths.root).isApproved({ hostAccountId: T, installationId: task.installationId, agentId: agent.agentId, agentRevision: agent.revision })).toBe(true);

  expect(() => runTaskMode({ paths, action: "approve", account: T, installation: "missing" })).toThrow("installation not found");
  expect(() => runTaskMode({ paths, action: "approve", account: T, installation: off.installationId })).toThrow("not enabled");
  expect(() => runTaskMode({ paths, action: "approve", account: T, installation: conv.installationId })).toThrow("private_task");
  expect(runTaskMode({ paths, action: "list" })).toMatchObject({ approvals: [{ installationId: task.installationId }] });

  expect(runTaskMode({ paths, action: "revoke", account: T, installation: task.installationId })).toMatchObject({ removed: true });
  expect(new TaskModeApprovals(paths.root).list()).toEqual([]);
});
