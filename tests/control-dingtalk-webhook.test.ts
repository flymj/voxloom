// DingTalk push robots set up from a conversation: the Webhook and the signing secret are typed by the owner, never arguments, and a robot
// is stored only after its test message arrived.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths, type VoxLoomPaths } from "../src/config/paths.ts";
import { CONTROL_TOOLS, chatControlTools, reversalViolations } from "../src/control/catalog.ts";
import { gateConfirmTier } from "../src/control/confirm-tier.ts";
import { searchTools } from "../src/control/discovery.ts";
import {
  executeAddDingTalkWebhookRobot, executeRemoveDingTalkWebhookRobot, executeSendDingTalkWebhookMessage, listDingTalkWebhookRobots,
} from "../src/control/dingtalk-webhook-tool.ts";
import { executeControlTool } from "../src/control/execute.ts";
import { gateOwnerFields } from "../src/control/owner-fields.ts";
import { signRobotRequest } from "../src/notify/dingtalk-robot.ts";
import { isVoxloomProductTurn } from "../src/runtime/product-turn.ts";
import { CredentialStore } from "../src/secrets/credential-store.ts";

const TOKEN = "canarytoken0123456789abcdef0123456789abcdef";
const SECRET = "SECcanarysecret0123456789abcdef0123456789";
const WEBHOOK = `https://oapi.dingtalk.com/robot/send?access_token=${TOKEN}`;
const fields = { webhook: ` ${WEBHOOK} `, secret: SECRET };

let root: string;
let paths: VoxLoomPaths;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "dingtalk-webhook-")); paths = resolvePaths(root); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const answering = (errcode: number, errmsg = "ok") => {
  const sent: Array<{ url: URL; body: { markdown?: { title: string; text: string }; actionCard?: { singleURL?: string } } }> = [];
  const transport = async (url: string, init: { body: string | Uint8Array }) => {
    sent.push({ url: new URL(url), body: JSON.parse(String(init.body)) });
    return { status: 200, text: async () => JSON.stringify({ errcode, errmsg }) };
  };
  return { sent, transport };
};
const context = (extra: Record<string, unknown> = {}) => ({ principal: { userId: "u1", preset: "management", channel: "chat" }, settingsPaths: paths, service: {}, ...extra }) as never;
const names = () => (listDingTalkWebhookRobots(paths).payload as { robots: Array<{ name: string }> }).robots.map(robot => robot.name);

test("the catalog takes both values as secret owner fields, and the tools are reached in chat through search", () => {
  const add = CONTROL_TOOLS.find(tool => tool.name === "add_dingtalk_webhook_robot")!;
  expect(add.fields?.map(field => [field.name, field.secret])).toEqual([["webhook", true], ["secret", true]]);
  expect(reversalViolations()).toEqual([]);
  expect(chatControlTools().some(tool => tool.name.includes("dingtalk_webhook"))).toBe(false);
  for (const query of ["dingtalk webhook robot", "钉钉 机器人", "推送 机器人 webhook"]) {
    const found = searchTools({ query }, false);
    expect(found.ok && (found.payload.tools as Array<{ name: string }>).slice(0, 4).map(tool => tool.name)).toContain("add_dingtalk_webhook_robot");
  }
  for (const message of ["帮我加一个钉钉机器人", "接入钉钉群机器人的 Webhook", "把这个发到群机器人", "add a dingtalk webhook bot"]) expect(isVoxloomProductTurn(message), message).toBe(true);
  for (const message of ["扫地机器人哪款好", "工业机器人的市场规模"]) expect(isVoxloomProductTurn(message), message).toBe(false);
});

test("a call from chat is held for the owner's two values, and one that carries a value is refused", () => {
  const held = gateOwnerFields("add_dingtalk_webhook_robot", { name: "项目群" }, context());
  expect(held?.payload).toMatchObject({ code: "confirmation_required", details: { proposal: { summary: "接入钉钉推送机器人「项目群」", fields: [{ name: "webhook" }, { name: "secret" }] } } });
  expect(JSON.stringify(held)).toContain("测试消息");
  for (const args of [{ name: "g", webhook: WEBHOOK }, { name: "g", secret: SECRET }]) {
    expect(gateOwnerFields("add_dingtalk_webhook_robot", args, context())?.payload).toMatchObject({ code: "secret_detected" });
  }
  expect(gateOwnerFields("add_dingtalk_webhook_robot", { name: "" }, context())?.payload).toMatchObject({ code: "invalid_arguments" });
  expect(gateOwnerFields("add_dingtalk_webhook_robot", { name: "g" }, context({ principal: { userId: "u1", channel: "mcp" } }))?.payload).toMatchObject({ code: "fields_required" });
});

test("a robot is stored after its signed test message arrived, and nothing returned or listed holds a secret", async () => {
  const { sent, transport } = answering(0);
  const out = await executeAddDingTalkWebhookRobot({ name: "项目群" }, fields, paths, transport);
  expect(out).toMatchObject({ isError: false, payload: { robot: "项目群", replaced: false } });
  const [request] = sent;
  expect(request!.url.searchParams.get("access_token")).toBe(TOKEN);
  expect(request!.url.searchParams.get("sign")).toBe(decodeURIComponent(signRobotRequest(Number(request!.url.searchParams.get("timestamp")), SECRET)));
  expect(names()).toEqual(["项目群"]);
  for (const value of [TOKEN, SECRET]) expect(JSON.stringify([out, listDingTalkWebhookRobots(paths)])).not.toContain(value);
  // The log redactors know both values on their own, not only the stored document as a whole.
  const store = CredentialStore.open(paths.credentialsFile);
  for (const known of [store.secretValues(), store.redactionSecrets()]) expect(known).toEqual(expect.arrayContaining([TOKEN, SECRET]));
  expect(statSync(paths.credentialsFile).mode & 0o777).toBe(0o600);
});

