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
  readProvisionsRoot,
} from "../src/config/provisions.ts";
import {
  enablePlatformModelProjection,
  syncPlatformModels,
} from "../src/config/platform-model-sync.ts";
import { Database } from "bun:sqlite";
import { Registry } from "../src/storage/registry.ts";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

test("provider deletion API reviews local references and applies Agent migration without upstream discovery",async()=>{
  const root=mkdtempSync(join(tmpdir(),"provider-delete-api-"));
  cleanups.push(()=>removeAccountTestRoot(root));
  let source=emptyProvisions();
  for(const providerId of ["p","q"])source=withProviderProvision(source,{providerId,label:providerId,baseUrl:"https://private.invalid",apiKey:"private-key",apiFormat:"openai",models:["m"],sharedModels:["m"]});
  writeProvisionsRoot(root,source);
  enablePlatformModelProjection(root,{providers:{},catalog:{}});
  await syncPlatformModels({root,references:[]});
  const registry=Registry.open(join(root,"registry.sqlite"));
  const agent=registry.createAgent({displayName:"Affected",modelId:"p:m"});
  registry.createAgent({displayName:"Unrelated",modelId:"q:m"});
  registry.close();
  const calls:string[]=[];
  const host=await startAdminConsole({paths:resolvePaths(root),port:0,token:"test-console-token",runtimeConfig:async method=>{calls.push(method);throw Error("upstream unavailable");}});
  cleanups.push(host.stop);
  const post=(action:string,body:unknown)=>fetch(host.origin+"/api/admin/v1/provisions/providers/p/"+action,{method:"POST",headers:{origin:host.origin,authorization:"Bearer test-console-token","content-type":"application/json"},body:JSON.stringify(body)});
  const response=await post("delete-preview",{});
  expect(response.status).toBe(200);
  const plan=await response.json() as any;
  expect(plan.usages).toHaveLength(1);
  expect(plan.usages[0].agents[0]).toMatchObject({agentId:agent.agentId,displayName:"Affected",fields:["modelId"]});
  expect(JSON.stringify(plan)).not.toContain("private-key");
  const applied=await post("delete",{revision:plan.revision,syncToken:plan.syncToken,replacements:[{fromModelId:"p:m",toModelId:"q:m",agentId:agent.agentId}]});
  expect(applied.status).toBe(200);
  expect(readProvisionsRoot(root).providers.map(p=>p.providerId)).toEqual(["q"]);
  const current=Registry.openReadOnly(join(root,"registry.sqlite"))!;
  try{expect(current.getAgent(agent.agentId)?.modelId).toBe("q:m");}finally{current.close();}
  expect(calls).not.toContain("runtime.config.discover_provider_models");
});

test("managed provider discovery previews and revision-checked sync preserves sharing", async () => {
  const root = mkdtempSync(join(tmpdir(), "provider-sync-api-"));
  cleanups.push(() => removeAccountTestRoot(root));
  writeProvisionsRoot(root, withProviderProvision(emptyProvisions(), {
    providerId: "p", label: "P", baseUrl: "https://private.invalid", apiKey: "private-key",
    apiFormat: "openai", models: ["old", "shared"], sharedModels: ["shared"],
  }));
  enablePlatformModelProjection(root, { providers: {}, catalog: {} });
  await syncPlatformModels({ root, references: [] });
  let unavailable = false;
  const host = await startAdminConsole({ paths: resolvePaths(root), port: 0, token: "test-console-token",
    runtimeConfig: async (method) => {
      if (method === "runtime.config.discover_provider_models") {
        if (unavailable) throw new Error("upstream private-key failure");
        return { provider_id: "p", models: [{ upstream_model: "shared", label: "Shared" }, { upstream_model: "new", label: "New" }] };
      }
      return { config: {} };
    },
  });
  cleanups.push(host.stop);
  const headers = { origin: host.origin, authorization: "Bearer test-console-token", "content-type": "application/json" };
  const post = (action: string, body: object) => fetch(host.origin + "/api/admin/v1/provisions/providers/p/" + action, { method: "POST", headers, body: JSON.stringify(body) });
  const revision = readProvisionsRoot(root).revision;
  const preview = await post("discover", {});
  expect(preview.status).toBe(200);
  const previewBody=await preview.json() as any;
  expect(previewBody).toMatchObject({ providerId: "p", revision, models: ["shared", "new"], missingModels: ["old"], usages:[] });
  expect(previewBody.syncToken).toBeString();
  const invalidReviewed=await post("sync",{revision,models:["old","shared"],syncToken:previewBody.syncToken,replacements:[]});
  expect(invalidReviewed.status).toBe(409);
  expect(await invalidReviewed.json()).toMatchObject({code:"provider_sync_invalid_replacement"});
  expect(readProvisionsRoot(root).providers[0]!.models).toEqual(["old", "shared"]);
  const stale = await post("sync", { revision: revision - 1, models: ["new"] });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "revision_conflict" });
  const synced = await post("sync", { revision, models: ["old", "shared", "new"] });
  expect(synced.status).toBe(200);
  expect(JSON.stringify(await synced.json())).not.toContain("private-key");
  expect(readProvisionsRoot(root).providers[0]).toMatchObject({ models: ["old", "shared", "new"], sharedModels: ["shared"], apiKey: "private-key" });
  unavailable = true;
  const failed = await post("discover", {});
  expect(failed.status).toBe(502);
  expect(JSON.stringify(await failed.json())).not.toContain("private-key");
  expect(readProvisionsRoot(root).providers[0]!.models).toEqual(["old", "shared", "new"]);
  const deletion = await post("delete", { revision: readProvisionsRoot(root).revision });
  expect(deletion.status).toBe(200);
  expect(readProvisionsRoot(root).providers).toEqual([]);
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
  const removedModel = await fetch(host.origin + "/api/admin/v1/provisions/providers/p/sync", {
    method: "POST", headers, body: JSON.stringify({ revision: readProvisionsRoot(root).revision, models: [] }),
  });
  expect(removedModel.status).toBe(409);
  expect(await removedModel.json()).toMatchObject({ code: "platform_model_in_use" });
  expect(readProvisionsRoot(root).providers[0]!.models).toEqual(["m"]);
});
