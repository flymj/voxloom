# Multi-repository task implementation

Implement one durable task over an explicit selected repository set, on the
existing registered workspaces. Preserve V1 snapshot bytes, existing single
workspace APIs, and the completed Agent-owned Skills work in the paired branch.

## Parallel ownership

1. Registry/domain: schema 39 explicit bindings, stable grant identity and
   revision, compatibility default alias, canonical set leases and continuity.
2. Shared Runtime: versioned repository scope, retained roots/identity/base
   revisions, per-call repository tool context, durable attributed receipts,
   replay, cancellation and explicit capability advertisement.
3. Task orchestration: V2 permission/spec extension, admission and every resume
   authority check, one parent invocation, leases, per-repository results,
   incomplete-result failure, legacy executor rejection and V1 replay tests.
4. Host/management: Runtime capability negotiation and ID mapping, V3 intake
   selection, CLI/API/console bindings, all-root disclosure, consumer tests.

## Verification

- Focused migration, authority, selection, lease/CAS and restart tests.
- Actual Runtime from VoxLoom with a deterministic model provider: read/write
  two temporary repositories; validate their sibling dependency; deny unselected
  roots and forbidden writes; reopen and replay without duplicate execution.
- Independent source review after implementations join; resolve findings.
- Desktop/mobile console form checks using a disposable local fixture.
- `bun install --frozen-lockfile`, full `bun run verify`, and Runtime targeted
  regression/typecheck. Use clean detached verification snapshots because the
  binary smoke checks exact build provenance. Do not commit or publish the
  development branches merely to satisfy the validation gate.

## Explicit first-version limits

Registered workspaces are used directly. Repository tool boundaries do not
provide an OS sandbox. Any scope with a read-only member denies process tools;
uniformly writable scopes retain existing host command semantics. Explicit
scopes disable unsupported child/delegation and repository-bound MCP paths.
External Aerie CLI rejects these scopes until it negotiates the contract.
Self-installing Skills and scheduled curl/DWS-to-KnowLoom refresh are subsequent
product slices, not Codex thread automations.
