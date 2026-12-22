import { afterEach, expect, test } from "bun:test";
import { Role, TaskState, type AgentCard } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore, JsonRpcTransportHandler, defaultServerCallContextBuilder, validateVersion, type AgentExecutionEvent, type AgentExecutor, type ExecutionEventBus, type RequestContext } from "@a2a-js/sdk/server";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentClient, conversation, run, supportsA2aImport, supportsA2aInvites } from "../sdk/agent-client/src/index.ts";
import { A2aCallAdapter, A2aPreviewError, previewA2aTarget, validateCardUrl } from "../src/accounts/personal-tools/a2a-client.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { checkOutboundUrl, resolveAndCheckOutboundUrl } from "../src/accounts/personal-tools/net-policy.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { agentCreateSchema } from "../src/domain.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { featureEnabled } from "../src/config/features.ts";
import { fixture, gatewayTexts, runFixtureCleanups } from "./agent-api-fixture.ts";
import { checkedDeliveryAnswer } from "./helpers/checked-delivery.ts";

const tempDirs: string[] = [];
afterEach(async () => {
  await runFixtureCleanups();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeSelfSignedCert(dir: string, cn = "localhost"): { cert: Buffer; key: Buffer; pin: string } {
  const certFile = join(dir, "cert.pem");
  const keyFile = join(dir, "key.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-subj", `/CN=${cn}`, "-days", "30",
    "-keyout", keyFile, "-out", certFile,
  ], { stdio: "ignore" });
  const cert = readFileSync(certFile);
  const key = readFileSync(keyFile);
  const pin = createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
  return { cert, key, pin };
}

test.skipIf(!featureEnabled("a2a"))("SSH-only peers see both Agent Cards and delegate in both directions", async () => {
  const sshHost = process.env.VOXLOOM_TEST_SSH_HOST;
  const sshDir = process.env.VOXLOOM_TEST_SSH_DIR;
  const workerDir = process.env.VOXLOOM_TEST_SSH_PEER;
  const ssh = sshHost === undefined ? null : ["ssh", "-T", "-o", "RemoteCommand=none", "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes"];
  const localPort = 54823;
  const remotePort = 54824;
  async function peer(name: string) {
    const f = await fixture({
      ...(process.env.VOXLOOM_TEST_SSH_CONTROL === undefined ? {} : { port: Number(process.env.VOXLOOM_TEST_SSH_CONTROL) }),
      sshA2aIngress: (root, ownerId) => {
        const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        const port = probe.port!;
        probe.stop(true);
        const listenPort = process.env.VOXLOOM_TEST_SSH_PORT === undefined ? (ssh === null ? port : localPort) : Number(process.env.VOXLOOM_TEST_SSH_PORT);
        return { origin: `https://127.0.0.1:${listenPort}`, hostname: "127.0.0.1", port: listenPort, tls: makeSelfSignedCert(root), ownerId };
      },
      modelStream: async function* (request) {
        const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
        const input = request.messages.find(message => message.role === "user")?.content;
        const results = request.messages.filter(message => message.role === "tool");
        const delegate = typeof input === "string" && input.startsWith("Delegate to ");
        if (delivery !== null || !delegate || results.length >= 2) {
          const answer = delivery ?? (delegate ? String(results.at(-1)?.content) : `Completed by ${name}`);
          yield { kind: "model.content.delta", payload: { delta: answer } };
          yield { kind: "model.stop", payload: { reason: "stop" } };
          return;
        }
        const operation = results.length === 0 ? "list" : "call";
        const schema = request.tool_schemas.find(value => {
          const tool = value as { function?: { name?: string }; name?: string };
          return (tool.function?.name ?? tool.name)?.replace(/[._-]/g, "") === `agentcall${operation}`;
        }) as { function?: { name?: string }; name?: string } | undefined;
        expect(schema).toBeDefined();
        const toolName = (schema!.function?.name ?? schema!.name)!;
        let args = {};
        if (operation === "call") {
          const result = String(results[0]!.content);
          const list = JSON.parse(result.slice(result.indexOf("{")));
          expect(list.output).toHaveProperty("targets");
          const card = list.output.targets.find((target: { name: string }) => target.name === input.slice("Delegate to ".length));
          expect(card?.agent_id).toBeDefined();
          args = { target: { agent_id: card.agent_id, owner_account_id: card.owner_account_id }, message: "Do the delegated task", wait_seconds: 30 };
        }
        const id = randomUUID();
        const json = JSON.stringify(args);
        yield { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name: toolName } };
        yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } };
        yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name: toolName, arguments: json } };
        yield { kind: "model.stop", payload: { reason: "tool_calls" } };
      },
    });
    const token = await f.mcpToken(f.alice);
    const created = await f.call(token, "create_agent", { idempotencyKey: randomUUID(), name });
    expect(created.isError).toBe(false);
    const ref = { ownerAccountId: f.alice.user.userId, agentId: created.payload.agentId as string };
    const client = createAgentClient({ origin: f.parent.origin, token });
    const ready = await run(client, { agent: ref, input: "Ready check" });
    expect(await ready.text()).toContain(`Completed by ${name}`);
    const invite = await client.createA2aInvite!(ref, 1, { ssh: true });
    expect(invite.certPin).toBeDefined();
    return { name, ref, client, invite, origin: f.parent.origin, token };
  }
  if (workerDir !== undefined) {
    const { client: _client, ...contact } = await peer("Remote Agent");
    const pending = join(workerDir, "pending.json");
    writeFileSync(pending, JSON.stringify(contact), { mode: 0o600 });
    const { renameSync } = await import("node:fs");
    renameSync(pending, join(workerDir, "peer.json"));
    while (!existsSync(join(workerDir, "stop"))) await Bun.sleep(50);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "voxloom-ssh-peer-"));
  tempDirs.push(dir);
  if (ssh !== null && sshHost !== undefined) {
    if (!/^\/tmp\/flybots-a2a\.[A-Za-z0-9]+\/voxloom$/u.test(sshDir ?? "") || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/u.test(sshHost)) throw new Error("Invalid SSH test host or fixture directory");
  }
  const local = await peer("Local Agent");
  async function delegateBoth(contact: Omit<typeof local, "client">) {
    const remote = { ...contact, client: createAgentClient({ origin: contact.origin, token: contact.token }) };
    for (const [source, destination] of [[local, remote], [remote, local]] as const) {
      const { change } = await source.client.createChange!({ tool: "import_a2a_agent_with_key", args: { name: destination.name, cardUrl: destination.invite.address, certPin: destination.invite.certPin } });
      const result = await source.client.decideChange!(change.changeId, { decision: "approve", digest: change.digest, fields: { bearerToken: destination.invite.key } });
      expect({ direction: `${source.name} to ${destination.name}`, state: result.state }).toEqual({ direction: `${source.name} to ${destination.name}`, state: "applied" });
      expect((await source.client.agents()).find(agent => agent.name === destination.name)).toMatchObject({ kind: "a2a", callable: { submitTask: true } });
      const delegated = await run(source.client, { agent: source.ref, input: `Delegate to ${destination.name}` });
      const text = await delegated.text();
      expect(await source.client.getRun(delegated.run.taskId)).toMatchObject({ status: "completed" });
      expect(text).toContain(`Completed by ${destination.name}`);
    }
  }
  if (ssh !== null && sshHost !== undefined) {
    const controlPort = 54825;
    const peerRoot = `${sshDir}/ssh-peer-${randomUUID()}`;
    const worker = Bun.spawn([...ssh, "-L", `127.0.0.1:${remotePort}:127.0.0.1:${remotePort}`,
      "-L", `127.0.0.1:${controlPort}:127.0.0.1:${controlPort}`, "-R", `127.0.0.1:${localPort}:127.0.0.1:${localPort}`, sshHost,
      `cd ${sshDir} && mkdir -p ${peerRoot} && VOXLOOM_TEST_SSH_PEER=${peerRoot} VOXLOOM_TEST_SSH_PORT=${remotePort} VOXLOOM_TEST_SSH_CONTROL=${controlPort} bun test tests/agent-api-a2a-import.test.ts -t 'SSH-only peers'`], { stdout: "ignore", stderr: "inherit" });
    try {
      const deadline = Date.now() + 20_000;
      while (worker.exitCode === null && Date.now() < deadline) {
        const read = Bun.spawn([...ssh, sshHost, `test -f ${peerRoot}/peer.json && cat ${peerRoot}/peer.json`], { stdout: "pipe", stderr: "ignore" });
        const data = await new Response(read.stdout).text();
        if (await read.exited === 0) {
          await delegateBoth(JSON.parse(data));
          return;
        }
        await Bun.sleep(250);
      }
      throw new Error("The SSH fixture did not start before the deadline");
    } finally {
      const stop = Bun.spawn([...ssh, sshHost, `touch ${peerRoot}/stop && rm -f ${peerRoot}/peer.json`], { stdout: "ignore", stderr: "ignore" });
      if (await stop.exited !== 0) worker.kill();
      await worker.exited;
    }
  }
  const worker = Bun.spawn([process.execPath, "test", import.meta.path, "-t", "SSH-only peers"], {
    env: { ...process.env, VOXLOOM_TEST_SSH_PEER: dir }, stdout: "ignore", stderr: "inherit",
  });
  try {
    const file = join(dir, "peer.json");
    const deadline = Date.now() + 15_000;
    while (!existsSync(file) && worker.exitCode === null && Date.now() < deadline) await Bun.sleep(50);
    expect(existsSync(file)).toBe(true);
    await delegateBoth(JSON.parse(readFileSync(file, "utf8")));
  } finally {
    writeFileSync(join(dir, "stop"), "");
    await worker.exited;
  }
}, 60_000);

