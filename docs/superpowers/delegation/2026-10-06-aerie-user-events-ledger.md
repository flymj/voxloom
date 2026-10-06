# Aerie delegation ledger: personal-task user events

Installed binary: `/Users/flymj/.local/bin/aerie` 0.1.9. Source checkout may differ. Model was not selected by the host on the retry.

## AERIE-DELEGATION-001 write tools hard-denied

- Category: input/approval
- Status: observed. Retry in progress. Not a confirmed source defect.
- Runs: `coding-run-e510063ebfbe403ab1df24447892aeb2` (E1a), `coding-run-f14b06407e794041b9c8e03e16486e48` (E0). Both launched with `--approval-mode full_access --access-mode controlled_write --worktree=auto --model Kimi-coding:kimi-for-coding`.
- Observed: `read_file`, `grep`, and `glob` completed. `write_file` and `run_command` returned `tool_policy_denied`. No approval card for those two runs. Worktrees stayed clean.
- Host action: both runs were cancelled after the launching session died (`status: cancelled`, exit 130). Recorded as cancelled, not completed.
- Hypothesis, not fact: the worktree repository was not write-eligible, so the write surface was denied instead of queued. Owner undetermined (host flags vs Runtime worktree grant).
- Retry: `voxloom-e1a-4f8c2b1a`, machine CLI, `--access-mode controlled_write --approval-mode request_approval --unclassified-process ask`, no `--model`, no `--worktree`, no `--auto`. Run `coding-run-8fc2ad156d6b42ffa6dfdb1a185cd68a`. Host process was killed with the session. Cancel result: `cancelled`, exit 130. Not completed. One `grep` returned `tool_arguments_invalid`; a later grep completed. No files written.

## AERIE-DELEGATION-002 fresh session on qwen3.8-max

- The user named `qwen3.8-max` and said to use it. The host does not resume `coding-session-cb9e31952ac940bca35368c3bb979cb0`.
- Host guessed `bailian-token-plan:qwen3.8-max`. That was wrong. Run `coding-run-13db6f327b404fd09a4c06533f1ede44` failed immediately: `provider_connection_error`, status 0, both openai and openai-responses. Not resumed.
- The user named the registered id: `bailian-pre:pre-qwen3.8-max-2026-09-02-multimodal-think-prefill` (`aerie config model` with `--provider bailian-pre --upstream-model qwen3.8-max`). The next run uses that id only.
- Authority stays `controlled_write` + `request_approval`. No `--auto`, no `--worktree`.
- Client request: `voxloom-e1a-qwen38-pre-1`. Scope remains the pure event model only.
