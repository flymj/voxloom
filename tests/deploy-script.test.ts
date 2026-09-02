import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const script = readFileSync(
  join(import.meta.dir, "..", "scripts", "deploy-remote.sh"),
  "utf8",
);

test("deployment pins the build runtime and stages both unified binaries", () => {
  expect(script).toContain("BUN_VERSION=\"${VOXLOOM_BUILD_BUN_VERSION:-1.3.14}\"");
  expect(script).toContain("install-local.ts --bin \"${REMOTE_AERIE_BIN}.next\"");
  expect(script).toContain("mv -f \"${REMOTE_AERIE_BIN}.next\" \"${REMOTE_AERIE_BIN}\"");
  expect(script).toContain("Aerie Runtime revision mismatch");
});

test("candidate doctor validates the staged Aerie binary before replacement", () => {
  expect(script).toContain(
    'VOXLOOM_CODING_EXECUTOR=aerie VOXLOOM_AERIE_BINARY="${REMOTE_AERIE_BIN}.next" "${REMOTE_BIN}.next" --data-dir',
  );
  expect(script).toContain('coding?.kind !== "aerie" || coding?.status !== "ready"');
});

test("post-deploy doctor accepts the default Runtime and keeps explicit Aerie strict", () => {
  expect(script).toContain(
    'coding.kind !== "runtime" && coding.kind !== "aerie"',
  );
  expect(script).toContain('coding.kind === "aerie" &&');
  expect(script).toContain("Aerie Runtime revision mismatch");
});

test("deployment waits through activation and restores both binaries on failure", () => {
  expect(script.match(/for attempt in \\\$\(seq 1 30\); do/g)).toHaveLength(2);
  expect(script).not.toContain("sleep 3");
  expect(script).toContain("cp -a \"${REMOTE_BIN}.previous\" \"${REMOTE_BIN}\"");
  expect(script).toContain("cp -a \"${REMOTE_AERIE_BIN}.previous\" \"${REMOTE_AERIE_BIN}\"");
});

test("deployment still validates doctor JSON when historical diagnostics exit non-zero", () => {
  expect(script).toContain("doctor_status=0");
  expect(script).toContain("doctor_status=\"\\$?\"");
  expect(script).toContain("doctor reported non-release diagnostics");
});

test("deployment rejects effective registry configuration drift across restart", () => {
  const capture = script.indexOf("registry_continuity_before=");
  const stopReaders = script.lastIndexOf(
    "systemctl --user stop voxloom-console.service voxloom.service",
    capture,
  );
  const restart = script.indexOf(
    "systemctl --user start voxloom.service voxloom-console.service",
    capture,
  );
  const verify = script.indexOf(
    '"\\$registry_continuity_before"',
    restart,
  );

  expect(capture).toBeGreaterThan(stopReaders);
  expect(restart).toBeGreaterThan(capture);
  expect(verify).toBeGreaterThan(restart);
});

test("deployment rejects intake event or projection incompatibility", () => {
  expect(script).toContain('intake?.eventSchemaSupport !== "ready"');
  expect(script).toContain('intake?.projection?.lag !== 0');
  expect(script).toContain('item.intakeProjection?.lag !== 0');
  expect(script).toContain("intake projection gate failed");
});

test("deployment accepts the event-sourced delivery repair report", () => {
  expect(script).toContain(
    'report.schemaVersion !== "voxloom.coding-projection-repair.v2"',
  );
  expect(script).toContain("report.repairedDeliveryCount");
  expect(script).toContain("report.repairedLegacyScheduleCount");
});
