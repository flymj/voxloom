# Provider management

Approved in chat: supplier sidebar and model detail workspace, including working model synchronization and provider deletion.

Additional user direction: the managed supply page is authorization only. Hide provider endpoints, API keys, duplicate model lists and provider mutation actions there. Show authorization counts and a searchable model authorization picker, with a link to settings for connection management. Keep channel and knowledge operations intact. Preserve the existing unmanaged installation path until it has a platform source.

The platform-managed settings page reads its editable providers from provisions and its model capabilities from the Runtime projection. The sidebar shows provider names and model counts. The detail panel contains connection information, credential state, search, registered models, sharing state, test results and compact actions. Existing participant/private-provider settings retain their ownership boundaries.

Provider writes use provisions endpoints, never the blocked legacy Runtime mutation routes. Discovery produces a preview before any registered models change. Existing models and sharing are preserved by default. The operator may select additions or explicitly remove missing models; the backend checks the provision revision and existing reference fences before committing. Unsupported or empty discovery produces an actionable error without modifying the catalog. Manual registration remains available.

Deleting a provider shows the number of registered/shared models and the platform default it affects. A referenced provider remains protected and the UI lists the blocking references. Credentials remain write-only. Late responses cannot update a disposed editor. Transport failures require a reread before another mutation.

Validation: regressions for managed routing, stale revision, discovery failure, preservation of sharing and metadata, reference-blocked deletion, provider filtering and editor lifecycle; full repository validation, build and desktop/mobile visual inspection.
