// K5: skill library HTTP (operator on the root console, cookie users through the proxy into their worker) and
// "an uploaded skill is loaded by the next run".
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { createSkillLibraryHandler } from "../src/skills/skill-library-http.ts";
import { Registry } from "../src/storage/registry.ts";
import { buildTarGz, buildZip, SKILL_MD } from "./helpers/archive-builders.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });

function handlers() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "skill-library-http-")));
  cleanups.push(() => removeBuiltinFixture(root));
  const paths = resolvePaths(root);
  for (const id of [ALICE, BOB]) mkdirSync(join(root, "users", id), { recursive: true });
  const rootHandler = createSkillLibraryHandler({ kind: "root", paths, accountExists: id => id === ALICE || id === BOB });
  const workerHandler = (id: string) => createSkillLibraryHandler({ kind: "worker", root: join(root, "users", id), accountId: id });
  return { root, paths, rootHandler, workerHandler };
}
const url = (path = "") => "http://console.test/api/admin/v1/skill-library" + path;
const post = (handler: (r: Request) => Promise<Response | null>, query: string, form: FormData) =>
  handler(new Request(url("/upload" + query), { method: "POST", body: form }));
const file = (name: string, text: string | Uint8Array) => new File([text as never], name);
const formOf = (entries: Array<[string, string | File]>) => { const f = new FormData(); for (const [k, v] of entries) f.append(k, v); return f; };

test("operator uploads a zip, a tgz, a folder (files + paths) and a bare SKILL.md into the chosen owner's library", async () => {
  const h = handlers();
  const owner = `?owner=account:${ALICE}`;
  const zip = await post(h.rootHandler, `${owner}`, formOf([["archive", file("z.zip", buildZip([{ name: "zskill/SKILL.md", data: SKILL_MD("zskill") }]))]]));
  expect(zip!.status).toBe(201);
  expect((await zip!.json() as any).entry).toMatchObject({ name: "zskill", source: "upload:z.zip" });
  const tgz = await post(h.rootHandler, `${owner}`, formOf([["archive", file("t.tar.gz", buildTarGz([{ name: "SKILL.md", data: SKILL_MD("tskill") }]))]]));
  expect(tgz!.status).toBe(201);
  const folder = await post(h.rootHandler, `${owner}`, formOf([
    ["files", file("SKILL.md", SKILL_MD("fskill"))], ["paths", "fskill/SKILL.md"],
    ["files", file("notes.md", "n")], ["paths", "fskill/refs/notes.md"],
  ]));
  expect(folder!.status).toBe(201);
  expect((await folder!.json() as any).entry).toMatchObject({ name: "fskill", source: "upload:folder:fskill" });
  const md = await post(h.rootHandler, `${owner}`, formOf([["skill_md", file("SKILL.md", SKILL_MD("mskill"))]]));
  expect(md!.status).toBe(201);

  const list = await (await h.rootHandler(new Request(url(owner)))!)!.json() as any;
  expect(list.owner).toBe(`account:${ALICE}`);
  expect(list.entries.map((e: any) => e.name).sort()).toEqual(["fskill", "mskill", "tskill", "zskill"]);
  expect(list.audit).toHaveLength(4);
  expect(list.audit[0]).toMatchObject({ action: "install", actor: "operator" });
  // The platform library and the other account are untouched; staging is cleaned.
  expect((await (await h.rootHandler(new Request(url("?owner=platform")))!)!.json() as any).entries).toEqual([]);
  expect(readdirSync(join(h.root, "users", ALICE, "skill-library", ".staging"))).toEqual([]);
});

