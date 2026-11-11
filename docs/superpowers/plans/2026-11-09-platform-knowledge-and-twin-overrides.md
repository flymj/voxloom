# Platform Knowledge Sharing and Digital Twin Overrides Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an operator share platform-owned KnowLoom knowledge bases with authorized personal accounts, and let each digital twin inherit or independently replace its Agent's knowledge selection without changing the Agent or another twin.

**Architecture:** Extend the existing knowledge provisions/entitlements pipeline with an explicit platform source; do not introduce another sharing registry. Resolve Agent defaults, twin selection and group disclosure authorization as separate layers, freeze the resulting scope at trusted admission, and revalidate it through the existing per-run knowledge lease. Reuse the existing visible-knowledge catalog, KB picker, resource confirmation and offline database migration infrastructure.

**Tech Stack:** TypeScript, Bun, bun:sqlite, Zod 3, the existing DOM-based Console V2 client, the embedded Flyclaw Runtime through the production executor link, and a narrowly scoped Python/pytest KnowLoom supervisor companion.

---

**Status:** Planned only. The product direction was approved on 2026-11-09; implementation, commits, deployment, live authorization changes and service restarts are not authorized by the request to write this plan.

**Inspected baseline:** `ca1ed92d` on `codex/twin-message-organization`. Recheck HEAD and file contents before execution; line numbers below identify inspected anchors, not permanent patch offsets.

## 1. Approved behavior and implementation decisions

| ID | Required behavior |
| --- | --- |
| R1 | The operator can select KBs from the platform's own KnowLoom source and grant them to existing platform user groups in one configuration flow. |
| R2 | An authorized personal account can see and select those KBs; an unauthorized account cannot discover their metadata or retrieve their contents. Sharing is read-only, not ownership transfer. |
| R3 | Agent and twin editors use one visible catalog and one KB picker. Platform and account sources remain distinguishable even when bare KB IDs collide. |
| R4 | A new twin defaults to `inherit`: its selected set follows the current Agent defaults. |
| R5 | Entering `custom` initializes an editable draft from the Agent's current selection. Saving persists a complete independent set, not additions/removals relative to the Agent. |
| R6 | `custom` with an empty array explicitly disables knowledge. Only `inherit`/Restore default returns to the Agent defaults. |
| R7 | Customizing one twin never modifies the Agent, another twin, model settings, skills or MCP configuration. Custom refs may include authorized KBs absent from the Agent defaults. |
| R8 | Existing group authorizations do not expand during upgrade. The current group-level KB subset remains a disclosure boundary, not a second name for the twin override. |
| R9 | Withdrawal, account disablement, source changes and configuration drift cannot leave a usable stale lease. Missing authorization is not silently replaced by Agent defaults or a different source. |
| R10 | Migration, restart, queued requests, active runs, confirmations and retained workspace context preserve the authority boundary. |
| R11 | Operator sharing → personal visibility → Agent/twin selection → a real production-path retrieval is the acceptance unit; a green picker test alone is insufficient. |

### Selection and group authorization

The selection belongs to the **twin instance**, not an individual conversation group:

```ts
export type TwinKnowledgeSelection =
  | { mode: "inherit" }
  | { mode: "custom"; kbRefs: string[] };
```

Keep the existing `shareScope.knowledge.items` storage shape and extend it narrowly:

```ts
export interface TwinGroupKnowledgeGrant {
  items: string[];
  mode?: "subset" | "follow_twin";
}
```

- An absent `knowledge` field, or a legacy field without `mode`, means `subset`; absent items mean an empty subset. Never reinterpret old absence as inheritance.
- `subset` permits only `selectedRefs ∩ items`. Items no longer selected by the twin remain visible as inactive authorizations; they do not re-add a KB.
- `follow_twin` permits the twin's selected set, including later changes. It is a new **explicitly confirmed** group authorization and stores `items: []`; it is never inferred from an empty array.
- New groups remain disabled and default to an empty subset. Their enable/setup flow offers an explicit choice to authorize the twin's knowledge, with the currently effective names and the future-follow behavior explained.
- Existing groups keep their exact `scope_json` bytes and fingerprints during migration. Reading an old grant supplies semantic defaults in memory; it does not normalize and rewrite historical authority.
- This keeps the easy path available without turning a database upgrade or an unrelated skill-sharing edit into permission to expose knowledge to a group.

The resolution order is:

```text
Agent defaults ──┐
                 ├─ twin inherit/custom ─ selected refs
Custom full set ─┘                         │
                                          ├─ group subset/follow permission
                                          └─ current source entitlement
                                                   │
                                      frozen per-run effective refs
                                                   │
                                     scoped read-only KnowLoom lease
```

### Precise edge semantics

1. Inherit follows Agent edits for **new admissions**, not by mutating an already admitted request. A changed selection/authority fences an in-flight read and stale delivery; a new task obtains a new snapshot.
2. A custom draft is copied only when entering custom mode. Rerender, catalog refresh and Agent edits do not reseed it. Cancel restores the saved selection; restore-default is a normal dirty change until saved.
3. Switching Agents while inherited shows the new defaults. Switching while custom preserves the explicit refs, revalidates access and shows the retained selection. Never silently clear or repopulate custom refs.
4. A saved but unavailable ref remains visible with a reason and can be removed. Do not rewrite configuration merely because a catalog request timed out. A catalog failure is not a proven empty catalog.
5. If an **effective** requested ref is no longer authorized or its required source cannot be proved, fail knowledge preparation and do not dispatch a partial-answer run. Intentionally excluded group-subset refs do not cause failure.
6. A live lease, once fenced, cannot revive when permission is restored. A new admission is required.
7. Source deletion/withdrawal removes access but does not delete KB data or erase historical Agent/twin configuration.
8. Knowledge configuration changes create a new twin knowledge workspace partition. Do not expose files produced with a broader previous KB scope to the new, narrower scope. Historical files remain owner-visible rather than being destructively deleted.

### Explicit non-goals

No Agent cloning, new retrieval engine, KB copying, shared write access, new public KnowledgeShare (`s:`) semantics, new model/skill/MCP override system, arbitrary external-source administration, automated group messages, production migration, deployment or remote push is part of plan creation. Existing personally configured `u:` sources remain usable only under their current owner-side authorization rules.

## 2. Current implementation: evidence and reuse

- `src/config/provisions.ts:87-109`: root knowledge provisions currently have only an account source; tenant copies contain allowlisted bearer credentials.
- `src/knowledge/knowledge-admin-api.ts:61-130`: upsert and source catalog require an enabled account UUID. The platform root is not a valid source.
- `src/admin/console/client/features/provisions/index.ts:166-211`: the existing editor chooses account-source KBs but sends the operator to a separate user-group page to edit recipients.
- `src/admin/console/client/features/knowledge/platform.ts:5-39`: the platform page is a catalog with Refresh and Configure Agent, not a sharing editor.
- `src/knowledge/endpoint.ts:135-173`: `s:` sources live in the root credential store and represent account-to-platform/group lending. They are not personal entitlements. Personal provisioned sources use `p:<knowledgeId>/<kbId>`.
- `src/accounts/personal-tools/digital-twin/instances.ts:8-15,28-30,50-70`: the twin instance has no knowledge override; groups persist `scope_json` and have revision checks.
- `src/accounts/personal-tools/digital-twin/instance-host.ts:52,64`: the catalog and share-plan constrain knowledge to Agent defaults.
- `src/accounts/personal-tools/digital-twin/instance-service.ts:27,38-43`: strict DTO construction is a second boundary. In particular, the group serializer currently does not carry knowledge through every group read/update path; round-trip tests must exercise the real producer.
- `src/accounts/personal-tools/service.ts:2469-2476`: execution intersects group refs with Agent refs and clears knowledge when the group has no selection.
- `src/knowledge/personal-knowledge.ts:123-128`: lease preparation independently enforces captured and live Agent KB membership. Changing only the Console or run input cannot implement an override.
- `src/knowledge/personal-knowledge.ts:147-178`: a special injected platform source exists outside ordinary tenant provisions. It must not survive as a way around the new entitlement rules.
- `src/accounts/personal-tools/control-store.ts:642-736`: normal startup only accepts schema 36; upgrades require the offline gate. Extend that boundary rather than doing a lazy `ALTER TABLE` in a store constructor.
- `src/accounts/personal-tools/service.ts:2849,2892`: `inProcessForTests` is explicitly test-only. Production personal/twin runs use the executor link even when that executor embeds Runtime locally.
- `src/accounts/personal-tools/workspace-scope.ts:23-25`: twin workspaces currently partition by group sharing fingerprint, but not by a new instance-level knowledge override.

## 3. Work packages and file ownership

Package A delivers platform-to-personal sharing and ordinary Agent use. Package B delivers twin overrides using an already entitled local/provisioned source. Package C verifies them together. A and B are independently testable, but this request is not complete until C passes.

Implementation workers must not edit the same shared worktree concurrently. In particular, `src/admin/console-server.ts`, `src/accounts/personal-tools/service.ts`, `src/config/provisions.ts` and Console DTO files are integration-owned. No worker commits, runs the full suite or performs temporary mutations in a shared tree; the coordinator owns those actions when separately authorized.

