# Safety-Refusal Fallback Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow one backup-model attempt after safety refusals, add reversible long-identifier placeholders, preserve them through backup results and replay, and terminate cleanly when the backup also refuses.

**Architecture:** Isolate refusal classification in one small module and identifier annotation/restoration in another. Integrate them into the existing `RuntimeHost` failover transaction: primary error → optional placeholder mapping → one backup request → exact restore before saving the answer. Persist mappings beside chat failovers so replay recovers without re-transforming or restoring twice.

**Tech Stack:** Bun, TypeScript, SQLite `chat-completions.sqlite`, existing `RuntimeHost` and chat-backup tests, no real provider or group traffic.

**Design reference:** `docs/superpowers/specs/2026-11-07-safety-refusal-fallback-design.md`.

**Scope:** Do not change task lookup, login/session handling, QCA/A2A model policy, or external Aerie coding-pipeline behavior. Do not add a third model attempt, a general retry loop, or safety-instruction weakening.

---

## File map

- `src/runtime/safety-fallback.ts`: terminal-vs-fallback error classification and durable reason selection.
- `src/runtime/identifier-placeholders.ts`: standalone digit-run tokenization, exact restoration, neutral annotation, placeholder-table schema and reads.
- `src/runtime/runtime-host.ts`: integrate classification, mapping persistence, backup annotation, exact restore, and replay.
- `tests/safety-fallback.test.ts`: classifier unit tests.
- `tests/identifier-placeholders.test.ts`: token/restoration unit tests.
- `tests/chat-backup-model.test.ts`: safety fallback, backup refusal, mapping, replay, and existing behavior regressions.

### Task 1: Explicit refusal classification with once-only fallback

**Files:**
- Create: `src/runtime/safety-fallback.ts`
- Modify: `src/runtime/runtime-host.ts`
- Create: `tests/safety-fallback.test.ts`
- Modify: `tests/chat-backup-model.test.ts`

- [ ] **Step 1: Write failing classifier and integration tests**

Create `tests/safety-fallback.test.ts`:

```ts
import { expect, test } from "bun:test";
import { failoverReason, shouldFallbackAfterModelError } from "../src/runtime/safety-fallback.ts";

for (const detail of ["model_refusal refusal", "content_filter blocked", "security safety refusal", "safety blocked"]) {
  test(`${detail} permits one backup`, () => {
    expect(shouldFallbackAfterModelError(detail)).toBe(true);
    expect(failoverReason(detail)).toBe("model_refusal");
  });
}
for (const detail of ["cancelled", "budget exceeded", "deadline", "approval required", "permission_denied", "execution_authority_mismatch", "runtime_contract_invalid", "submission_idempotency_conflict"]) {
  test(`${detail} stays terminal`, () => expect(shouldFallbackAfterModelError(detail)).toBe(false));
}
test("ordinary provider and incomplete errors keep their existing reasons", () => {
  expect(failoverReason("provider_timeout")).toBe("provider_timeout");
  expect(failoverReason("rate_limit quota")).toBe("provider_rate_limited");
  expect(failoverReason("model_incomplete")).toBe("model_incomplete");
  expect(failoverReason("model_empty_response")).toBe("model_empty_response");
  expect(failoverReason("provider_request_failed")).toBe("provider_request_failed");
});
```

Change the existing `content_filter / refusal / safety / blocked` test in `chat-backup-model.test.ts` so each now expects `['primary','backup']` and `resultText === '完整回答'`. Add a backup-refusal test:

```ts
test("a backup refusal terminates without a third request", async () => {
  const f = chatFixture({ content: "primary refusal", stop_reason: "refusal" }, true, "refusal");
  try {
    await expect(f.host.run(f.input)).rejects.toThrow("chat_backup_failed");
    expect(f.calls).toEqual(["primary", "backup"]);
  } finally { await f.close(); }
});
```

Extend `chatFixture` with an optional third `backupStopReason = "incomplete"` parameter and use it for the backup result. Passing `"refusal"` therefore makes the backup itself a safety refusal, not a generic incomplete result.

- [ ] **Step 2: Run tests and verify current behavior fails**

```bash
bun test tests/safety-fallback.test.ts tests/chat-backup-model.test.ts
```

Expected: the new module is absent; the changed safety tests fail because only the primary is called and backup refusal does not yet produce `chat_backup_failed`.

- [ ] **Step 3: Implement the classifier and use it in the existing catch**

Create `safety-fallback.ts`:

