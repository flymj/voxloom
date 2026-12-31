import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLlmProxy, type LlmProxyHandle } from "../src/admin/llm-proxy.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";

for (const route of ["shared", "private"] as const) {
  test(`cancelling a ${route} model stream releases the proxy request before shutdown`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-proxy-cancel-")));
    const gate = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      let cancelled = false;
      return new Response(new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            controller.enqueue(new TextEncoder().encode("first\n"));
            await gate.promise;
            if (!cancelled) {
              controller.enqueue(new TextEncoder().encode("last\n"));
              controller.close();
            }
          } finally { closed.resolve(); }
        },
        cancel() { cancelled = true; gate.resolve(); closed.resolve(); },
      }), { headers: { "content-type": "text/event-stream" } });
    } });
    let proxy: LlmProxyHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    try {
      writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{
        providerId: "fixture", label: "Fixture", baseUrl: upstream.url.origin,
        apiKey: "", apiFormat: "openai", models: ["model"], sharedModels: ["model"],
      }] });
      proxy = startLlmProxy(root);
      let path = "/p/fixture/chat/completions";
      if (route === "private") {
        const tenantRoot = join(root, "users", "alice");
        mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
        writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
          providers: { fixture: { base_url: upstream.url.origin, credential_ref: "file:key", api_format: "openai" } },
          catalog: { "fixture.model": { provider: "fixture", model: "model", api_format: "openai" } },
        }));
        writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "fixture-key" }));
        const grant = proxy.grantPrivateModel({ principal: "executor", route: { tenantRoot, modelId: "fixture.model", providerId: "fixture", model: "model" } });
        path = `/u/${grant}/chat/completions`;
      }
      const response = await fetch(`${proxy.url}${path}`, {
        method: "POST", signal: abort.signal,
        headers: { authorization: `Bearer ${proxy.issueToken("executor")}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "model", stream: true }),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("first\n");
      abort.abort();
      // The executor has stopped consuming, but an upstream may still finish its response.
      gate.resolve();
      await Promise.race([
        closed.promise,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Upstream stream did not settle")), 1_000); }),
      ]);
      clearTimeout(timer);
      expect(await Promise.race([
        proxy.stop().then(() => "stopped"),
        new Promise<string>(resolve => { timer = setTimeout(() => resolve("pending request"), 1_000); }),
      ])).toBe("stopped");
    } finally {
      clearTimeout(timer);
      abort.abort();
      gate.resolve();
      // Shutdown is already requested even when the assertion identifies a stuck server.
      void proxy?.stop();
      await upstream.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const route of ["shared", "private"] as const) {
  for (const apiFormat of ["openai", "openai-responses", "anthropic"] as const) {
    test(`a broken ${route} ${apiFormat} stream forwards a sanitized provider error after partial data`, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-proxy-broken-")));
      const disconnect = Promise.withResolvers<void>();
      const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
        return new Response(new ReadableStream<Uint8Array>({ async start(controller) {
          // The proxy's failure frame must start a fresh SSE event even if this line is incomplete.
          controller.enqueue(new TextEncoder().encode('data: {"partial":'));
          await disconnect.promise;
          void upstream.stop(true);
        } }), { headers: { "content-type": "text/event-stream" } });
      } });
      let proxy: LlmProxyHandle | undefined;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 2_000);
      try {
        writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{
          providerId: "fixture", label: "Fixture", baseUrl: upstream.url.origin,
          apiKey: "upstream-secret-must-stay-private", apiFormat, models: ["model"], sharedModels: ["model"],
        }] });
        proxy = startLlmProxy(root);
        const suffix = apiFormat === "openai-responses" ? "/responses" : apiFormat === "anthropic" ? "/messages" : "/chat/completions";
        let path = `/p/fixture${suffix}`;
        if (route === "private") {
          const tenantRoot = join(root, "users", "alice");
          mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
          writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
            providers: { fixture: { base_url: upstream.url.origin, credential_ref: "file:key", api_format: apiFormat } },
            catalog: { "fixture.model": { provider: "fixture", model: "model", api_format: apiFormat } },
          }));
          writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "upstream-secret-must-stay-private" }));
          const grant = proxy.grantPrivateModel({ principal: "executor", route: { tenantRoot, modelId: "fixture.model", providerId: "fixture", model: "model" } });
          path = `/u/${grant}${suffix}`;
        }
        const response = await fetch(`${proxy.url}${path}`, {
          method: "POST", signal: abort.signal,
          headers: { authorization: `Bearer ${proxy.issueToken("executor")}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "model", stream: true }),
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"partial":');
        disconnect.resolve();
        let tail = "";
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          tail += new TextDecoder().decode(part.value);
        }
        expect(tail.startsWith('\n\ndata: {"type":"error","error":{"type":"upstream_error","message":"Upstream model stream failed","voxloom_cause":{')).toBe(true);
      expect(tail.endsWith("}}}\n\n")).toBe(true);
        expect(tail).not.toContain("upstream-secret");
        expect(tail).not.toContain(upstream.url.origin);
      } finally {
        clearTimeout(timer);
        abort.abort();
        disconnect.resolve();
        await proxy?.stop();
        await upstream.stop(true);
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

for (const route of ["shared", "private"] as const) {
  test(`aborting a ${route} request before upstream headers arrives aborts doFetch signal and forwards fresh-connection hint`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-proxy-abort-")));
    let upstreamAborted = false;
    let seenConnection: string | null | undefined;
    let seenInternalHint: string | null | undefined;
    let proxy: LlmProxyHandle | undefined;
    const seen = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const fetchImpl = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const headers = new Headers(init?.headers);
      seenConnection = headers.get("connection");
      seenInternalHint = headers.get("x-voxloom-fresh-connection");
      seen.resolve();
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("missing abort signal"));
          return;
        }
        signal.addEventListener("abort", () => {
          upstreamAborted = true;
          aborted.resolve();
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }) as unknown as typeof fetch;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], providers: [{
        providerId: "fixture", label: "Fixture", baseUrl: "http://127.0.0.1:9",
        apiKey: "", apiFormat: "openai", models: ["model"], sharedModels: ["model"],
      }] });
      proxy = startLlmProxy(root, { fetchImpl });
      let path = "/p/fixture/chat/completions";
      if (route === "private") {
        const tenantRoot = join(root, "users", "alice");
        mkdirSync(join(tenantRoot, "runtime"), { recursive: true });
        writeFileSync(join(tenantRoot, "runtime", "runtime-models.json"), JSON.stringify({
          providers: { fixture: { base_url: "http://127.0.0.1:9", credential_ref: "file:key", api_format: "openai" } },
          catalog: { "fixture.model": { provider: "fixture", model: "model", api_format: "openai" } },
        }));
        writeFileSync(join(tenantRoot, "runtime", "runtime-credentials.json"), JSON.stringify({ key: "fixture-key" }));
        const grant = proxy.grantPrivateModel({ principal: "executor", route: { tenantRoot, modelId: "fixture.model", providerId: "fixture", model: "model" } });
        path = `/u/${grant}/chat/completions`;
      }
      const req = fetch(`${proxy.url}${path}`, {
        method: "POST", signal: abort.signal,
        headers: {
          authorization: `Bearer ${proxy.issueToken("executor")}`,
          "content-type": "application/json",
          "x-voxloom-fresh-connection": "1",
        },
        body: JSON.stringify({ model: "model", stream: true }),
      });
      await seen.promise;
      expect(seenConnection).toBe("close" as string | null | undefined);
      expect(seenInternalHint).toBeNull();
      abort.abort();
      await req.catch(() => {});
      await Promise.race([
        aborted.promise,
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Upstream fetch signal did not abort")), 1_000); }),
      ]);
      expect(upstreamAborted).toBe(true);
    } finally {
      clearTimeout(timer);
      abort.abort();
      await proxy?.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
