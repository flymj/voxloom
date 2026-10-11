import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  for (const root of roots.splice(0)) removeAccountTestRoot(root);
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

  test("a losing rotation retains the winner committed before its protected credential operation", () => {
    const value = fixture();
    const registry = Registry.open(value.paths.registryDb);
    const otherRegistry = Registry.open(value.paths.registryDb);
    const credentials = CredentialStore.open(value.paths.credentialsFile);
    const otherCredentials = CredentialStore.open(value.paths.credentialsFile);
    const admin = new RobotAdmin(registry, credentials);
    const winner = new RobotAdmin(otherRegistry, otherCredentials);
    try {
      const robot = admin.add({ displayName: "运维群", securityMode: "sign", accessToken: TOKEN, secret: SECRET });
      credentials.putDingTalkSecret("unrelated", "keep-original");
      let winningGeneration = 0;
      const racing = new Proxy(credentials, {
        get(target, key) {
          if (key === "putDingTalkSecretAndCommit") return (...args: Parameters<CredentialStore["putDingTalkSecretAndCommit"]>) => {
            winningGeneration = winner.rotate(robot.robotId, robot.revision, {
              accessToken: "robottokenwinner0123456789", secret: "SECwinner0123456789",
            }).credentialGeneration;
            otherCredentials.putDingTalkSecret("unrelated", "keep-winner-update");
            return target.putDingTalkSecretAndCommit(...args);
          };
          const member = Reflect.get(target, key);
          return typeof member === "function" ? member.bind(target) : member;
        },
      });
      expect(() => new RobotAdmin(registry, racing).rotate(robot.robotId, robot.revision, {
        accessToken: "robottokenloser0123456789", secret: "SECloser0123456789",
      })).toThrow("revision conflict");
      expect(winningGeneration).toBe(2);
      expect(admin.get(robot.robotId)).toMatchObject({ credentialGeneration: 2, credentialStatus: "ok" });
      expect(credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`)).toEqual({
        generation: winningGeneration,
        value: JSON.stringify({ schemaVersion: 1, accessToken: "robottokenwinner0123456789", secret: "SECwinner0123456789" }),
      });
      expect(credentials.getDingTalkSecret("unrelated")).toEqual({ value: "keep-winner-update", generation: 2 });
    } finally {
      registry.close();
      otherRegistry.close();
    }
  });

  test("a rotation that loses the registry write puts the old credential back", () => {
    const value = fixture();
    const registry = Registry.open(value.paths.registryDb);
    const otherRegistry = Registry.open(value.paths.registryDb);
    const credentials = CredentialStore.open(value.paths.credentialsFile);
    try {
      const robot = new RobotAdmin(registry, credentials).add({ displayName: "运维群", securityMode: "sign", accessToken: TOKEN, secret: SECRET });
      const before = credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`);
      credentials.putDingTalkSecret("unrelated", "keep-me");
      const store = registry.notifyRobots();
      const updateRobot = store.updateRobot.bind(store);
      let conflicts = 0;
      // Interleave at the actual registry CAS, while the replacement is stored.
      store.updateRobot = (...args) => {
        expect(credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`).generation).toBe(2);
        const other = otherRegistry.notifyRobots();
        other.updateRobot(robot.robotId, robot.revision, { ratePerMinute: 10 });
        conflicts += 1;
        return updateRobot(...args);
      };
      registry.notifyRobots = () => store;
      expect(() => new RobotAdmin(registry, credentials).rotate(robot.robotId, robot.revision, {
        accessToken: "robottokenrotated0123456789", secret: "SECrotated0123456789",
      })).toThrow("revision conflict");
      expect(conflicts).toBe(1);
      expect(credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`)).toEqual(before);
      expect(credentials.getDingTalkSecret("unrelated")).toEqual({ value: "keep-me", generation: 1 });
      expect(new RobotAdmin(registry, credentials).get(robot.robotId)).toMatchObject({ credentialStatus: "ok", ratePerMinute: 10 });
    } finally {
      registry.close();
      otherRegistry.close();
    }
  });

  test("competing processes hold the credential mutex through registry commit and rollback", async () => {
    const value = fixture();
    const registry = Registry.open(value.paths.registryDb);
    const credentials = CredentialStore.open(value.paths.credentialsFile);
    const admin = new RobotAdmin(registry, credentials);
    const children: ReturnType<typeof Bun.spawn>[] = [];
    const outputs: Array<Promise<string>> = [];
    // The parent never waits on the credential mutex: this watchdog can kill
    // workers even if a regression deadlocks their synchronous callbacks.
    const watchdog = setTimeout(() => {
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    }, 10_000);
    const marker = (name: string) => join(value.root, name);
    const waitFor = async (name: string) => {
      const deadline = Date.now() + 10_000;
      while (!existsSync(marker(name))) {
        const failed = children.findIndex((child) => child.exitCode !== null && child.exitCode !== 0);
        if (failed >= 0) throw new Error(`rotation worker exited before ${name}: ${await outputs[failed]}`);
        if (Date.now() >= deadline) throw new Error(`rotation barrier timeout: ${name}`);
        await Bun.sleep(5);
      }
    };
    const assertMutexHeld = () => {
      const probe = new Database(`${value.paths.credentialsFile}.mutex.sqlite`);
      try {
        probe.exec("PRAGMA busy_timeout=0");
        expect(() => probe.transaction(() => {}).exclusive()).toThrow("database is locked");
      } finally {
        probe.close();
      }
    };
    try {
      const robot = admin.add({ displayName: "运维群", securityMode: "sign", accessToken: TOKEN, secret: SECRET });
      credentials.putDingTalkSecret("unrelated", "keep-me");
      const spawn = (worker: string) => {
        const source = `
          import { existsSync, writeFileSync } from "node:fs";
          import { join } from "node:path";
          import { RobotAdmin } from ${JSON.stringify(new URL("../src/notify/robot-admin.ts", import.meta.url).href)};
          import { CredentialStore } from ${JSON.stringify(new URL("../src/secrets/credential-store.ts", import.meta.url).href)};
          import { Registry } from ${JSON.stringify(new URL("../src/storage/registry.ts", import.meta.url).href)};
          const root = ${JSON.stringify(value.root)};
          const worker = ${JSON.stringify(worker)};
          const signal = (name) => writeFileSync(join(root, name), "ready");
          const waitFor = (name) => {
            const deadline = Date.now() + 10_000;
            while (!existsSync(join(root, name))) {
              if (Date.now() > deadline) throw new Error("worker barrier timeout: " + name);
              Bun.sleepSync(5);
            }
          };
          const registry = Registry.open(${JSON.stringify(value.paths.registryDb)});
          const credentials = CredentialStore.open(${JSON.stringify(value.paths.credentialsFile)});
          const store = registry.notifyRobots();
          const listRobots = store.listRobots.bind(store);
          store.listRobots = () => {
            const robots = listRobots();
            signal(worker + "-prepared");
            if (worker === "loser-b") {
              waitFor("release-loser-b");
              signal("loser-b-attempting");
            }
            return robots;
          };
          const updateRobot = store.updateRobot.bind(store);
          store.updateRobot = (...args) => {
            if (worker === "winner") {
              signal("commit-pending");
              waitFor("release-winner");
            }
            try { return updateRobot(...args); }
            catch (error) {
              if (worker === "loser-a") {
                signal("rollback-pending");
                waitFor("release-loser-a");
              }
              throw error;
            }
          };
          registry.notifyRobots = () => store;
          try {
            let outcome = "committed";
            try {
              new RobotAdmin(registry, credentials).rotate(${JSON.stringify(robot.robotId)}, ${robot.revision}, {
                accessToken: "fake-robot-token-0123456789-" + worker, secret: "SECfake0123456789" + worker.replaceAll("-", ""),
              });
            } catch (error) {
              if (worker === "winner" || error.message !== "robot revision conflict") throw error;
              outcome = "conflict";
            }
            if (worker !== "winner" && outcome !== "conflict") throw new Error("loser unexpectedly committed");
            console.log(outcome);
          } finally { registry.close(); }
        `;
        const child = Bun.spawn([process.execPath, "--eval", source], {
          env: { HOME: value.root }, stdout: "pipe", stderr: "pipe",
        });
        children.push(child);
        outputs.push(Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then(([out, err]) => out + err));
      };
      spawn("winner");
      await waitFor("commit-pending");
      assertMutexHeld();
      spawn("loser-a");
      spawn("loser-b");
      await Promise.all([waitFor("loser-a-prepared"), waitFor("loser-b-prepared")]);
      writeFileSync(marker("release-winner"), "go");
      await waitFor("rollback-pending");
      assertMutexHeld();
      writeFileSync(marker("release-loser-b"), "go");
      await waitFor("loser-b-attempting");
      writeFileSync(marker("release-loser-a"), "go");
      expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0, 0]);
      expect(await Promise.all(outputs)).toEqual(["committed\n", "conflict\n", "conflict\n"]);
      expect(admin.get(robot.robotId)).toMatchObject({ revision: 2, credentialGeneration: 2, credentialStatus: "ok" });
      expect(credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`)).toEqual({
        generation: 2,
        value: JSON.stringify({ schemaVersion: 1, accessToken: "fake-robot-token-0123456789-winner", secret: "SECfake0123456789winner" }),
      });
      expect(credentials.getDingTalkSecret("unrelated")).toEqual({ value: "keep-me", generation: 1 });
    } finally {
      clearTimeout(watchdog);
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
      await Promise.all(children.map((child) => child.exited));
      registry.close();
    }
  }, 15_000);

  test("a presentation failure cannot roll back a committed rotation", () => {
    const value = fixture();
    const registry = Registry.open(value.paths.registryDb);
    const credentials = CredentialStore.open(value.paths.credentialsFile);
    const admin = new RobotAdmin(registry, credentials);
    class FailingViewAdmin extends RobotAdmin {
      override view(): never { throw new Error("presentation failed"); }
    }
    try {
      const robot = admin.add({ displayName: "运维群", securityMode: "sign", accessToken: TOKEN, secret: SECRET });
      expect(() => new FailingViewAdmin(registry, credentials).rotate(robot.robotId, robot.revision, {
        accessToken: "robottokenrotated0123456789", secret: "SECrotated0123456789",
      })).toThrow("presentation failed");
      expect(admin.get(robot.robotId)).toMatchObject({ revision: 2, credentialGeneration: 2, credentialStatus: "ok" });
      expect(credentials.getDingTalkSecret(`notify-robot:${robot.robotId}`).value).toContain("robottokenrotated0123456789");
    } finally {
      registry.close();
    }
  });
});
