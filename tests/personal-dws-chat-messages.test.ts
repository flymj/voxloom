import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { removeAccountTestRoot } from "./helpers/plugin-account.ts";
import { bootstrapBuiltinPlugins } from "../src/plugins/builtin-packages.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { listPersonalActions, preparePersonalAction } from "../src/accounts/personal-tools/actions.ts";
import { catalogAction } from "../src/accounts/personal-tools/control-validation.ts";
import { createPersonalCredentialDirs } from "../src/accounts/personal-tools/credential-dirs.ts";
import { createDwsProviderRuntime } from "../src/accounts/personal-tools/provider-runtime.ts";
import { DwsInflightRegistry } from "../src/accounts/personal-tools/dws-inflight.ts";
import { createDwsActionDriver } from "../src/accounts/personal-tools/dws-driver.ts";
import { defaultPersonalTaskPolicy, personalAdapterDefinition, personalInspectionCatalog, PRODUCTION_PERSONAL_ACTION_IDS } from "../src/accounts/personal-tools/runtime-catalog.ts";
import type { PersonalExecutionEvent } from "../src/accounts/personal-tools/action-driver.ts";

const ACTION_ID = "dws.chat.messages";
const ARGS = { group: "cidRoom==", start: "2026-11-20T00:00:00Z", end: "2026-11-20T01:00:00Z" } as const;

describe("dws.chat.messages catalog surface", () => {
  test("the descriptor is a read-only DWS action with an explicit group and time range", () => {
    const descriptor = listPersonalActions().find(a => a.actionId === ACTION_ID);
    expect(descriptor).toBeDefined();
    expect(descriptor).toMatchObject({ provider: "dws", effect: "read", requiredCapability: "dws" });
    expect(descriptor!.inputSchema.required).toEqual(["group", "start", "end"]);
    expect(catalogAction(ACTION_ID).approvalClass).toBe("admission");
  });
  test("prepare mirrors the proven chat +chat-messages ledger argv, read-only, bounded", () => {
    const prepared = preparePersonalAction(ACTION_ID, ARGS);
    expect(prepared.argv).toEqual(["chat", "+chat-messages", "--group", "cidRoom==", "--start", "2026-11-20T00:00:00Z", "--end", "2026-11-20T01:00:00Z",
      "--order", "asc", "--page-all", "--page-limit", "3", "--max-items", "300", "--format", "json"]);
    expect(prepared.effect).toBe("read");
    expect(prepared.normalizedArguments).toEqual({ end: ARGS.end, group: ARGS.group, limit: 300, start: ARGS.start });
    expect(prepared.argv).not.toContain("--yes");
    expect(preparePersonalAction(ACTION_ID, { ...ARGS, limit: 50 }).argv).toContain("--max-items");
    expect(preparePersonalAction(ACTION_ID, { ...ARGS, limit: 50 }).argv[prepared.argv.indexOf("--max-items") + 1]).toBe("50");
  });
  test("invalid ranges, groups and limits are refused before any execution", () => {
    for (const bad of [
      { ...ARGS, end: ARGS.start }, { ...ARGS, end: "2026-11-19T00:00:00Z" },
      { ...ARGS, start: "2026-11-20 00:00:00" }, { ...ARGS, group: "cid with space" },
      { ...ARGS, group: "" }, { ...ARGS, limit: 0 }, { ...ARGS, limit: 301 },
      { ...ARGS, extra: 1 }, { group: ARGS.group, start: ARGS.start },
    ]) expect(() => preparePersonalAction(ACTION_ID, bad)).toThrow();
  });
  test("the action is in the production subset, the inspection catalog and the default policy", () => {
    expect(PRODUCTION_PERSONAL_ACTION_IDS).toContain(ACTION_ID);
    expect(personalInspectionCatalog().actions.map(a => a.semantic.actionId)).toContain(ACTION_ID);
    expect(personalAdapterDefinition(ACTION_ID).probes.length).toBeGreaterThan(0);
    const policy = defaultPersonalTaskPolicy();
    expect(policy.actionIds).toContain(ACTION_ID as never);
    expect(policy.actionIds).toHaveLength(7);
  });
});