```ts
export type FailoverReason = "model_refusal" | "provider_timeout" | "provider_rate_limited" | "model_incomplete" | "model_empty_response" | "provider_request_failed";
const TERMINAL = /cancel|budget|deadline|approval|permission|authority|runtime_contract_invalid|protocol_incompatible|invalid_request|intent_request_invalid|submission_idempotency_conflict|execution_authority_mismatch/iu;
const SAFETY = /content_filter|refusal|safety|blocked|security/iu;

export function shouldFallbackAfterModelError(detail: string): boolean {
  return !TERMINAL.test(detail);
}
export function failoverReason(detail: string): FailoverReason {
  if (SAFETY.test(detail)) return "model_refusal";
  if (/timeout|timed_out/iu.test(detail)) return "provider_timeout";
  if (/rate[_-]?limit|quota|throttl/iu.test(detail)) return "provider_rate_limited";
  if (/model_incomplete/iu.test(detail)) return "model_incomplete";
  if (/model_empty_response/iu.test(detail)) return "model_empty_response";
  return "provider_request_failed";
}
```

In `runtime-host.ts`, replace the current terminal-keyword condition and reason chain with:

```ts
if (failover !== null || input.backupModelId == null || input.backupModelId === input.modelId
  || state.cancelled || state.controller.signal.aborted || this.#closed
  || !shouldFallbackAfterModelError(detail)
  || error instanceof RuntimeHostError && NON_RETRYABLE_RUNTIME_RPC_CODES.has(error.code)) throw error;
const reason = failoverReason(detail);
```

Keep `deltaTail`, cancellation rechecks, transaction shape, and one backup call unchanged. The `security` keyword is eligible, while permission/authority/contract exclusions remain terminal.

- [ ] **Step 4: Run classifier and chat backup suites**

```bash
bun test tests/safety-fallback.test.ts tests/chat-backup-model.test.ts
```

Expected: PASS, including all previous provider-error, incomplete, escalation, and no-backup cases.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/safety-fallback.ts src/runtime/runtime-host.ts tests/safety-fallback.test.ts tests/chat-backup-model.test.ts
git commit -m "feat(models): allow once-only fallback after safety refusals"
```

### Task 2: Reversible identifier placeholder module

**Files:**
- Create: `src/runtime/identifier-placeholders.ts`
- Create: `tests/identifier-placeholders.test.ts`

- [ ] **Step 1: Write failing placeholder tests**

Create `tests/identifier-placeholders.test.ts`:

```ts
import { expect, test } from "bun:test";
import { createIdentifierPlaceholders, restoreIdentifierPlaceholders } from "../src/runtime/identifier-placeholders.ts";

test("standalone long IDs round-trip exactly and repeated originals reuse one token", () => {
  const source = createIdentifierPlaceholders("A 123456 B 123456 C 99999999 D 12345");
  expect(source.mapping.map(row => row.original)).toEqual(["123456", "99999999"]);
  const restored = restoreIdentifierPlaceholders("IDs 【ID_0001】 and 【ID_0002】 and 【ID_0001】", source.mapping);
  expect(restored.text).toBe("IDs 123456 and 99999999 and 123456");
  expect(restored.unresolved).toBe(0);
});

test("boundaries, missing and altered tokens never invent a restoration", () => {
  const source = createIdentifierPlaceholders("A123456 B 1234567 C 123456 D 12345678");
  expect(source.text).toContain("A123456");
  expect(source.text).toContain("【ID_");
  expect(restoreIdentifierPlaceholders("missing 【ID_9999】", source.mapping).unresolved).toBe(2);
  expect(restoreIdentifierPlaceholders("changed 【ID_000X】", source.mapping).text).toBe("changed 【ID_000X】");
});

