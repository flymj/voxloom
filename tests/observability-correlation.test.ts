// O1: one correlation id per inbound message joins the ledger intake row, the task source, every trace line, the outbox rows and the
// Runtime run input. REAL ledger, ChannelTaskCoordinator, PersonalToolsService and RuntimeHost (in-process); the model is scripted.
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { llmGateway } from "@aerie/agent-core";
import { ChannelTaskCoordinator } from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { RuntimeHost } from "../src/runtime/runtime-host.ts";
import { DEFAULT_PROVIDER_SKILL_NAMES, defaultProviderBundleDir } from "../src/skills/default-provider-skills.ts";
import { Registry } from "../src/storage/registry.ts";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";

const U1 = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "observability-correlation-")));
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
    catalog: { "fixture:model": { id: "fixture:model", provider: "fixture", label: "Fixture", capabilities: ["text_generation"] } },
  }));
  const gateway: llmGateway.ModelGateway = {
    async *astream() {
      const base = join(paths.resourceWorkspacesDir, "personal");
      try { for (const dir of readdirSync(base)) mkdirSync(join(base, dir, "runtime-root"), { recursive: true }); } catch { /* none yet */ }
      yield { kind: "model.content.delta", payload: { delta: "Done." } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  };
  let host: RuntimeHost | null = null;
  const runCorrelations: string[] = [];
  const service = new PersonalToolsService({
    platformRoot: root, isUserEnabled: () => true,
    resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
    execution: { paths, inProcessForTests: { runtime: async () => ({
      run: (...a: Parameters<RuntimeHost["run"]>) => { runCorrelations.push(a[0].correlationId); return host!.run(...a); },
      runStatus: (id: string) => host!.runStatus(id),
      cancelCodingTask: (...a: Parameters<RuntimeHost["cancelCodingTask"]>) => host!.cancelCodingTask(...a),
    }) as never }, loadAgent: (_paths, ref) => registry.getAgent(ref.agentId) },
  });
  cleanups.push(() => service.close());
  const inner = service.hostOptions()!;
  host = await RuntimeHost.start({ paths, sessionStore: registry, modelGateway: gateway, personalExecution: inner.personalExecution, generalPersonalTools: inner.generalPersonalTools });
  cleanups.push(() => host!.close());
  const ledger = ChannelTaskLedger.open(root); cleanups.push(() => ledger.close());
  const coordinator = new ChannelTaskCoordinator({
    ledger, tasks: service, owner: "t",
    resolveSender: () => ({ userId: U1 }),
    admission: () => ({ allowed: true }),
    loadAgent: ref => registry.getAgent(ref.agentId),
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }),
  });
  return { root, agent, service, ledger, coordinator, runCorrelations };
}

test("one DingTalk message carries one correlation id from the intake row to the trace, the outbox and the Runtime run", async () => {
  const f = await fixture();
  const inboxId = "7d0c3a52-4e0a-4c43-a1d0-2f1a0a1b9c11";
  const { intakeId } = f.ledger.submitIntake({
    provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "conn", installationId: "inst", conversationId: "cid", conversationKind: "direct",
    messageId: "m-1", sender: { clientId: "app", corpId: "corpA", subjectKind: "staff", subjectId: "id1", displayName: "Ada" },
    agentOwnerId: U1, agentId: f.agent.agentId, agentRevision: f.agent.revision, ingressRobotCode: "robot", text: "hello", inboxId,
  });
  for (let i = 0; i < 300 && !f.ledger.listDeliveries({ intakeId }).some(d => d.kind === "result"); i += 1) { await f.coordinator.tick(); await Bun.sleep(25); }

  // intake row
  const view = f.ledger.getIntake(intakeId)!;
  expect(view).toMatchObject({ outcome: "task", inboxId, correlationId: inboxId });
  expect(view.scopeKey).toMatch(/^[0-9a-f]{64}$/);
  const correlation = view.correlationId;

  // task source_json (raw column) and the task view
  const control = new Database(join(f.root, "control", "personal-tools.sqlite"), { readonly: true });
  const stored = control.query("SELECT source_json, requester_json FROM personal_requests WHERE request_id=?").get(view.requestId!) as { source_json: string; requester_json: string };
  control.close();
  expect(JSON.parse(stored.source_json)).toMatchObject({ provider: "dingtalk", conversationId: "cid", correlationId: correlation });
  expect(JSON.parse(stored.requester_json)).toEqual({ kind: "channel_member", subject_kind: "staff", subject_id: "id1", account_id: U1 });
  expect((await f.service.task(U1, view.requestId!)).request.source.correlationId).toBe(correlation);

  // every trace line
  const lines = readFileSync(join(f.root, "traces", "personal", U1, `${view.requestId}.jsonl`), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(lines.length).toBeGreaterThan(3);
  expect(lines.filter(line => line.correlation_id !== correlation)).toEqual([]);
  expect(lines.map(line => line.kind)).toContain("authority.resolved");

  // outbox rows
  const deliveries = f.ledger.listDeliveries({ intakeId });
  expect(deliveries.length).toBeGreaterThan(0);
  expect(deliveries.map(d => d.correlationId)).toEqual(deliveries.map(() => correlation));

  // the Runtime run (and so the telemetry run row) is keyed by the same id
  expect(f.runCorrelations.length).toBeGreaterThan(0);
  expect(f.runCorrelations.every(id => id === correlation || id.startsWith(`${correlation}:reply:`))).toBe(true);
});
