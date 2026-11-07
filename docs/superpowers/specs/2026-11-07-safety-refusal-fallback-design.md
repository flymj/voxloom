# Safety-refusal fallback with reversible identifier placeholders

Date: 2026-11-07
Status: Design approved in conversation; written specification pending user review

## 1. Purpose and previous-contract change

Allow one backup-model attempt after a primary model returns an authoritative safety refusal, while retaining the existing once-only failover lifecycle. This explicitly supersedes the previous rule that `content_filter`, `refusal`, `safety`, and `blocked` never invoke a backup.

The goal is availability after provider-specific refusals, not an unrestricted retry mechanism and not a way to disguise prohibited content. A backup refusal remains an authoritative failure and ends the task. Cancellation, authorization, budget, and ownership rules are not relaxed.

Task lookup `NOT_FOUND`, login/session expiration, and remote-host SSH connectivity are separate issues and are outside this change.

## 2. Error classification

The fallback classifier evaluates terminal exclusions before refusal eligibility.

These remain terminal without another model call:

- cancellation, budget, deadline, approval, permission, authority, and `execution_authority_mismatch`;
- invalid Runtime contracts, protocol incompatibility, invalid requests, and submission idempotency conflicts;
- an existing consumed failover or a backup that has already failed.

These now permit the same once-only backup used for provider/transport failures:

- `content_filter`, `refusal`, `safety`, and `blocked` stop reasons, currently surfaced as `model_refusal`;
- error details whose safety classification is explicitly `security`, `safety`, `refusal`, or `content_filter`.

A safety-classified failure uses the durable failover reason `model_refusal`. Provider timeout, rate limit, empty response, incomplete result, and ordinary provider errors keep their existing reasons. The classifier must not infer permission or authority failures from a safety keyword alone; explicit terminal codes take precedence over keyword eligibility.

There is no third model call and no automatic return to the primary after a consumed backup.

## 3. Reversible identifier placeholders

Long numeric identifiers can be misread by a model. To disambiguate rather than conceal them, the backup request replaces standalone runs of at least six ASCII digits with typed, reversible tokens such as `【ID_0001】`.

The replacement rule is:

- match only a digit run with no ASCII letter or digit immediately before or after it;
- do not alter shorter runs, embedded letters, host safety instructions, or Runtime control metadata;
- assign tokens left-to-right, reusing the same token for repeated occurrences of the same original digit run;
- preserve all other message and attachment bytes and the original task/tool evidence.

For example, an original value `12345678` may become `【ID_0001】`. The mapping records the original value for restoration, not for model-generated content or logging. The token and mapping are an annotation mechanism for identifier disambiguation, not a mangling scheme intended to bypass a safety filter.

A fixed, neutral annotation is appended to the backup request explaining that these tokens are identifiers which must be preserved verbatim in reasoning and output. It does not tell the model to ignore, weaken, or bypass any safety instruction.

The backup system prompt and host instructions are otherwise unchanged apart from that annotation. User messages and user-provided text attachments are the only transformed inputs. Tool definitions, approvals, Runtime metadata, and host-owned safety instructions are not rewritten.

## 4. Restoration and crash recovery

Persist placeholder mappings before the backup result can be acknowledged. A dedicated `chat_completion_placeholders` table links `runtime_run_id` to each token and original digit run; it is created by the same embedded Runtime migration that owns chat-completion failover state. It is not a second source of model policy or a log channel.

After a backup returns:

1. Restore only exact token matches using the saved mapping.
2. Repeated occurrences of one token are all restored to the same original value.
3. Do not infer or invent a replacement when a token is missing, altered, or partially matched. Preserve the model's token and record an unresolved-placeholder count without exposing original identifiers in logs.
4. Persist and display the restored answer only after the restore step. Replays use the durable mapping rather than process memory.

A missing or altered token never silently becomes a claim of complete restoration. The result and telemetry distinguish exact restoration from unresolved placeholders. Existing replay input-digest checks continue to compare the original unmodified task, so a placeholder transformation does not make a replay look like a different task.

## 5. Failure and audit semantics

The durable `model.failover` event retains the primary model, backup model, reason, and request ID. It does not log original digit runs or placeholder mappings.

A primary safety refusal triggers the backup with the transformed user input. If the backup also refuses, the task ends with `chat_backup_failed` and both failures remain inspectable. It does not produce a third attempt, a partial success, or a silent alternate response.

Existing tool-result preservation still applies: the backup sees prior tool results and does not execute tools again merely because the model changed. Approval boundaries, cancellation, deadlines, task ownership, and immutable Agent revisions retain their current behavior.

## 6. Verification

Tests must prove:

- `content_filter`, `refusal`, `safety`, `blocked`, and `security` each invoke exactly one backup.
- Cancellation, permission, authority, budget, deadline, and invalid Runtime contract errors still do not invoke a backup.
- A backup refusal terminates with `chat_backup_failed` and no third request.
- Five-digit runs are unchanged; standalone runs of six or more digits use tokens; mixed alphanumeric boundaries are respected.
- Multiple and repeated digit runs have stable mappings and exact restoration, including missing/altered-token behavior and unresolved counts.
- The original system prompt, host instructions, attachments, and tool results are preserved; only user text undergoes replacement, and the fixed annotation never asks the model to weaken or bypass safety controls.
- A crash/replay restores through the durable mapping, and replay input digests still match the original task.
- No original digit run appears in failover logs or telemetry beyond the protected mapping needed for restoration.
- Existing backup behavior for provider errors, timeouts, empty responses, incomplete results, and QA-to-general escalation remains green.

Run focused backup suites first, then `bun test`, `bun run typecheck`, and `bun run verify` because the shipped Runtime is affected. Include independent review of error classification and reversible restoration, plus targeted mutation checks proving the tests fail when safety eligibility or exact restoration is removed.

No real provider call, real group message, deployment, or remote push is part of this design's verification.

## 7. Completion criteria

The work is complete only when all named safety categories invoke one backup, terminal permission/cancellation classes remain excluded, identifier placeholders round-trip exactly or are reported unresolved, a backup refusal terminates, replay recovers through durable mappings, and all focused and full verification plus independent review pass.