test("domain & net-policy enforce certPin https-only, LAN allowPrivate opt-in, and block metadata/credentials", async () => {
  const validPin = "a".repeat(64);
  const baseA2a = {
    displayName: "Remote",
    modelId: "a2a:remote",
    kind: "a2a" as const,
    a2aCardUrl: "https://peer.example.com/.well-known/agent-card.json",
  };
  expect(agentCreateSchema.safeParse({ ...baseA2a, a2aCertPin: validPin }).success).toBe(true);
  expect(agentCreateSchema.safeParse({ ...baseA2a, a2aCardUrl: "http://peer.example.com/card", a2aCertPin: validPin }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ ...baseA2a, a2aCertPin: "not-a-pin" }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ displayName: "Local", modelId: "m", kind: "local", a2aCertPin: validPin }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ displayName: "Local", modelId: "m", kind: "local", a2aAllowPrivate: true }).success).toBe(false);

  expect(agentCreateSchema.safeParse({ ...baseA2a, a2aCardUrl: "https://192.168.1.50/card" }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ ...baseA2a, a2aCardUrl: "https://192.168.1.50/card", a2aAllowPrivate: true, a2aCertPin: validPin }).success).toBe(true);
  expect(agentCreateSchema.safeParse({ ...baseA2a, a2aCardUrl: "http://169.254.169.254/latest", a2aAllowPrivate: true }).success).toBe(false);
  expect(agentCreateSchema.safeParse({ ...baseA2a, a2aCardUrl: "https://user:pass@192.168.1.50/card", a2aAllowPrivate: true }).success).toBe(false);

  expect(validateCardUrl("https://10.0.0.5/card")).toBeNull();
  expect(validateCardUrl("https://10.0.0.5/card", { allowPrivate: true })?.hostname).toBe("10.0.0.5");
  expect(validateCardUrl("http://169.254.169.254/card", { allowPrivate: true })).toBeNull();

  expect(await checkOutboundUrl(new URL("https://lan.example/card"), { resolve: async () => ["192.168.10.20"] })).toBe("private");
  const lan = await resolveAndCheckOutboundUrl(new URL("https://lan.example/card"), { allowPrivate: true, resolve: async () => ["192.168.10.20"] });
  expect(lan.decision).toBe("ok");
  expect(lan.hasPrivateAddress).toBe(true);
  expect(await checkOutboundUrl(new URL("https://meta.example/card"), { allowPrivate: true, resolve: async () => ["169.254.169.254"] })).toBe("private");
  expect(await checkOutboundUrl(new URL("https://zero.example/card"), { allowPrivate: true, resolve: async () => ["0.0.0.0"] })).toBe("private");
});

