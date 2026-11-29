import { expect, test } from "bun:test";
import { originAllowed } from "../src/web/request-origin.ts";

const listenerOrigin = "http://127.0.0.1:8765";

test("browser mutation origin matches the configured listener exactly", () => {
  expect(originAllowed(new Request(listenerOrigin, {
    headers: { origin: listenerOrigin },
  }), listenerOrigin, true)).toBe(true);
  expect(originAllowed(new Request(listenerOrigin), listenerOrigin, true)).toBe(false);
});

test("only non-loopback listeners fall back to the request Host header", () => {
  const request = new Request(listenerOrigin, {
    headers: { origin: "https://public.example:8843", host: "public.example:8843" },
  });
  expect(originAllowed(request, listenerOrigin, true)).toBe(false);
  expect(originAllowed(request, listenerOrigin, false)).toBe(true);
});

test("host fallback rejects absent or invalid headers and mismatched ports", () => {
  const rejectedHeaders: Record<string, string>[] = [
    { host: "public.example" },
    { origin: "https://public.example" },
    { origin: "malformed", host: "public.example" },
    { origin: "https://public.example:8843", host: "public.example" },
  ];
  for (const headers of rejectedHeaders) {
    const request = new Request(listenerOrigin, { headers });
    expect(originAllowed(request, listenerOrigin, false)).toBe(false);
  }
});