test("same name needs force; stable error codes for invalid, bad paths, bad multipart and unknown owners", async () => {
  const h = handlers();
  const upload = (query = "", name = "dup") => post(h.rootHandler, query, formOf([["skill_md", file("SKILL.md", SKILL_MD(name))]]));
  expect((await upload())!.status).toBe(201);
  const exists = await upload();
  expect(exists!.status).toBe(409);
  expect((await exists!.json() as any).code).toBe("skill_exists");
  expect((await upload("?force=true"))!.status).toBe(201);
  expect((await upload("?force=false"))!.status).toBe(409);

  const invalid = await post(h.rootHandler, "", formOf([["skill_md", file("SKILL.md", "no frontmatter")]]));
  expect([invalid!.status, (await invalid!.json() as any).code]).toEqual([400, "skill_invalid"]);
  const badArchive = await post(h.rootHandler, "", formOf([["archive", file("x.zip", "not a zip")]]));
  expect([badArchive!.status, (await badArchive!.json() as any).code]).toEqual([400, "skill_archive_invalid"]);
  const wrongExt = await post(h.rootHandler, "", formOf([["archive", file("x.rar", "x")]]));
  expect((await wrongExt!.json() as any).code).toBe("skill_archive_invalid");
  for (const path of ["../evil/SKILL.md", "/abs/SKILL.md", "a//b", "a\\b"]) {
    const bad = await post(h.rootHandler, "", formOf([["files", file("SKILL.md", SKILL_MD("evil"))], ["paths", path]]));
    expect([bad!.status, (await bad!.json() as any).code]).toEqual([400, "upload_invalid"]);
  }
  expect((await post(h.rootHandler, "", formOf([]))!)!.status).toBe(400);
  expect((await post(h.rootHandler, "", formOf([["archive", file("a.zip", "x")], ["skill_md", file("SKILL.md", "x")]]))!)!.status).toBe(400);
  const json = await h.rootHandler(new Request(url("/upload"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  expect([json!.status, (await json!.json() as any).code]).toEqual([415, "multipart_required"]);
  const big = await h.rootHandler(new Request(url("/upload"), { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(70 * 1024 * 1024) }, body: "x" }));
  expect([big!.status, (await big!.json() as any).code]).toEqual([413, "payload_too_large"]);
  expect((await h.rootHandler(new Request(url("?owner=account:nobody")))!)!.status).toBe(404);
  expect((await h.rootHandler(new Request(url("?owner=bogus")))!)!.status).toBe(400);

  const removed = await h.rootHandler(new Request(url("/dup"), { method: "DELETE" }));
  expect(removed!.status).toBe(200);
  const gone = await h.rootHandler(new Request(url("/dup"), { method: "DELETE" }));
  expect([gone!.status, (await gone!.json() as any).code]).toEqual([404, "skill_not_found"]);
  expect(await h.rootHandler(new Request("http://console.test/api/admin/v1/other"))).toBeNull();
});

test("a worker only manages its own account's library; another owner is refused with 403", async () => {
  const h = handlers();
  const alice = h.workerHandler(ALICE);
  const own = await post(alice, "", formOf([["skill_md", file("SKILL.md", SKILL_MD("mine"))]]));
  expect(own!.status).toBe(201);
  expect(existsSync(join(h.root, "users", ALICE, "skill-library", "skills", "mine"))).toBe(true);
  expect((await (await alice(new Request(url(`?owner=account:${ALICE}`)))!)!.json() as any).entries.map((e: any) => e.name)).toEqual(["mine"]);
  expect((await (await alice(new Request(url()))!)!.json() as any).audit[0].actor).toBe(`account:${ALICE}`);
  for (const owner of [`account:${BOB}`, "platform"]) {
    const denied = await alice(new Request(url(`?owner=${owner}`)));
    expect([denied!.status, (await denied!.json() as any).code]).toEqual([403, "owner_forbidden"]);
    expect((await post(alice, `?owner=${owner}`, formOf([["skill_md", file("SKILL.md", SKILL_MD("x"))]]))!)!.status).toBe(403);
    expect((await alice(new Request(url(`/mine?owner=${owner}`), { method: "DELETE" }))!)!.status).toBe(403);
  }
  expect(existsSync(join(h.root, "users", BOB, "skill-library"))).toBe(false);
});

async function consoles() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "voxloom-skill-library-console-"));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(join(root, "platform"));
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const accounts = registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 2 });
  const leaves = new Map<string, { origin: string; token: string }>();
  const sessions = [];
  for (const username of ["alice", "bobby"]) {
    const session = await accounts.register({ invitationCode: invitation.code, username, password: "Account-password-123" });
    sessions.push(session);
    const leafPaths = resolvePaths(join(paths.root, "users", session.user.userId));
    mkdirSync(leafPaths.root, { recursive: true });
    writeFileSync(join(leafPaths.root, "settings.json"), JSON.stringify({ schemaVersion: 1, knowloomMcpUrl: "" }));
    const store = Registry.open(leafPaths.registryDb);
    cleanups.push(() => store.close());
    const previous = process.env.VOXLOOM_ACCOUNT_ID;
    process.env.VOXLOOM_ACCOUNT_ID = session.user.userId;
    const leaf = await startAdminConsole({
      paths: leafPaths, port: 0, accountWorker: true, token: `private-${username}-token`,
      qcaReadiness: async () => ({ kind: "qca", status: "unused", endpointConfigured: false, tokenConfigured: false, agents: [], environments: [], issues: [] }),
      runtimeConfig: async () => ({ ok: true }),
    });
    if (previous === undefined) delete process.env.VOXLOOM_ACCOUNT_ID; else process.env.VOXLOOM_ACCOUNT_ID = previous;
    cleanups.push(() => leaf.stop());
    leaves.set(session.user.userId, { origin: leaf.origin, token: leaf.token });
  }
  const pool = { ensure: async (id: string) => leaves.get(id)!, reconcile: async () => {}, close: async () => {} };
  const parent = await startAdminConsole({ paths, port: 0, accountWorkers: pool, token: "platform-console-token" });
  cleanups.push(() => parent.stop());
  return { parent, paths, alice: sessions[0]!, bob: sessions[1]! };
}

