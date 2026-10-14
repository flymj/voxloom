import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionManager } from "@aerie/agent-core";
import {
  previewLegacySessionDefaults,
  releaseLegacySessionDefaults,
} from "../src/config/platform-session-release.ts";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
test("explicit release clears only legacy or missing defaults and preserves session history fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "platform-session-release-"));
  roots.push(root);
  mkdirSync(join(root, "runtime"));
  writeFileSync(
    join(root, "runtime/runtime-models.json"),
    JSON.stringify({
      providers: { AMD: {}, genius: {} },
      catalog: {
        old: { provider: "AMD", model: "old" },
        keep: { provider: "genius", model: "keep" },
      },
    }),
  );
  let store = new sessionManager.SqliteCodingSessionStore(
    join(root, "runtime/coding"),
  );
  const old = store.createSession({
      owner: "host",
      repositoryId: "repo",
      approvalMode: "default",
      defaultModelId: "old",
      title: "Keep history title",
    }),
    keep = store.createSession({
      owner: "host",
      repositoryId: "repo",
      approvalMode: "default",
      defaultModelId: "keep",
    }),
    missing = store.createSession({
      owner: "host",
      repositoryId: "repo",
      approvalMode: "default",
      defaultModelId: "missing",
    });
  store.close();
  const plan = await previewLegacySessionDefaults(root);
  expect(plan.sessions.map((s) => s.sessionId).sort()).toEqual(
    [old.session_id, missing.session_id].sort(),
  );
  expect((await releaseLegacySessionDefaults(root, plan.digest)).released).toBe(
    2,
  );
  store = new sessionManager.SqliteCodingSessionStore(
    join(root, "runtime/coding"),
  );
  expect(store.getSession(old.session_id)?.default_model_id).toBe("");
  expect(store.getSession(old.session_id)?.title).toBe("Keep history title");
  expect(store.getSession(keep.session_id)?.default_model_id).toBe("keep");
  store.close();
  expect((await releaseLegacySessionDefaults(root, plan.digest)).released).toBe(
    2,
  );
});
