import { expect, test } from "bun:test";
import { startModelRelay } from "../src/executor/model-connection.ts";

test("relay preserves Zen shaping headers across token refresh and replaces its own credential", async () => {
  const seen: Request[] = [];
  let tokens = 0;
  const relay = startModelRelay({
    fetchToken: async () => ({ token: ++tokens === 1 ? "old-token" : "new-token", url: "http://127.0.0.1:12345" }),
    fetchImpl: (async (input, init) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      seen.push(request);
      return seen.length === 1 ? new Response(null, { status: 401 }) : Response.json({ ok: true });
    }) as typeof fetch,
  });
  try {
    const response = await fetch(`${relay.url}/p/renamed/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${relay.secret}`, "content-type": "application/json",
        "user-agent": "opencode/test-signature", "x-opencode-session": "ses_test-session",
        "x-owner-secret": "must-not-forward",
      },
      body: JSON.stringify({ model: "free-model", stream: true }),
    });
    expect(response.status).toBe(200);
    expect(tokens).toBe(2);
    expect(seen.map((request) => request.headers.get("authorization"))).toEqual(["Bearer old-token", "Bearer new-token"]);
    for (const request of seen) {
      expect(request.headers.get("user-agent")).toBe("opencode/test-signature");
      expect(request.headers.get("x-opencode-session")).toBe("ses_test-session");
      expect(request.headers.get("x-owner-secret")).toBeNull();
      expect(await request.json()).toEqual({ model: "free-model", stream: true });
    }
  } finally { relay.stop(); }
});
