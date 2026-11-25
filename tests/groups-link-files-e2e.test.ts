// Group chat G4 across TWO real engines (the G2 fixture of groups-link-e2e.test.ts): files travel through the group link.
// Group chat G2 with TWO real engines: two `voxloom up` instances (own data directory, own executor child, own engine key) linked over
// loopback TLS (the SSH A2A listener with a pinned self-signed certificate); only the upstream model is scripted. One person (a person link
// signed by each engine), a group created on A with A's Agent, B's Agent added through B's signed attestation, replicas, outbox, a home that
// goes away and returns, an engine that is offline, removal, and moving the home. Run alone (it spawns two executors).
// The engines run in this process; each has its own data directory, console, executor process and key.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";
import { seedDefaultProviderSkills } from "./provider-skills-fixture.ts";
import { createAgentClient, supportsGroupFiles, supportsGroupLinks, type AgentRef, type GroupEvent, type GroupView } from "../sdk/agent-client/src/index.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { writeProvisionsRoot } from "../src/config/provisions.ts";
import { runEndpoint } from "../src/cli/endpoint.ts";
import { runUp, UP_EXIT, type UpReady } from "../src/personal/up.ts";
import { verifyLoggedEvent } from "../src/groups/verify.ts";
import { foldGroup } from "../src/groups/rules.ts";

setDefaultTimeout(300_000);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const until = async (predicate: () => boolean | Promise<boolean>, what: string, ms = 90_000): Promise<void> => { const end = Date.now() + ms; while (!(await predicate()) && Date.now() < end) await Bun.sleep(50); if (!(await predicate())) throw new Error(`timed out: ${what}`); };

const modelSaw: string[] = [];
function scriptedModel() {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/chat/completions") return new Response("no", { status: 404 });
      const body = await request.json() as { messages: Array<{ role: string; content?: unknown }>; tools?: unknown[]; stream?: boolean };
      const joined = JSON.stringify(body.messages);
      modelSaw.push(joined);
      const group = /You are \\"([^"\\]+)\\", a member of the group chat/u.exec(joined)?.[1];
      const text = checkedDeliveryAnswer(body.messages, body.tools) ?? (group === undefined ? "Scripted answer: pong" : `${group} read the transcript and says hello`);
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "u1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      if (body.stream === false) return Response.json({ id: "u1", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }] });
      return new Response([chunk({ role: "assistant", content: text }, null), chunk({}, "stop")].map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

function freePort(): number { const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }); const port = probe.port!; probe.stop(true); return port; }

interface Machine { name: string; root: string; origin: string; port: number; certDir: string; modelUrl: string; ownerId?: string }
function machine(name: string, modelUrl: string): Machine {
  const root = mkdtempSync(join(tmpdir(), `vlg4e2e-${name}-`));
  cleanups.push(() => removeAccountTestRoot(root));
  const certDir = mkdtempSync(join(tmpdir(), `vlg4e2e-cert-${name}-`));
  cleanups.push(() => removeAccountTestRoot(certDir));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-days", "30", "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem")], { stdio: "ignore" });
  seedDefaultProviderSkills(root);
  writeProvisionsRoot(root, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: modelUrl, apiKey: "sk-live-UPSTREAM-KEY-g2-link-0123456789abcdef", apiFormat: "openai", models: ["model"], sharedModels: ["model"] },
  ] });
  return { name, root, certDir, modelUrl, port: freePort(), origin: "" };
}

async function boot(m: Machine) {
  const paths = resolvePaths(m.root);
  let stop!: () => void;
  const shutdown = new Promise<void>(resolve => { stop = resolve; });
  const ready = Promise.withResolvers<UpReady>();
  const err: string[] = [];
  const env = { ...process.env, VOXLOOM_PERSONAL_SSH_A2A_ORIGIN: `https://127.0.0.1:${m.port}`, VOXLOOM_PERSONAL_SSH_A2A_CERT: join(m.certDir, "cert.pem"), VOXLOOM_PERSONAL_SSH_A2A_KEY: join(m.certDir, "key.pem") };
  const finished = runUp({ paths, port: 0, json: true, shutdown: () => shutdown, out: () => {}, err: text => err.push(text), env, onReady: value => ready.resolve(value) });
  finished.then(result => { if (result.code !== 0) ready.reject(new Error(`up exited ${result.code}: ${err.join("")}`)); });
  const report = await ready.promise;
  const printed = JSON.parse(runEndpoint(["--json", "--with-token"], { paths, json: false }).stdout) as { token: string };
  const client = createAgentClient({ origin: report.origin, token: printed.token });
  const meta = await client.meta();
  expect(supportsGroupLinks(meta)).toBe(true);
  expect(supportsGroupFiles(meta)).toBe(true);
  const pin = createHash("sha256").update(new X509Certificate(readFileSync(join(m.certDir, "cert.pem"))).raw).digest("hex");
  expect(meta.engine!.link).toEqual({ origin: `https://127.0.0.1:${m.port}`, certPin: pin });
  let stopped = false;
  const down = async () => { if (stopped) return; stopped = true; stop(); expect((await finished).code).toBe(UP_EXIT.ok); };
  cleanups.push(down);
  return { m, report, client, meta, owner: report.owner.accountId, token: printed.token, stop: down };
}
type Engine = Awaited<ReturnType<typeof boot>>;

