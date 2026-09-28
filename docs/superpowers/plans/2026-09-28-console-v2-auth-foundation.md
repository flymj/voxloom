# Console V2 Persistent-Login Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Follow the checkbox steps in order. Do not implement the rest of the program from this slice.

**Goal:** Restore an explicitly remembered operator login without retyping its token, while preserving cookie-account isolation, guarded logout and the existing legacy-cache safety behavior.

**Architecture:** Keep the current account cookie and operator Bearer mechanisms. Add a non-secret remembered-mode discriminator, reject explicit invalid Bearer fallback at the server, and make the browser verify the restored identity before loading private resources. This small slice precedes the full frontend module migration.

**Tech Stack:** Existing TypeScript/Bun server, embedded browser JavaScript, Bun tests and the current minimal-DOM/real-account-console fixtures. No new package, database migration or authentication service.

**Status:** A0/A1 were committed locally after explicit user authorization. Official clean verification passed on 2026-09-28 at code commit `9c81da6199e0717b3ec6c2818c6226c655b891ad` (branch `console-v2-foundation`), following design commit `9d70362`. Task 2 was extended by the execution amendments below; its original snippets are a historical starting point, not a patch to reapply over the current code. No push, deployment or real external-service operation was authorized.

**Baseline:** VoxLoom `e052ca818d968eadb9b68a788db3c656b430b82a`.

**Related:** [design](../specs/2026-09-28-console-v2-design.md), [delivery program](2026-09-28-console-v2-delivery-plan.md).

## Scope and exclusions

Change only:

- `src/admin/console-server.ts`
- `src/admin/console-assets.ts`
- `tests/account-console.test.ts`
- `tests/account-ui.test.ts`

Do not change workbench authentication, DWS authorization, production cookies/credentials, account-role schemas, service configuration, `AGENTS.md`, or the approved prototype copies.

Retain these existing invariants:

- `tests/account-ui.test.ts:259–271`: legacy saved operator tokens do not override cookie bootstrap.
- Personal registration sends no Bearer and stores no password/invitation secret.
- Logout clears private UI before awaiting the network, sends the captured account ID, and attempts existing cookie invalidation even for an operator view.
- Late auth responses cannot clear a newer login's form or busy state.
- A personal session rejection never escalates to cached operator credentials.

### State table

| Input at startup | Action |
| --- | --- |
| Explicit `#token=` | Strip fragment; attempt exactly that operator credential |
| Remembered `operator` + stored token | Attempt operator restore without re-entry |
| Remembered `operator` + no readable token | Show operator login; do not fall back to cookies |
| Remembered `account` | Cookie-only bootstrap |
| Remembered `signed_out` | Show login; do not auto-restore either mode |
| Login-mode storage read fails | Show storage uncertainty; stop automatic restore |
| Read succeeds with no recognized mode | Existing cookie-first bootstrap |
| Legacy saved token + rejected cookie bootstrap | Keep it available for explicit recovery only if its cache write succeeds; otherwise explain that re-entry is required |
| Any explicit Bearer rejected by admin server | 401; no cookie fallback |

The legacy case may require one explicit mode selection during migration, but not copying/retyping a saved token. Do not trade identity ambiguity for apparently seamless restoration.

## Execution amendments (2026-09-28)

The implementation remains limited to the same four files. Review exposed concurrency and HTTP-compatibility gaps in the original Task 2 recipe, so these rules supersede the corresponding original snippets:

