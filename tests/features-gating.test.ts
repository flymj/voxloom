import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { AdminFeatureDisabledError, AdminService } from "../src/admin/admin-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { ChannelRouter } from "../src/channels/router.ts";
import { ChannelSupervisor } from "../src/channels/supervisor.ts";
import type { ChannelHealth } from "../src/channels/contracts.ts";
import { runCli } from "../src/cli.ts";
import { FEATURE_DISABLED_MESSAGE, withFeatures } from "../src/config/features.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { ChannelConnection } from "../src/domain.ts";
import { buildRemoteDelegateRoster } from "../src/qca/delegate-roster.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";
import { resolveAdmissionTeam } from "../src/accounts/personal-tools/team-admission.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { PublicPathPolicy } from "../src/presentation/public-path-policy.ts";

const roots: string[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
});

function root(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-features-gating-")));
  roots.push(dir);
  return dir;
}

function fixture() {
  const dir = root();
  const paths = resolvePaths(dir);
  const registry = Registry.open(paths.registryDb);
  const service = new AdminService({ registry, workspaces: new WorkspaceManager(paths.workspacesDir), credentials: CredentialStore.open(paths.credentialsFile) });
  return { dir, paths, registry, service };
}

const qca = { displayName: "Q", kind: "qca" as const, qcaAgentId: "agent_x", qcaEnvironmentId: "env_x", modelId: "qca:remote" };

describe("channel adapters", () => {
  test("the supervisor never connects a disabled provider and marks it provider_disabled", async () => {
    const { registry } = fixture();
    const connection = registry.createConnection({ connectionId: "p1", provider: "pzone", displayName: "p1", clientId: "http://127.0.0.1:8140", robotCode: "p1", secretRef: "pzone/p1", secretGeneration: 1 });
    const connected: string[] = [];
    const readiness: Record<string, ChannelHealth> = {};
    const channels = { async connect(c: ChannelConnection) { connected.push(c.connectionId); }, async disconnect() {}, health: () => ({ state: "ready", detail: "", updatedAt: 1 }) as ChannelHealth };
    const supervisor = new ChannelSupervisor({ registry, channels, readiness });
    await withFeatures([], () => supervisor.reconcile());
    expect(connected).toEqual([]);
    expect(readiness["p1"]).toMatchObject({ state: "degraded", detail: "provider_disabled" });
    expect(registry.getConnection("p1")).toMatchObject({ healthState: "degraded", healthDetail: "provider_disabled", enabled: connection.enabled });
    await withFeatures(["channel:pzone"], () => supervisor.reconcile());
    expect(connected).toEqual(["p1"]);
  });

  test("a router built without a provider refuses its connections", async () => {
    const stub = { connect: async () => {}, disconnect: async () => {}, health: () => ({ state: "ready", detail: "", updatedAt: 1 }) } as never;
    const router = new ChannelRouter({ dingtalk: stub, workbench: stub });
    await expect(router.connect({ connectionId: "f", provider: "feishu" } as ChannelConnection)).rejects.toThrow("provider_disabled");
  });
});

describe("Agents", () => {
  test("create rejects qca, a2a, pzone access and a2a publication with feature_disabled when off", () => {
    const { service } = fixture();
    withFeatures([], () => {
      expect(() => service.createAgent(qca)).toThrow(AdminFeatureDisabledError);
      expect(() => service.createAgent({ displayName: "A", kind: "a2a", modelId: "a2a:remote", a2aCardUrl: "https://a.example/card" })).toThrow(AdminFeatureDisabledError);
      expect(() => service.createAgent({ displayName: "P", modelId: "m:x", pzoneAccess: "public" })).toThrow(AdminFeatureDisabledError);
      expect(() => service.createAgent({ displayName: "L", modelId: "m:x", a2aPublished: true })).toThrow(AdminFeatureDisabledError);
      expect(service.createAgent({ displayName: "plain", modelId: "m:x" }).kind).toBe("local");
    });
  });

  test("update rejects newly enabling a hidden feature but still lets an existing row be edited and cleared", () => {
    const { service, registry } = fixture();
    const local = service.createAgent({ displayName: "L", modelId: "m:x" });
    const open = withFeatures(["channel:pzone"], () => service.createAgent({ displayName: "O", modelId: "m:x", pzoneAccess: "registered" }));
    const remote = withFeatures(["qca"], () => service.createAgent(qca));
    withFeatures([], () => {
      expect(() => service.updateAgent(local.agentId, local.revision, { pzoneAccess: "public" })).toThrow(AdminFeatureDisabledError);
      expect(() => service.updateAgent(local.agentId, local.revision, { a2aPublished: true })).toThrow(AdminFeatureDisabledError);
      expect(registry.getAgent(remote.agentId)?.kind).toBe("qca"); // stored rows still load
      const renamed = service.updateAgent(open.agentId, open.revision, { displayName: "renamed", pzoneAccess: "registered" });
      expect(renamed.displayName).toBe("renamed");
      expect(service.updateAgent(open.agentId, renamed.revision, { pzoneAccess: "off" }).pzoneAccess).toBe("off");
      expect(service.updateAgent(remote.agentId, remote.revision, { displayName: "r2", kind: "qca" }).displayName).toBe("r2");
    });
  });

  test("an existing qca Agent is not offered as a delegate when qca is off", () => {
    const { registry, service } = fixture();
    withFeatures(["qca"], () => service.createAgent(qca));
    const policy = new PublicPathPolicy({ roots: [] } as never);
    withFeatures(["qca"], () => expect(buildRemoteDelegateRoster(registry, policy)).toHaveLength(1));
    withFeatures([], () => expect(buildRemoteDelegateRoster(registry, policy)).toEqual([]));
  });

  test("team admission is skipped when teams are off, an explicit team is refused", () => {
    const deps = { teamsOfFresh: () => { throw new Error("must not read"); }, coordinatedEnabledTeams: () => { throw new Error("must not read"); }, usableAgents: () => [] };
    withFeatures([], () => {
      expect(resolveAdmissionTeam(deps, "u", { ownerAccountId: "u", agentId: "a" }, undefined)).toBeNull();
      expect(() => resolveAdmissionTeam(deps, "u", { ownerAccountId: "u", agentId: "a" }, { teamId: "t", revision: 1 })).toThrow(PersonalControlError);
    });
  });
});

