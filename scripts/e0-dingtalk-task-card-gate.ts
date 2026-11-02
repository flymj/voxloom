import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { DingTalkOpenApi } from "../src/channels/dingtalk/openapi.ts";
import { fetchDingTalkAccessToken } from "../src/channels/dingtalk/ipv4-transport.ts";
import { parseTaskCardVerdict, type TaskCardVerdict } from "../src/accounts/personal-tools/run-events/e0-verdict.ts";
const OUT = process.env.VOXLOOM_E0_OUT ?? "docs/superpowers/handoffs/2026-10-06/e0-dingtalk-task-card-verdict.json";
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim() ?? "";
  if (value === "") throw new Error(`required environment variable ${name} is missing`);
  return value;
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
/** Realistic mixed prose: DingTalk may count characters or bytes, so neither pure ASCII nor pure CJK is representative. */
const FILLER = "本轮探针用于确认钉钉卡片正文单次更新的长度上限。中文与英文 mixed content 0123456789 ";
function padding(length: number): string {
  return FILLER.repeat(Math.ceil(length / FILLER.length)).slice(0, length);
}
async function main() {
  const connectionId = process.env.VOXLOOM_E0_CONNECTION ?? "";
  const templateId = process.env.VOXLOOM_E0_TEMPLATE ?? null;
  const userId = process.env.VOXLOOM_E0_USER ?? "";
  // A size probe rewrites maxUpdateChars only: an existing verdict's structured-progress
  // decision came from the template itself and must survive the rewrite.
  const existing = existsSync(OUT) ? parseTaskCardVerdict(JSON.parse(readFileSync(OUT, "utf8"))) : null;
  const verdict: TaskCardVerdict = { ...(existing?.structuredProgress === undefined ? {} : { structuredProgress: existing.structuredProgress }), verifiedAt: Date.now(), connectionId, templateId, createIdempotent: false, resumeUpdateByStreamId: false, terminalRetryOk: false, isolatesStaleUpdates: false, maxUpdateChars: 3000, minUpdateIntervalMs: 1000, notes: "" };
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
  const update = (content: string, final = false, operationId = randomUUID()) => api.updateStream({ accessToken, streamId: s1, operationId, contentKey: "content", content, full: true, final, error: false });
  // 1 创建幂等：同 streamId 连创两次，渠道侧应只有一张卡
  verdict.createIdempotent = await create().then(() => create()).then(() => true).catch(() => false);
  // 2 快照替换
  await update("v1"); await update("v2");
  // 3 重启续更：新实例仅凭 streamId 续更
  const revived = new DingTalkOpenApi();
  verdict.resumeUpdateByStreamId = await revived.updateStream({ accessToken, streamId: s1, operationId: randomUUID(), contentKey: "content", content: "v3", full: true, final: false, error: false }).then(() => true).catch(() => false);
  // Retrying a terminal send uses the same valid UUID and the same content.
  const terminalOperationId = randomUUID();
  await sleep(1000);
  verdict.terminalRetryOk = await update("done", true, terminalOperationId)
    .then(() => update("done", true, terminalOperationId)).then(() => true).catch(() => false);
  // Never issue mutable progress writes after finalization. This probe does not prove stale-write isolation.
  verdict.isolatesStaleUpdates = false;
  // 4 正文长度上限：每个尺寸用一张独立卡片，避免一次永久拒绝污染后续探针。
  const probeSize = async (length: number): Promise<{ ok: boolean; detail: string }> => {
    const streamId = `e0-size-${length}-${randomUUID()}`;
    const created = await api.createStream({ accessToken, robotCode, conversationId: "", conversationKind: "direct", senderId: userId, streamId, templateId, contentKey: "content", content: `上限探针 ${length}`, title: "上限探针", feedbackEnabled: false })
      .then(() => null).catch((error: unknown) => errorText(error));
    if (created !== null) return { ok: false, detail: `create: ${created}` };
    const settle = (text: string) => api.updateStream({ accessToken, streamId, operationId: randomUUID(), contentKey: "content", content: text, full: true, final: true, error: false }).catch(() => {});
    const rejected = await api.updateStream({ accessToken, streamId, operationId: randomUUID(), contentKey: "content", content: padding(length), full: true, final: false, error: false })
      .then(() => null).catch((error: unknown) => errorText(error));
    if (rejected !== null) { await settle(`上限探针：${length} 字符被拒绝`); return { ok: false, detail: rejected }; }
    await settle(`上限探针：${length} 字符已被接受`);
    return { ok: true, detail: "accepted" };
  };
  const measure = async (): Promise<number> => {
    const maximum = Number(process.env.VOXLOOM_E0_SIZE_MAX ?? "32768");
    const minimum = Number(process.env.VOXLOOM_E0_SIZE_MIN ?? "2000");
    const budget = Number(process.env.VOXLOOM_E0_SIZE_PROBES ?? "6");
    if (!Number.isSafeInteger(maximum) || maximum <= 0) return 0;
    let probes = 0;
    const attempt = async (size: number) => {
      if (probes >= budget) return null;
      probes += 1;
      const outcome = await probeSize(size);
      console.log(`size ${size}: ${outcome.ok ? "accepted" : `rejected (${outcome.detail})`}`);
      return outcome.ok;
    };
    const top = await attempt(maximum);
    if (top === null || top) return top === true ? maximum : 0;
    let low = Number.isSafeInteger(minimum) && minimum > 0 ? minimum : 1;
    let high = maximum;
    if (await attempt(low) !== true) return 0;
    let accepted = low;
    while (high - low > 1 && probes < budget) {
      const middle = Math.floor((low + high) / 2);
      const ok = await attempt(middle);
      if (ok === null) break;
      if (ok) { accepted = middle; low = middle; } else high = middle;
    }
    return accepted;
  };
  const measured = await measure();
  verdict.maxUpdateChars = measured > 0 ? measured : 3000;
  verdict.notes = measured > 0
    ? `Create, resumed update and same-operation terminal retry checked; one streaming body update accepted ${measured} chars of mixed prose (${templateId}); stale-write isolation not verified.`
    : "Create, resumed update and same-operation terminal retry checked; size ceiling probe did not pass, kept the conservative 3000-char budget; stale-write isolation not verified.";
  write();
}
main();
