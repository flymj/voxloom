// One Agent, several computers: the hub of the main voxloom, the resident agent of another computer and the tools
// between them, over a real unix socket and real child processes. ssh is replaced by running `computer-link` directly.
import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import type { MachineExecutionPort } from "../src/accounts/machine-protocol.ts";
import { ComputerAgent, commandEnvironment, commandTransport, runCommand, type ComputerAgentStatus } from "../src/personal/computers/agent.ts";
import { computerId } from "../src/personal/computers/cli.ts";
import { ComputerHub, hubSocketPath, type ComputerHubOptions } from "../src/personal/computers/hub.ts";
import { COMPUTER_FILE_CHUNK_BYTES, COMPUTER_LINE_MAX_BYTES, COMPUTER_PROTOCOL_VERSION, computerDownFrameSchema, frameReader, type ComputerDescription } from "../src/personal/computers/protocol.ts";
import { makeShortTempDir } from "./support/temp.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); });
const main = resolve(import.meta.dir, "../src/main.ts");
const laptop: ComputerDescription = { id: "pc-aaaaaaaaaaaaaaaa", name: "Laptop", platform: "linux", arch: "x64", hostname: "laptop.local", user: "ann", home: "/home/ann" };
const studio: ComputerDescription = { ...laptop, id: "pc-bbbbbbbbbbbbbbbb", name: "Studio", hostname: "studio.local" };
const context = (deadlineAt: number | null = null, signal = new AbortController().signal) => ({ signal, deadlineAt });
const noSaved: MachineExecutionPort = { invoke: async () => ({ machines: [] }) };
async function until(done: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) { if (Date.now() > end) throw new Error("timed out waiting"); await Bun.sleep(10); }
}
async function hubAt(root: string, options: Partial<ComputerHubOptions> = {}) {
  const hub = new ComputerHub({ root, ...options });
  await hub.start();
  cleanup.push(() => hub.close());
  return hub;
}
function attach(root: string, computer: ComputerDescription, extra: { env?: Record<string, string>; transport?: string[] } = {}) {
  const statuses: ComputerAgentStatus[] = [];
  const env = { ...commandEnvironment(process.env), SHELL: "/bin/sh", ...extra.env };
  const agent = new ComputerAgent({ computer, env,
    transport: commandTransport(extra.transport ?? [process.execPath, main, "--data-dir", root, "computer-link"], env), onStatus: status => statuses.push(status), retryMs: { first: 50, max: 200 } });
  agent.start();
  cleanup.push(() => agent.stop());
  return { agent, statuses };
}
const connected = (hub: ComputerHub, id: string) => hub.view().computers.find(computer => computer.id === id)?.connected === true;

test("two computers attach, and a conversation's commands run on the one that is named", async () => {
  const root = makeShortTempDir("vxpc-"), hub = await hubAt(root);
  attach(root, laptop, { env: { WHO: "laptop" } });
  attach(root, studio, { env: { WHO: "studio" } });
  await until(() => connected(hub, laptop.id) && connected(hub, studio.id));
  expect(hub.select("c1", laptop.id)).toBe(true);
  const port = hub.port("c1", { invoke: async (operation) => operation === "list" ? { machines: [{ targetId: "gpu", displayName: "GPU", configVersion: 3, host: "gpu", user: "ann", port: 22, timeoutMs: 1000 }] } : { saved: true } });
  const listed = await port.invoke("list", {}, context()) as { machines: Array<Record<string, unknown>> };
  expect(listed.machines.map(machine => [machine.targetId, machine.current, machine.connected])).toEqual([[laptop.id, true, true], [studio.id, false, true], ["gpu", undefined, undefined]]);
  const run = async (targetId: string) => await port.invoke("exec", { targetId, configVersion: 1, command: "echo \"$WHO\"; echo oops >&2; exit 3" }, context());
  expect(await run(laptop.id)).toEqual({ exitCode: 3, stdout: "laptop\n", stderr: "oops\n", truncated: false, timedOut: false, cancelled: false });
  expect(await run(studio.id)).toMatchObject({ stdout: "studio\n" });
  // A saved SSH machine still goes to its own broker.
  expect(await port.invoke("exec", { targetId: "gpu", configVersion: 3, command: "true" }, context())).toEqual({ saved: true });
  // Moving on: the same conversation, another computer.
  hub.select("c1", studio.id);
  expect(((await port.invoke("list", {}, context())) as typeof listed).machines.filter(machine => machine.current === true).map(machine => machine.targetId)).toEqual([studio.id]);
  expect(hub.instruction("c1")).toContain(studio.id);
}, 30_000);