describe("Console", () => {
  async function console() {
    const dir = root();
    const host = await startAdminConsole({ paths: resolvePaths(dir), port: 0, runtimeConfig: async () => ({ ok: true }) });
    cleanups.push(() => host.stop());
    const get = (path: string) => fetch(host.origin + path, { headers: { authorization: `Bearer ${host.token}`, origin: host.origin } });
    return { get };
  }

  test("the session payload lists the enabled features", async () => {
    const { get } = await console();
    await withFeatures(["ops", "teams"], async () => {
      expect(((await (await get("/api/admin/v1/session")).json()) as { features: string[] }).features).toEqual(["ops", "teams"]);
    });
    await withFeatures([], async () => {
      expect(((await (await get("/api/admin/v1/session")).json()) as { features: string[] }).features).toEqual([]);
    });
  });

  test("API surfaces of disabled features answer 404 feature_disabled, and work when enabled", async () => {
    const { get } = await console();
    await withFeatures([], async () => {
      for (const path of ["/api/admin/v1/teams", "/api/admin/v1/routines", "/api/admin/v1/announcements/targets", "/api/admin/v1/qca/catalog", "/api/admin/v1/ops/targets"]) {
        const response = await get(path);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ code: "feature_disabled", message: FEATURE_DISABLED_MESSAGE });
      }
    });
    await withFeatures(["teams", "routines"], async () => {
      expect((await get("/api/admin/v1/teams")).status).toBe(200);
      expect((await get("/api/admin/v1/routines")).status).toBe(200);
    });
  });

  test("creating a qca Agent over HTTP is a 400 feature_disabled", async () => {
    const dir = root();
    const host = await startAdminConsole({ paths: resolvePaths(dir), port: 0, runtimeConfig: async () => ({ ok: true }) });
    cleanups.push(() => host.stop());
    await withFeatures([], async () => {
      const response = await fetch(host.origin + "/api/admin/v1/agents", {
        method: "POST",
        headers: { authorization: `Bearer ${host.token}`, origin: host.origin, "content-type": "application/json" },
        body: JSON.stringify(qca),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "feature_disabled" });
    });
  });
});

describe("CLI", () => {
  test("gated commands print the disabled message and exit 2 when their feature is off", async () => {
    const dir = root();
    await withFeatures([], async () => {
      for (const argv of [["routine", "list"], ["job", "list"], ["lease", "list"], ["node", "list"], ["workspace-pool", "list"], ["tick"], ["announcement", "list"], ["my", "team", "list"],
        ["integrations", "set", "--qca-endpoint", "https://qca.example"], ["channel", "add", "--name", "x", "--provider", "feishu"]]) {
        const result = await runCli(["--data-dir", dir, ...argv]);
        expect({ argv, code: result.code, stderr: result.stderr }).toEqual({ argv, code: 2, stderr: FEATURE_DISABLED_MESSAGE });
      }
    });
  });

  test("the same commands pass the gate when their feature is on", async () => {
    const dir = root();
    await withFeatures(["routines", "announcements"], async () => {
      expect((await runCli(["--data-dir", dir, "init"])).code).toBe(0);
      expect((await runCli(["--data-dir", dir, "routine", "list"])).stderr).not.toBe(FEATURE_DISABLED_MESSAGE);
      expect((await runCli(["--data-dir", dir, "announcement", "list"])).stderr).not.toBe(FEATURE_DISABLED_MESSAGE);
    });
  });

  test("version and doctor list the enabled features", async () => {
    const dir = root();
    await withFeatures(["a2a", "teams"], async () => {
      const version = await runCli(["--data-dir", dir, "version", "--json"]);
      expect(JSON.parse(version.stdout).features).toEqual(["a2a", "teams"]);
      expect((await runCli(["--data-dir", dir, "version"])).stdout).toContain("features: a2a, teams");
    });
    await withFeatures([], async () => {
      expect((await runCli(["--data-dir", dir, "version"])).stdout).toContain("features: none");
    });
  });
});

