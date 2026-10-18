import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withFeatures } from "../src/config/features.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import type { AgentWorkspaceDirectory } from "../src/domain.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const scratch: string[] = [];
const savedActive = process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE;
afterEach(() => {
  if (savedActive === undefined) delete process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE;
  else process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE = savedActive;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup(options: { allowWrite: boolean; directories?: AgentWorkspaceDirectory[]; bound?: boolean }) {
  delete process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE;
  const fixture = makeDispatchFixture();
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-agent-ws-"));
  scratch.push(dataDir);
  const paths = resolvePaths(dataDir);
  mkdirSync(paths.root, { recursive: true });
  writeSettings(paths, { workspaceWriteWithoutSandbox: options.allowWrite });
  const installed = fixture.bind("group-a", "Builder", "Build", {
    ...(options.bound === true ? { codingWorkspace: true } : {}),
  });
  if (options.directories !== undefined) {
    const current = fixture.registry.getAgent(installed.agentId)!;
    fixture.registry.updateAgent(installed.agentId, current.revision, { workspaceDirectories: options.directories });
  }
  return { fixture, paths, agentId: installed.agentId };
}

async function run(context: ReturnType<typeof setup>) {
  context.fixture.acceptMention("group-a", "event-a", "do the thing");
  await new Dispatcher({ ...context.fixture.dependencies, paths: context.paths }).tick(1_000);
  expect(context.fixture.runtime.calls).toHaveLength(1);
  return context.fixture.runtime.calls[0]!;
}

const home = (context: ReturnType<typeof setup>) => join(context.paths.agentHomesDir, context.agentId);

test("unbound coding conversation writes into the auto-created agent home when allowed", async () => {
  const context = setup({ allowWrite: true });
  const call = await run(context);
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.repositoryRoot).toBe(realpathSync(home(context)));
  expect(existsSync(home(context))).toBe(true);
  expect(call.repositories).toEqual([
    { repositoryId: "agent-home", rootPath: realpathSync(home(context)), accessMode: "controlled_write" },
  ]);
  expect(call.instructions.join("\n")).toContain("默认工作目录");
  expect(call.instructions.join("\n")).toContain("授权");
});

test("a sandbox-active environment also allows the write", async () => {
  const context = setup({ allowWrite: false });
  process.env.VOXLOOM_ACCOUNT_SANDBOX_ACTIVE = "1";
  const call = await run(context);
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
});

test("without a write decision the run is read-only over the same root", async () => {
  const context = setup({ allowWrite: false });
  const call = await run(context);
  expect(call.requestedCapabilities).toEqual(["read"]);
  expect(call.repositoryRoot).toBe(realpathSync(home(context)));
  expect(call.repositories?.every((repository) => repository.accessMode === "read_only")).toBe(true);
});

test("a default extra directory becomes the root and is created", async () => {
  const extra = join(mkdtempSync(join(tmpdir(), "voxloom-agent-extra-")), "projects", "x");
  scratch.push(join(extra, "..", ".."));
  const context = setup({
    allowWrite: true,
    directories: [
      { kind: "home", path: "", access: "read_write", isDefault: false },
      { kind: "path", path: extra, access: "read_write", isDefault: true },
    ],
  });
  const call = await run(context);
  expect(call.repositoryRoot).toBe(realpathSync(extra));
  expect(existsSync(extra)).toBe(true);
  expect(call.repositories).toHaveLength(2);
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
});

test("mixed access modes are preserved", async () => {
  const extra = join(mkdtempSync(join(tmpdir(), "voxloom-agent-extra-")), "ro");
  scratch.push(join(extra, ".."));
  const context = setup({
    allowWrite: true,
    directories: [
      { kind: "home", path: "", access: "read_only", isDefault: true },
      { kind: "path", path: extra, access: "read_write", isDefault: false },
    ],
  });
  const call = await run(context);
  expect(call.repositories?.map((repository) => repository.accessMode)).toEqual(["read_only", "controlled_write"]);
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
});

test("a bound coding workspace keeps its existing behaviour", async () => {
  const context = setup({ allowWrite: true, bound: true });
  const call = await run(context);
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.repositoryRoot).toBeDefined();
  expect(call.repositoryRoot).not.toContain("agent-homes");
  expect(call.repositories).toBeUndefined();
  expect(existsSync(home(context))).toBe(false);
});

test("an Agent whose directories are all read-only gets ['read'] and traces workspace {dirs, write:false}", async () => {
  const context = setup({ allowWrite: true, directories: [{ kind: "home", path: "", access: "read_only", isDefault: true }] });
  const call = await run(context);
  expect(call.requestedCapabilities).toEqual(["read"]);
  expect(call.repositories?.every((repository) => repository.accessMode === "read_only")).toBe(true);
});

test("a read_write directory is what yields ['read','write'], with the coding-pipeline feature off too (no intake call)", async () => {
  const context = setup({ allowWrite: true });
  const call = await withFeatures(["ops"], () => run(context));
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.repositoryRoot).toBe(realpathSync(home(context)));
  expect(context.fixture.runtime.intakeCalls).toHaveLength(0);
});

test("a coding-task intake decision without bound repositories still runs inline against the agent home", async () => {
  const context = setup({ allowWrite: true });
  // The model routes a "clone and read" request as a repository task; with no
  // binding the router must not refuse ("还没有绑定可用的代码工作区") but answer
  // inline, because the conversation run carries the Agent workspace scope.
  context.fixture.runtime.intentPreview = { ...context.fixture.runtime.intentPreview, selectedCapability: "coding", requiresWrite: true };
  const call = await run(context);
  expect(call.requestedCapabilities).toEqual(["read", "write"]);
  expect(call.repositoryRoot).toBe(realpathSync(home(context)));
  const intake = context.fixture.runtime.intakeCalls.at(-1)!;
  expect(intake.codingWorkspace).toEqual({ available: true, displayName: "Agent 默认工作目录" });
});

test("isolation.localExecution=disabled forces ['read'] even with a read_write directory", async () => {
  const context = setup({ allowWrite: true });
  context.fixture.acceptMention("group-a", "event-a", "do the thing");
  await new Dispatcher({ ...context.fixture.dependencies, paths: context.paths, localExecutionDisabled: true }).tick(1_000);
  expect(context.fixture.runtime.calls).toHaveLength(1);
  expect(context.fixture.runtime.calls[0]!.requestedCapabilities).toEqual(["read"]);
});
