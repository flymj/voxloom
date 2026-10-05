import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXECUTOR_LLM_PRINCIPAL, createExecutorTokenSource } from "../src/admin/console-server.ts";
import { startLlmProxy, type LlmProxyHandle } from "../src/admin/llm-proxy.ts";

const roots: string[] = [];
const proxies: LlmProxyHandle[] = [];
afterEach(async () => {
  while (proxies.length > 0) await proxies.pop()!.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 401 means the proxy does not know the token; anything else (here 404: no such provider) means it authenticated. */
async function accepted(proxy: LlmProxyHandle, token: string): Promise<boolean> {
  const response = await fetch(`${proxy.url}/p/none/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
  return response.status !== 401;
}

test("the executor proxy identity is a dedicated principal, not a user id", () => {
  expect(EXECUTOR_LLM_PRINCIPAL).toBe("agent-executor");
});

test("each new executor session revokes the previous token and issues a fresh one; the session end revokes it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vox-token-rotation-")));
  roots.push(root);
  const proxy = startLlmProxy(root);
  proxies.push(proxy);
  const source = createExecutorTokenSource(() => proxy);

  source.onSessionChange(true); // session 1 goes live
  const first = source.modelToken();
  expect(first.url).toBe(proxy.url);
  expect(source.modelToken().token).toBe(first.token); // stable within a session
  expect(await accepted(proxy, first.token)).toBe(true);

  source.onSessionChange(false); // executor lost
  expect(await accepted(proxy, first.token)).toBe(false);

  source.onSessionChange(true); // session 2
  const second = source.modelToken();
  expect(second.token).not.toBe(first.token);
  expect(await accepted(proxy, second.token)).toBe(true);
  expect(await accepted(proxy, first.token)).toBe(false);

  // A session that starts before the old one was reported lost still rotates.
  source.onSessionChange(true);
  const third = source.modelToken();
  expect(third.token).not.toBe(second.token);
  expect(await accepted(proxy, second.token)).toBe(false);
  expect(await accepted(proxy, third.token)).toBe(true);

  // The persisted token file holds only the current token for the executor principal.
  const stored = JSON.parse(readFileSync(join(root, "llm-proxy-tokens.json"), "utf8")) as Record<string, string>;
  expect(stored[EXECUTOR_LLM_PRINCIPAL]).toBe(third.token);
  expect(Object.values(stored)).not.toContain(first.token);
});
