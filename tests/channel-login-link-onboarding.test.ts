import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChannelTaskCoordinator, CONSOLE_ORIGIN_MISSING_TEXT, LOGIN_LINK_GROUP_TEXT, LOGIN_LINK_RATE_LIMITED_TEXT, parseLoginCommand, type ChannelTaskCoordinatorPorts,
} from "../src/accounts/personal-tools/channel-coordinator.ts";
import { ChannelTaskLedger, PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PersonalTraceStore } from "../src/trace/trace-store.ts";
import { Database } from "bun:sqlite";
import { AccountError, AccountStore, ACCOUNT_SCHEMA } from "../src/accounts/store.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const USER = PLATFORM_OWNER_ACCOUNT_ID;
const ORIGIN = "https://voxloom.example";

function fixture(opts: { origin?: boolean; waitingProvider?: string | null; status?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "channel-login-link-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const clock = { t: 5_000_000 };
  const ledger = ChannelTaskLedger.open(root, { now: () => clock.t }); cleanup.push(() => ledger.close());
  const issued: Array<{ userId: string; purpose: string; identity: unknown }> = [];
  const state = { admitted: 0, status: opts.status ?? "waiting_for_account", needs: opts.waitingProvider === undefined ? "a1" : opts.waitingProvider, connected: false, resumed: 0, rateLimited: false,
    steps: [] as string[], cancelled: [] as string[], keys: [] as string[], texts: [] as string[], afterAdmit: "running" };
  let n = 0;
  const ports = {
    ledger, owner: "coordinator-a", now: () => clock.t,
    resolveSender: () => ({ userId: USER }), admission: () => ({ allowed: true as const }),
    loadAgent: () => ({ enabled: true, kind: "local", workspaceDirectories: [], revision: 1, displayName: "Helper" }) as never,
    policyFor: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }),
    ...(opts.origin === false ? {} : { consoleOrigin: ORIGIN }),
    issueLoginLink: (userId: string, purpose: string, identity: unknown) => {
      if (state.rateLimited) throw new AccountError("LINK_RATE_LIMITED");
      issued.push({ userId, purpose, identity });
      return { url: `${ORIGIN}/login/link/TOKEN${++n}${"x".repeat(30)}` };
    },
    needsConnection: () => state.needs,
    providerConnected: () => state.connected,
    resumeConnected: async () => { state.resumed++; state.status = "running"; return true; },
    tasks: {
      admitChannelTask: async (_user: string, task: { idempotencyKey: string; input: string }) => {
        state.admitted++; state.keys.push(task.idempotencyKey); state.texts.push(task.input);
        if (state.admitted > 1) { state.status = state.afterAdmit; state.needs = null; }
        return { request: { requestId: `11111111-2222-4333-8444-5555555555${String(state.admitted).padStart(2, "0")}` } };
      },
      channelTaskOutcome: async () => ({ status: state.status, reason: null, question: null, resultText: null, usedPersonalData: false, finishedFinal: null, child: null }),
      recordChannelStep: (_u: string, _t: string, step: { kind: string }) => { state.steps.push(step.kind); },
      replyChannelTask: async () => {}, cancelTask: async (_u: string, id: string) => { state.cancelled.push(id); },
    },
  } as unknown as ChannelTaskCoordinatorPorts;
  const input: SubmitIntakeInput = { provider: "dingtalk", hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, connectionId: "bot-a", installationId: "installation-a",
    conversationId: "dm-a", conversationKind: "direct", messageId: "message-0", agentOwnerId: PLATFORM_OWNER_ACCOUNT_ID, agentId: "agent-a",
    agentRevision: 1, text: "登录", ingressRobotCode: "robot-a", sender: { clientId: "app-a", corpId: "corp-a", subjectKind: "staff", subjectId: "staff-a", displayName: "Ada" } };
  let m = 0;
  const submit = (text: string, over: Partial<SubmitIntakeInput> = {}) => ledger.submitIntake({ ...input, text, messageId: `message-${++m}`, ...over }).intakeId;
  const group = { conversationKind: "group", conversationId: "group-a" } as const;
  const coordinator = () => new ChannelTaskCoordinator(ports);
  const claim = () => ledger.claimDeliveries("serve", { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, limit: 100 });
  // Deliveries with their bodies. Only the lowest outstanding delivery of a conversation intake is handed out, so settle each and claim again.
  const seen = new Map<string, { dedupeKey: string; kind: string; targetKind: string; audience: string; text: string; intakeId: string }>();
  const bodies = (intakeId: string) => {
    for (let more = true; more;) {
      const batch = claim(); more = batch.length > 0;
      for (const d of batch) { seen.set(d.deliveryId, { dedupeKey: d.dedupeKey, kind: d.kind, targetKind: d.targetKind, audience: d.audience, text: d.text, intakeId: d.intakeId }); ledger.settleDelivery("serve", d.deliveryId, { status: "sent" }); }
    }
    return [...seen.values()].filter(d => d.intakeId === intakeId);
  };
  const events = (id: string) => {
    try { return new PersonalTraceStore(ledger.root, { readonly: true }).readFrom({ ownerKind: "installation", ownerId: "installation-a", fileId: ledger.getIntake(id)!.correlationId }).steps; }
    catch { return []; }
  };
  return { clock, ledger, ports, state, issued, submit, group, coordinator, claim, bodies, events };
}
const URL_RE = /https:\/\/voxloom\.example\/login\/link\/TOKEN\d+x{30}/u;

