// U6 e2e: paste a tree link to a PARENT directory of a (local stand-in) git repo on a slash-named branch, preview several skills,
// install a subset, see it in the next group run, then pick up an upstream commit through check-updates + update.
// REAL: skill-library HTTP handler + git source resolver (local repo), GrantStore/admin API, GrantResolver, Dispatcher.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { createGrantAdminHandler, GrantAdminService, skillGrantLevelsAt } from "../src/grants/http.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { GrantStore } from "../src/grants/store.ts";
import { createSkillLibraryHandler } from "../src/skills/skill-library-http.ts";
import { SkillLibrary } from "../src/skills/skill-library.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";
import { fixture, skillMd, write } from "./helpers/skill-git-fixture.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });
const ORIGIN = "http://console.test";
const names = (run: { extraSkillScope?: { refs: ReadonlyArray<{ name: string }> } | undefined } | undefined) => run?.extraSkillScope?.refs.map(r => r.name).sort();

test("parent-directory tree link on release/1.2: preview lists nested skills with levels, a subset installs, the next run sees it, upstream changes update", async () => {
  // A repo whose skills live only on release/1.2.
  const git = fixture();
  git.git("checkout", "--quiet", "-b", "release/1.2");
  git.git("rm", "-q", "-r", "skills");
  write(git.repo, "skills/review/code-review/SKILL.md", skillMd("code-review", "review code"));
  write(git.repo, "skills/ops/oncall/SKILL.md", skillMd("oncall", "page the on-call").replace("---\n", "---\nvoxloom-access: high\n"));
  git.commit();

  // Dispatch side: account X owns the library the handler writes to.
  const f = makeDispatchFixture();
  const root = join(git.base, "platform"); mkdirSync(root);
  const paths = resolvePaths(root);
  const accounts = f.registry.accounts();
  const invitation = accounts.createInvitation({ maxUses: 1 });
  const x = (await accounts.register({ invitationCode: invitation.code, username: "sourcex", password: "Account-password-123" })).user;
  const xRoot = join(root, "users", x.userId); mkdirSync(xRoot, { recursive: true });
  const handler = createSkillLibraryHandler({ kind: "worker", root: xRoot, accountId: x.userId, sourceResolver: git.resolver });
  const api = async (path: string, method = "GET", body?: unknown) => {
    const response = await handler(new Request(`${ORIGIN}/api/admin/v1/skill-library${path}`, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }));
    const text = await response!.text();
    return { status: response!.status, body: text === "" ? null : JSON.parse(text) as any };
  };

  // Preview from the parent directory.
  const preview = await api("/import/preview", "POST", { source: "https://github.com/org/repo/tree/release/1.2/skills" });
  expect(preview.status).toBe(200);
  expect(preview.body.source).toMatchObject({ kind: "git", repo: "https://github.com/org/repo.git", ref: "release/1.2" });
  expect(preview.body.source.commit).toMatch(/^[0-9a-f]{40}$/u);
  const byName = Object.fromEntries(preview.body.skills.map((s: any) => [s.name, s]));
  expect(Object.keys(byName).sort()).toEqual(["code-review", "oncall"]);
  expect(byName["code-review"]).toMatchObject({ path: "review/code-review", valid: true, level: "write", conflict: null });
  expect(byName.oncall).toMatchObject({ path: "ops/oncall", valid: true, level: "high", access: { declared: "high" } });
  expect(SkillLibrary.open(xRoot).list()).toEqual([]);

  // Install only code-review.
  const installed = await api("/import", "POST", { token: preview.body.token, select: [{ path: "review/code-review" }] });
  expect(installed.status).toBe(201);
  expect(installed.body.entries.map((e: any) => [e.name, e.level])).toEqual([["code-review", "write"]]);
  expect(SkillLibrary.open(xRoot).list().map(e => e.name)).toEqual(["code-review"]);

  // Share the library with a group; the next foreground run carries code-review at its detected level.
  const installation = f.bind("conv", "Assistant", "Answer", { conversationKind: "group" });
  const grants = GrantStore.open(root); cleanups.push(() => grants.close());
  const grantApi = createGrantAdminHandler(new GrantAdminService(grants, f.registry, skillGrantLevelsAt(root)));
  const granted = await grantApi(new Request(`${ORIGIN}/api/admin/v1/grants`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      family: "skill", principal: `account:${x.userId}`, audience: { kind: "installation_members", installationId: installation.installationId },
      items: [{ kind: "skill_library", all: true }], acknowledged: ["grant:skill", "grant:skill:write"],
    }),
  }));
  expect(granted!.status).toBe(201);
  const connection = f.registry.getConnection("c1")!;
  const resolver = new GrantResolver(grants, { accountEnabled: id => accounts.getUser(id)?.enabled === true });
  const dispatcher = new Dispatcher({ ...f.dependencies, paths, sharedSkills: { grants: resolver, hostAccountId: PLATFORM_OWNER_ACCOUNT_ID } });
  f.registry.acceptEvent(normalizeDingTalkCallback("c1", JSON.stringify({
    conversationType: "2", conversationId: "conv", msgId: "run-1", senderStaffId: "staff-1", senderId: "open-1",
    senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "hi" }, isInAtList: true,
  }), 1, connection).event);
  await dispatcher.tick();
  const run = f.runtime.calls.at(-1)!;
  expect(names(run as never)).toEqual(["code-review"]);
  expect(run.extraSkillScope!.refs[0]).toMatchObject({ name: "code-review", level: "write", origin: "group_grant" });
  expect(run.instructions.join("\n")).toContain("code-review[写]");

  // Nothing new upstream yet; then a new commit lands on release/1.2.
  const before = SkillLibrary.open(xRoot).list()[0]!;
  const quiet = await api("/check-updates", "POST");
  expect(quiet.body.entries).toMatchObject([{ name: "code-review", updateAvailable: false }]);
  write(git.repo, "skills/review/code-review/SKILL.md", skillMd("code-review", "review code, v2"));
  git.commit();
  const checked = await api("/check-updates", "POST");
  expect(checked.status).toBe(200);
  expect(checked.body.entries).toMatchObject([{ name: "code-review", digest: before.digest, updateAvailable: true }]);
  const updated = await api("/code-review/update", "POST");
  expect(updated.status).toBe(200);
  expect(updated.body).toMatchObject({ changed: true, previous: { digest: before.digest }, entry: { name: "code-review", description: "review code, v2" } });
  expect(updated.body.entry.digest).not.toBe(before.digest);
  expect(SkillLibrary.open(xRoot).list()[0]!.digest).toBe(updated.body.entry.digest);
  expect((await api("/check-updates", "POST")).body.entries[0].updateAvailable).toBe(false);
});
