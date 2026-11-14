import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { pluginDefinitionSchema } from "../src/plugins/model.ts";
import { PluginRegistry } from "../src/plugins/registry.ts";
import { TaskConnectorInstanceConfig } from "../src/task-connector/config.ts";
import { createPluginConnectorResolver } from "../src/task-connector/plugin-connectors.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";

const base = {
  id: "demo", version: "1.0.0", hostApiVersion: 1,
  display: { name: "Demo", description: "Demo", icon: "package" },
  configFields: [], auth: null, capabilities: [], skills: [], scripts: [],
  commands: [{ alias: "demo", adapter: "commands/adapter.js", executable: "cli", platforms: ["linux"] }],
  dependencies: [{ id: "cli", source: "deployment", executable: true, verification: "sha256" }],
  credentialFormat: "demo-v1",
};

test("taskConnector is optional, strict, and needs a declared executable dependency", () => {
  expect(pluginDefinitionSchema.safeParse(base).success).toBe(true);
  const good = { ...base, taskConnector: { adapter: "task-connector/adapter.js", executable: "cli" } };
  expect(pluginDefinitionSchema.safeParse(good).success).toBe(true);
  expect(pluginDefinitionSchema.safeParse({ ...base, taskConnector: { adapter: "task-connector/adapter.js", executable: "other" } }).success).toBe(false);
  expect(pluginDefinitionSchema.safeParse({ ...base, taskConnector: { adapter: "../x.js", executable: "cli" } }).success).toBe(false);
  expect(pluginDefinitionSchema.safeParse({ ...base, taskConnector: { adapter: "a.js", executable: "cli", extra: 1 } }).success).toBe(false);
  expect(pluginDefinitionSchema.safeParse({ ...base, taskConnector: { adapter: "a.js" } }).success).toBe(false);
  const nonExec = { ...base, dependencies: [{ id: "cli", source: "deployment", executable: false, verification: "sha256" }], taskConnector: { adapter: "a.js", executable: "cli" } };
  expect(pluginDefinitionSchema.safeParse({ ...nonExec, commands: [] }).success).toBe(false);
});

test("the a1 builtin package declares a compiled task connector adapter", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "task-connector-manifest-")));
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  try {
    bootstrapBuiltinPlugins(store, {});
    const pkg = await new PluginRegistry(store.plugins()).resolve(new PluginRegistry(store.plugins()).capture("a1")!.selection.ref);
    expect(pkg.definition.version).toBe("0.2.1");
    expect(pkg.definition.taskConnector).toEqual({ adapter: "task-connector/adapter.js", executable: "cli" });
    const module = await import(join(pkg.root, pkg.definition.taskConnector!.adapter));
    expect(typeof module.createTaskConnector).toBe("function");
    const connector = module.createTaskConnector({ settings: { projectSpaceId: "P" }, now: () => 0, exec: async () => { throw new Error("unused"); } });
    expect(connector.capabilities().claim.verified).toBe(false);
    for (const id of ["github", "dws", "gerrit", "gitlab"]) {
      const other = await new PluginRegistry(store.plugins()).resolve(new PluginRegistry(store.plugins()).capture(id)!.selection.ref);
      expect(other.definition.taskConnector).toBeUndefined();
    }
  } finally { store.close(); removeBuiltinFixture(root); }
});

function instance(connector: string, userId: string): TaskConnectorInstanceConfig {
  return { id: "i1", connector, enabled: true, observeOnly: true, settings: { projectSpaceId: "P" }, router: { userId } } as unknown as TaskConnectorInstanceConfig;
}

test("plugin resolver: unavailable plugin/account resolves to null, refusals release the claim", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "task-connector-resolver-")));
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const user = randomUUID();
  try {
    const dirs = createPersonalCredentialDirs(store.plugins().platformRoot);
    const runtime = () => ({ dirs, host: {} as never, policy: () => "unsandboxed" as const });
    const resolver = createPluginConnectorResolver({ store, runtime });
    expect(await resolver.resolve(instance("a1", user))).toBe(null); // nothing installed
    installBuiltinFixture(store, user, "a1");
    expect(await resolver.resolve(instance("a1", user))).toBe(null); // account not connected
    expect(await resolver.resolve(instance("github", user))).toBe(null); // no task connector declaration
    expect(await createPluginConnectorResolver({ store, runtime: () => undefined }).resolve(instance("a1", user))).toBe(null);
    expect(await resolver.resolve(instance("reference", user))).not.toBe(null);

    const claim = store.claimProvider(user, "a1", "auth");
    const candidate = store.beginCandidate(claim, "legacy");
    store.activateCandidate(claim, "legacy", candidate.generation, { subjectId: "u", displayName: "U", organizationId: "c" }, [{ id: "a1", ready: true, reason: null }, { id: "acode", ready: true, reason: null }]);
    store.releaseClaim(claim);
    const connector = await resolver.resolve(instance("a1", user));
    expect(connector).not.toBe(null);
    expect(connector!.capabilities().claim.support).toBe("detect");
    // No credential directory exists, so the launch is refused before any process; the claim must be released.
    await expect(connector!.getTask("1")).rejects.toMatchObject({ code: "auth_required" });
    expect(store.inspectProviderClaim(user, "a1")?.intents ?? []).toEqual([]);
    store.releaseClaim(store.claimProvider(user, "a1", "health"));
  } finally { store.close(); removeBuiltinFixture(root); }
});