describe("coding-pipeline", () => {
  async function console() {
    const dir = root();
    const host = await startAdminConsole({ paths: resolvePaths(dir), port: 0, runtimeConfig: async () => ({ ok: true }) });
    cleanups.push(() => host.stop());
    const get = (path: string) => fetch(host.origin + path, { headers: { authorization: `Bearer ${host.token}`, origin: host.origin } });
    return { get };
  }

  test("its admin routes answer 404 feature_disabled when off; the retired coding-workspaces route is a plain 404", async () => {
    const { get } = await console();
    await withFeatures(["routines", "ops"], async () => {
      for (const path of ["/api/admin/v1/coding", "/api/admin/v1/nodes", "/api/admin/v1/workspace-pools", "/api/admin/v1/jobs", "/api/admin/v1/leases"]) {
        const response = await get(path);
        expect({ path, status: response.status }).toEqual({ path, status: 404 });
        expect(await response.json()).toMatchObject({ code: "feature_disabled", feature: "coding-pipeline", message: FEATURE_DISABLED_MESSAGE });
      }
    });
    await withFeatures(["coding-pipeline"], async () => {
      // R12: coding workspaces are no longer configuration, so no admin route is served for them with the feature on or off.
      const gone = await get("/api/admin/v1/coding-workspaces");
      expect(gone.status).toBe(404);
      expect(await gone.json()).not.toMatchObject({ code: "feature_disabled" });
      expect((await get("/api/admin/v1/tasks")).status).toBe(200);
    });
    await withFeatures(["routines", "ops"], async () => {
      // Not gated by the feature: the retired route is a plain 404, never feature_disabled.
      const gone = await get("/api/admin/v1/coding-workspaces");
      expect(gone.status).toBe(404);
      expect(await gone.json()).not.toMatchObject({ code: "feature_disabled" });
    });
  });

  test("the coding, node, workspace-pool, job and lease CLI groups exit 2 when off; coding-workspace no longer exists", async () => {
    const dir = root();
    await withFeatures(["routines", "ops", "teams"], async () => {
      for (const argv of [["coding", "list"], ["node", "list"], ["workspace-pool", "list"], ["job", "list"], ["lease", "list"]]) {
        const result = await runCli(["--data-dir", dir, ...argv]);
        expect({ argv, code: result.code, stderr: result.stderr }).toEqual({ argv, code: 2, stderr: FEATURE_DISABLED_MESSAGE });
      }
    });
    await withFeatures(["coding-pipeline"], async () => {
      expect((await runCli(["--data-dir", dir, "init"])).code).toBe(0);
      const retired = await runCli(["--data-dir", dir, "coding-workspace", "list"]);
      expect(retired.code).not.toBe(0);
      expect(retired.stderr).not.toBe(FEATURE_DISABLED_MESSAGE);
      // job / lease / node / workspace-pool also belong to routines.
      expect((await runCli(["--data-dir", dir, "node", "list"])).stderr).toBe(FEATURE_DISABLED_MESSAGE);
    });
    await withFeatures(["coding-pipeline", "routines"], async () => {
      for (const argv of [["node", "list"], ["workspace-pool", "list"], ["job", "list"], ["lease", "list"]]) {
        expect((await runCli(["--data-dir", dir, ...argv])).stderr).not.toBe(FEATURE_DISABLED_MESSAGE);
      }
    });
  });

  test("AppHost starts no coding task scheduler, runner or executor router without the feature", async () => {
    const paths = resolvePaths(root(), { VOXLOOM_CODING_EXECUTOR: "runtime" });
    const { AppHost } = await import("../src/app.ts");
    const off = await withFeatures([], () => AppHost.start(paths, { workbench: { hostname: "127.0.0.1", port: 0 } }));
    try {
      expect(off.codingPipelineStarted).toBe(false);
      expect(off.readiness.codingExecutor.status).toBe("unused");
    } finally {
      await off.close();
    }
    const on = await withFeatures(["coding-pipeline"], () => AppHost.start(resolvePaths(root(), { VOXLOOM_CODING_EXECUTOR: "runtime" }), { workbench: { hostname: "127.0.0.1", port: 0 } }));
    try {
      expect(on.codingPipelineStarted).toBe(true);
    } finally {
      await on.close();
    }
  });
});

