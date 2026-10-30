import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { mcpCredentialView } from "../src/mcp/credential-view.ts";
import { CredentialStore, secretLast4 } from "../src/secrets/credential-store.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function open() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-mcp-cred-"));
  dirs.push(dir);
  const file = join(dir, "credentials.json");
  return { file, store: CredentialStore.open(file) };
}
const raw = (file: string, ref: string) => JSON.parse(JSON.parse(readFileSync(file, "utf8")).values[ref].value) as Record<string, unknown>;

test("host-only proof changes on every credential replacement and survives reopening", () => {
  const { file, store } = open();
  store.putMcpCredential("s", { kind: "bearer", accessToken: "bearer-token-value-1234" }, 1);
  const first = store.mcpCredentialProof("s");
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(CredentialStore.open(file).mcpCredentialProof("s")).toBe(first);
  store.putMcpCredential("s", { kind: "bearer", accessToken: "bearer-token-value-1234" }, 1);
  const replaced = store.mcpCredentialProof("s"); expect(replaced).not.toBe(first);
  store.deleteMcpCredential("s"); expect(store.mcpCredentialProof("s")).toBeNull();
  store.putMcpCredential("s", { kind: "bearer", accessToken: "bearer-token-value-1234" }, 1);
  const recreated = store.mcpCredentialProof("s"); expect(recreated).not.toBe(first); expect(recreated).not.toBe(replaced);
  const document = JSON.parse(readFileSync(file, "utf8"));
  const value = JSON.parse(document.values["mcp:s"].value); value.accessToken = "changed-token-value-9876";
  document.values["mcp:s"].value = JSON.stringify(value); writeFileSync(file, JSON.stringify(document));
  expect(store.mcpCredentialProof("s")).not.toBe(recreated);
  document.twinProofKey = "damaged"; writeFileSync(file, JSON.stringify(document));
  expect(() => store.mcpCredentialProof("s")).toThrow();
});
test("credential proof initialization and replacement serialize across independent processes", async () => {
  const { file, store } = open();
  store.putMcpCredential("s", { kind: "bearer", accessToken: "bearer-token-value-1234" }, 1);
  const moduleUrl = pathToFileURL(resolve(import.meta.dir, "../src/secrets/credential-store.ts")).href;
  const run = (body: string) => Bun.spawn([process.execPath, "-e", `import { CredentialStore } from ${JSON.stringify(moduleUrl)}; const s=CredentialStore.open(${JSON.stringify(file)}); ${body}`], { stdout: "pipe", stderr: "pipe" });
  const workers = [run('console.log(s.mcpCredentialProof("s"))'), run('console.log(s.mcpCredentialProof("s"))')];
  const proofs = await Promise.all(workers.map(async child => ({ code: await child.exited, output: (await new Response(child.stdout).text()).trim() })));
  expect(proofs.map(item => item.code)).toEqual([0, 0]); expect(proofs[0]!.output).toBe(proofs[1]!.output);
  const writers = [run('s.putMcpCredential("s",{kind:"bearer",accessToken:"bearer-token-value-1234"},1)'), run('s.putMcpCredential("s",{kind:"bearer",accessToken:"bearer-token-value-1234"},1)')];
  expect(await Promise.all(writers.map(child => child.exited))).toEqual([0, 0]);
  expect(store.mcpCredentialProof("s")).not.toBe(proofs[0]!.output);
  expect(store.mcpCredentialProof("s")).toBe(CredentialStore.open(file).mcpCredentialProof("s"));
});

test("last4 is kept only for secrets of at least 12 characters", () => {
  expect(secretLast4("short-secret")).toBe("cret"); // exactly 12
  expect(secretLast4("elevenchars")).toBeNull();
  expect(secretLast4("a-much-longer-secret-value-9876")).toBe("9876");
});

test("bearer round trip stores updatedAt and last4; one document under mcp:<id>", () => {
  const { file, store } = open();
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: "bearer-token-value-1234" }, 1_000);
  expect(store.getMcpCredential("quotes")).toMatchObject({ kind: "bearer", accessToken: "bearer-token-value-1234", updatedAt: 1_000, last4: "1234" });
  expect(raw(file, "mcp:quotes")).toMatchObject({ kind: "bearer", updatedAt: 1_000, last4: "1234" });
  // rewriting the same token keeps its timestamp; a rotated token is stamped again
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: "bearer-token-value-1234" }, 2_000);
  expect(store.getMcpCredential("quotes")!.updatedAt).toBe(1_000);
  store.putMcpCredential("quotes", { kind: "bearer", accessToken: "bearer-token-value-5678" }, 3_000);
  expect(store.getMcpCredential("quotes")).toMatchObject({ updatedAt: 3_000, last4: "5678" });
});