test("pinned TLS preview rejects wrong pin and expired cert in secureConnect before sending HTTP/Authorization bytes, refuses redirects & unauthorized LAN", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-a2a-pin-")));
  tempDirs.push(dir);
  const { cert, key, pin } = makeSelfSignedCert(dir);
  let sawHttpRequests = 0;
  let sawAuthHeaders = 0;

  let tlsPort = 0;
  const tlsPeer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert, key },
    fetch(req): Response {
      sawHttpRequests += 1;
      if (req.headers.get("authorization")) sawAuthHeaders += 1;
      const url = new URL(req.url);
      if (url.pathname === "/redirect") return Response.redirect(`https://127.0.0.1:${tlsPort}/card`, 302);
      return Response.json({
        name: "Pinned Peer",
        description: "Self-signed HTTPS A2A peer",
        version: "1.0",
        supportedInterfaces: [{ url: `https://127.0.0.1:${tlsPort}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
        capabilities: { streaming: true },
        skills: [{ id: "echo", name: "Echo", description: "Echoes messages" }],
      });
    },
  });
  tlsPort = tlsPeer.port!;
  const redirectPeer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response(null, { status: 302, headers: { location: "https://example.com/other" } });
    },
  });

  try {
    // 1. Wrong pin must abort on secureConnect with ZERO HTTP bytes or Authorization headers sent.
    await expect(previewA2aTarget({
      cardUrl: `https://127.0.0.1:${tlsPeer.port}/card`,
      token: "vlu_super_secret_should_never_leave_wire",
      certPin: "0".repeat(64),
    })).rejects.toMatchObject({ code: "pin_mismatch" });
    expect(sawHttpRequests).toBe(0);
    expect(sawAuthHeaders).toBe(0);

    // 2. Expired certificate (simulated clock past validTo) must abort before HTTP bytes leave.
    await expect(previewA2aTarget({
      cardUrl: `https://127.0.0.1:${tlsPeer.port}/card`,
      token: "vlu_super_secret_should_never_leave_wire",
      certPin: pin,
      now: () => Date.now() + 365 * 86_400_000,
    })).rejects.toMatchObject({ code: "cert_expired" });
    expect(sawHttpRequests).toBe(0);
    expect(sawAuthHeaders).toBe(0);

    // 3. Correct pin succeeds.
    const okPreview = await previewA2aTarget({
      cardUrl: `https://127.0.0.1:${tlsPeer.port}/card`,
      certPin: pin,
    });
    expect(okPreview).toMatchObject({
      name: "Pinned Peer",
      description: "Self-signed HTTPS A2A peer",
      pinned: true,
      isPrivateAddress: false,
      streaming: true,
      auth: "none",
    });

    // 4. Redirects are refused.
    await expect(previewA2aTarget({ cardUrl: `https://127.0.0.1:${tlsPeer.port}/redirect`, certPin: pin })).rejects.toMatchObject({ code: "redirect_refused" });
    await expect(previewA2aTarget({ cardUrl: `http://127.0.0.1:${redirectPeer.port}/card` })).rejects.toBeInstanceOf(A2aPreviewError);

    // 5. Private LAN DNS resolution is blocked without allowPrivate, permitted with allowPrivate: true.
    await expect(previewA2aTarget({
      cardUrl: "https://lan-peer.internal/card",
      netResolve: async () => ["192.168.1.44"],
    })).rejects.toMatchObject({ code: "private_address_denied", isPrivateAddress: true });
  } finally {
    await tlsPeer.stop(true);
    await redirectPeer.stop(true);
  }
});

