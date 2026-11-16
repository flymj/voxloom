import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_HELP, runCli } from "../src/cli.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { parseDuration, parseQuietHours } from "../src/agent-attention-cli.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "voxloom-attention-cli-")); roots.push(dataDir);
  const run = (...args: string[]) => runCli(["--data-dir", dataDir, ...args]);
  const created = await run("agent", "add", "--name", "Pace", "--model", "fixture:a", "--instructions", "v1", "--json");
  expect(created.code).toBe(0);
  const schedule = (): string => { const control = PersonalControlStore.open(dataDir, { isUserEnabled: () => true }); try {
    return control.schedules().create({ userId: "u1", ownerAccountId: "u1", agentId: "tenant-agent", message: "m", schedule: { kind: "daily", time: "09:00", timezone: "Asia/Shanghai" }, destination: { kind: "task_page" }, createdFromRequestId: "r", now: Date.now() }).scheduleId;
  } finally { control.close(); } };
  return { run, schedule, agentId: (JSON.parse(created.stdout) as { agentId: string }).agentId };
}

test("durations and quiet hours parse strictly", () => {
  expect(parseDuration("24h", "hours", "--x")).toBe(24); expect(parseDuration("1d", "hours", "--x")).toBe(24); expect(parseDuration("90m", "minutes", "--x")).toBe(90); expect(parseDuration("2h", "minutes", "--x")).toBe(120);
  for (const bad of ["90m", "0h", "h", "5", "1.5h", "-1h"]) expect(() => parseDuration(bad, "hours", "--x")).toThrow();
  expect(parseQuietHours("22:00-07:00")).toEqual({ start: "22:00", end: "07:00" }); expect(parseQuietHours("off")).toBeNull();
  expect(() => parseQuietHours("22-07")).toThrow();
});

test("get shows defaults; set round-trips with JSON and text output; reset and refusals", async () => {
  const { run, agentId } = await setup();
  expect(CLI_HELP).toContain("agent attention get|set");
  const first = JSON.parse((await run("agent", "attention", "get", agentId, "--json")).stdout);
  expect(first).toMatchObject({ scope: "agent", ref: `platform/${agentId}`, revision: 0, sources: { quietHours: "default" }, policy: { quietHours: null } });
  const set = await run("agent", "attention", "set", agentId, "--quiet-hours", "22:00-07:00", "--timezone", "Asia/Shanghai", "--repeat-window", "48h", "--merge-window", "off", "--json");
  expect(set.code).toBe(0);
  expect(JSON.parse(set.stdout)).toMatchObject({ written: true, view: { policy: { quietHours: { start: "22:00", end: "07:00", timezone: "Asia/Shanghai" }, repeatSuppression: { enabled: true, windowHours: 48 }, mergeWindow: { enabled: false } },
    sources: { quietHours: "agent", repeatSuppression: "agent", mergeWindow: "agent" } } });
  const text = await run("agents", "attention", "get", agentId);
  expect(text.stdout).toContain("22:00–07:00（Asia/Shanghai）"); expect(text.stdout).toContain("[agent]");
  // --timezone alone keeps the stored window; a bad value is a usage error and changes nothing.
  expect(JSON.parse((await run("agent", "attention", "set", agentId, "--timezone", "UTC", "--json")).stdout).view.policy.quietHours).toEqual({ start: "22:00", end: "07:00", timezone: "UTC" });
  for (const bad of [["--quiet-hours", "25:00-07:00"], ["--repeat-window", "500h"], ["--merge-window", "3h"], ["--quiet-hours", "off", "--timezone", "UTC"], ["--expected-revision", "1", "--merge-window", "5m"], []]) {
    expect((await run("agent", "attention", "set", agentId, ...bad)).code, bad.join(" ")).not.toBe(0);
  }
  const reset = JSON.parse((await run("agent", "attention", "set", agentId, "--reset", "--json")).stdout);
  expect(reset.view).toMatchObject({ revision: 0, sources: { quietHours: "default", mergeWindow: "default" } });
  expect((await run("agent", "attention", "get", "nope")).code).not.toBe(0);
  expect((await run("agent", "attention", "get", agentId, "--schedule", "00000000-0000-4000-8000-000000000000")).code).not.toBe(0);
});

test("a schedule override is addressed by --schedule and layers over the Agent's setting", async () => {
  const { run, schedule } = await setup();
  const id = schedule();
  const set = JSON.parse((await run("agent", "attention", "set", "--schedule", id, "--quiet-hours", "off", "--json")).stdout);
  expect(set).toMatchObject({ written: true, view: { scope: "schedule", scheduleId: id, agentId: "tenant-agent", scheduleTimezone: "Asia/Shanghai", sources: { quietHours: "schedule", mergeWindow: "default" } } });
  expect((await run("agent", "attention", "get", "other-agent", "--schedule", id)).code).not.toBe(0);
});