- Authentication captures the logout epoch, saved-login record identity and mode. Every session release, private request response and persistence step checks that snapshot. A newer explicit login can change the record without changing the logout epoch; an old restore clears only its own tab, never the newer shared credentials.
- A verified saved mode restores read-only. It does not rewrite the token, mode or record ID on each reload. Explicit fragment/form login still persists; legacy cookie migration is guarded by its original snapshot.
- `voxloom.console.logout-epoch` is a non-secret explicit-logout fence. `voxloom.console.saved-login-epoch` stores the epoch, mode, token fingerprint and unique record ID. Partial/mismatched records cannot automatically restore. Successful writes update only their own authentication context; failed writes do not adopt another tab's record.
- Fingerprints use portable SHA-256 for consistency and are tested without Web Crypto, including padding boundaries and Unicode. Existing non-localhost HTTP deployments do not silently lose operator persistence. This does not replace transport security or server credential verification.
- The login form contains a real `#logout-retry` button outside the inert application shell. Only an unconfirmed server logout with a known original account can be retried. Retry preserves its account/revision snapshot, uses the server account guard, and performs **zero shared-storage writes or deletions**. A new login/logout invalidates it.
- Initial logout attempts local cleanup once. Failed storage cleanup requires manual browser-site-data cleanup; an unknown original cookie identity also has no automatic logout retry. These limitations are stated in the login surface instead of risking another account's credentials.
- Both previously weak behavioral tests are strengthened: legacy recovery actually submits its saved operator credential, and explicit-fragment restoration checks that navigation/private requests remain unavailable while `/session` is pending.

Execution worktree: `/Users/flymj/workspace/code-base/fly-family/voxloom/.qoder/worktrees/agent-general-purpose-0483b683` (now on branch `console-v2-foundation`, with the A0/A1 code committed at `9c81da6`). Installed Runtime was independently checked at `99c015670ebb9cb528f8840917e57f79d1059f71`, with Aerie at `a9aaa42e1bd13a2b8884c8b8e0daf8df4d559f72`; these are execution-time dependencies, not the earlier design-time snapshots.

## Task 1: Reject invalid explicit operator credentials before cookie fallback

**Files:**
- Modify: `src/admin/console-server.ts:534–542`
- Test: `tests/account-console.test.ts` using its existing `fixture()`

- [x] **Step 1: Add the regression test**

Append inside `tests/account-console.test.ts`:

```ts
test("explicit invalid operator Bearer never falls back to a personal cookie", async () => {
  const f = await fixture();
  const cookie = `voxloom_session=${f.alice.sessionToken}`;
  const rejected = await fetch(f.parent.origin + "/api/admin/v1/session", {
    headers: { cookie, authorization: "Bearer invalid-operator-token" },
  });
  expect(rejected.status).toBe(401);
  expect(await rejected.json()).toMatchObject({ code: "unauthorized" });

  const personal = await f.call(f.alice, "/session");
  expect(personal.status).toBe(200);
  expect(await personal.json()).toMatchObject({ user: f.alice.user, operator: false });

  const operator = await fetch(f.parent.origin + "/api/admin/v1/session", {
    headers: { cookie, authorization: `Bearer ${f.parent.token}` },
  });
  expect(operator.status).toBe(200);
  expect(await operator.json()).toMatchObject({ operator: true, user: null });
});
```

- [x] **Step 2: Observe the failure**

Run: `bun test tests/account-console.test.ts --test-name-pattern "explicit invalid operator Bearer"`

Expected before the fix: the rejected request resolves through the valid cookie and returns 200 instead of 401. Stop if the failure has a different cause.

- [x] **Step 3: Replace only the unauthorized branch in `handleRequest`**

```ts
  if (!authorized(request, token)) {
    if (request.headers.has("authorization")) {
      return jsonResponse(401, {
        code: "unauthorized",
        message: "Console authorization is required.",
      });
    }
    if (accounts.auth !== null && accounts.workers !== null) {
      return await proxyAccountRequest(request, {
        auth: accounts.auth,
        workers: accounts.workers,
        kind: "console",
      });
    }
    return jsonResponse(401, {
      code: "unauthorized",
      message: "Console authorization is required.",
    });
  }
```

This branch applies after the existing `/api/auth/v1/*` handler and only within `/api/admin/v1`. Do not alter valid worker transport tokens or cookie-only routing.

