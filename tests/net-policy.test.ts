// H2: the outbound address policy shared by card, RPC and artifact-url fetches.
import { expect, test } from "bun:test";
import { checkOutboundUrl, isPrivateAddress } from "../src/accounts/personal-tools/net-policy.ts";

const noDns = async (): Promise<string[]> => { throw new Error("must not resolve"); };
const check = (url: string, resolve: (h: string) => Promise<string[]> = noDns) =>
  checkOutboundUrl(new URL(url), { resolve });

test("scheme: http and https alike, loopback included; other schemes never", async () => {
  expect(await check("https://8.8.8.8/x")).toBe("ok");
  expect(await check("http://8.8.8.8/x")).toBe("ok");
  expect(await check("ftp://8.8.8.8/x")).toBe("scheme");
  expect(await check("http://127.0.0.1:9/x")).toBe("ok");
  expect(await check("http://localhost:9/x")).toBe("ok");
  expect(await check("http://[::1]:9/x")).toBe("ok");
  expect(await check("https://localhost/x")).toBe("ok");
  expect(await check("https://127.0.0.1/x")).toBe("ok");
  expect(await check("https://[::1]/x")).toBe("ok");
});

test("credentials in the URL are refused", async () => {
  expect(await check("https://user:pw@8.8.8.8/x")).toBe("credentials");
  expect(await check("https://user@8.8.8.8/x")).toBe("credentials");
});

test("literal private, link-local, unspecified and carrier-NAT addresses are refused; loopback and public ones pass", async () => {
  for (const host of ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "100.127.255.255",
    "[fc00::1]", "[fd12::1]", "[fe80::1]", "[::ffff:10.0.0.1]", "[::]", "[ff02::1]"]) {
    expect(await check(`https://${host}/x`)).toBe("private");
  }
  for (const host of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.0.1", "1.1.1.1", "127.0.0.2", "[2606:4700:4700::1111]"]) {
    expect(await check(`https://${host}/x`)).toBe("ok");
  }
  expect(isPrivateAddress("10.0.0.1")).toBe(true);
  expect(isPrivateAddress("not an ip")).toBe(true);
});

test("a name is judged by what it resolves to: private, mixed and unresolvable are refused", async () => {
  expect(await check("https://peer.example.test/x", async () => ["93.184.216.34"])).toBe("ok");
  expect(await check("https://peer.example.test/x", async () => ["2606:2800:220:1::1", "93.184.216.34"])).toBe("ok");
  expect(await check("https://peer.example.test/x", async () => ["10.0.0.5"])).toBe("private");
  expect(await check("https://peer.example.test/x", async () => ["93.184.216.34", "192.168.0.9"])).toBe("private");
  expect(await check("https://peer.example.test/x", async () => ["::ffff:10.0.0.1"])).toBe("private");
  // Loopback is an ordinary reachable host, so a name pointing at it is accepted like the literal.
  expect(await check("https://peer.example.test/x", async () => ["127.0.0.1"])).toBe("ok");
  expect(await check("https://peer.example.test/x", async () => { throw new Error("nxdomain"); })).toBe("resolve");
  expect(await check("https://peer.example.test/x", async () => [])).toBe("resolve");
});