test.skipIf(!featureEnabled("a2a"))("symmetric dual-peer A2A flow: preview, secret-field Change import, direct multi-turn human chat, agent_call, refresh, and invite revocation", async () => {
  let providerCert!: Buffer;
  let providerPin!: string;
  let providerOrigin!: string;
  const provider = await fixture({
    a2aIngress: (root, ownerId) => {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port!;
      probe.stop(true);
      const tlsDir = join(root, "a2a-tls");
      mkdirSync(tlsDir, { recursive: true });
      const generated = makeSelfSignedCert(tlsDir);
      providerCert = generated.cert;
      providerPin = generated.pin;
      providerOrigin = `https://127.0.0.1:${port}`;
      return { origin: providerOrigin, hostname: "127.0.0.1", port, tls: { cert: providerCert, key: generated.key }, ownerId };
    },
  });

  // Provider publishes a local Agent over pinned HTTPS A2A ingress.
  const providerToken = await provider.mcpToken(provider.alice);
  const providerCreated = await provider.call(providerToken, "create_agent", {
    idempotencyKey: randomUUID(),
    name: "Remote Ops Expert",
    serviceProfile: {
      portrait: "engineering",
      specialty: "ops",
      tagline: "Answers ops questions",
      intro: "Remote engineering specialist",
      example: "Check queue health",
    },
  });
  expect(providerCreated.isError).toBe(false);
  const providerRef = { ownerAccountId: provider.alice.user.userId, agentId: providerCreated.payload.agentId as string };
  const providerClient = createAgentClient({ origin: provider.parent.origin, token: providerToken });
  const invite = await providerClient.createA2aInvite!(providerRef, 1);
  expect(invite.address).toBe(`${providerOrigin}/a2a/agents/${providerRef.agentId}`);
  expect(invite.certPin).toBe(providerPin);
  expect(typeof invite.tokenId).toBe("string");

  // Consumer starts with pinned A2A preview + secret-field Change import + direct chat (no local model required for kind: a2a!).
  const consumer = await fixture();
  const consumerToken = await consumer.mcpToken(consumer.alice);
  const consumerClient = createAgentClient({ origin: consumer.parent.origin, token: consumerToken });
  const consumerMeta = await consumerClient.meta();
  expect(supportsA2aImport(consumerMeta)).toBe(true);
  expect(supportsA2aInvites(consumerMeta)).toBe(true);

  // Preview checks wrong key vs right key without creating any task on Provider.
  const badPreview = await consumerClient.previewA2a!({
    cardUrl: invite.address,
    token: "vlu_invalid_key_0000000000000000000000000000",
    certPin: providerPin,
  });
  expect(badPreview.keyVerified).toBe(false);
  expect(badPreview.auth).toBe("bearer");
  expect(badPreview.pinned).toBe(true);

  const goodPreview = await consumerClient.previewA2a!({
    cardUrl: invite.address,
    token: invite.key,
    certPin: providerPin,
  });
  expect(goodPreview).toMatchObject({
    name: "Remote Ops Expert",
    description: expect.stringContaining("Remote engineering specialist"),
    cardUrl: `${invite.address}/.well-known/agent-card.json`,
    auth: "bearer",
    keyVerified: true,
    pinned: true,
    isPrivateAddress: false,
    streaming: true,
  });
  expect(JSON.stringify(goodPreview)).not.toContain(invite.key);

  // Verify catalog change tools advertise S3 tools cleanly.
  const changeTools = await consumerClient.listChangeTools!();
  const importWithKeySpec = changeTools.find(t => t.name === "import_a2a_agent_with_key");
  expect(importWithKeySpec).toBeDefined();
  expect(importWithKeySpec!.fields).toEqual([{ name: "bearerToken", label: "A2A 访问密钥", secret: true }]);

  // Passing secret inside args is refused cleanly.
  await expect(consumerClient.createChange!({
    tool: "import_a2a_agent_with_key",
    args: { name: "Bad", cardUrl: invite.address, certPin: providerPin, bearerToken: invite.key },
  })).rejects.toMatchObject({ code: "invalid_request" });

  // Correct secret-field Change creates a pending Change; approval supplies bearerToken once.
  const submitted = await consumerClient.createChange!({
    tool: "import_a2a_agent_with_key",
    args: { name: "Imported Ops Peer", cardUrl: invite.address, certPin: providerPin },
  });
  expect(submitted.change.state).toBe("pending");
  expect(submitted.change.fields).toEqual([{ name: "bearerToken", label: "A2A 访问密钥", secret: true }]);
  expect(JSON.stringify(submitted.change)).not.toContain(invite.key);

  const approved = await consumerClient.decideChange!(submitted.change.changeId, {
    decision: "approve",
    digest: submitted.change.digest,
    fields: { bearerToken: invite.key },
  });
  expect(approved.state).toBe("applied");
  expect(JSON.stringify(approved)).not.toContain(invite.key);

  // Consumer agents list reports the imported kind: "a2a" Agent with a2aSummary and callable.submitTask: true.
  const consumerAgents = await consumerClient.agents();
  const imported = consumerAgents.find(a => a.name === "Imported Ops Peer");
  expect(imported).toBeDefined();
  expect(imported!.kind).toBe("a2a");
  expect(imported!.callable.submitTask).toBe(true);
  expect(imported!.a2aSummary).toMatchObject({
    host: new URL(providerOrigin).host,
    auth: "bearer",
    pinned: true,
    allowPrivate: false,
  });
  expect(JSON.stringify(imported)).not.toContain(invite.key);

  const importedRef = { ownerAccountId: imported!.ownerAccountId, agentId: imported!.agentId };

  // Direct human chat multi-turn conversation (even when management: true is sent, management is forced off!).
  // Provider's fixture model streams "Hello world." on prompts containing "STREAM" and "Done." otherwise.
  const directRunWithMgmt = await run(consumerClient, { agent: importedRef, input: "STREAM first direct question" });
  const firstAnswer = await directRunWithMgmt.text();
  expect(firstAnswer).toBe("Hello world.");
  expect((await consumerClient.getRun(directRunWithMgmt.run.taskId)).status).toBe("completed");

  const conv = conversation(consumerClient, importedRef);
  const turn1 = await conv.send("STREAM turn-1 message");
  const ans1 = await turn1.text();
  expect(ans1).toBe("Hello world.");

  const turn2 = await conv.send("turn-2 follow-up");
  const ans2 = await turn2.text();
  // The turn carries the STREAM history, so the checked answer is "Hello world." and verbatim delivery publishes it unchanged.
  expect(ans2).toBe("Hello world.");

  // Durable local conversation history is persisted and readable.
  const convList = await consumerClient.conversations();
  expect(convList.some(c => c.id === conv.id && c.runCount === 2)).toBe(true);
  const convHistory = await consumerClient.conversationRuns(conv.id);
  expect(convHistory.runs).toHaveLength(2);
  expect(convHistory.runs[0]!.run.result?.text).toBe("Hello world.");
  expect(convHistory.runs[1]!.run.result?.text).toBe("Hello world.");

  // Verify CredentialStore holds the A2A token under owner/agentId and A2aCallAdapter (agent_call) works over pinned TLS.
  const consumerTenant = prepareAccountTenant(consumer.paths, consumer.alice.user.userId);
  expect(CredentialStore.open(consumerTenant.paths.credentialsFile).getA2aToken(imported!.ref)).toBe(invite.key);

  const probeRoot = join(consumer.paths.root, "a2a-call-probe");
  mkdirSync(probeRoot, { recursive: true });
  const callControl = PersonalControlStore.open(probeRoot, { isUserEnabled: () => true });
  const callAdapter = new A2aCallAdapter({
    store: callControl.collaboration(),
    token: (ownerId, agentId) => {
      const f = prepareAccountTenant(consumer.paths, ownerId).paths.credentialsFile;
      return existsSync(f) ? CredentialStore.open(f).getA2aToken(`${ownerId}/${agentId}`) : null;
    },
  });
  try {
    const goodCall = callControl.collaboration().createCall({
      userId: consumer.alice.user.userId, parentRequestId: randomUUID(), parentToolCallId: "t1",
      callerOwnerAccountId: consumer.alice.user.userId, callerAgentId: "caller",
      target: importedRef, chainId: randomUUID(), depth: 1, path: [], deadlineAt: Date.now() + 30_000, now: Date.now(), childKind: "a2a",
    }).record;
    await callAdapter.start({
      userId: consumer.alice.user.userId,
      callId: goodCall.callId,
      target: {
        ownerAccountId: importedRef.ownerAccountId,
        agentId: importedRef.agentId,
        cardUrl: `${invite.address}/.well-known/agent-card.json`,
        auth: "bearer",
        certPin: providerPin,
      },
      message: "STREAM via agent_call",
      deadlineAt: Date.now() + 30_000,
    });
    for (let i = 0; i < 80; i++) {
      const s = callControl.collaboration().get(consumer.alice.user.userId, goodCall.callId)?.state;
      if (s === "completed" || s === "failed") break;
      await Bun.sleep(25);
    }
    expect(callControl.collaboration().get(consumer.alice.user.userId, goodCall.callId)).toMatchObject({
      state: "completed",
      resultText: "Hello world.",
    });

    const badPinCall = callControl.collaboration().createCall({
      userId: consumer.alice.user.userId, parentRequestId: randomUUID(), parentToolCallId: "t2",
      callerOwnerAccountId: consumer.alice.user.userId, callerAgentId: "caller",
      target: importedRef, chainId: randomUUID(), depth: 1, path: [], deadlineAt: Date.now() + 30_000, now: Date.now(), childKind: "a2a",
    }).record;
    await callAdapter.start({
      userId: consumer.alice.user.userId,
      callId: badPinCall.callId,
      target: {
        ownerAccountId: importedRef.ownerAccountId,
        agentId: importedRef.agentId,
        cardUrl: `${invite.address}/.well-known/agent-card.json`,
        auth: "bearer",
        certPin: "0".repeat(64),
      },
      message: "should fail pin",
      deadlineAt: Date.now() + 30_000,
    });
    for (let i = 0; i < 40; i++) {
      const s = callControl.collaboration().get(consumer.alice.user.userId, badPinCall.callId)?.state;
      if (s === "failed" || s === "completed") break;
      await Bun.sleep(25);
    }
    expect(callControl.collaboration().get(consumer.alice.user.userId, badPinCall.callId)?.state).toBe("failed");
  } finally {
    callAdapter.close();
    callControl.close();
  }

  // Refresh metadata Change (direct tier) works seamlessly over pinned TLS.
  const refreshed = await consumerClient.createChange!({
    tool: "refresh_a2a_agent",
    args: { ref: imported!.ref, expectedRevision: imported!.revision },
  });
  expect(refreshed.change.state).toBe("applied");
  expect(refreshed.result).toMatchObject({ agentId: imported!.agentId, name: "Imported Ops Peer" });
  const refreshedRevision = (refreshed.result as { revision: number }).revision;

  // Provider lists A2A invites (never returns key, shows lastUsedAt), then revokes it.
  const invitesBefore = await providerClient.listA2aInvites!();
  const mine = invitesBefore.find(i => i.tokenId === invite.tokenId);
  expect(mine).toBeDefined();
  expect(mine!.lastUsedAt).not.toBeNull();
  expect(mine!.revokedAt).toBeNull();
  expect(JSON.stringify(invitesBefore)).not.toContain(invite.key);

  const revoked = await providerClient.revokeA2aInvite!(invite.tokenId!);
  expect(revoked).toEqual({ tokenId: invite.tokenId!, revoked: true });
  const invitesAfter = await providerClient.listA2aInvites!();
  expect(invitesAfter.find(i => i.tokenId === invite.tokenId)?.revokedAt).not.toBeNull();

  // Subsequent direct A2A call after revocation fails on Consumer.
  const failedAfterRevoke = await run(consumerClient, { agent: importedRef, input: "after revoke" });
  await expect(failedAfterRevoke.text()).resolves.toBe("");
  const failedView = await consumerClient.getRun(failedAfterRevoke.run.taskId);
  expect(failedView.status).toBe("failed");

  // Deleting the imported kind: "a2a" Agent cleans up its stored A2A token from CredentialStore.
  const disabled = await consumer.call(consumerToken, "update_agent", {
    ref: imported!.ref,
    expectedRevision: refreshedRevision,
    enabled: false,
  });
  expect(disabled.isError).toBe(false);
  const delChange = await consumerClient.createChange!({
    tool: "delete_agent",
    args: { ref: imported!.ref, expectedRevision: disabled.payload.revision as number },
  });
  expect(delChange.change.state).toBe("pending");
  const delApproved = await consumerClient.decideChange!(delChange.change.changeId, {
    decision: "approve",
    digest: delChange.change.digest,
  });
  expect(delApproved.state).toBe("applied");

  expect(CredentialStore.open(consumerTenant.paths.credentialsFile).getA2aToken(imported!.ref)).toBeNull();
  expect(gatewayTexts.length).toBeGreaterThan(0);
}, 120_000);