- [x] **Step 4: Run the focused and account suites**

```bash
bun test tests/account-console.test.ts --test-name-pattern "explicit invalid operator Bearer"
bun test tests/account-console.test.ts tests/account-gateway.test.ts tests/account-http.test.ts
```

Expected: zero failures; valid personal and operator paths continue working.

## Task 2: Add explicit remembered modes and identity-checked restoration

**Files:**
- Modify: `src/admin/console-assets.ts` inside `CONSOLE_JS`
- Test: `tests/account-ui.test.ts` using the existing `harness("console", ...)`

The snippets in this task are browser JavaScript inside the existing template string, not top-level server TypeScript. They intentionally do not introduce template-literal interpolation or runtime imports.

- [x] **Step 1: Add focused restoration tests**

Append these tests outside the shared console/workbench loop:

```ts
test("console restores an explicitly remembered operator without re-entering the token", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node } = harness("console", async (path, options) => {
    calls.push({ path, options });
    return Response.json(path.endsWith("/session")
      ? { operator: true, user: null }
      : baseResponse(path));
  });
  stored.set("voxloom.console.token", "remembered-operator-fixture");
  stored.set("voxloom.console.auth-mode", "operator");
  await ui.restoreSession();
  expect(ui.state.operator).toBe(true);
  expect(ui.state.user).toBeNull();
  expect(node("#login-token").value).toBe("");
  expect((calls[0]!.options.headers as Record<string, string>).Authorization)
    .toBe("Bearer remembered-operator-fixture");
});

test("console rejected personal restore never retries a saved operator token", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored } = harness("console", async (path, options) => {
    calls.push({ path, options });
    return Response.json({}, { status: 401 });
  });
  stored.set("voxloom.console.auth-mode", "account");
  stored.set("voxloom.console.token", "stale-operator-fixture");
  await ui.restoreSession();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.options.headers).not.toHaveProperty("Authorization");
  expect(ui.state.operator).toBe(false);
  expect(ui.state.user).toBeNull();
});

test("console legacy token is offered for explicit recovery, never sent automatically", async () => {
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const { ui, stored, node } = harness("console", async (path, options) => {
    calls.push({ path, options });
    return Response.json({}, { status: 401 });
  });
  stored.set("voxloom.console.token", "legacy-operator-fixture");
  await ui.restoreSession();
  expect(calls).toHaveLength(1);
  expect(calls[0]!.path).toBe("/api/admin/v1/session");
  expect(calls[0]!.options.headers).not.toHaveProperty("Authorization");
  expect(ui.state.authMode).toBe("login");
  expect(stored.get("voxloom.console.token")).toBe("legacy-operator-fixture");
  expect(stored.has("voxloom.console.auth-mode")).toBe(false);
  expect(node("#login-hint").textContent).toContain("保存的操作者令牌");
});

test("console signed-out intent prevents automatic restoration", async () => {
  let calls = 0;
  const { ui, stored, node } = harness("console", async () => {
    calls++;
    return Response.json({ user, operator: false });
  });
  stored.set("voxloom.console.auth-mode", "signed_out");
  stored.set("voxloom.console.token", "must-not-use-fixture");
  await ui.restoreSession();
  expect(calls).toBe(0);
  expect(ui.state.user).toBeNull();
  expect(node("#login-veil").hidden).toBe(false);
});

test("console refuses a mismatched restored role before loading private resources", async () => {
  const paths: string[] = [];
  const { ui, stored } = harness("console", async path => {
    paths.push(path);
    return Response.json({ user, operator: false });
  });
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "operator-fixture");
  await ui.restoreSession();
  expect(paths).toEqual(["/api/admin/v1/session"]);
  expect(ui.state.user).toBeNull();
  expect(ui.state.operator).toBe(false);
});

test("console storage failure does not claim the operator mode was remembered", async () => {
  const { ui, stored, node, window } = harness("console", async path =>
    Response.json(path.endsWith("/session")
      ? { operator: true, user: null }
      : baseResponse(path)));
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "operator-fixture-not-for-logs");
  window.localStorage.setItem = () => { throw new Error("storage denied"); };
  await ui.restoreSession();
  expect(ui.state.operator).toBe(true);
  expect(node("#toast").textContent).toContain("无法确认");
  expect(node("#toast").textContent).not.toContain("operator-fixture-not-for-logs");
});

test("console remembered operator with missing token does not probe a cookie account", async () => {
  let calls = 0;
  const { ui, stored, node } = harness("console", async () => {
    calls++;
    return Response.json({ user, operator: false });
  });
  stored.set("voxloom.console.auth-mode", "operator");
  await ui.restoreSession();
  expect(calls).toBe(0);
  expect(ui.state.authMode).toBe("operator");
  expect(node("#login-veil").hidden).toBe(false);
});

test("console unreadable saved mode stops automatic restoration", async () => {
  let calls = 0;
  const { ui, stored, window, node } = harness("console", async () => {
    calls++;
    return Response.json({ user, operator: false });
  });
  stored.set("voxloom.console.auth-mode", "signed_out");
  window.localStorage.getItem = () => { throw new Error("read denied"); };
  await ui.restoreSession();
  expect(calls).toBe(0);
  expect(ui.state.user).toBeNull();
  expect(node("#login-hint").textContent).toContain("无法读取");
});

test("console failed credential write never arms a legacy token for automatic recovery", async () => {
  const calls: string[] = [];
  const { ui, stored, window, node } = harness("console", async path => {
    calls.push(path);
    return Response.json(path.endsWith("/session")
      ? { operator: true, user: null }
      : baseResponse(path));
  }, "#token=new-operator-fixture");
  stored.set("voxloom.console.token", "legacy-operator-fixture");
  const put = window.localStorage.setItem;
  window.localStorage.setItem = (key, value) => {
    if (key === "voxloom.console.token") throw new Error("credential write denied");
    return put(key, value);
  };
  await ui.restoreSession();
  expect(ui.state.operator).toBe(true);
  expect(stored.get("voxloom.console.auth-mode")).toBe("signed_out");
  expect(node("#toast").textContent).toContain("无法确认");
  window.location.hash = "";
  calls.length = 0;
  await ui.restoreSession();
  expect(calls).toEqual([]);
});

test("console visible tab cannot refresh before session identity is verified", async () => {
  const calls: string[] = [];
  let finish!: (response: Response) => void;
  const { ui, stored, document } = harness("console", async path => {
    calls.push(path);
    if (path.endsWith("/session")) return new Promise(resolve => { finish = resolve; });
    return Response.json(baseResponse(path));
  });
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "operator-fixture");
  const pending = ui.restoreSession();
  document.listeners.get("visibilitychange")();
  const beforeValidation = [...calls];
  finish(Response.json({ operator: true, user: null }));
  await pending;
  expect(beforeValidation).toEqual(["/api/admin/v1/session"]);
  expect(calls).toContain("/api/admin/v1/agents");
});

test("console logout reports storage failure even when the network also fails", async () => {
  const { ui, stored, window, node } = harness("console", async () => {
    throw new Error("network failed");
  });
  Object.assign(ui.state, { user, operator: true, token: "operator-fixture" });
  stored.set("voxloom.console.auth-mode", "operator");
  stored.set("voxloom.console.token", "operator-fixture");
  window.localStorage.removeItem = () => { throw new Error("remove denied"); };
  window.localStorage.setItem = () => { throw new Error("write denied"); };
  await ui.logout();
  expect(ui.state.user).toBeNull();
  expect(ui.state.token).toBe("");
  expect(node("#login-hint").textContent).toContain("退出请求未确认");
  expect(node("#login-hint").textContent).toContain("本机");
  expect(node("#login-hint").textContent).not.toContain("operator-fixture");
});

test("console failed legacy-cache recovery does not advertise a saved credential", async () => {
  const { ui, stored, window, node } = harness("console", async () =>
    Response.json({}, { status: 401 }));
  stored.set("voxloom.console.token", "legacy-operator-fixture");
  window.localStorage.setItem = () => { throw new Error("write denied"); };
  await ui.restoreSession();
  expect(stored.has("voxloom.console.token")).toBe(false);
  expect(node("#login-hint").textContent).toContain("无法恢复");
  expect(node("#login-hint").textContent).not.toContain("无需重新粘贴");
});
```

