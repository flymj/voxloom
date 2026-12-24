// Fills a new data directory through an engine of a given version and packs it. Not as root, from any checkout with its dependencies:
//   bun tests/fixtures/old-data/make.ts CHECKOUT_OF_THAT_VERSION tests/fixtures/old-data/NAME.tar.gz
// Everything in it is made up; the keys belong to nothing.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [engine, target] = process.argv.slice(2).map(path => resolve(path));
if (engine === undefined || target === undefined) throw new Error("usage: make.ts CHECKOUT FILE.tar.gz");
/** Known to tests/helpers/old-data.ts, which moves the data elsewhere. */
const base = "/tmp/voxloom-old-data", root = join(base, "data"), friendRoot = join(base, "friend");
/** Folders of installed plugins are read-only. */
const clear = () => { Bun.spawnSync(["chmod", "-R", "u+rwX", base]); rmSync(base, { recursive: true, force: true }); };
clear();
const { createAgentClient } = await import(join(engine, "sdk/agent-client/src/index.ts"));
const { writeProvisionsRoot } = await import(join(engine, "src/config/provisions.ts"));

const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const body = await request.json() as { stream?: boolean };
  const answer = (key: string, message: object, reason: string | null) => ({ id: "u", created: 1, model: "m", object: body.stream === false ? "chat.completion" : "chat.completion.chunk", choices: [{ index: 0, [key]: message, finish_reason: reason }] });
  if (body.stream === false) return Response.json(answer("message", { role: "assistant", content: "NOTED" }, "stop"));
  return new Response(`data: ${JSON.stringify(answer("delta", { role: "assistant", content: "NOTED" }, null))}\n\ndata: ${JSON.stringify(answer("delta", {}, "stop"))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
} });
const tls = (name: string) => join(base, name);
mkdirSync(join(base, "home"), { recursive: true });
Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", tls("key.pem"), "-out", tls("cert.pem"), "-days", "3650", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);

async function up(data: string, port: number) {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  writeProvisionsRoot(data, { schemaVersion: 1, revision: 1, channels: [], defaultModel: { providerId: "fixture", model: "model" }, providers: [
    { providerId: "fixture", label: "Fixture", baseUrl: `http://127.0.0.1:${model.port}`, apiKey: "fixture-key-0123456789", apiFormat: "openai", models: ["model"], sharedModels: ["model"] }] });
  const words = [process.execPath, join(engine!, "src/main.ts"), "--data-dir", data], env = { ...process.env, HOME: join(base, "home"),
    VOXLOOM_PERSONAL_A2A_ORIGIN: `https://127.0.0.1:${port}`, VOXLOOM_PERSONAL_A2A_CERT: tls("cert.pem"), VOXLOOM_PERSONAL_A2A_KEY: tls("key.pem") };
  const child = Bun.spawn([...words, "up", "--json", "--port", "0"], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env });
  let said = "";
  for await (const chunk of child.stdout) { said += new TextDecoder().decode(chunk); if (said.includes('"event":"ready"')) break; }
  const ready = JSON.parse(said.split("\n").find(line => line.includes('"event":"ready"'))!) as { origin: string };
  const run = (...args: string[]) => { const done = Bun.spawnSync([...words, ...args], { env }); if (done.exitCode !== 0) throw new Error(done.stderr.toString()); return done.stdout.toString(); };
  const { token } = JSON.parse(run("endpoint", "--json", "--with-token")) as { token: string };
  const tool = async (name: string, args: object) => {
    const response = await fetch(`${ready.origin}/api/mcp/v1`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const { result } = await response.json() as { result?: { isError?: boolean } };
    if (result === undefined || result.isError === true) throw new Error(`${name}: ${JSON.stringify(result)}`);
  };
  return { client: createAgentClient({ origin: ready.origin, token }), run, tool, stop: async () => { child.kill("SIGTERM"); await child.exited; } };
}

const key = () => crypto.randomUUID();
const me = await up(root, 48_111), friend = await up(friendRoot, 48_112), { client } = me;
await me.tool("create_agent", { name: "小蓝", instructions: "你是小蓝，说话简短。", idempotencyKey: key() });
const agents = await client.agents(), named = (name: string) => { const agent = agents.find((item: { name: string }) => item.name === name); return { ownerAccountId: agent.ownerAccountId, agentId: agent.agentId }; };
const blue = named("小蓝"), assistant = named("Assistant"), owner = blue.ownerAccountId;
const say = async (agent: typeof blue, input: string, extra: object = {}) => {
  const { taskId } = await client.startRun({ agent, input, conversation: `agent.${agent.agentId}`, idempotencyKey: key(), ...extra });
  while ((await client.getRun(taskId)).status !== "completed") await Bun.sleep(200);
};
await say(blue, "今天的暗号是蓝鲸七十七");
await say(blue, "帮我记一下明天开会");
const { uploadId } = await client.uploadFile({ name: "a.txt", mediaType: "text/plain", bytes: new TextEncoder().encode("附件内容") });
await say(assistant, "看一下附件", { fileRefs: [{ uploadId }] });
await me.tool("remember", { agentId: blue.agentId, text: "用户喜欢简短的回答", idempotencyKey: key() });
await me.tool("remember", { scope: "person", text: "我的时区是 Asia/Shanghai", idempotencyKey: key() });
await client.schedule({ operation: "create", ownerAccountId: owner, agentId: blue.agentId, idempotencyKey: key(), message: "每周一汇总", schedule: { kind: "weekly", time: "10:00", daysOfWeek: [1], timezone: "Asia/Shanghai" } });
const { groupId } = await client.createGroup({ name: "项目群", agents: [blue, assistant] });
await client.postGroupMessage(groupId, { eventId: key(), text: "大家好", mentions: [blue] });
const { code } = await client.createContactInvite({ note: "同事" });
await friend.client.connectContact(code, { allowPrivate: true });
await Bun.sleep(500);
await client.acceptContact((await client.listContacts())[0].contactId);
writeFileSync(tls("token"), `kld_${"a".repeat(43)}`);
me.run("knowledge", "source", "add", "--id", "docs", "--label", "团队知识库", "--url", "https://kb.example.com/mcp", "--token-file", tls("token"));
await me.tool("add_mcp_server", { serverId: "tools", label: "Tools", url: "https://mcp.example.com/mcp" });
await Bun.sleep(4_000);
await me.stop(); await friend.stop(); model.stop(true);

// Without what is made again when missing, and what says something about the computer it was made on.
const without = ["./up.lock", "./plugins", "./traces", "./users/*/home", "*telemetry*", "*/runtime-pack", "*/host-skills", "*/plugin-resources", "*/dws-gate*", "*/logs", "*/run-logs", "*.sock"];
const packed = Bun.spawnSync(["tar", "--owner=0", "--group=0", "--numeric-owner", ...without.map(name => `--exclude=${name}`), "-C", root, "-cf", tls("data.tar"), "."]);
if (packed.exitCode !== 0) throw new Error(packed.stderr.toString());
writeFileSync(target, Bun.gzipSync(readFileSync(tls("data.tar")), { level: 9 }));
clear();
process.exit(0);
