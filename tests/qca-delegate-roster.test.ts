import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildRemoteDelegateRoster,
  pinRemoteDelegate,
  type QcaDelegateProbe,
} from "../src/qca/delegate-roster.ts";
import { CAPABILITY_MISSING_TEXT } from "../src/accounts/agent-capability.ts";
import { DEFAULT_PUBLIC_PATH_POLICY } from "../src/presentation/public-path-policy.ts";
import type { AgentDefinition } from "../src/domain.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
const registries: Registry[] = [];

function openRegistry(): Registry {
  const root = mkdtempSync(join(tmpdir(), "voxloom-roster-"));
  roots.push(root);
  const registry = Registry.open(join(root, "registry.sqlite"));
  registries.push(registry);
  return registry;
}

afterEach(() => {
  while (registries.length > 0) registries.pop()?.close();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function qcaAgent(
  registry: Registry,
  displayName: string,
  intro: string,
  instructions = "Private remote instructions.",
): AgentDefinition {
  return registry.createAgent({
    displayName,
    instructions,
    serviceProfile: { portrait: "robot", specialty: "", tagline: "", intro: intro.slice(0, 600), example: "" },
    modelId: "fixture:model",
    kind: "qca",
    qcaAgentId: "agent_00o8tennlspa8gg24bn9",
    qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
  });
}

describe("buildRemoteDelegateRoster", () => {
  test("lists only enabled qca Agents, sorted by agentId", async () => {
    const registry = openRegistry();
    const created: AgentDefinition[] = [];
    for (const displayName of ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"]) {
      created.push(qcaAgent(registry, displayName, `${displayName} 号远端执行者。`));
      // listAgents orders by created_at first, so the sleep forces a distinct
      // millisecond per Agent and makes creation order the order the roster
      // receives. Without it, same-millisecond ties break by agent_id in SQL
      // and removing the roster's .sort() becomes undetectable. Eight Agents
      // leave a 1/8! chance that creation order already matches agentId order.
      await Bun.sleep(2);
    }
    registry.createAgent({
      displayName: "本地",
      instructions: "本地 Agent。",
      modelId: "fixture:model",
    });
    const disabled = qcaAgent(registry, "停用", "已停用的远端执行者。");
    registry.setAgentEnabled(disabled.agentId, false, disabled.revision);

    const roster = buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY);
    const ids = roster.map((entry) => entry.agentId);

    expect(ids).toEqual([...ids].sort((left, right) => left.localeCompare(right)));
    expect([...ids].sort()).toEqual(created.map((agent) => agent.agentId).sort());
    expect(roster.map((entry) => entry.displayName)).toEqual(
      ids.map((id) => created.find((agent) => agent.agentId === id)!.displayName),
    );
  });

  test("truncates a long public profile into a bounded summary", () => {
    const registry = openRegistry();
    qcaAgent(registry, "远端专家", "审".repeat(600));
    const roster = buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY);
    expect(Array.from(roster[0]!.summary)).toHaveLength(240);
  });

  test("summarises from the public profile and never from the private instructions", () => {
    const registry = openRegistry();
    qcaAgent(registry, "远端专家", "做许可证审查。", "SECRET-INSTRUCTIONS 只给本 Agent");
    qcaAgent(registry, "空白专家", "", "SECRET-INSTRUCTIONS 只给本 Agent");
    const roster = buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY);
    expect(roster.map((entry) => entry.summary).sort()).toEqual(["做许可证审查。", CAPABILITY_MISSING_TEXT].sort());
    expect(JSON.stringify(roster)).not.toContain("SECRET");
  });

  test("clips a display name that sanitization expanded past the bound", () => {
    const registry = openRegistry();
    // agentCreateSchema caps displayName at 120 (domain.ts:100), the same bound
    // DISPLAY_NAME_MAXIMUM clips to, so the clip looks unreachable. Sanitization
    // can expand instead of shrink: #sanitizePath swaps a matched absolute path
    // for "本地文件", four characters for as few as two. The clip is what
    // keeps the entry inside the bound the prompt budget was sized against.
    qcaAgent(registry, `${"A".repeat(117)} /a`, "远端执行者。");
    const roster = buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY);
    expect(Array.from(roster[0]!.displayName)).toHaveLength(120);
  });

  test("returns nothing when no qca Agent exists", () => {
    const registry = openRegistry();
    registry.createAgent({
      displayName: "本地",
      instructions: "本地 Agent。",
      modelId: "fixture:model",
    });
    expect(buildRemoteDelegateRoster(registry, DEFAULT_PUBLIC_PATH_POLICY)).toEqual([]);
  });
});

describe("pinRemoteDelegate", () => {
  const probeWith = (
    agents: Array<{ id: string; version: number }>,
    environments: string[],
  ): QcaDelegateProbe => ({
    listAgents: async () => agents.map((agent) => ({
      id: agent.id,
      name: "remote",
      description: "",
      version: agent.version,
    })),
    listEnvironments: async () => environments.map((id) => ({ id, name: "env" })),
  });

  test("freezes a delegate at the version the platform reports", async () => {
    const registry = openRegistry();
    const agent = qcaAgent(registry, "远端专家", "远端执行者。");
    const delegate = await pinRemoteDelegate({
      probe: probeWith(
        [{ id: "agent_00o8tennlspa8gg24bn9", version: 7 }],
        ["env_00o8t90v62cxtaibrvv3"],
      ),
      agent,
    });
    expect(delegate).toEqual({
      agentId: agent.agentId,
      displayName: "远端专家",
      agentRevision: agent.revision,
      qcaAgentId: "agent_00o8tennlspa8gg24bn9",
      qcaAgentVersion: 7,
      qcaEnvironmentId: "env_00o8t90v62cxtaibrvv3",
      qcaSessionId: "",
    });
  });

  test("returns null when the platform does not list the referenced agent", async () => {
    const registry = openRegistry();
    const agent = qcaAgent(registry, "远端专家", "远端执行者。");
    expect(await pinRemoteDelegate({
      probe: probeWith([], ["env_00o8t90v62cxtaibrvv3"]),
      agent,
    })).toBeNull();
  });

  test("returns null when the platform does not list the referenced environment", async () => {
    const registry = openRegistry();
    const agent = qcaAgent(registry, "远端专家", "远端执行者。");
    expect(await pinRemoteDelegate({
      probe: probeWith([{ id: "agent_00o8tennlspa8gg24bn9", version: 7 }], []),
      agent,
    })).toBeNull();
  });
});
