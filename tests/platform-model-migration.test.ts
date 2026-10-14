import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyProvisions,
  readProvisionsRoot,
  writeProvisionsRoot,
  withProviderProvision,
} from "../src/config/provisions.ts";
import {
  previewPlatformModelMigration,
  applyPlatformModelMigration,
} from "../src/config/platform-model-migration.ts";
const roots: string[] = [];
afterEach(() => {
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "model-migration-"));
  roots.push(root);
  mkdirSync(join(root, "runtime"));
  mkdirSync(join(root, "accounts/private"), { recursive: true });
  writeFileSync(
    join(root, "accounts/private/provider.json"),
    "private-unchanged",
  );
  const providers = Object.fromEntries(
    ["genius", "bailian", "opencode-go", "AMD", "claude", "opencode-zen"].map(
      (id) => [
        id,
        {
          label: id,
          base_url: "https://secret.invalid/v1",
          api_format: "openai",
          credential_ref: `file:${id}`,
        },
      ],
    ),
  );
  const catalog = Object.fromEntries(
    Object.keys(providers).map((id) => [
      `${id}:m`,
      {
        provider: id,
        model: "m",
        capabilities: ["text_generation"],
        compatibility: { supports_tool_choice: false },
      },
    ]),
  );
  catalog["Qwen3.8-Max"] = { ...catalog["genius:m"]! };
  writeFileSync(
    join(root, "runtime/runtime-models.json"),
    JSON.stringify({ providers, catalog }),
  );
  writeFileSync(
    join(root, "runtime/runtime-credentials.json"),
    JSON.stringify({
      ...Object.fromEntries(
        Object.keys(providers).map((id) => [id, "secret-value"]),
      ),
      unrelated: "retain-this",
    }),
  );
  let supplies = emptyProvisions();
  supplies = withProviderProvision(supplies, {
    providerId: "idealab",
    label: "Idealab",
    apiKey: "idealab-key",
    baseUrl: "https://idealab.invalid",
    apiFormat: "openai",
    models: ["existing"],
    sharedModels: ["existing"],
  });
  writeProvisionsRoot(root, supplies);
  const db = new Database(join(root, "registry.sqlite"));
  db.exec("CREATE TABLE agents(agent_id TEXT,model_id TEXT,enabled INTEGER)");
  for (const id of ["genius", "bailian", "opencode-go"])
    db.query("INSERT INTO agents VALUES(?,?,1)").run(id, `${id}:m`);
  db.close();
  return root;
}
const image = (root: string) =>
  JSON.parse(readFileSync(join(root, "runtime/runtime-models.json"), "utf8"));
