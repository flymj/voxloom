import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GroupSkillRunStore, resolveSkillRunAuthority, type SkillRunAuthority } from "../src/skills/group-skill-run-store.ts";

test.each(["group", "ordinary"])("durable %s scope follows transition predecessors after reopening; forged ancestors fail", async mode => {
  const root = mkdtempSync(join(tmpdir(), "skill-run-store-"));
  let store = new GroupSkillRunStore(root);
  try {
    const authority: SkillRunAuthority = { agentId: "agent", revision: 1, sessionId: "session", scope: mode === "group"
      ? { installationId: "group", hostAccountId: "host", bindingEpoch: 2, accountId: "source" } : undefined,
      humanGrant: { installationId: "group", source: "conversation", senderId: "human" }, chatIsolation: false };
    store.freeze("original", authority);
    store.freeze("original", { ...authority, scope: { installationId: "other", hostAccountId: "host", bindingEpoch: 99, accountId: "forged" } });
    store.close(); store = new GroupSkillRunStore(root);
    expect(statSync(join(root, "host-skill-scopes.sqlite")).mode & 0o777).toBe(0o600);
    const binding = { subject_id: "agent", subject_revision: 1 };
    const original = { run_id: "original-run", client_request_id: "original", session_id: "session", catalog: { host_skill_binding: binding } };
    const successor = { run_id: "build-run", client_request_id: "transition:build", session_id: "session", predecessor_run_id: "original-run", catalog: { host_skill_binding: binding } };
    const context = { run_id: "build-run", session_id: "session", subject_id: "agent", subject_revision: 1 };
    expect(await resolveSkillRunAuthority(store, context, async id => id === "build-run" ? successor : original)).toEqual(authority);
    for (const forged of [{ ...original, session_id: "different" }, { ...original, catalog: { host_skill_binding: { ...binding, subject_id: "other" } } }, { ...original, catalog: { host_skill_binding: { ...binding, subject_revision: 2 } } }]) {
      await expect(resolveSkillRunAuthority(store, context, async id => id === "build-run" ? successor : forged)).rejects.toThrow("identity");
    }
    await expect(resolveSkillRunAuthority(store, context, async () => ({ ...successor, predecessor_run_id: "build-run" }))).rejects.toThrow("identity");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
