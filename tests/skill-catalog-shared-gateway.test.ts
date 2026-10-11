import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { readSettings, writeSettings } from "../src/config/settings.ts";
import { Registry } from "../src/storage/registry.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "vox-shared-gateway-")));
  cleanups.push(() => removeAccountTestRoot(base));
  const paths = resolvePaths(join(base, "platform"), {});
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const accounts = registry.accounts(), invitation = accounts.createInvitation({ maxUses: 2 });
  const sessions = await Promise.all(["alice", "bobby"].map(username => accounts.register({ invitationCode: invitation.code, username, password: "Gateway-password-123" })));
  const tenants = sessions.map(session => {
    const layout = prepareAccountTenant(paths, session.user.userId), store = Registry.open(layout.paths.registryDb);
    const agent = store.createAgent({ displayName: "Fixture", modelId: "fixture:model" }); store.close();
    return { session, layout, agent };
  });
  const shared = join(base, "approved-skills"), denied = join(base, "unapproved-skills"), nested = join(shared, "team");
  for (const path of [shared, denied, nested]) mkdirSync(path, { recursive: true });
  mkdirSync(join(nested, "research"));
  writeFileSync(join(nested, "research", "SKILL.md"), "---\nname: research\ndescription: Shared research\n---\nFixture.\n");
  writeSettings(paths, { knowloomMcpUrl: "https://private-platform.invalid" });
  const host = await startAdminConsole({ paths, hostname: "127.0.0.1", port: 0, token: "platform-gateway-test-token", runtimeConfig: async () => ({}) });
  cleanups.push(host.stop);
  const call = async (tenant: typeof tenants[number], path: string, method = "GET", body?: unknown) => {
    const response = await fetch(`${host.origin}/api/admin/v1${path}`, { method, headers: {
      cookie: `voxloom_session=${tenant.session.sessionToken}`, "x-voxloom-account-id": tenant.session.user.userId,
      origin: host.origin, "content-type": "application/json",
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const operator = async (skillRoots: unknown[]) => {
    const response = await fetch(`${host.origin}/api/admin/v1/settings`, { method: "PATCH", headers: { authorization: "Bearer platform-gateway-test-token", origin: host.origin, "content-type": "application/json" }, body: JSON.stringify({ skillRoots }) });
    return { status: response.status, body: await response.json() as any };
  };
  return { base, paths, tenants, shared, denied, nested, call, operator };
}

test("operator roots automatically reach already-running gateway workers and revoke scan/apply while participants cannot configure paths", async () => {
  const f = await fixture();
  for (const tenant of f.tenants) {
    const initial = await f.call(tenant, "/settings");
    expect(initial.status).toBe(200); expect(initial.body.skillRoots).toEqual([]);
  }
  const sharedRoots = [{ id: "approved", label: "Approved", path: f.shared }];
  expect((await f.operator(sharedRoots)).status).toBe(200);
  let digest = "";
  for (const tenant of f.tenants) {
    const read = await f.call(tenant, "/settings");
    expect(read.body.skillRoots).toEqual([]); expect(read.body.sharedSkillRoots).toEqual(sharedRoots);
    expect(JSON.stringify(read.body)).not.toContain("private-platform.invalid");
    expect(readSettings(tenant.layout.paths).skillRoots).toEqual([]);
    const listed = await f.call(tenant, `/agents/${tenant.agent.agentId}/skill-sources`);
    expect(listed.status).toBe(200);
    expect(listed.body.roots).toContainEqual(expect.objectContaining({ id: "shared-approved", label: "Approved", source: "configured", status: "ready" }));
    const scan = await f.call(tenant, `/agents/${tenant.agent.agentId}/skill-sources/scan?rootId=shared-approved&path=`);
    expect(scan.status).toBe(200);
    const skill = scan.body.entries.find((entry: any) => entry.status === "valid" && entry.name === "research");
    expect(skill).toBeDefined(); digest = skill.digest;
    const applied = await f.call(tenant, `/agents/${tenant.agent.agentId}/skills/apply`, "POST", {
      expectedRevision: tenant.agent.revision, retained: [], sources: [{ rootId: "shared-approved", relativePath: "team/research", digest }],
    });
    expect(applied.status).toBe(200); expect(applied.body.skills).toEqual([{ name: "research", digest }]);
    const own = join(tenant.layout.root, "projects", "own"); mkdirSync(own);
    for (const path of [f.shared, f.nested, own, f.denied, f.tenants.find(other => other !== tenant)!.layout.root]) {
      const rejected = await f.call(tenant, "/settings", "PATCH", { skillRoots: [{ id: "bad", label: "Bad", path }] });
      expect(rejected.status).toBe(403); expect(rejected.body.code).toBe("operator_required");
      expect(readSettings(tenant.layout.paths).skillRoots).toEqual([]);
    }
    expect((await f.call(tenant, "/settings", "PATCH", { skillRoots: [] })).status).toBe(403);
    const escaped = await f.call(tenant, `/agents/${tenant.agent.agentId}/skill-sources/scan?rootId=shared-approved&path=..`);
    expect(escaped.status).toBe(400);
    expect((await f.call(tenant, `/agents/${tenant.agent.agentId}/skill-sources/scan?rootId=cfg-unapproved&path=`)).status).toBe(403);
  }
  expect((await f.operator([])).status).toBe(200);
  for (const tenant of f.tenants) {
    const revoked = await f.call(tenant, `/agents/${tenant.agent.agentId}/skill-sources/scan?rootId=shared-approved&path=`);
    expect(revoked.status).toBe(403); expect(revoked.body.code).toBe("source_denied");
    const applied = await f.call(tenant, `/agents/${tenant.agent.agentId}/skills/apply`, "POST", {
      expectedRevision: tenant.agent.revision + 1, retained: [], sources: [{ rootId: "shared-approved", relativePath: "team/research", digest }],
    });
    expect(applied.status).toBe(403); expect(applied.body.code).toBe("source_denied");
    const read = await f.call(tenant, "/settings"); expect(read.body.sharedSkillRoots).toEqual([]);
    expect(readFileSync(join(tenant.layout.root, "settings.json"), "utf8")).not.toContain("private-platform.invalid");
  }
}, 30_000);