test("migration registers used providers without sharing and preserves exact aliases", async () => {
  const root = fixture(),
    plan = await previewPlatformModelMigration(root);
  expect(plan.removeProviderIds).toEqual(["AMD", "claude", "opencode-zen"]);
  expect(JSON.stringify(plan)).not.toMatch(
    /secret-value|secret.invalid|idealab-key/,
  );
  const result = await applyPlatformModelMigration(root, plan.sourceDigest);
  expect(result.state).toBe("applied");
  expect(Object.keys(image(root).catalog)).toContain("Qwen3.8-Max");
  expect(image(root).catalog["Qwen3.8-Max"].compatibility).toEqual({
    supports_tool_choice: false,
  });
  for (const p of readProvisionsRoot(root).providers.filter(
    (p) => p.providerId !== "idealab",
  ))
    expect(p.sharedModels).toEqual([]);
  expect(
    readProvisionsRoot(root).providers.find((p) => p.providerId === "idealab")
      ?.sharedModels,
  ).toEqual(["existing"]);
  expect(
    readFileSync(join(root, "accounts/private/provider.json"), "utf8"),
  ).toBe("private-unchanged");
  expect(
    (await applyPlatformModelMigration(root, plan.sourceDigest)).state,
  ).toBe("applied");
  expect(
    JSON.parse(
      readFileSync(join(root, "runtime/runtime-credentials.json"), "utf8"),
    ).unrelated,
  ).toBe("retain-this");
});
test("new reference and credential rotation invalidate a preview", async () => {
  for (const kind of ["reference", "credential"]) {
    const root = fixture(),
      plan = await previewPlatformModelMigration(root);
    if (kind === "reference") {
      const db = new Database(join(root, "registry.sqlite"));
      db.query("INSERT INTO agents VALUES('new','AMD:m',1)").run();
      db.close();
    } else
      writeFileSync(
        join(root, "runtime/runtime-credentials.json"),
        JSON.stringify({ genius: "rotated" }),
      );
    await expect(
      applyPlatformModelMigration(root, plan.sourceDigest),
    ).rejects.toThrow("platform_model_plan_stale");
    expect(image(root).providers.AMD).toBeDefined();
  }
});
test("interrupted migration resumes at either side of enable marker", async () => {
  for (const stage of ["afterProvisions", "afterEnable"] as const) {
    const root = fixture(),
      plan = await previewPlatformModelMigration(root);
    await expect(
      applyPlatformModelMigration(root, plan.sourceDigest, {
        [stage]() {
          throw Error("injected crash");
        },
      }),
    ).rejects.toThrow("injected crash");
    expect(
      (await applyPlatformModelMigration(root, plan.sourceDigest)).state,
    ).toBe("applied");
    expect(readProvisionsRoot(root).providers.length).toBe(4);
  }
});
test("recovery refuses a legacy credential rotation after interruption", async () => {
  const root = fixture(),
    plan = await previewPlatformModelMigration(root);
  await expect(
    applyPlatformModelMigration(root, plan.sourceDigest, {
      afterProvisions() {
        throw Error("injected crash");
      },
    }),
  ).rejects.toThrow("injected crash");
  writeFileSync(
    join(root, "runtime/runtime-credentials.json"),
    JSON.stringify({ genius: "rotated" }),
  );
  await expect(
    applyPlatformModelMigration(root, plan.sourceDigest),
  ).rejects.toThrow("platform_model_plan_stale");
});
test("CLI preview and apply require the reviewed digest", async () => {
  const { runCli } = await import("../src/cli.ts"),
    root = fixture();
  const preview = await runCli([
    "--data-dir",
    root,
    "platform-models",
    "migrate",
    "--preview",
    "--json",
  ]);
  expect(preview.code).toBe(0);
  expect(preview.stdout).not.toContain("secret-value");
  const plan = JSON.parse(preview.stdout);
  const applied = await runCli([
    "--data-dir",
    root,
    "platform-models",
    "migrate",
    "--apply",
    "--expected-digest",
    plan.sourceDigest,
    "--json",
  ]);
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.stdout).state).toBe("applied");
});
test("keyless legacy routing settings and model limits survive migration", async () => {
  const root = fixture(),
    config = image(root);
  config.providers.genius.credential_ref = "";
  config.providers.genius.chat_endpoint = "/custom/chat";
  config.providers.genius.timeout_seconds = 120;
  config.catalog["Qwen3.8-Max"].limits = { context: 32000, output: 8000 };
  config.catalog["Qwen3.8-Max"].reasoning_profile = null;
  writeFileSync(
    join(root, "runtime/runtime-models.json"),
    JSON.stringify(config),
  );
  const plan = await previewPlatformModelMigration(root);
  expect(
    (await applyPlatformModelMigration(root, plan.sourceDigest)).state,
  ).toBe("applied");
  expect(image(root).providers.genius.chat_endpoint).toBe("/custom/chat");
  expect(image(root).providers.genius.credential_ref).toBe("");
});
test("preview refuses legacy diagnostic text containing private credentials", async () => {
  const root = fixture(),
    config = image(root);
  config.catalog["genius:m"].capability_checks = {
    error: "provider rejected secret-value",
  };
  writeFileSync(
    join(root, "runtime/runtime-models.json"),
    JSON.stringify(config),
  );
  await expect(previewPlatformModelMigration(root)).rejects.toThrow(
    "platform_model_preview_sensitive",
  );
});