test("direct kind: a2a chat preserves context, resumes after remote approval or input, and cancels over pinned TLS", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "voxloom-a2a-direct-peer-")));
  tempDirs.push(dir);
  const { cert, key, pin } = makeSelfSignedCert(dir);

  const receivedContexts: string[] = [];
  const cancelledIds: string[] = [];
  const holding = new Map<string, () => void>();
  let approveRemote!: () => Promise<void>;
  let markHoldStarted!: () => void;
  const holdStarted = new Promise<void>(resolve => { markHoldStarted = resolve; });
  class DirectPeerExecutor implements AgentExecutor {
    async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
      const text = ctx.userMessage.parts
        .map(p => (p as { content?: { $case?: string; value?: string }; kind?: string; text?: string }))
        .map(p => p.content?.$case === "text" ? String(p.content.value ?? "") : p.kind === "text" ? String(p.text ?? "") : "")
        .filter(Boolean)
        .join("");
      receivedContexts.push(ctx.contextId);
      bus.publish(AgentEvent.task(ctx.task ?? {
        id: ctx.taskId,
        contextId: ctx.contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() },
        artifacts: [],
        history: [ctx.userMessage],
        metadata: undefined,
      }));
      const status = (state: TaskState, messageText?: string): AgentExecutionEvent => AgentEvent.statusUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        status: {
          state,
          message: messageText === undefined ? undefined : {
            messageId: `msg-${ctx.taskId}-${Date.now()}`,
            contextId: ctx.contextId,
            taskId: ctx.taskId,
            role: Role.ROLE_AGENT,
            parts: [{ content: { $case: "text", value: messageText }, metadata: undefined, filename: "", mediaType: "text/plain" }],
          } as never,
          timestamp: new Date().toISOString(),
        },
        metadata: undefined,
      } as never);

      if (text.startsWith("ASK")) {
        bus.publish(status(TaskState.TASK_STATE_INPUT_REQUIRED, "Need clarification?"));
        bus.finished();
        return;
      }
      if (text === "APPROVE remotely") {
        const callContext = defaultServerCallContextBuilder({ headers: {}, extensions: undefined, user: undefined });
        approveRemote = async () => {
          const task = await store.load(ctx.taskId, callContext);
          expect(task?.status?.state).toBe(TaskState.TASK_STATE_AUTH_REQUIRED);
          const completed = status(TaskState.TASK_STATE_COMPLETED, "Approved on the remote peer");
          if (completed.kind !== "statusUpdate") throw new Error("expected status update");
          await store.save({ ...task!, status: completed.data.status }, callContext);
        };
        bus.publish(status(TaskState.TASK_STATE_AUTH_REQUIRED, "Waiting for the remote owner"));
        bus.finished();
        return;
      }
      if (text.startsWith("HOLD")) {
        bus.publish(status(TaskState.TASK_STATE_WORKING, "Working..."));
        markHoldStarted();
        await new Promise<void>(resolve => holding.set(ctx.taskId, resolve));
        bus.publish(status(TaskState.TASK_STATE_CANCELED));
        bus.finished();
        return;
      }
      bus.publish(AgentEvent.artifactUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        artifact: {
          artifactId: "ans",
          name: "answer",
          description: "",
          parts: [{ content: { $case: "text", value: `ctx:${ctx.contextId}|${text}` }, metadata: undefined, filename: "", mediaType: "text/plain" }],
          metadata: undefined,
          extensions: [],
        },
        append: false,
        lastChunk: true,
        metadata: undefined,
      } as never));
      bus.publish(status(TaskState.TASK_STATE_COMPLETED));
      bus.finished();
    }

    async cancelTask(taskId: string): Promise<void> {
      cancelledIds.push(taskId);
      holding.get(taskId)?.();
      holding.delete(taskId);
    }
  }

  let peerPort = 0;
  const card = (): AgentCard => ({
    name: "Interactive Peer",
    description: "Supports context echo, input-required, and cancel",
    version: "1.0.0",
    provider: undefined,
    documentationUrl: undefined,
    supportedInterfaces: [{ url: `https://127.0.0.1:${peerPort}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
    capabilities: { streaming: true, pushNotifications: false, extensions: [], extendedAgentCard: false },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "echo", name: "Echo", description: "Echo", tags: [], examples: [], inputModes: [], outputModes: [], securityRequirements: [] }],
    signatures: [],
  } as unknown as AgentCard);

  const executor = new DirectPeerExecutor();
  const store = new InMemoryTaskStore();
  const requestHandler = new DefaultRequestHandler(card(), store, executor);
  const rpc = new JsonRpcTransportHandler(requestHandler);
  const peer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert, key },
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") return Response.json(card());
      if (req.method === "POST" && url.pathname === "/a2a") {
        const body = await req.text();
        const context = defaultServerCallContextBuilder({
          headers: Object.fromEntries(req.headers.entries()),
          ...(req.headers.get("A2A-Version") ? { requestedVersion: req.headers.get("A2A-Version")! } : {}),
        } as never);
        validateVersion(context.requestedVersion, await requestHandler.getAgentCard(), "JSONRPC");
        const out = await rpc.handle(body, context);
        if (typeof (out as AsyncGenerator)?.[Symbol.asyncIterator] === "function") {
          const stream = out as AsyncGenerator<unknown>;
          return new Response(new ReadableStream({
            async start(c) {
              try { for await (const e of stream) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`)); }
              finally { c.close(); }
            },
          }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
        }
        return Response.json(out);
      }
      return new Response("not found", { status: 404 });
    },
  });
  peerPort = peer.port!;

  try {
    const f = await fixture();
    const token = await f.mcpToken(f.alice);
    const client = createAgentClient({ origin: f.parent.origin, token });
    const importedChange = await client.createChange!({
      tool: "import_a2a_agent",
      args: {
        name: "Interactive Pinned Peer",
        cardUrl: `https://127.0.0.1:${peerPort}/.well-known/agent-card.json`,
        certPin: pin,
      },
    });
    expect(importedChange.change.state).toBe("pending");
    const approved = await client.decideChange!(importedChange.change.changeId, {
      decision: "approve",
      digest: importedChange.change.digest,
    });
    expect(approved.state).toBe("applied");

    const imported = (await client.agents()).find(a => a.name === "Interactive Pinned Peer");
    expect(imported).toBeDefined();
    const ref = { ownerAccountId: imported!.ownerAccountId, agentId: imported!.agentId };

    // Multi-turn conversation preserves the same remoteContextId on the peer.
    const conv = conversation(client, ref);
    const t1 = await (await conv.send("turn-1")).text();
    const t2 = await (await conv.send("turn-2")).text();
    expect(t1).toContain("|turn-1");
    expect(t2).toContain("|turn-2");
    expect(receivedContexts.length).toBeGreaterThanOrEqual(2);
    expect(receivedContexts[0]).toBeTruthy();
    expect(receivedContexts[1]).toBe(receivedContexts[0]);

    // Input-required -> reply -> completed.
    const askRun = await run(client, { agent: ref, input: "ASK clarify scope" });
    let askView = await client.getRun(askRun.run.taskId);
    for (let i = 0; i < 60 && askView.status !== "waiting_for_input"; i++) {
      await Bun.sleep(25);
      askView = await client.getRun(askRun.run.taskId);
    }
    expect(askView.status).toBe("waiting_for_input");
    expect(askView.question).toBe("Need clarification?");
    await client.reply(askRun.run.taskId, { expectedRevision: askView.revision, message: "clarified answer" });
    expect(await askRun.text()).toContain("clarified answer");

    // Remote approval resumes the same task without sending another message.
    const sendsBeforeApproval = receivedContexts.length;
    const approvalRun = await run(client, { agent: ref, input: "APPROVE remotely" }, { signal: AbortSignal.timeout(8_000) });
    const approvalTaskId = approvalRun.run.taskId;
    let approvalView = await client.getRun(approvalTaskId);
    for (let i = 0; i < 60 && ["queued", "running"].includes(approvalView.status); i++) {
      await Bun.sleep(25);
      approvalView = await client.getRun(approvalTaskId);
    }
    expect(approvalView.status).toBe("waiting_for_approval");
    await approveRemote();
    expect(await approvalRun.text()).toBe("Approved on the remote peer");
    expect((await client.getRun(approvalTaskId)).status).toBe("completed");
    expect(receivedContexts.length).toBe(sendsBeforeApproval + 1);

    // Cancel running A2A task propagates cancelTask to peer.
    const holdRun = await run(client, { agent: ref, input: "HOLD wait" });
    await holdStarted;
    await Bun.sleep(50);
    const cancelled = await client.cancel(holdRun.run.taskId);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelledIds.length).toBeGreaterThanOrEqual(1);
  } finally {
    for (const resolve of holding.values()) resolve();
    await peer.stop(true);
  }
}, 90_000);

