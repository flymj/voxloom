import { expect, test } from "bun:test";

import { checkMcpEndpoint, mcpHostClass } from "../src/mcp/endpoint-policy.ts";

const resolveTo = (...addresses: string[]) => async () => addresses;

test("literal hosts are classified without bracket, mapped-IPv6 or trailing-dot bypasses", () => {
  expect(mcpHostClass("127.0.0.1")).toBe("loopback");
  expect(mcpHostClass("[::1]")).toBe("loopback");
  expect(mcpHostClass("localhost.")).toBe("loopback");
  expect(mcpHostClass("10.2.3.4")).toBe("private");
  expect(mcpHostClass("172.20.1.1")).toBe("private");
  expect(mcpHostClass("192.168.1.1")).toBe("private");
  expect(mcpHostClass("[fd00::1]")).toBe("private");
  expect(mcpHostClass("169.254.169.254")).toBe("link_local");
  expect(mcpHostClass("[fe80::1]")).toBe("link_local");
  expect(mcpHostClass("[::ffff:127.0.0.1]")).toBe("link_local");
  expect(mcpHostClass("example.com")).toBe("public");
});

test("a public name resolving to a private or metadata address is refused before credentials are sent", async () => {
  const privateAnswer = new URL("https://mcp.example.com/mcp");
  expect(await checkMcpEndpoint(privateAnswer, { allowPrivate: false, resolve: resolveTo("10.0.0.7") })).toBe("private");
  expect(await checkMcpEndpoint(privateAnswer, { allowPrivate: true, resolve: resolveTo("10.0.0.7") })).toBe("ok");
  expect(await checkMcpEndpoint(privateAnswer, { allowPrivate: true, resolve: resolveTo("169.254.169.254") })).toBe("link_local");
  expect(await checkMcpEndpoint(privateAnswer, { allowPrivate: false, resolve: async () => { throw new Error("dns"); } })).toBe("resolve");
  expect(await checkMcpEndpoint(privateAnswer, { allowPrivate: false, resolve: resolveTo("93.184.216.34") })).toBe("ok");
});

test("http and https are accepted alike; only the private host needs an acknowledgement", async () => {
  expect(await checkMcpEndpoint(new URL("http://10.0.0.5/mcp"), { allowPrivate: false })).toBe("private");
  expect(await checkMcpEndpoint(new URL("http://10.0.0.5/mcp"), { allowPrivate: true })).toBe("ok");
  expect(await checkMcpEndpoint(new URL("http://127.0.0.1:9/mcp"), { allowPrivate: true })).toBe("ok");
  expect(await checkMcpEndpoint(new URL("http://example.com/mcp"), { allowPrivate: false, resolve: resolveTo("93.184.216.34") })).toBe("ok");
  expect(await checkMcpEndpoint(new URL("http://example.com/mcp"), { allowPrivate: false, resolve: resolveTo("10.0.0.7") })).toBe("private");
  expect(await checkMcpEndpoint(new URL("https://example.com/mcp"), { allowPrivate: false, resolve: resolveTo("93.184.216.34") })).toBe("ok");
  expect(await checkMcpEndpoint(new URL("https://user:pass@example.com/mcp"), { allowPrivate: false })).toBe("credentials");
  expect(await checkMcpEndpoint(new URL("ftp://example.com/mcp"), { allowPrivate: false })).toBe("scheme");
});
