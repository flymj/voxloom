// Group chat G4 over the real Agent API server (real parent console, real Runtime, only the model scripted): upload by ranges and resume, the engine's
// sniffing of what was uploaded, posting with attachments, ranged download, an Agent's turn given the image (vision model) or a line (no vision) and the
// text file in its inbound files, removal and the blob gone.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createAgentClient, type AgentBackend, type GroupEvent, type GroupStreamMessage, type GroupView } from "../sdk/agent-client/src/index.ts";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";
import { jpeg, PDF, PNG_1X1, sha256, text, textOfSize, WEBP_1X1 } from "./support/group-files.ts";

setDefaultTimeout(120_000);
afterEach(() => runFixtureCleanups());

let script: (agent: string, trigger: string, transcript: string) => string | undefined = () => undefined;
const modelStream = (request: { messages?: unknown; purpose?: string }) => {
  const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content) ? content.map(part => (part as { type?: string; text?: string }).type === "text" ? (part as { text: string }).text : "[non-text part]").join("\n") : JSON.stringify(content);
  const contents = ((request.messages ?? []) as Array<{ role: string; content: unknown }>).map(message => textOf(message.content));
  const joined = contents.join("\n");
  let reply: string | undefined;
  if (request.purpose === "final_delivery") {
    try { const task = JSON.parse(contents.find(content => content.includes("checked_task_answer")) ?? "{}") as { objective?: string; checked_task_answer?: string }; if (task.objective?.includes("a member of the group chat")) reply = task.checked_task_answer; } catch { /* not a group turn */ }
  } else {
    const name = /You are "([^"]+)", a member of the group chat/u.exec(joined)?.[1];
    const seq = /Answer message #(\d+) as one message/u.exec(joined)?.[1];
    if (name !== undefined && seq !== undefined) reply = script(name, new RegExp(`^#${seq} [^:\\n]+: ([^\\n]*)`, "mu").exec(joined)?.[1] ?? "", joined);
  }
  if (reply === undefined) return undefined;
  return (async function* () {
    for (const delta of reply.match(/.{1,6}/gsu) ?? [""]) yield { kind: "model.content.delta" as const, payload: { delta } };
    yield { kind: "model.stop" as const, payload: { reason: "stop" } };
  })();
};

type Setup = Awaited<ReturnType<typeof setup>>;
async function newSetup(vision: boolean) {
  const f = await setup({ modelStream: modelStream as never, vision });
  await f.finish((await f.run("warm up the runtime")).body.run.taskId);
  return f;
}
const eventId = (): string => `evt-${randomUUID()}`;
const clientOf = (f: Setup, token = f.token): AgentBackend => createAgentClient({ origin: f.parent.origin, token });
async function makeGroup(f: Setup) {
  const created = await f.call(f.token, "create_agent", { idempotencyKey: randomUUID(), name: "Looker" });
  const agent = { ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId as string };
  const made = await f.api(f.token, "POST", "/groups", { name: "Files room", agents: [agent], routing: { policy: "mention_only" } });
  expect(made.status).toBe(201);
  return { agent, id: made.body.group.groupId as string, group: made.body.group as GroupView };
}
/** A raw call on a blob route (the SDK has no wrapper for bytes in this test; the wire is the contract). */
const raw = (f: Setup, method: string, path: string, init: { body?: Uint8Array | string; headers?: Record<string, string>; token?: string } = {}) =>
  fetch(`${f.parent.origin}/api/agent/v1${path}`, { method, headers: { authorization: `Bearer ${init.token ?? f.token}`, ...(init.headers ?? {}) }, ...(init.body === undefined ? {} : { body: init.body }) });
const putWhole = (f: Setup, id: string, bytes: Uint8Array, token?: string) => raw(f, "PUT", `/groups/${id}/blobs/${sha256(bytes)}`, { body: bytes, ...(token === undefined ? {} : { token }) });
const putRange = (f: Setup, id: string, bytes: Uint8Array, start: number, end: number) =>
  raw(f, "PUT", `/groups/${id}/blobs/${sha256(bytes)}`, { body: bytes.subarray(start, end + 1), headers: { "content-range": `bytes ${start}-${end}/${bytes.length}` } });
