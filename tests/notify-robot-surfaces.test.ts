import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AnnouncementDraftPort } from "../src/announcements/draft-service.ts";
import { startAdminConsole } from "../src/admin/console-server.ts";
import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { inspectNotifyRobots } from "../src/doctor.ts";
import { RobotAdmin } from "../src/notify/robot-admin.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";
import { Registry } from "../src/storage/registry.ts";

const TOKEN = "robottoken0123456789abcdef";
const SECRET = "SECabcdef0123456789";
const WEBHOOK = `https://oapi.dingtalk.com/robot/send?access_token=${TOKEN}`;
const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  delete process.env.VOXLOOM_ROBOT_WEBHOOK;
  delete process.env.VOXLOOM_ROBOT_SECRET;
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "voxloom-robot-surface-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const agent = registry.createAgent({ displayName: "发布助手", instructions: "简洁发布。", modelId: "fixture:model" });
  registry.close();
  const announcementDraft: AnnouncementDraftPort = { async generate() { return "## 2.0 已发布\n\n欢迎更新。"; } };
  return { root, paths, agent, announcementDraft };
}

function transport(status: number, body: string, calls: string[] = []) {
  return async (url: string) => {
    calls.push(url);
    return { status, text: async () => body };
  };
}

describe("robot CLI", () => {
  test("registers a robot from injected credentials, binds it and drafts a robot announcement", async () => {
    const value = fixture();
    const cli = (args: string[]) => runCli(["--data-dir", value.root, ...args], { announcementDraft: value.announcementDraft });
    process.env.VOXLOOM_ROBOT_WEBHOOK = WEBHOOK;
    process.env.VOXLOOM_ROBOT_SECRET = SECRET;
    const added = await cli(["robot", "add", "--name", "运维群", "--security", "sign", "--aliases", "ops,运维", "--json"]);
    expect(added.code).toBe(0);
    expect(process.env.VOXLOOM_ROBOT_WEBHOOK).toBeUndefined();
    expect(process.env.VOXLOOM_ROBOT_SECRET).toBeUndefined();
    expect(added.stdout).not.toContain(TOKEN);
    expect(added.stdout).not.toContain(SECRET);
    const robot = JSON.parse(added.stdout) as { robotId: string; revision: number; aliases: string[]; credentialStatus: string };
    expect(robot).toMatchObject({ aliases: ["ops", "运维"], credentialStatus: "ok" });
    expect(readFileSync(value.paths.credentialsFile, "utf8")).toContain(TOKEN);
    const registryBytes = readFileSync(value.paths.registryDb);
    expect(registryBytes.includes(Buffer.from(TOKEN))).toBe(false);
    expect(registryBytes.includes(Buffer.from(SECRET))).toBe(false);

    const bound = await cli(["robot", "bind", "--agent", value.agent.agentId, "--robot", robot.robotId, "--confirm", "always"]);
    expect(bound.code).toBe(0);
    expect(bound.stderr).toContain("都可以请求它推送到这个机器人");
    const bindings = JSON.parse((await cli(["robot", "bindings", "--agent", value.agent.agentId, "--json"])).stdout);
    expect(bindings).toEqual([expect.objectContaining({ robotId: robot.robotId, confirmMode: "always" })]);

    const targets = JSON.parse((await cli(["announcement", "targets", "--agent", value.agent.agentId, "--json"])).stdout);
    expect(targets).toEqual([expect.objectContaining({ targetId: `robot:${robot.robotId}` })]);
    const drafted = await cli([
      "announcement", "draft", "--agent", value.agent.agentId, "--targets", `robot:${robot.robotId}`,
      "--prompt", "发布 2.0", "--command-id", "robot-draft", "--json",
    ]);
    expect(drafted.code).toBe(0);
    const draft = JSON.parse(drafted.stdout) as { targets: Array<{ kind: string }>; title: string };
    expect(draft.targets).toEqual([expect.objectContaining({ kind: "robot", robotId: robot.robotId })]);
    expect(draft.title).toContain("发布助手");

    const refused = await cli(["robot", "remove", "--robot", robot.robotId, "--expected-revision", String(robot.revision)]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--yes");
    const removed = await cli(["robot", "remove", "--robot", robot.robotId, "--expected-revision", String(robot.revision), "--yes", "--json"]);
    expect(removed.code).toBe(0);
    expect(readFileSync(value.paths.credentialsFile, "utf8")).not.toContain(TOKEN);
  });

  test("refuses to register a robot without credentials in a non-interactive shell", async () => {
    const value = fixture();
    const result = await runCli(["--data-dir", value.root, "robot", "add", "--name", "x", "--security", "sign"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("VOXLOOM_ROBOT_WEBHOOK");
  });
});

describe("robot Admin API", () => {
  test("manages robots and bindings without ever returning credentials", async () => {
    const value = fixture();
    const console = await startAdminConsole({ paths: value.paths, hostname: "127.0.0.1", port: 0, token: "robot-console-token" });
    stops.push(console.stop);
    const headers = { authorization: "Bearer robot-console-token", origin: console.origin, "content-type": "application/json" };
    const created = await fetch(`${console.origin}/api/admin/v1/robots`, {
      method: "POST", headers,
      body: JSON.stringify({ displayName: "运维群", securityMode: "sign", accessToken: WEBHOOK, secret: SECRET }),
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain(TOKEN);
    const robot = JSON.parse(createdText) as { robotId: string; revision: number };

    const unknown = await fetch(`${console.origin}/api/admin/v1/robots`, {
      method: "POST", headers,
      body: JSON.stringify({ displayName: "x", securityMode: "sign", accessToken: WEBHOOK, secret: SECRET, webhook: "x" }),
    });
    expect(unknown.status).toBe(400);

    const listed = await (await fetch(`${console.origin}/api/admin/v1/robots`, { headers })).text();
    expect(listed).toContain("运维群");
    expect(listed).not.toContain(TOKEN);
    expect(listed).not.toContain("notify-robot:");

    const impact = await (await fetch(`${console.origin}/api/admin/v1/robot-bindings/impact?agentId=${value.agent.agentId}`, { headers })).json();
    expect(impact).toMatchObject({ conversationCount: 0 });
    const bound = await fetch(`${console.origin}/api/admin/v1/robot-bindings`, {
      method: "POST", headers, body: JSON.stringify({ agentId: value.agent.agentId, robotId: robot.robotId }),
    });
    expect(bound.status).toBe(201);
    const binding = (await bound.json() as { binding: { bindingId: string; revision: number } }).binding;
    const patched = await fetch(`${console.origin}/api/admin/v1/robot-bindings/${binding.bindingId}`, {
      method: "PATCH", headers, body: JSON.stringify({ expectedRevision: binding.revision, confirmMode: "always", dailyCap: 5 }),
    });
    expect(patched.status).toBe(200);
    const updated = await patched.json() as { revision: number; confirmMode: string; dailyCap: number };
    expect(updated).toMatchObject({ confirmMode: "always", dailyCap: 5 });
    const unbound = await fetch(`${console.origin}/api/admin/v1/robot-bindings/${binding.bindingId}/unbind`, {
      method: "POST", headers, body: JSON.stringify({ expectedRevision: updated.revision }),
    });
    expect(unbound.status).toBe(200);
    const removed = await fetch(`${console.origin}/api/admin/v1/robots/${robot.robotId}/remove`, {
      method: "POST", headers, body: JSON.stringify({ expectedRevision: robot.revision }),
    });
    expect(removed.status).toBe(200);
  });
});

describe("robot connectivity test and doctor", () => {
  test("tests share the rate window and apply health transitions", async () => {
    const value = fixture();
    const registry = Registry.open(value.paths.registryDb);
    const credentials = CredentialStore.open(value.paths.credentialsFile);
    let now = 1_000_000;
    const admin = new RobotAdmin(registry, credentials, () => now);
    try {
      const robot = admin.add({ displayName: "运维群", securityMode: "sign", accessToken: TOKEN, secret: SECRET, ratePerMinute: 1 });
      const calls: string[] = [];
      const ok = await admin.test(robot.robotId, { transport: transport(200, '{"errcode":0,"errmsg":"ok"}', calls) });
      expect(ok).toMatchObject({ outcome: "delivered", robot: { health: "ready", sendsLastMinute: 1 } });
      expect(calls[0]).toContain("sign=");
      expect(JSON.stringify(ok)).not.toContain(TOKEN);
      expect((await admin.test(robot.robotId, { transport: transport(200, "{}") })).outcome).toBe("rate_limited");
      now += 61_000;
      const rejected = await admin.test(robot.robotId, { transport: transport(200, `{"errcode":300001,"errmsg":"token ${TOKEN} is not exist"}`) });
      expect(rejected).toMatchObject({ outcome: "robot_rejected", robot: { health: "suspended" } });
      expect(rejected.message).not.toContain(TOKEN);
      expect(inspectNotifyRobots(registry, credentials, now)).toMatchObject({
        diagnostics: { robots: 1, suspended: 1, credentialProblems: 0 },
        issues: [expect.stringContaining("is suspended")],
      });
      credentials.deleteDingTalkSecret(`notify-robot:${robot.robotId}`);
      expect(inspectNotifyRobots(registry, credentials, now).issues).toContainEqual(expect.stringContaining("credential is missing"));
    } finally {
      registry.close();
    }
  });

  test("a late rejection from a test started before a rotation does not suspend the rotated robot", async () => {
    const value = fixture();
    const registry = Registry.open(value.paths.registryDb);
    const credentials = CredentialStore.open(value.paths.credentialsFile);
    const admin = new RobotAdmin(registry, credentials, () => 1_000_000);
    try {
      const robot = admin.add({ displayName: "运维群", securityMode: "sign", accessToken: TOKEN, secret: SECRET });
      let answer!: (body: string) => void;
      const pending = admin.test(robot.robotId, {
        transport: async () => ({ status: 200, text: () => new Promise<string>((resolve) => { answer = resolve; }) }),
      });
      await Bun.sleep(5);
      const rotated = admin.rotate(robot.robotId, robot.revision, { accessToken: "robottokenrotated0123456789", secret: "SECrotated0123456789" });
      answer('{"errcode":300001,"errmsg":"token is not exist"}');
      expect((await pending).outcome).toBe("robot_rejected");
      expect(admin.get(robot.robotId)).toMatchObject({ health: "unknown", credentialGeneration: rotated.credentialGeneration, credentialStatus: "ok" });
    } finally {
      registry.close();
    }
  });

  test("a rotation that loses the registry write puts the old credential back", () => {
    const value = fixture();
    const registry = Registry.open(value.paths.registryDb);
    const credentials = CredentialStore.open(value.paths.credentialsFile);
    try {
      const robot = new RobotAdmin(registry, credentials).add({ displayName: "运维群", securityMode: "sign", accessToken: TOKEN, secret: SECRET });
      const before = credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`);
      // Another writer bumps the robot between the credential put and the registry update.
      const racing = new Proxy(credentials, {
        get(target, key, receiver) {
          if (key !== "putDingTalkSecret") return Reflect.get(target, key, receiver);
          return (ref: string, secret: string) => {
            const generation = target.putDingTalkSecret(ref, secret);
            const current = registry.notifyRobots().getRobot(robot.robotId)!;
            registry.notifyRobots().updateRobot(current.robotId, current.revision, { ratePerMinute: 10 });
            return generation;
          };
        },
      });
      expect(() => new RobotAdmin(registry, racing).rotate(robot.robotId, robot.revision, {
        accessToken: "robottokenrotated0123456789", secret: "SECrotated0123456789",
      })).toThrow("revision conflict");
      expect(credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`)).toEqual(before);
      expect(new RobotAdmin(registry, credentials).get(robot.robotId).credentialStatus).toBe("ok");
    } finally {
      registry.close();
    }
  });
});
