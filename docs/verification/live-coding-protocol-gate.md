# Live coding protocol release gate

This gate verifies the provider-visible contract after automated tests and
before staged rollout. It produces a redacted
`voxloom.coding-protocol-live.v1` receipt. Run it once for DingTalk and once for
Feishu against a completed canary task whose result card has received feedback.

```bash
bun run gate:coding:live -- \
  --provider dingtalk \
  --data-dir /path/to/voxloom-data \
  --installation INSTALLATION_ID \
  --task TASK_ID
```

The operator confirms three visible facts: acceptance and terminal messages
reply to the original question, the final card has a meaningful title and
non-empty body, and no loading card remains. The automated half verifies one
acceptance, one terminal result, stable provider identities, feedback
idempotency, zero projection lag/divergence, and no public absolute path.

Rollout order:

1. Back up the data directory and run the deterministic shadow import.
2. Require projection replay equality and a green doctor release section.
3. Enable protocol v3 for one canary Agent.
4. Collect passed DingTalk and Feishu live receipts.
5. Observe for 24 hours with no unexplained duplicate, stranded attempt,
   delivery dead letter, projection lag, or digest divergence.
6. Roll out by Agent in stages.
7. On failure, pause coding admission, restore both previous binaries and the
   backup if migration itself is implicated, then rerun doctor.
8. Remove the compatibility sender/path only after all live gates stay green.

Receipts contain hashes and opaque IDs only. Never paste credentials, raw
prompts, local repository paths, Aerie transcripts, or worktree paths into a
receipt.
