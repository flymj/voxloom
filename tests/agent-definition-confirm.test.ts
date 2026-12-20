// A schedule confirmation pins 指令 and 人设, not the numeric revision, timestamps, or account shared instructions.
// The same unchanged Agent can be confirmed twice. A real definition edit between proposal and approval is still stale.
import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";
import type { AdminExecutionPort } from "../src/accounts/personal-tools/admin-protocol.ts";
import { proposalOf } from "../src/accounts/personal-tools/admin-port.ts";
import type { SelfExecutionPort } from "../src/accounts/personal-tools/self-protocol.ts";
import { PersonalToolsService, type PersonalExecutorLink, type PersonalToolsServiceOptions } from "../src/accounts/personal-tools/service.ts";
import { agentDefinitionDrifted, agentDefinitionFingerprint, fingerprintOwnedAgent } from "../src/control/agent-definition.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { Registry } from "../src/storage/registry.ts";

const A = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });
const until = async (check: () => boolean | Promise<boolean>) => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await Bun.sleep(10); } throw new Error("timeout"); };
const ctx = (callId: string) => ({ signal: new AbortController().signal, deadlineAt: Date.now() + 30_000, runId: "run-1", callId });

const profile = {
  portrait: "engineering" as const, specialty: "调度", tagline: "tag", intro: "intro", example: "example",
  strengths: ["先做", "后记"], examples: ["一例"], cardFacts: "profile" as const,
};

describe("agent definition fingerprint", () => {
  test("hashes instructions and persona only, and ignores key order, revision, and unrelated fields", () => {
    const base = agentDefinitionFingerprint({ instructions: "正文与指令", serviceProfile: profile });
    const reversed = {
      cardFacts: profile.cardFacts, examples: profile.examples, strengths: profile.strengths,
      example: profile.example, intro: profile.intro, tagline: profile.tagline, specialty: profile.specialty, portrait: profile.portrait,
    };
    const noisy = { instructions: "正文与指令", serviceProfile: reversed, revision: 9, updatedAt: 1, enabled: false, modelId: "other", skills: ["x"], displayName: "别名" };
    expect(agentDefinitionFingerprint(noisy)).toBe(base);
    expect(agentDefinitionFingerprint({ instructions: "正文与指令", serviceProfile: { ...profile, specialty: "另一人设" } })).not.toBe(base);
    expect(agentDefinitionFingerprint({ instructions: "正文与指令", serviceProfile: { ...profile, strengths: ["后记", "先做"] } })).not.toBe(base);
    expect(agentDefinitionFingerprint({ instructions: "改过的指令", serviceProfile: profile })).not.toBe(base);
    expect(fingerprintOwnedAgent(undefined, "a")).toBeUndefined();
    expect(fingerprintOwnedAgent([{ agentId: "a" }], "a")).toBeUndefined();
    expect(agentDefinitionDrifted(undefined, () => [], "a")).toBe(false);
    expect(agentDefinitionDrifted(base, undefined, "a")).toBe(false);
    expect(agentDefinitionDrifted(base, () => { throw new Error("down"); }, "a")).toBe(true);
    expect(agentDefinitionDrifted(base, () => [{ agentId: "a", instructions: "正文与指令", serviceProfile: reversed }], "a")).toBe(false);
    expect(agentDefinitionDrifted(base, () => [{ agentId: "a", instructions: "改过的指令", serviceProfile: profile }], "a")).toBe(true);
  });

  test("proposalOf keeps a host fingerprint and drops anything that is not one", () => {
    const item = { key: "k", label: "l", before: "a", after: "b" };
    const fingerprint = "ab".repeat(32);
    const kept = proposalOf({ tool: "create_schedule", args: {}, summary: "s", items: [item], definitionFingerprint: fingerprint }, "create_schedule");
    expect(kept?.definitionFingerprint).toBe(fingerprint);
    const dropped = proposalOf({ tool: "create_schedule", args: {}, summary: "s", items: [item], definitionFingerprint: "not-a-digest" }, "create_schedule");
    expect(dropped?.definitionFingerprint).toBeUndefined();
  });
});