test("a conversation that never named a computer sees none, and an unknown one cannot be named", async () => {
  const root = makeShortTempDir("vxpc-"), hub = await hubAt(root);
  attach(root, laptop);
  await until(() => connected(hub, laptop.id));
  expect(hub.instruction("other")).toBeNull();
  expect(hub.port("other", noSaved)).toBe(noSaved);
  expect(hub.select("other", studio.id)).toBe(false);
  expect(hub.selection("other")).toBeUndefined();
  // Choosing the main computer is a choice: the others stay reachable, the Agent's own tools are the current computer.
  expect(hub.select("other", null)).toBe(true);
  expect(hub.instruction("other")).toContain("main computer");
}, 30_000);

test("the choice and the known computers survive a restart; an offline computer is refused, never replaced", async () => {
  const root = makeShortTempDir("vxpc-");
  const first = new ComputerHub({ root });
  await first.start();
  const { statuses } = attach(root, laptop);
  await until(() => connected(first, laptop.id));
  first.select("c1", laptop.id);
  await first.close();
  expect(hubSocketPath(root)).toBeNull();
  expect(statSync(join(root, "control", "computers.json")).mode & 0o777).toBe(0o600);
  const second = new ComputerHub({ root });
  expect(second.selection("c1")).toBe(laptop.id);
  expect(second.view().computers).toMatchObject([{ id: laptop.id, connected: false }]);
  await expect(second.port("c1", noSaved).invoke("exec", { targetId: laptop.id, configVersion: 1, command: "true" }, context())).rejects.toMatchObject({ code: "machine_offline" });
  expect(second.instruction("c1")).toContain("not connected right now");
  // The resident agent finds the new hub by itself.
  await second.start();
  cleanup.push(() => second.close());
  await until(() => connected(second, laptop.id));
  expect(statuses.some(status => status.event === "disconnected")).toBe(true);
}, 30_000);

test("only a computer that is not connected can be forgotten; conversations that chose it are told", async () => {
  const root = makeShortTempDir("vxpc-"), hub = await hubAt(root);
  const { agent } = attach(root, laptop);
  await until(() => connected(hub, laptop.id));
  hub.select("c1", laptop.id);
  expect(hub.forget(laptop.id).outcome).toBe("connected");
  agent.stop();
  await until(() => !connected(hub, laptop.id));
  expect(hub.forget(laptop.id).outcome).toBe("forgotten");
  expect(hub.forget(laptop.id).outcome).toBe("unknown");
  expect(hub.view().computers).toEqual([]);
  expect(hub.instruction("c1")).toContain("no longer known");
  expect(new ComputerHub({ root }).view().computers).toEqual([]);
}, 30_000);

test("time limits, cancellation and a lost connection end the command on the computer", async () => {
  const root = makeShortTempDir("vxpc-"), hub = await hubAt(root);
  const { agent } = attach(root, laptop);
  await until(() => connected(hub, laptop.id));
  hub.select("c1", laptop.id);
  const port = hub.port("c1", noSaved);
  const exec = (command: string, extra: Record<string, unknown> = {}, ctx = context()) => port.invoke("exec", { targetId: laptop.id, configVersion: 1, command, ...extra }, ctx);
  expect(await exec("echo part; sleep 30", { timeoutMs: 300 })).toMatchObject({ stdout: "part\n", timedOut: true, exitCode: null });
  await expect(exec("true", {}, context(Date.now() - 1))).rejects.toMatchObject({ code: "machine_timed_out" });
  await expect(exec("true", { configVersion: 2 })).rejects.toMatchObject({ code: "machine_config_changed" });
  const mark = (name: string) => join(root, name);
  const control = new AbortController();
  const cancelled = exec(`touch ${mark("a")}; sleep 1; touch ${mark("a-late")}`, {}, context(null, control.signal));
  await until(() => existsSync(mark("a")));
  control.abort();
  await expect(cancelled).rejects.toMatchObject({ code: "machine_cancelled" });
  const lost = exec(`touch ${mark("b")}; sleep 1; touch ${mark("b-late")}`);
  await until(() => existsSync(mark("b")));
  agent.stop();
  await expect(lost).rejects.toMatchObject({ code: "machine_offline" });
  await Bun.sleep(1_300);
  expect([existsSync(mark("a-late")), existsSync(mark("b-late"))]).toEqual([false, false]);
}, 30_000);

