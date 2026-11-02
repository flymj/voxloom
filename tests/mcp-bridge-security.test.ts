import { expect, test } from "bun:test";
import { runStdioBridge, type StdioBridgeOptions } from "../src/cli/mcp-bridge/stdio.ts";
const TOKEN = `vlu_${"a".repeat(43)}`;
const frame = (id: number, method = "tools/list") => JSON.stringify({ jsonrpc: "2.0", id, method, params: { name: "create_agent", arguments: { idempotencyKey: "original-key" } } });
const inputOf = (chunks: string[]) => (async function* () { for (const chunk of chunks) yield new TextEncoder().encode(chunk); })();
async function bridge(chunks: string[], fetchImpl: typeof fetch, extra: Partial<StdioBridgeOptions> = {}) {
  const output: string[] = [];
  await runStdioBridge({ server: "https://vox.example.com", token: TOKEN, input: inputOf(chunks), output: s => output.push(s), fetchImpl, ...extra });
  return output.map(s => JSON.parse(s));
}
const ok = (async (_url: unknown, init?: RequestInit) => Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, result: {} })) as unknown as typeof fetch;

test("overlong frame discards all suffix bytes until newline, then processes next frame", async () => {
  const seen: number[] = [];
  const results = await bridge(["x".repeat(8 * 1024 * 1024 + 1), frame(1) + "\n" + frame(2) + "\n"], (async (_url: unknown, init?: RequestInit) => {
    seen.push(JSON.parse(String(init?.body)).id); return ok(_url as string, init);
  }) as unknown as typeof fetch);
  expect(seen).toEqual([2]);
  expect(results[0].error.message).toBe("frame_too_large");
});

test("frame limits count UTF8 bytes, not chunk length across normal frames", async () => {
  const output = await bridge(["中".repeat(40) + "\n"], ok, { maxFrameBytes: 100 });
  expect(output[0].error.message).toBe("frame_too_large");
  const lines = Array.from({ length: 10 }, (_, n) => frame(n) + "\n").join("");
  expect(await bridge([lines], ok, { maxFrameBytes: 200 })).toHaveLength(10);
});

for (const slowBody of [false, true]) {
  test(`${slowBody ? "body" : "fetch"} deadline produces outcome_unknown without retry or changing the key`, async () => {
    let calls = 0; const signals: AbortSignal[] = [];
    const started = Date.now();
    const output = await bridge([frame(7, "tools/call") + "\n"], (async (_url: unknown, init?: RequestInit) => {
      calls++; if (init?.signal) signals.push(init.signal);
      expect(JSON.parse(String(init?.body)).params.arguments.idempotencyKey).toBe("original-key");
      if (!slowBody) { await new Promise(resolve => setTimeout(resolve, 140)); return ok(_url as string, init); }
      await new Promise(resolve => setTimeout(resolve, 15));
      return new Response(new ReadableStream({ start(controller) {
        const timer = setTimeout(() => { try { controller.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} }))); controller.close(); } catch {} }, 140);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); controller.error(new Error("aborted")); });
      } }));
    }) as unknown as typeof fetch, { timeoutMs: 40 });
    expect(Date.now() - started).toBeLessThan(120);
    expect(calls).toBe(1); expect(signals[0]?.aborted).toBe(true);
    expect(output[0]).toMatchObject({ id: 7, error: { message: "outcome_unknown", data: { idempotencyKey: "original-key" } } });
  });
}

test("response byte limit stops reading unbounded upstream bodies", async () => {
  const output = await bridge([frame(1) + "\n"], (async () => new Response("中".repeat(100))) as unknown as typeof fetch, { maxResponseBytes: 100 });
  expect(output[0].error.message).toBe("response_too_large");
});