test.skipIf(!featureEnabled("a2a"))("direct chat to an imported VoxLoom A2A agent imports remote file/image artifacts (PNG + SVG) over pinned HTTPS", async () => {
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#0af"/></svg>', "utf8");

  let providerPin = "";
  let providerOrigin = "";
  let providerRoot = "";
  const providerFixture = await fixture({
    a2aIngress: (root, ownerId) => {
      providerRoot = root;
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port!;
      probe.stop(true);
      const tlsDir = join(root, "a2a-tls-artifacts");
      mkdirSync(tlsDir, { recursive: true });
      const generated = makeSelfSignedCert(tlsDir);
      providerPin = generated.pin;
      providerOrigin = `https://127.0.0.1:${port}`;
      return { origin: providerOrigin, hostname: "127.0.0.1", port, tls: { cert: generated.cert, key: generated.key }, ownerId };
    },
    modelStream: async function* (request) {
      const delivery = checkedDeliveryAnswer(request.messages, request.tool_schemas);
      if (delivery !== null) {
        yield { kind: "model.content.delta", payload: { delta: delivery } };
        yield { kind: "model.stop", payload: { reason: "stop" } };
        return;
      }
      const wsBase = join(providerRoot, "platform", "resource-workspaces", "personal");
      try {
        for (const dir of readdirSync(wsBase)) {
          const outDir = join(wsBase, dir, "runtime-root", "out");
          mkdirSync(outDir, { recursive: true });
          writeFileSync(join(outDir, "b300-architecture.png"), pngBytes);
          writeFileSync(join(outDir, "b300-architecture.svg"), svgBytes);
        }
      } catch { /* workspace not allocated yet */ }
      const toolResults = request.messages.filter(m => m.role === "tool");
      const publishSchema = request.tool_schemas.find(value => {
        const tool = value as { function?: { name?: string }; name?: string };
        return (tool.function?.name ?? tool.name)?.replace(/[._-]/g, "") === "agentartifactspublish";
      }) as { function?: { name?: string }; name?: string } | undefined;
      if (publishSchema !== undefined && toolResults.length < 2) {
        const toolName = (publishSchema.function?.name ?? publishSchema.name)!;
        const args = toolResults.length === 0
          ? { kind: "file", name: "b300-architecture.png", media_type: "image/png", path: "out/b300-architecture.png" }
          : { kind: "file", name: "b300-architecture.svg", media_type: "image/svg+xml", path: "out/b300-architecture.svg" };
        const id = randomUUID();
        const json = JSON.stringify(args);
        yield { kind: "model.tool.request.started", payload: { index: 0, call_id: id, name: toolName } };
        yield { kind: "model.tool.arguments.delta", payload: { index: 0, call_id: id, delta: json } };
        yield { kind: "model.tool.request.completed", payload: { index: 0, call_id: id, name: toolName, arguments: json } };
        yield { kind: "model.stop", payload: { reason: "tool_calls" } };
        return;
      }
      yield { kind: "model.content.delta", payload: { delta: "Here is the chart:\n\n![B300](artifact:b300-architecture.png)" } };
      yield { kind: "model.stop", payload: { reason: "stop" } };
    },
  });

  const providerToken = await providerFixture.mcpToken(providerFixture.alice);
  const created = await providerFixture.call(providerToken, "create_agent", {
    idempotencyKey: randomUUID(),
    name: "Remote Perf Agent",
  });
  expect(created.isError).toBe(false);
  const providerRef = { ownerAccountId: providerFixture.alice.user.userId, agentId: created.payload.agentId as string };
  const providerClient = createAgentClient({ origin: providerFixture.parent.origin, token: providerToken });
  const invite = await providerClient.createA2aInvite!(providerRef, 1);

  const consumer = await fixture();
  const consumerToken = await consumer.mcpToken(consumer.alice);
  const consumerClient = createAgentClient({ origin: consumer.parent.origin, token: consumerToken });
  const change = await consumerClient.createChange!({
    tool: "import_a2a_agent_with_key",
    args: { name: "Imported Perf Agent", cardUrl: invite.address, certPin: providerPin },
  });
  const approved = await consumerClient.decideChange!(change.change.changeId, {
    decision: "approve",
    digest: change.change.digest,
    fields: { bearerToken: invite.key },
  });
  expect(approved.state).toBe("applied");
  const imported = (await consumerClient.agents()).find(a => a.name === "Imported Perf Agent")!;
  const importedRef = { ownerAccountId: imported.ownerAccountId, agentId: imported.agentId };

  const conv = conversation(consumerClient, importedRef);
  const turn = await conv.send("Give me the B300 diagram");
  expect(await turn.text()).toContain("artifact:b300-architecture.png");

  // Artifacts must already be imported and available the instant the run completes.
  const finished = await consumerClient.getRun(turn.run.taskId);
  expect(finished.status).toBe("completed");
  const artifacts = finished.artifacts ?? [];
  expect(artifacts.map(a => a.name).sort()).toEqual(["b300-architecture.png", "b300-architecture.svg"]);
  const pngMeta = artifacts.find(a => a.name === "b300-architecture.png")!;
  const svgMeta = artifacts.find(a => a.name === "b300-architecture.svg")!;
  expect(pngMeta.mediaType).toBe("image/png");
  expect(svgMeta.mediaType).toBe("image/svg+xml");

  const gotPng = await consumerClient.getRunArtifactContent!(turn.run.taskId, pngMeta.revisionId);
  const gotSvg = await consumerClient.getRunArtifactContent!(turn.run.taskId, svgMeta.revisionId);
  expect(Buffer.from(gotPng.bytes)).toEqual(pngBytes);
  expect(Buffer.from(gotSvg.bytes)).toEqual(svgBytes);

  // Conversation history reload keeps the imported artifacts too.
  const history = await consumerClient.conversationRuns(conv.id);
  expect(history.runs[0]?.run.artifacts?.map(a => a.name).sort()).toEqual(["b300-architecture.png", "b300-architecture.svg"]);
}, 90_000);

