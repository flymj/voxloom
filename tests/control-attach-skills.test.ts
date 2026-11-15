// V3 part D: listing the owner's library skills and attaching them to an Agent as a confirm-tier call, end to end on a real tenant.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { AdminService } from "../src/admin/admin-service.ts";
import { AgentApiHttp } from "../src/agents/api/http.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { ControlPrincipal } from "../src/control/catalog.ts";
import type { TenantToolClient } from "../src/control/tenant-client.ts";
import { executeTenantTool } from "../src/control/tenant-tools.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const OWNER = "alice";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const skillSource = (name: string, body = "body") => {
  const dir = join(tmp("attach-src-"), name);
  mkdirSync(dir);
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`);
  return dir;
};

function fixture() {
  const root = tmp("attach-skills-");
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const admin = new AdminService({ registry, paths, ownerAccountId: OWNER, workspaces: new WorkspaceManager(paths.workspacesDir), credentials: CredentialStore.open(paths.credentialsFile) });
  const library = SkillLibrary.open(paths.root);
  const agent = admin.createAgent({ displayName: "Helper", modelId: "test:model", instructions: "Be brief." } as never);
  const deps = { admin, accounts: registry.accounts(), ownerAccountId: OWNER, provisionsRoot: root };
  const principal: ControlPrincipal = { userId: OWNER, displayName: "Alice", preset: "management", channel: "app" };
  const ref = `${OWNER}/${agent.agentId}`;
  const call = (name: string, args: Record<string, unknown>, over: Partial<ControlPrincipal> = {}) => executeTenantTool(name, args, { ...principal, ...over }, deps);
  return { admin, library, agent, ref, call, root, deps };
}
type Fixture = ReturnType<typeof fixture>;
const payload = (outcome: { payload: unknown }) => outcome.payload as Record<string, any>;
const names = (f: Fixture) => f.admin.agent(f.agent.agentId).skills.map(skill => skill.name);

describe("list_library_skills", () => {
  test("names, descriptions and levels only: no path, no digest of the files, and an empty library is an empty list", async () => {
    const f = fixture();
    expect(payload(await f.call("list_library_skills", {}))).toEqual({ skills: [] });
    f.library.install({ kind: "path", path: skillSource("pdf-reader") }, { actor: OWNER });
    f.library.install({ kind: "path", path: skillSource("notes") }, { actor: OWNER });
    const listed = payload(await f.call("list_library_skills", {}));
    expect(listed.skills.map((skill: { name: string }) => skill.name)).toEqual(["notes", "pdf-reader"]);
    for (const skill of listed.skills) expect(Object.keys(skill).sort()).toEqual(["description", "level", "name"]);
    expect(listed.skills[0].level).toMatch(/^(read|write|high)$/u);
    expect(JSON.stringify(listed)).not.toContain(f.root);
    expect(JSON.stringify(listed)).not.toContain("/tmp");
  });
});

describe("attach_agent_skills", () => {
  test("a call the owner has not approved only proposes: each skill is named with its access level, nothing is written, and a model cannot confirm it", async () => {
    const f = fixture();
    f.library.install({ kind: "path", path: skillSource("pdf-reader") }, { actor: OWNER });
    const level = f.library.list()[0]!.level;
    const args = { ref: f.ref, expectedRevision: 1, skills: ["pdf-reader"] };
    for (const attempt of [args, { ...args, acknowledged: ["skills+:pdf-reader"], ownerConfirmed: true }, { ...args, libraryDigests: { "pdf-reader": f.library.list()[0]!.digest } }]) {
      const held = await f.call("attach_agent_skills", attempt);
      expect(held.isError).toBe(true);
      expect(payload(held).code).toBe("confirmation_required");
      const proposal = payload(held).details.proposal;
      expect(proposal.tool).toBe("attach_agent_skills");
      expect(proposal.items).toHaveLength(1);
      expect(proposal.items[0].key).toBe("skills+:pdf-reader");
      expect(proposal.items[0].label).toBe("技能 pdf-reader");
      expect(proposal.items[0].after).toContain(level === "read" ? "只读" : level === "write" ? "可写" : "高风险");
      expect(proposal.args.libraryDigests["pdf-reader"]).toBe(f.library.list()[0]!.digest);
    }
    expect(names(f)).toEqual([]);
    expect(f.admin.agent(f.agent.agentId).revision).toBe(1);
  });

  test("approved (the parent's flag) it installs from the library, selects the skills and bumps the revision once; already attached skills stay and are not repeated", async () => {
    const f = fixture();
    f.library.install({ kind: "path", path: skillSource("pdf-reader") }, { actor: OWNER });
    f.library.install({ kind: "path", path: skillSource("notes") }, { actor: OWNER });
    const first = await f.call("attach_agent_skills", { ref: f.ref, expectedRevision: 1, skills: ["pdf-reader"] });
    const frozen = payload(first).details.proposal.args;
    const done = await f.call("attach_agent_skills", frozen, { ownerConfirmed: true });
    expect(done.isError).toBe(false);
    expect(payload(done)).toMatchObject({ attached: ["pdf-reader"], skills: ["pdf-reader"], revision: 2 });
    expect(names(f)).toEqual(["pdf-reader"]);
    const second = await f.call("attach_agent_skills", { ref: f.ref, expectedRevision: 2, skills: ["pdf-reader", "notes"] });
    expect(payload(second).details.proposal.items.map((item: { key: string }) => item.key)).toEqual(["skills+:notes"]);
    const again = await f.call("attach_agent_skills", { ref: f.ref, expectedRevision: 2, skills: ["pdf-reader"] });
    expect(payload(again)).toMatchObject({ unchanged: true, attached: [] });
    expect(f.admin.agent(f.agent.agentId).revision).toBe(2);
  });

  test("stale: an Agent that moved is a revision_conflict; a skill that changed after it was shown is skill_changed; unknown names are skill_not_found", async () => {
    const f = fixture();
    f.library.install({ kind: "path", path: skillSource("pdf-reader") }, { actor: OWNER });
    const frozen = payload(await f.call("attach_agent_skills", { ref: f.ref, expectedRevision: 1, skills: ["pdf-reader"] })).details.proposal.args;
    f.library.install({ kind: "path", path: skillSource("pdf-reader", "a different body") }, { actor: OWNER, force: true });
    const changed = await f.call("attach_agent_skills", frozen, { ownerConfirmed: true });
    expect([changed.isError, payload(changed).code]).toEqual([true, "skill_changed"]);
    expect(names(f)).toEqual([]);
    expect(payload(await f.call("attach_agent_skills", { ref: f.ref, expectedRevision: 1, skills: ["nope"] })).code).toBe("skill_not_found");
    f.admin.updateAgent(f.agent.agentId, 1, { displayName: "Moved" });
    expect(payload(await f.call("attach_agent_skills", { ref: f.ref, expectedRevision: 1, skills: ["pdf-reader"] })).code).toBe("revision_conflict");
    expect(payload(await f.call("attach_agent_skills", { ref: "other/x", expectedRevision: 1, skills: ["pdf-reader"] })).code).toBe("not_found");
  });
});

describe("through the service and the Agent API", () => {
  function wired() {
    const f = fixture();
    const tenant: TenantToolClient = { invoke: (principal, name, args) => executeTenantTool(name, args, principal, f.deps) };
    const service = new PersonalToolsService({ platformRoot: f.root, isUserEnabled: () => true, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) });
    cleanups.push(() => service.close());
    service.setAdmin({ tenant, context: principal => ({ principal, service, agents: { list: () => [], get: () => ({ revision: f.admin.agent(f.agent.agentId).revision }) }, ownedAgents: () => f.admin.listAgents() }) as never });
    const caller: ControlPrincipal = { userId: OWNER, displayName: "Alice", preset: "management" };
    const api = (preset: "management" | "usage" = "management") => new AgentApiHttp({ authenticate: () => ({ ...caller, preset }), service, context: () => ({ service, agents: { list: () => [], get: () => null } }) as never });
    return { f, service, caller, api };
  }

  test("pending -> approve puts the skills on the Agent; reject leaves it; a moved Agent makes the approval stale", async () => {
    const { f, service, caller } = wired();
    f.library.install({ kind: "path", path: skillSource("pdf-reader") }, { actor: OWNER });
    f.library.install({ kind: "path", path: skillSource("notes") }, { actor: OWNER });
    const pending = await service.submitChange(caller, "attach_agent_skills", { ref: f.ref, expectedRevision: 1, skills: ["pdf-reader", "notes"] });
    if (pending.kind !== "pending") throw new Error(`expected pending, got ${JSON.stringify(pending)}`);
    expect(pending.change).toMatchObject({ tool: "attach_agent_skills", tier: "confirm", state: "pending", undoable: false });
    expect(pending.change.items.map(item => item.label)).toEqual(["技能 pdf-reader", "技能 notes"]);
    expect(names(f)).toEqual([]);

    const rejected = await service.decideChange(OWNER, pending.change.changeId, "reject");
    expect(rejected.state).toBe("rejected");
    expect(names(f)).toEqual([]);

    const again = await service.submitChange(caller, "attach_agent_skills", { ref: f.ref, expectedRevision: 1, skills: ["pdf-reader", "notes"] });
    if (again.kind !== "pending") throw new Error("expected pending");
    const approved = await service.decideChange(OWNER, again.change.changeId, "approve");
    expect(approved).toMatchObject({ state: "applied", undoable: true });
    expect(names(f).sort()).toEqual(["notes", "pdf-reader"]);
    expect(f.admin.agent(f.agent.agentId).revision).toBe(2);

    const stale = await service.submitChange(caller, "attach_agent_skills", { ref: f.ref, expectedRevision: 2, skills: ["notes"] });
    // notes is attached already, so nothing is proposed; a new library skill at a moved revision is stale at approval time.
    expect(stale).toMatchObject({ kind: "applied", result: { unchanged: true } });
    f.library.install({ kind: "path", path: skillSource("third") }, { actor: OWNER });
    const third = await service.submitChange(caller, "attach_agent_skills", { ref: f.ref, expectedRevision: 2, skills: ["third"] });
    if (third.kind !== "pending") throw new Error("expected pending");
    f.admin.updateAgent(f.agent.agentId, 2, { displayName: "Moved" });
    expect(await service.decideChange(OWNER, third.change.changeId, "approve")).toMatchObject({ state: "stale" });
    expect(names(f)).not.toContain("third");
  });

  test("GET /skills lists the library for a management key only, with no path", async () => {
    const { f, api } = wired();
    f.library.install({ kind: "path", path: skillSource("pdf-reader") }, { actor: OWNER });
    const get = (client: AgentApiHttp) => client.handle(new Request("http://x/api/agent/v1/skills", { headers: { authorization: "Bearer t" } })) as Promise<Response>;
    const response = await get(api());
    expect(response.status).toBe(200);
    const body = await response.json() as { skills: Array<Record<string, unknown>> };
    expect(body.skills.map(skill => Object.keys(skill).sort())).toEqual([["description", "level", "name"]]);
    expect(JSON.stringify(body)).not.toContain(f.root);
    const usage = await get(api("usage"));
    expect([usage.status, (await usage.json() as { code: string }).code]).toEqual([403, "scope_required"]);
    const post = await (api().handle(new Request("http://x/api/agent/v1/skills", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })) as Promise<Response>);
    expect(post.status).toBe(405);
  });
});
