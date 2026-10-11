import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { workspaceSandboxState, workspaceWriteDecision } from "../src/workspaces/write-isolation.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function paths() {
  const root = mkdtempSync(join(tmpdir(), "vox-write-isolation-"));
  roots.push(root);
  return resolvePaths(root, {});
}

test("sandbox state follows the worker markers", () => {
  expect(workspaceSandboxState({ VOXLOOM_ACCOUNT_WORKER: "1", VOXLOOM_ACCOUNT_SANDBOX_ACTIVE: "1" })).toBe("active");
  expect(workspaceSandboxState({ VOXLOOM_ACCOUNT_SANDBOX_ACTIVE: "1" })).toBe("active");
  expect(workspaceSandboxState({ VOXLOOM_ACCOUNT_WORKER: "1" })).toBe("off");
  // Operator CLI / serve root with the switch on: its account workers run sandboxed.
  expect(workspaceSandboxState({ VOXLOOM_ACCOUNT_SANDBOX: "1" })).toBe("active");
  expect(workspaceSandboxState({ VOXLOOM_ACCOUNT_WORKER: "1", VOXLOOM_ACCOUNT_SANDBOX: "1" })).toBe("off");
  expect(["available", "unavailable"]).toContain(workspaceSandboxState({}));
});

test("an active sandbox allows writes without the override", () => {
  const decision = workspaceWriteDecision(paths(), { VOXLOOM_ACCOUNT_WORKER: "1", VOXLOOM_ACCOUNT_SANDBOX_ACTIVE: "1" });
  expect(decision).toMatchObject({ allowed: true, sandbox: "active", override: false });
  expect(decision.reason).toContain("沙箱已启用");
});

test("without a sandbox writes need the account-level confirmation", () => {
  const p = paths();
  const denied = workspaceWriteDecision(p, { VOXLOOM_ACCOUNT_WORKER: "1" });
  expect(denied).toMatchObject({ allowed: false, sandbox: "off", override: false });
  expect(denied.reason).toContain("只读");
  writeSettings(p, { workspaceWriteWithoutSandbox: true });
  const confirmed = workspaceWriteDecision(p, { VOXLOOM_ACCOUNT_WORKER: "1" });
  expect(confirmed).toMatchObject({ allowed: true, sandbox: "off", override: true });
  expect(confirmed.reason).toContain("已确认无沙箱写入");
  writeSettings(p, { workspaceWriteWithoutSandbox: false });
  expect(workspaceWriteDecision(p, {}).allowed).toBe(false);
});