test("through the real consoles: cookie users upload into their own worker library, the operator picks any owner", async () => {
  const c = await consoles();
  const cookie = (s: typeof c.alice, path: string, init: RequestInit = {}) => fetch(c.parent.origin + "/api/admin/v1/skill-library" + path, {
    ...init, headers: { cookie: `voxloom_session=${s.sessionToken}`, "x-voxloom-account-id": s.user.userId, origin: c.parent.origin, ...(init.headers as Record<string, string> ?? {}) },
  });
  const up = await cookie(c.alice, "/upload", { method: "POST", body: formOf([["archive", file("z.zip", buildZip([{ name: "zskill/SKILL.md", data: SKILL_MD("zskill") }]))]]) });
  expect([up.status, (await up.json() as any).entry?.name]).toEqual([201, "zskill"]);
  expect(existsSync(join(c.paths.root, "users", c.alice.user.userId, "skill-library", "skills", "zskill"))).toBe(true);
  const dup = await cookie(c.alice, "/upload", { method: "POST", body: formOf([["archive", file("z.zip", buildZip([{ name: "zskill/SKILL.md", data: SKILL_MD("zskill") }]))]]) });
  expect([dup.status, (await dup.json() as any).code]).toEqual([409, "skill_exists"]);
  const listed = await (await cookie(c.alice, "")).json() as any;
  expect(listed.entries.map((e: any) => e.name)).toEqual(["zskill"]);
  // Another owner is refused for a cookie user; Bob sees nothing of Alice's.
  expect((await cookie(c.alice, `?owner=account:${c.bob.user.userId}`)).status).toBe(403);
  expect(((await (await cookie(c.bob, "")).json()) as any).entries).toEqual([]);
  // A foreign Origin is rejected before anything is proxied.
  const forged = await cookie(c.alice, "/upload", { method: "POST", headers: { origin: "https://evil.example" }, body: formOf([["skill_md", file("SKILL.md", SKILL_MD("evil"))]]) });
  expect(forged.status).toBe(403);
  const del = await cookie(c.alice, "/zskill", { method: "DELETE", headers: { "content-type": "application/json" }, body: "{}" });
  expect(del.status).toBe(200);
  // Operator on the root console with the bearer token.
  const op = (path: string, init: RequestInit = {}) => fetch(c.parent.origin + "/api/admin/v1/skill-library" + path, {
    ...init, headers: { authorization: "Bearer platform-console-token", origin: c.parent.origin, ...(init.headers as Record<string, string> ?? {}) },
  });
  const platform = await op("/upload", { method: "POST", body: formOf([["skill_md", file("SKILL.md", SKILL_MD("plat"))]]) });
  expect(platform.status).toBe(201);
  const forAlice = await op(`/upload?owner=account:${c.alice.user.userId}`, { method: "POST", body: formOf([["skill_md", file("SKILL.md", SKILL_MD("for-alice"))]]) });
  expect(forAlice.status).toBe(201);
  expect(((await (await cookie(c.alice, "")).json()) as any).entries.map((e: any) => e.name)).toEqual(["for-alice"]);
  expect(((await (await op("?owner=platform")).json()) as any).entries.map((e: any) => e.name)).toEqual(["plat"]);
  // Ordinary routes keep the small JSON body cap.
  const huge = await op("/x", { method: "DELETE", headers: { "content-type": "application/json" }, body: "x".repeat(200 * 1024) });
  expect(huge.status).toBe(413);
});

