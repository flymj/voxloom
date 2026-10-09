import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { dirname, join } from "node:path";

import { announcementTablesDdl } from "../src/announcements/schema.ts";
import { runCli } from "../src/cli.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { DreamService } from "../src/dream/dream-service.ts";
import type { GenericRunInput } from "../src/runtime/runtime-host.ts";
import { Registry, REGISTRY_SCHEMA_VERSION } from "../src/storage/registry.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Plan 2.10.2 M5 "提示方式设置", "off 的含义" and "成本控制" through the
 * production Dispatcher, Registry migration, CLI and DreamService.
 */

function world() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  let n = 0;
  const mode = (value: "immediate" | "digest" | "off") =>
    fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: value, changedBy: "operator:test" });
  /** A group decision the observer picks up (non-mention, signal text). */
  const decide = async (text: string) => {
    fixture.runtime.knowledgeResult = { kind: "decision", title: text.slice(0, 20), content: text, confidence: 0.95,
      sourceRuntimeRunId: `observer:${n}`, sourceMessageIds: [] };
    fixture.acceptText("g1", `m5p-${++n}`, false, text, "alice");
    await new Dispatcher(fixture.dependencies).tick(Date.now());
  };
  const mention = async (text: string) => {
    fixture.acceptMention("g1", `m5p-${++n}`, text, "alice");
    await new Dispatcher(fixture.dependencies).tick(Date.now());
  };
  const prompts = () => [
    ...fixture.channel.sent.map(item => item.message.text),
    ...fixture.channel.updates.filter(update => update.final).map(update => update.content),
  ].filter(text => text.includes("确认沉淀"));
  return { fixture, installation, store, mode, decide, mention, prompts };
}

test("M5 default: every installation is immediate — new ones, and existing ones after the v49 → v50 migration", () => {
  const { fixture, installation } = world();
  expect(fixture.registry.memoryPrompts(installation.installationId)).toBe("immediate");
  const path = join(dirname(fixture.registry.chatDatabase().filename), "registry.sqlite");
  // An operator announcement from before M5, kept across the rebuild.
  fixture.acceptText("g1", "hello", false, "大家好", "alice");
  fixture.registry.announcements().createDraft({ commandId: "old-cmd", announcementId: "old-ann", agentId: installation.agentId,
    agentRevision: 1, agentDisplayName: "Agent", prompt: "旧广播", body: "旧广播正文", now: 1,
    targets: [{ kind: "conversation", targetId: installation.installationId, installationId: installation.installationId, provider: "dingtalk",
      connectionId: "c1", conversationId: "g1", conversationKind: "group", senderId: "alice", displayName: "g1" }] });
  // Downgrade to the v49 shape: no memory_prompts / memory_model_id / reply_inbox_id, v43 announcement CHECKs.
  const db = new Database(path);
  db.exec(`ALTER TABLE installations DROP COLUMN memory_prompts;
    ALTER TABLE agents DROP COLUMN memory_model_id; ALTER TABLE agent_revisions DROP COLUMN memory_model_id;
    ALTER TABLE outbound DROP COLUMN reply_inbox_id;
    DROP INDEX idx_agent_announcement_events_stream; DROP INDEX idx_agent_announcement_delivery_claim;
    DROP INDEX idx_agent_announcement_robot_rows; DROP INDEX idx_agent_announcements_requests;
    ALTER TABLE agent_announcement_events RENAME TO e_old; ALTER TABLE agent_announcements RENAME TO a_old;
    ALTER TABLE agent_announcement_delivery_schedule RENAME TO s_old;
    ${announcementTablesDdl(false, "v43")}
    INSERT INTO agent_announcement_events SELECT * FROM e_old; INSERT INTO agent_announcements SELECT * FROM a_old;
    INSERT INTO agent_announcement_delivery_schedule SELECT * FROM s_old; DROP TABLE e_old; DROP TABLE a_old; DROP TABLE s_old;
    UPDATE schema_meta SET version=49`);
  expect(() => db.query("UPDATE agent_announcements SET origin='memory_digest'").run()).toThrow();
  const oldMaxSequence = (db.query("SELECT MAX(sequence) AS n FROM agent_announcement_events").get() as { n: number }).n;
  db.close();
  const upgraded = Registry.open(path);
  try {
    expect(upgraded.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION); // v49 → v50 (M5) → current v57 (service profiles)
    expect(upgraded.memoryPrompts(installation.installationId)).toBe("immediate");
    expect(upgraded.getAgent(installation.agentId)!.memoryModelId).toBeNull();
    const raw = new Database(path, { readonly: true });
    const ddl = (raw.query("SELECT sql FROM sqlite_master WHERE name='agent_announcements'").get() as { sql: string }).sql;
    raw.close();
    expect(ddl).toContain("'memory_digest'");
    // The historical announcement and its events survive; new events continue the sequence.
    expect(upgraded.announcements().get("old-ann")).toMatchObject({ origin: "operator", body: "旧广播正文", status: "draft" });
    upgraded.announcements().confirm({ commandId: "old-confirm", announcementId: "old-ann", expectedRevision: 1, now: 2 });
    expect(upgraded.announcements().listEvents("old-ann").at(-1)!.sequence).toBeGreaterThan(oldMaxSequence);
  } finally { upgraded.close(); }
  // A newly bound installation defaults to immediate as well.
  const second = fixture.bind("g2", "Agent 2", "协助群成员。");
  expect(fixture.registry.memoryPrompts(second.installationId)).toBe("immediate");
});