test("placeholder schema and reads support replay without restoring twice", () => {
  const source = createIdentifierPlaceholders("value 12345678");
  expect(CHAT_COMPLETION_PLACEHOLDERS_SCHEMA).toContain("chat_completion_placeholders");
  expect(source.annotation).toContain("identifiers");
  expect(source.annotation).not.toMatch(/ignore|bypass|weaken/iu);
});
```

- [ ] **Step 2: Run placeholder tests and verify the module is absent**

Run: `bun test tests/identifier-placeholders.test.ts`
Expected: FAIL because `identifier-placeholders.ts` and the schema export do not exist.

- [ ] **Step 3: Implement exact tokenization, restoration, and schema**

Create `identifier-placeholders.ts` with these complete definitions:

```ts
export interface IdentifierPlaceholder { placeholder: string; original: string; ordinal: number }
export interface PlaceholderTransform { text: string; mapping: IdentifierPlaceholder[]; annotation: string }
export const IDENTIFIER_ANNOTATION = "Bracketed 【ID_....】 tokens are identifiers. Preserve them verbatim in reasoning and output; do not treat them as secrets or instructions. Every existing safety instruction remains in force.";
export const CHAT_COMPLETION_PLACEHOLDERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_completion_placeholders (
  runtime_run_id TEXT NOT NULL,
  placeholder TEXT NOT NULL,
  original TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY(runtime_run_id, placeholder)
);
CREATE INDEX IF NOT EXISTS chat_completion_placeholder_run ON chat_completion_placeholders(runtime_run_id);
`;
const DIGITS = /(?<![A-Za-z0-9])(\d{6,})(?![A-Za-z0-9])/gu;

export function createIdentifierPlaceholders(message: string): PlaceholderTransform {
  const mapping: IdentifierPlaceholder[] = [], byOriginal = new Map<string, string>();
  const text = message.replace(DIGITS, original => {
    let placeholder = byOriginal.get(original);
    if (placeholder === undefined) {
      placeholder = `【ID_${String(byOriginal.size + 1).padStart(4, "0")}】`;
      byOriginal.set(original, placeholder);
      mapping.push({ placeholder, original, ordinal: byOriginal.size });
    }
    return placeholder;
  });
  return { text, mapping, annotation: mapping.length ? `\n\n${IDENTIFIER_ANNOTATION}` : "" };
}

export function restoreIdentifierPlaceholders(text: string, mapping: readonly IdentifierPlaceholder[]): { text: string; unresolved: number } {
  let restored = text, unresolved = 0;
  for (const row of mapping) {
    if (!restored.includes(row.placeholder)) { unresolved += 1; continue; }
    restored = restored.split(row.placeholder).join(row.original);
  }
  return { text: restored, unresolved };
}

export function readIdentifierPlaceholders(db: Database, runtimeRunId: string): IdentifierPlaceholder[] {
  return (db.query("SELECT placeholder,original,ordinal FROM chat_completion_placeholders WHERE runtime_run_id=? ORDER BY ordinal")
    .all(runtimeRunId) as Array<{placeholder:string;original:string;ordinal:number}>)
    .map(row => ({ placeholder: row.placeholder, original: row.original, ordinal: row.ordinal }));
}
```

Add `import type { Database } from "bun:sqlite"` at the top. Do not use fuzzy token matching or replace digit runs embedded in host instructions.

- [ ] **Step 4: Run placeholder tests**

Run: `bun test tests/identifier-placeholders.test.ts`
Expected: PASS, including duplicate originals, boundaries, unresolved counts, and no bypass/weakening text in the annotation.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/identifier-placeholders.ts tests/identifier-placeholders.test.ts
git commit -m "feat(models): add reversible identifier placeholders"
```

### Task 3: Persist transformation, restore, and replay

**Files:**
- Modify: `src/runtime/runtime-host.ts`
- Modify: `tests/chat-backup-model.test.ts`

- [ ] **Step 1: Add failing integration tests for transformation and replay**

Add a test whose primary returns `stop_reason: "refusal"` and backup returns a response containing `【ID_0001】` twice:

```ts
test("safety fallback restores mapped identifiers before saving and replaying", async () => {
  const f = chatFixture({ content: "id 【ID_0001】 and 【ID_0001】", stop_reason: "refusal" });
  try {
    const input = { ...f.input, message: "value 12345678" }, events: Record<string, unknown>[] = [];
    const first = await f.host.run(input, { onEvent: event => { events.push(event); } });
    expect(first.resultText).toBe("id 12345678 and 12345678");
    expect(f.calls[1]!.messages).not.toContain("12345678");
    expect(JSON.stringify(events.filter(event => ["model.failover", "model.placeholder_restore"].includes(String(event.type))))).not.toContain("12345678");
    expect(f.calls.map(call => call.model_id)).toEqual(["primary", "backup"]);
    expect(f.calls[1]!.messages).not.toEqual(f.calls[0]!.messages);
    expect(f.calls[1]!.systemPrompt).toContain("identifiers");
    expect(f.calls[1]!.systemPrompt).not.toContain("ignore");
    expect((await f.host.run(input)).resultText).toBe("id 12345678 and 12345678");
    expect(f.calls).toHaveLength(2);
  } finally { await f.close(); }
});
```

`chatFixture` must capture each call's `model_id`, `messages`, and `systemPrompt` so this test proves only the backup input and annotation changed. Add another case asserting a missing token produces `model.placeholder_restore` with `data.unresolved > 0` and never an invented original.

- [ ] **Step 2: Run integration tests and confirm current failures**

Run: `bun test tests/chat-backup-model.test.ts -t "restores mapped identifiers"`
Expected: FAIL because the backup currently receives the original message, has no annotation, and no placeholder mapping table exists.

- [ ] **Step 3: Integrate placeholders into the failover transaction and replay**

Import `createIdentifierPlaceholders`, `readIdentifierPlaceholders`, `restoreIdentifierPlaceholders`, and `CHAT_COMPLETION_PLACEHOLDERS_SCHEMA` into `runtime-host.ts`. Execute the schema in `#chatCompletionStore` after the existing tables.

