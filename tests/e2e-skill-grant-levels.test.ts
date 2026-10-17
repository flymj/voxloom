// U6 e2e: skill levels gate group sharing. A detected-write skill (allowed-tools: [Bash]) and a declared-high skill sit in X's library;
// the whole-library grant is capped by maxLevel, the group run sees only what the cap allows, and X can withdraw.
// REAL: skill-library HTTP handler, grant admin + account HTTP handlers, GrantStore, GrantResolver, Dispatcher.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { createGrantAdminHandler, GrantAccountHttp, GrantAdminService, skillGrantLevelsAt } from "../src/grants/http.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { GrantStore } from "../src/grants/store.ts";
import { createSkillLibraryHandler } from "../src/skills/skill-library-http.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const ORIGIN = "http://console.test";
const names = (run: { extraSkillScope?: { refs: ReadonlyArray<{ name: string }> } | undefined } | undefined) => run?.extraSkillScope?.refs.map(r => r.name).sort();

test("skill-library grant: write needs grant:skill:write, high needs grant:skill:high; scope follows maxLevel; account listing and withdraw", async () => {
  const f = makeDispatchFixture();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "e2e-skill-grant-levels-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root);
  const accounts = f.registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 1 });
  const x = (await accounts.register({ invitationCode: invitation.code, username: "sourcex", password: "Account-password-123" })).user;
  mkdirSync(join(root, "users", x.userId), { recursive: true });

  // X's library starts with a skill whose Bash allowance is detected as write.
  const library = createSkillLibraryHandler({ kind: "root", paths, accountExists: id => accounts.getUser(id) != null });
  const upload = async (name: string, frontmatter: string) => {
    const form = new FormData();
    form.append("skill_md", new File([`---\nname: ${name}\ndescription: ${name} d\n${frontmatter}---\nbody\n`], "SKILL.md"));
    const response = await library(new Request(`${ORIGIN}/api/admin/v1/skill-library/upload?owner=account:${x.userId}`, { method: "POST", body: form }));
    expect(response!.status).toBe(201);
    return ((await response!.json()) as any).entry;
  };
  expect((await upload("shell-helper", "allowed-tools: [Bash]\n")).level).toBe("write");

  const installation = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const grants = GrantStore.open(root); cleanups.push(() => grants.close());
  const grantApi = createGrantAdminHandler(new GrantAdminService(grants, f.registry, skillGrantLevelsAt(root)));
  const call = (method: string, path: string, body?: unknown) => grantApi(new Request(`${ORIGIN}/api/admin/v1/grants${path}`, {
    method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const request = { family: "skill", principal: `account:${x.userId}`, audience: { kind: "installation_members", installationId: installation.installationId },
    items: [{ kind: "skill_library", all: true }] };

  // Only the base key: refused, listing the write key the library's top level calls for.
  const refused = await call("POST", "", { ...request, acknowledged: ["grant:skill"] });
  expect(refused!.status).toBe(409);
  const refusedBody = (await refused!.json()) as any;
  expect(refusedBody.code).toBe("confirmation_required");
  expect(refusedBody.details.required).toEqual(["grant:skill", "grant:skill:write"]);
  expect(grants.list({}).length).toBe(0);

  const created = await call("POST", "", { ...request, acknowledged: ["grant:skill", "grant:skill:write"] });
  expect(created!.status).toBe(201);
  const grant = ((await created!.json()) as any).grant;
  expect(grant.policy.maxLevel).toBe("write");

  // X later adds a declared-high skill; the grant's cap keeps it out of the group's scope.
  expect((await upload("mailer", "voxloom-access: high\n")).level).toBe("high");
  const connection = f.registry.getConnection("c1")!;
  const eventFor = (msgId: string) => normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId, senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "hi" }, isInAtList: true,
  }), 1, connection).event;
  const resolver = new GrantResolver(grants, { accountEnabled: id => accounts.getUser(id)?.enabled === true });
  const dispatcher = new Dispatcher({ ...f.dependencies, paths, sharedSkills: { grants: resolver, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
  const runWith = async (msgId: string) => { f.registry.acceptEvent(eventFor(msgId)); await dispatcher.tick(); return f.runtime.calls.at(-1) as never; };
  expect(names(await runWith("g-1"))).toEqual(["shell-helper"]);
  expect(f.runtime.calls.at(-1)!.instructions.join("\n")).toContain("shell-helper[写]");
  expect(f.runtime.calls.at(-1)!.instructions.join("\n")).not.toContain("mailer");

  // Raising the cap to high needs its own key; with it the high skill appears in the next run.
  const noAck = await call("PUT", `/${grant.grantId}`, { policy: { maxLevel: "high" }, expectedRevision: 1, acknowledged: ["grant:skill", "grant:skill:write"] });
  expect(noAck!.status).toBe(409);
  expect(((await noAck!.json()) as any).details.required).toContain("grant:skill:high");
  const updated = await call("PUT", `/${grant.grantId}`, { policy: { maxLevel: "high" }, expectedRevision: 1, acknowledged: ["grant:skill", "grant:skill:high"] });
  expect(updated!.status).toBe(200);
  expect(((await updated!.json()) as any).grant.policy.maxLevel).toBe("high");
  expect(names(await runWith("g-2"))).toEqual(["mailer", "shell-helper"]);
  expect(f.runtime.calls.at(-1)!.instructions.join("\n")).toContain("mailer[高]");

  // X sees the grant in the account API and withdraws it; the next run has no shared skills.
  const mine = new GrantAccountHttp({ auth: { user: () => x as never }, store: grants, registry: f.registry, origin: ORIGIN });
  const listed = await mine.handle(new Request(`${ORIGIN}/api/auth/v1/grants`));
  expect(listed!.status).toBe(200);
  const listing = ((await listed!.json()) as any).grants;
  expect(listing.map((g: any) => g.grantId)).toEqual([grant.grantId]);
  expect(listing[0]).toMatchObject({ family: "skill", status: "active", policy: { maxLevel: "high" } });
  const withdrawn = await mine.handle(new Request(`${ORIGIN}/api/auth/v1/grants/${grant.grantId}/withdraw`, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}",
  }));
  expect(withdrawn!.status).toBe(204);
  expect(names(await runWith("g-3"))).toBeUndefined();
  expect(((await (await mine.handle(new Request(`${ORIGIN}/api/auth/v1/grants`)))!.json()) as any).grants).toEqual([]);
});
