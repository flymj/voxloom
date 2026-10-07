import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { AccountMachineDirectory } from "../src/accounts/machine-directory.ts";

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "machine-dir-")));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const enabled = new Set([A, B]);
  for (const [user, name] of [[A, "Alice"], [B, "Bob"]]) {
    const paths = resolvePaths(join(root, "users", user!));
    mkdirSync(paths.root, { recursive: true });
    const registry = Registry.open(paths.registryDb);
    registry.executionTargets().createTarget({ targetId: "gpu", displayName: name!, transport: "ssh", host: "gpu.example", user: name!.toLowerCase(), credentialRef: "ssh:gpu-key", defaultCwd: "/tmp", hostKeyPolicy: "accept-new", enforcement: "supervised" });
    registry.close();
  }
  const directory = new AccountMachineDirectory(resolvePaths(root), user => enabled.has(user));
  cleanup.push(() => directory.close());
  const context = { signal: new AbortController().signal, deadlineAt: Date.now() + 30_000 };
  return { root, directory, enabled, context };
}
test("same machine ID resolves only inside the caller's own account", async () => {
  const f = fixture();
  const alice = f.directory.forUser(A), bob = f.directory.forUser(B);
  expect(await alice.invoke("list", {}, f.context)).toMatchObject({ machines: [{ displayName: "Alice", user: "alice" }] });
  expect(await bob.invoke("list", {}, f.context)).toMatchObject({ machines: [{ displayName: "Bob", user: "bob" }] });
  f.enabled.delete(A);
  await expect(alice.invoke("list", {}, f.context)).rejects.toThrow("machine_unavailable");
  expect(await bob.invoke("list", {}, f.context)).toMatchObject({ machines: [{ displayName: "Bob" }] });
});
test("unsafe, absent and symlinked account roots fail without exposing paths", async () => {
  const f = fixture();
  for (const user of ["../" + B, "00000000-0000-4000-8000-000000000000"]) {
    await expect(f.directory.forUser(user).invoke("list", {}, f.context)).rejects.toThrow("machine_unavailable");
  }
  const fake = "33333333-3333-4333-8333-333333333333";
  f.enabled.add(fake);
  symlinkSync(join(f.root, "users", B), join(f.root, "users", fake));
  await expect(f.directory.forUser(fake).invoke("list", {}, f.context)).rejects.toThrow("machine_unavailable");
});
test("closed directory revokes ports that have already been issued", async () => {
  const f = fixture(), port = f.directory.forUser(A);
  await port.invoke("list", {}, f.context);
  f.directory.close();
  await expect(port.invoke("list", {}, f.context)).rejects.toThrow("machine_unavailable");
});
