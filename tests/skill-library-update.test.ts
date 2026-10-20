import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { buildZip } from "./helpers/archive-builders.ts";
import { fixture, skillMd, write } from "./helpers/skill-git-fixture.ts";

const TREE = { source: "https://github.com/org/repo/tree/main/skills" };
const flags = (list: any) => Object.fromEntries(list.body.entries.map((e: any) => [e.name, e.updateAvailable]));

test("check-updates compares the moved branch tip; update re-imports one skill and leaves the old snapshot for pinned revisions", async () => {
  const f = fixture();
  expect((await f.call("/import", "POST", TREE)).status).toBe(201);
  // never checked: unknown
  expect(flags(await f.call(""))).toEqual({ blog: null, ci: null, deploy: null });
  const first = await f.call("/check-updates", "POST");
  expect(first.status).toBe(200);
  expect(first.body.entries.map((e: any) => e.updateAvailable)).toEqual([false, false, false]);
  expect(flags(await f.call(""))).toEqual({ blog: false, ci: false, deploy: false });

  const before = f.library.list().find((e) => e.name === "ci")!;
  const pinned = f.library.scope(["ci"]); // what an Agent revision froze
  write(f.repo, "skills/devops/ci/SKILL.md", skillMd("ci", "ci v2"));
  f.commit();
  const moved = await f.call("/check-updates", "POST");
  expect(moved.status).toBe(200);
  expect(Object.fromEntries(moved.body.entries.map((e: any) => [e.name, e.updateAvailable]))).toEqual({ blog: true, ci: true, deploy: true });
  const overview = await f.call("/overview");
  expect(overview.body.library.find((e: any) => e.name === "ci").updateAvailable).toBe(true);
  expect(f.library.list().find((e) => e.name === "ci")!.digest).toBe(before.digest); // checking changes nothing

  const updated = await f.call("/ci/update", "POST");
  expect(updated.status).toBe(200);
  expect(updated.body).toMatchObject({ changed: true, previous: { digest: before.digest }, entry: { name: "ci", description: "ci v2" } });
  expect(updated.body.entry.digest).not.toBe(before.digest);
  expect(updated.text).not.toContain(f.base);
  expect(f.library.list().find((e) => e.name === "ci")!.digest).toBe(updated.body.entry.digest);
  // new runs resolve the new digest; the revision that pinned the old one still has its immutable snapshot
  expect(f.library.scope(["ci"]).refs[0]!.digest).toBe(updated.body.entry.digest);
  expect(pinned.refs[0]!.digest).toBe(before.digest);
  const oldSnapshot = join(f.library.root, "snapshots", before.digest, "ci", "SKILL.md");
  expect(existsSync(oldSnapshot)).toBe(true);
  expect(readFileSync(oldSnapshot, "utf8")).toContain("ci skill");
  // the updated skill is current again; the others still see the moved tip
  expect(flags(await f.call(""))).toEqual({ blog: true, ci: false, deploy: true });
  // updating a skill whose content did not change reports changed:false
  const same = await f.call("/deploy/update", "POST");
  expect(same.status).toBe(200);
  expect(same.body.changed).toBe(false);
});

test("uploaded skills have no source to update; unknown names are 404; pinned commits never update", async () => {
  const f = fixture();
  const upload = new FormData();
  upload.append("archive", new File([buildZip([{ name: "up/SKILL.md", data: skillMd("up") }]) as never], "up.zip"));
  expect((await f.call("/upload", "POST", upload)).status).toBe(201);
  const check = await f.call("/check-updates", "POST");
  expect(check.body.entries).toEqual([{ name: "up", digest: expect.any(String), updateAvailable: null }]);
  const refused = await f.call("/up/update", "POST");
  expect([refused.status, refused.body.code]).toEqual([409, "skill_update_unavailable"]);
  expect((await f.call("/nope/update", "POST")).status).toBe(404);
  // a pinned commit never has an update
  const head = f.git("rev-parse", "HEAD").trim();
  await f.call("/import", "POST", { source: `https://github.com/org/repo/tree/${head}/skills/writing/blog` });
  const pinned = await f.call("/check-updates", "POST");
  expect(pinned.body.entries.find((e: any) => e.name === "blog").updateAvailable).toBe(false);
  // removing a skill drops its provenance
  await f.call("/blog", "DELETE");
  expect(Object.keys(JSON.parse(readFileSync(join(f.library.root, "provenance.json"), "utf8")))).toEqual([]);
});
