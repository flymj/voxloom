# Personal DingTalk twin: trusted self-use and text aliases

Status: current authorized delivery scope, 2026-10-30. The user requested the smallest usable extension of the existing personal-account trusted shared-UID mode. This supersedes the mandatory strict Linux deployment proposal. Retained strict-scope primitives are inactive, incomplete and do not confer production qualification.

## Explicit group authorization

Each group stores `hostExecutionAuthorized`, default false. Only its authenticated owner can explicitly save authorization to execute group requests in the personal account's accessible working environment. Console shows a clear consent control explaining that ordinary Bash and tools share that OS account's local file/workspace access and can reach locally stored tool authentication material. This is a trusted deployment with trusted group members; it provides no OS separation or absolute credential secrecy. Do not silently enable the option, a real group listener or sending during development.

Execution requires an actual nonroot host, existing live local/shared executor, the host's live sole-enabled-account resolver matching the credential owner or explicit platform `VOXLOOM_NATIVE_CLI_MULTI_USER=1` opt-in, and that group's current owner consent. An old static `VOXLOOM_NATIVE_CLI_USER_ID` does not alone prove a sole enabled account. Reuse the existing native bridge's owner-pin conditions; its shared-command shortcut is insufficient. Root, dedicated/strict execution, rehearsal, in-process execution, unknown trust or missing links do not fall back into this route.

One common digital-twin policy applies before admission and dispatch, on resume, and in subsequent authority/tool/result/send checks, including a task with no selected plugin. Shared commands recheck it as well as the native bridge and existing shared plugin layer. Changes to consent or group rules increment group revision and invalidate the prior captured authority. DWS identity rotation clears the consent. Failed preparation uses the existing deterministic original-group refusal, respecting approval/automatic mode. Existing requests that already executed receive the result-not-sent wording where appropriate; accepted/unknown sends are not retried.

The credential owner remains the selected personal account. The real stable sender remains the requester, including an unregistered group member. This route does not relabel group messages as owner operations. Existing plugin/skill/MCP grants, risk ceilings, confirmation, revocation, original-group delivery, public-output boundaries and deduplication remain in force. Ordinary personal/robot paths retain their current behavior. Documentation must explain the actual trusted environment boundary rather than claiming the stopped strict design has shipped.

## Per-group text trigger names

Each group stores `triggerAliases`, default `[]`. Normalize names to lowercase ASCII letters, digits, underscore or hyphen, without a leading `@`; each is 1–32 characters, at most eight unique names. Console provides one simple name input. HTTP and storage validate the same contract.

An own message-body complete token such as `@kafe 看一下` may trigger the twin. Do not match `@kafeteria`, email or URL fragments; do not scan quoted/forwarded history structures or accept user regular expressions. Platform-proven real mentions of the personal account continue to trigger. Either reason is sufficient and multiple matches for the same message ID create one trigger.

Text alias matching is host-derived trigger evidence, distinct from a platform recipient assertion. Preserve the actual sender, identity/group partition, self and known-outbound exclusion, and every authorization/execution guard. Compute alias triggering on the first durable ingestion of a new message. Updating names increments group revision and affects later new messages; replaying an old message cannot gain a new trigger after rule changes, including after bounded context eviction. A late real platform mention still follows the existing authoritative mention path and message-level deduplication.

## Validation and delivery

Use one schema migration for consent and aliases. Cover default false/empty and old rows, owner/foreign access, normalized alias limits, token boundaries, quote/forward exclusion, first-seen replay, true-mention/alias merging and self/outbound filtering. Exercise the real service with a local executor protocol double for allowed nonroot trusted use and every denied trust combination; do not call these tests OS isolation evidence. Verify consent revocation and pin/sole-account changes during execution and prior to delivery.

Keep the original complete-suite failure statistics and corresponding baseline evidence. Freeze after scoped tests/review, then run final `verify` and remaining build stages as needed. No real tenant business calls, account activation, listener enablement, sending, privilege escalation or remote publication is part of this implementation run.
