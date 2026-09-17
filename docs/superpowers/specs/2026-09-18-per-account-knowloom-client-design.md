# VoxLoom per-account KnowLoom client

**Date:** 2026-09-18

**Status:** Implemented; local verification and publication tracked in the closure plan.

**Scope:** Local loopback experiment. VoxLoom remains a KnowLoom **client**.
It does not start Python, MCP, or the supervisor. Companion spec:
`../knowloom/docs/superpowers/specs/2026-09-18-tenant-mcp-supervisor-design.md`
(in the KnowLoom repo).

## 1. Purpose

Invited VoxLoom accounts each get an isolated KnowLoom MCP. This slice wires
the account leaf to that MCP with a bearer token, and asks the supervisor to
ensure a tenant after register / on serve reconcile.

Query function is unchanged: the existing `KnowLoomBridge` plus Agent
`knowloomKbs`. Isolation comes from **which URL and token** the leaf uses.

## 2. Decisions

- VoxLoom **does not spawn** KnowLoom. `AGENTS.md` stays: "Do not start
  KnowLoom from VoxLoom." Compiled smoke still forbids Python in the
  **platform** process tree. A sibling `knowloom supervise` started by the
  operator is expected and is not a VoxLoom child.
- Default per-account `knowloomMcpUrl` remains `""`. Empty means: read
  `{tenantRoot}/knowloom/endpoint.json` written by the supervisor.
- A non-empty `knowloomMcpUrl` is still an escape hatch (advanced user points
  at their own MCP). If that URL is set, do **not** send the managed tenant
  token. Clearing the setting returns to account-managed discovery.
- The tenant MCP token lives in `endpoint.json`, not in VoxLoom
  `settings.json` or `integrations.json`. The leaf reads the file. The token
  must never appear in doctor, receipts, console HTML, or logs. Runtime and
  Aerie derive a private transport record in `coding/mcp-integrations.json`
  (mode 0600); this cache includes the Authorization header and is refreshed
  on token changes and cleared when the managed endpoint disappears.
- Registration **must not fail** if the supervisor is down. Chat works;
  knowledge is degraded (`knowloom/status.reachable === false`).
- MCP tools stay read-only. VoxLoom does not add an Agent-facing import tool.
- All loopback knowledge and supervisor HTTP requests use the shared Runtime
  direct transport. Inherited HTTP proxies cannot receive these credentials;
  loopback redirects are rejected. Remote provider proxy behavior is unchanged.
- Installation stays independent of KnowLoom. `deploy/launchd/install.sh
  --with-knowloom` opts into the sibling supervisor and private credential
  wrapper; default install/status/remove manage only VoxLoom.
- Upload / zip / third-party MCP ingest are out of scope.

## 3. Configuration

Platform (parent) env, local experiment:

| Variable | Role |
|----------|------|
| `VOXLOOM_KNOWLOOM_SUPERVISE_URL` | Loopback supervise base, e.g. `http://127.0.0.1:8110` |
| `VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN` | Same value as `KNOWLOOM_SUPERVISE_TOKEN` |

Refuse non-loopback supervise URLs. Missing env → skip ensure (degraded).

Account leaf:

1. If `settings.knowloomMcpUrl` is non-empty, use it (current behavior) with
   no tenant token unless we add an explicit token later for that hatch.
2. Else read `{paths.root}/knowloom/endpoint.json`.
   - Missing / invalid / symlink → treat as unreachable.
   - `url` must be `http://127.0.0.1:<port>/mcp/` (or with trailing path only
     `/mcp/`). Reject any other host.
   - Send `Authorization: Bearer <token>` on every MCP HTTP request.

## 4. Lifecycle

### 4.1 Register

After `AccountStore.register` succeeds and `prepareAccountTenant` has created
`users/{id}/`:

- Parent `POST {supervise}/v1/tenants/{id}/ensure` with
  `X-KnowLoom-Supervise-Token`.
- Run in the background after successful registration. The request is bounded
  to 5s and failure is logged generically; registration returns 201 without
  waiting for knowledge startup.
- Do not put the MCP token in the register response.

### 4.2 Serve start / reconcile

The parent owns a coalesced knowledge reconciler independently of worker
startup/readiness. It reads current account state before each operation,
best-effort ensures enabled users, and stops disabled users. A disable that
arrives while ensure is in flight is followed by stop. Shutdown aborts and
drains requests before closing account storage.

### 4.3 Disable / stop

When an account is disabled, best-effort
`POST {supervise}/v1/tenants/{id}/stop`. Do not delete `knowloom/` (operator
may re-enable).

The supervisor persists explicit enabled/disabled intent in
`knowloom/supervisor.json`. Directories alone do not enable knowledge.
Graceful shutdown preserves intent; restart restores enabled tenants only.
If an account is disabled while the supervisor is down, its last known
intent can remain enabled until the parent successfully sends stop after
recovery; this local slice does not claim instantaneous offline revocation.

### 4.4 Query

`KnowLoomBridge` gains optional `authorization` (the bearer token). Header
is sent on every POST. 401 → unreachable, same as today's transport errors.

Console `/knowloom/status` and `/knowloom/kbs` use the same client, so the
account console shows that person's catalog only.

Inline retrieval, embedded Runtime tools, and Aerie coding all resolve the
same connection. Aerie writes the current Runtime v2 MCP discovery/config
digests; verification loads that record with the actual `CodingMcpStore`.
Connected and failed probes are bounded by the reuse window, with immediate
invalidation when either URL or bearer changes.

## 5. Isolation tests

- Two registered accounts, two supervisor tenants: A's `list_kbs` / query
  cannot see B's KB (control dirs differ; tokens differ).
- A's cookie cannot read B's `endpoint.json` (already true: leaf sandbox +
  path firewall stay inside `users/{A}/`).
- Wrong bearer against A's MCP → 401, empty catalog.
- Platform process tree still has no Python child after `voxloom serve`
  (supervisor is a sibling, not spawned).

## 6. Local experiment

```bash
export KNOWLOOM_SUPERVISE_TOKEN=...   # ≥32 chars
export VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN=$KNOWLOOM_SUPERVISE_TOKEN
export VOXLOOM_KNOWLOOM_SUPERVISE_URL=http://127.0.0.1:8110

# terminal 1
knowloom supervise --voxloom-data-dir ~/.voxloom-dev --port 8110

# terminal 2
voxloom serve --data-dir ~/.voxloom-dev --public-origin http://127.0.0.1:47821
```

Create an invite in the console, register a workbench user, open that
account's console → KnowLoom MCP reachable on a unique loopback port, token
not shown.

## 7. Non-goals

- Document upload UI, zip, third-party MCP import.
- Changing Agent `knowloomKbs` semantics (still the query scope **inside**
  that account's catalog).
- Embedding or launching KnowLoom from the account worker.
