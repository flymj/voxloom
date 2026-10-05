# Fix round 2 — unapplied proposal; explicit user approval required

The proposed production patch is `/private/tmp/task5-fix2-proposed-production.patch`, SHA256 `ef909a9b758f748f0677bc4c00206cf38918772035b56ab594a84805a40d7c4e`. It has NOT been applied to any worktree. `/private/tmp/task5-fix2-proposed-production-sha.json` records actual-before and hypothetical-after SHA values. Only three production files are proposed: isolation.ts, fixed-runtime-launch.ts, main.ts.

The source worker would load one fixed installed consumer wrapper relative to its actual main file. Its parent would bind that installed alias, the public resolver result, the expected package export mapping and the canonical file to one reviewed target. Compiled mode retains the literal public package import. Undefined lexical build mode selects source; exact compiled selects compiled; other defined values refuse before consumer import. No environment selector or build-info/configuration import is added before fixed descriptor takeover.

The isolation API would accept bounded runtime-only `[alias, canonicalTarget]` pairs where targets are already pinned code files. Only direct final-leaf links are accepted; parents remain canonical/public and UID/mode/path restrictions remain enforced. Credential inputs reject the property even when undefined or empty. No installed dependency is mutated.

Added permissions are alias-leaf/ancestor metadata and literal `file-read-data` for immediate parents of pinned runtime code FILES and installed aliases. Directory-valued code, executable and certificate parents gain no new permission. Newly enumerable directories are checked for public/canonical validity and overlap with temporary or auth roots. No added recursive, HOME/category, private/auth or allocation-root read grant, no tsconfig content grant. Compiled empty code/alias inventories add no directory rule; credential profiles retain previous behavior.

For the current installation the expected immediate directory set is six:
- V/src
- V/src/accounts/personal-tools
- R/agent-core/src/agent-run
- R/agent-core
- V/node_modules/@aerie/agent-core/src/agent-run
- V/node_modules/@aerie/agent-core

Here V=/Users/flymj/.codex/worktrees/console-final-wiring/voxloom and R=/private/tmp/voxloom-console-runtime-20261004-tjzf54ky/flyclaw-runtime. Six-directory sufficiency is unproven. No operational issuer, model/provider/driver, immutable-install claim, new FD/API, timer relaxation or fallback is proposed.

Already-approved test edits exist in `tests/personal-isolation.test.ts` and `tests/personal-fixed-runtime-launch.test.ts`; they are not included in this production-only patch. Focused RED log `/private/tmp/task5-fix2-red.log`: captured EXIT1, 4 pass, 3 fail, 31 assertions. Changed public export currently accepted; alias input currently missing; disjoint code leaf with parent overlapping temporary root currently accepted. Other new negative cases pass through the old unknown-property rejection and still need GREEN validation after implementation. No new main mode/build-graph tests have been added yet. No worker/compiled launch occurred.

Automatic approval review rejected the attempted production-edit command before execution: “This modifies production isolation and source-link security boundaries, adding alias handling and filesystem read grants; the user’s messages do not explicitly authorize this exact persistent security-sensitive change.” The attempted command would create and execute `/private/tmp/task5-fix2-production.py` for isolation.ts and fixed-runtime-launch.ts; neither that command nor any production mutation occurred. Root then explicitly ordered all canonical writes and launches stopped, allowed this TMP-only unapplied patch, and will request user approval. No alternate-tool write or retry was attempted.

Current eight actual SHA values: `/private/tmp/task5-fix2-blocked-eight-sha.json`. Production five (including isolation), runtime-entry test and Runtime are unchanged. Further implementation, GREEN/typecheck/build graph/actual entry gate are not performed. I1/I2/I4 remain OPEN. STOP.
