import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolvePaths, type VoxLoomPaths } from "../src/config/paths.ts";
import { runDoctor, type DoctorReport } from "../src/doctor.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const ENDPOINT = "https://api.qoder.com/api/v1/cloud";
const TOKEN = "pat_live_doctorprobe0987654321zz";
const MISSING_TOKEN_ISSUE = "QCA endpoint is configured but VOXLOOM_QCA_PAT is not set";

const roots: string[] = [];
const registries: Registry[] = [];

afterEach(() => {
  delete process.env.VOXLOOM_QCA_ENDPOINT;
  delete process.env.VOXLOOM_QCA_PAT;
  for (const registry of registries.splice(0)) registry.close();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

beforeEach(() => {
  delete process.env.VOXLOOM_QCA_ENDPOINT;
  delete process.env.VOXLOOM_QCA_PAT;
});

function fixture(): {
  paths: VoxLoomPaths;
  registry: Registry;
  credentials: CredentialStore;
} {
  const root = mkdtempSync(join(tmpdir(), "voxloom-qca-doctor-"));
  roots.push(root);
  const paths = resolvePaths(root);
  mkdirSync(paths.runtimeDataDir, { recursive: true });
  writeFileSync(
    join(paths.runtimeDataDir, "runtime-models.json"),
    JSON.stringify({
      schema_version: "flyclaw.runtime.models.v1",
      providers: { fixture: { label: "Fixture" } },
      catalog: {
        "fixture:model": {
          id: "fixture:model",
          provider: "fixture",
          label: "Fixture",
          capabilities: ["text_generation"],
        },
      },
    }),
    "utf8",
  );
  const registry = Registry.open(paths.registryDb);
  registries.push(registry);
  return {
    paths,
    registry,
    credentials: CredentialStore.open(paths.credentialsFile),
  };
}

async function doctorReport(): Promise<DoctorReport> {
  const value = fixture();
  return await runDoctor(value.paths, value.registry, value.credentials, false);
}

test("doctor reports an unconfigured QCA plane as unused and adds no issue", async () => {
  const report = await doctorReport();
  expect(report.qca.kind).toBe("qca");
  expect(report.qca.status).toBe("unused");
  expect(report.qca.endpointConfigured).toBe(false);
  expect(report.qca.issues).toEqual([]);
  expect(report.issues.filter((issue) => issue.includes("QCA"))).toEqual([]);
  expect(report.issues).not.toContain(MISSING_TOKEN_ISSUE);
});

test("the doctor verdict is unaffected by an unconfigured QCA plane", async () => {
  const report = await doctorReport();
  const nonQcaIssues = report.issues.filter((issue) => !issue.includes("QCA"));
  expect(nonQcaIssues).toEqual([]);
  expect(report.ok).toBe(true);
});

test("doctor folds a configured QCA endpoint without a token into its issues", async () => {
  process.env.VOXLOOM_QCA_ENDPOINT = ENDPOINT;
  const report = await doctorReport();
  expect(report.qca.status).toBe("failed");
  expect(report.qca.endpointConfigured).toBe(true);
  expect(report.qca.tokenConfigured).toBe(false);
  expect(report.issues).toContain(MISSING_TOKEN_ISSUE);
  expect(report.ok).toBe(false);
});

test("the QCA token never reaches the serialized doctor report", async () => {
  process.env.VOXLOOM_QCA_PAT = TOKEN;
  const report = await doctorReport();
  expect(report.qca.tokenConfigured).toBe(true);
  expect(JSON.stringify(report)).not.toContain(TOKEN);
});

test("doctor --deep is refused when localExecution is disabled; plain doctor is unaffected", async () => {
  const value = fixture();
  const { writeSettings } = await import("../src/config/settings.ts");
  writeSettings(value.paths, { isolation: { localExecution: "disabled" } });
  await expect(runDoctor(value.paths, value.registry, value.credentials, true)).rejects.toThrow(/doctor --deep is refused: localExecution is disabled/);
  const report = await runDoctor(value.paths, value.registry, value.credentials, false);
  expect(report).toBeDefined();
});
