import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths } from "../src/config/paths.ts";
import {
  AgentSkillManagerService,
  type AgentSkillSourceResolver,
  type HostSkillManagementContext,
} from "../src/skills/agent-skill-manager.ts";
import { AgentSkillStore } from "../src/skills/agent-skill-store.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  delete process.env.VOXLOOM_ACCOUNT_WORKER;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function packageAt(root: string, name: string, body = "Use this workflow."): string {
  const source = join(root, name);
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`);
  return source;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-agent-skill-manager-"));
  // Local Skill sources are only accepted inside the data root (the account projects directory, an Agent's home or its skill-sources).
  const sources = join(root, "projects", "skill-fixtures");
  mkdirSync(sources, { recursive: true });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => rmSync(sources, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  let registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Builder", modelId: "fixture:model" });
  const context: HostSkillManagementContext = {
    subject_id: agent.agentId,
    subject_revision: agent.revision,
    session_id: "session-1",
    run_id: "run-1",
    call_id: "call-1",
    signal: new AbortController().signal,
  };
  const replaceRegistry = () => {
    registry.close();
    registry = Registry.open(paths.registryDb);
    return registry;
  };
  return { root, sources, paths, get registry() { return registry; }, agent, context, replaceRegistry };
}

function resolverFor(path: string, calls: string[], cleanupCalls: string[] = []): AgentSkillSourceResolver {
  return {
    async resolve(input) {
      calls.push(`${input.source}:${input.subdirectory ?? ""}:${input.ref ?? ""}`);
      return {
        path,
        provenance: { kind: "local", source: input.source },
        cleanup: () => { cleanupCalls.push(input.source); },
      };
    },
  };
}

describe("AgentSkillManagerService", () => {
  test.each(["voxloom-self-management", "voxloom-product-guide", "voxloom-connected-accounts", "voxloom-coding-delivery"])("refuses reserved builtin %s without changing the Agent revision or selection", async name => {
    const f = fixture();
    const source = packageAt(f.sources, "release-notes");
    const reserved = packageAt(f.sources, name);
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: {
        async resolve(input) {
          return { path: input.source === "reserved" ? reserved : source, provenance: { kind: "local", source: input.source } };
        },
      },
    });
    await manager.invoke({ ...f.context, call_id: "valid-install" }, "install", { source: "valid", enable: true });
    const before = f.registry.getAgent(f.agent.agentId)!;
    await expect(manager.invoke({ ...f.context, call_id: "reserved-install" }, "install", { source: "reserved", enable: true }))
      .rejects.toThrow(/reserved builtin/i);
    await expect(manager.invoke({ ...f.context, call_id: "reserved-enable" }, "enable", {
      names: ["release-notes", name], expected_revision: before.revision,
    })).rejects.toThrow(/reserved builtin/i);
    expect(f.registry.getAgent(f.agent.agentId)).toEqual(before);
    expect(new AgentSkillStore(f.root).list(f.agent.agentId).map(skill => skill.name)).toEqual(["release-notes"]);
  });

  test("reports the bound Agent's real managed directories and installs without changing this Run", async () => {
    const f = fixture();
    const source = packageAt(f.sources, "release-notes");
    const resolverCalls: string[] = [], cleanupCalls: string[] = [];
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: resolverFor(source, resolverCalls, cleanupCalls),
    });

    const info = await manager.invoke({ ...f.context, call_id: "info-call" }, "info", {});
    const canonicalRoot = realpathSync(f.root);
    expect(info).toMatchObject({
      schema_version: "voxloom.host-skills.v1",
      subject_id: f.agent.agentId,
      execution_revision: 1,
      current_revision: 1,
      directories: {
        skills_dir: join(canonicalRoot, "agents", f.agent.agentId, "skills"),
        snapshots_dir: join(canonicalRoot, "agents", f.agent.agentId, "skill-snapshots"),
        sources_dir: join(canonicalRoot, "agents", f.agent.agentId, "skill-sources"),
      },
      run_selected: [],
      latest_selected: [],
      activation: { current_run_frozen: true, install: "installed_unselected", enable: "future_run" },
    });
    expect(info.instructions).toEqual(expect.arrayContaining([
      expect.stringContaining("SKILL.md"),
      expect.stringContaining("future Run"),
    ]));

    const installed = await manager.invoke({ ...f.context, call_id: "install-call" }, "install", { source: "local-package" });
    expect(installed).toMatchObject({
      enabled: false,
      current_revision: 1,
      effective: "installed_unselected",
      installed: { name: "release-notes", selection: { state: "unselected" } },
    });
    expect(resolverCalls).toEqual(["local-package::"]);
    expect(cleanupCalls).toEqual(["local-package"]);
    expect(f.registry.getAgent(f.agent.agentId)?.skills).toEqual([]);
    const listed = await manager.invoke({ ...f.context, call_id: "call-2" }, "list", {});
    expect(listed).toMatchObject({
      current_revision: 1,
      run_selected: [],
      latest_selected: [],
      skills: [{ name: "release-notes", selection: { state: "unselected" } }],
    });
    expect(JSON.stringify(listed)).not.toContain(source);
  });

  test("enables a complete selection with revision CAS and durably replays after Registry reopen", async () => {
    const f = fixture();
    const source = packageAt(f.sources, "release-notes");
    const secondSource = packageAt(f.sources, "incident-review");
    const resolverCalls: string[] = [];
    let manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: {
        async resolve(input) {
          resolverCalls.push(input.source);
          return {
            path: input.source === "second-source" ? secondSource : source,
            provenance: { kind: "local", source: input.source },
          };
        },
      },
    });
    const installContext = { ...f.context, call_id: "install-call" };
    const firstInstall = await manager.invoke(installContext, "install", { source: "source", enable: true });
    expect(firstInstall).toMatchObject({
      enabled: true,
      current_revision: 2,
      effective: "future_run",
      installed: { name: "release-notes", selection: { state: "selected_current" } },
    });
    expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({
      revision: 2,
      skills: [{ name: "release-notes", digest: (firstInstall.installed as { digest: string }).digest }],
    });
    const secondInstall = await manager.invoke(
      { ...f.context, call_id: "second-install-call" },
      "install",
      { source: "second-source", enable: true },
    );
    expect(secondInstall).toMatchObject({ enabled: true, current_revision: 3 });
    expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({
      revision: 3,
      skills: [
        { name: "release-notes" },
        { name: "incident-review" },
      ],
    });

    const reopened = f.replaceRegistry();
    manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: reopened,
      sourceResolver: { resolve: async () => { throw new Error("resolver must not run during replay"); } },
    });
    expect(await manager.invoke(installContext, "install", { source: "source", enable: true }))
      .toEqual(firstInstall);
    expect(reopened.getAgent(f.agent.agentId)?.revision).toBe(3);
    await expect(manager.invoke(installContext, "install", { source: "changed", enable: true }))
      .rejects.toThrow(/idempotency|request.*differs/i);

    const sameBoundRun = { ...f.context, call_id: "latest-list" };
    expect(await manager.invoke(sameBoundRun, "list", {})).toMatchObject({
      execution_revision: 1,
      current_revision: 3,
      run_selected: [],
      latest_selected: [{ name: "release-notes" }, { name: "incident-review" }],
    });
    const enabled = await manager.invoke({ ...sameBoundRun, call_id: "enable-call" }, "enable", {
      names: ["release-notes"], expected_revision: 3,
    });
    expect(enabled).toMatchObject({ agent_revision: 4, selected: [{ name: "release-notes" }], effective: "future_run" });
    const externallyChanged = reopened.updateAgent(f.agent.agentId, 4, { displayName: "Externally changed" });
    await expect(manager.invoke({ ...sameBoundRun, call_id: "stale-call" }, "enable", {
      names: ["release-notes", "incident-review"], expected_revision: 4,
    })).rejects.toThrow(/stale|revision/i);
    expect(reopened.getAgent(f.agent.agentId)).toMatchObject({
      revision: externallyChanged.revision,
      displayName: "Externally changed",
      skills: [{ name: "release-notes" }],
    });
  });

  test("accepts a trusted temporary Git export in an account worker and cleans it after staging", async () => {
    const f = fixture();
    const exported = packageAt(f.sources, "git-skill");
    const cleanupCalls: string[] = [];
    process.env.VOXLOOM_ACCOUNT_WORKER = "1";
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: {
        async resolve() {
          return {
            path: exported,
            provenance: {
              kind: "git",
              source: "https://skills.example/git-skill.git",
              commit: "a".repeat(40),
            },
            cleanup: () => { cleanupCalls.push(exported); },
          };
        },
      },
    });
    const installed = await manager.invoke(f.context, "install", {
      source: "https://skills.example/git-skill.git",
    });
    expect(installed).toMatchObject({
      installed: { name: "git-skill" },
      provenance: { kind: "git", commit: "a".repeat(40) },
    });
    expect(cleanupCalls).toEqual([exported]);
  });

  test("recovers a prepared receipt after the Agent revision changed but receipt completion did not persist", async () => {
    const f = fixture();
    const source = packageAt(f.sources, "recoverable-skill");
    const context = { ...f.context, call_id: "recoverable-call" };
    const originalComplete = f.registry.completeAgentSkillOperation.bind(f.registry);
    let interruptOnce = true;
    f.registry.completeAgentSkillOperation = input => {
      if (interruptOnce) {
        interruptOnce = false;
        throw new Error("simulated receipt interruption");
      }
      return originalComplete(input);
    };
    let manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: resolverFor(source, []),
    });
    await expect(manager.invoke(context, "install", { source: "recoverable", enable: true }))
      .rejects.toThrow("simulated receipt interruption");
    expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({
      revision: 2,
      skills: [{ name: "recoverable-skill" }],
    });
    expect(f.registry.getAgentSkillOperation(f.agent.agentId, context.run_id, context.call_id)?.status)
      .toBe("prepared");

    f.registry.completeAgentSkillOperation = originalComplete;
    const reopened = f.replaceRegistry();
    manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: reopened,
      sourceResolver: { resolve: async () => { throw new Error("resolver must not run during recovery"); } },
    });
    const recovered = await manager.invoke(context, "install", { source: "recoverable", enable: true });
    expect(recovered).toMatchObject({ enabled: true, current_revision: 2 });
    expect(reopened.getAgent(f.agent.agentId)?.revision).toBe(2);
    expect(reopened.getAgentSkillOperation(f.agent.agentId, context.run_id, context.call_id)?.status)
      .toBe("completed");
  });

  test("a prepared force-install retry cannot overwrite a newer installed digest", async () => {
    const f = fixture();
    const prior = packageAt(join(f.sources, "prior"), "shared-skill", "prior bytes");
    const interrupted = packageAt(join(f.sources, "interrupted"), "shared-skill", "interrupted bytes");
    const newer = packageAt(join(f.sources, "newer"), "shared-skill", "newer bytes");
    const sources = new Map([
      ["prior", prior],
      ["interrupted", interrupted],
      ["newer", newer],
    ]);
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: {
        async resolve(input) {
          return {
            path: sources.get(input.source)!,
            provenance: { kind: "local", source: input.source },
          };
        },
      },
    });
    await manager.invoke({ ...f.context, call_id: "prior-call" }, "install", { source: "prior" });
    const originalComplete = f.registry.completeAgentSkillOperation.bind(f.registry);
    let interruptOnce = true;
    f.registry.completeAgentSkillOperation = input => {
      if (input.callId === "interrupted-call" && interruptOnce) {
        interruptOnce = false;
        throw new Error("simulated receipt interruption");
      }
      return originalComplete(input);
    };
    const interruptedContext = { ...f.context, call_id: "interrupted-call" };
    await expect(manager.invoke(interruptedContext, "install", { source: "interrupted", force: true }))
      .rejects.toThrow("simulated receipt interruption");
    f.registry.completeAgentSkillOperation = originalComplete;
    const newerResult = await manager.invoke(
      { ...f.context, call_id: "newer-call" },
      "install",
      { source: "newer", force: true },
    );
    const newerDigest = (newerResult.installed as { digest: string }).digest;

    await expect(manager.invoke(interruptedContext, "install", { source: "interrupted", force: true }))
      .rejects.toThrow(/changed since.*prepared|newer.*install/i);
    expect(new AgentSkillStore(f.paths.root).list(f.agent.agentId)[0]?.digest).toBe(newerDigest);
  });

  test("does not resume a prepared mutation after the bound Agent is disabled", async () => {
    const f = fixture();
    const source = packageAt(f.sources, "paused-skill");
    const controller = new AbortController();
    const context = { ...f.context, call_id: "paused-call", signal: controller.signal };
    const originalBegin = f.registry.beginAgentSkillOperation.bind(f.registry);
    f.registry.beginAgentSkillOperation = input => {
      const receipt = originalBegin(input);
      controller.abort(new Error("pause before effect"));
      return receipt;
    };
    let manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: resolverFor(source, []),
    });
    await expect(manager.invoke(context, "install", { source: "paused" }))
      .rejects.toThrow("pause before effect");
    expect(f.registry.getAgentSkillOperation(f.agent.agentId, context.run_id, context.call_id)?.status)
      .toBe("prepared");
    f.registry.beginAgentSkillOperation = originalBegin;
    f.registry.setAgentEnabled(f.agent.agentId, false, 1);
    manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: { resolve: async () => { throw new Error("resolver must not run during recovery"); } },
    });
    await expect(manager.invoke({ ...context, signal: new AbortController().signal }, "install", { source: "paused" }))
      .rejects.toThrow(/disabled/i);
    expect(f.registry.getAgentSkillOperation(f.agent.agentId, context.run_id, context.call_id)?.status)
      .toBe("failed");
  });

  test("does not overwrite an unrelated Agent edit racing an install-and-enable call", async () => {
    const f = fixture();
    const source = packageAt(f.sources, "racing-skill");
    const originalBegin = f.registry.beginAgentSkillOperation.bind(f.registry);
    let raceOnce = true;
    f.registry.beginAgentSkillOperation = input => {
      const receipt = originalBegin(input);
      if (raceOnce && input.operation === "install") {
        raceOnce = false;
        f.registry.updateAgent(f.agent.agentId, 1, { displayName: "External edit" });
      }
      return receipt;
    };
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: resolverFor(source, []),
    });
    await expect(manager.invoke(f.context, "install", { source: "racing", enable: true }))
      .rejects.toThrow(/installed, but enablement failed.*stale|installed, but enablement failed.*revision/i);
    expect(f.registry.getAgent(f.agent.agentId)).toMatchObject({
      revision: 2,
      displayName: "External edit",
      skills: [],
    });
    expect(f.registry.getAgentSkillOperation(f.agent.agentId, f.context.run_id, f.context.call_id)?.status)
      .toBe("failed");
  });

  test("never accepts another Agent's private state as an install source", async () => {
    const f = fixture();
    const other = f.registry.createAgent({ displayName: "Other", modelId: "fixture:model" });
    const foreign = packageAt(join(f.root, "agents", other.agentId, "skill-sources"), "private-skill");
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: resolverFor(foreign, []),
    });
    await expect(manager.invoke(f.context, "install", { source: "foreign" }))
      .rejects.toThrow(/private|source|authorized/i);
    expect(f.registry.getAgent(f.agent.agentId)?.skills).toEqual([]);
  });

  test("requires an enabled local Agent and an existing historical bound revision", async () => {
    const f = fixture();
    const source = packageAt(f.sources, "release-notes");
    const manager = new AgentSkillManagerService({
      paths: f.paths,
      registry: f.registry,
      sourceResolver: resolverFor(source, []),
    });
    await expect(manager.invoke({ ...f.context, subject_revision: 999 }, "list", {}))
      .rejects.toThrow(/revision/i);
    f.registry.setAgentEnabled(f.agent.agentId, false, 1);
    await expect(manager.invoke({ ...f.context, call_id: "disabled-call" }, "list", {}))
      .rejects.toThrow(/disabled/i);
  });
});

test("rebind while resolving a Skill source cannot install with the old session's authority", async () => {
  const f = fixture();
  f.registry.createConnection({connectionId:"c",displayName:"C",clientId:"c",robotCode:"c",secretRef:"fixture",secretGeneration:1});
  f.registry.discover({provider:"dingtalk",connectionId:"c",conversationId:"g",conversationKind:"group",displayName:"G",seenAt:1});
  const installation=f.registry.bindGroup("c","g",f.agent.agentId,null);
  f.registry.recordRuntimeSession({sessionScopeId:`${installation.installationId}:foreground:alice`,runtimeSessionId:f.context.session_id,
    createdInstructionRevision:1,repositoryId:"repo",repositoryRootDigest:"root",requestedCapabilitiesDigest:"read",generation:1,createdAt:1,updatedAt:1,boundEpoch:1,invalidatedAt:null});
  const source=packageAt(f.sources,"stale-source");
  const manager=new AgentSkillManagerService({paths:f.paths,registry:f.registry,sourceResolver:{async resolve() {
    const unbound=f.registry.unbindInstallation(installation.installationId,installation.revision);
    f.registry.bindGroup("c","g",f.agent.agentId,unbound.revision);
    return {path:source,provenance:{kind:"local",source}};
  }}});
  await expect(manager.invoke(f.context,"install",{source})).rejects.toThrow("stale");
  expect(new AgentSkillStore(f.root).list(f.agent.agentId)).toHaveLength(0);
});
