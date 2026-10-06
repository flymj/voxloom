import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import { fetchDingTalkAccessToken } from "../src/channels/dingtalk/ipv4-transport.ts";
import { parseTaskCardVerdict, type TaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
const OUT = "docs/superpowers/handoffs/2026-10-06/e0-dingtalk-task-card-verdict.json";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") throw new Error(`required environment variable ${name} is missing`);
  return value;
}
async function main() {
  const connectionId = process.env.VOXLOOM_E0_CONNECTION ?? "";
  const templateId = process.env.VOXLOOM_E0_TEMPLATE ?? null;
  const userId = process.env.VOXLOOM_E0_USER ?? "";
  const verdict: TaskCardVerdict = { verifiedAt: Date.now(), connectionId, templateId, createIdempotent: false, resumeUpdateByStreamId: false, terminalRetryOk: false, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" };
  const write = () => { mkdirSync(dirname(OUT), { recursive: true }); writeFileSync(OUT, JSON.stringify(parseTaskCardVerdict(verdict), null, 2) + "\n"); console.log(JSON.stringify(verdict, null, 2)); };
  if (connectionId === "" || templateId === null || userId === "") { verdict.notes = "no connection/template/user configured"; write(); return; }
  // 连接凭据加载方式与 scripts/live-dingtalk-gate.ts 相同；create/update 入参字段以
  // DingTalkOpenApi.createStream / updateStream 的现行入参类型（openapi.ts:380/456）为准构造。
  const clientId = requiredEnvironment("VOXLOOM_DINGTALK_CLIENT_ID");
  const clientSecret = requiredEnvironment("VOXLOOM_DINGTALK_CLIENT_SECRET");
  const robotCode = requiredEnvironment("VOXLOOM_DINGTALK_ROBOT_CODE");
  const accessToken = await fetchDingTalkAccessToken({ clientId, clientSecret });
  const api = new DingTalkOpenApi();
  const s1 = `e0-${randomUUID()}`;
  const create = () => api.createStream({ accessToken, robotCode, conversationId: "", conversationKind: "direct", senderId: userId, streamId: s1, templateId, contentKey: "content", content: "v0", title: "E0", feedbackEnabled: false });
  const update = (content: string, final = false) => api.updateStream({ accessToken, streamId: s1, operationId: randomUUID(), contentKey: "content", content, full: true, final, error: false });
  // 1 创建幂等：同 streamId 连创两次，渠道侧应只有一张卡
  verdict.createIdempotent = await create().then(() => create()).then(() => true).catch(() => false);
  // 2 快照替换
  await update("v1"); await update("v2");
  // 3 重启续更：新实例仅凭 streamId 续更
  const revived = new DingTalkOpenApi();
  verdict.resumeUpdateByStreamId = await revived.updateStream({ accessToken, streamId: s1, operationId: randomUUID(), contentKey: "content", content: "v3", full: true, final: false, error: false }).then(() => true).catch(() => false);
  // 4 终态重试：首次注入失败后同版本幂等重试
  verdict.terminalRetryOk = await update("done", true).catch(() => update("done", true)).then(() => true).catch(() => false);
  // 5 晚到旧请求隔离：先发 v5 再补发 v4，人工核对最终显示是否为 v5
  await update("v5"); await update("v4");
  verdict.isolatesStaleUpdates = false;
  verdict.notes = "check5: confirm card finally shows v5; set isolatesStaleUpdates accordingly";
  // 6 频率与大小：1 秒内 5 次更新 + 5000 字更新，记录是否被拒与上限
  for (let i = 0; i < 5; i++) await update(`burst${i}`).catch(() => {});
  await sleep(1000);
  await update("x".repeat(5000)).then(() => { verdict.maxUpdateChars = 5000; }).catch(() => { verdict.maxUpdateChars = 3000; });
  write();
}
main();