test("a file goes straight from one computer to another, whole or not at all", async () => {
  const root = makeShortTempDir("vxpc-"), hub = await hubAt(root);
  const home = (name: string) => { const path = join(root, name); mkdirSync(path); return path; };
  const a = home("a"), b = home("b");
  attach(root, { ...laptop, home: a });
  const other = attach(root, { ...studio, home: b });
  await until(() => connected(hub, laptop.id) && connected(hub, studio.id));
  hub.select("c1", laptop.id);
  const port = hub.port("c1", noSaved);
  const copy = (fromPath: string, toPath: string, extra: Record<string, unknown> = {}, ctx = context()) => port.invoke("copy", { fromTargetId: laptop.id, fromPath, toTargetId: studio.id, toPath, ...extra }, ctx);
  const leftovers = () => readdirSync(b).filter(name => name.endsWith(".part"));

  // More than a window of pieces, not a multiple of one, with every byte value.
  const content = randomBytes(COMPUTER_FILE_CHUNK_BYTES * 11 + 7);
  writeFileSync(join(a, "照片 1.bin"), content);
  chmodSync(join(a, "照片 1.bin"), 0o750);
  expect(await copy("~/照片 1.bin", "~/")).toEqual({ path: join(b, "照片 1.bin"), bytes: content.length, sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex") });
  expect(readFileSync(join(b, "照片 1.bin")).equals(content)).toBe(true);
  expect(statSync(join(b, "照片 1.bin")).mode & 0o777).toBe(0o750);
  writeFileSync(join(a, "empty"), "");
  expect(await copy(join(a, "empty"), "copy-of-empty")).toMatchObject({ path: join(b, "copy-of-empty"), bytes: 0 });
  // To and from the computer the main voxloom runs on.
  expect(await port.invoke("copy", { fromTargetId: studio.id, fromPath: "~/照片 1.bin", toTargetId: "main", toPath: join(root, "back") }, context())).toMatchObject({ bytes: content.length });
  expect(readFileSync(join(root, "back")).equals(content)).toBe(true);

  writeFileSync(join(a, "note"), "new"); writeFileSync(join(b, "note"), "old"); chmodSync(join(b, "note"), 0o600);
  await expect(copy("~/note", "~/note")).rejects.toMatchObject({ code: "machine_file_exists" });
  expect(readFileSync(join(b, "note"), "utf8")).toBe("old");
  symlinkSync(join(b, "note"), join(b, "link"));
  expect(await copy("~/note", "~/link", { overwrite: true })).toMatchObject({ path: join(b, "note") });
  expect([readFileSync(join(b, "link"), "utf8"), statSync(join(b, "note")).mode & 0o777]).toEqual(["new", 0o600]);

  await expect(copy("~/missing", "~/x")).rejects.toMatchObject({ code: "machine_file_not_found" });
  await expect(copy("~/note", "~/no/such/folder/x")).rejects.toMatchObject({ code: "machine_file_not_found" });
  await expect(copy("~/", "~/x")).rejects.toMatchObject({ code: "machine_file_unusable" });
  await expect(port.invoke("copy", { fromTargetId: "gpu", fromPath: "x", toTargetId: "main", toPath: "x" }, context())).rejects.toMatchObject({ code: "machine_target_unknown" });

  // Cancelled half way, and a computer that goes away half way: nothing at the destination, nothing left beside it.
  writeFileSync(join(a, "big"), Buffer.alloc(200 * 1024 * 1024));
  const control = new AbortController();
  const cancelled = copy("~/big", "~/big", {}, context(null, control.signal));
  await until(() => leftovers().length === 1);
  control.abort();
  await expect(cancelled).rejects.toMatchObject({ code: "machine_cancelled" });
  await until(() => leftovers().length === 0);
  const lost = copy("~/big", "~/big");
  await until(() => leftovers().length === 1);
  other.agent.stop();
  await expect(lost).rejects.toMatchObject({ code: "machine_offline" });
  await until(() => leftovers().length === 0);
  expect(existsSync(join(b, "big"))).toBe(false);
  await expect(copy("~/note", "~/y")).rejects.toMatchObject({ code: "machine_offline" });
}, 60_000);

test("the same computer attaching again replaces its old connection", async () => {
  const root = makeShortTempDir("vxpc-"), hub = await hubAt(root);
  const old = attach(root, laptop, { env: { WHO: "old" } });
  await until(() => connected(hub, laptop.id));
  attach(root, { ...laptop, name: "Laptop 2" }, { env: { WHO: "new" } });
  await until(() => old.statuses.some(status => status.event === "disconnected" && status.reason === "replaced"));
  old.agent.stop();
  await until(() => connected(hub, laptop.id));
  hub.select("c1", laptop.id);
  expect(hub.view().computers).toHaveLength(1);
}, 30_000);

test("a silent computer is dropped, and a stream that is not the protocol is refused", async () => {
  const root = makeShortTempDir("vxpc-"), hub = await hubAt(root, { pingMs: 50, silenceMs: 200 });
  const path = hubSocketPath(root)!;
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const talk = (text: string) => { let said = "", closed = false; const socket = connect(path); socket.on("data", chunk => { said += chunk; }); socket.on("error", () => {}); socket.on("close", () => { closed = true; }); socket.write(text); cleanup.push(() => { socket.destroy(); }); return { said: () => said, closed: () => closed }; };
  const mute = talk(`${JSON.stringify({ type: "hello", v: COMPUTER_PROTOCOL_VERSION, computer: laptop })}\n`);
  await until(() => mute.said().includes("ready"));
  await until(() => mute.closed());
  expect(connected(hub, laptop.id)).toBe(false);
  const newer = talk(`${JSON.stringify({ type: "hello", v: COMPUTER_PROTOCOL_VERSION + 1, computer: laptop })}\n`);
  await until(() => newer.closed());
  expect(newer.said()).toContain('"reason":"version"');
  for (const bad of ["GET / HTTP/1.1\n", `${JSON.stringify({ type: "hello", v: COMPUTER_PROTOCOL_VERSION, computer: { ...laptop, id: "../x" } })}\n`, `${JSON.stringify({ type: "pong" })}\n`]) {
    const peer = talk(bad);
    await until(() => peer.closed());
    expect(peer.said()).toContain('"reason":"invalid"');
  }
  expect(hub.view().computers.map(computer => computer.id)).toEqual([laptop.id]);
}, 30_000);

test("frames may arrive in any pieces; an endless line ends the stream", () => {
  const seen: unknown[] = [];
  const read = frameReader(computerDownFrameSchema, frame => seen.push(frame));
  const bytes = Buffer.from(`${JSON.stringify({ type: "exec", id: 1, command: "echo 你好", timeoutMs: 5 })}\n{"type":"ping"}\n`);
  for (const byte of bytes) expect(read(Uint8Array.of(byte))).toBe(true);
  expect(seen).toEqual([{ type: "exec", id: 1, command: "echo 你好", timeoutMs: 5 }, { type: "ping" }]);
  expect(read(Buffer.alloc(COMPUTER_LINE_MAX_BYTES + 1, 97))).toBe(false);
  expect(read(Buffer.from("{\"type\":\"ping\"}\n"))).toBe(false);
});

test("a command keeps the person's environment, not the product's, and its background job does not hold the answer", async () => {
  expect(commandEnvironment({ PATH: "/bin", VOXLOOM_MCP_TOKEN: "x", FLYBOTS_KEY: "x", GONE: undefined })).toEqual({ PATH: "/bin" });
  const options = { timeoutMs: 20_000, signal: new AbortController().signal, env: { ...commandEnvironment(process.env), SHELL: "/bin/sh" } };
  const started = Date.now();
  expect(await runCommand("sleep 5 & echo done", options)).toMatchObject({ stdout: "done\n", exitCode: 0, timedOut: false });
  expect(Date.now() - started).toBeLessThan(4_000);
  const long = await runCommand("yes 你好 | head -c 400000; echo end >&2", options);
  expect(long).toMatchObject({ exitCode: 0, truncated: true });
  expect(Buffer.byteLength(long.stdout) + Buffer.byteLength(long.stderr)).toBeLessThanOrEqual(12_000);
  expect(long.stdout).not.toContain("\uFFFD");
}, 30_000);

test("a computer keeps its id; the commands explain a missing main voxloom and missing arguments", async () => {
  const root = makeShortTempDir("vxpc-");
  mkdirSync(root, { recursive: true });
  const id = computerId(root);
  expect(id).toMatch(/^pc-[0-9a-f]{16}$/u);
  expect(computerId(root)).toBe(id);
  writeFileSync(join(root, "computer-id"), "broken\n");
  expect(() => computerId(root)).toThrow("computer id");
  expect(readFileSync(join(root, "computer-id"), "utf8")).toBe("broken\n");
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, main, "--data-dir", root, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: await child.exited, stderr: await new Response(child.stderr).text() };
  };
  expect(await run("computer-link")).toMatchObject({ code: 3, stderr: expect.stringContaining("not running") });
  expect(await run("computer-agent", "--name", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("Usage:") });
}, 30_000);
