import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { qcaExecutorBinding } from "../src/app.ts";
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