describe("R4 scene E: 登录 / 打开管理台", () => {
  for (const text of ["登录", "打开管理台", " 登录。", "登录！", "打开管理台 ", "登　录"]) {
    test(`「${text}」 in a direct chat yields one private card with the exact text and a valid URL`, async () => {
      const f = fixture(); const id = f.submit(text); await f.coordinator().tick();
      expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "command", reason: "login_link", userId: USER, requestId: null });
      expect(f.state.admitted).toBe(0);
      const sent = f.claim();
      expect(sent).toHaveLength(1);
      const url = URL_RE.exec(sent[0]!.text)![0];
      expect(sent[0]!.text).toBe(`这是你的管理台登录链接（10 分钟内有效，只能用一次，请勿转发）：${url}\n如需长期用密码登录，可在管理台「我的账号」里设置密码。`);
      expect(sent[0]).toMatchObject({ dedupeKey: "login_link", kind: "notice", targetKind: "direct", audience: "initiator", recipient: { subjectKind: "staff", subjectId: "staff-a" } });
      expect(new URL(url).pathname.startsWith("/login/link/")).toBe(true);
      expect(f.issued).toEqual([{ userId: USER, purpose: "login", identity: { clientId: "app-a", corpId: "corp-a", subjectId: "staff-a" } }]);
    });
  }

  test("onboarding.link_issued carries purpose and delivery id and never the URL", async () => {
    const f = fixture(); const id = f.submit("登录"); await f.coordinator().tick();
    const delivery = f.ledger.listDeliveries({ intakeId: id }).find(d => d.dedupeKey === "login_link")!;
    const steps = f.events(id).filter(s => s.kind === "onboarding.link_issued");
    expect(steps).toHaveLength(1);
    expect(steps[0]!.detail).toEqual({ purpose: "login", delivery_id: delivery.deliveryId });
    expect(JSON.stringify(f.events(id))).not.toContain("TOKEN");
  });

  test("not a command: an extra word or a longer sentence goes down the task path", async () => {
    const f = fixture({ waitingProvider: null, status: "completed" }); f.state.afterAdmit = "completed";
    for (const text of ["帮我登录一下", "登录 a1", "请打开管理台"]) f.submit(text);
    await f.coordinator().tick();
    expect(f.state.admitted).toBe(3);
    expect(f.issued).toEqual([]);
  });

  test("inside the 30-second cooldown the person is told to wait and no second link exists", async () => {
    const f = fixture(); f.state.rateLimited = true; const id = f.submit("登录"); await f.coordinator().tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "command", reason: "login_link_rate_limited" });
    expect(f.claim().map(d => d.text)).toEqual([LOGIN_LINK_RATE_LIMITED_TEXT]);
  });

  test("a group message gets only the redirect line, with no link issued", async () => {
    const f = fixture(); const id = f.submit("登录", f.group); await f.coordinator().tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "command", reason: "login_link_group" });
    const sent = f.claim();
    expect(sent.map(d => ({ text: d.text, target: d.targetKind }))).toEqual([{ text: "请私聊我（点我的头像）发送这条指令。", target: "conversation" }]);
    expect(LOGIN_LINK_GROUP_TEXT).toBe("请私聊我（点我的头像）发送这条指令。");
    expect(f.issued).toEqual([]);
  });

  test("without a configured Console origin the reply says so and no link is issued", async () => {
    const f = fixture({ origin: false }); const id = f.submit("登录"); await f.coordinator().tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "command", reason: "login_link_no_origin" });
    expect(f.claim().map(d => d.text)).toEqual(["管理员尚未配置管理台地址。"]);
    expect(CONSOLE_ORIGIN_MISSING_TEXT).toBe("管理员尚未配置管理台地址。");
    expect(f.issued).toEqual([]);
  });

  test("an unbound sender is never offered a link (the registration path runs instead)", async () => {
    const f = fixture(); (f.ports as { resolveSender: unknown }).resolveSender = () => null;
    const id = f.submit("登录"); await f.coordinator().tick();
    expect(f.ledger.getIntake(id)!.outcome).not.toBe("command");
    expect(f.issued).toEqual([]);
  });

  test("an open (non-staff) sender gets no link", async () => {
    const f = fixture(); const id = f.submit("登录", { sender: { clientId: "app-a", corpId: "", subjectKind: "open", subjectId: "open-a", displayName: "X" } });
    await f.coordinator().tick();
    expect(f.ledger.getIntake(id)!.outcome).not.toBe("command");
    expect(f.issued).toEqual([]);
  });
});