Update the two existing storage assertions in this same test-first step. In the shared registration test around `tests/account-ui.test.ts:296`, replace the combined password/storage assertion with:

```ts
    expect(node("#login-password").value).toBe("");
    if (kind === "console") {
      expect([...stored.entries()]).toEqual([["voxloom.console.auth-mode", "account"]]);
    } else {
      expect(stored.size).toBe(0);
    }
```

In the shared logout test around line 310 retain the no-Authorization assertion, then replace `stored.size === 0` with:

```ts
    expect(calls[0]?.options.headers).not.toHaveProperty("Authorization");
    if (kind === "console") {
      expect([...stored.entries()]).toEqual([["voxloom.console.auth-mode", "signed_out"]]);
    } else {
      expect(stored.size).toBe(0);
    }
```

This permits one non-secret discriminator; it does not permit a password, invitation, operator credential after logout, or any workbench behavior change.

- [x] **Step 2: Observe the new failures**

Run: `bun test tests/account-ui.test.ts`

Expected: remembered operator, legacy recovery, signed-out intent, mismatched role, storage uncertainty, missing-token isolation and the new registration/logout mode assertions fail against the baseline. Some invariant-only cases already pass; retain them. Cookie-first legacy safety remains an invariant, not a failing test to remove. Verify failures are the intended assertions before changing production code.

