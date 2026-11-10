# Pending tool recovery and SAIL task recovery

**Goal:** Repair suspended Runtime runs with projected tool names, deploy the latest verified VoxLoom to 30.21.200.104, and recover today's SAIL delivery without duplicate group messages.

**Approach:** Preserve the canonical tool request and compare the transcript's provider-visible pending name against the request's projected name (falling back to tool_id for unprojected requests). Keep run, request, schema and duplicate validation intact.

- [x] Synchronize both repositories; preserve unrelated local files. Origin-only updates were cherry-picked onto the GitLab lines without merging histories.
- [x] Add TypeScript regression tests for projected names, ordinary names, and corrupted request identities; observe the production failure before fixing. Restored the actual failed production snapshot; 61 focused tests and independent review passed.
- [ ] Fix canonical transcript restore and run Runtime tests/typecheck plus VoxLoom verify.
- [ ] Submit the Runtime fix to both unrelated remote histories; pin the release Runtime in VoxLoom and submit both histories.
- [ ] Deploy using the repository's backup, offline-upgrade and smoke gates; verify embedded revisions and services.
- [ ] Inspect today's SAIL files, document receipts and send status before recovery. Reuse existing outputs and fixed daily idempotency keys; do not resend successful or uncertain deliveries.
- [ ] Recover through supported task admission, observe completion, and verify document readback and exactly one successful group send.