describe("R4 scene D command and 关联已有帐号", () => {
  test("「连接 a1」 / 「连接 GitHub」 / 「连接 DWS」 each yield one card with the provider and a connect purpose", async () => {
    const f = fixture();
    const ids = [f.submit("连接 a1"), f.submit("连接 GitHub"), f.submit("连接dws。"), f.submit("连接 GITHUB")];
    await f.coordinator().tick();
    expect(f.issued.map(i => i.purpose)).toEqual(["connect:a1", "connect:github", "connect:dws", "connect:github"]);
    const texts = ids.map(id => f.bodies(id)[0]!.text);
    const labels = ["a1", "GitHub", "DWS", "GitHub"];
    texts.forEach((text, i) => {
      const url = URL_RE.exec(text)![0];
      expect(text).toBe(`点下面的链接，在浏览器里登录一次即可连接你的 ${labels[i]} 帐号（10 分钟内有效）：${url}`);
    });
    expect(f.events(ids[0]!).find(s => s.kind === "onboarding.link_issued")!.detail).toMatchObject({ purpose: "connect:a1" });
  });

  test("an unknown provider is not a command", async () => {
    const f = fixture({ waitingProvider: null, status: "running" }); f.submit("连接 slack"); await f.coordinator().tick();
    expect(f.issued).toEqual([]); expect(f.state.admitted).toBe(1);
  });

  test("「关联已有帐号」 yields the link_existing card", async () => {
    const f = fixture(); const id = f.submit("关联已有帐号"); await f.coordinator().tick();
    const text = f.bodies(id)[0]!.text;
    expect(text).toBe(`如果你已有用密码注册的 VoxLoom 帐号，点此链接（10 分钟内有效）用密码登录一次，就会把当前钉钉身份关联到那个帐号：${URL_RE.exec(text)![0]}`);
    expect(f.issued.map(i => i.purpose)).toEqual(["link_existing"]);
  });

  test("group 「连接 a1」 gets the redirect line and no link", async () => {
    const f = fixture(); f.submit("连接 a1", f.group); await f.coordinator().tick();
    expect(f.claim().map(d => d.text)).toEqual([LOGIN_LINK_GROUP_TEXT]); expect(f.issued).toEqual([]);
  });

  test("parseLoginCommand tolerates width and punctuation only", () => {
    expect(parseLoginCommand("ＬＯＧ")).toBeNull();
    expect(parseLoginCommand("连接 ａ１")?.purpose).toBe("connect:a1");
    expect(parseLoginCommand("　打开管理台！！")?.purpose).toBe("login");
    expect(parseLoginCommand("关联已有账号")?.purpose).toBe("link_existing");
    expect(parseLoginCommand("登录吧")).toBeNull();
  });
});

