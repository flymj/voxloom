import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploymentCliVersionWarning, extractCliVersion, probeDeploymentCliVersions, type DeploymentCliVersionProbe } from "../src/plugins/deployment-version-probe.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "cli-version-probe-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The real shape observed from the shipped binary: a1 precedes its version with a telemetry banner and a tag URL. */
const a1Banner = "Telemetry\n---------\na1 会收集使用数据以改进产品体验。\n收集内容：当前登录身份（emp_id）、命令名称、执行耗时、CLI 版本、操作系统。\n  export A1_NO_TELEMETRY=1\na1 version 0.2.72 (2026-09-22)\nhttps://code.alibaba-inc.com/aone/a1/tags/v0.2.72\n";

function fakeCli(name: string, script: string): Pick<DeploymentCliVersionProbe, "path" | "sha256"> {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

for (const [text, want] of [
  ["a1 version 0.2.72 (2026-09-22)", "0.2.72"],
  [a1Banner, "0.2.72"],
  ["https://code.alibaba-inc.com/aone/a1/tags/v0.2.72", "0.2.72"],
  ["Version:        v1.0.62\nEdition:        open\nBuild:          2026-09-16T08:35:04Z\nCommit:         70323e14\nArchitecture:   MCP Static Endpoint Mode\nGo:             1.24+\n", "1.0.62"],
  ["dws version v1.0.62 (70323e14, 2026-09-16T08:35:04Z)", "1.0.62"],
  ["gh version 2.45.0 (2024-02-12)", "2.45.0"],
  ["0.2.72", "0.2.72"],
  ["1.0.0-rc.1", "1.0.0-rc.1"],
  ["no digits here", null],
  // None of these is valid semver, so refusing to read them keeps an unknown build from being reported as a match.
  ["glibc 2.17 and openssl 1.1.1k", null],
  ["ip 1.2.3.4", null],
  ["built 2026-09-16T08:35:04Z", null],
] satisfies [string, string | null][]) {
  test(`extractCliVersion reads ${JSON.stringify(text.slice(text.lastIndexOf("\n") + 1, 44))}`, () => {
    expect(extractCliVersion(text)).toBe(want);
  });
}

test("probe compares the observed build against the manifest allow-list", async () => {
  const matching = fakeCli("match", 'echo "a1 version 0.2.72 (2026-09-22)"');
  const dwsStyle = fakeCli("dws", 'printf "Version:        v1.0.62\\nCommit:         70323e14\\n"');
  const wrong = fakeCli("wrong", 'echo "tool version 9.9.9"');
  const silent = fakeCli("silent", 'echo "this build does not advertise a version"');
  const failingButParses = fakeCli("failing", 'echo "tool version 3.0.0"\nexit 7');
  const slow = fakeCli("slow", 'sleep 5\necho "tool version 1.0.0"');
  const secretive = fakeCli("secretive", 'echo "see https://host.invalid/path?token=PROBE_SECRET_MARKER"\necho "tool version 1.2.3 (2026-01-01)"');
  const toStderrOnly = fakeCli("stderr", 'echo "tool version 4.5.6" 1>&2');
  const probes: DeploymentCliVersionProbe[] = [
    { pluginId: "a1", ...matching, expectedVersions: ["0.2.72"] },
    { pluginId: "dws", ...dwsStyle, expectedVersions: ["1.0.62", "1.0.67"] },
    { pluginId: "wrong", ...wrong, expectedVersions: ["0.2.72"] },
    { pluginId: "silent", ...silent, expectedVersions: ["0.2.72"] },
    { pluginId: "failing", ...failingButParses, expectedVersions: ["3.0.0"] },
    { pluginId: "slow", ...slow, expectedVersions: ["1.0.0"] },
    { pluginId: "secretive", ...secretive, expectedVersions: ["1.2.3"] },
    { pluginId: "stderr", ...toStderrOnly, expectedVersions: ["4.5.6"] },
    // Nothing unverified is executed: a vanished file and a file that drifted are both refused.
    { pluginId: "absent", path: join(root, "absent"), sha256: "0".repeat(64), expectedVersions: ["1.0.0"] },
    { pluginId: "drifted", ...matching, sha256: "f".repeat(64), expectedVersions: ["0.2.72"] },
    // Unpinned plugins are filtered out before any subprocess exists.
    { pluginId: "github", ...matching, expectedVersions: [] },
  ];
  const reports = await probeDeploymentCliVersions(probes, { timeoutMs: 2_000 });
  const byId = new Map(reports.map(report => [report.pluginId, report]));
  expect(reports).toHaveLength(10);
  expect(byId.get("a1")).toMatchObject({ state: "match", observed: "0.2.72", exitCode: 0, timedOut: false, failure: null });
  expect(byId.get("dws")!.state).toBe("match");
  expect(byId.get("wrong")).toMatchObject({ state: "mismatch", observed: "9.9.9" });
  expect(byId.get("silent")).toMatchObject({ state: "unknown", observed: null, exitCode: 0, failure: null });
  // A readable version outranks a nonzero exit: some CLIs still print the build they are.
  expect(byId.get("failing")).toMatchObject({ state: "match", observed: "3.0.0", exitCode: 7 });
  // A killed probe child still carries an exit status, so only the timeout facts are contract-relevant.
  expect(byId.get("slow")).toMatchObject({ state: "unknown", observed: null, timedOut: true, failure: null });
  expect(byId.get("stderr")!.state).toBe("match");
  expect(byId.get("absent")).toMatchObject({ state: "unknown", observed: null, exitCode: null, failure: "invalid" });
  expect(byId.get("drifted")!.failure).toBe("mismatch");
  expect(reports.some(report => report.pluginId === "github")).toBe(false);
});

test("reports and warnings never echo raw CLI output", async () => {
  const secretive = fakeCli("secretive2", 'echo "see https://host.invalid/path?token=PROBE_SECRET_MARKER"\necho "tool version 1.2.3 (2026-01-01)"');
  const [report] = await probeDeploymentCliVersions([{ pluginId: "a1", ...secretive, expectedVersions: ["9.9.9"] }]);
  expect(report!.observed).toBe("1.2.3");
  expect(report!.state).toBe("mismatch");
  const serialized = JSON.stringify(report) + deploymentCliVersionWarning(report!);
  expect(serialized).not.toContain("PROBE_SECRET_MARKER");
  expect(serialized).not.toContain("host.invalid");
  expect(deploymentCliVersionWarning(report!)).toContain("9.9.9");
});

test("warning wording distinguishes match, drift and unreadable builds", async () => {
  const speaking = fakeCli("wording", 'echo "tool version 2.0.0"');
  const [match] = await probeDeploymentCliVersions([{ pluginId: "p", ...speaking, expectedVersions: ["2.0.0", "2.0.1"] }]);
  const [drift] = await probeDeploymentCliVersions([{ pluginId: "p", ...speaking, expectedVersions: ["3.0.0"] }]);
  const [quiet] = await probeDeploymentCliVersions([{ pluginId: "p", ...fakeCli("wording-silent", 'echo "no version"'), expectedVersions: ["3.0.0"] }]);
  const [vanished] = await probeDeploymentCliVersions([{ pluginId: "p", path: join(root, "wording-absent"), sha256: "0".repeat(64), expectedVersions: ["3.0.0"] }]);
  const [unaltered] = await probeDeploymentCliVersions([{ pluginId: "p", ...speaking, sha256: "a".repeat(64), expectedVersions: ["3.0.0"] }]);
  expect(deploymentCliVersionWarning(match!)).toMatch(/cli version 2\.0\.0 matches the manifest pin \(2\.0\.0\|2\.0\.1\)/u);
  expect(deploymentCliVersionWarning(drift!)).toMatch(/does not match the manifest pin .* execution is not blocked/u);
  expect(deploymentCliVersionWarning(quiet!)).toMatch(/cli version unreadable \(exit 0\); expected 3\.0\.0/u);
  expect(deploymentCliVersionWarning(vanished!)).toMatch(/cli version not probed: the bound binary is not a canonical verified file; expected 3\.0\.0/u);
  expect(deploymentCliVersionWarning(unaltered!)).toMatch(/cli version not probed: the bound binary no longer matches its pinned digest/u);
});