test("an uploaded skill is loaded: the owner's next personal run has it in its skill scope", async () => {
  const h = handlers();
  writeProvisionsRoot(h.root, { schemaVersion: 1, revision: 1, channels: [], providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  const registry = Registry.open(h.paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief." });
  const runs: Array<Record<string, any>> = [];
  const service = new PersonalToolsService({
    platformRoot: h.root, isUserEnabled: () => true, skillSharing: { grants: null, bindingEpoch: () => null },
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: {
      paths: h.paths, loadAgent: (_p, ref) => registry.getAgent(ref.agentId),
      inProcessForTests: { runtime: async () => ({
        run: async (input: Record<string, any>) => { runs.push(input); return { runtimeRunId: `rt-${runs.length}`, runtimeSessionId: "s", status: "completed", resultText: "ok" }; },
        runStatus: async () => ({ status: "completed" }), cancelCodingTask: async () => {},
      }) as never },
    },
  });
  cleanups.push(() => service.close());
  const ref = { ownerAccountId: ALICE, agentId: agent.agentId, revision: agent.revision };
  const names = (run: Record<string, any>) => run.extraSkillScope?.refs.map((r: { name: string }) => r.name).sort();
  const wait = async (count: number) => { for (let i = 0; i < 400 && runs.length < count; i++) await Bun.sleep(10); expect(runs.length).toBe(count); };

  await service.createTask(ALICE, { agent: ref, input: "go", idempotencyKey: randomUUID() });
  await wait(1);
  expect(names(runs[0]!)).toBeUndefined();

  const uploaded = await post(h.workerHandler(ALICE), "", formOf([["files", file("SKILL.md", SKILL_MD("fresh-skill"))], ["paths", "fresh-skill/SKILL.md"]]));
  expect(uploaded!.status).toBe(201);
  await service.createTask(ALICE, { agent: ref, input: "again", idempotencyKey: randomUUID() });
  await wait(2);
  expect(names(runs[1]!)).toEqual(["fresh-skill"]);
  expect(runs[1]!.extraSkillScope.refs[0]).toMatchObject({ origin: "account_library" });
});

test("PUT /skill-library/:name/access: raising is free, lowering needs the acknowledgement (409 first), the listing and audit show it", async () => {
  const h = handlers();
  const handler = h.workerHandler(ALICE);
  const put = async (name: string, body: unknown) => {
    const response = (await handler(new Request(url(`/${name}/access`), { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })))!;
    return { status: response.status, body: await response.json() as any };
  };
  const upload = (await post(handler, "", formOf([["skill_md", file("SKILL.md", `---\nname: lvl\ndescription: levels\nvoxloom-access: write\n---\nbody\n`)]])))!;
  expect(upload.status).toBe(201);
  expect(((await upload.json()) as any).entry).toMatchObject({ name: "lvl", level: "write", access: { declared: "write", override: null, effective: "write" } });

  const refused = await put("lvl", { override: "read" });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: "confirmation_required", message: "你确认此 Skill 不会写文件、执行命令或对外发送", details: { required: ["skill_level:lvl"] } });

  const lowered = await put("lvl", { override: "read", acknowledged: ["skill_level:lvl"] });
  expect(lowered.status).toBe(200);
  expect(lowered.body.entry).toMatchObject({ level: "read", access: { declared: "write", override: "read", effective: "read" } });
  expect((await put("lvl", { override: "high" })).body.entry.level).toBe("high");
  expect((await put("lvl", { override: "bogus" })).status).toBe(400);
  expect((await put("nope", { override: "high" })).status).toBe(404);

  const listing = await (await handler(new Request(url())))!.json() as any;
  expect(listing.entries[0]).toMatchObject({ name: "lvl", level: "high", access: { override: "high" } });
  expect(listing.audit.filter((a: any) => a.action === "access_override").map((a: any) => [a.from, a.to])).toEqual([["read", "high"], ["write", "read"]]);
});