**New focused modules planned:**

| Path | Responsibility |
| --- | --- |
| `../knowloom/knowloom/core/supervise/token_authority.py` | Explicit platform/account token-registry identity and conditional issue/revoke; no root MCP auto-start. |
| `src/knowledge/knowledge-provision-source.ts` | Canonical platform/account source identity and legacy source decoding; no network or credential ownership. |
| `src/accounts/personal-tools/digital-twin/knowledge-selection.ts` | Pure schemas and resolution of twin selection plus group disclosure mode. |
| `src/accounts/personal-tools/digital-twin/knowledge-authority.ts` | Trusted persisted-request/instance/group snapshot construction and comparison; no HTTP caller can supply an authority callback. |
| `src/accounts/personal-tools/digital-twin/knowledge-migration.ts` | The explicit 36→37 migration and its policy fingerprint. |
| `src/admin/console/client/features/knowledge/provision-editor.ts` | Shared operator editor used by the platform knowledge page and existing supply page. |
| `src/admin/console/client/features/personal-account/twin-knowledge.ts` | Instance-level inherit/custom editor and read-only effective-selection summary. |
| `scripts/live-twin-knowledge-gate.ts` | Self-contained seeded fixture and real-DOM acceptance gate, with no production defaults. |

**Existing modules to extend, not replace:** provisions, provisioner, knowledge admin/catalog APIs, personal knowledge leases, Console server composition, the KB picker/managed-knowledge view, twin stores and HTTP schemas/services/hosts, resource confirmation, admission and executor dispatch, workspace scoping, offline upgrade/quarantine policy and their tests. Each task below owns an explicit subset.

## 4. Execution rules

- Do not execute this plan until the user authorizes coding. Do not interpret approval of this document as permission to publish or modify live grants.
- At implementation start, create an isolated worktree under the workspace using `superpowers:using-git-worktrees`; preserve sibling Runtime dependencies and run `bun install --frozen-lockfile` there. Do not create executable fixtures under a host-blocked temporary directory.
- Record clean-baseline results before patching. Use `superpowers:test-driven-development` for each implementation task: add the named failing assertion, run its focused test, implement the stated behavior, rerun the same test, then inspect the diff.
- The code blocks below specify proposed contracts or targeted insertions, not files already implemented. Reuse each named test file's real fixture, or add the explicitly named new fixture module; do not replace the production producer with a mock that directly returns the expected DTO.
- Each task is a review/checkpoint unit. Commit only after explicit authorization. Stage its exact paths, inspect current branch and staged diff, use repository hooks, and never push as part of an automatic task step. If publication is later requested, follow the repository's separate-history dual-remote procedure.
- Two review stages are mandatory before release: requirement/authority review, then implementation/quality review. Mutations are run only in an isolated test tree and must be reverted before the final verification.

## 5. Package A — platform knowledge sharing

### Task 1: Add the missing KnowLoom token-authority contract

**Dependencies:** Implementation authorization for this companion change in `../knowloom`. This is a real dependency, not an API assumed to exist.

**Files:**
- Create: `../knowloom/knowloom/core/supervise/token_authority.py`
- Modify: `../knowloom/knowloom/core/supervise/http.py`
- Modify: `../knowloom/knowloom/core/supervise/runtime.py`
- Modify: `../knowloom/knowloom/core/supervise/layout.py`
- Modify: `../knowloom/knowloom/cli/supervise.py`
- Reference: `../knowloom/knowloom/cli/mcp.py:266-275`, `../knowloom/knowloom/mcp/http_auth.py`
- Test: `../knowloom/tests/test_supervise.py`
- Test: `../knowloom/tests/test_supervise_token_framing.py`
- Test: `../knowloom/tests/test_supervise_mcp_integration.py`
- Create test: `../knowloom/tests/test_platform_token_authority.py`

**Reason for a companion task:** The inspected supervisor only handles `/v1/tenants/{uuid}/tokens`; its layout only resolves `users/{uuid}/knowloom`. An ordinary MCP started with `--token-file` can read an adjacent restricted-token registry, but there is no platform-root issuance API. Do not send `platform` as a tenant UUID, copy a root bearer to users, introduce an unauthenticated fallback, or start KnowLoom from VoxLoom.

- [ ] **Step 1 — Establish executable contract tests before implementing routes.** Extend the existing supervisor fixtures with a platform token file and a matching running MCP endpoint. Test the following proposed response shape; this is a new contract, not an observed live response:

```json
{
  "schema": "knowloom.token-authority.v1",
  "source": { "kind": "platform" },
  "authority_id": "opaque-persisted-token-store-generation",
  "mcp_url": "http://127.0.0.1:8111/mcp/",
  "restricted_tokens": true
}
```

New read-only routes: `GET /v1/platform/authority` and `GET /v1/tenants/{accountId}/authority`. Both require the existing supervisor authentication header. The account route must not create or start a missing tenant just to answer a capability probe.

Also expose supervisor-only `GET /v1/platform/tokens/{principal}/metadata?authority_id={expectedAuthorityId}` and the corresponding tenant route. Return `{authority_id,principal,kb_ids,token_sha256}` without bearer bytes, or a matching-authority 404. This read-only metadata is needed to prove provenance of a legacy issuance before assigning it a new authority identity; do not guess legacy provenance from KB names or a URL.

- [ ] **Step 2 — Run the red tests.** Working directory: `../knowloom`.

```bash
python3 -m pytest tests/test_platform_token_authority.py tests/test_supervise_token_framing.py -q
```

Expected before implementation: new contract assertions fail because the routes/authority metadata are absent; existing framing tests still pass. If the interpreter/dependencies are unavailable, report that environment gap instead of claiming a contract pass.

- [ ] **Step 3 — Implement one token-authority adapter, then expose platform and tenant paths through it.** Add these platform routes; extend existing tenant issue/revoke routes with the same optional conditional-authority checks without breaking unrelated legacy callers:

```text
POST /v1/platform/tokens
  { principal, kb_ids: [bareKbId], expected_authority_id }
  -> 201 { token, principal, authority_id }

DELETE /v1/platform/tokens/{principal}?authority_id={expectedAuthorityId}
  -> 200 { revoked: true, authority_id }
  -> 404 only for an absent principal under the matching authority
  -> 409 for a different authority identity
```

A new VoxLoom provisions client always sends the authority precondition, including on account-source routes. Platform issuance rejects `kb_ids: "*"`, empty sets, duplicates and non-bare IDs. GET never returns any bearer. Persist a stable authority identity beside the configured token registry; regenerate it only for an intentional replacement of that registry, not on a normal restart or each token write. Reuse the existing private-file, atomic-write, framing, symlink rejection and constant-time supervisor-auth rules. DELETE must compare identity **before** treating an absent principal as success.

- [ ] **Step 4 — Wire explicit platform endpoint configuration.** Add paired supervisor CLI inputs `--platform-token-file` and `--platform-mcp-url`; require both or neither. They refer to an already managed operator deployment, not an invented tenant directory. The configured root MCP must use that token file/registry; validate the integration with a restricted-token `list_kbs` request in the controlled fixture. An unconfigured or incompatible source returns a specific unavailable result and does not issue. Never launch another root MCP as a side effect of the new API.

- [ ] **Step 5 — Run the green and isolation matrix.** Use an actual `McpCredentials`-backed fixture, not just an HTTP mock: a minted token sees only the selected KB; it cannot read a second KB with the same name in a different source, call a write tool or act as the supervisor. Revoke removes access; restart retains the same authority; changed authority makes a conditional revoke fail without deleting anything in the replacement store. Unknown/malformed routes, unauthenticated requests and body framing regressions remain denied.

```bash
python3 -m pytest tests/test_platform_token_authority.py tests/test_supervise.py tests/test_supervise_token_framing.py tests/test_supervise_mcp_integration.py -q
```

Expected: all pass. Record the paired contract revision; do not deploy it during plan creation. Review checkpoint: `feat(knowledge): add conditional platform token authority`.

### Task 2: Introduce canonical provision-source types and the strict supervisor client

**Files:**
- Create: `src/knowledge/knowledge-provision-source.ts`
- Modify: `src/config/provisions.ts:87-109,190-197` and its knowledge presenters/mutators
- Modify: `src/knowledge/supervise-client.ts:115-143`
- Modify: `src/knowledge/endpoint.ts` source endpoint resolution
- Test: `tests/knowloom-supervise-client.test.ts`
- Test: `tests/knowloom-endpoint.test.ts`
- Test: `tests/knowledge-provisioner.test.ts`
- Create test: `tests/knowledge-provision-source.test.ts`

- [ ] **Step 1 — Write source normalization tests.** The new focused module exports the following canonical source/schema; `decodeKnowledgeProvisionSource` accepts the old persisted account shape only at the read boundary:

```ts
export type KnowledgeProvisionSource =
  | { kind: "platform" }
  | { kind: "account"; accountId: string };

export function knowledgeSourceKey(source: KnowledgeProvisionSource): string {
  return source.kind === "platform" ? "platform" : `account:${source.accountId}`;
}
```