- [x] **Step 3: Add the mode helpers and boolean token-storage result**

Immediately after `TOKEN_STORAGE_KEY` inside `CONSOLE_JS`, add:

```js
const AUTH_MODE_STORAGE_KEY = "voxloom.console.auth-mode";
function readAuthMode() {
  try {
    const value = window.localStorage.getItem(AUTH_MODE_STORAGE_KEY) || "";
    return ["account", "operator", "signed_out"].includes(value) ? value : "";
  } catch (error) { return null; }
}
function writeAuthMode(mode) {
  try { window.localStorage.setItem(AUTH_MODE_STORAGE_KEY, mode); return true; }
  catch (error) { return false; }
}
```

Replace the existing `storeToken` helper with:

```js
function storeToken(value) {
  try {
    if (value) window.localStorage.setItem(TOKEN_STORAGE_KEY, value);
    else window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    return true;
  } catch (error) { return false; }
}
function rememberAuthenticatedMode(mode, candidate) {
  const disarmed = writeAuthMode("signed_out");
  const tokenStored = disarmed && storeToken(mode === "operator" ? candidate : "");
  const modeStored = tokenStored && writeAuthMode(mode);
  if (!modeStored) {
    storeToken("");
    notify("当前已登录，但无法确认本机登录方式已保存；下次打开请重新确认，必要时清理浏览器站点数据。", true);
  }
}
```

Disarm automatic restoration before replacing a credential; arm the verified mode only after successful credential storage/removal. Cleanup is best effort when the browser denies writes; never promise persistence or durable logout in that case. Keep `readStoredToken()` unchanged: a token-read failure returns an empty candidate. A mode-read failure is distinct (`null`) and must stop automatic restoration rather than imitate a first visit.

- [x] **Step 4: Replace `boot` with identity checking before private loads**