describe("create_schedule confirmation", () => {
  function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-definition-confirm-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const paths = resolvePaths(root);
    writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [
      { providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:1", apiKey: "key", apiFormat: "openai", models: ["model", "other"], sharedModels: ["model", "other"] },
    ] });
    const registry = Registry.open(paths.registryDb); cleanups.push(() => registry.close());
    const agent = registry.createAgent({ displayName: "Assistant", modelId: "fixture.model", instructions: "Be brief.", serviceProfile: profile, thinkingEffort: "low" });
    const held = { self: null as SelfExecutionPort | null, admin: null as AdminExecutionPort | null };
    const link: PersonalExecutorLink = {
      isLive: () => true,
      dispatchRun: async (run) => { held.self = run.self ?? null; held.admin = run.admin ?? null; return { runRef: "ref-1", runtimeRunId: "rt-1", taskId: "task-1" }; },
      resumeRun: async () => ({ runtimeRunId: "rt-1", taskId: "task-1" }),
      runStatus: async () => ({ status: "completed" }), cancelRun: async () => {}, awaitRun: () => new Promise(() => {}), releaseRun: () => {},
    };
    // Same rule as the host resolver: revision 0 is the current local Agent; a pin of 1 or more must still match.
    const options: PersonalToolsServiceOptions = {
      platformRoot: root, isUserEnabled: () => true,
      resolveAgent: (_userId, selected) => {
        const current = registry.getAgent(selected.agentId);
        if (current === null || current.kind !== "local") return null;
        if (selected.revision >= 1 && current.revision !== selected.revision) throw new PersonalControlError("CONFLICT");
        return { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] };
      },
      execution: { paths, loadAgent: (_p: unknown, ref: { agentId: string }) => registry.getAgent(ref.agentId), executor: { link: () => link, boundaryVerified: () => true } },
    };
    const service = new PersonalToolsService(options);
    cleanups.push(() => service.close());
    service.executorCallbacks();
    service.setAdmin({
      tenant: null,
      context: principal => ({
        principal, service,
        agents: { list: () => [{ agentId: agent.agentId }], get: () => { const current = registry.getAgent(agent.agentId); return current === null ? null : { revision: current.revision, name: current.displayName }; } },
        ownedAgents: () => { const current = registry.getAgent(agent.agentId); return current === null ? [] : [current]; },
      }) as never,
    });
    const start = async () => {
      const id = (await service.createTask(A, { agent: { ownerAccountId: A, agentId: agent.agentId, revision: agent.revision }, input: "Task", idempotencyKey: randomUUID() })).request.requestId;
      await until(() => held.admin !== null);
      return { id, admin: held.admin! };
    };
    return { service, registry, agent, start };
  }

  const scheduleArgs = (agentId: string, message: string) => ({ ref: `${A}/${agentId}`, message, schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" } });

  async function propose(admin: AdminExecutionPort, agentId: string, message: string) {
    return admin.invoke("create_schedule", scheduleArgs(agentId, message), ctx(message));
  }

  test("two confirms of an unchanged definition apply; a real instruction or persona edit is stale", async () => {
    const f = fixture();
    const run = await f.start();
    const shared = f.service.setSharedInstructions(A, f.service.sharedInstructions(A).revision, "账号级共享指令");
    expect(shared.revision).toBeGreaterThan(1);

    const first = propose(run.admin, f.agent.agentId, "每日三省");
    await until(() => f.service.changesOfRun(A, run.id).some(change => change.state === "pending"));
    const firstChange = f.service.changesOfRun(A, run.id).find(change => change.state === "pending")!;
    expect(await f.service.decideChange(A, firstChange.changeId, "approve")).toMatchObject({ state: "applied" });
    expect(await first).toMatchObject({ ok: true, payload: { status: "applied" } });
    expect(f.service.schedules().list(A)).toHaveLength(1);

    const second = propose(run.admin, f.agent.agentId, "每日三省 再次");
    await until(() => f.service.changesOfRun(A, run.id).some(change => change.state === "pending"));
    const live = f.registry.getAgent(f.agent.agentId)!;
    // Revision, updated_at, enablement, display name, model, and shared instructions all move. 指令 and 人设 do not.
    const disabled = f.registry.setAgentEnabled(f.agent.agentId, false, live.revision);
    const enabled = f.registry.setAgentEnabled(f.agent.agentId, true, disabled.revision);
    const renamed = f.registry.updateAgent(f.agent.agentId, enabled.revision, { displayName: "Renamed", modelId: "fixture.other" });
    expect(renamed.revision).toBeGreaterThan(f.agent.revision);
    expect(renamed.instructions).toBe(f.agent.instructions);
    expect(renamed.serviceProfile).toEqual(f.agent.serviceProfile);
    f.service.setSharedInstructions(A, shared.revision, "账号级共享指令已更新");
    expect(() => f.service.assertScheduleCreate(A, { ownerAccountId: A, agentId: f.agent.agentId, revision: f.agent.revision })).toThrow(PersonalControlError);
    expect(() => f.service.assertScheduleCreate(A, { ownerAccountId: A, agentId: f.agent.agentId, revision: 0 })).not.toThrow();
    const secondChange = f.service.changesOfRun(A, run.id).find(change => change.state === "pending")!;
    expect(await f.service.decideChange(A, secondChange.changeId, "approve")).toMatchObject({ state: "applied" });
    expect(await second).toMatchObject({ ok: true, payload: { status: "applied" } });
    expect(f.service.schedules().list(A).map(row => row.message).sort()).toEqual(["每日三省", "每日三省 再次"]);

    const instructions = propose(run.admin, f.agent.agentId, "指令已改");
    await until(() => f.service.changesOfRun(A, run.id).some(change => change.state === "pending"));
    const beforeInstructions = f.registry.getAgent(f.agent.agentId)!;
    f.registry.updateAgent(f.agent.agentId, beforeInstructions.revision, { instructions: "A real instruction change." });
    const instructionChange = f.service.changesOfRun(A, run.id).find(change => change.state === "pending")!;
    expect(await f.service.decideChange(A, instructionChange.changeId, "approve")).toMatchObject({ state: "stale" });
    expect(await instructions).toMatchObject({ ok: true, payload: { status: "stale" } });
    expect(f.service.schedules().list(A)).toHaveLength(2);

    const persona = propose(run.admin, f.agent.agentId, "人设已改");
    await until(() => f.service.changesOfRun(A, run.id).some(change => change.state === "pending"));
    const beforePersona = f.registry.getAgent(f.agent.agentId)!;
    f.registry.updateAgent(f.agent.agentId, beforePersona.revision, { serviceProfile: { ...beforePersona.serviceProfile, specialty: "真正改过的人设" } });
    const personaChange = f.service.changesOfRun(A, run.id).find(change => change.state === "pending")!;
    expect(await f.service.decideChange(A, personaChange.changeId, "approve")).toMatchObject({ state: "stale" });
    expect(await persona).toMatchObject({ ok: true, payload: { status: "stale" } });
    expect(f.service.schedules().list(A)).toHaveLength(2);
  });
});