async function createAgent(e: Engine, name: string): Promise<AgentRef> {
  const created = await fetch(`${e.report.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${e.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_agent", arguments: { idempotencyKey: randomUUID(), name } } }) });
  const made = JSON.parse(((await created.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { agentId: string };
  return { ownerAccountId: e.owner, agentId: made.agentId };
}

/** Links the two engines as one person and builds the group the way the desktop does (docs/group-links-client-wiring.md). */
async function wire(a: Engine, b: Engine) {
  const link = { personId: `person-${randomUUID().slice(0, 12)}`, accounts: [{ engineId: a.meta.engine!.id, accountId: a.owner }, { engineId: b.meta.engine!.id, accountId: b.owner }] };
  const signatures = [await a.client.signPersonLink!(link), await b.client.signPersonLink!(link)];
  await a.client.putPersonLink!({ link, signatures });
  await b.client.putPersonLink!({ link, signatures });
  const alpha = await createAgent(a, "Alpha");
  const beta = await createAgent(b, "Beta");
  const group = await a.client.createGroup!({ name: "Two machines", agents: [alpha] });
  const attestation = await b.client.attestGroupAgent!(beta);
  const added = await a.client.addRemoteGroupAgents!(group.groupId, [attestation]);
  expect(added.links).toHaveLength(1);
  const grant = added.links![0]!;
  await b.client.putGroupLink!(group.groupId, { home: grant.home, token: grant.token });
  return { link, alpha, beta, groupId: group.groupId, grant, added };
}

const logOf = async (e: Engine, groupId: string): Promise<GroupEvent[]> => {
  const out: GroupEvent[] = [];
  const abort = new AbortController();
  const stream = e.client.groupEvents!(groupId, { signal: abort.signal });
  const head = (await e.client.getGroup!(groupId)).headSeq;
  for await (const frame of stream) { if ("eventId" in frame) { out.push(frame as GroupEvent); if ((frame as GroupEvent).seq >= head) break; } }
  abort.abort();
  return out;
};
const groupOf = async (e: Engine, groupId: string): Promise<GroupView | null> => { try { return await e.client.getGroup!(groupId); } catch { return null; } };


const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const WEBP = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");

test("files across two real engines: the home keeps what members post, a replica fetches on first read and before its Agent's turn, removal reaches both", async () => {
  const model = scriptedModel();
  const a = await boot(machine("a", model));
  const b = await boot(machine("b", model));
  const { beta, groupId } = await wire(a, b);
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await a.client.getGroup!(groupId)).headSeq, "B has a complete copy");
  const clientA = a.client as Required<Pick<typeof a.client, "uploadGroupBlob" | "getGroupBlob" | "groupBlobMeta" | "headGroupBlob" | "removeGroupFile" | "postGroupMessage" | "getGroup" | "updateGroup">>;
  const clientB = b.client as typeof clientA;

  // 1. A person on the home posts a picture (with a thumbnail) and a text file. The event carries metadata and the thumb to the replica at once;
  //    the bytes are not on B until B is asked for them.
  const notes = new TextEncoder().encode("Release notes: the checklist is in the second tab.\n");
  await clientA.uploadGroupBlob(groupId, PNG); await clientA.uploadGroupBlob(groupId, notes);
  const first = await clientA.postGroupMessage(groupId, { eventId: "evt-files-a-0001", text: "here is the screenshot", attachments: [{ sha256: sha256(PNG), name: "shot.png", thumb: WEBP.toString("base64") }, { sha256: sha256(notes), name: "notes.txt", private: true }] });
  expect((first.event as Extract<GroupEvent, { type: "message.posted" }>).body.attachments).toEqual([
    { sha256: sha256(PNG), name: "shot.png", mediaType: "image/png", size: PNG.length, kind: "image", width: 1, height: 1, thumb: WEBP.toString("base64") },
    { sha256: sha256(notes), name: "notes.txt", mediaType: "text/plain", size: notes.length, kind: "file", private: true },
  ]);
  await until(async () => (await groupOf(b, groupId))?.headSeq === (await clientA.getGroup(groupId)).headSeq, "B follows");
  expect((await logOf(b, groupId)).find(event => event.eventId === "evt-files-a-0001")).toMatchObject({ body: { attachments: [{ thumb: WEBP.toString("base64"), kind: "image" }, { private: true }] } });
  expect(await clientB.groupBlobMeta(groupId, sha256(PNG))).toMatchObject({ state: "remote", size: PNG.length, mediaType: "image/png", kind: "image" });
  expect(await clientB.headGroupBlob(groupId, sha256(PNG))).toMatchObject({ state: "remote", size: PNG.length });
  const fetched = await clientB.getGroupBlob(groupId, sha256(PNG));
  expect(new Uint8Array(fetched.bytes)).toEqual(new Uint8Array(PNG));
  expect(fetched.mediaType).toBe("image/png");
  expect(await clientB.groupBlobMeta(groupId, sha256(PNG))).toMatchObject({ state: "held" });
  const ranged = await clientB.getGroupBlob(groupId, sha256(PNG), { start: 1, end: 3 });
  expect(ranged).toMatchObject({ status: 206, range: { start: 1, end: 3 }, size: PNG.length });
  expect(new Uint8Array(ranged.bytes)).toEqual(new Uint8Array(PNG.subarray(1, 4)));
  expect(await clientB.groupBlobMeta(groupId, sha256(notes))).toMatchObject({ state: "remote" }); // never asked for: still only the event

  // 2. B's Agent is granted a turn on a post of A that carries a file B does not hold: B fetches it from A before the run and lists it for the Agent.
  const second = new TextEncoder().encode("Second file: only the Agent's turn asks for it.\n");
  await clientA.uploadGroupBlob(groupId, second);
  modelSaw.length = 0;
  await clientA.postGroupMessage(groupId, { eventId: "evt-files-a-0002", text: "@Beta please read this", attachments: [{ sha256: sha256(second), name: "second.txt" }] });
  await until(async () => (await logOf(a, groupId)).filter(event => event.type === "turn.ended").length >= 1, "Beta answered");
  const turnInput = modelSaw.find(text => text.includes('You are \\"Beta\\"') && text.includes("please read this"))!;
  expect(turnInput).toContain("[file: second.txt, text/plain");
  expect(turnInput).toContain("placed in this run's inbound files");
  expect(turnInput).not.toContain("not available to you");
  expect(await clientB.groupBlobMeta(groupId, sha256(second))).toMatchObject({ state: "held" });
  void beta;

  // 3. A person on B posts a file: it is uploaded to B, B's link sends it to the home before the home logs the message, and A can serve it.
  const fromB = new TextEncoder().encode("%PDF-1.4 a document written on the other machine\n");
  await clientB.uploadGroupBlob(groupId, fromB);
  const pending = await clientB.postGroupMessage(groupId, { eventId: "evt-files-b-0001", text: "my document", attachments: [{ sha256: sha256(fromB), name: "doc.pdf" }] });
  expect((pending.event as Extract<GroupEvent, { type: "message.posted" }>).body.attachments![0]).toMatchObject({ mediaType: "application/pdf", kind: "file" });
  await until(async () => (await logOf(a, groupId)).some(event => event.eventId === "evt-files-b-0001"), "A logged B's post");
  const onA = await clientA.getGroupBlob(groupId, sha256(fromB));
  expect(new Uint8Array(onA.bytes)).toEqual(new Uint8Array(fromB));
  await until(async () => (await clientB.getGroup(groupId)).pending!.length === 0, "B reconciled");

  // 4. The poster removes a file on B: the removal is a proposal to the home; when folded, both engines delete the blob and the message stays.
  const removal = await clientB.removeGroupFile(groupId, (await logOf(a, groupId)).find(event => event.eventId === "evt-files-b-0001")!.seq, sha256(fromB));
  expect(removal.state).toBe("pending");
  await until(async () => (await clientA.headGroupBlob(groupId, sha256(fromB))).state === "removed", "the home deleted it");
  await until(async () => (await clientB.headGroupBlob(groupId, sha256(fromB))).state === "removed", "the replica deleted it");
  await expect(clientA.getGroupBlob(groupId, sha256(fromB))).rejects.toMatchObject({ status: 410 });
  const finalA = await logOf(a, groupId);
  expect(finalA.find(event => event.type === "file.removed")).toMatchObject({ body: { sha256: sha256(fromB) }, author: { kind: "human", accountId: b.owner, engineId: b.meta.engine!.id } });
  await until(async () => JSON.stringify(await logOf(b, groupId)) === JSON.stringify(await logOf(a, groupId)), "the logs agree");
  expect(finalA.find(event => event.eventId === "evt-files-b-0001")!.type).toBe("message.posted");

  // 5. Limits live on the home and replicate: a member engine refuses what the group's limit forbids before sending anything.
  await clientA.updateGroup(groupId, { settings: { files: { maxFileBytes: 65_536 } } });
  await until(async () => (await clientB.getGroup(groupId)).files!.maxFileBytes === 65_536, "B knows the limit");
  await expect(clientB.uploadGroupBlob(groupId, new Uint8Array(70_000).fill(97))).rejects.toMatchObject({ code: "payload_too_large", toolCode: "file_too_large" });
});