describe("R4 scene D automatic prompt", () => {
  const taskDeliveries = (f: ReturnType<typeof fixture>, id: string) => f.bodies(id);

  test("a task waiting for an unconnected account DMs the connect card once and replaces the Console pointer", async () => {
    const f = fixture(); const id = f.submit("帮我查一下 a1 工作项"); const c = f.coordinator();
    await c.tick(); await c.tick(); await c.tick();
    const deliveries = taskDeliveries(f, id);
    const card = deliveries.find(d => d.dedupeKey === "connect:a1")!;
    const url = URL_RE.exec(card.text)![0];
    expect(card.text).toBe(`这一步需要用你的 a1 帐号。点链接在浏览器里登录一次即可连接（10 分钟内有效）：${url}\n连接后我会接着做。`);
    expect(card).toMatchObject({ kind: "account_needed", targetKind: "direct", audience: "initiator" });
    expect(deliveries.filter(d => d.kind === "account_needed")).toHaveLength(1);
    expect(deliveries.some(d => d.text.includes("请在 Console 完成连接"))).toBe(false);
    expect(f.issued).toEqual([{ userId: USER, purpose: "connect:a1", identity: { clientId: "app-a", corpId: "corp-a", subjectId: "staff-a" } }]);
    const prompted = f.events(id).filter(s => s.kind === "onboarding.connect_prompted");
    expect(prompted.map(s => s.detail)).toEqual([{ provider: "a1", intake_id: id }]);
    expect(JSON.stringify(f.events(id))).not.toContain("TOKEN");
  });

  test("the same task resumes once the account is connected (no second task, no duplicate prompt)", async () => {
    const f = fixture(); f.submit("帮我查一下 a1 工作项"); const c = f.coordinator();
    await c.tick(); await c.tick();
    expect(f.state.resumed).toBe(0);
    f.state.connected = true; await c.tick();
    expect(f.state.resumed).toBe(1);
    expect(f.state.admitted).toBe(1);
    expect(f.state.steps).toContain("channel.connect_resumed");
    await c.tick(); expect(f.state.resumed).toBe(1);
  });

  test("from a group the card still goes to the initiator privately and the group sees one receipt line", async () => {
    const f = fixture(); const id = f.submit("帮我查一下", f.group); const c = f.coordinator();
    await c.tick(); await c.tick();
    const deliveries = taskDeliveries(f, id);
    expect(deliveries.find(d => d.dedupeKey === "connect:a1")).toMatchObject({ targetKind: "direct", audience: "initiator" });
    const receipt = deliveries.filter(d => d.kind === "account_needed" && d.targetKind === "conversation");
    expect(receipt).toHaveLength(1);
    expect(receipt[0]!.text).toContain("@Ada"); expect(receipt[0]!.text).toContain("a1"); expect(receipt[0]!.text).not.toContain("/login/link/");
  });

  test("when the missing provider cannot be identified the old Console pointer is kept", async () => {
    const f = fixture({ waitingProvider: null }); const id = f.submit("帮我查一下"); const c = f.coordinator();
    await c.tick(); await c.tick();
    const deliveries = taskDeliveries(f, id);
    expect(deliveries.some(d => d.dedupeKey === "connect:a1")).toBe(false);
    expect(deliveries.some(d => d.kind === "account_needed" && d.text.includes("Console"))).toBe(true);
    expect(f.issued).toEqual([]);
  });

  test("inside the link cooldown the old pointer is the fallback and the failure is not retried every tick", async () => {
    const f = fixture(); f.state.rateLimited = true; const id = f.submit("帮我查一下"); const c = f.coordinator();
    await c.tick(); await c.tick(); await c.tick();
    expect(taskDeliveries(f, id).some(d => d.dedupeKey === "connect:a1")).toBe(false);
    expect(taskDeliveries(f, id).filter(d => d.kind === "account_needed")).toHaveLength(1);
  });
});