```ts
import { expect, test } from "bun:test";
import { decodeKnowledgeProvisionSource, knowledgeSourceKey } from "../src/knowledge/knowledge-provision-source.ts";

test("legacy accounts normalize without inventing a platform account", () => {
  const accountId = "11111111-1111-4111-8111-111111111111";
  expect(decodeKnowledgeProvisionSource({ accountId })).toEqual({ kind: "account", accountId });
  expect(decodeKnowledgeProvisionSource({ kind: "platform" })).toEqual({ kind: "platform" });
  expect(knowledgeSourceKey({ kind: "platform" })).toBe("platform");
  expect(() => decodeKnowledgeProvisionSource({ kind: "platform", accountId })).toThrow();
  expect(() => decodeKnowledgeProvisionSource({ accountId: "platform" })).toThrow();
});
```

- [ ] **Step 2 — Run red.** `bun test tests/knowledge-provision-source.test.ts tests/knowloom-supervise-client.test.ts`. Expect the new normalization/client cases to fail, not existing account tests to be deleted.

- [ ] **Step 3 — Implement strict normalization and propagate canonical source.** Use a strict discriminated Zod union for new writes; old `{accountId}` is decoded on disk reads, not emitted by new DTOs. Replace `KnowledgeProvisionDTO.sourceAccountId` with `source`; update all actual consumers, including the groups-page duplicate DTO. Keep personal shared-provision DTOs free of root credentials. Source endpoint resolution must respect the existing effective settings/endpoint precedence, not blindly assume a root `endpoint.json` exists.

- [ ] **Step 4 — Add a typed authority-aware issuer port.** Keep old exported tenant functions for existing account-lending clients. New provisions use this explicit host-only contract:

```ts
export interface KnowledgeTokenAuthority {
  source: KnowledgeProvisionSource;
  authorityId: string;
  issuerOrigin: string;
  mcpUrl: string;
}
export interface KnowledgeProvisionIssuer {
  describe(source: KnowledgeProvisionSource): Promise<KnowledgeTokenAuthority | null>;
  inspect(authority: KnowledgeTokenAuthority, principal: string): Promise<{ state: "found"; tokenDigest: string; kbIds: string[] } | { state: "absent" } | null>;
  issue(authority: KnowledgeTokenAuthority, principal: string, kbIds: readonly string[]): Promise<{ token: string; authorityId: string } | null>;
  revoke(authority: KnowledgeTokenAuthority, principal: string): Promise<boolean>;
}
```

Validate the observed Task 1 schema, loopback supervisor origin, source identity, exact normalized MCP URL and echoed authority. Mismatched/absent capability, malformed body, 409, redirect and timeout return unavailable; never create success by replacing a null bearer with the literal `platform`. Preserve cancellation, request deadlines and secret-free diagnostics.

- [ ] **Step 5 — Run green.** `bun test tests/knowledge-provision-source.test.ts tests/knowloom-supervise-client.test.ts tests/knowloom-endpoint.test.ts`; then `bun run typecheck:server`. Expected: all pass. Review checkpoint: `feat(knowledge): model platform provision sources explicitly`.

### Task 3: Make provision issuance and revocation source-safe and restart-safe

**Files:**
- Modify: `src/knowledge/knowledge-provisioner.ts:21-58,85-101,149-179,183-272`
- Modify: `src/config/provisions.ts` shared-view distribution
- Modify: `src/admin/console-server.ts` provisioner construction and reconciliation lifetime
- Test: `tests/knowledge-provisioner.test.ts`
- Test: `tests/knowledge-sharing-e2e.test.ts`

- [ ] **Step 1 — Extend the real `fixture()` in `tests/knowledge-provisioner.test.ts`.** Give fake issuers independent source identities, an authority-generation switch, independent issue/revoke failures, and call logs. First add assertions that currently fail: platform source needs no source-user row; same knowledge ID/KB IDs with a different source cannot hydrate; failed old-source revoke cannot be overwritten by a new issuance; source disablement removes entitlement before the next scheduled reconcile.

- [ ] **Step 2 — Run red.** `bun test tests/knowledge-provisioner.test.ts`. Expect targeted source-transition failures. Keep the existing never-distribute-root-token assertions.

- [ ] **Step 3 — Replace the single ambiguous issuance row with versioned active/pending state.** Keep root state secret-free and tenant credential files private. Required record content:

```ts
export interface KnowledgeIssuanceRecord {
  issuanceId: string;
  accountId: string;
  knowledgeId: string;
  source: KnowledgeProvisionSource;
  authority: KnowledgeTokenAuthority;
  principal: string;
  tokenDigest: string;
  kbIdsDigest: string;
  state: "issuing" | "active" | "revoke_pending";
}
```

Write state schema version 2 with `records` keyed by `issuanceId`, `current` pointers keyed by `accountId|knowledgeId`, and `legacyPending` keyed by the same account/knowledge key. Each `legacyPending` value retains `{accountId,knowledgeId,sourceAccountId,tokenDigest,kbIdsDigest,reason:"legacy_issuer_unverified"}` until provenance is proved; do not fabricate the required authority of a new-style record. Do not overwrite revocation debt. Principal format: `voxloom:{accountId}:{knowledgeId}:{issuanceId}`, under the existing 200-character principal bound. Write the `issuing` intent before the external request. If the response/write outcome is uncertain, revoke that exact principal before retrying; restart must not forget the intent. Only `active` records with matching desired source, authority, KB digest and tenant token digest can hydrate or count as distributed.

- [ ] **Step 4 — Implement fail-closed transition ordering.** On removal, source/endpoint/authority change or KB change: withdraw local entitlement first, persist the old `revoke_pending` record, conditionally revoke at its recorded issuer, then issue a new generation. Choose sequential replacement: do not expose the replacement while revocation of its predecessor is unresolved. A restoration of user-group membership creates a fresh generation after old revocation, not reuse of a withdrawn token. Source labels alone do not rotate credentials. A stale/unreadable state file must not be treated as empty and then overwritten; report blocked recovery and retain evidence.

Legacy state v1 is decoded explicitly: old account-only records are put through source verification and revoke/reissue, not guessed into a new platform source. Derive their existing principal with the old `knowledgePrincipal(accountId, knowledgeId)`; call authenticated `inspect` at the configured account authority and compare returned token digest and exact KB set with both the legacy row and the tenant credential file. Only a full match permits recording that authority and conditionally revoking/reissuing. A missing/mismatched record is not proof that the historical token was revoked: retain a blocked legacy record, withdraw local access, and report `legacy_issuer_unverified`. Resolving that case requires explicit operator identification/retirement of the historical issuer, not an automatic acknowledgement. Never silently mark an unverified old token as revoked.

- [ ] **Step 5 — Run restart/failure green tests.** Add crashes after intent persistence, after issuance but before tenant-file update, and after local withdrawal but before remote revoke. Restore a new provisioner instance over the same fixture files and prove no forgotten principal or usable stale entitlement. Test 403/404/409/503 separately: 404 is success only after authority identity matched. Unauthorized metadata requests must not reach the old source.

```bash
bun test tests/knowledge-provisioner.test.ts tests/knowledge-sharing-e2e.test.ts
```

Expected: all pass; the E2E fixture is local and controlled, not evidence about deployed KnowLoom. Review checkpoint: `fix(knowledge): preserve source-bound issuance and revocation state`.

### Task 4: Extend operator APIs and make all personal `p:` access use entitlements

**Files:**
- Modify: `src/knowledge/knowledge-admin-api.ts`
- Modify: `src/knowledge/knowledge-visible-api.ts`
- Modify: `src/knowledge/personal-knowledge.ts:123-178,209-235`
- Modify: `src/admin/admin-service.ts:813-833` and visible-knowledge handling
- Modify: `src/admin/console-server.ts:1030-1034,1123-1135` and TwinHost construction
- Test: `tests/knowledge-admin-api.test.ts`
- Test: `tests/personal-knowledge-scope.test.ts`
- Test: `tests/personal-knowledge-authority.test.ts`
- Test: `tests/knowledge-sharing-e2e.test.ts`

- [ ] **Step 1 — Write operator contract and personal-access denial tests.** Reuse the `fixture()`/`call()` in `tests/knowledge-admin-api.test.ts`; add an operator-visible platform-source catalog and matching authority fixture. The canonical upsert is:

```json
{
  "expectedRevision": 1,
  "label": "Platform manuals",
  "source": { "kind": "platform" },
  "kbIds": ["manual"],
  "groupIds": ["readers-group"]
}
```

The path stays `PUT /api/admin/v1/provisions/knowledge/{knowledgeId}`. Use `GET /api/admin/v1/knowledge/catalog?source=platform` for root, and `?source=account&accountId={uuid}` for accounts; retain the old account-only catalog query as a read adapter. Return `{source,kbs,sharing:{available,reason}}` without credentials. A platform catalog can be readable while issuance is unavailable; show that fact rather than falsely advertising share readiness.

- [ ] **Step 2 — Run red.** `bun test tests/knowledge-admin-api.test.ts tests/personal-knowledge-scope.test.ts`.

