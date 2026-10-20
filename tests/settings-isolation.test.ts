import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { migrateLegacyChannelTaskUsers, readLegacyChannelTaskUsers, readSettings, writeSettings } from "../src/config/settings.ts";
import { Registry } from "../src/storage/registry.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const paths = () => { const r = mkdtempSync(join(tmpdir(), "settings-iso-")); roots.push(r); return resolvePaths(r); };
const put = (p: ReturnType<typeof paths>, body: Record<string, unknown>) => writeFileSync(join(p.root, "settings.json"), JSON.stringify({ schemaVersion: 1, ...body }));
const onDisk = (p: ReturnType<typeof paths>) => JSON.parse(readFileSync(join(p.root, "settings.json"), "utf8")) as Record<string, unknown>;

test("isolation defaults to shared_host/allowed, patches partially and rejects bad values", () => {
  const p = paths();
  expect(readSettings(p).isolation).toEqual({ mode: "shared_host", localExecution: "allowed" });
  expect(writeSettings(p, { isolation: { mode: "dedicated_executors" } }).isolation).toEqual({ mode: "dedicated_executors", localExecution: "allowed" });
  expect(writeSettings(p, { isolation: { localExecution: "disabled" } }).isolation).toEqual({ mode: "dedicated_executors", localExecution: "disabled" });
  expect(writeSettings(p, { webAccessEnabled: true }).isolation).toEqual({ mode: "dedicated_executors", localExecution: "disabled" });
  expect(() => writeSettings(p, { isolation: { mode: "nope" as never } })).toThrow();
  put(p, { isolation: { mode: "x" } });
  expect(() => readSettings(p)).toThrow();
});

test("legacy keys are tolerated on read: top-level localExecution moves under isolation, bound_users becomes dedicated_executors", () => {
  const p = paths();
  put(p, { localExecution: "disabled", channelTaskAccess: "bound_users", channelTaskUsers: ["whatever"] });
  expect(readSettings(p).isolation).toEqual({ mode: "dedicated_executors", localExecution: "disabled" });
  put(p, { channelTaskAccess: "allowlist", channelTaskUsers: ["whatever"] });
  expect(readSettings(p).isolation).toEqual({ mode: "shared_host", localExecution: "allowed" });
  // An explicit isolation wins over the legacy keys.
  put(p, { localExecution: "disabled", channelTaskAccess: "bound_users", isolation: { mode: "shared_host", localExecution: "allowed" } });
  expect(readSettings(p).isolation).toEqual({ mode: "shared_host", localExecution: "allowed" });
  expect("channelTaskUsers" in readSettings(p)).toBe(false);
});

test("the next write drops the legacy keys", () => {
  const p = paths();
  put(p, { localExecution: "disabled", channelTaskAccess: "bound_users", channelTaskUsers: ["x"] });
  writeSettings(p, { webAccessEnabled: true });
  const file = onDisk(p);
  expect(file.isolation).toEqual({ mode: "dedicated_executors", localExecution: "disabled" });
  for (const key of ["localExecution", "channelTaskAccess", "channelTaskUsers"]) expect(key in file).toBe(false);
});

test("migration: channelTaskUsers become enabled rows only for accounts with none, then the key is dropped; idempotent", async () => {
  const p = paths();
  const registry = Registry.open(p.registryDb);
  try {
    const accounts = registry.accounts();
    const a = (await accounts.register({ username: "mig-a", password: "Account-password-123" })).user.userId;
    const b = (await accounts.register({ username: "mig-b", password: "Account-password-123" })).user.userId;
    const c = (await accounts.register({ username: "mig-c", password: "Account-password-123" })).user.userId;
    // A deleted row stands for an account created before the default grants; b was explicitly disabled by the operator.
    registry.accounts().setChannelTaskPermission(b, false);
    const db = new (await import("bun:sqlite")).Database(p.registryDb); db.query("DELETE FROM account_channel_task_permissions WHERE user_id=?").run(a); db.close();
    put(p, { channelTaskUsers: [a, b, "not-an-account", a] });
    expect(readLegacyChannelTaskUsers(p)).toEqual([a, b, "not-an-account"]);
    expect(migrateLegacyChannelTaskUsers(p, accounts)).toBe(1);
    expect(accounts.channelTaskPermission(a)).toBe(true);
    expect(accounts.channelTaskPermission(b)).toBe(false);
    expect(accounts.channelTaskPermission(c)).toBe(true);
    expect("channelTaskUsers" in onDisk(p)).toBe(false);
    expect(readLegacyChannelTaskUsers(p)).toEqual([]);
    expect(migrateLegacyChannelTaskUsers(p, accounts)).toBe(0);
  } finally { registry.close(); }
});

test("migration without settings.json or without the key writes nothing", () => {
  const p = paths();
  const registry = Registry.open(p.registryDb);
  try {
    expect(migrateLegacyChannelTaskUsers(p, registry.accounts())).toBe(0);
    expect(existsSync(join(p.root, "settings.json"))).toBe(false);
  } finally { registry.close(); }
});