describe("R4 scene D: a run denied for a provider that was never connected", () => {
  const denied = (over: { status?: string } = {}) => fixture({ status: over.status ?? "running" });

  test("the request is parked again as unconnected:<provider>, the card goes to the DM, the run is cancelled and nothing else is sent", async () => {
    const f = denied(); const id = f.submit("帮我查一下 a1 工作项"); const c = f.coordinator();
    await c.tick(); await c.tick();
    expect(f.state.cancelled).toHaveLength(1);
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", parkReason: "unconnected:a1", userId: null, requestId: null, expiresAt: f.clock.t + 30 * 60_000 });
    const sent = f.bodies(id);
    expect(sent).toHaveLength(1);
    const url = URL_RE.exec(sent[0]!.text)![0];
    expect(sent[0]).toMatchObject({ dedupeKey: "onboarding:private", kind: "account_needed", targetKind: "direct", audience: "initiator",
      text: `这一步需要用你的 a1 帐号。点链接在浏览器里登录一次即可连接（10 分钟内有效）：${url}\n连接后我会接着做。` });
    expect(f.issued).toEqual([{ userId: USER, purpose: "connect:a1", identity: { clientId: "app-a", corpId: "corp-a", subjectId: "staff-a" } }]);
    const kinds = f.events(id).map(s => s.kind);
    expect(kinds).toContain("onboarding.connect_prompted"); expect(kinds).toContain("onboarding.parked");
    expect(f.events(id).find(s => s.kind === "onboarding.connect_prompted")!.detail).toEqual({ provider: "a1", intake_id: id });
    expect(f.events(id).find(s => s.kind === "onboarding.parked")!.detail).toMatchObject({ reason: "unconnected:a1", intake_id: id });
    expect(JSON.stringify(f.events(id))).not.toContain("TOKEN");
    await c.tick(); await c.tick(); expect(f.issued).toHaveLength(1); expect(f.bodies(id)).toHaveLength(1);
  });

  test("it stays parked until providerConnected is true, then re-runs as a new task with the same text", async () => {
    const f = denied(); const id = f.submit("帮我查一下 a1 工作项"); const c = f.coordinator();
    await c.tick(); await c.tick();
    f.clock.t += 5 * 60_000; await c.tick(); await c.tick();
    expect(f.state.admitted).toBe(1);
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding" });
    f.state.connected = true; await c.tick();
    expect(f.state.admitted).toBe(2);
    expect(f.state.texts).toEqual(["帮我查一下 a1 工作项", "帮我查一下 a1 工作项"]);
    expect(new Set(f.state.keys).size).toBe(2);
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task", resumeCount: 1 });
    expect(f.events(id).some(s => s.kind === "onboarding.resumed")).toBe(true);
    expect(f.state.steps).toContain("channel.binding_claimed");
  });

  test("a request that is never completed expires after 30 minutes with the usual notice", async () => {
    const f = denied(); const id = f.submit("帮我查一下"); const c = f.coordinator();
    await c.tick(); await c.tick();
    f.clock.t += 31 * 60_000; await c.tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "rejected", reason: "binding_expired" });
    expect(f.events(id).some(s => s.kind === "onboarding.expired")).toBe(true);
  });

  test("from a group the card goes to the initiator privately and the group gets the parked-request receipt, no result", async () => {
    const f = denied(); const id = f.submit("帮我查一下", f.group); const c = f.coordinator();
    await c.tick(); await c.tick();
    const first = f.bodies(id);
    const accepted = first.filter(d => d.dedupeKey.startsWith("group:accepted:"));
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ kind: "notice", targetKind: "conversation", audience: "conversation" });
    expect(accepted[0]!.text).toContain("已接收");
    expect(accepted[0]!.text).not.toMatch(/TOKEN|工作项|login/);
    expect(first.filter(d => !d.dedupeKey.startsWith("group:accepted:")).map(d => ({ key: d.dedupeKey, target: d.targetKind })))
      .toEqual([{ key: "onboarding:private", target: "direct" }]);
    await c.tick();
    const all = f.bodies(id);
    const receipt = all.find(d => d.dedupeKey === "onboarding:receipt")!;
    expect(receipt).toMatchObject({ targetKind: "conversation", text: "@Ada 这件事需要用你自己的身份来做。我已经私聊你了，请在私聊里完成后我会继续处理这条请求（30 分钟内有效）。" });
    expect(all.some(d => d.kind === "result" || d.kind === "failure")).toBe(false);
    expect(all.some(d => d.text.includes("/login/link/") && d.targetKind === "conversation")).toBe(false);
  });

  test("without retained text (watched after a restart) the generic behaviour applies and nothing is parked", async () => {
    const f = denied(); f.state.needs = null; const id = f.submit("帮我查一下"); const c = f.coordinator();
    await c.tick();
    f.state.needs = "a1";
    // a new coordinator instance rebuilds its watches from the ledger and no longer holds the text
    const restarted = f.coordinator(); await restarted.tick(); await restarted.tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task" });
    expect(f.issued.length).toBeLessThanOrEqual(1);
  });

  test("a task that completes without any missing provider is untouched", async () => {
    const f = fixture({ status: "completed", waitingProvider: null }); const id = f.submit("hi"); const c = f.coordinator();
    await c.tick(); await c.tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task" });
    expect(f.state.cancelled).toEqual([]);
  });
});

