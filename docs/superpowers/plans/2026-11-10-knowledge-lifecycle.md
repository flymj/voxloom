# Knowledge lifecycle implementation plan

**Goal:** Owners can delete their knowledge with binding cleanup, operators can refresh offered knowledge without leaving the page, and creators can opt into discovery before building.

**Design:** Reuse existing managed deletion, knowledge-offer storage, and multi-account group knowledge grants. The creation checkbox means the existing discoverable offer, defaults off, and does not itself bind a group or expose private account tools. Store the preference with the durable create job and apply it after ownership is established. Deletion remains an explicit confirmed operation and removes references to the deleted KB while preserving other KBs. Refresh reloads the candidate catalog without discarding a draft.

**Alternatives:** A browser-only offer save after completion would lose the preference when the drawer closes. Automatically sharing to all groups would broaden the existing audience. Both are excluded; durable discovery opt-in reuses the established permissions.

**Tech stack:** TypeScript, Bun, existing Console DOM components and SQLite job context.

- [x] Add durable creation discovery preference, checkbox, and backend application with regression tests.
- [x] Refresh operator candidate catalogs in place and verify multi-owner/multi-KB drafts.
- [x] Delete owned managed KBs with binding impact notice and cleanup, preserving ownership boundaries.
- [x] Investigate intermittent unavailable banners; add bounded transient GET recovery and distinguish failed catalogs. Current server probes show no repeated watchdog restarts; historical failing request remains unconfirmed.
- [ ] Integrate, regenerate Console assets, run relevant tests and typechecks, and verify the shipped binary.

User-provided requirements in this chat are the specification. Preserve unrelated dirty files and use the repository's dual-remote rules for any submission.