test("bearer with secret headers and the headers kind keep per-header last4 and update times", () => {
  const { file, store } = open();
  store.putMcpCredential("keyed", { kind: "bearer", accessToken: "bearer-token-value-1234", headers: { "X-API-Key": "key-value-long-enough-AAAA", "X-Short": "tiny" } }, 1_000);
  expect(store.getMcpCredential("keyed")).toMatchObject({
    kind: "bearer", updatedAt: 1_000,
    headers: { "X-API-Key": "key-value-long-enough-AAAA", "X-Short": "tiny" },
    headerMeta: { "X-API-Key": { updatedAt: 1_000, last4: "AAAA" }, "X-Short": { updatedAt: 1_000, last4: null } },
  });
  // rotating one header restamps only that header and leaves the bearer's time alone
  store.putMcpCredential("keyed", { kind: "bearer", accessToken: "bearer-token-value-1234", headers: { "X-API-Key": "key-value-long-enough-BBBB", "X-Short": "tiny" } }, 2_000);
  const rotated = store.getMcpCredential("keyed")!;
  expect(rotated.updatedAt).toBe(1_000);
  expect(rotated.headerMeta).toEqual({ "X-API-Key": { updatedAt: 2_000, last4: "BBBB" }, "X-Short": { updatedAt: 1_000, last4: null } });

  store.putMcpCredential("only", { kind: "headers", headers: { "X-Api-Key": "only-header-value-ZZZZ" } }, 5_000);
  expect(store.getMcpCredential("only")).toMatchObject({ kind: "headers", updatedAt: 5_000, headers: { "X-Api-Key": "only-header-value-ZZZZ" } });
  expect(raw(file, "mcp:only")).toMatchObject({ kind: "headers", headerMeta: { "X-Api-Key": { updatedAt: 5_000, last4: "ZZZZ" } } });
  expect(() => store.putMcpCredential("bad", { kind: "headers", headers: {} })).toThrow();
  expect(() => store.putMcpCredential("bad", { kind: "headers", headers: { "bad name": "value-value" } })).toThrow();
  expect(() => store.putMcpCredential("bad", { kind: "oauth", accessToken: "oauth-token-value", headers: { "X-K": "value-value" } } as never)).toThrow();
});

test("a legacy bearer without updatedAt reads back with updatedAt null and is not rewritten by a read", () => {
  const { file, store } = open();
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, values: { "mcp:old": { value: JSON.stringify({ kind: "bearer", accessToken: "legacy-bearer-token-1234" }), generation: 3 } } }));
  const before = readFileSync(file, "utf8");
  expect(store.getMcpCredential("old")).toMatchObject({ kind: "bearer", accessToken: "legacy-bearer-token-1234", updatedAt: null, last4: "1234" });
  expect(readFileSync(file, "utf8")).toBe(before);
  const view = mcpCredentialView({ auth: { kind: "bearer" } }, store.getMcpCredential("old"));
  expect(view).toEqual({ state: "configured", bearer: { configured: true, last4: "1234", updatedAt: null }, headers: [], oauth: null });
  // the next put stamps it
  store.putMcpCredential("old", { kind: "bearer", accessToken: "legacy-bearer-token-1234" }, 9_000);
  expect(store.getMcpCredential("old")!.updatedAt).toBe(9_000);
});

test("the credential view reports configured / missing / partial and never carries a value", () => {
  const { store } = open();
  const config = { auth: { kind: "bearer" as const }, secretHeaderNames: ["X-API-Key", "X-Tenant"] };
  expect(mcpCredentialView(config, null).state).toBe("missing");
  store.putMcpCredential("s", { kind: "bearer", accessToken: "bearer-token-value-1234" }, 1);
  expect(mcpCredentialView(config, store.getMcpCredential("s")).state).toBe("partial");
  store.putMcpCredential("s", { kind: "bearer", accessToken: "bearer-token-value-1234", headers: { "X-API-Key": "api-key-value-long-7777", "X-Tenant": "tenant-1" } }, 2);
  const view = mcpCredentialView(config, store.getMcpCredential("s"));
  expect(view).toEqual({
    state: "configured",
    bearer: { configured: true, last4: "1234", updatedAt: 1 },
    headers: [
      { name: "X-API-Key", configured: true, last4: "7777", updatedAt: 2 },
      { name: "X-Tenant", configured: true, last4: null, updatedAt: 2 },
    ],
    oauth: null,
  });
  expect(JSON.stringify(view)).not.toContain("api-key-value-long");
  expect(mcpCredentialView({ auth: { kind: "none" } }, null).state).toBe("not_needed");
  expect(mcpCredentialView({ auth: { kind: "headers" }, secretHeaderNames: ["X-K"] }, null).state).toBe("missing");
});

test("secret header values are in the redaction deny-list", () => {
  const { store } = open();
  store.putMcpCredential("s", { kind: "headers", headers: { "X-API-Key": "redact-me-header-value" } });
  expect(store.redactionSecrets()).toContain("redact-me-header-value");
});