describe("R4 parked intakes that wait for a work account", () => {
  test("an unconnected:<provider> row resumes only when providerConnected flips", async () => {
    const f = fixture({ waitingProvider: null }); f.state.status = "running";
    const id = f.submit("帮我查一下");
    const row = f.ledger.claimIntake("coordinator-a", { limit: 1, staleAfterMs: 60_000 })[0]!;
    f.ledger.settleIntakeWithDeliveries("coordinator-a", row.intakeId, { outcome: "pending_binding", expiresAt: f.clock.t + 30 * 60_000, parkReason: "unconnected:a1" }, []);
    const c = f.coordinator();
    await c.tick(); await c.tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", parkReason: "unconnected:a1" });
    expect(f.state.admitted).toBe(0);
    f.state.connected = true; await c.tick();
    expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "task" });
    expect(f.state.admitted).toBe(1);
    expect(f.events(id).some(s => s.kind === "onboarding.resumed")).toBe(true);
  });
});

describe("R4 notifyIdentity (replayed link warning)", () => {
  test("queues one private DM on the person's newest intake, once per key", async () => {
    const f = fixture(); const id = f.submit("hello"); const c = f.coordinator();
    const identity = { clientId: "app-a", corpId: "corp-a", subjectId: "staff-a" };
    expect(c.notifyIdentity(identity, "login_link_replayed:L1", "有人尝试重复使用你的管理台登录链接，如果不是你本人操作，请联系管理员。")).toBe(true);
    expect(c.notifyIdentity(identity, "login_link_replayed:L1", "有人尝试重复使用你的管理台登录链接，如果不是你本人操作，请联系管理员。")).toBe(true);
    const dms = f.bodies(id).filter(d => d.dedupeKey === "login_link_replayed:L1");
    expect(dms).toHaveLength(1);
    expect(dms[0]).toMatchObject({ targetKind: "direct", audience: "initiator", kind: "notice", text: "有人尝试重复使用你的管理台登录链接，如果不是你本人操作，请联系管理员。" });
    expect(c.notifyIdentity({ ...identity, subjectId: "nobody" }, "k", "x")).toBe(false);
  });
});

