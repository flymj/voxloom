import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrantConfirmationRequired, GrantError, GrantStore } from "../src/grants/store.ts";
import { GRANT_PLATFORM_HOST_ID, type GrantActor, type GrantAudience, type GrantDraft, type GrantItem } from "../src/grants/model.ts";

const dirs: string[] = [];
const stores: GrantStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function open(): { store: GrantStore; root: string } {
  const root = mkdtempSync(join(tmpdir(), "grant-store-")); dirs.push(root);
  const store = GrantStore.open(root); stores.push(store); return { store, root };
}
const op: GrantActor = { kind: "operator" };
const aud = (ref = "inst-1", epoch: number | null = 1): GrantAudience => ({ kind: "installation_members", hostAccountId: GRANT_PLATFORM_HOST_ID, ref, bindingEpoch: epoch });
const ack = (f: string) => ({ acknowledged: [`grant:${f}`] });
const skillItem = (name: string): GrantItem => ({ kind: "skill", name });
const mcpItem = (tool: string, access: "read" | "write" = "read"): GrantItem => ({ kind: "mcp_tool", serverId: "docs", tool, access });
const skillDraft = (ref = "inst-1", items: GrantItem[] = [skillItem("pdf-tools")]): GrantDraft =>
  ({ family: "skill", principal: { kind: "platform" }, audience: aud(ref), items });
const mcpDraft = (ref = "inst-1", items: GrantItem[] = [mcpItem("search")]): GrantDraft =>
  ({ family: "mcp", principal: { kind: "account", accountId: "u1" }, audience: aud(ref), items });
const pluginDraft = (ref = "inst-1"): GrantDraft =>
  ({ family: "plugin", principal: { kind: "platform" }, audience: aud(ref), items: [{ kind: "plugin", pluginId: "p1" }] });
function code(fn: () => unknown): string { try { fn(); } catch (e) { return e instanceof GrantError ? e.code : `other:${String(e)}`; } return "none"; }