/** FAKE DWS transport, the same shell-script convention as tests/personal-dws-driver.test.ts. */
const USER = "11111111-1111-4111-8111-111111111111";
const identity = { subjectId: "user1", organizationId: "corp1", displayName: "Lin" };
const roots: string[] = [];
const stores: PersonalControlStore[] = [];
const runtimes: Array<{ shutdown(): Promise<void> }> = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.shutdown();
  for (const store of stores.splice(0)) store.close();
  for (const path of roots.splice(0)) removeAccountTestRoot(path);
});
function fakeScript(dir: string): string {
  return `#!/bin/sh
D="${dir}"
printf '%s\\n' "$*" >> "$D/argv.log"
case " $* " in *" --profile "*) ;; *) echo "no profile" >&2; exit 7 ;; esac
case "$1 $2" in
  "--profile "*) shift 2 ;;
esac
case "$1 $2" in
  "chat +chat-messages") echo '{"success":true,"result":{"contractVersion":"im.message-list.v1","count":1,"messages":[{"messageId":"m1","senderId":"s1","text":"hello"}]}}' ;;
  *) echo "unexpected" >&2; exit 9 ;;
esac
`;
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "personal-dws-chat-"))); roots.push(root);
  const fake = join(root, "fake"); mkdirSync(fake, { mode: 0o755 });
  const binary = join(fake, "dws"); writeFileSync(binary, fakeScript(fake)); chmodSync(binary, 0o755);
  const sha = createHash("sha256").update(fakeScript(fake)).digest("hex");
  const store = PersonalControlStore.open(root, { isUserEnabled: () => true }); stores.push(store);
  bootstrapBuiltinPlugins(store, { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha });
  store.installations().setInstalled(USER, "dws", { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
  const claim = store.claimProvider(USER, "dws", "auth");
  const attempt = randomUUID(); const candidate = store.beginCandidate(claim, attempt);
  store.activateCandidate(claim, attempt, candidate.generation, identity, [{ id: "dws", ready: true, reason: null }]);
  store.releaseClaim(claim);
  createPersonalCredentialDirs(root).ensureGenerationDir(USER, "dws", candidate.generation);
  const runtime = createDwsProviderRuntime({ platformRoot: root, store, env: { VOXLOOM_DWS_BINARY: binary, VOXLOOM_DWS_SHA256: sha } }); runtimes.push(runtime);
  const driver = createDwsActionDriver({ store, runtime, inflight: new DwsInflightRegistry() });
  const request = store.admitRequest(USER, { source: { provider: "web", connectionScope: "web", conversationId: "c", messageId: randomUUID() },
    agent: { ownerAccountId: USER, agentId: "agent", revision: 1 }, input: "read the group",
    policy: { revision: 1, catalogRevision: 1, actionIds: listPersonalActions().map(a => a.actionId) }, idempotencyKey: randomUUID() });
  const rc = store.reserveRuntimeStart(USER, request.requestId, store.readRequest(USER, request.requestId).revision);
  const connection = {};
  store.startReservedRuntime(rc, randomUUID);
  store.bindReservedRuntime(rc, connection, { runtimeRunId: "rt-a", executionRunId: "ex-a" });
  const assignment = store.assertRuntimeConnection(rc, connection).assignment;
  const argvLog = () => (existsSync(join(fake, "argv.log")) ? readFileSync(join(fake, "argv.log"), "utf8").split("\n").filter(Boolean) : []);
  const open = () => {
    const d = new Database(join(root, "control", "personal-tools.sqlite"), { readonly: true });
    try {
      return {
        intents: (d.query("SELECT count(*) AS n FROM personal_process_intents WHERE closed_at IS NULL").get() as { n: number }).n,
        claims: (d.query("SELECT count(*) AS n FROM personal_provider_claims WHERE released_at IS NULL").get() as { n: number }).n,
      };
    } finally { d.close(); }
  };
  const run = async (args: Record<string, unknown>) => {
    const action = { actionId: ACTION_ID, arguments: args };
    const operation = store.registerOperation(USER, request.requestId, assignment, { callId: `call-${randomUUID()}`, actionId: ACTION_ID as never, arguments: args });
    const authoritative = store.authoritativeOperation(USER, request.requestId, operation.operationId);
    const events: PersonalExecutionEvent[] = [];
    for await (const event of driver.execute({ userId: USER, requestId: request.requestId, operation: authoritative, action: action as never, signal: new AbortController().signal })) events.push(event);
    return { events, operation };
  };
  return { run, argvLog, open };
}

describe("dws.chat.messages through the DWS driver (fake transport)", () => {
  test("a group read completes without a per-call approval, with --profile and never --yes", async () => {
    const f = fixture();
    const { events, operation } = await f.run({ ...ARGS, limit: 50 });
    expect(operation.approvalClass).toBe("admission");
    expect(events[events.length - 1]).toEqual({ kind: "completed", payload: { result: { success: true, result: { contractVersion: "im.message-list.v1", count: 1, messages: [{ messageId: "m1", senderId: "s1", text: "hello" }] } } } });
    const argv = f.argvLog();
    expect(argv).toHaveLength(1);
    expect(argv[0]).toBe("--profile corp1:user1 chat +chat-messages --group cidRoom== --start 2026-11-20T00:00:00Z --end 2026-11-20T01:00:00Z --order asc --page-all --page-limit 3 --max-items 50 --format json");
    expect(argv[0]).not.toContain("--yes");
    expect(f.open()).toEqual({ intents: 0, claims: 0 });
  });
});