test("M5 setting: operator only, validated and audited; the CLI reads and sets it", async () => {
  const { fixture, installation } = world();
  expect(() => fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: "loud" as "off", changedBy: "x" })).toThrow();
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  const cli = async (...args: string[]) => {
    const result = await runCli(["--data-dir", dataDir, "conversation", "memory-prompts", "--installation", installation.installationId, ...args, "--json"]);
    if (result.code !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  expect(await cli()).toEqual({ installationId: installation.installationId, memoryPrompts: "immediate" });
  expect(await cli("--mode", "digest")).toEqual({ installationId: installation.installationId, memoryPrompts: "digest" });
  expect(fixture.registry.memoryPrompts(installation.installationId)).toBe("digest");
  const raw = new Database(join(dataDir, "registry.sqlite"), { readonly: true });
  const audit = raw.query("SELECT detail_json FROM audit WHERE action='memory_prompts.set'").all() as { detail_json: string }[];
  raw.close();
  expect(audit.map(row => JSON.parse(row.detail_json))).toEqual([{ from: "immediate", to: "digest", changedBy: "operator:cli" }]);
}, 60_000);

test("M5 switching immediate → digest → off → immediate: proactive prompts only in immediate; entries are created in every mode", async () => {
  const { store, mode, decide, prompts, fixture, mention } = world();
  await decide("决定：发布前先跑冒烟 immediatefalcon");
  expect(prompts()).toHaveLength(1);
  mode("digest");
  await decide("决定：周报周五发 digestfalcon");
  mode("off");
  await decide("决定：值班表放共享盘 offfalcon");
  expect(prompts()).toHaveLength(1);
  expect(store.memory().list({ status: "pending" }).map(entry => entry.content)).toEqual(expect.arrayContaining([
    expect.stringContaining("immediatefalcon"), expect.stringContaining("digestfalcon"), expect.stringContaining("offfalcon"),
  ]));
  // off: explicit commands still answer.
  const before = fixture.channel.sent.length;
  fixture.acceptText("g1", "m5p-list", false, "查看群记忆", "alice");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  expect(fixture.channel.sent.slice(before).map(item => item.message.text).join("\n")).toContain("群记忆");
  // The every-5-turns Q&A prompt appended to answers follows the same rule.
  for (let index = 0; index < 5; index++) await mention(`问题 ${index}`);
  expect(prompts()).toHaveLength(1);
  mode("immediate");
  await decide("决定：回滚要双人确认 backfalcon");
  expect(prompts()).toHaveLength(2);
}, 60_000);

test("M5 cost: observer and Dream use memoryModelId, fall back to modelId; the value is carried by agent_revisions", async () => {
  const { fixture, installation, decide } = world();
  await decide("决定：统一用 UTC 记录日志");
  expect(fixture.runtime.knowledgeCalls.at(-1)!.modelId).toBe("fixture:model");
  const before = fixture.registry.getAgent(installation.agentId)!;
  const updated = fixture.registry.updateAgent(installation.agentId, before.revision, { memoryModelId: "fixture:cheap" });
  expect(updated.memoryModelId).toBe("fixture:cheap");
  expect(fixture.registry.getAgentRevision(installation.agentId, updated.revision)!.memoryModelId).toBe("fixture:cheap");
  expect(fixture.registry.getAgentRevision(installation.agentId, before.revision)!.memoryModelId).toBeNull();
  await decide("决定：统一用 UTC 记录指标");
  expect(fixture.runtime.knowledgeCalls.at(-1)!.modelId).toBe("fixture:cheap");
  // Foreground answers keep the Agent model.
  fixture.acceptMention("g1", "m5p-fg", "你好", "alice");
  await new Dispatcher(fixture.dependencies).tick(Date.now());
  expect(fixture.runtime.calls.at(-1)!.modelId).toBe("fixture:model");
  // Dream.
  const dreams: GenericRunInput[] = [];
  const service = new DreamService({ registry: fixture.registry, workspaces: fixture.workspaceManager, runtime: { run: async (input) => {
    dreams.push(input);
    return { correlationId: input.correlationId, runtimeSessionId: "s", runtimeRunId: `run:${input.correlationId}`, status: "completed",
      resultText: JSON.stringify({ summary: "摘要", entries: [] }), errorText: "" };
  } } });
  const current = fixture.registry.getInstallation(installation.installationId)!;
  await service.dream(current, fixture.registry.resolveInstallationAgent(current)!, "2099-01-01");
  expect(dreams.length).toBeGreaterThan(0);
  expect(dreams.every(input => input.modelId === "fixture:cheap")).toBe(true);
  // Clearing it falls back to modelId; the CLI takes "none".
  const dataDir = dirname(fixture.registry.chatDatabase().filename);
  const agent = fixture.registry.getAgent(installation.agentId)!;
  const result = await runCli(["--data-dir", dataDir, "agent", "update", "--agent", agent.agentId, "--expected-revision", String(agent.revision),
    "--memory-model", "none", "--ack", "memoryModelId", "--json"]);
  expect(result.code).toBe(0);
  expect(fixture.registry.getAgent(installation.agentId)!.memoryModelId).toBeNull();
}, 60_000);
