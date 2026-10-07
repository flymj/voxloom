import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalHttp, type PersonalRunEventsPort } from "../../src/accounts/personal-tools/http.ts";
import type { PersonalHttpService, PersonalTaskView } from "../../src/accounts/personal-tools/http-contract.ts";
import { PersonalControlError } from "../../src/accounts/personal-tools/control-validation.ts";
import { RunEventLog } from "../../src/accounts/personal-tools/run-events/log-store.ts";

const ORIGIN = "https://console.example";
const OWNER = "11111111-1111-4111-8111-111111111111";
const STRANGER = "22222222-2222-4222-8222-222222222222";
const TASK = "33333333-3333-4333-8333-333333333333";
const NO_LOG_TASK = "44444444-4444-4444-8444-44444444444a";
const ABSENT_TASK = "55555555-5555-4555-8555-555555555555";
const TERMINAL_TASK = "66666666-6666-4666-8666-666666666666";

export interface PersonalHttpFixture {
  log: RunEventLog;
  taskId: string;
  noLogTaskId: string;
  absentTaskId: string;
  terminalTaskId: string;
  userId: string;
  ownerToken: string;
  strangerToken: string;
  request(method: string, path: string, token: string, options?: { revoked?: boolean }): Promise<Response>;
  close(): Promise<void>;
}

/** Cookie-session PersonalHttp over a temporary RunEventLog; the release record is re-read on every request. */
export async function personalHttpFixture(): Promise<PersonalHttpFixture> {
  const root = mkdtempSync(join(tmpdir(), "personal-http-events-"));
  const log = new RunEventLog(root);
  const sessions = new Map<string, string>([["owner-session", OWNER], ["stranger-session", STRANGER]]);
  const released = new Map<string, boolean>();
  const unused = (): never => { throw new Error("unused service method"); };
  const service: PersonalHttpService = {
        channelPublishState: unused, publishChannelResult: unused,
    accounts: unused, authorize: unused, check: unused, revoke: unused, authSession: unused, callback: unused,
    cancelAuth: unused, createTask: unused, tasks: unused, taskSummary: unused,
    task: async (_userId, taskId) => {
      if (taskId === ABSENT_TASK) throw new PersonalControlError("NOT_FOUND");
      const status = taskId === TERMINAL_TASK ? "completed" : "running";
      return { request: { userId: OWNER, requestId: taskId }, status } as PersonalTaskView;
    },
    resumeTask: unused, replyTask: unused, decideApproval: unused, cancelTask: unused, trace: unused,
    channelPublishState: unused, publishChannelResult: unused,
  };
  const runEvents: PersonalRunEventsPort = { log, approvalActive: (taskId: string) => released.get(taskId) ?? true };
  const http = new PersonalHttp({
    origin: ORIGIN,
    auth: {
      user(request) {
        const match = /(?:^|; )voxloom_session=([^;]+)/.exec(request.headers.get("cookie") ?? "");
        const userId = match === null ? undefined : sessions.get(match[1]!);
        return userId === undefined ? null : { userId };
      },
    },
    service,
    runEvents,
  });
  return {
    log,
    taskId: TASK,
    noLogTaskId: NO_LOG_TASK,
    absentTaskId: ABSENT_TASK,
    terminalTaskId: TERMINAL_TASK,
    userId: OWNER,
    ownerToken: "owner-session",
    strangerToken: "stranger-session",
    request(method, path, token, options) {
      if (options?.revoked === true) released.set(TASK, false);
      const full = path.replace(/^\/tasks\//, "/api/auth/v1/personal-tasks/");
      const request = new Request(ORIGIN + full, { method, headers: { cookie: `voxloom_session=${token}` } });
      return http.handle(request).then(response => response ?? new Response(null, { status: 404 }));
    },
    async close() { rmSync(root, { recursive: true, force: true }); },
  };
}
