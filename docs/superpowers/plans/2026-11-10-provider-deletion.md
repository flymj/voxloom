# Provider deletion and model references

User requirements: deletion must show only affected references, support reviewed model replacements, and ignore session defaults because every new turn selects the Agent's current model.

Implementation uses the existing provider synchronization preview, replacement validation, Agent revision writes and final reference fence. A deletion review does not call upstream discovery. It removes the entire provider after replacements and preserves concurrency and partial-outcome checks. Current Agent configuration and the platform default can be migrated; immutable pinned revisions, other-account configuration and unfinished work remain explicit blockers rather than being silently rewritten.

- [x] Add regression tests for session defaults, precise references, reviewed deletion and its UI.
- [x] Stop treating saved session defaults as model references; preserve unfinished Run/Loop references.
- [x] Add deletion previews and apply reviewed replacements using the existing synchronization workflow.
- [x] Reuse replacement controls for deletion and preserve structured error references.
- [x] Run focused tests, frozen dependency installation and full binary verification (limitations below).

Validation covers stale reviews, removed-provider targets, primary/backup collisions, active work, default followers, and cancellation. Preserve unrelated working files. No live provider deletion or deployment is part of this code change.

Independent review found an unmanaged-installation regression (missing catalog and false partial result); reproduced with a failing test, then fixed.

Final checks: frozen installation passed; 68 focused API/backend/UI tests passed on Bun 1.3.14; all four typechecks passed; default and all-feature binaries compiled with Bun 1.3.14. Generated Console bundle uses that release version, consistent with the existing Markdown/IME bundles. Full `verify` was attempted with eight native shards under the host default Bun 1.4.2; it is not green (missing standalone KnowLoom upstream checkout, build-version bundle mismatches, and unrelated integration timeout/failure cases). Targeted reruns resolve several timeouts but the event-persistence deadline case still fails independently. Compiled smoke refuses dirty-source provenance; no bypass was added. Changes remain uncommitted and undeployed.
