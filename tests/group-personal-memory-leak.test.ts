import { PersonalMemoryManager } from "../src/knowledge/personal-memory.ts";
import { personalMemoryDir } from "../src/config/paths.ts";
import { withFeatures } from "../src/config/features.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
// C5: the channel coordinator against a REAL ledger and a REAL PersonalToolsService (in-process test runtime).
import { decideChannelAdmission, decideWorkbenchAdmission, resolveWorkbenchSender, type ChannelAdmissionInput } from "../src/accounts/personal-tools/channel-admission.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import { ChannelTaskCoordinator, deliveryPlan, type ChannelTaskCoordinatorPorts } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type ChannelSender, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { DEFAULT_PROVIDER_SKILL_NAMES, defaultProviderBundleDir } from "../src/skills/default-provider-skills.ts";
import { Registry } from "../src/storage/registry.ts";

const U1 = "11111111-1111-4111-8111-111111111111", U2 = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Step = "ask" | "ask2" | "ask_same2" | "fail" | "hold";
const stop = (delta: string): llmGateway.ModelStreamEvent[] => [{ kind: "model.content.delta", payload: { delta } }, { kind: "model.stop", payload: { reason: "stop" } }];

async function fixture(scripts: Record<string, Step> = {}, finals: Record<string, string> = {}, clock?: { t: number }, vision = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "channel-coordinator-")));
  cleanups.push(() => removeAccountTestRoot(root));
  const paths = resolvePaths(root);
  const bundle = defaultProviderBundleDir(root);
  for (const name of DEFAULT_PROVIDER_SKILL_NAMES) {
    const dir = join(bundle, name); mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture provider skill\n---\nFixture only.\n`);
  }
  const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
  const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture:model", instructions: "Be brief." });
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(join(paths.runtimeDataDir, "runtime-models.json"), JSON.stringify({
    schema_version: "flyclaw.runtime.models.v1", providers: { fixture: { label: "Fixture" } },
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: vision ? ["text_generation", "image_input"] : ["text_generation"] } },
  }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  cleanups.push(() => release());
  const modelInputs: string[] = [];
  const gateway: llmGateway.ModelGateway = {
    async *astream(request) {
      const base = join(paths.resourceWorkspacesDir, "personal");
      try { for (const dir of readdirSync(base)) mkdirSync(join(base, dir, "runtime-root"), { recursive: true }); } catch { /* none yet */ }
      const text = JSON.stringify(request.messages);
      modelInputs.push(text);
      const marker = Object.keys({ ...scripts, ...finals }).find((m) => text.includes(m));
      const step = marker === undefined ? undefined : scripts[marker];
      const index = request.messages.filter((m) => m.role === "tool").length;
      if (step === "fail") throw new Error("upstream broke");
      if (step === "hold") await gate;
      if ((step === "ask" && index === 0) || ((step === "ask2" || step === "ask_same2") && index < 2)) {
        const name = request.tool_schemas.map((s) => { const x = s as { function?: { name?: string }; name?: string }; return String(x.function?.name ?? x.name ?? ""); }).find((n) => n === "ask_user_question")!;
        const json = JSON.stringify({ prompt: index === 0 || step === "ask_same2" ? "Which project?" : "Which branch?" });
        yield { kind: "model.request.started", payload: { request_id: "q" } };
        yield { kind: "model.tool.request.started", payload: { index: 0, call_id: "q", name } };
        yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: "q", delta: json } };
        yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: "q", name, arguments: json } };
        yield { kind: "model.stop", payload: { reason: "tool_calls" } };
        return;
      }
      yield* stop(text.includes("PRIVATE-MEMORY-SECRET-123") ? "PRIVATE-MEMORY-SECRET-123" : "NO-PRIVATE-DATA");
    },
  };
  let host: RuntimeHost | null = null;
  const manager = new PersonalMemoryManager(personalMemoryDir(paths)); cleanups.push(() => manager.close());
  const service = new PersonalToolsService({ personalMemory: manager,
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, inProcessForTests: { runtime: async () => ({
      run: (...a: Parameters<RuntimeHost["run"]>) => host!.run(...a),
      runStatus: (id: string) => host!.runStatus(id),
      cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
    }) as never }, loadAgent: (_paths, ref) => registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution, generalPersonalTools: inner.generalPersonalTools });
  cleanups.push(() => host!.close());
  const ledger = ChannelTaskLedger.open(root, clock === undefined ? {} : { now: () => clock.t }); cleanups.push(() => ledger.close());

  // The identity table: exact (client, corp, kind, id) tuples only.
  const key = (s: { clientId: string; corpId: string; subjectKind: string; subjectId: string }) => [s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|");
  const known = new Map<string, string>([[["app", "corpA", "staff", "id1"].join("|"), U1], [["app", "corpA", "staff", "id2"].join("|"), U2]]);
  const allowed = new Set([U1, U2]);
  const ports = (over: Partial<ChannelTaskCoordinatorPorts> = {}): ChannelTaskCoordinatorPorts => ({
    ledger, tasks: service, ...(clock === undefined ? {} : { now: () => clock.t }),
    resolveSender: (s: ChannelSender) => { const u = known.get([s.clientId, s.corpId, s.subjectKind, s.subjectId].join("|")); return u === undefined ? null : { userId: u }; },
    admission: ({ userId }) => allowed.has(userId) ? { allowed: true } : { allowed: false, reason: "sender_not_allowed" },
    loadAgent: (ref) => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    ...over,
  });
  let n = 0;
  const submit = (text: string, over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst",
    conversationId: "cid", conversationKind: "direct", messageId: `m-${++n}`,
    sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id1", displayName: "Ada" },
    agentOwnerId: U1, agentId: agent.agentId, agentRevision: agent.revision, ingressRobotCode: "robot", text, ...over,
  }).intakeId;
  const pump = async (coordinator: ChannelTaskCoordinator, done: () => boolean) => {
    for (let i = 0; i < 300; i += 1) { await coordinator.tick(); if (done()) return; await Bun.sleep(25); }
    throw new Error("timeout");
  };
  const deliveries = (intakeId: string) => ledger.listDeliveries({ intakeId });
  const seen = new Map<string, string>();
  const bodyOf = (intakeId: string, dedupe: string): string => {
    // Only the lowest outstanding delivery of an intake is handed out, so settle each one and claim again.
    for (let more = true; more;) {
      const batch = [PLATFORM_OWNER_ACCOUNT_ID, U1, U2].flatMap((hostAccountId) => ledger.claimDeliveries("test", { hostAccountId, limit: 100 }));
      more = batch.length > 0;
      for (const d of batch) { seen.set(`${d.intakeId}|${d.dedupeKey}`, d.text); ledger.settleDelivery("test", d.deliveryId, { status: "sent" }); }
    }
    const hit = seen.get(`${intakeId}|${dedupe}`);
    if (hit === undefined) throw new Error("no delivery " + dedupe);
    return hit;
  };
  return { root, registry, agent, service, ledger, ports, submit, pump, deliveries, bodyOf, allowed, known, release, key, modelInputs, manager };
}
const fresh = (p: ChannelTaskCoordinatorPorts) => new ChannelTaskCoordinator({ ...p, owner: "t" });


const SECRET = "PRIVATE-MEMORY-SECRET-123";
const seedMemory = (f: Awaited<ReturnType<typeof fixture>>) => f.manager.open({ accountId: U1, agentId: f.agent.agentId }).memory().create({ origin: "operator", sourceRuntimeRunId: "private", title: "private fact", content: SECRET, learning: null, activate: { tier: "confirmed", actor: { actorId: null, role: "operator", via: "cli" }, use: "profile" }, createdAt: Date.now() });

for (const exempt of [false, true]) test(`group self-task never injects the member's personal memory (kb exemption=${exempt})`, () => withFeatures(["personal-memory"], async () => {
  const f = await fixture();
  seedMemory(f);
  const id = f.submit("give answer", { conversationId: "grp", conversationKind: "group" });
  const c = fresh(f.ports());
  await c.tick();
  const requestId = f.ledger.getIntake(id)!.requestId!;
  if (exempt) c.protectKnowledge(U1, requestId, { groupAuthorized: true }); else c.protectKnowledge(U1, requestId);
  await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
  expect(f.modelInputs.some((t) => t.includes(SECRET))).toBe(false);
  expect(f.bodyOf(id, "result")).not.toContain(SECRET);
  if (exempt) {
    // A question answered from the group's own knowledge only is delivered to the group.
    expect(f.deliveries(id).find((d) => d.kind === "result")!.targetKind).toBe("conversation");
    expect(f.bodyOf(id, "result")).toContain("NO-PRIVATE-DATA");
  }
}), 60000);

test("direct chat keeps personal memory injected", () => withFeatures(["personal-memory"], async () => {
  const f = await fixture();
  seedMemory(f);
  const id = f.submit("give answer");
  const c = fresh(f.ports());
  await f.pump(c, () => f.deliveries(id).some((d) => d.kind === "result"));
  expect(f.modelInputs.some((t) => t.includes(SECRET))).toBe(true);
}), 60000);

test("the conversation kind survives in the stored source (restart rebuilds a group task as a group task)", () => withFeatures(["personal-memory"], async () => {
  const f = await fixture();
  seedMemory(f);
  const id = f.submit("give answer", { conversationId: "grp", conversationKind: "group" });
  const c = fresh(f.ports());
  await c.tick();
  const requestId = f.ledger.getIntake(id)!.requestId!;
  const db = new Database(join(f.root, "control/personal-tools.sqlite"), { readonly: true });
  try {
    const row = db.query("SELECT source_json FROM personal_requests WHERE request_id=?").get(requestId) as { source_json: string };
    expect(JSON.parse(row.source_json).installation.conversationKind).toBe("group");
  } finally { db.close(); }
  expect((await f.service.task(U1, requestId)).request.source.installation).toBeUndefined();
}), 60000);