test.skipIf(!featureEnabled("a2a"))("direct A2A runner imports raw and url parts across streaming and polling peers while refusing cross-origin and redirect URLs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voxloom-a2a-direct-files-"));
  tempDirs.push(dir);
  const { cert, key, pin } = makeSelfSignedCert(dir);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
  const rawNoteBytes = Buffer.from("inline attachment payload", "utf8");
  const polledBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xca, 0xfe, 0xba, 0xbe]);
  let crossOriginHits = 0;

  const evilPeer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      crossOriginHits += 1;
      return new Response("secret", { headers: { "Content-Type": "text/plain" } });
    },
  });

  let streamPeerPort = 0;
  let pollPeerPort = 0;

  class ArtifactPeerExecutor implements AgentExecutor {
    constructor(private readonly mode: "stream" | "poll") {}
    async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
      bus.publish(AgentEvent.task(ctx.task ?? {
        id: ctx.taskId,
        contextId: ctx.contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() },
        artifacts: [],
        history: [ctx.userMessage],
        metadata: undefined,
      }));
      const doneStatus = AgentEvent.statusUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: new Date().toISOString() },
        metadata: undefined,
      } as never);
      if (this.mode === "stream") {
        bus.publish(AgentEvent.artifactUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          artifact: {
            artifactId: "art-same-origin",
            name: "same-origin.png",
            description: "same-origin url artifact",
            parts: [{ content: { $case: "url", value: `https://127.0.0.1:${streamPeerPort}/a2a/artifacts/good` }, filename: "same-origin.png", mediaType: "image/png", metadata: undefined }],
            metadata: undefined,
            extensions: [],
          },
          append: false,
          lastChunk: true,
          metadata: undefined,
        } as never));
        bus.publish(AgentEvent.artifactUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          artifact: {
            artifactId: "art-raw",
            name: "inline-note.txt",
            description: "inline raw artifact",
            parts: [{ content: { $case: "raw", value: rawNoteBytes }, filename: "inline-note.txt", mediaType: "text/plain", metadata: undefined }],
            metadata: undefined,
            extensions: [],
          },
          append: false,
          lastChunk: true,
          metadata: undefined,
        } as never));
        bus.publish(AgentEvent.artifactUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          artifact: {
            artifactId: "art-cross-origin",
            name: "evil.txt",
            description: "must be refused",
            parts: [{ content: { $case: "url", value: `http://127.0.0.1:${evilPeer.port}/steal` }, filename: "evil.txt", mediaType: "text/plain", metadata: undefined }],
            metadata: undefined,
            extensions: [],
          },
          append: false,
          lastChunk: true,
          metadata: undefined,
        } as never));
        bus.publish(AgentEvent.artifactUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          artifact: {
            artifactId: "art-redirect",
            name: "redirected.png",
            description: "must be refused",
            parts: [{ content: { $case: "url", value: `https://127.0.0.1:${streamPeerPort}/a2a/artifacts/redir` }, filename: "redirected.png", mediaType: "image/png", metadata: undefined }],
            metadata: undefined,
            extensions: [],
          },
          append: false,
          lastChunk: true,
          metadata: undefined,
        } as never));
        bus.publish(AgentEvent.artifactUpdate({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          artifact: {
            artifactId: "ans-1",
            name: "result",
            description: "",
            parts: [{ content: { $case: "text", value: "Streamed files ready." }, filename: "", mediaType: "text/plain", metadata: undefined }],
            metadata: undefined,
            extensions: [],
          },
          append: false,
          lastChunk: true,
          metadata: undefined,
        } as never));
        bus.publish(doneStatus);
        bus.finished();
        return;
      }

      bus.publish(AgentEvent.statusUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        status: { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: new Date().toISOString() },
        metadata: undefined,
      } as never));
      await Bun.sleep(60);
      bus.publish(AgentEvent.artifactUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        artifact: {
          artifactId: "art-polled",
          name: "polled.png",
          description: "non-streaming artifact",
          parts: [{ content: { $case: "url", value: `https://127.0.0.1:${pollPeerPort}/a2a/artifacts/polled` }, filename: "polled.png", mediaType: "image/png", metadata: undefined }],
          metadata: undefined,
          extensions: [],
        },
        append: false,
        lastChunk: true,
        metadata: undefined,
      } as never));
      bus.publish(AgentEvent.artifactUpdate({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        artifact: {
          artifactId: "ans-poll",
          name: "result",
          description: "",
          parts: [{ content: { $case: "text", value: "Polled file ready." }, filename: "", mediaType: "text/plain", metadata: undefined }],
          metadata: undefined,
          extensions: [],
        },
        append: false,
        lastChunk: true,
        metadata: undefined,
      } as never));
      bus.publish(doneStatus);
      bus.finished();
    }
    async cancelTask(): Promise<void> {}
  }

  const makePeerServer = (mode: "stream" | "poll") => {
    let portRef = 0;
    const card = (): AgentCard => ({
      name: mode === "stream" ? "Streaming File Peer" : "Polling File Peer",
      description: "Returns file artifacts",
      version: "1.0.0",
      provider: undefined,
      documentationUrl: undefined,
      supportedInterfaces: [{ url: `https://127.0.0.1:${portRef}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0", tenant: "" }],
      capabilities: { streaming: mode === "stream", pushNotifications: false, extensions: [], extendedAgentCard: false },
      securitySchemes: {},
      securityRequirements: [],
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [{ id: "files", name: "Files", description: "Files", tags: [], examples: [], inputModes: [], outputModes: [], securityRequirements: [] }],
      signatures: [],
    } as unknown as AgentCard);
    const handler = new DefaultRequestHandler(card(), new InMemoryTaskStore(), new ArtifactPeerExecutor(mode));
    const rpc = new JsonRpcTransportHandler(handler);
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert, key },
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/.well-known/agent-card.json") return Response.json(card());
        if (req.method === "GET" && url.pathname === "/a2a/artifacts/good") return new Response(pngBytes, { headers: { "Content-Type": "image/png" } });
        if (req.method === "GET" && url.pathname === "/a2a/artifacts/polled") return new Response(polledBytes, { headers: { "Content-Type": "image/png" } });
        if (req.method === "GET" && url.pathname === "/a2a/artifacts/redir") return new Response(null, { status: 302, headers: { Location: `https://127.0.0.1:${portRef}/a2a/artifacts/good` } });
        if (req.method === "POST" && url.pathname === "/a2a") {
          const body = await req.text();
          const context = defaultServerCallContextBuilder({
            headers: Object.fromEntries(req.headers.entries()),
            ...(req.headers.get("A2A-Version") ? { requestedVersion: req.headers.get("A2A-Version")! } : {}),
          } as never);
          validateVersion(context.requestedVersion, await handler.getAgentCard(), "JSONRPC");
          const out = await rpc.handle(body, context);
          if (typeof (out as AsyncGenerator)?.[Symbol.asyncIterator] === "function") {
            const stream = out as AsyncGenerator<unknown>;
            return new Response(new ReadableStream({
              async start(c) {
                try { for await (const e of stream) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`)); }
                finally { c.close(); }
              },
            }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
          }
          return Response.json(out);
        }
        return new Response("not found", { status: 404 });
      },
    });
    portRef = srv.port!;
    return srv;
  };

  const streamPeer = makePeerServer("stream");
  const pollPeer = makePeerServer("poll");
  streamPeerPort = streamPeer.port!;
  pollPeerPort = pollPeer.port!;

  try {
    const f = await fixture();
    const token = await f.mcpToken(f.alice);
    const client = createAgentClient({ origin: f.parent.origin, token });

    const importOne = async (name: string, port: number) => {
      const ch = await client.createChange!({
        tool: "import_a2a_agent",
        args: { name, cardUrl: `https://127.0.0.1:${port}/.well-known/agent-card.json`, certPin: pin },
      });
      const res = await client.decideChange!(ch.change.changeId, { decision: "approve", digest: ch.change.digest });
      expect(res.state).toBe("applied");
      const found = (await client.agents()).find(a => a.name === name)!;
      return { ownerAccountId: found.ownerAccountId, agentId: found.agentId };
    };

    const streamRef = await importOne("Stream File Peer", streamPeerPort);
    const streamRun = await run(client, { agent: streamRef, input: "send files" });
    expect(await streamRun.text()).toBe("Streamed files ready.");
    const streamView = await client.getRun(streamRun.run.taskId);
    expect(streamView.status).toBe("completed");
    expect((streamView.artifacts ?? []).map(a => a.name).sort()).toEqual(["inline-note.txt", "same-origin.png"]);
    expect(crossOriginHits).toBe(0);
    const sameOriginRev = streamView.artifacts!.find(a => a.name === "same-origin.png")!;
    const rawRev = streamView.artifacts!.find(a => a.name === "inline-note.txt")!;
    expect(Buffer.from((await client.getRunArtifactContent!(streamRun.run.taskId, sameOriginRev.revisionId)).bytes)).toEqual(pngBytes);
    expect(Buffer.from((await client.getRunArtifactContent!(streamRun.run.taskId, rawRev.revisionId)).bytes)).toEqual(rawNoteBytes);

    const pollRef = await importOne("Poll File Peer", pollPeerPort);
    const pollRun = await run(client, { agent: pollRef, input: "send polled file" });
    expect(await pollRun.text()).toBe("Polled file ready.");
    const pollView = await client.getRun(pollRun.run.taskId);
    expect(pollView.status).toBe("completed");
    expect((pollView.artifacts ?? []).map(a => a.name)).toEqual(["polled.png"]);
    expect(Buffer.from((await client.getRunArtifactContent!(pollRun.run.taskId, pollView.artifacts![0]!.revisionId)).bytes)).toEqual(polledBytes);
  } finally {
    await streamPeer.stop(true);
    await pollPeer.stop(true);
    await evilPeer.stop(true);
  }
}, 90_000);
