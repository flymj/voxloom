// The pacing policy through the real PersonalToolsService: the Console's read/write methods, the Change receipt of a write, and undo.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import type { ControlPrincipal } from "../src/control/catalog.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const caller = (userId: string): ControlPrincipal => ({ userId, displayName: userId, preset: "management" });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-attention-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) });
  cleanups.push(() => service.close());
  const owned: Record<string, string[]> = { [A]: ["agent-1"], [B]: [] };
  service.setAdmin({ tenant: null, isOperator: () => false,
    context: principal => ({ principal, service, agents: { list: () => [], get: () => null }, ownedAgents: () => (owned[principal.userId] ?? []).map(agentId => ({ agentId })) }) as never });
  return service;
}

test("read and write through the service; the write is an applied, undoable Change whose receipt shows before and after", async () => {
  const service = fixture();
  expect(await service.attentionPolicy(A, { agentId: "agent-1" })).toMatchObject({ scope: "agent", revision: 0, sources: { quietHours: "default" } });
  const written = await service.setAttentionPolicy(A, { agentId: "agent-1" }, { expectedRevision: 0, quietHours: { start: "22:00", end: "07:00" } });
  expect(written).toMatchObject({ policy: { quietHours: { start: "22:00", end: "07:00" } }, sources: { quietHours: "agent" }, changeId: expect.any(String) });
  expect(JSON.stringify(written)).not.toContain("previous");
  const [change] = service.changes(A);
  expect(change).toMatchObject({ tool: "set_attention_policy", state: "applied", tier: "direct", undoable: true });
  expect(JSON.stringify(change)).toContain("免打扰时段");
  await service.undoChange(A, change!.changeId);
  expect(await service.attentionPolicy(A, { agentId: "agent-1" })).toMatchObject({ revision: 0, policy: { quietHours: null }, sources: { quietHours: "default" } });
  expect(service.changes(A)[0]).toMatchObject({ undoable: false });
});

test("an undo is refused once the setting moved on; another account cannot read or write it", async () => {
  const service = fixture();
  const first = await service.setAttentionPolicy(A, { agentId: "agent-1" }, { mergeWindow: { enabled: false, windowMinutes: 10 } });
  await service.setAttentionPolicy(A, { agentId: "agent-1" }, { expectedRevision: first.revision as number, repeatSuppression: { enabled: false, windowHours: 24 } });
  const change = service.changes(A).find(item => item.changeId === first.changeId)!;
  await expect(service.undoChange(A, change.changeId)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(service.attentionPolicy(B, { agentId: "agent-1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(service.setAttentionPolicy(B, { agentId: "agent-1" }, { inherit: ["mergeWindow"] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(service.setAttentionPolicy(A, { agentId: "agent-1" }, { mergeWindow: { enabled: true, windowMinutes: 999 } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(service.setAttentionPolicy(A, { agentId: "agent-1" }, { expectedRevision: 3, inherit: ["mergeWindow"] })).rejects.toMatchObject({ code: "CONFLICT" });
});