describe("group-memory", () => {
  async function console() {
    const dir = root();
    const host = await startAdminConsole({ paths: resolvePaths(dir), port: 0, runtimeConfig: async () => ({ ok: true }) });
    cleanups.push(() => host.stop());
    const call = (method: string, path: string, body?: unknown) => fetch(host.origin + path, {
      method, headers: { authorization: `Bearer ${host.token}`, origin: host.origin, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { call };
  }

  test("is a registered feature that the default build leaves off", async () => {
    const { FEATURES, MAIN_LINE, parseFeatures } = await import("../src/config/features.ts");
    expect(FEATURES).toContain("group-memory");
    expect(MAIN_LINE).not.toContain("group-memory");
    expect(parseFeatures("group-memory")).toEqual(["group-memory"]);
  });

  test("its admin routes (candidates, Dream journal) answer 404 feature_disabled when off and pass the gate when on", async () => {
    const { call } = await console();
    const routes: Array<[string, string]> = [
      ["PATCH", "/api/admin/v1/installations/i1/knowledge/candidates/c1"],
      ["POST", "/api/admin/v1/installations/i1/knowledge/candidates/c1/confirm"],
      ["POST", "/api/admin/v1/installations/i1/knowledge/candidates/c1/reject"],
      ["GET", "/api/admin/v1/installations/i1/dream-journal"],
    ];
    await withFeatures(["routines", "ops", "teams"], async () => {
      for (const [method, path] of routes) {
        const response = await call(method, path, method === "GET" ? undefined : { expectedRevision: 1 });
        expect({ path, status: response.status }).toEqual({ path, status: 404 });
        expect(await response.json()).toMatchObject({ code: "feature_disabled", feature: "group-memory", message: FEATURE_DISABLED_MESSAGE });
      }
    });
    await withFeatures(["group-memory"], async () => {
      for (const [method, path] of routes) {
        const response = await call(method, path, method === "GET" ? undefined : { expectedRevision: 1 });
        expect(await response.json()).not.toMatchObject({ code: "feature_disabled" });
      }
    });
  });

  test("knowledge candidate|forget|forget-report|digest|member-setting|action and conversation memory-steward|memory-prompts exit 2 when off; KB commands are not gated", async () => {
    const dir = root();
    await withFeatures([], async () => {
      for (const argv of [
        ["knowledge", "candidate", "list", "--installation", "i"], ["knowledge", "forget", "--installation", "i", "--subject", "a"], ["knowledge", "forget-report", "--installation", "i"],
        ["knowledge", "digest", "list", "--installation", "i"], ["knowledge", "member-setting", "--installation", "i", "--actor", "a", "--reply-language", "zh"],
        ["knowledge", "action", "list", "--installation", "i"], ["conversation", "memory-steward", "list", "--installation", "i"], ["conversation", "memory-prompts", "--installation", "i"],
      ]) {
        const result = await runCli(["--data-dir", dir, ...argv]);
        expect({ argv, code: result.code, stderr: result.stderr }).toEqual({ argv, code: 2, stderr: FEATURE_DISABLED_MESSAGE });
      }
      expect((await runCli(["--data-dir", dir, "init"])).code).toBe(0);
      for (const argv of [["knowledge", "list"], ["knowledge", "source", "list"]]) {
        expect((await runCli(["--data-dir", dir, ...argv])).stderr).not.toBe(FEATURE_DISABLED_MESSAGE);
      }
    });
    await withFeatures(["group-memory"], async () => {
      expect((await runCli(["--data-dir", dir, "knowledge", "candidate", "list", "--installation", "i"])).stderr).not.toBe(FEATURE_DISABLED_MESSAGE);
    });
  });

  test("AppHost starts no Dream scheduler (and with it no digest or memory lifecycle tick) without the feature", async () => {
    const { AppHost } = await import("../src/app.ts");
    const off = await withFeatures([], () => AppHost.start(resolvePaths(root()), { workbench: { hostname: "127.0.0.1", port: 0 } }));
    try { expect(off.groupMemoryStarted).toBe(false); } finally { await off.close(); }
    const on = await withFeatures(["group-memory"], () => AppHost.start(resolvePaths(root()), { workbench: { hostname: "127.0.0.1", port: 0 } }));
    try { expect(on.groupMemoryStarted).toBe(true); } finally { await on.close(); }
  });
});