test("used credential values are redacted from success/error values and object keys", async () => {
  const success = await bridge([frame(1) + "\n"], (async () => Response.json({ jsonrpc: "2.0", id: 1, result: { [TOKEN]: TOKEN } })) as unknown as typeof fetch);
  expect(JSON.stringify(success)).not.toContain(TOKEN);
  const error = await bridge([frame(1) + "\n"], (async () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: TOKEN, message: TOKEN, data: { value: TOKEN } } })) as unknown as typeof fetch);
  expect(JSON.stringify(error)).not.toContain(TOKEN);
  expect(error[0].error.code).toBe(-32000);
  const http = await bridge([frame(1) + "\n"], (async () => Response.json({ code: TOKEN }, { status: 503 })) as unknown as typeof fetch);
  expect(http[0].error.message).toBe("bridge_upstream_error");
});

test("revocation and expiry responses give a relogin hint", async () => {
  for (const status of [401, 403]) {
    const output = await bridge([frame(1) + "\n"], (async () => Response.json({ code: "token_expired" }, { status })) as unknown as typeof fetch);
    expect(output[0].error.message).toContain("relogin");
  }
});

test("fetch and response body share one deadline rather than two budgets", async () => {
  const output = await bridge([frame(7, "tools/call") + "\n"], (async () => {
    await new Promise(resolve => setTimeout(resolve, 25));
    return new Response(new ReadableStream({ start(controller) {
      setTimeout(() => { try { controller.enqueue(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} }))); controller.close(); } catch {} }, 25);
    } }));
  }) as unknown as typeof fetch, { timeoutMs: 40 });
  expect(output[0]).toMatchObject({ id: 7, error: { message: "outcome_unknown", data: { reason: "bridge_timeout" } } });
});

test("anonymous discovery tool calls reach the upstream without using credentials", async () => {
  const seen: string[] = [];
  const output: string[] = [];
  for (const name of ["server_info", "list_agents", "get_agent"]) {
    await runStdioBridge({ server: "https://vox.example.com", anonymous: true,
      input: inputOf([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) + "\n"]),
      output: line => output.push(line), fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        seen.push(JSON.parse(String(init?.body)).params.name);
        return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
      }) as unknown as typeof fetch,
    });
  }
  expect(seen).toEqual(["server_info", "list_agents", "get_agent"]);
  expect(output.every(line => JSON.parse(line).result !== undefined)).toBe(true);
});

test("anonymous initialize captures the server session and forwards it without exposing credentials", async () => {
  const seen: Array<{ method: string; session: string | null; auth: string | null }> = [];
  const stored: Array<string> = [];
  const output: string[] = [];
  const sessionId = `vgs_${"a".repeat(64)}`;
  await runStdioBridge({ server: "https://vox.example.com", anonymous: true,
    input: inputOf([
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "submit_task", arguments: { agent: "o/a", input: "x", idempotencyKey: "k" } } }) + "\n",
    ]),
    output: line => output.push(line),
    session: { read: () => null, write: value => stored.push(value) },
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      seen.push({ method: body.method, session: headers.get("mcp-session-id"), auth: headers.get("authorization") });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { ok: true } }, { headers: body.method === "initialize" ? { "mcp-session-id": sessionId } : {} });
    }) as unknown as typeof fetch,
  });
  expect(seen).toEqual([
    { method: "initialize", session: null, auth: null },
    { method: "tools/call", session: sessionId, auth: null },
  ]);
  expect(stored).toEqual([sessionId]);
  expect(output.join("")).not.toContain(sessionId);
});

test("anonymous initialize injects a stored recovery code and persists the rotated one", async () => {
  const recovery = `vgr_${"b".repeat(64)}`, next = `vgr_${"c".repeat(64)}`, sessionId = `vgs_${"d".repeat(64)}`;
  const bodies: Array<Record<string, any>> = [], written: string[] = [], output: string[] = [];
  await runStdioBridge({ server: "https://vox.example.com", anonymous: true,
    input: inputOf([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n"]),
    output: line => output.push(line),
    session: { read: () => null, write: () => {}, readRecovery: () => recovery, writeRecovery: value => written.push(value) },
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
      return Response.json({ jsonrpc: "2.0", id: 1, result: { voxloom: { recoveryCode: next } } }, { headers: { "mcp-session-id": sessionId } });
    }) as unknown as typeof fetch,
  });
  expect(bodies[0]?.params).toMatchObject({ recoveryCode: recovery, protocolVersion: "2024-11-05" });
  expect(written).toEqual([next]);
  expect(output.join("")).not.toContain(next);
});