test("a refused test message stores nothing and says what to fix, without echoing a secret", async () => {
  const cases: Array<[number, string, string]> = [
    [310000, "sign not match", "robot_sign_mismatch"], [310000, "keywords not in content", "robot_keyword_missing"],
    [310000, "ip 1.2.3.4 not in whitelist", "robot_ip_not_allowed"], [300001, `token ${TOKEN} is not exist`, "robot_token_invalid"], [410100, "send too fast", "robot_throttled"],
  ];
  for (const [errcode, errmsg, code] of cases) {
    const out = await executeAddDingTalkWebhookRobot({ name: "g" }, fields, paths, answering(errcode, errmsg).transport);
    expect(out).toMatchObject({ isError: true, payload: { code } });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  }
  const unknown = await executeAddDingTalkWebhookRobot({ name: "g" }, fields, paths, async () => { throw new Error(`socket hang up ${WEBHOOK}`); });
  expect(unknown.payload).toMatchObject({ code: "robot_outcome_unknown" });
  expect(JSON.stringify(unknown)).not.toContain(TOKEN);
  const { sent, transport } = answering(0);
  for (const [values, code] of [[{ ...fields, webhook: "https://evil.example/robot/send?access_token=abcdefghijk" }, "webhook_invalid"], [{ ...fields, secret: "abc" }, "secret_invalid"], [{ webhook: WEBHOOK }, "fields_required"]] as const) {
    expect((await executeAddDingTalkWebhookRobot({ name: "g" }, values as Record<string, string>, paths, transport)).payload).toMatchObject({ code });
  }
  expect(sent).toEqual([]);
  expect(names()).toEqual([]);
});

test("a robot without signing is added with 无, and its keyword is put into every message", async () => {
  const { sent, transport } = answering(0);
  expect((await executeAddDingTalkWebhookRobot({ name: "g", keyword: "日报" }, { webhook: WEBHOOK, secret: "无" }, paths, transport)).isError).toBe(false);
  await executeSendDingTalkWebhookMessage({ robot: "g", title: "t", text: "hello" }, paths, transport);
  expect(sent).toHaveLength(2);
  for (const { url, body } of sent) { expect(url.searchParams.has("sign")).toBe(false); expect(body.markdown!.text).toContain("日报"); }
});

test("each group has its own robot: a message goes to the one named, and the same name replaces its Webhook", async () => {
  const other = "othertoken0123456789abcdef";
  const { sent, transport } = answering(0);
  await executeAddDingTalkWebhookRobot({ name: "A 群" }, fields, paths, transport);
  await executeAddDingTalkWebhookRobot({ name: "B 群" }, { webhook: WEBHOOK.replace(TOKEN, other), secret: SECRET }, paths, transport);
  expect(names().sort()).toEqual(["A 群", "B 群"]);
  sent.length = 0;
  const message = { robot: "b 群", title: "发布", text: "已上线", links: [{ title: "查看", url: "https://example.com/r" }] };
  expect((await executeSendDingTalkWebhookMessage(message, paths, transport)).payload).toEqual({ robot: "B 群", delivered: true });
  expect(sent.map(item => item.url.searchParams.get("access_token"))).toEqual([other]);
  expect(sent[0]!.body.actionCard?.singleURL).toBe("https://example.com/r");
  expect((await executeAddDingTalkWebhookRobot({ name: "a 群" }, fields, paths, transport)).payload).toMatchObject({ replaced: true });
  expect(names()).toHaveLength(2);
  const missing = await executeSendDingTalkWebhookMessage({ ...message, robot: "C" }, paths, transport);
  expect(missing.payload).toMatchObject({ code: "robot_not_found" });
  expect(executeRemoveDingTalkWebhookRobot({ robot: "B 群" }, paths).payload).toMatchObject({ removed: true });
  expect(names()).toEqual(["a 群"]);
});

test("sending and removing wait for the owner, who reads the whole message", async () => {
  await executeAddDingTalkWebhookRobot({ name: "g" }, fields, paths, answering(0).transport);
  const body = "很长的正文".repeat(200);
  const held = gateConfirmTier("send_dingtalk_webhook_message", { robot: "g", title: "标题", text: body }, context());
  expect(held?.payload).toMatchObject({ code: "confirmation_required" });
  expect(JSON.stringify(held)).toContain(body);
  expect(gateConfirmTier("send_dingtalk_webhook_message", { robot: "nope", title: "t", text: "x" }, context())?.payload).toMatchObject({ code: "robot_not_found" });
  expect(gateConfirmTier("remove_dingtalk_webhook_robot", { robot: "g" }, context())?.payload).toMatchObject({ code: "confirmation_required" });
  // Another door (remote MCP, CLI) has no card: nothing is sent or removed there either.
  const elsewhere = context({ principal: { userId: "u1", preset: "management" } });
  for (const [tool, args] of [["send_dingtalk_webhook_message", { robot: "g", title: "t", text: "x" }], ["remove_dingtalk_webhook_robot", { robot: "g" }]] as const) {
    expect((await executeControlTool(tool, args, elsewhere)).payload).toMatchObject({ code: "confirmation_required" });
  }
  expect(names()).toEqual(["g"]);
});