```js
async function boot(expectedMode) {
  const generation = state.generation;
  const session = await api("/session"); guard(generation);
  if (expectedMode && Boolean(session.operator) !== (expectedMode === "operator")) {
    abandonSession("登录身份发生变化，请重新选择登录方式。");
    throw new DOMException("登录身份已变化", "AbortError");
  }
  state.user = session.user || null; state.operator = Boolean(session.operator);
  if (!state.operator) state.token = "";
  renderIdentity();
  await loadBase(); guard(generation);
  hideLogin(); setConnection(true, "本地连接正常"); render(); schedulePoll();
}
```

Existing direct test calls to `boot()` retain their behavior. Production restore/login call sites pass the expected mode explicitly.

- [x] **Step 5: Replace `restoreSession`**

```js
async function restoreSession() {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("token") || "";
  if (fromHash) history.replaceState(null, "", location.pathname + location.search);
  const savedMode = fromHash ? "" : readAuthMode();
  const savedToken = fromHash ? "" : readStoredToken();
  const legacyToken = savedMode === "" ? savedToken : "";
  const candidate = fromHash || (savedMode === "operator" ? savedToken : "");
  const expectedMode = candidate ? "operator" : "account";
  clearSession(); setAuthMode(expectedMode === "operator" ? "operator" : "login");
  if (savedMode === null) {
    showLogin("无法读取本机登录偏好；已停止自动恢复，请显式选择登录方式或检查浏览器存储。");
    return;
  }
  if (!fromHash && savedMode === "signed_out") {
    showLogin(); return;
  }
  if (!fromHash && savedMode === "operator" && !candidate) {
    setAuthMode("operator");
    showLogin("本机未能读取保存的操作者令牌，请重新提供。");
    return;
  }
  state.operator = expectedMode === "operator"; state.token = candidate;
  const generation = state.generation; authBusy(true);
  try {
    await boot(expectedMode); guard(generation);
    rememberAuthenticatedMode(expectedMode, candidate);
    loginInput.value = "";
  } catch (error) {
    if (authRejected(error) && state.generation === generation + 1 && !state.user) {
      if (!fromHash && savedMode === "" && legacyToken) {
        if (storeToken(legacyToken)) {
          showLogin("本机有保存的操作者令牌；如需恢复，请显式选择操作者登录，无需重新粘贴。");
        } else {
          showLogin("登录已失效，且无法恢复本机保存的操作者令牌；请显式选择登录方式并重新提供凭据。");
        }
      } else if (expectedMode === "operator") {
        showLogin("操作者令牌无效或已失效，请重新确认。");
      } else {
        showLogin(savedMode === "account" ? "登录已失效，请重新登录。" : "");
      }
    } else if (generation === state.generation && error.name !== "AbortError") {
      showLogin(error.message || "无法恢复登录，请稍后重试。");
    }
  } finally {
    if (generation === state.generation) authBusy(false);
  }
}
```

The legacy 401 branch restores only the cached value for an explicit existing operator-mode form. It does not submit that value, write an operator-mode preference or fall back automatically. The existing `setAuthMode("operator")` path already fills that masked field after user selection.

- [x] **Step 6: Update successful form login and logout**

In the login form submit handler replace:

```js
    await boot(); guard(generation);
    if (mode === "operator") storeToken(candidate);
    loginForm.reset();
```

with:

```js
    const expectedMode = mode === "operator" ? "operator" : "account";
    await boot(expectedMode); guard(generation);
    rememberAuthenticatedMode(expectedMode, candidate);
    loginForm.reset();
```

Replace `logout()` with:

```js
async function logout() {
  const accountId = state.user && state.user.userId;
  const tokenCleared = storeToken("");
  const modeStored = writeAuthMode("signed_out");
  const storageWarning = !tokenCleared || !modeStored
    ? "无法确认本机保存的登录信息已清理；请检查或清理浏览器站点数据后重试。"
    : "";
  clearSession(); setAuthMode("login");
  const generation = state.generation; authBusy(true);
  try {
    await api("/api/auth/v1/logout", { method: "POST", body: {}, accountId: accountId });
    guard(generation);
    if (storageWarning) showLogin("退出请求已完成，但" + storageWarning);
  } catch (error) {
    if (generation === state.generation && error.name !== "AbortError") {
      showLogin("退出请求未确认，请检查网络后再次退出。" + storageWarning);
    }
  } finally {
    if (generation === state.generation) authBusy(false);
  }
}
```

Do not change `clearSession()`'s immediate secret clearing, editor invalidation or busy reset. Do not change `abandonSession()` to auto-restore another credential.

- [x] **Step 7: Gate background refresh while the login shell is locked**

Inside `async function refresh(includeDetail)` only, replace `if (!state.user && !state.operator) return;` with:

```js
  if (shell.inert || (!state.user && !state.operator)) return;
```

`clearSession()` locks the shell before restoration or form login. Only the verified `boot()` path calls `hideLogin()` after loading base data. Visibility changes and background refresh therefore cannot bypass identity verification by treating the temporary operator transport flag as a verified identity. Preserve the existing generation checks and direct `boot()` data load.

- [x] **Step 8: Verify the full affected test surface**

```bash
bun test tests/account-ui.test.ts tests/account-console.test.ts tests/console-server.test.ts
bun test tests/robot-console-ui.test.ts tests/routine-console-ui.test.ts tests/account-gateway.test.ts
bun run typecheck
```

Expected: zero failures. If a harness export/function-slicing assertion fails, preserve its behavior and update only the necessary signature reference; do not delete the test or rewrite it to a static string-only assertion.

## Task 3: Persistence uncertainty and stale-response regression proof

**File:** `tests/account-ui.test.ts`

All persistence and visibility-race cases were added before implementation in Task 2. This task verifies their continued behavior and the existing race guards; it does not defer new behavioral tests until after implementation.

- [x] **Step 1: Re-run the persistence and unverified-refresh edge cases**

Run: `bun test tests/account-ui.test.ts --test-name-pattern "console (storage failure|remembered operator with missing token|unreadable saved mode|failed credential write|visible tab|logout reports storage failure|failed legacy-cache recovery)"`

Expected: all seven selected cases pass. Persistence uncertainty is visible without printing credentials; unreadable preferences or a missing operator credential never probe a personal cookie; failed writes never arm a legacy credential; a visible tab cannot refresh before verification.

- [x] **Step 2: Run all account UI cases, including existing late-login/restore/logout tests**

Run: `bun test tests/account-ui.test.ts`

Expected: zero failures. In particular retain the existing captured-account logout, stale-form secret protection, cookie-first legacy, explicit-fragment and account-change tests.

- [x] **Step 3: Verify regressions are non-vacuous in an isolated copy**

Revert only the remembered-mode candidate selection in the isolated copy: the operator restoration test must fail. Remove the explicit-Bearer rejection: the real cookie/operator server test must fail. Remove the `boot(expectedMode)` identity check: the role-mismatch test must fail. Restore each change and re-run the suite.

Do not perform temporary mutation testing in the shared working tree or a linked `node_modules` source file.

## Task 4: Review, clean verification and explicit handoff