describe("R4 end to end with the real account store", () => {
  test("a first DM 「登录」 auto-provisions the account, yields a link that works once, and a second use DMs a warning", async () => {
    const { Registry } = await import("../src/storage/registry.ts");
    const { AccountHttp } = await import("../src/accounts/http.ts");
    const { LoginLinkHttp, LOGIN_LINK_REPLAY_DM } = await import("../src/accounts/login-link-http.ts");
    const f = fixture(); f.clock.t = Date.now();
    const registry = Registry.open(join(mkdtempSync(join(tmpdir(), "login-link-registry-")), "registry.sqlite")); cleanup.push(() => registry.close());
    const accounts = registry.accounts();
    const ports = f.ports as unknown as { resolveSender: unknown; provisionDingTalkAccount: unknown; issueLoginLink: unknown };
    ports.resolveSender = (sender: { clientId: string; corpId: string; subjectKind: "staff" | "open"; subjectId: string }) => {
      const user = accounts.dingtalkBindings().resolve(sender); return user === null ? null : { userId: user.userId };
    };
    ports.provisionDingTalkAccount = (identity: Parameters<typeof accounts.registerFromDingTalk>[0]) => {
      const result = accounts.registerFromDingTalk(identity, f.clock.t);
      return "user" in result ? { userId: result.user.userId, outcome: result.outcome } : { refused: result.reason };
    };
    ports.issueLoginLink = (userId: string, purpose: "login", identity: { clientId: string; corpId: string; subjectId: string }) =>
      ({ url: `${ORIGIN}/login/link/${accounts.issueLoginLink({ userId, purpose, identity, now: f.clock.t }).token}` });
    const coordinator = f.coordinator();
    const id = f.submit("登录"); await coordinator.tick();
    const cards = f.bodies(id);
    const card = cards.find(d => d.dedupeKey === "login_link")!;
    expect(cards.some(d => d.dedupeKey === "onboarding:welcome")).toBe(true);
    const url = new URL(/https:\/\/\S+/u.exec(card.text)![0]);
    expect(url.pathname).toMatch(/^\/login\/link\/[A-Za-z0-9_-]{43}$/u);
    // the landing, as the browser would hit it
    const replays: Array<{ userId: string; linkId: string; identity: { clientId: string; corpId: string; subjectId: string } }> = [];
    const http = new LoginLinkHttp({ store: accounts, auth: new AccountHttp(accounts, ORIGIN), onReplay: event => { replays.push(event); coordinator.notifyIdentity(event.identity, `login_link_replayed:${event.linkId}`, LOGIN_LINK_REPLAY_DM); } });
    const first = (await http.handle(new Request(url.href)))!;
    expect(first.status).toBe(302); expect(first.headers.get("location")).toBe("/?via=link#home");
    const second = (await http.handle(new Request(url.href)))!;
    expect(second.status).toBe(401);
    expect(replays).toHaveLength(1);
    const warn = f.bodies(id).find(d => d.dedupeKey.startsWith("login_link_replayed:"))!;
    expect(warn).toMatchObject({ text: "有人尝试重复使用你的管理台登录链接，如果不是你本人操作，请联系管理员。", targetKind: "direct", audience: "initiator" });
    expect(accounts.auditEvents().map(e => e.event)).toEqual(expect.arrayContaining(["account.auto_provisioned", "login_link.issued", "login_link.used", "login_link.replayed"]));
    // the link never reached any log-like store
    expect(JSON.stringify(accounts.auditEvents())).not.toContain(url.pathname.split("/").at(-1)!);
  });
});