test("schema version, file mode and directory", () => {
  const { store, root } = open();
  expect(store.schemaVersion()).toBe(1);
  expect(statSync(join(root, "control")).mode & 0o777).toBe(0o700);
  expect(statSync(join(root, "control", "capability-grants.sqlite")).mode & 0o777).toBe(0o600);
  const raw = new Database(join(root, "control", "capability-grants.sqlite"), { readonly: true });
  expect((raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
  const idx = raw.query("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => (r as { name: string }).name);
  expect(idx).toContain("grants_live"); expect(idx).toContain("grants_principal");
  raw.close();
  store.close(); stores.pop();
  const again = GrantStore.open(root); stores.push(again);
  expect(again.schemaVersion()).toBe(1);
});

test("round trip: mcp with access, plugin, skill, skill_library", () => {
  const { store } = open();
  const m = store.create(op, mcpDraft("a", [mcpItem("search"), mcpItem("post", "write")]), ack("mcp"));
  expect(m.items).toEqual([mcpItem("search"), mcpItem("post", "write")]);
  expect(m.policy).toEqual({ confirmWrites: "requester", delivery: "audience_public", budgets: { perRun: 16, perRunWrites: 4, perHourWrites: 20 }, network: false });
  expect(m.principal).toEqual({ kind: "account", accountId: "u1" });
  expect(m.revision).toBe(1); expect(m.status).toBe("active");
  const p = store.create(op, pluginDraft("b"), ack("plugin"));
  expect(p.items).toEqual([{ kind: "plugin", pluginId: "p1" }]);
  expect(p.policy).toEqual({ confirmWrites: "none", delivery: "audience_public", budgets: { concurrentRuns: 2 }, network: true });
  const s = store.create(op, skillDraft("c"), ack("skill"));
  expect(s.policy.budgets).toEqual({});
  const lib = store.create(op, skillDraft("d", [{ kind: "skill_library", all: true }]), ack("skill"));
  expect(lib.items).toEqual([{ kind: "skill_library", all: true }]);
  expect(store.get(m.grantId)).toEqual(m);
  expect(store.get("nope")).toBeNull();
  expect(store.list({ family: "skill" }).map((g) => g.grantId).sort()).toEqual([s.grantId, lib.grantId].sort());
  expect(store.list({ principal: { kind: "account", accountId: "u1" } }).map((g) => g.grantId)).toEqual([m.grantId]);
  expect(store.list({ audience: { ref: "b" } }).map((g) => g.grantId)).toEqual([p.grantId]);
  expect(store.list({ status: "revoked" })).toEqual([]);
});

test("item validation per family", () => {
  const { store } = open();
  const bad = (d: GrantDraft) => code(() => store.create(op, d, ack(d.family)));
  expect(bad({ ...skillDraft(), items: [] })).toBe("grant_invalid");
  expect(bad({ ...skillDraft(), items: [mcpItem("x")] })).toBe("grant_invalid");
  expect(bad({ ...mcpDraft(), items: [skillItem("a")] })).toBe("grant_invalid");
  expect(bad({ ...pluginDraft(), items: [skillItem("a")] })).toBe("grant_invalid");
  expect(bad({ ...skillDraft(), items: [skillItem("a"), { kind: "skill_library", all: true }] })).toBe("grant_invalid");
  expect(bad({ ...skillDraft(), items: [skillItem("Not_Kebab")] })).toBe("grant_invalid");
  expect(bad({ ...skillDraft(), items: [skillItem("a".repeat(129))] })).toBe("grant_invalid");
  expect(bad({ ...skillDraft(), items: [skillItem("a"), skillItem("a")] })).toBe("grant_invalid");
  expect(bad({ ...mcpDraft(), items: [mcpItem("t"), mcpItem("t", "write")] })).toBe("grant_invalid");
  expect(bad({ ...mcpDraft(), items: [{ kind: "mcp_tool", serverId: "docs", tool: "t" } as never] })).toBe("grant_invalid");
  expect(bad({ ...mcpDraft(), items: [{ kind: "mcp_tool", serverId: "Bad Id!", tool: "t", access: "read" }] })).toBe("grant_invalid");
  expect(bad({ ...skillDraft(), items: Array.from({ length: 257 }, (_, i) => skillItem(`s${i}`)) })).toBe("grant_invalid");
  expect(code(() => store.create(op, skillDraft("ok", Array.from({ length: 256 }, (_, i) => skillItem(`s${i}`))), ack("skill")))).toBe("none");
  expect(bad({ ...skillDraft(), principal: { kind: "account" } as never })).toBe("grant_invalid");
});

test("CAS on every write", () => {
  const { store } = open();
  const g = store.create(op, skillDraft(), ack("skill"));
  const err = (() => { try { store.suspend(op, g.grantId, 5); } catch (e) { return e as GrantError & { currentRevision: number }; } throw new Error("no error"); })();
  expect(err.code).toBe("grant_revision_conflict"); expect(err.status).toBe(409); expect((err as never as { currentRevision: number }).currentRevision).toBe(1);
  const s = store.suspend(op, g.grantId, 1); expect(s.revision).toBe(2); expect(s.status).toBe("suspended");
  expect(code(() => store.resume(op, g.grantId, 1))).toBe("grant_revision_conflict");
  expect(code(() => store.update(op, g.grantId, { items: [skillItem("x")] }, 1, ack("skill")))).toBe("grant_revision_conflict");
  expect(code(() => store.revoke(op, g.grantId, 1))).toBe("grant_revision_conflict");
  expect(store.resume(op, g.grantId, 2).revision).toBe(3);
  expect(code(() => store.suspend(op, "missing", 1))).toBe("grant_not_found");
});

test("one live grant per family and audience; credential families exclude each other; skill coexists", () => {
  const { store } = open();
  const m = store.create(op, mcpDraft(), ack("mcp"));
  expect(code(() => store.create(op, mcpDraft(), ack("mcp")))).toBe("grant_conflict");
  expect(code(() => store.create(op, pluginDraft(), ack("plugin")))).toBe("grant_credential_conflict");
  const s = store.create(op, skillDraft(), ack("skill"));
  expect(code(() => store.create(op, skillDraft(), ack("skill")))).toBe("grant_conflict");
  // another audience is unaffected
  expect(code(() => store.create(op, pluginDraft("inst-2"), ack("plugin")))).toBe("none");
  // a suspended grant still occupies the audience
  store.suspend(op, m.grantId, 1);
  expect(code(() => store.create(op, pluginDraft(), ack("plugin")))).toBe("grant_credential_conflict");
  // revoking frees it
  store.revoke(op, m.grantId, 2);
  expect(code(() => store.create(op, pluginDraft(), ack("plugin")))).toBe("none");
  expect(store.get(s.grantId)!.status).toBe("active");
  // skill never conflicts with a credential family
  const other = store.create(op, pluginDraft("inst-3"), ack("plugin"));
  expect(code(() => store.create(op, skillDraft("inst-3"), ack("skill")))).toBe("none");
  expect(store.get(other.grantId)!.status).toBe("active");
});

test("confirmation: create, new item, access upgrade and policy loosening need the ack; tightening does not", () => {
  const { store } = open();
  let thrown: unknown;
  try { store.create(op, skillDraft()); } catch (e) { thrown = e; }
  expect(thrown).toBeInstanceOf(GrantConfirmationRequired);
  const c = thrown as GrantConfirmationRequired;
  expect(c.code).toBe("confirmation_required"); expect(c.status).toBe(409);
  expect(c.details.preview).toContain("Skill"); expect(c.details.preview).toContain("pdf-tools"); expect(c.details.preview).toContain("平台");
  expect(c.details.changes.length).toBeGreaterThan(0);
  expect(store.list()).toEqual([]);
  expect(code(() => store.create(op, skillDraft(), { acknowledged: ["grant:mcp"] }))).toBe("confirmation_required");
  const lib = (() => { try { store.create(op, skillDraft("l", [{ kind: "skill_library", all: true }])); } catch (e) { return e as GrantConfirmationRequired; } throw new Error("x"); })();
  expect(lib.details.preview).toContain("以后新加入");

  const g = store.create(op, mcpDraft(), ack("mcp"));
  expect(code(() => store.update(op, g.grantId, { items: [mcpItem("search"), mcpItem("other")] }, 1))).toBe("confirmation_required");
  expect(code(() => store.update(op, g.grantId, { items: [mcpItem("search", "write")] }, 1))).toBe("confirmation_required");
  expect(code(() => store.update(op, g.grantId, { policy: { budgets: { perRun: 99, perRunWrites: 4, perHourWrites: 20 } } }, 1))).toBe("confirmation_required");
  expect(code(() => store.update(op, g.grantId, { policy: { budgets: { perRun: 16, perRunWrites: 4 } } }, 1))).toBe("confirmation_required");
  expect(code(() => store.update(op, g.grantId, { policy: { network: true } }, 1))).toBe("confirmation_required");
  expect(code(() => store.update(op, g.grantId, { policy: { confirmWrites: "none" } }, 1))).toBe("confirmation_required");
  expect(store.get(g.grantId)!.revision).toBe(1);
  // tightening, removing an item and an unchanged policy are not expansions
  const tight = store.update(op, g.grantId, { items: [mcpItem("search"), mcpItem("second")], policy: { budgets: { perRun: 16, perRunWrites: 4, perHourWrites: 20 } } }, 1, ack("mcp"));
  expect(tight.revision).toBe(2);
  const smaller = store.update(op, g.grantId, { items: [mcpItem("search")], policy: { budgets: { perRun: 8, perRunWrites: 2, perHourWrites: 10 }, confirmWrites: "principal" } }, 2);
  expect(smaller.revision).toBe(3); expect(smaller.items).toEqual([mcpItem("search")]);
  const addBudget = store.update(op, g.grantId, { policy: { budgets: { perRun: 8, perRunWrites: 2, perHourWrites: 10, concurrentRuns: 1 } } }, 3);
  expect(addBudget.policy.budgets.concurrentRuns).toBe(1);
  const loosened = store.update(op, g.grantId, { policy: { network: true } }, 4, ack("mcp"));
  expect(loosened.policy.network).toBe(true);
  // network true -> false and an access downgrade need no ack
  expect(store.update(op, g.grantId, { policy: { network: false } }, 5).policy.network).toBe(false);
  const w = store.create(op, mcpDraft("w", [mcpItem("search", "write")]), ack("mcp"));
  expect(store.update(op, w.grantId, { items: [mcpItem("search", "read")] }, 1).items).toEqual([mcpItem("search", "read")]);
});

test("revoked grants are terminal", () => {
  const { store } = open();
  const g = store.create(op, skillDraft(), ack("skill"));
  const r = store.revoke(op, g.grantId, 1, "done");
  expect(r.status).toBe("revoked"); expect(r.statusReason).toBe("done");
  expect(code(() => store.resume(op, g.grantId, 2))).toBe("grant_conflict");
  expect(code(() => store.suspend(op, g.grantId, 2))).toBe("grant_conflict");
  expect(code(() => store.update(op, g.grantId, { items: [skillItem("x")] }, 2, ack("skill")))).toBe("grant_conflict");
  expect(code(() => store.revoke(op, g.grantId, 2))).toBe("grant_conflict");
  expect(code(() => store.resume(op, (store.create(op, skillDraft("z"), ack("skill"))).grantId, 1))).toBe("grant_conflict");
});

test("every write leaves one audit row", () => {
  const { store } = open();
  const g = store.create(op, mcpDraft(), ack("mcp"));
  store.update(op, g.grantId, { items: [mcpItem("search"), mcpItem("b")] }, 1, ack("mcp"));
  store.suspend(op, g.grantId, 2, "check");
  store.resume(op, g.grantId, 3);
  store.revoke(op, g.grantId, 4);
  const rows = store.audit(g.grantId);
  expect(rows.map((r) => r.action)).toEqual(["created", "updated", "suspended", "resumed", "revoked"]);
  expect(rows.map((r) => r.revision)).toEqual([1, 2, 3, 4, 5]);
  expect(rows.every((r) => r.actor.kind === "operator")).toBe(true);
  expect(rows[1]!.detail.changes).toBeDefined();
  expect(rows[2]!.detail).toEqual({ reason: "check" });
  // failed writes leave nothing
  const h = store.create(op, skillDraft("h"), ack("skill"));
  code(() => store.suspend(op, h.grantId, 9)); code(() => store.update(op, h.grantId, { items: [skillItem("n")] }, 1));
  expect(store.audit(h.grantId).length).toBe(1);
  expect(store.audit("none")).toEqual([]);
});

// ---- skill levels: grant:skill:write / grant:skill:high and the maxLevel policy ----
import type { SkillGrantLevels } from "../src/grants/model.ts";
const LEVELS: Record<string, "read" | "write" | "high"> = { reader: "read", writer: "write", sender: "high" };
const levels: SkillGrantLevels = {
  levelOf: (_p, name) => LEVELS[name] ?? null,
  library: () => ({ read: 1, write: 1, high: 1, max: "high" }),
};
const lv = (...keys: string[]) => ({ acknowledged: ["grant:skill", ...keys], skillLevels: levels });
function required(fn: () => unknown): { preview: string; changes: string[]; required?: string[] } | null {
  try { fn(); } catch (e) { if (e instanceof GrantConfirmationRequired) return e.details; throw e; }
  return null;
}

test("a read-only skill grant needs only grant:skill and gets maxLevel read", () => {
  const { store } = open();
  const g = store.create(op, skillDraft("a", [skillItem("reader")]), lv());
  expect(g.policy.maxLevel).toBe("read");
});

test("a write skill needs grant:skill:write, a high skill also grant:skill:high; the preview names them", () => {
  const { store } = open();
  const noWrite = required(() => store.create(op, skillDraft("a", [skillItem("reader"), skillItem("writer")]), lv()));
  expect(noWrite!.required).toEqual(["grant:skill", "grant:skill:write"]);
  expect(noWrite!.preview).toContain("writer「写」");
  expect(noWrite!.changes).toContain("新增写级 Skill writer");
  const written = store.create(op, skillDraft("a", [skillItem("writer")]), lv("grant:skill:write"));
  expect(written.policy.maxLevel).toBe("write");
  const noHigh = required(() => store.create(op, skillDraft("b", [skillItem("sender")]), lv("grant:skill:write")));
  expect(noHigh!.required).toEqual(["grant:skill", "grant:skill:write", "grant:skill:high"]);
  expect(noHigh!.preview).toContain("sender「高风险」");
  expect(store.create(op, skillDraft("b", [skillItem("sender")]), lv("grant:skill:write", "grant:skill:high")).policy.maxLevel).toBe("high");
  expect(store.list().filter((g) => g.family === "skill")).toHaveLength(2);
});

test("a whole-library grant states the counts and the re-confirmation rule, and its ceiling follows the acks", () => {
  const { store } = open();
  const lib: GrantItem[] = [{ kind: "skill_library", all: true }];
  const d = required(() => store.create(op, skillDraft("a", lib), lv()));
  expect(d!.preview).toContain("库中当前有 1 个写、1 个高风险 Skill；以后加入库的高风险 Skill 需要重新确认");
  expect(d!.required).toEqual(["grant:skill", "grant:skill:write", "grant:skill:high"]);
  // the operator can cap the ceiling below the library's content: then only the lower key is needed
  const capped = store.create(op, { ...skillDraft("a", lib), policy: { maxLevel: "write" } }, lv("grant:skill:write"));
  expect(capped.policy.maxLevel).toBe("write");
});

test("update: raising maxLevel or adding a higher skill needs the matching key; unrelated updates and lowering do not", () => {
  const { store } = open();
  const g = store.create(op, skillDraft("a", [skillItem("reader")]), lv());
  expect(required(() => store.update(op, g.grantId, { items: [skillItem("reader"), skillItem("writer")] }, 1, lv()))!.required)
    .toEqual(["grant:skill", "grant:skill:write"]);
  const u2 = store.update(op, g.grantId, { items: [skillItem("reader"), skillItem("writer")] }, 1, lv("grant:skill:write"));
  expect(u2.policy.maxLevel).toBe("write");
  // policy.maxLevel up to high is an expansion even with the same items
  expect(required(() => store.update(op, g.grantId, { policy: { maxLevel: "high" } }, 2, lv("grant:skill:write")))!.required)
    .toEqual(["grant:skill", "grant:skill:high"]);
  const u3 = store.update(op, g.grantId, { policy: { maxLevel: "high" } }, 2, lv("grant:skill:high"));
  expect(u3.policy.maxLevel).toBe("high");
  // lowering back is not an expansion
  expect(store.update(op, g.grantId, { policy: { maxLevel: "read" } }, 3, lv()).policy.maxLevel).toBe("read");
  // without a level lookup nothing changes: the old single key is enough and no ceiling is stored
  const plain = store.create(op, skillDraft("z", [skillItem("writer")]), ack("skill"));
  expect(plain.policy.maxLevel).toBeUndefined();
});

test("create and update audit rows store the acknowledged keys", () => {
  const { store } = open();
  const g = store.create(op, mcpDraft(), ack("mcp"));
  store.update(op, g.grantId, { items: [mcpItem("search"), mcpItem("b")] }, 1, { acknowledged: ["grant:mcp", "extra"] });
  store.update(op, g.grantId, { items: [mcpItem("search")] }, 2);
  const rows = store.audit(g.grantId);
  expect(rows.map((r) => r.detail.acknowledged)).toEqual([["grant:mcp"], ["grant:mcp", "extra"], []]);
});
