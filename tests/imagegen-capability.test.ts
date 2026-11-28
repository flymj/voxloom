import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyProvisions,
  presentImagegenProvisions,
  readProvisionsRoot,
  withDefaultImagegen,
  withImagegenProviderProvision,
  withoutImagegenProviderProvision,
  writeProvisionsRoot,
} from "../src/config/provisions.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { HostImagegenService } from "../src/accounts/personal-tools/imagegen-service.ts";
import {
  addImagegenProviderProposal,
  checkAddImagegenProviderArgs,
  checkUpdateImagegenProviderArgs,
} from "../src/control/imagegen-provider-tool.ts";

const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const ONE_PIXEL_PNG = Buffer.from(ONE_PIXEL_PNG_B64, "base64");

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function createRoot() {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-imagegen-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("imagegen provisions persist without exposing apiKey in DTO", () => {
  const root = createRoot();
  const added = withImagegenProviderProvision(emptyProvisions(), {
    providerId: "openai-img",
    label: "OpenAI Images",
    adapter: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-top-secret-123",
    models: ["gpt-image-1", "dall-e-3"],
    defaultModel: "gpt-image-1",
    defaults: { size: "1024x1024", quality: "high" },
  });
  expect(added.created).toBe(true);
  expect(added.defaultImagegenSet).toBe(true);
  writeProvisionsRoot(root, added.payload);

  const loaded = readProvisionsRoot(root);
  expect(loaded.imagegenProviders).toHaveLength(1);
  expect(loaded.defaultImagegen).toEqual({ providerId: "openai-img", model: "gpt-image-1" });

  const dto = presentImagegenProvisions(loaded);
  expect(JSON.stringify(dto)).not.toContain("sk-top-secret-123");
  expect(dto.providers[0]).toMatchObject({
    providerId: "openai-img",
    adapter: "openai",
    apiKeyConfigured: true,
    defaultModel: "gpt-image-1",
  });

  const switched = withDefaultImagegen(loaded, { providerId: "openai-img", model: "dall-e-3" });
  expect(switched.defaultImagegen).toEqual({ providerId: "openai-img", model: "dall-e-3" });

  const removed = withoutImagegenProviderProvision(switched, "openai-img");
  expect(removed.payload.imagegenProviders).toHaveLength(0);
  expect(removed.payload.defaultImagegen).toBeNull();
});

test("imagegen control tools validate args and refuse secret keys in update args", () => {
  const okAdd = checkAddImagegenProviderArgs({
    providerId: "bailian-img",
    label: "百炼生图",
    adapter: "bailian",
    baseUrl: "https://dashscope.aliyuncs.com",
    models: ["qwen-image-3.0-pro", "wan2.7-image"],
    size: "1024x1024",
    quality: "standard",
  });
  expect(okAdd.ok).toBe(true);
  if (okAdd.ok) {
    const proposal = addImagegenProviderProposal(okAdd.value, undefined);
    expect(proposal.tool).toBe("add_imagegen_provider");
    expect(proposal.items.some((item) => item.key === "apiKey")).toBe(true);
  }

  const badSecret = checkUpdateImagegenProviderArgs({
    providerId: "bailian-img",
    apiKey: "sk-should-be-refused",
  });
  expect(badSecret.ok).toBe(false);
  if (!badSecret.ok) {
    expect((badSecret.error.payload as { code?: string }).code).toBe("secret_detected");
  }
});

test("HostImagegenService returns unconfigured guidance when empty and publishes artifacts when configured", async () => {
  const root = createRoot();
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
  cleanups.push(() => store.close());
  const artifacts = store.artifacts({ root: join(root, "artifacts"), isRequestLive: () => true });
  const service = new HostImagegenService({ provisionsRoot: root, artifacts });

  let unconfiguredNotified = 0;
  const port = service.port({
    userId: "u1",
    requestId: "req-1",
    isLive: () => true,
    onUnconfigured: () => { unconfiguredNotified++; },
  });

  // Unconfigured state
  const unconfigured = await port.invoke("generate", { prompt: "a cozy cabin" }, {
    toolCallId: "tc-1",
    signal: new AbortController().signal,
    deadlineAt: null,
  });
  expect(unconfigured).toMatchObject({ status: "unconfigured", configured: false, code: "imagegen_unconfigured" });
  expect(unconfiguredNotified).toBe(1);

  // Configure mock OpenAI + Bailian + Gemini upstream server
  let portNum = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === "/v1/images/generations") {
        expect(req.headers.get("authorization")).toBe("Bearer sk-openai-host-only");
        expect(req.headers.get("accept-encoding")).toBe("gzip, deflate");
        return Response.json({ created: 1, data: [{ b64_json: ONE_PIXEL_PNG_B64 }] });
      }
      if (url.pathname === "/api/v1/services/aigc/multimodal-generation/generation") {
        expect(req.headers.get("authorization")).toBe("Bearer sk-bailian-host-only");
        return Response.json({
          request_id: "bailian-req-1",
          output: { choices: [{ message: { content: [{ image: `http://127.0.0.1:${portNum}/img.png` }] } }] },
        });
      }
      if (url.pathname === "/img.png") {
        return new Response(ONE_PIXEL_PNG, { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.endsWith(":generateContent")) {
        expect(req.headers.get("x-goog-api-key")).toBe("AIza-gemini-host-only");
        return Response.json({
          responseId: "gem-1",
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: ONE_PIXEL_PNG_B64 } }] } }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  portNum = server.port ?? 0;
  cleanups.push(() => server.stop(true));

  let prov = withImagegenProviderProvision(emptyProvisions(), {
    providerId: "openai",
    label: "OpenAI",
    adapter: "openai",
    baseUrl: `http://127.0.0.1:${portNum}/v1`,
    apiKey: "sk-openai-host-only",
    models: ["gpt-image-1"],
  }).payload;
  prov = withImagegenProviderProvision(prov, {
    providerId: "bailian",
    label: "Bailian",
    adapter: "bailian",
    baseUrl: `http://127.0.0.1:${portNum}`,
    apiKey: "sk-bailian-host-only",
    models: ["qwen-image-3.0-pro"],
  }).payload;
  prov = withImagegenProviderProvision(prov, {
    providerId: "gemini",
    label: "Gemini",
    adapter: "gemini",
    baseUrl: `http://127.0.0.1:${portNum}`,
    apiKey: "AIza-gemini-host-only",
    models: ["gemini-2.5-flash-image"],
  }).payload;
  writeProvisionsRoot(root, prov);

  const listed = await port.invoke("list_providers", {}, {
    toolCallId: "tc-list",
    signal: new AbortController().signal,
    deadlineAt: null,
  });
  expect(listed).toMatchObject({ configured: true });
  expect(JSON.stringify(listed)).not.toContain("host-only");

  for (const [provider, name] of [["openai", "fox"], ["bailian", "bamboo"], ["gemini", "neon"]] as const) {
    const out = await port.invoke("generate", { prompt: `draw ${name}`, provider, name }, {
      toolCallId: `tc-${provider}`,
      signal: new AbortController().signal,
      deadlineAt: null,
    }) as any;
    expect(out.status).toBe("ok");
    expect(out.provider_id).toBe(provider);
    expect(out.images).toHaveLength(1);
    expect(out.images[0].name).toBe(`${name}.png`);
    expect(out.images[0].markdown).toContain(`(artifact:${name}.png)`);
  }

  const stored = artifacts.list("req-1", { limit: 50 });
  expect(stored).toHaveLength(3);
  expect(stored.map((a) => a.name).sort()).toEqual(["bamboo.png", "fox.png", "neon.png"]);
});
