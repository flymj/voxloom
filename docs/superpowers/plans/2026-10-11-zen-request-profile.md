# Zen Request Profile Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development to implement the independent components and review the integrated result. Track completion below.

**Goal:** Preserve Zen request adaptation through shared and private model proxies while keeping Aerie's existing optional configuration compatible.

**Architecture:** Resolve the request profile from original provider metadata before transport overrides. Carry it through host projections and Executor wire configuration; use the same Runtime resolver for shaping and proxy consistency checks.

**Tech Stack:** TypeScript, Bun, Zod, Flyclaw Runtime.

**Spec:** ../specs/2026-10-10-zen-request-profile-design.md

## Global Constraints

- `request_profile` is optional; values are `standard` and `opencode-zen`.
- Explicit invalid values fail; omission preserves backward URL inference and existing upsert values.
- Connection overrides remain URL and credential only.
- Executor protocol version becomes 2; mismatches fail during handshake.
- Preserve unrelated dirty files. Do not deploy or call real Zen models.
- Work on Runtime in a temporary writable checkout, then apply its reviewed changes to the canonical sibling.

## Review Focus

- URL overrides must not change the effective profile or tool aliases.
- Explicit standard and Zen-to-Go changes must disable stale Zen shaping.
- Invalid upserts must fail before credential writes.
- Private grants must reject a changed profile without breaking credential rotation.
- Existing callers omitting the optional profile must retain direct behavior.

### Task 1: Runtime profile contract and request shaping

**Files:** `agent-core/src/llm-gateway/{provider-request-profile,model-config,routes,zen-free-tier-shape,gateway,wire-protocol-probe,index}.ts`, `agent-core/src/rpc-server/{handlers,model-config-write,provider-discovery}.ts`, corresponding tests.

**Interfaces:** Export `ProviderRequestProfile`, `resolveProviderRequestProfile({base_url?, request_profile?})`, `ZEN_FREE_TIER_USER_AGENT`, and `isZenFreeTierSession(value: unknown): boolean` from `llm-gateway`.

- [x] Add and observe failing tests for proxy URL + Zen profile, explicit standard, invalid metadata, upsert preservation/credential safety, connection overrides, discovery and probe isolation.
- [x] Implement shared parsing and profile propagation, shaping, and writer validation.
- [x] Run focused tests, Runtime suite, typecheck, and Aerie contract checks. Full-suite limitations are recorded in the verification receipt.

### Task 2: VoxLoom profile projection and protocol

**Files:** `src/config/provisions.ts`, `src/accounts/{provision-applier,private-model-route}.ts`, `src/accounts/personal-tools/service.ts`, `src/executor/{link-server,link-protocol,executor-main}.ts`, corresponding tests.

**Interfaces:** Host/wire `requestProfile?: ProviderRequestProfile`; persisted Runtime `request_profile`; private resolved routes include effective profile.

- [x] Add and observe failing tests for shared redaction, aliasing, Zen-to-Go updates, private explicit precedence, strict enums, version mismatch.
- [x] Carry profile through shared/private configuration and persist known model `api_format`.
- [x] Run focused projection, private routing, and protocol tests.

### Task 3: Proxy consistency and complete chain

**Files:** `src/admin/llm-proxy.ts`, `src/executor/model-connection.ts`, `tests/llm-proxy.test.ts`, new complete-chain tests.

**Interfaces:** Optional `startLlmProxy(root, {fetchImpl?})`; private grants capture effective profile; fixed mismatch error `model_request_profile_mismatch`.

- [x] Observe failing regression for Zen headers dropped by both proxies.
- [x] Forward the two Zen headers, validate profile consistency, and inject only upstream transport in tests.
- [x] Test `/p` and `/u` using Runtime → relay → Console proxy → captured upstream: stream, stubs, aliases, credentials and profile changes.

### Task 4: Integration and review

- [x] Review integrated changes and fix findings. Retained catalog migration now preserves legacy request settings.
- [x] Apply Runtime patch to canonical sibling and refresh VoxLoom's local dependency.
- [x] Run frozen installs, full suites/typechecks, Runtime Aerie contracts, and VoxLoom `bun run verify`. The default full checks did not pass; failures and isolated build validation are recorded in the receipt.
- [x] Update design status and report results and remaining limits in the verification receipt.
