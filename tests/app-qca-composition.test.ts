import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { qcaDelegateProbe, qcaExecutorBinding } from "../src/app.ts";
import { QcaClient } from "../src/qca/qca-client.ts";
import { QcaTaskExecutor } from "../src/qca/qca-task-executor.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const ENDPOINT = "https://qca.example.internal/api/v1";
const PAT = "qca_pat_fixture_not_a_real_token";

const roots: string[] = [];
const managers: WorkspaceManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspaces(): WorkspaceManager {
  const root = mkdtempSync(join(tmpdir(), "voxloom-app-qca-"));
  roots.push(root);
  const manager = new WorkspaceManager(join(root, "workspaces"));
  managers.push(manager);
  return manager;
}

test("binds the qca executor only when the endpoint and the injected token are both present", () => {
  const manager = workspaces();

  expect(qcaExecutorBinding({ endpoint: "", token: PAT, workspaces: manager })).toEqual({});
  expect(qcaExecutorBinding({ endpoint: ENDPOINT, token: "", workspaces: manager })).toEqual({});
  expect(qcaExecutorBinding({ endpoint: ENDPOINT, token: "   ", workspaces: manager })).toEqual({});

  const bound = qcaExecutorBinding({ endpoint: ENDPOINT, token: PAT, workspaces: manager });
  expect(bound.qca?.identity).toBe("qca");
  expect(bound.qca?.executor).toBeInstanceOf(QcaTaskExecutor);
});

test("qcaDelegateProbe is undefined when the endpoint or token is missing", () => {
  expect(qcaDelegateProbe({ endpoint: "", token: PAT })).toBeUndefined();
  expect(qcaDelegateProbe({ endpoint: "https://qca.example", token: "" })).toBeUndefined();
  expect(qcaDelegateProbe({ endpoint: "https://qca.example", token: "   " })).toBeUndefined();
});

test("qcaDelegateProbe builds its client from the endpoint it is given", () => {
  // The guard is the only thing between a caller and FetchQcaHttpPort's
  // constructor, which rejects a non-https endpoint. So this throws only if
  // options.endpoint really reaches the port: a probe hardcoded to some other
  // endpoint would construct happily and pass every negative assertion above.
  //
  // The token has no equivalent observation. The guard already returns
  // undefined for a blank one, so the port's empty-token rejection is
  // unreachable from here, and nothing else exposes the value.
  expect(() => qcaDelegateProbe({ endpoint: "http://qca.example", token: PAT })).toThrow(
    "qca endpoint must be an https url",
  );
  expect(qcaDelegateProbe({ endpoint: ENDPOINT, token: PAT })).toBeInstanceOf(QcaClient);
});

const PARITY_CASES = [
  { endpoint: "", token: PAT },
  { endpoint: ENDPOINT, token: "" },
  { endpoint: ENDPOINT, token: "   " },
  { endpoint: ENDPOINT, token: PAT },
];

test.each(PARITY_CASES)(
  "qcaDelegateProbe agrees with qcaExecutorBinding for %j",
  (options) => {
    const manager = workspaces();
    const probe = qcaDelegateProbe(options);
    const bound = qcaExecutorBinding({ ...options, workspaces: manager });
    // A deployment that can run a remote turn must also be able to pin its
    // version. If the two guards diverge, the roster offers a delegation that
    // admission cannot honour — and a whitespace-only token is exactly the
    // case that diverges if one guard trims and the other does not.
    expect(probe === undefined).toBe(bound.qca === undefined);
  },
);
