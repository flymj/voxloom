import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  presentProvisions,
  readProvisionsRoot,
  withKnowledgeProvision,
  writeProvisionsRoot,
  type KnowledgeProvisionInput,
} from "../src/config/provisions.ts";

const roots: string[] = [];
const accountId = "11111111-1111-4111-8111-111111111111";
const sourceModule = () => import("../src/knowledge/knowledge-provision-source.ts");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function root(): string {
  const value = mkdtempSync(join(tmpdir(), "voxloom-knowledge-source-"));
  roots.push(value);
  return value;
}

function provision(source: KnowledgeProvisionInput["source"]) {
  return {
    knowledgeId: "docs",
    label: "Docs",
    source,
    kbIds: ["kb-one"],
    groupIds: ["group-one"],
  };
}

test("canonical source schema is a strict platform/account discriminated union", async () => {
  const { knowledgeProvisionSourceSchema, knowledgeSourceKey } = await sourceModule();
  const platform = { kind: "platform" } as const;
  const account = { kind: "account", accountId } as const;
  expect(knowledgeProvisionSourceSchema.parse(platform)).toEqual(platform);
  expect(knowledgeProvisionSourceSchema.parse(account)).toEqual(account);
  expect(knowledgeSourceKey(platform)).toBe("platform");
  expect(knowledgeSourceKey(account)).toBe(`account:${accountId}`);
  expect(knowledgeProvisionSourceSchema.safeParse({ accountId }).success).toBe(false);
  expect(knowledgeProvisionSourceSchema.safeParse({ kind: "platform", accountId }).success).toBe(false);
  expect(knowledgeProvisionSourceSchema.safeParse({ kind: "account", accountId, extra: true }).success).toBe(false);
  expect(knowledgeProvisionSourceSchema.safeParse({ kind: "account" }).success).toBe(false);
});

test("decoder alone upgrades the exact legacy disk source and never invents a platform account", async () => {
  const { decodeKnowledgeProvisionSource, knowledgeSourceAccountId } = await sourceModule();
  expect(decodeKnowledgeProvisionSource({ accountId })).toEqual({ kind: "account", accountId });
  expect(decodeKnowledgeProvisionSource({ kind: "platform" })).toEqual({ kind: "platform" });
  expect(knowledgeSourceAccountId({ kind: "platform" })).toBeNull();
  expect(knowledgeSourceAccountId({ kind: "account", accountId })).toBe(accountId);
  expect(decodeKnowledgeProvisionSource({ accountId, kind: "account" })).toEqual({ kind: "account", accountId });
  expect(() => decodeKnowledgeProvisionSource({ accountId, extra: true })).toThrow();
  expect(() => decodeKnowledgeProvisionSource(null)).toThrow();
});

test("source guards narrow account identity and compare canonical source keys", async () => {
  const {
    isAccountKnowledgeProvisionSource,
    isPlatformKnowledgeProvisionSource,
    sameKnowledgeProvisionSource,
  } = await sourceModule();
  const platform = { kind: "platform" } as const;
  const account = { kind: "account", accountId } as const;
  expect(isPlatformKnowledgeProvisionSource(platform)).toBe(true);
  expect(isPlatformKnowledgeProvisionSource(account)).toBe(false);
  expect(isAccountKnowledgeProvisionSource(account)).toBe(true);
  expect(isAccountKnowledgeProvisionSource(platform)).toBe(false);
  expect(sameKnowledgeProvisionSource(account, { kind: "account", accountId })).toBe(true);
  expect(sameKnowledgeProvisionSource(account, platform)).toBe(false);
});

test("root disk reads upgrade legacy account sources while DTOs expose only canonical source", async () => {
  const directory = root();
  writeFileSync(join(directory, "provisions.json"), JSON.stringify({
    schemaVersion: 1,
    revision: 7,
    providers: [],
    channels: [],
    knowledge: [provision({ accountId })],
    defaultModel: null,
  }));
  const payload = readProvisionsRoot(directory);
  expect(payload.knowledge[0]?.source).toEqual({ kind: "account", accountId });
  const dto = presentProvisions(payload).knowledge[0];
  expect(dto).toEqual({
    knowledgeId: "docs",
    label: "Docs",
    source: { kind: "account", accountId },
    kbIds: ["kb-one"],
    groupIds: ["group-one"],
    distributedAccounts: 0,
  });
  expect(dto).not.toHaveProperty("sourceAccountId");
});

test("new writes persist canonical platform and account sources", async () => {
  const directory = root();
  const platform = withKnowledgeProvision(readProvisionsRoot(directory), provision({ kind: "platform" }));
  const account = withKnowledgeProvision(platform, {
    ...provision({ kind: "account", accountId }),
    knowledgeId: "account-docs",
  });
  writeProvisionsRoot(directory, account);
  const raw = JSON.parse(readFileSync(join(directory, "provisions.json"), "utf8")) as {
    knowledge: Array<{ source: unknown }>;
  };
  expect(raw.knowledge.map((entry) => entry.source)).toEqual([
    { kind: "platform" },
    { kind: "account", accountId },
  ]);
  expect(JSON.stringify(raw.knowledge[0])).not.toContain(accountId);
  expect(presentProvisions(account).knowledge[0]?.source).toEqual({ kind: "platform" });
});

test("legacy internal mutator and write fixtures are normalized without preserving the legacy shape", async () => {
  const directory = root();
  const updated = withKnowledgeProvision(readProvisionsRoot(directory), provision({ accountId }));
  expect(updated.knowledge[0]?.source).toEqual({ kind: "account", accountId });
  writeProvisionsRoot(directory, {
    ...updated,
    knowledge: [provision({ accountId })],
  });
  expect(readProvisionsRoot(directory).knowledge[0]?.source).toEqual({ kind: "account", accountId });
  expect(readFileSync(join(directory, "provisions.json"), "utf8")).toContain('"kind": "account"');
  expect(readFileSync(join(directory, "provisions.json"), "utf8")).not.toContain('"sourceAccountId"');
});