- [ ] **Step 3 — Implement authenticated source validation and revision CAS.** Validate source ownership/kind, exact bare KB IDs in a successfully obtained source catalog, unique KB/group arrays, known recipient groups and current issuer capability before accepting a new sharing selection. Never query an arbitrary caller-supplied URL. Compare `expectedRevision` inside `mutateProvisionsRoot` and return 409 without mutation on drift; require it for writes/deletes and update in-repository callers. A source-catalog/authority failure is 503, not an empty successful selection. An unchanged saved unavailable ref can be displayed or removed, but cannot be added/regranted as if currently available.

- [ ] **Step 4 — Remove the special injected-platform authorization bypass.** Delete the startup all-platform-KB snapshot and the `PersonalKnowledgeOptions.platform` escape hatch after tests use proper provisions. Every personal `p:` ref must pass the same desired-group entitlement, issuance identity and current-source checks. Preserve platform Agent **channel** self/installation-lending behavior; do not accidentally apply personal-account rules to `s:` channel grants. Both `listVisibleKnowledge` and `queryVisibleKnowledge` must use live entitlements, not raw stale tenant copies that linger before reconcile. Pass a trusted current-source resolver through `KnowledgeVisibleContext` at account-worker/root composition boundaries; do not accept it from the browser. Revalidate before upstream access and after an awaited catalog/query response so withdrawn source metadata is not returned from an in-flight probe. At each protected read, recheck the source identity, current group membership and matching active issuance.

An existing Agent ref `p:platform/manual` is retained as configuration, but it grants nothing on its own. The operator can create a real root provision with knowledge ID `platform` and explicitly choose recipient groups, preserving refs without auto-granting users. An existing account-source provision with that ID remains its own source; do not reinterpret or overwrite it. Flag this collision during rollout review and require an explicit reference/source migration.

- [ ] **Step 5 — Run green and regressions.** The former test asserting platform access without a provision must now assert denial. Add the corresponding successful provisioned case and a revoked-mid-response case. Verify same-name `manual` in self/platform/account sources cannot be substituted, and root bearer bytes never appear in personal catalogs, DTOs, traces or executor wire payloads.

```bash
bun test tests/knowledge-admin-api.test.ts tests/personal-knowledge-scope.test.ts tests/personal-knowledge-authority.test.ts tests/knowledge-sharing-e2e.test.ts
bun run typecheck:server
```

Expected: all pass. Review checkpoint: `feat(knowledge): expose authorized platform provisions to personal accounts`.

### Task 5: Provide one operator sharing editor in both existing entry points

**Files:**
- Create: `src/admin/console/client/features/knowledge/provision-editor.ts`
- Modify: `src/admin/console/client/features/knowledge/platform.ts`
- Modify: `src/admin/console/client/features/provisions/index.ts:166-223`
- Modify: `src/admin/console/client/features/groups/index.ts` source DTO/presenter
- Test: `tests/console-client/provisions.test.ts`
- Create test: `tests/console-client/platform-knowledge.test.ts`
- Reference: `tests/console-client/support/feature-harness.ts`, `tests/console-client/support/app-harness.ts`

- [ ] **Step 1 — Add red DOM tests.** From `#supply/knowledge`, select platform KBs, choose a recipient group, save, and assert the Task 4 request body including `source` and the captured revision. Exercise the same editor from the existing supply page; it must not require navigation to the groups page. Add stale-revision, endpoint-unavailable, empty-group draft, source-switch and dirty-leave cases.

- [ ] **Step 2 — Run red.** `bun test tests/console-client/platform-knowledge.test.ts tests/console-client/provisions.test.ts`.

- [ ] **Step 3 — Extract the existing form, not a second business implementation.** Use this editor contract, with the existing FeatureContext request/dialog/guard mechanism:

```ts
export interface KnowledgeProvisionDraft {
  knowledgeId: string;
  label: string;
  source: KnowledgeProvisionSource;
  kbIds: string[];
  groupIds: string[];
  expectedRevision: number;
}
```

Both callers load the same root provisions revision. Source selection includes platform and enabled account sources; keep an existing disabled source visible as unavailable. Missing selected KBs remain visible/removable. Recipient-group checkboxes and affected-account counts belong in this editor; groups stay the only grant mechanism. Empty recipient groups save an unpublished/no-recipient configuration only after the summary says so. Empty KB lists are rejected; withdrawal uses the explicit delete action.

- [ ] **Step 4 — Preserve interaction and concurrency semantics.** Snapshot the original draft before loading a source. Source changes clear source-specific KB choices in the draft with a visible explanation; they do not mark the whole form clean. Handle 409 by retaining the draft and requiring a reload/review, not retrying the write. Render separate `not shared`, `pending issuance`, `shared to N accounts`, `revoke pending`, and `source unavailable` facts backed by server state. Do not display a saved row as successfully distributed merely because PUT succeeded. Extend the operator-only `KnowledgeProvisionDTO` with `distribution: {authorizedAccounts:number;activeAccounts:number;pendingIssueAccounts:number;pendingRevokeCount:number;blockedReason:string|null}`; retain `distributedAccounts` as the count of currently valid active grants. Task 3 computes this from current desired membership and issuance records; Task 4 presents it without tokens or credential digests. The UI can show active and pending counts together instead of inventing a single successful state. Use element references or correct CSS escaping for IDs containing `:`; do not rely on stub-DOM permissiveness.

- [ ] **Step 5 — Run green.** `bun test tests/console-client/platform-knowledge.test.ts tests/console-client/provisions.test.ts`; `bun run typecheck:console`. Expected: both entry points emit the same contract and preserve the same dirty/CAS behavior. Review checkpoint: `feat(console): configure knowledge sharing at the platform library`.

### Task 6: Reuse the visible catalog and preserve unavailable personal selections

**Files:**
- Modify: `src/admin/console/client/ui/kb-picker.ts`
- Modify: `src/admin/console/client/features/managed-knowledge/sources.ts`
- Modify: `src/admin/console/client/features/managed-knowledge/view.ts:515-534,634`
- Modify: `src/admin/console/client/features/agents/model.ts` only where catalog state/validation is shared
- Test: `tests/console-client/managed-knowledge.test.ts`
- Test: `tests/console-client/agents.test.ts`
- Test: `tests/console-client/library-leave.test.ts`

- [ ] **Step 1 — Add red cases to existing fixtures.** Return entitled `p:docs/manual`, self `manual` and another provision's `manual`. Assert three distinct refs; personal shared detail is read-only. After a successful catalog load, make the next load 503 and assert the saved selection and last-known rows remain, visibly stale, rather than disappearing.

- [ ] **Step 2 — Run red.** `bun test tests/console-client/managed-knowledge.test.ts tests/console-client/agents.test.ts tests/console-client/library-leave.test.ts`.

- [ ] **Step 3 — Tighten the common catalog parser and state handling.** Reject malformed source kinds, duplicate refs, inconsistent ref/source IDs and invalid field types. Preserve the 16-ref Agent/twin limit. Treat successfully absent KBs differently from a failed/partial source probe. Read-only shared rows reuse the existing `provisioned` rendering; do not make a second library screen. Invalid saved refs appear as unavailable choices that can be removed; they are never silently rewritten.

- [ ] **Step 4 — Verify the real Agent save producer.** Use the normal editor/save path, not a hidden textarea or hand-constructed patched Agent. The request must still contain only changed fields and `expectedRevision`; adding an unentitled shared ref is rejected server-side. Keep unrelated Agent model/skill/MCP fields byte-equivalent.

- [ ] **Step 5 — Run green.** Rerun the Task 6 test command and `bun run typecheck:console`. Expected: all pass. Package A checkpoint requires Tasks 1–6 plus an actual authorized ordinary Agent retrieval through the controlled executor fixture. Review checkpoint: `fix(console): preserve source-aware knowledge selection state`.

## 6. Package B — independent digital twin knowledge selection

### Task 7: Define and test the pure inheritance/override policy

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/knowledge-selection.ts`
- Modify: `src/accounts/personal-tools/digital-twin/model.ts:6-11`
- Modify: `src/accounts/personal-tools/digital-twin/share-scope.ts:8-25`
- Reference: `src/knowledge/kb-ref.ts`
- Create test: `tests/personal-digital-twin-knowledge-selection.test.ts`
- Test: `tests/personal-digital-twin-instance-share-scope.test.ts`

- [ ] **Step 1 — Write a complete red table test for resolution.** Export `resolveTwinKnowledgeSelection` from the new module. Its return type is `{selectedRefs:string[];effectiveRefs:string[]}`; validation occurs through the same module's exported strict schemas before resolution.

```ts
import { expect, test } from "bun:test";
import { resolveTwinKnowledgeSelection } from "../src/accounts/personal-tools/digital-twin/knowledge-selection.ts";