const post = (f: Setup, id: string, body: Record<string, unknown>) => f.api(f.token, "POST", `/groups/${id}/messages`, { eventId: eventId(), ...body });
async function turnDone(f: Setup, id: string, count = 1): Promise<GroupEvent[]> {
  for (let i = 0; i < 800; i += 1) {
    const events = (await f.api(f.token, "GET", `/groups/${id}`)).body.group as GroupView;
    void events;
    const log: GroupEvent[] = []; const controller = new AbortController();
    try { for await (const frame of clientOf(f).groupEvents!(id, { signal: controller.signal })) { if (typeof (frame as { eventId?: unknown }).eventId === "string") log.push(frame as GroupEvent); if (frame.type === "ready" && i >= 0) { /* continue reading the replay */ } if (log.length > 0 && log.at(-1)!.seq >= events.headSeq) break; } } finally { controller.abort(); }
    if (log.filter(event => event.type === "turn.ended").length >= count) return log;
    await Bun.sleep(50);
  }
  throw new Error("the turn did not end");
}
const blobsDir = (f: Setup, id: string): string => join(f.paths.root, "groups", id, "blobs");

test("upload, sniffing, post, ranged download and removal over the owner door", async () => {
  script = () => undefined;
  const f = await newSetup(false);
  const { id } = await makeGroup(f);
  // A whole upload of a PNG, a spoofed text file (named like a photo later), a PDF.
  const fake = text("this is plain text pretending to be photo.png\n");
  for (const bytes of [PNG_1X1, fake, PDF]) {
    const put = await putWhole(f, id, bytes);
    expect(put.status).toBe(200);
  }
  expect(await (await putWhole(f, id, PNG_1X1)).json()).toMatchObject({ state: "complete", mediaType: "image/png", kind: "image", width: 1, height: 1, replayed: true });
  const meta = await (await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}/meta`)).json();
  expect(meta).toEqual({ sha256: sha256(fake), state: "held", size: fake.length, mediaType: "text/plain", kind: "file" });
  // A hash that is not the bytes' hash is refused and nothing is kept.
  const wrong = await raw(f, "PUT", `/groups/${id}/blobs/${sha256(text("something else"))}`, { body: text("these are not those bytes") });
  expect(wrong.status).toBe(400);
  expect((await wrong.json() as { details: { toolCode: string } }).details.toolCode).toBe("hash_mismatch");
  expect((await raw(f, "HEAD", `/groups/${id}/blobs/${sha256(text("something else"))}`)).status).toBe(404);
  // Post the three with names; the event carries the engine's reading, the spoofed name does not make it an image.
  const posted = await post(f, id, { text: "here are my files", attachments: [{ sha256: sha256(PNG_1X1), name: "shot.png", thumb: WEBP_1X1.toString("base64") }, { sha256: sha256(fake), name: "photo.png", private: true }, { sha256: sha256(PDF), name: "../paper.pdf" }] });
  expect(posted.status).toBe(201);
  expect(posted.body.event.body.attachments).toEqual([
    { sha256: sha256(PNG_1X1), name: "shot.png", mediaType: "image/png", size: PNG_1X1.length, kind: "image", width: 1, height: 1, thumb: WEBP_1X1.toString("base64") },
    { sha256: sha256(fake), name: "photo.png", mediaType: "text/plain", size: fake.length, kind: "file", private: true },
    { sha256: sha256(PDF), name: "_paper.pdf", mediaType: "application/pdf", size: PDF.length, kind: "file" },
  ]);
  const seq = posted.body.event.seq as number;
  // Refusals on a post: a blob nobody uploaded, a client-supplied type, too many.
  expect((await post(f, id, { text: "x", attachments: [{ sha256: sha256(text("not uploaded")), name: "a" }] })).body).toMatchObject({ code: "invalid_request", details: { toolCode: "blob_missing" } });
  expect((await post(f, id, { text: "x", attachments: [{ sha256: sha256(PDF), name: "a", mediaType: "image/png" }] })).body.details.toolCode).toBe("invalid_attachments");
  // Download: the whole blob, ranges, a suffix range, an unsatisfiable one; the type is the sniffed one and never inline.
  const whole = await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}`);
  expect(whole.status).toBe(200);
  expect(whole.headers.get("content-type")).toBe("text/plain");
  expect(whole.headers.get("content-disposition")).toBe("attachment");
  expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
  expect(whole.headers.get("accept-ranges")).toBe("bytes");
  expect(new Uint8Array(await whole.arrayBuffer())).toEqual(new Uint8Array(fake));
  const part = await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}`, { headers: { range: "bytes=5-12" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe(`bytes 5-12/${fake.length}`);
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(new Uint8Array(fake.subarray(5, 13)));
  const tail = await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}`, { headers: { range: "bytes=-4" } });
  expect(new Uint8Array(await tail.arrayBuffer())).toEqual(new Uint8Array(fake.subarray(fake.length - 4)));
  expect((await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}`, { headers: { range: `bytes=${fake.length + 10}-` } })).status).toBe(416);
  const head = await raw(f, "HEAD", `/groups/${id}/blobs/${sha256(PDF)}`);
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(PDF.length));
  // Removal: the log gets file.removed, the blob is gone, the message stays.
  const removed = await f.api(f.token, "DELETE", `/groups/${id}/messages/${seq}/attachments/${sha256(fake)}`);
  expect(removed.status).toBe(200);
  expect(removed.body).toMatchObject({ state: "removed", replayed: false });
  expect(existsSync(join(blobsDir(f, id), sha256(fake)))).toBe(false);
  expect((await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}`)).status).toBe(410);
  expect((await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}/meta`)).status).toBe(200);
  expect(((await (await raw(f, "GET", `/groups/${id}/blobs/${sha256(fake)}/meta`)).json()) as { state: string }).state).toBe("removed");
  const log: GroupEvent[] = []; const stop = new AbortController();
  for await (const frame of clientOf(f).groupEvents!(id, { signal: stop.signal })) { if (typeof (frame as { eventId?: unknown }).eventId === "string") log.push(frame as GroupEvent); if (log.at(-1)?.type === "file.removed") break; }
  stop.abort();
  expect(log.at(-1)).toMatchObject({ type: "file.removed", body: { sha256: sha256(fake), messageSeq: seq }, author: { kind: "human", accountId: f.alice.user.userId } });
  expect(log.find(event => event.seq === seq)!.type).toBe("message.posted");
  expect((await f.api(f.token, "DELETE", `/groups/${id}/messages/${seq}/attachments/${sha256(fake)}`)).body).toMatchObject({ replayed: true });
  expect((await f.api(f.token, "DELETE", `/groups/${id}/messages/${seq}/attachments/${sha256(text("nope"))}`)).status).toBe(404);
});

test("a large upload is resumable by ranges: HEAD says how far it got, a wrong offset is told where to go on, and the hash is checked at the end", async () => {
  const f = await newSetup(false);
  const { id } = await makeGroup(f);
  const big = textOfSize(9 * 1024 * 1024 + 123, "a large file that needs more than one request. ");
  const hash = sha256(big);
  const chunk = 4 * 1024 * 1024;
  const first = await putRange(f, id, big, 0, chunk - 1);
  expect(first.status).toBe(202);
  expect(await first.json()).toEqual({ sha256: hash, state: "partial", received: chunk, size: big.length });
  const head = await raw(f, "HEAD", `/groups/${id}/blobs/${hash}`);
  expect(head.status).toBe(202);
  expect(head.headers.get("x-blob-received")).toBe(String(chunk));
  expect((await raw(f, "GET", `/groups/${id}/blobs/${hash}/meta`).then(r => r.json()) as { state: string; received: number })).toMatchObject({ state: "partial", received: chunk });
  const wrong = await putRange(f, id, big, chunk + 10, 2 * chunk - 1);
  expect(wrong.status).toBe(409);
  expect(await wrong.json()).toMatchObject({ code: "revision_conflict", details: { toolCode: "offset_mismatch", received: chunk } });
  expect((await putRange(f, id, big, chunk, 2 * chunk - 1)).status).toBe(202);
  expect((await raw(f, "HEAD", `/groups/${id}/blobs/${hash}`)).headers.get("x-blob-received")).toBe(String(2 * chunk));
  // More than 8 MiB in one request is refused outright.
  const tooMuch = await raw(f, "PUT", `/groups/${id}/blobs/${sha256(textOfSize(9_000_000, "z"))}`, { body: textOfSize(9_000_000, "z") });
  expect(tooMuch.status).toBe(413);
  expect((await tooMuch.json() as { details: { toolCode: string } }).details.toolCode).toBe("chunk_too_large");
  const done = await putRange(f, id, big, 2 * chunk, big.length - 1);
  expect(done.status).toBe(200);
  expect(await done.json()).toMatchObject({ state: "complete", size: big.length, mediaType: "text/plain", replayed: false });
  expect(readdirSync(blobsDir(f, id))).toEqual([hash]);
  const back = new Uint8Array(await (await raw(f, "GET", `/groups/${id}/blobs/${hash}`)).arrayBuffer());
  expect(back.length).toBe(big.length);
  expect(sha256(back)).toBe(hash);
  // A range with a bad total or a start past the end is a refusal, not a guess.
  expect((await raw(f, "PUT", `/groups/${id}/blobs/${hash}`, { body: big.subarray(0, 5), headers: { "content-range": "bytes 0-9/5" } })).status).toBe(400);
  expect((await raw(f, "PUT", `/groups/${id}/blobs/${hash}`, { body: big.subarray(0, 5), headers: { "content-range": "garbage" } })).status).toBe(400);
});

test("limits are group settings: the size refusal and the quota refusal are different, with the numbers", async () => {
  const f = await newSetup(false);
  const { id } = await makeGroup(f);
  const bad = await f.api(f.token, "PATCH", `/groups/${id}`, { settings: { files: { maxFileBytes: 500 * 1024 * 1024 } } });
  expect(bad.body).toMatchObject({ code: "invalid_request", details: { toolCode: "invalid_files" } });
  const patched = await f.api(f.token, "PATCH", `/groups/${id}`, { settings: { files: { maxFileBytes: 300_000, quotaBytes: 1_048_576, retention: "30d" } } });
  expect(patched.body.group.files).toEqual({ maxFileBytes: 300_000, quotaBytes: 1_048_576, retention: "30d" });
  const large = await putWhole(f, id, textOfSize(300_001, "L"));
  expect(large.status).toBe(413);
  const sizeBody = await large.json() as { message: string; details: { toolCode: string; maxFileBytes: number; size: number } };
  expect(sizeBody.details).toMatchObject({ toolCode: "file_too_large", maxFileBytes: 300_000, size: 300_001 });
  expect(sizeBody.message).toBe("This file is 293.0 KiB (300001 bytes); the limit for one file in this group is 293.0 KiB (300000 bytes).");
  for (const seed of ["a", "b", "c"]) expect((await putWhole(f, id, textOfSize(290_000, seed))).status).toBe(200);
  const full = await putWhole(f, id, textOfSize(290_000, "d"));
  expect(full.status).toBe(413);
  const quotaBody = await full.json() as { message: string; details: { toolCode: string; usedBytes: number; quotaBytes: number } };
  expect(quotaBody.details).toMatchObject({ toolCode: "group_quota_exceeded", usedBytes: 870_000, quotaBytes: 1_048_576 });
  expect(quotaBody.message).toBe("This group holds 849.6 KiB (870000 bytes) of its 1 MiB (1048576 bytes) quota; 283.2 KiB (290000 bytes) more does not fit.");
  expect(quotaBody.details.toolCode).not.toBe(sizeBody.details.toolCode);
  expect(((await f.api(f.token, "GET", `/groups/${id}`)).body.group as GroupView & { fileUsage: unknown }).fileUsage).toEqual({ usedBytes: 870_000, blobs: 3 });
});

test("another account gets nothing: no blob of a group it is not in is served, accepted or described", async () => {
  const f = await newSetup(false);
  const { id } = await makeGroup(f);
  await putWhole(f, id, PNG_1X1);
  const bobToken = await f.mcpToken(f.bob);
  for (const [method, path] of [["HEAD", `/groups/${id}/blobs/${sha256(PNG_1X1)}`], ["GET", `/groups/${id}/blobs/${sha256(PNG_1X1)}`], ["GET", `/groups/${id}/blobs/${sha256(PNG_1X1)}/meta`]] as const) {
    expect((await raw(f, method, path, { token: bobToken })).status).toBe(404);
  }
  expect((await putWhole(f, id, text("bob writes"), bobToken)).status).toBe(404);
  expect((await f.api(bobToken, "DELETE", `/groups/${id}/messages/5/attachments/${sha256(PNG_1X1)}`)).status).toBe(404);
  expect((await raw(f, "GET", `/groups/${id}/blobs/not-a-hash`)).status).toBe(400);
  expect((await raw(f, "GET", `/groups/${id}/blobs/${sha256(PNG_1X1)}`, { token: "nope" })).status).toBe(401);
  const usage = await f.api(f.token, "POST", "/auth", undefined).catch(() => null);
  void usage;
});

test("a vision model is given the image as vision input and the text file as an inbound file; the transcript says what each is", async () => {
  gatewayTexts.length = 0;
  script = (agent, trigger) => agent === "Looker" && trigger.includes("what do you see") ? "A one pixel picture and a note." : undefined;
  const f = await newSetup(true);
  const { id, agent } = await makeGroup(f);
  const notes = text("Notes for the room: ship it on Friday.\n");
  await putWhole(f, id, PNG_1X1); await putWhole(f, id, notes);
  const posted = await post(f, id, { text: "@Looker what do you see", attachments: [{ sha256: sha256(PNG_1X1), name: "tiny.png" }, { sha256: sha256(notes), name: "notes.txt" }] });
  expect(posted.status).toBe(201);
  const log = await turnDone(f, id);
  expect(log.find(event => event.type === "turn.ended")).toMatchObject({ body: { outcome: "replied" } });
  expect(log.filter(event => event.type === "message.posted").at(-1)).toMatchObject({ author: { kind: "agent", ...agent }, body: { text: "A one pixel picture and a note." } });
  const turnText = gatewayTexts.find(item => item.includes('You are \\"Looker\\"') && item.includes("what do you see"))!;
  expect(turnText).toContain("[image: tiny.png, 1x1, image/png");
  expect(turnText).toContain("attached to this run as an image you can see");
  expect(turnText).toContain(PNG_1X1.toString("base64")); // the pixels reached the model as an image part
  expect(turnText).toContain("[file: notes.txt, text/plain");
  expect(turnText).toContain("notes.txt"); // listed among the run's inbound files
  const inbound = join(f.paths.root, "personal-inbound-files");
  const stored = existsSync(inbound) ? readdirSync(inbound, { recursive: true }).map(String) : [];
  expect(stored.some(name => name.endsWith("notes.txt"))).toBe(true);
});

test("a model without vision gets a line with the name and size and no pixels", async () => {
  gatewayTexts.length = 0;
  script = (agent, trigger) => agent === "Looker" && trigger.includes("what do you see") ? "I cannot see pictures." : undefined;
  const f = await newSetup(false);
  const { id } = await makeGroup(f);
  await putWhole(f, id, PNG_1X1);
  await post(f, id, { text: "@Looker what do you see", attachments: [{ sha256: sha256(PNG_1X1), name: "tiny.png" }] });
  const log = await turnDone(f, id);
  expect(log.find(event => event.type === "turn.ended")).toMatchObject({ body: { outcome: "replied" } });
  const turnText = gatewayTexts.find(item => item.includes('You are \\"Looker\\"') && item.includes("what do you see"))!;
  expect(turnText).toContain("[image: tiny.png, 1x1]");
  expect(turnText).not.toContain(PNG_1X1.toString("base64"));
  void jpeg;
});
