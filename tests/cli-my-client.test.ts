import { expect, test } from "bun:test";
import { MyClient, MyError, type FetchLike } from "../src/cli/my/client.ts";
import type { CliSession } from "../src/cli/my/session.ts";

const session: CliSession = { schemaVersion: 1, origin: "http://127.0.0.1:47821", accountId: "user-1", username: "alice", expiresAt: Date.now() + 60_000, secret: "s".repeat(43) };

test("download returns raw bytes with the same cookie, origin and redirect rules", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetcher: FetchLike = async (url, init) => {
    seen.push({ url, init });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "application/pdf" } });
  };
  const file = await new MyClient(session, fetcher).download("/api/auth/v1/personal-tasks/t/artifacts/r");
  expect([...file.bytes]).toEqual([1, 2, 3]);
  expect(file.headers.get("content-type")).toBe("application/pdf");
  expect(seen[0]?.url).toBe(`${session.origin}/api/auth/v1/personal-tasks/t/artifacts/r`);
  expect(new Headers(seen[0]?.init.headers).get("cookie")).toBe(`voxloom_session=${session.secret}`);
  expect(new Headers(seen[0]?.init.headers).get("origin")).toBe(session.origin);
});

test("download maps a JSON error body through the ordinary client error rules", async () => {
  const fetcher: FetchLike = async () => Response.json({ code: "not_found", message: "Not found." }, { status: 404 });
  await expect(new MyClient(session, fetcher).download("/artifact")).rejects.toBeInstanceOf(MyError);
});