test("a rejected recovery code is cleared and initialize retries without it", async () => {
  const recovery = `vgr_${"e".repeat(64)}`, sessionId = `vgs_${"f".repeat(64)}`;
  let stored: string | null = recovery;
  const bodies: Array<Record<string, any>> = [], cleared: boolean[] = [], output: string[] = [];
  await runStdioBridge({ server: "https://vox.example.com", anonymous: true,
    input: inputOf([JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n"]),
    output: line => output.push(line),
    session: { read: () => null, write: () => {}, readRecovery: () => stored, writeRecovery: () => {}, clear: () => { cleared.push(true); stored = null; } },
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      bodies.push(body);
      if (objectOf(body.params)?.recoveryCode !== undefined) {
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32001, message: "Invalid or expired recovery code." } });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { ok: true } }, { headers: { "mcp-session-id": sessionId } });
    }) as unknown as typeof fetch,
  });
  function objectOf(value: unknown): Record<string, any> | null { return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, any> : null; }
  expect(bodies).toHaveLength(2);
  expect(objectOf(bodies[0]?.params)?.recoveryCode).toBe(recovery);
  expect(objectOf(bodies[1]?.params)?.recoveryCode).toBeUndefined();
  expect(cleared).toEqual([true]);
  expect(JSON.parse(output[0]!).result).toEqual({ ok: true });
});

test("the bridge retains a submit_task receipt and injects it into later task reads", async () => {
  const receipt = `vtr_${"1".repeat(64)}`;
  const receipts = new Map<string, string>();
  const bodies: Array<Record<string, any>> = [];
  const output: string[] = [];
  await runStdioBridge({ server: "https://vox.example.com", anonymous: true,
    input: inputOf([
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_task", arguments: { agent: "o/a", input: "x", idempotencyKey: "k" } } }) + "\n",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_task", arguments: { taskId: "task-1" } } }) + "\n",
    ]),
    output: line => output.push(line),
    session: { read: () => null, write: () => {}, readReceipt: taskId => receipts.get(taskId) ?? null, writeReceipt: (taskId, value) => receipts.set(taskId, value) },
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, any>;
      bodies.push(body);
      const text = body.params?.name === "submit_task" ? JSON.stringify({ taskId: "task-1", receipt }) : JSON.stringify({ taskId: "task-1", status: "completed" });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
    }) as unknown as typeof fetch,
  });
  expect(receipts.get("task-1")).toBe(receipt);
  expect(bodies[1]?.params?.arguments).toMatchObject({ taskId: "task-1", receipt });
  expect(JSON.parse(output[0]!).result.content[0].text).not.toContain(receipt);
  expect(JSON.parse(output[1]!).result.content[0].text).toContain("completed");
});

test("anonymous tools/call never reaches the upstream", async () => {
  let calls = 0;
  const output: string[] = [];
  await runStdioBridge({ server: "https://vox.example.com", anonymous: true, input: inputOf([frame(1, "tools/call") + "\n"]), output: s => output.push(s), fetchImpl: (async () => { calls++; return Response.json({}); }) as unknown as typeof fetch });
  expect(calls).toBe(0);
  expect(JSON.parse(output[0]!).error.message).toBe("relogin_required");
});

test("truncated successful tools/call response is an unknown outcome, not permission to retry", async () => {
  const output = await bridge([frame(9, "tools/call") + "\n"], (async () => new Response('{"jsonrpc":"2.0"')) as unknown as typeof fetch);
  expect(output[0]).toMatchObject({ id: 9, error: { message: "outcome_unknown", data: { reason: "invalid_upstream_response", idempotencyKey: "original-key" } } });
});
