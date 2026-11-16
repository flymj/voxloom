import { expect, test } from "bun:test";
import { join } from "node:path";

test("authenticated Runtime and Aerie knowledge requests bypass inherited proxies", async () => {
  const leakedRequests: string[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      leakedRequests.push(request.url);
      return new Response("proxy must never receive tenant traffic", { status: 502 });
    },
  });
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  const child = Bun.spawn([
    // The real Runtime fixture can exceed Bun's 5s default; the outer 20s
    // deadline still bounds the complete proxy-isolation check.
    process.execPath, "test", "--timeout", "15000", "tests/knowloom-tenant-runtime.test.ts",
    "tests/aerie-coding-runtime.test.ts",
  ], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl,
      http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl,
      NO_PROXY: "", no_proxy: "",
    },
    stdout: "pipe", stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill(), 20_000);
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    expect(leakedRequests).toEqual([]);
    if (exit !== 0) throw new Error(`Knowledge consumer subprocess failed: ${stdout}\n${stderr}`);
  } finally {
    clearTimeout(deadline);
    child.kill();
    await child.exited;
    await proxy.stop(true);
  }
}, 25_000);