test("inherit, explicit empty and subset disclosure are different states", () => {
  const agent = ["manual", "p:docs/common"];
  expect(resolveTwinKnowledgeSelection(agent, { mode: "inherit" }, { mode: "follow_twin", items: [] }))
    .toEqual({ selectedRefs: agent, effectiveRefs: agent });
  expect(resolveTwinKnowledgeSelection(agent, { mode: "custom", kbRefs: [] }, { mode: "follow_twin", items: [] }))
    .toEqual({ selectedRefs: [], effectiveRefs: [] });
  expect(resolveTwinKnowledgeSelection(agent, { mode: "custom", kbRefs: ["p:docs/special"] }, { mode: "follow_twin", items: [] }))
    .toEqual({ selectedRefs: ["p:docs/special"], effectiveRefs: ["p:docs/special"] });
  expect(resolveTwinKnowledgeSelection(agent, { mode: "inherit" }, undefined))
    .toEqual({ selectedRefs: agent, effectiveRefs: [] });
  expect(resolveTwinKnowledgeSelection(agent, { mode: "inherit" }, { items: ["manual", "removed"] }))
    .toEqual({ selectedRefs: agent, effectiveRefs: ["manual"] });
});
```

- [ ] **Step 2 — Run red.** `bun test tests/personal-digital-twin-knowledge-selection.test.ts tests/personal-digital-twin-instance-share-scope.test.ts`.

- [ ] **Step 3 — Implement the pure rule without runtime I/O.** Use `parseKbRef` rather than the existing permissive slash/colon regex. The schemas reject duplicates, more than 16 refs, unknown fields, `inherit` with `kbRefs`, and `follow_twin` with nonempty items. Retain insertion order for display and copy all output arrays. The core algorithm is:

```ts
export function resolveTwinKnowledgeSelection(
  agentRefs: readonly string[],
  selection: TwinKnowledgeSelection,
  grant: TwinGroupKnowledgeGrant | undefined,
): { selectedRefs: string[]; effectiveRefs: string[] } {
  const selectedRefs = [...(selection.mode === "inherit" ? agentRefs : selection.kbRefs)];
  const effectiveRefs = grant?.mode === "follow_twin"
    ? [...selectedRefs]
    : selectedRefs.filter(ref => (grant?.items ?? []).includes(ref));
  return { selectedRefs, effectiveRefs };
}
```

Do not add `mode:"subset"` when normalizing an old scope that did not store it. The old no-knowledge and old items-only fingerprint tests remain byte-identical. New explicit modes participate in the existing fingerprint.

- [ ] **Step 4 — Add and run green edge tests.** Include two twins sharing one Agent; an Agent edit affecting only inherit; custom adding a KB absent from Agent defaults; restore default; order independence for authority hashing but stable UI order; legacy empty authorization; malformed refs and mutation of returned arrays. The 16-ref limit applies to a complete selected set, not separately to additions and defaults.

- [ ] **Step 5 — Review checkpoint.** Rerun both focused files and `bun run typecheck:server`. Expected: all pass, no Agent/store/network changes in this unit. Checkpoint: `feat(twin): define explicit knowledge inheritance and disclosure policy`.

### Task 8: Add instance persistence with a gated 36→37 migration

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/knowledge-migration.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instances.ts`
- Modify: `src/accounts/personal-tools/digital-twin/store.ts` legacy-default adapters
- Modify: `src/accounts/personal-tools/control-store.ts:642-736,841` current-version/startup checks
- Modify: `src/accounts/personal-tools/digital-twin/offline-upgrade-gate.ts:33-56,234-236` current policy/target checks
- Reference: `src/accounts/personal-tools/digital-twin/multi-migration.ts` historical 35→36 migration; do not rewrite its existing behavior
- Create test: `tests/personal-digital-twin-knowledge-migration.test.ts`
- Test: `tests/personal-digital-twin-migration-gate.test.ts`
- Test: `tests/personal-digital-twin-multi-migration.test.ts`
- Test: `tests/personal-digital-twin-offline-gate.test.ts`
- Test: `tests/personal-digital-twin-instance-share-scope.test.ts`

- [ ] **Step 1 — Create a v36 fixture using the historical 35→36 migration.** Store one group with no knowledge, one with an items-only subset, existing drafts, triggers and context. Save exact `scope_json`, group revisions and historical authority bytes. Ordinary startup of the old database must refuse without altering any of them.

- [ ] **Step 2 — Run red.** `bun test tests/personal-digital-twin-knowledge-migration.test.ts tests/personal-digital-twin-migration-gate.test.ts`.

- [ ] **Step 3 — Implement the additive migration.** The migration requires the offline IMMEDIATE transaction and changes only the instance schema plus user version:

```ts
export function migrateTwins36To37(db: Database): void {
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
  if (version === 37) return;
  if (version !== 36 || !db.inTransaction) throw new Error("twin_upgrade_invalid_schema");
  db.exec(`
    ALTER TABLE twin_instances ADD COLUMN knowledge_json TEXT NOT NULL
      DEFAULT '{"mode":"inherit"}' CHECK(json_valid(knowledge_json));
    PRAGMA user_version=37;
  `);
}
```

Export `twinKnowledgeMigrationPolicy()` describing the exact migration implementation for trusted policy hashing. Read/write the new value through the Task 7 schema. Existing instances become inherited **selections**, but existing group grants remain unchanged, so migration itself opens no knowledge. Use explicit INSERT column lists in current instance creation/adapters; do not leave positional INSERTs broken by the new column. Keep the historical migration able to construct v36, then run the new step.

- [ ] **Step 4 — Update every current-version gate coherently.** New empty databases build the historical schema chain through 37; ordinary startup accepts only 37. Offline source support includes the previously supported versions and the explicit 36→37 step; update `personalTwinQuarantineMigration`, the offline default descriptor, version matrix, post-upgrade probes and current-version checks. Preserve OS/process/lease/quiescence requirements and existing pending-runtime quarantine obligations. Do not loosen active-run checks to make migration pass.

- [ ] **Step 5 — Verify safety and rollback characteristics.** The migration is idempotent at v37, rolls back completely on injected failure, refuses unsupported versions/active work and preserves all old group scope bytes. Test fresh database creation, v35→37 via the chain, v36→37 and reopen. Update present-day store fixtures to include the new migration, while retaining standalone historical v35→36 tests. Never change all literal `36` strings indiscriminately.

```bash
bun test tests/personal-digital-twin-knowledge-migration.test.ts tests/personal-digital-twin-migration-gate.test.ts tests/personal-digital-twin-multi-migration.test.ts tests/personal-digital-twin-offline-gate.test.ts tests/personal-digital-twin-instance-share-scope.test.ts
```

Expected: all pass. A v37 production database is not opened by the previous binary. Rollback is a stopped-service restoration of a verified pre-upgrade backup, not `PRAGMA user_version=36`. Review checkpoint: `feat(twin): persist knowledge selection through offline schema 37`.

### Task 9: Expose instance configuration and a source-authorized knowledge catalog

**Files:**
- Modify: `src/accounts/personal-tools/digital-twin/instance-http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-service.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-host.ts`
- Modify: `src/accounts/personal-tools/digital-twin/http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instances.ts`
- Modify: `src/accounts/personal-tools/digital-twin/composition.ts`
- Modify: `src/admin/console-server.ts` catalog/source-authority wiring
- Test: `tests/personal-digital-twin-instance-http.test.ts`
- Test: `tests/personal-digital-twin-instance-service.test.ts`
- Test: `tests/personal-digital-twin-instance-host.test.ts`

- [ ] **Step 1 — Add strict contract and round-trip tests.** The plural instance create defaults `knowledge` to inherit; PATCH accepts an explicit `knowledge` with `expectedRevision`. Omission on PATCH means unchanged, not inherit. Responses from create/list/config/save all include the saved mode. Test these actual payloads through HTTP and the actual service producer:

```json
{ "expectedRevision": 4, "knowledge": { "mode": "custom", "kbRefs": ["p:docs/special"] } }
```

```json
{ "expectedRevision": 5, "knowledge": { "mode": "custom", "kbRefs": [] } }
```

```json
{ "expectedRevision": 6, "knowledge": { "mode": "inherit" } }
```

- [ ] **Step 2 — Run red.** `bun test tests/personal-digital-twin-instance-http.test.ts tests/personal-digital-twin-instance-service.test.ts tests/personal-digital-twin-instance-host.test.ts`.

- [ ] **Step 3 — Extend strict schemas and CAS persistence.** Add `TwinInstance.knowledge`; update create/view/patch serializers together. In the update transaction, validate ownership, DWS identity, archived state, expected revision and the stored selection. A changed knowledge value advances instance revision and invalidates dependent pending confirmation snapshots. Preserve other fields and sibling instances; use the existing instance-changed lifecycle. Unrelated edits can preserve an unavailable saved selection; a new selection must be authorized by the owner's source catalog and entitlement, not be a subset of Agent defaults. Apply preliminary async catalog validation before the transaction and recheck local source/authorization fingerprints under CAS; do not hold a SQLite transaction during network I/O.

- [ ] **Step 4 — Return explicit knowledge context from the existing instance `/resources` response.** Keep the skills/plugins/MCP catalog, but replace the Agent-only knowledge ceiling with:

```ts
export interface TwinKnowledgeContext {
  agentRevision: number;
  agentRefs: string[];
  selection: TwinKnowledgeSelection;
  selectedRefs: string[];
  catalog: { status: "ready" | "partial" | "unavailable"; kbs: VisibleKnowledgeBase[] };
}
```

`VisibleKnowledgeBase` is the existing exported type in `src/knowledge/knowledge-visible-api.ts`; use type-only sharing rather than importing browser code into the host. The client's existing `VisibleKb` is its validated presentation type. Use the same visible-KB DTO as `/knowledge/visible`; this is a projection of the shared catalog, not a separately fabricated platform catalog. If Agent/default data cannot be loaded, do not present `agentRefs:[]` as a successful default. The whole Agent/default context fails explicitly while the independently available tool catalog can remain usable. Remove `platformKnowledge` synthesis from the TwinHost/client. Ensure all group read/update serializers preserve `share.knowledge`, including `instance-service.ts:27`; this must be tested after a separate fresh GET, not only the share-confirm response.

- [ ] **Step 5 — Run green and isolation tests.** Reject another owner's twin, stale CAS, malformed union, unknown fields, >16 refs and forged shared refs. Preserve custom after Agent switch, keep inherit dynamic, keep `custom:[]` through create/save/reload and verify no Agent update API is called. Rerun Task 9 tests plus `bun run typecheck`. Expected: all pass. Checkpoint: `feat(twin): expose instance-level knowledge configuration`.

### Task 10: Extend group confirmation without silently broadening legacy grants

**Files:**
- Modify: `src/accounts/personal-tools/digital-twin/share-plan.ts`
- Modify: `src/accounts/personal-tools/digital-twin/share-scope.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-host.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instance-service.ts`
- Modify: `src/accounts/personal-tools/digital-twin/instances.ts:96-125`
- Modify: `src/accounts/personal-tools/digital-twin/http.ts`
- Modify: `src/accounts/personal-tools/digital-twin/composition.ts` legacy facade and resource checks
- Test: `tests/personal-digital-twin-share-plan.test.ts`
- Test: `tests/personal-digital-twin-instance-share-scope.test.ts`
- Test: `tests/personal-digital-twin-instance-host.test.ts`

- [ ] **Step 1 — Write red plan/confirm tests.** The new canonical request's `knowledge` field is the Task 7 grant object. A legacy array request decodes only to an explicit subset; missing knowledge in a legacy request never selects `follow_twin`. Test follow and subset separately, including knowledge-only scopes with no plugins, MCP or skills.

- [ ] **Step 2 — Run red.** `bun test tests/personal-digital-twin-share-plan.test.ts tests/personal-digital-twin-instance-share-scope.test.ts tests/personal-digital-twin-instance-host.test.ts`.

- [ ] **Step 3 — Bind confirmation to the actual selection and access version.** Extend the planner snapshot with `knowledgeFingerprint` derived from current Agent refs, instance selection, current group grant and source authorization versions. `prepare` re-resolves selected refs and confirms the resulting disclosure; it does not filter against Agent defaults. Existing plugin/MCP proof and the knowledge proof both enter the plan proof. Recompute both at confirmation; reject if the Agent defaults, twin revision, group revision, source entitlement or selected refs changed after preview.

The follow preview must state: `允许本群使用分身当前及以后选择的知识库`; display current effective KB names. Subset preview shows exact refs and names. Empty subset explicitly means no knowledge; follow with a currently empty twin selection is still a distinct, informed future-follow authorization.

- [ ] **Step 4 — Persist and recheck in the existing transaction.** Keep single-use/expiry/owner/group checks and current resource-proof validation. Store the grant in `shareScope.knowledge`, including explicit mode for new requests. Subset items must be among currently selected, authorized refs when newly granted; historical inactive subset entries can be shown/removed without being newly authorized. New follow grants require a ready current knowledge context. Do not let the existing `empty resources` fast path skip knowledge checks merely because plugin/MCP arrays are empty.

- [ ] **Step 5 — Run green mutation-sensitive cases.** Mutate defaults between plan and confirm; revoke a platform group grant; attempt cross-twin token reuse; replay consumed tokens; edit an unrelated skill with a legacy empty knowledge grant. Every stale attempt is rejected and leaves stored scope unchanged. An explicitly confirmed follow grant is the only path that follows later twin additions. Expected: focused files and `bun run typecheck:server` pass. Checkpoint: `feat(twin): confirm knowledge disclosure independently of selection`.

### Task 11: Freeze and enforce trusted per-run knowledge authority end to end

**Files:**
- Create: `src/accounts/personal-tools/digital-twin/knowledge-authority.ts`
- Modify: `src/accounts/personal-tools/model.ts:109`
- Modify: `src/accounts/personal-tools/control-store.ts:2282-2340`
- Modify: `src/accounts/personal-tools/digital-twin/receipts.ts` claim/admission rechecks
- Modify: `src/accounts/personal-tools/service.ts:182-188,1740-1800,2469-2476,3026-3085,3781-3799`
- Modify: `src/knowledge/personal-knowledge.ts` binding authorization only; retain Task 4 source checks
- Modify: `src/accounts/personal-tools/workspace-scope.ts:23-25`
- Modify: `src/admin/console-server.ts` trusted knowledge port wiring
- Test: `tests/personal-digital-twin-instance-admission.test.ts`
- Test: `tests/personal-knowledge-scope.test.ts`
- Test: `tests/personal-knowledge-authority.test.ts`
- Create test: `tests/personal-digital-twin-knowledge-authority.test.ts`

- [ ] **Step 1 — Add red trusted-snapshot tests.** Define the immutable admission snapshot in `knowledge-authority.ts` and reference it from `PersonalRequestSource.digitalTwin.knowledge`:

```ts
export interface TwinKnowledgeSnapshot {
  version: 1;
  selectionMode: "inherit" | "custom";
  selectedRefs: string[];
  effectiveRefs: string[];
  sourceVersions: Record<string, string>;
  fingerprint: string;
}
```

The surrounding stored source already pins owner, identity, twin ID, config/group revisions, Agent identity/revision and group sharing fingerprint. `sourceVersions` contains host-derived non-secret authorization/endpoint identity versions for effective sources, not catalog timestamps or source credentials. Fingerprint the canonical selection mode, sorted selected/effective refs, group grant and source versions. Do not include display labels or a routine catalog refresh timestamp.

- [ ] **Step 2 — Run red.** `bun test tests/personal-digital-twin-knowledge-authority.test.ts tests/personal-digital-twin-instance-admission.test.ts tests/personal-knowledge-scope.test.ts`.

- [ ] **Step 3 — Capture once under trusted admission.** Build the snapshot from current Agent definition, persisted twin selection, persisted group grant and authorized sources, never from a user/model-supplied `requestedKbIds`. Recheck it alongside `#registerTwinAdmission`/receipt claim validation inside the admission transaction. The `active` replay shortcut must not skip knowledge/source equivalence checks. Store it with the request; duplicate intake/restart reuses the original snapshot and task ID rather than recomputing a broader selection.

New admissions always carry a snapshot, even when effective refs are empty. Historical requests without one stay on the old `Agent refs ∩ explicit group items` semantics and may not acquire custom/follow privileges. Configuration/revision drift still rejects their resume; do not backfill historical source authority.

- [ ] **Step 4 — Replace only the twin Agent-subset gate with a trusted binding proof.** Add a host-only `bindingAuthority` option to `PersonalKnowledgeOptions`; ordinary Agent/channel callers retain their current binding checks. The proposed port is:

```ts
export interface TwinKnowledgeBindingAuthority {
  kind: "digital_twin";
  requestId: string;
  accountId: string;
  agentId: string;
  snapshot: TwinKnowledgeSnapshot;
  current(): TwinKnowledgeSnapshot | null;
}
```

`PersonalExecutionWiring.knowledge` receives this proof only from service-owned construction over the persisted request. The proof must match the request owner/Agent/source, require same-owner twin use, and match `requestedKbIds` exactly to `snapshot.effectiveRefs`. A callback returning a set is not permission to bypass Agent ownership, enabled state, source entitlement or a real stored twin binding. No HTTP schema, generic admission payload or executor command accepts this proof.

In `preparePersonalKnowledge.authority()`, an ordinary request still requires captured/live Agent KB membership. A proven twin instead uses its pinned snapshot/current-equivalence check for **binding** membership; all source/issuance/account checks still run. Revalidate before and after awaited access to suppress in-flight responses on revocation or scope changes. An empty effective set skips knowledge lease creation rather than falling through to Agent defaults.

- [ ] **Step 5 — Use one frozen decision through input, dispatch and workspace.** Build twin `GenericRunInput.knowloomKbs` from the stored snapshot, and use the same refs for runtime awareness/counts, the executor grant and `beforeAccess`. Only the existing short-lived scope grant crosses the executor link. Keep `inProcessForTests` tests for input parity, but prove the production path separately. Add the snapshot fingerprint to the twin workspace context tuple; old requests without one retain their prior workspace identity. Never change the connectionScope/receipt/idempotency grammar to achieve partitioning.