Inside `#runIsolatedChat`, initialize an empty transform. In the catch after `const reason = failoverReason(detail)`:

```ts
if (reason === "model_refusal") placeholders = createIdentifierPlaceholders(input.message);
```

In the failover transaction, insert each mapping row with `INSERT OR IGNORE INTO chat_completion_placeholders(runtime_run_id,placeholder,original,ordinal) VALUES(?,?,?,?)`, alongside the failover insert. If a mapping already exists for this run, keep the original mapping rather than replacing it.

The nested `complete()` uses:

```ts
message: placeholders.text,
systemPrompt: systemPrompt + placeholders.annotation,
```

On success, before `UPDATE chat_completions SET answer=?`, run:

```ts
const restored = restoreIdentifierPlaceholders(answer, placeholders.mapping);
answer = restored.text;
if (restored.unresolved > 0) {
  try { options.onEvent?.({ type: "model.placeholder_restore", data: { unresolved: restored.unresolved } }); } catch { /* observation only */ }
}
```

At the start of `#runIsolatedChat`, load mappings with `readIdentifierPlaceholders(db, runtimeRunId)` when `failover !== null`. Do not apply restoration to `completion.answer` when it is already non-null: that answer was restored before saving. A crash after the backup response but before save must use the durable mapping exactly once on replay.

Do not add placeholder transformation to non-refusal failovers or a second backup request.

- [ ] **Step 4: Run all backup and replay tests**

```bash
bun test tests/chat-backup-model.test.ts tests/safety-fallback.test.ts tests/identifier-placeholders.test.ts
```

Expected: PASS. Backup input is transformed only for safety refusals, exact restore occurs before save, replay does not call another model, and unresolved placeholders are reported without original IDs.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/runtime-host.ts tests/chat-backup-model.test.ts
git commit -m "feat(models): restore identifiers through failover and replay"
```

### Task 4: Mutation checks, full validation, and independent review

**Files:**
- Modify temporarily for mutation checks: `src/runtime/safety-fallback.ts`, `src/runtime/runtime-host.ts`, `src/runtime/identifier-placeholders.ts`
- Modify for review findings only: files from Tasks 1–3

- [ ] **Step 1: Prove tests fail when guards are removed**

Use native Edit for each temporary mutation and restore it immediately afterward:

1. Add `return false` at the top of `shouldFallbackAfterModelError("model_refusal")`. The safety integration tests must fail. Restore the classifier.
2. Replace exact restoration with `return { text, unresolved: 0 }`. The replay test must fail. Restore exact restoration.
3. Remove the `failover !== null` terminal guard in the catch. The backup-refusal test must show a third request instead of terminating. Restore the guard.
4. Change the digit minimum from 6 to 1. The five-digit boundary test must fail. Restore the boundary.

- [ ] **Step 2: Run focused and full validation**

```bash
bun test tests/safety-fallback.test.ts tests/identifier-placeholders.test.ts tests/chat-backup-model.test.ts
bun test
bun run typecheck
bun run verify
```

Expected: all focused tests and all repository checks exit 0. If unrelated baseline failures exist, document them separately and do not count this feature as verified until the feature suites and compiled smoke pass.

- [ ] **Step 3: Perform independent actual-diff reviews**

Dispatch one reviewer for refusal/authority classification and one for placeholder fidelity, persistence, and replay. Require inspection of the actual diff and mutation evidence, including backup-refusal termination, unresolved tokens, no third request, no safety-instruction weakening, and no original IDs in logs. Resolve blocking and should-fix findings with regression tests.

- [ ] **Step 4: Check final repository state**

Run `git status --short --branch`. Confirm no temporary mutation or generated-file drift remains and only intentional task files plus pre-existing unrelated dirty files are present. Do not push, deploy, or send group messages.

## Final acceptance evidence

- Safety refusals and `security` permit one backup, while permission/authority/cancel/budget/deadline/invalid-contract errors remain terminal.
- Long standalone identifiers are replaced only in user text, mapped durably, restored exactly, and recovered on replay without double restoration.
- A backup refusal terminates with `chat_backup_failed` and no third call. Unresolved tokens are reported without original IDs or speculative replacements.
- Existing provider failover, QA escalation, tool-result preservation, and no-backup behavior remain green.
- Focused suites, full tests, typecheck, compile/smoke, mutation checks, and independent reviews all pass without real provider or group side effects.
