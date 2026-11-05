# Agent backup model

User approved automatic, once-only failover after primary model errors, timeouts, exceptions or an authoritative incomplete result. Preserve the same task, transcript, evidence and tool results. Questions and pending approvals are not failures; explicit cancellation never invokes another model.

Each Agent revision stores optional nullable `backupModelId`. Existing Agents default to no backup. The editor offers accessible models and identifies the primary and backup. Both references obey the existing owner/share boundaries. The backup is captured with the task's Agent revision, forwarded as optional `backup_model_id` to `runtime.coding.submit_run`, and included in source-model reference protection so a configured backup cannot silently be removed. Changing the backup uses the same confirmation policy as changing the primary model.

Runtime performs the switch before terminal task settlement, retains the transcript and tool receipts, clears failed public drafts, uses a unique model request identity and records a durable model switch event. The backup uses its own model/provider settings and cannot reuse another provider's continuation cursor. There is one switch per task and no automatic return to the primary. Existing authority, cancellation, deadline and tool-effect boundaries still apply. If the backup also fails, publish one clear failure instead of looping or reporting success.

The same rule covers completion-only chat and QA-to-general escalation: a consumed backup stays selected through the internal route change. Safety/content-filter refusals remain authoritative incomplete outcomes, not successful completion or alternate-provider retries. Hard task budgets and expired authority are never widened to obtain another attempt.

Model selection belongs to local Agents. QCA/A2A remote Agents retain their remote service's model policy. The optional external Aerie CLI coding-pipeline engine does not yet accept this per-Agent backup contract; it explicitly refuses a backup-configured pipeline before persistence rather than silently ignoring the setting. The default embedded Runtime coding path supports it.

Validation must exercise a primary error after a completed tool operation, prove that the backup sees the result without executing the tool again, cover explicit incomplete/empty outcomes, both-model failure, waiting and cancellation exclusions, configuration round trips, revision snapshots, authorization and old Agents without a backup.