Extend `#twinAuthorityLive` and the delivery-current checks so changed knowledge cannot send an already drafted stale answer. Preserve the exact DWS owner/generation, group and Agent revision checks. On mismatch, close the lease and surface a bounded reason; do not restart the task automatically with new refs.

- [ ] **Step 6 — Run green authorization and non-vacuity cases.** Cover custom C outside Agent defaults A/B, custom empty, follow changes on a new admission, subset non-expansion, forged raw refs without proof, wrong-owner proof, source replacement with the same KB ID, revoked/restored membership, changed config during an upstream await, resume/replay, stale draft delivery, and two twins with separate workspace context keys. Assert a positive authorized retrieval really reached the expected upstream token/source and returned source-specific content, then assert the denied retrieval returned none.

```bash
bun test tests/personal-digital-twin-knowledge-authority.test.ts tests/personal-digital-twin-instance-admission.test.ts tests/personal-knowledge-scope.test.ts tests/personal-knowledge-authority.test.ts
bun run typecheck:server
```

Expected: all pass. Checkpoint: `feat(twin): enforce frozen knowledge overrides through scoped execution`.

### Task 12: Add the instance editor and make group disclosure visible

**Files:**
- Create: `src/admin/console/client/features/personal-account/twin-knowledge.ts`
- Modify: `src/admin/console/client/features/personal-account/twin-instance-contract.ts`
- Modify: `src/admin/console/client/features/personal-account/twin-instances.ts`
- Modify: `src/admin/console/client/features/personal-account/digital-twin.ts`
- Reference: `src/admin/console/client/features/personal-account/twin-setup.ts`
- Reuse: `src/admin/console/client/ui/kb-picker.ts`
- Test: `tests/console-client/twin-instances.test.ts`
- Test: `tests/console-client/digital-twin.test.ts`
- Create test: `tests/console-client/twin-knowledge.test.ts`

- [ ] **Step 1 — Write red visible-control tests.** Starting from a real instance DTO and Task 9 knowledge context, click the visible inherit/custom control, remove B, add entitled C, save, and reload. Assert the twin PATCH is the only mutation, Agent defaults stay A/B, and a sibling's saved selection is untouched. Include `custom:[]`, restore-default, initialization failure, dirty reload and stale-CAS cases.

- [ ] **Step 2 — Run red.** `bun test tests/console-client/twin-knowledge.test.ts tests/console-client/twin-instances.test.ts tests/console-client/digital-twin.test.ts`.

- [ ] **Step 3 — Implement the small editor using the existing picker.** Place it next to the instance's Agent binding, not inside each group's resource list. Show `跟随 Agent` with the current default names, and `自定义` with the editable full set. Clicking custom copies current Agent refs once. Disable that transition while the Agent/default read is unavailable; never initialize from the public `/api/auth/v1/agents` summary because that response does not contain full KB selection. Use the trusted Task 9 knowledge context instead.

Expose `恢复 Agent 默认` and show `此分身不使用知识库` for a saved custom-empty state. Keep all assets local and existing Console density/layout conventions. No new top-level route or redesign is needed.

- [ ] **Step 4 — Integrate save/dirty and group summaries.** A save accepts the returned validated revision/config before clearing dirty state; a failed follow-up reload must not make a successful save look unsaved, nor clear an unacknowledged draft. On uncertain write outcome, read actual state before retrying. Group sharing shows selection mode plus actual effective count and separately offers `不使用/指定子集` or explicitly confirmed `跟随分身`. Retain legacy subsets. Display why a group has zero effective KBs even when the twin selects some; provide an in-place route to the existing preview/confirm flow.

Remove the `platformKnowledge` synthesized rows and Agent-only selector filtering. Available choices come from the common catalog. Keep unavailable saved refs visible and removable; do not silently replace selection after a failed load. The existing contextual `编辑 Agent` remains clearly labeled as affecting every twin and is not used by this customization flow.

- [ ] **Step 5 — Run green including real DOM semantics.** Use feature-harness checkbox handling correctly and verify requests after a fresh GET, not just a fake post-save object. Rerun Task 12 tests and `bun run typecheck:console`. In a browser against an isolated fixture, verify controls are visible/reachable, colon-bearing ref IDs do not break selectors, and unsaved navigation stays guarded. Expected: all pass. Checkpoint: `feat(console): customize each digital twin knowledge selection`.

## 7. Package C — integration, reviews and release gates

### Task 13: Prove the usable flow, including negative controls

**Files:**
- Modify: `tests/knowledge-sharing-e2e.test.ts`
- Modify: `tests/personal-digital-twin-e2e.test.ts`
- Modify: `tests/personal-workspace-scope.test.ts`
- Create test: `tests/platform-knowledge-twin-e2e.test.ts`
- Create: `scripts/live-twin-knowledge-gate.ts`
- Reference: `scripts/live-console-gate.ts` real-DOM/CDP utilities and secret handling

- [ ] **Step 1 — Build a controlled full-path fixture before adding more assertions.** Reuse `startAdminConsole`, actual account sessions, the current plural twin API, real provision reconciliation, the executor child and source-specific KnowLoom response envelopes. Extend existing fake supervisor routing only after Task 1's real paired contract tests pass. Use distinguishable source documents: `self/manual = SELF_ONLY`, `p:docs/manual = SHARED_MANUAL`, `p:docs/special = SHARED_SPECIAL`, `p:docs/updates = SHARED_UPDATES`, unauthorized `secret = NEVER_VISIBLE`. In the table below A/B/C/D mean these first four exact refs respectively. The narrow-visibility case grants only `manual`; the twin cases explicitly grant `manual`, `special` and `updates` to Alice's user group, never `secret`. Group events and replies use controlled DWS fixtures; no real DingTalk message is sent.

The new test file must exercise the sequence through real producers:

```text
operator catalog → provision PUT → reconcile → member visible catalog
→ member Agent save → two twin instance creates
→ instance custom PATCH → group share-plan/confirm
→ recorded DWS trigger → trusted admission → executor Runtime
→ knowledge tool call → scoped upstream response → controlled delivery
```

- [ ] **Step 2 — Run the new test red while assembling the fixture.** `bun test tests/platform-knowledge-twin-e2e.test.ts`. A fixture which never reaches an upstream knowledge call is failing, even if the model returns an expected canned phrase.

- [ ] **Step 3 — Implement these observable acceptance cases.** Assert both positive result content and exact upstream/ref/authorization/call counts.

| Case | Setup/action | Required observation |
| --- | --- | --- |
| Authorized visibility | Share only `manual` to Readers; Alice is a member, Bob is not | Alice sees/selects only `p:docs/manual`; Bob neither sees the row nor retrieves it by guessed ref. |
| Default inheritance | Agent selects A/B; twin Alpha inherits; group explicitly follows | Alpha retrieves A/B through the scoped lease. |
| Independent customization | Same Agent; twin Beta selects A/C | Beta retrieves C absent from Agent defaults; Alpha and Agent remain A/B. |
| Explicit none | Save Beta custom with `[]` | Runtime gets zero knowledge refs, no knowledge lease/tool calls; no fallback to A/B. |
| Restore | Restore Beta to inherit | Next admission uses current Agent defaults; custom draft is not merged in. |
| Agent change | Agent defaults change from A/B to A/D | Inherited twins' new admissions use A/D; an independently customized twin stays A/C. |
| Existing group protection | Legacy subset is empty or only A | Upgrade/configuration changes never open B/C/D for that group. |
| Pending confirmation | Change Agent/default/source after preview | Confirmation rejects; no scope write. |
| Revocation race | Suspend a shared read; remove group membership, restore it, release read | Old response is suppressed and old lease remains unusable. |
| Source replacement | Same knowledge ID/KB IDs, different source authority | Old bearer/ref resolution never crosses into the replacement source; pending revocation remains recorded across restart. |
| Config race | Change twin selection while queued/running/awaiting approval | Old authority cannot dispatch, continue a read or deliver a stale answer; there is no duplicate task. |
| Workspace isolation | Two twins, then reduce one twin's KB set | Distinct context keys; old broader-scope output files are not attached to the new run. |
| Missing platform issuer | Root catalog works but authority probe is unavailable | Operator sees sharing unavailable/pending, not success; personal accounts receive no root bearer or fabricated token. |
| Group DTO round trip | Confirm KB sharing then fetch groups/update unrelated setting | The same knowledge grant survives all real serializer paths. |

- [ ] **Step 4 — Add the standalone real-DOM gate.** `scripts/live-twin-knowledge-gate.ts` supports `--help` and, with no arguments, starts only its own seeded temporary Console/executor/source fixtures under the workspace. It must never default to port 47821, read the real operator token or proxy writes into the current deployment. Keep tokens inside the gate process; expose no token in URLs/logs/screenshots. The gate exercises platform sharing, personal shared rows, custom empty/restore, group confirmation, stale catalog and dirty navigation in Chrome, and records element visibility/geometry plus browser exceptions. Shut down fixture processes in `finally` and retain only sanitized evidence.

```bash
bun scripts/live-twin-knowledge-gate.ts --help
bun scripts/live-twin-knowledge-gate.ts
```