// Regression: the same intake can legitimately own more than one task after connecting an account.
test("group repark admits a new request and keeps its watch after restart without duplicating receipts", async () => {
  const f = fixture({ status: "running" });
  const id = f.submit("查工作项", f.group);
  const c = f.coordinator();
  await c.tick();
  expect(f.ledger.getIntake(id)).toMatchObject({ outcome: "pending_binding", parkReason: "unconnected:a1" });
  const receipts = () => f.ledger.listDeliveries({ intakeId: id }).filter(d => d.dedupeKey.startsWith("group:accepted"));
  const first = receipts()[0]!;
  expect(first).toBeDefined();
  f.state.connected = true;
  await c.tick();
  expect(f.state.admitted).toBe(2);
  const requestId = f.ledger.getIntake(id)!.requestId!;
  expect(requestId).not.toBe(first.requestId);
  expect(receipts().map(d => d.requestId)).toEqual([first.requestId, requestId]);
  const restarted = f.coordinator();
  await restarted.tick();
  expect(receipts()).toHaveLength(2);
  f.state.status = "completed";
  await restarted.tick();
  expect(f.ledger.listDeliveries({ intakeId: id }).some(d => d.requestId === requestId && d.kind === "result")).toBe(true);
});

describe("first-contact account binding", () => {
  for (const group of [false, true]) test(`a newcomer's ordinary first ${group ? "group" : "direct"} message proactively includes a private binding link`, async () => {
    const f = fixture(); let bound = false;
    f.state.needs = null; f.state.status = "running";
    f.ports.resolveSender = () => bound ? { userId: USER } : null;
    f.ports.provisionDingTalkAccount = () => { bound = true; return { userId: USER, outcome: "created" }; };
    const c = f.coordinator();
    const id = f.submit("帮我看看这个任务", group ? f.group : {});
    await c.tick();
    const deliveries = f.bodies(id), welcome = deliveries.find(d => d.dedupeKey === "onboarding:welcome")!;
    expect(welcome).toBeDefined();
    expect(welcome).toMatchObject({ targetKind: "direct", audience: "initiator" });
    expect(welcome.text).toMatch(URL_RE);
    expect(f.issued.map(link => link.purpose)).toEqual(["link_existing"]);
    expect(f.state.admitted).toBe(1);
    expect(deliveries.filter(d => d.targetKind === "conversation").every(d => !URL_RE.test(d.text))).toBe(true);
    expect(deliveries.some(d => d.dedupeKey === "onboarding:binding-receipt")).toBe(false);
    expect(JSON.stringify(f.events(id))).not.toContain("TOKEN");
    const second = f.submit("继续", group ? f.group : {}); await c.tick();
    expect(f.bodies(second).some(d => d.dedupeKey === "onboarding:welcome")).toBe(false);
    expect(f.issued).toHaveLength(1);
  });
});

test("a first ordinary request with real link cooldowns can immediately connect its missing provider and resume", async () => {
  const f = fixture();
  const db = new Database(":memory:"); cleanup.push(() => db.close());
  db.exec(ACCOUNT_SCHEMA); const accounts = new AccountStore(db);
  f.ports.resolveSender = (sender) => {
    if (sender.subjectKind !== "staff" && sender.subjectKind !== "open") return null;
    const user = accounts.dingtalkBindings().resolve({ ...sender, subjectKind: sender.subjectKind }); return user === null ? null : { userId: user.userId };
  };
  f.ports.provisionDingTalkAccount = (identity) => {
    const result = accounts.registerFromDingTalk(identity, f.clock.t);
    return "user" in result ? { userId: result.user.userId, outcome: result.outcome } : { refused: result.reason };
  };
  f.ports.issueLoginLink = (userId, purpose, identity) => {
    f.issued.push({ userId, purpose, identity });
    return { url: `${ORIGIN}/login/link/${accounts.issueLoginLink({ userId, purpose, identity, now: f.clock.t }).token}` };
  };
  const id = f.submit("查一下我的 a1 工作项"), c = f.coordinator();
  await c.tick(); await c.tick();
  expect(f.bodies(id).find(d => d.dedupeKey === "connect:a1")).toBeDefined();
  expect(f.issued.map(link => link.purpose)).toEqual(["link_existing", "connect:a1"]);
  f.state.connected = true; await c.tick();
  expect(f.state.resumed).toBe(1);
});
