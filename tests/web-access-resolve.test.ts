import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { writeSettings } from "../src/config/settings.ts";
import { platformWebAccessEnabled, platformWebAccessSnapshot } from "../src/web/platform-web-access.ts";
import { resolveWebAccess } from "../src/web/resolve-web-access.ts";

const base = { settingsEnabled: true, installation: "inherit" as const, hostSupports: true, bindingActive: true };

test("inherit follows the operator setting", () => {
  expect(resolveWebAccess(base)).toEqual({ effective: true, source: "settings" });
  expect(resolveWebAccess({ ...base, settingsEnabled: false })).toEqual({ effective: false, source: "settings" });
});

test("a run without an installation follows the operator setting", () => {
  expect(resolveWebAccess({ ...base, installation: null })).toEqual({ effective: true, source: "settings" });
  expect(resolveWebAccess({ ...base, installation: null, settingsEnabled: false })).toEqual({ effective: false, source: "settings" });
});

test("on and off override the operator setting in both directions", () => {
  expect(resolveWebAccess({ ...base, installation: "on", settingsEnabled: false })).toEqual({ effective: true, source: "installation" });
  expect(resolveWebAccess({ ...base, installation: "off", settingsEnabled: true })).toEqual({ effective: false, source: "installation" });
});

test("an inactive binding or an unsupported host always wins", () => {
  expect(resolveWebAccess({ ...base, installation: "on", bindingActive: false })).toEqual({ effective: false, source: "binding_inactive" });
  expect(resolveWebAccess({ ...base, installation: "on", hostSupports: false })).toEqual({ effective: false, source: "host_unsupported" });
  expect(resolveWebAccess({ ...base, hostSupports: false, bindingActive: false })).toEqual({ effective: false, source: "binding_inactive" });
});

test("the operator default is read fresh by the root and snapshotted into account workers", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-web-default-")));
  const saved = { worker: process.env.VOXLOOM_ACCOUNT_WORKER, snapshot: process.env.VOXLOOM_WEB_ACCESS_DEFAULT };
  try {
    const paths = resolvePaths(root);
    delete process.env.VOXLOOM_ACCOUNT_WORKER;
    expect(platformWebAccessEnabled(paths)).toBe(true);
    expect(platformWebAccessSnapshot(root)).toBe("1");
    writeSettings(paths, { webAccessEnabled: false });
    expect(platformWebAccessEnabled(paths)).toBe(false);
    expect(platformWebAccessSnapshot(root)).toBe("0");
    process.env.VOXLOOM_ACCOUNT_WORKER = "1";
    delete process.env.VOXLOOM_WEB_ACCESS_DEFAULT;
    expect(platformWebAccessEnabled(paths)).toBe(false);
    process.env.VOXLOOM_WEB_ACCESS_DEFAULT = "1";
    expect(platformWebAccessEnabled(paths)).toBe(true);
  } finally {
    for (const [key, value] of [["VOXLOOM_ACCOUNT_WORKER", saved.worker], ["VOXLOOM_WEB_ACCESS_DEFAULT", saved.snapshot]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("R13: a read-only Agent resolves inherit (and no installation) to off; an installation on still wins; off and an inactive binding stay off", () => {
  const base = { hostSupports: true, bindingActive: true, answerOnly: true } as const;
  expect(resolveWebAccess({ ...base, settingsEnabled: true, installation: "inherit" })).toEqual({ effective: false, source: "installation_answer_only" });
  expect(resolveWebAccess({ ...base, settingsEnabled: true, installation: null })).toEqual({ effective: false, source: "installation_answer_only" });
  expect(resolveWebAccess({ ...base, settingsEnabled: true, installation: "on" })).toEqual({ effective: true, source: "installation" });
  expect(resolveWebAccess({ ...base, settingsEnabled: true, installation: "off" })).toEqual({ effective: false, source: "installation" });
  expect(resolveWebAccess({ ...base, settingsEnabled: true, installation: "on", bindingActive: false })).toEqual({ effective: false, source: "binding_inactive" });
  // Not read-only: unchanged behaviour.
  expect(resolveWebAccess({ settingsEnabled: true, installation: "inherit", hostSupports: true, bindingActive: true })).toEqual({ effective: true, source: "settings" });
  expect(resolveWebAccess({ settingsEnabled: true, installation: "inherit", hostSupports: true, bindingActive: true, answerOnly: false })).toEqual({ effective: true, source: "settings" });
});