Expected: help is self-explanatory and side-effect free; the gate exits 0 only when every named check passed. A missing browser/dependency is a verification gap, not a pass. Do not run the old default preview/live-console commands against user data as a shortcut.

- [ ] **Step 5 — Run controlled integration green.**

```bash
bun test tests/platform-knowledge-twin-e2e.test.ts tests/knowledge-sharing-e2e.test.ts tests/personal-digital-twin-e2e.test.ts tests/personal-workspace-scope.test.ts
```

Expected: all pass with evidence of actual scoped knowledge reads and no external delivery. Runtime may be embedded in the executor process; this is not the `inProcessForTests` shortcut.

- [ ] **Step 6 — Perform two review stages and mutation checks.** First reviewer checks R1–R11, migration, source identity and per-read authority against code, not the implementation report. Second reviewer checks implementation, stale-response handling, client/server DTO agreement and tests. For each mutation below, use an isolated worktree, run the named suite, require a failing assertion and restore the exact change through native editing before continuing:

| Deliberate mutation | Test that must fail |
| --- | --- |
| Treat `custom:[]` as inherit | `tests/personal-digital-twin-knowledge-selection.test.ts` and full-path explicit-none case |
| Restore the Agent-subset filter for twins | Full-path custom-C-outside-Agent case |
| Accept an injected platform source without entitlement | `tests/personal-knowledge-scope.test.ts` denial and outsider full-path case |
| Drop group subset/follow distinction | Legacy-empty/non-expansion tests |
| Skip source identity comparison for same KB names | Source-replacement/restart tests |
| Skip current-authority recheck after awaited upstream response | Revocation-race tests |
| Omit knowledge from group DTO producer | Confirm → fresh GET/update round-trip test |
| Omit twin knowledge fingerprint from workspace partition | `tests/personal-workspace-scope.test.ts` reduced-scope case |

No full-suite runs or temporary mutations in a shared tree. Resolve all blocking/high-confidence findings, rerun targeted regressions and record each mutation result. Checkpoint: `test(knowledge): verify shared libraries and independent twin scopes`.

### Task 14: Verify generated assets, binaries and the rollout procedure

**Files:**
- Generate through the build script: `src/admin/console/generated.ts`
- Update this plan's execution/evidence checklist only when implementing
- Reference: `package.json`, `scripts/build-console.ts`, `src/cli.ts:3199-3203`

- [ ] **Step 1 — Regenerate assets and validate focused changes.** Run from the isolated VoxLoom worktree:

```bash
bun run console:build
bun run console:check
bun test tests/knowledge-provision-source.test.ts tests/knowledge-provisioner.test.ts tests/knowledge-admin-api.test.ts tests/personal-digital-twin-knowledge-selection.test.ts tests/personal-digital-twin-knowledge-migration.test.ts tests/personal-digital-twin-knowledge-authority.test.ts tests/platform-knowledge-twin-e2e.test.ts
bun run typecheck
```

Expected: build/check and every named test/typecheck exit 0. Do not hand-edit generated assets. Verify the sibling Runtime dependency is actually installed/resolved in this worktree; diagnose a baseline/environment failure separately instead of deleting tests.

- [ ] **Step 2 — Run the complete release gate after source and generated assets are reviewed.**

```bash
bun test
bun run typecheck
bun run verify
```

`verify` currently executes tests, all typechecks, default compile, compiled smoke, and all-features compile. Preserve all five stages. If the binary build requires a clean committed source/revision, obtain commit authorization and record the exact reviewed commit before claiming the gate passed; do not relax build provenance checks. This task does not authorize a commit itself.

- [ ] **Step 3 — Rehearse migration against a copied fixture database.** Inspect `bun src/main.ts --help`, then use the existing entry point against the gate-owned, quiescent rehearsal root only:

```bash
bun src/main.ts --data-dir "$FIXTURE_DATA_DIR" personal twin-upgrade
```

`FIXTURE_DATA_DIR` must be the gate-created fixture root, not a default or a user-supplied live path. Set it from the fixture's recorded result, verify its identity, and let the offline gate enforce the same OS/process restrictions. If the host cannot produce supported quiescence evidence, use the controlled gate tests and explicitly record that the real offline rehearsal remains unverified; do not fake process evidence. Verify v37, unchanged old `scope_json`, no newly opened KBs, and successful restart. A real deployment rehearsal is a separate authorized operation.

- [ ] **Step 4 — Prepare the ordered rollout checklist, without executing it automatically.**

1. Inventory existing `p:platform/*` Agent/group references, account-source provision IDs, and the actual operator root MCP/token-file relationship. Do not infer this from a URL alone.
2. Upgrade/configure the KnowLoom token-authority companion first. Probe the new authenticated read-only authority contract and compare its MCP URL/source identity with VoxLoom's effective platform endpoint. Version numbers alone do not certify compatibility.
3. Review and explicitly authorize root provisions/recipient groups needed to replace any legacy injected-platform refs. No implicit “all existing users” migration; report the affected refs before revoking the bypass.
4. For VoxLoom's database upgrade, stop/disable the managed services, verify no active execution/admission/delivery/SQLite holders, create and validate a backup, and use `personal twin-upgrade`. Never kill active work simply to get through the gate.
5. Start the new release; verify capability health, provision distribution, actual authorized personal catalog, and the shared/twin flow on an approved test account. No real group message without specific authorization; prefer controlled fixtures or the user's own authorized private verification surface.
6. If rollback is needed, stop services and restore the verified pre-upgrade database/config/binary set. Preserve revocation records and post-revocation evidence; do not restore an old bearer just because a UI was rolled back.
7. Report commit, push and deployment separately. If later asked to land commits, submit both repository remotes according to their actual history rules; do not push the same SHA to unrelated histories or automatically publish the companion repository.

- [ ] **Step 5 — Complete the evidence ledger honestly.** Record unit/contract, real producer DTO, controlled executor E2E, browser DOM, mutation, full build and live deployment results separately. Mark implementation done only when code and required automated gates pass; mark live rollout unverified until actually performed. Do not describe this planning session as a green build.

## 8. Dependencies, scheduling and checkpoints

```text
1 KnowLoom authority ── 2 canonical sources/client ── 3 issuance state ── 4 APIs/access ── 5 operator UI ─┐
                                                                       └─────────────── 6 personal UI ─┤
7 pure twin policy ── 8 offline persistence ── 9 instance API ── 10 group authorization ────────────────┤
                                    4 + 7 + 8 + 9 + 10 ── 11 runtime authority ── 12 twin UI ────────┤
                                                                                 13 E2E/reviews ── 14 release gates
```

- Tasks 1–6 and initial Task 7–8 work can be researched/tested independently in isolated trees. Task 9 consumes Task 4's catalog/entitlement contract; Task 11 follows the persisted model and group policy. Task 12 follows the stable DTOs, not a guessed mock.
- Integrate shared files serially. Do not assign `console-server.ts`, `provisions.ts` or `service.ts` to concurrent editors.
- Checkpoint after each task: focused red/green evidence, changed-file inspection, requirement/quality review as applicable, and a narrow commit only if separately authorized.
- The final usable result is not complete at Package A or after the form appears. Tasks 11–14 establish runtime, isolation and delivery behavior.

## 9. Requirement-to-test traceability

| Requirement | Implementation tasks | Primary proof |
| --- | --- | --- |
| R1 operator sharing | 1–5 | supervisor contract, knowledge-admin API and platform knowledge real DOM |
| R2 authorized visibility/read-only | 3,4,6 | outsider/membership/revocation and restricted-token upstream tests |
| R3 shared picker/catalog | 4,6,9,12 | same canonical ref choices across Agent and twin; no synthesized platform rows |
| R4 default inherit | 7–9,11,12 | pure resolution + persisted mode + default full-path retrieval |
| R5 custom starts at Agent | 7,9,12 | draft initialization only once; preserved custom after refresh/Agent edit |
| R6 custom empty/restore | 7,9,11,12 | zero lease/tool calls; restore affects next admission only |
| R7 independent twins | 9,11–13 | one Agent/two twins with distinct selected refs, no Agent writes |
| R8 group boundary | 7,8,10–13 | old scope byte equality, subset non-expansion, explicit follow confirmation |
| R9 revocation/source identity | 1–4,10,11,13 | conditional authority, pending revocation restart and in-flight suppression |
| R10 migration/replay/context | 8,11,13,14 | offline refusal/rollback, frozen-source replay, workspace partition, stale delivery denial |
| R11 usable flow | 13,14 | real producer → executor retrieval → controlled delivery, browser and binary gates |

## 10. Planning-session verification and execution handoff

The planning session checks source evidence, path existence, task dependencies, named contracts and requirement coverage. It does **not** run the implementation commands above, invoke the new proposed interfaces, modify either service, mint/revoke tokens, send messages, migrate a live database or claim any implementation test has passed.

Execution should start at Task 1 and Task 7 only after coding is authorized. If the deployed KnowLoom capability differs from the inspected source, record a read-only contract observation and adjust Task 1 explicitly; do not silently skip it or replace it with a fabricated success. A refused or unavailable cross-repository change leaves Package A blocked, while isolated Package B work can still be developed against genuinely entitled test sources.
