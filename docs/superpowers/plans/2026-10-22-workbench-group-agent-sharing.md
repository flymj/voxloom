# Workbench Group Agent Sharing Implementation Plan

**Goal:** Group members discover and call a shared Agent using its identity and the owner's explicitly selected accounts.

**Architecture:** Reuse account Groups, the channel task ledger and delegated personal runs. Workbench consent is stored separately from ordinary administrator Agent grants so account sharing never silently grants other invocation surfaces. A root Workbench gateway owns shared conversation routing; every conversation includes requester, owner and Agent identity. Tenant workers keep serving owned conversations. Share consent is owner-controlled; administrators continue to manage Group membership.

**Constraints:** Preserve unrelated files. Do not start KnowLoom. Do not publish without a user request. Shared runs receive only selected plugin accounts, with selected-plugin native capabilities and existing owner confirmation boundaries. Private knowledge and MCP configuration are not implicitly shared.

### Task 1: Owner consent and Group access
- [x] Add tests for explicit share consent, selected account sets, membership changes and revocation.
- [x] Add share storage to the account schema and owner-scoped methods, leaving ordinary Group grants unchanged.
- [x] Verify with `bun test tests/workbench-group-sharing.test.ts`.

### Task 2: Shared Workbench conversations
- [x] Test authenticated listing, opening, submission and transcript isolation using real HTTP/SQLite boundaries.
- [x] Add a focused gateway for shared routes and merge shared entries into the existing session response.
- [x] Route results through the root Workbench private message store; namespace threads by requester, owner and Agent.
- [x] Recheck Group membership and share consent on every access and before task admission.

### Task 3: Owner execution and Workbench controls
- [x] Test delegated Workbench execution against the existing coordinator and personal task service.
- [x] Admit shared Workbench tasks as the owner with selected plugins; isolate follow-up sessions by requester.
- [x] Add a sharing dialog for owned Agents and a source label for shared Agents. Keep existing task controls for owned Agents.
- [x] Cover account switching, stale authorization, empty account selection and revocation.

### Task 4: Verification and review
- [x] Run frozen dependency installation, focused tests, typecheck and `bun run verify`.
- [x] Review the diff and document any baseline failures or unverified native/provider behavior.

### Task 5: Approved Workbench discussion groups
- [x] Support humans and authorized Agents in a Group-scoped discussion, alongside isolated single chats.
- [x] Create discussions and manage participants from Workbench; shared history, explicit @Agent invocation, replies returned to the room.
- [x] Persist authenticated raw input separately from bounded model context so cancel, new-session and short replies remain actionable.
- [x] Check exact Group consent, participant membership, owner identity, selected accounts and live revocation at every boundary.
- [x] Verify real HTTP/SQLite/coordinator/service/delivery integration and browser interactions; complete independent final review.

Validation status: see [verification receipt](../../verification/2026-10-22-workbench-group-sharing-receipt.md). Full repository checks are not green because of existing Runtime and generated-artifact problems. The user later requested commit and dual-remote publication; see the receipt for the rebase and final validation. Deployment remains outside this request.
