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

test("candidate doctor gates the service's effective coding executor", () => {
  // The gate reads the executor the service actually runs with, defaulting to
  // runtime, instead of hard-coding aerie.
  expect(script).toContain(
    "systemctl --user show voxloom.service -p Environment --value",
  );
  expect(script).toContain("s/^VOXLOOM_CODING_EXECUTOR=//p");
  expect(script).toContain("effective_executor:-runtime");
  // Aerie is only forced when it is the effective executor.
  expect(script).toContain(
    'VOXLOOM_CODING_EXECUTOR=aerie VOXLOOM_AERIE_BINARY="${REMOTE_AERIE_BIN}.next" "${REMOTE_BIN}.next" --data-dir',
  );
  expect(script).toContain("EFFECTIVE_EXECUTOR=");
  expect(script).toContain("const expected = process.env.EFFECTIVE_EXECUTOR;");
  expect(script).toContain(
    'coding?.kind !== expected || coding?.status !== "ready"',
  );
  expect(script).toContain('expected === "aerie" &&');
  expect(script).toContain("Aerie Runtime revision mismatch");
  // The old hard-coded aerie-only gate must be gone.
  expect(script).not.toContain(
    'coding?.kind !== "aerie" || coding?.status !== "ready"',
  );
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

test("rollback restores the pre-deploy data backup so the previous binary can start", () => {
  // A schema rollback also needs tenant and chat-worker registries, not just
  // the platform registry: the previous binary rejects a newer schema.
  expect(script).toContain("backup_complete=1");
  expect(script).toContain('find "${REMOTE_DATA_DIR}/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('find "${REMOTE_DATA_DIR}/chat-sandboxes/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('find "\\$backup_dir/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('if test ! -e "\\$backup_dir/users/\\$relative"; then');
  expect(script).toContain('find "\\$backup_dir/chat-sandboxes/users" -type f -name \'registry.sqlite*\' -print0');
  expect(script).toContain('if test ! -e "\\$backup_dir/chat-sandboxes/users/\\$relative"; then');
  expect(script).toContain('candidate-only-chat-sandboxes/users/');
  // The failure trap clears stale journals and restores the backed-up data.
  expect(script).toContain(
    'rm -f "${REMOTE_DATA_DIR}/registry.sqlite-wal" "${REMOTE_DATA_DIR}/registry.sqlite-shm"',
  );
  expect(script).toContain("backup_complete:-0");

  const trapStart = script.indexOf("rollback_on_failure()");
  const trapEnd = script.indexOf("trap rollback_on_failure EXIT");
  const restore = script.indexOf(
    'rm -f "${REMOTE_DATA_DIR}/registry.sqlite-wal"',
  );
  expect(trapStart).toBeGreaterThan(-1);
  expect(restore).toBeGreaterThan(trapStart);
  expect(restore).toBeLessThan(trapEnd);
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
