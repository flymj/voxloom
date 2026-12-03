import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChannelGuestCompletion, type ChannelGuestCompletionInput } from "../src/accounts/personal-tools/channel-guest-completion.ts";
import { createPublicDraft } from "../src/agents/api/public-draft.ts";
import { agentCreateSchema } from "../src/domain.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { Registry } from "../src/storage/registry.ts";
import { buildExecutorModelConfig } from "../src/executor/link-server.ts";
import { readProvisionsRoot, withProviderProvision, writeProvisionsRoot, writeSharedProvisionsRoot, writeProvisionsStateRoot } from "../src/config/provisions.ts";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const input: ChannelGuestCompletionInput = { requestId: "guest-request", modelId: "same-model", systemPrompt: "Public facts only.", message: "Answer; do not execute." };
const answer = '{"answer":"public answer","authenticationRequired":false}';
type Seen = { url: string; authorization: string; body: Record<string, unknown> };

function sse(chunks: unknown[]) {
  return new Response(chunks.map(chunk => `data: ${typeof chunk === "string" ? chunk : JSON.stringify(chunk)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
function chatResponse(tool = false) {
  return sse([
    { choices: [{ index: 0, delta: tool ? { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "bash", arguments: '{"command":"touch /tmp/guest"}' } }] } : { content: answer }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] }, "[DONE]",
  ]);
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-guest-complete-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolvePaths(root, {});
  const registry = Registry.open(paths.registryDb);
  cleanups.push(() => registry.close());
  const owners = await Promise.all(["alice", "bob"].map(async username => {
    const owner = (await registry.accounts().register({ username, password: "long-private-password" })).user.userId;
    const layout = prepareAccountTenant(paths, owner);
    const tenant = Registry.open(layout.paths.registryDb); tenant.close();
    return { id: owner, root: layout.root };
  }));
  const seen: Seen[] = [];
  let duringRequest: (() => unknown | Promise<unknown>) | undefined;
  let response = () => chatResponse();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    seen.push({ url: req.url, authorization: req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? "", body: await req.json() as Record<string, unknown> });
    await duringRequest?.();
    return response();
  } });
  cleanups.push(() => server.stop(true));
  const configure = (index: number, options: { key?: string; format?: "openai" | "openai-responses" | "anthropic"; entry?: Record<string, unknown> } = {}) => {
    const owner = owners[index]!;
    mkdirSync(join(owner.root, "runtime"), { recursive: true });
    writeFileSync(join(owner.root, "runtime", "runtime-models.json"), JSON.stringify({
      providers: { private: { base_url: `${server.url.origin}/${index}/v1`, credential_ref: "file:key", api_format: options.format ?? "openai" } },
      catalog: { "same-model": { provider: "private", model: "owner-upstream", capabilities: ["tool_use"], ...options.entry } },
    }));
    writeFileSync(join(owner.root, "runtime", "runtime-credentials.json"), JSON.stringify({ key: options.key ?? `owner-${index}-key` }));
  };
  configure(0); configure(1);
  const shared: ChannelGuestCompletionInput[] = [];
  const complete = createChannelGuestCompletion({ paths, sharedComplete: async request => { shared.push(request); return "shared answer"; } });
  return { paths, registry, owners, seen, shared, complete, configure, server,
    duringRequest(fn: () => unknown | Promise<unknown>) { duringRequest = fn; },
    response(fn: () => Response) { response = fn; } };
}

test("public drafting reaches the owner's actual private model adapter with a fresh tool-free prompt", async () => {
  const f = await fixture();
  const agent = { ...agentCreateSchema.parse({ displayName: "internal", modelId: "same-model", instructions: "private office notes" }),
    agentId: "agent", revision: 1, enabled: true };
  const draft = createPublicDraft({ load: () => agent, modelAvailable: () => true, publicSkills: async () => [], complete: f.complete });
  const text = '{"action":"skip"}';
  let finish = "stop";
  f.response(() => sse([{ choices: [{ index: 0, delta: { content: text }, finish_reason: finish }] }, "[DONE]"]));
  expect(await draft(f.owners[0]!.id, "agent", "PUBLIC FEED", new AbortController().signal)).toEqual({ text });
  expect(f.seen).toHaveLength(1);
  expect(f.seen[0]!.authorization).toBe("Bearer owner-0-key");
  expect(f.seen[0]!.body).not.toHaveProperty("tools");
  expect(f.seen[0]!.body.messages).toHaveLength(2);
  expect(JSON.stringify(f.seen[0]!.body.messages)).toContain("PUBLIC FEED");
  expect(JSON.stringify(f.seen[0]!.body.messages)).not.toContain("private office notes");
  finish = "length";
  await expect(draft(f.owners[0]!.id, "agent", "PUBLIC FEED", new AbortController().signal)).rejects.toMatchObject({ code: "unavailable" });
});

test("two owners with the same private model id use only their own credential and no tools", async () => {
  const f = await fixture();
  expect(await f.complete(f.owners[0]!.id, input)).toBe(answer);
  expect(await f.complete(f.owners[1]!.id, input)).toBe(answer);
  expect(f.shared).toEqual([]);
  expect(f.seen.map(request => request.authorization)).toEqual(["Bearer owner-0-key", "Bearer owner-1-key"]);
  expect(f.seen.map(request => new URL(request.url).pathname)).toEqual(["/0/v1/chat/completions", "/1/v1/chat/completions"]);
  for (const request of f.seen) {
    expect(request.body.model).toBe("owner-upstream");
    expect(request.body.tools ?? []).toEqual([]);
    expect(request.body.messages).toEqual([{ role: "system", content: input.systemPrompt }, { role: "user", content: input.message }]);
  }
});

test("shared and provisioned model aliases use the existing shared completion route", async () => {
  const f = await fixture();
  writeProvisionsRoot(f.paths.root, withProviderProvision(readProvisionsRoot(f.paths.root), {
    providerId: "shared", label: "Shared", baseUrl: f.server.url.origin, apiFormat: "openai", apiKey: "platform-key", models: ["upstream"], sharedModels: ["upstream"],
  }));
  const modelId = Object.keys(buildExecutorModelConfig(f.paths.root).runtimeModels.catalog)[0]!;
  const owner = f.owners[0]!;
  writeSharedProvisionsRoot(owner.root, { schemaVersion: 1, revision: 1, channels: [], providers: [{ providerId: "shared", label: "Shared", apiFormat: "openai", models: ["upstream"] }] });
  writeProvisionsStateRoot(owner.root, { digest: "state", appliedAt: "now", errors: [], channels: {}, providers: { shared: { digest: "provider", models: ["upstream"], modelIds: { upstream: "tenant-shared-alias" } } } });
  writeFileSync(join(owner.root, "runtime", "runtime-models.json"), JSON.stringify({ providers: { shared: { base_url: "http://127.0.0.1:4444/p/shared" } }, catalog: { "tenant-shared-alias": { provider: "shared", model: "upstream" } } }));
  expect(await f.complete(owner.id, { ...input, modelId })).toBe("shared answer");
  expect(await f.complete(owner.id, { ...input, modelId: "tenant-shared-alias" })).toBe("shared answer");
  expect(f.shared.map(request => request.modelId)).toEqual([modelId, modelId]);
  expect(f.seen).toEqual([]);
});

test("unknown owner or model cannot fall back to another owner's private route", async () => {
  const f = await fixture();
  await expect(f.complete("00000000-0000-4000-8000-000000000009", input)).rejects.toThrow("channel_guest_model_unavailable");
  await expect(f.complete(f.owners[0]!.id, { ...input, modelId: "https://attacker.invalid/model" })).rejects.toThrow("channel_guest_model_unavailable");
  expect(f.seen).toEqual([]); expect(f.shared).toEqual([]);
});

for (const change of ["remove", "rotate"] as const) test(`${change} during private completion discards the answer and the next call rereads configuration`, async () => {
  const f = await fixture();
  f.duringRequest(() => {
    if (change === "remove") writeFileSync(join(f.owners[0]!.root, "runtime", "runtime-models.json"), JSON.stringify({ providers: {}, catalog: {} }));
    else writeFileSync(join(f.owners[0]!.root, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "rotated-key" }));
  });
  await expect(f.complete(f.owners[0]!.id, input)).rejects.toThrow("channel_guest_model_unavailable");
  f.duringRequest(() => {});
  if (change === "remove") {
    await expect(f.complete(f.owners[0]!.id, input)).rejects.toThrow("channel_guest_model_unavailable");
    expect(f.seen).toHaveLength(1);
  } else {
    expect(await f.complete(f.owners[0]!.id, input)).toBe(answer);
    expect(f.seen.map(request => request.authorization)).toEqual(["Bearer owner-0-key", "Bearer rotated-key"]);
  }
});

test("private completion checks thinking and image capabilities before making any request", async () => {
  const f = await fixture();
  const image = { mime: "image/png", filename: "guest.png", dataBase64: "aGVsbG8=" };
  await expect(f.complete(f.owners[0]!.id, { ...input, thinkingEffort: "high" })).rejects.toThrow("channel_guest_model_unavailable");
  await expect(f.complete(f.owners[0]!.id, { ...input, attachments: [image] })).rejects.toThrow("channel_guest_model_unavailable");
  expect(f.seen).toEqual([]);
  f.configure(0, { entry: { supports_vision: true, reasoning_profile: { param_format: "openai_reasoning_effort", levels: ["low", "high"], default: "low", source: "manual" } } });
  expect(await f.complete(f.owners[0]!.id, { ...input, thinkingEffort: "high", attachments: [image] })).toBe(answer);
  expect(f.seen[0]!.body.reasoning_effort).toBe("high");
  expect(JSON.stringify(f.seen[0]!.body.messages)).toContain("data:image/png;base64,aGVsbG8=");
});

test("provider tool requests and provider secret-bearing errors fail closed without a Run", async () => {
  const f = await fixture();
  f.response(() => chatResponse(true));
  await expect(f.complete(f.owners[0]!.id, input)).rejects.toThrow("channel_guest_model_unavailable");
  f.response(() => Response.json({ error: { message: "owner-0-key https://private.invalid" } }, { status: 401 }));
  try { await f.complete(f.owners[0]!.id, input); throw new Error("expected rejection"); }
  catch (error) { expect((error as Error).message).toBe("channel_guest_model_unavailable"); }
  expect(f.seen.every(request => !request.body.tools)).toBe(true);
  expect(f.shared).toEqual([]);
});

for (const format of ["openai-responses", "anthropic"] as const) test(`private ${format} requests use the Runtime protocol adapter`, async () => {
  const f = await fixture();
  f.configure(0, { format });
  f.response(() => format === "anthropic" ? sse([
    { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "owner-upstream", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
    { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" },
  ]) : sse([
    { type: "response.created", response: { id: "r1", model: "owner-upstream", status: "in_progress", output: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: answer },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1 } } },
  ]));
  expect(await f.complete(f.owners[0]!.id, input)).toBe(answer);
  expect(new URL(f.seen[0]!.url).pathname).toBe(`/0/v1/${format === "anthropic" ? "messages" : "responses"}`);
  expect(f.seen[0]!.authorization).toBe(format === "anthropic" ? "owner-0-key" : "Bearer owner-0-key");
});

for (const name of ["runtime-models.json", "runtime-credentials.json"] as const) test(`a symlinked owner ${name} cannot borrow another owner's model or credential`, async () => {
  const f = await fixture();
  const file = join(f.owners[0]!.root, "runtime", name);
  rmSync(file);
  symlinkSync(join(f.owners[1]!.root, "runtime", name), file);
  await expect(f.complete(f.owners[0]!.id, input)).rejects.toThrow("channel_guest_model_unavailable");
  expect(f.seen).toEqual([]); expect(f.shared).toEqual([]);
});
