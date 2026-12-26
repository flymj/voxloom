import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createAgentClient, supportsProviderKeyReuse } from "../sdk/agent-client/src/index.ts";
import { realtimeProxy, realtimeUrl } from "../src/agents/api/realtime-relay.ts";
import { imagegenApiKey, readProvisionsRoot, withImagegenProviderProvision, withProviderProvision, writeProvisionsRoot } from "../src/config/provisions.ts";
import { writeSettings } from "../src/config/settings.ts";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); await runFixtureCleanups(); });

const KEY = "sk-live-CANARY-shared";
const chat = (baseUrl: string) => ({ providerId: "bailian", label: "百炼", baseUrl, apiKey: KEY, apiFormat: "openai" as const, models: ["qwen-max"], sharedModels: ["qwen-max"] });

test("realtime addresses stay on the provider's origin, and the proxy variables count", () => {
  expect(realtimeUrl("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen", "q r")).toBe("wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=q%20r");
  expect(realtimeUrl("https://api.openai.com/v1/", "openai", "gpt-realtime")).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime");
  expect(realtimeUrl("http://127.0.0.1:9/gateway?x=1", "openai", "m")).toBe("ws://127.0.0.1:9/gateway/v1/realtime?model=m");
  const env = { HTTPS_PROXY: "http://proxy:1", NO_PROXY: "localhost, .aliyuncs.com" };
  expect(realtimeProxy("wss://api.openai.com/v1", env)).toBe("http://proxy:1");
  expect(realtimeProxy("wss://dashscope.aliyuncs.com/x", env)).toBeUndefined();
  expect(realtimeProxy("ws://127.0.0.1:1/x", { HTTP_PROXY: "http://proxy:1" })).toBeUndefined();
});

test("an image provider follows the key of the model provider it names, on that provider's server only", async () => {
  const f = await setup();
  writeProvisionsRoot(f.paths.root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: null, providers: [chat("https://dashscope.aliyuncs.com/compatible-mode/v1")] });
  const image = { providerId: "img", label: "生图", adapter: "bailian" as const, baseUrl: "https://dashscope.aliyuncs.com", apiKey: "", keyProviderId: "bailian", models: ["qwen-image"] };
  const root = withImagegenProviderProvision(readProvisionsRoot(f.paths.root), image).payload;
  expect(root.imagegenProviders[0]).toMatchObject({ apiKey: "", keyProviderId: "bailian" });
  expect(imagegenApiKey(root, root.imagegenProviders[0]!)).toBe(KEY);
  const rotated = withProviderProvision(root, { ...chat("https://dashscope.aliyuncs.com/compatible-mode/v1"), apiKey: "sk-new" });
  expect(imagegenApiKey(rotated, rotated.imagegenProviders[0]!)).toBe("sk-new");
  const moved = withProviderProvision(root, chat("https://elsewhere.example/v1"));
  expect(imagegenApiKey(moved, moved.imagegenProviders[0]!)).toBe("");
  expect(() => withImagegenProviderProvision(root, { ...image, baseUrl: "https://elsewhere.example" })).toThrow("只能发给它自己的服务器");
  expect(() => withImagegenProviderProvision(root, { ...image, keyProviderId: "gone" })).toThrow("不存在");
  const own = withImagegenProviderProvision(root, { ...image, keyProviderId: undefined, apiKey: "sk-own" }).payload;
  expect(own.imagegenProviders[0]!.keyProviderId).toBeUndefined();
  expect(imagegenApiKey(own, own.imagegenProviders[0]!)).toBe("sk-own");
});

test("one key: an image provider is added without asking for it, and a voice session is opened with it by the engine", async () => {
  const f = await setup();
  writeSettings(f.paths, { operatorAccounts: [f.alice.user.userId] });
  const seen: string[] = [];
  let status = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, server) {
      seen.push(`${request.headers.get("authorization")} ${new URL(request.url).pathname}${new URL(request.url).search}`);
      if (status !== 0) return new Response("no", { status });
      return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
    },
    websocket: { open(ws) { ws.send("created"); }, message(ws, text) { ws.send(`echo:${text}`); if (text === "bye") ws.close(1000, `done ${KEY}`); } },
  });
  cleanups.push(() => upstream.stop(true));
  const origin = `http://127.0.0.1:${upstream.port}`;
  writeProvisionsRoot(f.paths.root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: null, providers: [chat(`${origin}/compatible-mode/v1`)] });
  const client = createAgentClient({ origin: f.parent.origin, token: f.token });
  expect(supportsProviderKeyReuse(await client.meta())).toBe(true);

  const { change } = await client.createChange!({ tool: "update_imagegen_provider", args: { providerId: "bailian-image", label: "百炼生图", adapter: "bailian", baseUrl: origin, models: ["qwen-image"], keyProviderId: "bailian" } });
  expect(change.fields ?? []).toEqual([]);
  expect(change.items.find((item) => item.key === "apiKey")?.after).toContain("百炼");
  expect((await client.decideChange!(change.changeId, { decision: "approve", digest: change.digest })).state).toBe("applied");
  const listed = await client.imagegenProviders!();
  expect(listed.providers).toMatchObject([{ providerId: "bailian-image", apiKeyConfigured: true, keyProviderId: "bailian" }]);
  expect(JSON.stringify([change, listed])).not.toContain(KEY);

  const call = (token = f.token) => {
    const { url, headers } = createAgentClient({ origin: f.parent.origin, token }).providerRealtime!("bailian", { model: "omni", protocol: "qwen" });
    const socket = new WebSocket(url, { headers } as unknown as string[]);
    const texts: string[] = [];
    socket.onmessage = ({ data }) => { texts.push(String(data)); if (data === "created") { socket.send("hello"); socket.send("bye"); } };
    return new Promise<{ code: number; reason: string; texts: string[] }>((done) => { socket.onclose = ({ code, reason }) => done({ code, reason, texts }); });
  };
  expect(await call()).toEqual({ code: 1000, reason: "done [redacted]", texts: ["created", "echo:hello", "echo:bye"] });
  expect(seen).toEqual([`Bearer ${KEY} /api-ws/v1/realtime?model=omni`]);
  status = 401;
  expect(await call()).toMatchObject({ code: 4401, texts: [] });

  // Only an operator's management key reaches it, and it is no ordinary address.
  const before = seen.length;
  expect((await call(await f.mcpToken(f.bob))).texts).toEqual([]);
  expect(seen).toHaveLength(before);
  expect((await f.api(await f.mcpToken(f.bob), "GET", "/providers/bailian/realtime?model=m&protocol=qwen")).body.code).toBe("not_granted");
  expect((await f.api(f.token, "GET", "/providers/bailian/realtime?model=m&protocol=qwen")).body.code).toBe("invalid_request");
  expect((await f.api(f.token, "GET", "/providers/gone/realtime?model=m&protocol=qwen")).status).toBe(404);
});