- [x] Review actual changes against the state table and scope. Only the four listed production/test files changed in the isolated worktree; the main checkout's unrelated files were preserved.
- [x] Run default repository validation from the approved isolated source set (clean commit `9c81da6` passed the complete sequence):

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run verify
```

- [ ] Use a controlled temporary Console fixture for real-browser checks: personal login, explicit operator login, reopen, explicit logout, invalid operator with a valid personal cookie, and delayed account-switch response. Do not use production credentials or send messages.
- [ ] Confirm no credential value appears in logs/toasts, URL fragments are removed before restoration, and the signed-out marker is non-secret.
- [x] Obtain independent specification and quality review. Final reviewers independently ran 209 focused tests and type checking, closed the reproduced cross-tab issues, and reported no remaining blocker. Release/browser limitations remain explicit below.
- [ ] Only if the user explicitly requests a commit: stage the four reviewed files by name, create a new commit without bypassing hooks/signing, and follow `agents.md` for both independent remote histories. Do not push/deploy without authorization.

**Completion statement permitted after implementation and the gates above:** “Explicit remembered Console operator login now restores safely; cookie/legacy/identity/late-response guards pass at the tested revision.”

**Completion statements not permitted:** “The whole Console V2 is implemented,” “DWS authorization is connected,” “all knowledge sources are synchronized,” or “the new UI is deployed.”

## Execution verification receipt (2026-09-28)

- Actual final `bun run verify`: **2,115 passed, 1 skipped, 0 failed** across 174 files; `tsc --noEmit` and compilation passed. `smoke:compiled` stopped at `compiled provenance is dirty`, so the overall command exited 1. No gate was bypassed and no commit was created to manufacture a clean state.
- Three isolated mutations (operator candidate selection, role verification and explicit-Bearer rejection) each ran one passing target test, failed its expected behavioral assertion after mutation, and passed again after restoration. The complete copies were outside any checkout; Runtime/Aerie and dependencies were local copies. Protected tracked source hashes remained unchanged. The runner refused an earlier missing-fixture failure rather than counting it as a mutation kill; preserving Runtime's local source layout resolved that environment issue.
- Real Chrome checked preauthenticated personal restore/reload, explicit operator-fragment entry and fragment removal, close/reopen, two simultaneously restored tabs, in-veil failed-logout retry and completion, cross-tab logout while another `/session` was pending, post-logout reload, and invalid Bearer with a valid disposable personal cookie (one 401 request, no private resource requests). Test tabs, services and temporary account databases were closed afterward.
- Same-epoch explicit account switching, storage failures, actual form submission, legacy recovery and missing-Web-Crypto behavior are covered by the shipped-script harness tests. Manual credential entry through a native browser form and deployment on the real non-localhost HTTP host were not performed. The controlled browser fixture is not evidence of those unperformed checks.
- The main checkout's production files and both staging areas remained unchanged; the four edited files remain in the isolated worktree. Runtime stayed at `99c015670ebb9cb528f8840917e57f79d1059f71`. Aerie advanced independently to `4a035cc98aa5d6beae2143e1fc199e2fdfb21b16`; its `agent-packs` diff from the earlier execution snapshot was empty.

Final `src/admin/console-assets.ts` SHA-256: `16571c9e4483bc1ef96c479412d8a976a85e896eff005118accec2da4b1e54f1`.

The subsequent user instruction authorized committing A0/A1 before A2. The clean gate is now closed at `9c81da6199e0717b3ec6c2818c6226c655b891ad`: `bun run verify` exited 0 with 2,284 passing tests, one skip, both type checks, compilation and official compiled smoke. The 64 additional tests are the archived prototype suites included by the documentation commit. This proof belongs to that exact committed revision; new A2 changes have not been committed. No push or deployment occurred. A0 does not deliver the full Console V2 visual migration, telemetry or DWS source management.

## Planning-time validation (not implementation acceptance)

On 2026-09-28 an in-memory check applied the eight JavaScript blocks above to the existing `CONSOLE_JS` string. It passed 12 standalone restore/logout checks and all 12 new Task 2 tests using the actual `account-ui.test.ts` harness extracted in memory: 24 checks, zero failures. Independent review found four persistence/refresh gaps; all four were reproduced as failing checks before the proposed snippets were corrected. A further legacy-cache error-message case also failed before its correction. No production source was modified and no network request was made. This checks snippet composition and bounded behavior only. The real-server regression, full account suite, mutation proof, browser checks and compiled verification remain unchecked implementation gates.
