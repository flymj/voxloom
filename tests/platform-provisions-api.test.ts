import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { resolvePaths } from "../src/config/paths.ts";
import {
  emptyProvisions,
  writeProvisionsRoot,
  withProviderProvision,
} from "../src/config/provisions.ts";
import {
  enablePlatformModelProjection,
  syncPlatformModels,
} from "../src/config/platform-model-sync.ts";
import { Database } from "bun:sqlite";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});
test("provisions API reports applied revisions and rejects referenced deletion", async () => {
  const root = mkdtempSync(join(tmpdir(), "platform-provision-api-"));
  cleanups.push(() => removeAccountTestRoot(root));
  writeProvisionsRoot(
    root,
    withProviderProvision(emptyProvisions(), {
      providerId: "p",
      label: "P",
      baseUrl: "https://private.invalid",
      apiKey: "private-key",
      apiFormat: "openai",
      models: ["m"],
      sharedModels: [],
    }),
  );
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  const host = await startAdminConsole({
    paths: resolvePaths(root),
    port: 0,
    token: "test-console-token",
    runtimeConfig: async () => ({ config: {} }),
  });
  cleanups.push(host.stop);
  const headers = {
    origin: host.origin,
    authorization: "Bearer test-console-token",
    "content-type": "application/json",
  };
  const response = await fetch(host.origin + "/api/admin/v1/provisions", {
    headers,
  });
  const body = (await response.json()) as any;
  expect({
    status: response.status,
    code: body.code,
    message: body.message,
  }).toEqual({ status: 200, code: undefined, message: undefined });
  expect(body.modelSync.code).toBeUndefined();
  expect(body.modelSync.state).toBe("applied");
  expect(body.modelSync.appliedRevision).toBe(body.modelSync.desiredRevision);
  expect(JSON.stringify(body)).not.toContain("private-key");
  const modelsResponse = await fetch(host.origin + "/api/admin/v1/models", { headers });
  const modelsBody = await modelsResponse.json() as any;
  expect(modelsResponse.status).toBe(200);
  expect(modelsBody.modelSync).toMatchObject({ state: "applied", appliedRevision: body.modelSync.appliedRevision });
  expect(JSON.stringify(modelsBody)).not.toContain("private-key");
  const db = new Database(join(root, "registry.sqlite"));
  db.query(
    "INSERT INTO agents(agent_id,display_name,instructions,model_id,capability_packs,coding_execution_mode,limits_json,enabled,revision,created_at,updated_at) VALUES('a','A','','p:m','[]','background','{}',1,1,0,0)",
  ).run();
  db.close();
  const rejected = await fetch(
    host.origin + "/api/admin/v1/provisions/providers/p/delete",
    { method: "POST", headers, body: "{}" },
  );
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    code: "platform_model_in_use",
    references: [{ modelId: "p:m", kind: "agent", id: "a" }],
  });
});
