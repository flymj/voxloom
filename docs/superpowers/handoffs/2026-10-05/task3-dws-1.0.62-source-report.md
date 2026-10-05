# DWS 1.0.62 official fixed-source inventory for Vox Task 3

Read-only inventory, 2026-10-05. No DWS execution, installation, global-tool update, login, provider request, auth/config/token read, live conformance test, source implementation, commit or push occurred. Only public fixed-commit sources and temporary evidence/report files were read/written. Failed partial source archive was not used, extracted or retried. Runtime Task 4c1 sources were untouched.

## Provenance and evidence classes

Official release: https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/tag/v1.0.62 . Parent-established annotated tag `00d65f746fddc4491959849184b26424e87061c1` resolves to **`70323e1486e64b1ca823fa2bd9c48b9b07f88519`**. Release/tag metadata are saved at `/private/tmp/voxloom-dws-1.0.62-{release,tag}-jina.txt`.

Parent-established official Darwin ARM64 archive SHA-256 `40dee66c299c0ce532b74f160e3c41c5f1dd938175dd2b7b8d4bcfa0d05fe3f7`, 14,098,164 bytes, matches published checksum. Static binary `/private/tmp/voxloom-dws-1.0.62-static-x12b9i6m/dws` remains mode 0600 and was not executed. Its SHA-256, independently recomputed in this inventory, is `84912d2c0de45bc3ecc4284b093cdc0648bce8b05d173697ebb497e0f4284b3d`, 38,062,368 bytes; embedded Go build metadata is Go 1.25.9/module v1.0.62/clean vcs revision 70323e1. These establish artifact provenance, not prompt or authentication outcomes. Historical plan's `1.0.62 eb0e82c` is a different build, and machine-global DWS 1.0.58 does not qualify this artifact.

Selected public GitHub API directory metadata and raw sources were retrieved via agent-reach's public Jina Reader route, after GitHub CLI unauthenticated status had been established by parent. Every source URL used a fixed 70323e1 commit. Extracted local files are under `/private/tmp/voxloom-dws-70323e1-static-source/`; originals retain `.jina.txt` suffix. **34 extracted source files were checked byte-for-byte by recomputing Git blob SHA-1 and matching official fixed-ref directory metadata. All 34 matched.** Manifest `/private/tmp/voxloom-dws-70323e1-static-source/verified-source-manifest.json` records repository path, official blob ID, local path, size, SHA-256 and primary URL. English catalog `en.json` was fetched at the fixed raw URL but is not among the 34 independently blob-checked files. Guessed nonexistent `runtimecontext.go` and `style.go` returned 404 text; neither is used as evidence. Actual verified files are `context.go` and `theme.go`.

All findings below are **source/static evidence**. No observed live prompt, official-browser authorization, connected identity, refresh persistence, or actual deny-fork conformance is asserted. Official test source was read, not run.

## Required alignment: the existing boxed device parser belongs to a different build

Official `internal/auth/device_flow.go` lines 286–310 call `dfPrintDeviceAuthorization` and publish step 2/poll interval. Lines **700–716** print an **unboxed** prompt: code and expiry, then complete link and manual link separately; each URL occupies an unstyled own line. `dfPrintBox` still exists at 719–737 but is not invoked by the device prompt. Official `device_flow_presentation_test.go` lines 41–46 explicitly require code/expiry prefix and forbid box-frame characters. Lines 65–71 require complete URL then manual URL without wrapping/truncation.

Primary sources:
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/auth/device_flow.go#L700
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/auth/device_flow_presentation_test.go#L41

Vox `/Users/flymj/.codex/worktrees/console-final-wiring/voxloom/src/accounts/personal-tools/auth-protocol.ts` `parseDwsAuthorizationOutput` instead requires the historical 16-line boxed English prompt. Therefore its accepted fixture cannot qualify the official 70323e1 binary merely because both say 1.0.62. Keep the current production gate closed. A future separately authorized parser revision should pin artifact/build identity, define the actual strict framing and bounded split-stream handling, and reject unknown/repeated prompts. Do not add generic URL extraction, arbitrary trimming, loose output acceptance or a success inference.

With both URLs present, English catalog and plain styles, the **source-derived, synthetic** initial stderr sequence is:

```
● Step 1: Requesting device authorization code...

  authorization code: <synthetic-code>
  Authorization code will expire in <positive-seconds> seconds.

  Authorization link (code included):
<complete-URL>

  Link for entering the code manually:
<manual-URL>

● Step 2: Waiting for user authorization...
  (polling every <positive-seconds> seconds)

```

This is a source illustration, not captured provider output. Color wrappers come from `internal/tui/theme.go` lines 37–53 and StateMark lines 80–90; exact binary styling under the eventual supervision transport remains unobserved.

DeviceFlow source lines 298–299 also attach the private runtime context to **both** displayed links before presenting them. Verified `internal/runtimecontext/context.go` lines 90–111 add query fields `caller=dws` and `callerUmt=<private native value>` when state is ready. Existing Vox accepts no query on manual URL and only `user_code` on complete URL, so runtime-ready links also lie outside its accepted contract. This is a conditional source behavior, not evidence native initialization succeeded on this machine. Do not widen accepted fields on this inventory alone; reviewing exact native runtime availability/private-field handling and a strict qualified link contract is a separate prerequisite. These links must never enter diagnostics/model logs.

Primary: https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/runtimecontext/context.go#L90 . Local counterpart `.../context.go:90`.

## Actual auth argv, streams and expiry behavior

Verified `internal/app/auth_command.go` lines 117–149 define `auth login`; lines 193–211 create DeviceFlowProvider, route progress to `cmd.ErrOrStderr()`, read `--no-browser` into `NoBrowser`, and perform device login. Flags `--device` and `--no-browser` are registered at 339 and 353. Global `--format` / `-f` is registered in `internal/app/flags.go:45`, default JSON. Source-backed argv remains:

`auth login --device --no-browser --format json`

The JSON result is emitted to stdout only after successful flow (auth_command.go 307–311, 2083–2123). JSON format does not replace the stderr device challenge with JSON. Explicit JSON mode suppresses interactive-default post-login authorization behavior through 1251 onward. Do not replace this with plain `auth`, scan/browser OAuth or an inferred machine JSON challenge.

Primary: https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/app/auth_command.go#L193 ; https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/app/flags.go#L45 . Local lines mirror these fixed-source lines.

NoBrowser is enforced at device_flow.go 302–305 and prevents the browser launch path. Actual browser source `internal/auth/browser_unix.go:25–35,53–62` uses exec.Command/Start for `open` (Darwin) or `xdg-open` (Linux); this specific spawn is bypassed by `--no-browser`.

Device flow `Login` lines 269–280 retries up to three attempts if `isInvalidGrantError` matches; lines 762–767 match `invalid_grant`, or English `code` plus `expired` against error/body. This can restart after an English expiry error and produce another challenge. It is not a fresh owner-approved session. Do not extend the Vox session deadline from renewed output or silently adopt another code/attempt. Timings: device_flow.go 35–44 poll default 2s, cap 30s, total wait cap 10 minutes; 449–454 normalize invalid interval to 2 and invalid expiry to 900s. Poll loops enforce earlier server expiry or 10-minute cap (520 onward and 579 onward). Outer command adds a device-flow timeout at auth_command.go194. No source evidence of a CLI option disabling automatic expired/invalid-grant retries was found among the exact declared login flags; no such option should be invented.

`--profile` is useful for precise existing selection/history. However DeviceFlowProvider has no TargetCorpID field in its source type, device branch does not assign cfg.TargetCorpID, and requestDeviceCode sends client_id/scope (device_flow.go423–429). The scan/OAuth branch does assign TargetCorpID (auth_command.go220). Thus a device `--profile` cannot by itself prove the browser authorized the intended org/person. Fresh result must be compared to exact expected identity before activation.

## Language: full Vox composition already selects English

Verified `internal/i18n/i18n.go:79–100` selects DWS_LANG first, then LANG, recognizes an `en` prefix, and otherwise uses Chinese. Default metadata is zh (45–52). Primary: https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/i18n/i18n.go#L79 . Local `.../i18n.go:79`.

Vox provider-environment returns no DWS_LANG override, **but isolation.ts:195 supplies the fresh `LANG=en_US.UTF-8`**. If the required full replace-environment composition is used exactly, this selects English. Source alone requires no new DWS_LANG change. The environment helper used outside that composition does not establish locale; do not inherit arbitrary parent env. English locale does not fix the unboxed-build mismatch. Some auth JSON messages/diagnostics are literal Chinese even under English locale (auth_command.go2060,2098–2105); parsers must not use their prose as identity evidence.

## Status, profile and get-self JSON: separate contracts and limitations

Source-backed commands:
- `auth status --profile <exact-corpId:userId> --format json`
- `profile list --format json`
- `--profile <exact-corpId:userId> contact user get-self --format json`

Auth status: auth_command.go548–627 resolves the explicit profile, canonicalizes known userId to exact selector, temporarily pushes runtime selection, and refreshes expired access token with valid refresh token within 15 seconds. It does not persistently switch currentProfile. Status is therefore potentially networked/mutating refresh, not a passive file-only check. Authenticated is local `IsAccessTokenValid() || IsRefreshTokenValid()` at 1965–1969, and does not require userId. Refresh errors become unavailable diagnostics or profile state changes; arbitrary provider message/hint strings must not escape into Vox public errors.

Auth JSON uses **snake_case** identity/time fields. Status response at1985–2001 always includes `success`, `authenticated`; omitempty fields are message, reason, hint, refreshed, token_valid, refresh_token_valid, expires_at, refresh_expires_at, corp_id, corp_name, user_id, user_name. Encoder uses RFC3339Nano for times (2048–2080). `success:true` also applies to unauthenticated status. Login response at2083–2123 has success/message plus optional token validity/time/identity fields, and can legitimately omit user_id. Thus neither exit0, success:true nor authenticated:true establishes complete person/org identity.

Profile list: `internal/app/profile_command.go:593–632` returns `success`, optional primaryProfile/currentProfile/previousProfile and `profiles` array. Each entry includes `profile`, `corpId`, `corpName`, optional userId/userName/clientId/status/authorizedDomains/expiresAt/refreshExpAt/lastLoginAt/lastUsedAt and required booleans isPrimary/isCurrent/isOrgCurrent. This is a different **camelCase** contract. Listing runs migration and reads token state (70–79,776 onward); it is not itself fresh remote identity proof.

Primary: https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/app/auth_command.go#L548 ; https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/app/profile_command.go#L593 . Local counterparts at the same lines.

Get-self: verified `internal/helpers/contact.go:1500–1535` declares `contact user get-self`, aliases self/me/whoami/current, no params, and calls MCP RPC **contact.get_current_user_profile**. It is not `contact user get --ids me/self`. The source declares interface reference but no independently fixed response schema there. Auth enrichment's actual decoder in auth_command.go1900–1953 expects text JSON `result[]` with `orgEmployeeModel` fields corpId/orgName, userId or userid or orgUserId, and orgUserName or name. It selects expected corpId where present; with multiple entries and no matching corpId it refuses, rather than picking result[0]. Single legacy response without corpId is tolerated by DWS's internal enrichment. **That internal tolerance does not authorize Vox's future verifier to infer exact organization or accept ambiguous/incomplete identity.** Actual CLI output envelope/result shape under the published binary remains unobserved; do not promote this decoder description into a production success parser or fabricate a sanitized live fixture.

Primary: https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/helpers/contact.go#L1500 ; https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/app/auth_command.go#L1900 . Local `.../contact.go:1500` and `.../auth_command.go:1900`.

## Exact identity continuity and multi-org/account behavior

Verified `internal/auth/profiles.go:100–136` identifies each profile by corpId + userId. `ProfileSelector`/profileSelector at567–570,691–715 yields `corpId:userId` only when userId exists; otherwise yields historical org-only selector. Explicit profile resolution at1490–1588 accepts stable IDs, names and local aliases; org-current fallback at1679–1702 may select configured exact org-current, unresolved historical account, or sole account, and errors if multiple accounts have no current. Therefore never use a bare corpId/default/first profile as Vox's exact identity binding. Retain explicit canonical corpId:userId for future status, get-self and business commands.

Auth history enrichment atauth_command.go1748–1827 is explicitly **display metadata only**: it fills CorpName/UserName and optional storage hint, never UserID. Token exchange or contact must supply UserID. Fresh successful DWS auth may still be UID-less for external-worker accounts: OAuth prepareLoginToken atoauth_provider.go1213–1229 explicitly preserves this possibility; a different persistKnownLoginToken helper is strict at1232–1237. Do not confuse the strict helper with general device auth acceptance.

Token slot loading at`internal/auth/token.go:612–686` enforces matching corp/user for exact identity slot; when missing, an org mirror is usable only with same nonempty userId, and can be copied into exact slot. This path may mutate local storage. Refresh is dual-locked (oauth_provider.go915–945). Rejected refresh may fall back to org mirror, checking org and nonempty user IDs at982–1027; an empty mirror UID is backfilled from current selected data. Legacy-global fallback is also possible and gated by match/single-profile logic at1103–1151. **Both direct and MCP refresh explicitly overwrite parsed response CorpID/UserID with prior data at oauth_helpers.go222–238 and270–286.** This supports local identity continuity intent but is not fresh remote proof of identity after refresh. Independent get-self against exact expected pair remains necessary.

Primary fixed sources:
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/auth/profiles.go#L1490
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/auth/token.go#L612
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/auth/oauth_provider.go#L982
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/auth/oauth_helpers.go#L270

Local file lines match these sources. `internal/auth/identity.go`'s agentId/machineId are agent instance metadata, not authenticated human identity; never bind a Vox account to those fields.

## Storage overrides and deny-fork boundary

Verified `internal/app/config.go:43–54` uses DWS_CONFIG_DIR directly instead of default HOME/.dws. Verified `internal/keychain/keychain.go:25–50` sets service dws-cli and names DWS_KEYCHAIN_DIR and DWS_DISABLE_KEYCHAIN. On Darwin `keychain_darwin.go:49–57` appends service to supplied keychain root: with Vox generation R, current overrides yield config **R/config** and secure entries **R/keychain/dws-cli**. Current provider-environment's path comments are correct.

Any nonempty DWS_DISABLE_KEYCHAIN triggers file-DEK in Darwin getOrCreateDEK at273–276, decrypt at374–387, keyForNewEntry at414–417. `file_dek.go:40–74` stores random 32-byte DEK in `<storage>/dek` using0700 directory,0600 random temp and rename. Darwin platformSet at450–489 encrypts AES-GCM entries into sanitized `<account>.enc`,0600 temp+rename; read paths use fileDEKReadOnly and never invent a missing DEK. Existing ciphertext mismatch is rejected, not overwritten. DEK/ciphertext share the directory, so the protected external generation root is essential. DWS implementation uses ordinary read/mkdir/write/rename; it does not establish Vox's symlink/ACL/ancestor/race/deletion safety requirements on its behalf.

Primary:
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/app/config.go#L43
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/keychain/keychain.go#L25
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/keychain/keychain_darwin.go#L273
- https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/keychain/file_dek.go#L40

Source-backed **specific** spawn bypasses exist: --no-browser avoids open/xdg-open; DWS_DISABLE_KEYCHAIN=1 avoids the DEK system-keychain path that probes `exec.Command("security", "default-keychain", "-d", "user").Output()` atkeychain_darwin.go66–68. This is not a global deny-fork support guarantee. Native runtime-context initialization, shipped actual entry startup, SDK behavior and all eventual provider paths require separate qualification. No actual deny-fork launch occurred; Linux and connected-refresh acceptance remain unverified. Do not loosen isolation or enable process-fork based on these source branches.

## Current action validator relationship (limited source inventory)

Vox actions.ts196–214 prepares doc +search, doc +fetch, and todo +remind with `-f json`; todo has optional --at, fixed --task, and parent-only --yes admission. Fixed official `internal/shortcut/semantic_catalog_doc.json:8,11` declares +search and +fetch public/read, and `semantic_catalog_todo.json:26` declares +remind public/write and says it resolves current user then creates a task for self. These confirm selected command identities/effect intent, not all runtime argument/result contracts. No business provider action was run. Exact typed result validation, self-resolution against saved expected corp/user and post-write evidence remain prerequisites; this inventory does not authorize relaxed action validators or alternate business command fallbacks.

Primary: https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/shortcut/semantic_catalog_doc.json ; https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/70323e1486e64b1ca823fa2bd9c48b9b07f88519/internal/shortcut/semantic_catalog_todo.json . Local files in static-source, independently blob-verified.

## Reviewable outcome

1. Treat official v1.0.62/70323e1 as a different qualified build from historical1.0.62/eb0e82c. Existing boxed challenge parser is incompatible and must remain closed until a separately reviewed exact contract revision.
2. Preserve storage override plan; its exact paths/file-DEK branches are now fixed-source-backed. Do not infer safe credential generation, cleanup or live persistence from them.
3. No required DWS_LANG change is established: existing fresh isolation LANG already selects English.
4. Preserve strict owner/attempt/expiry and repeated-challenge refusal. DWS internally retries expiry/invalid_grant; do not adopt renewed challenges or extend TTL automatically.
5. Use canonical exact corpId:userId and require independent fresh get-self evidence for initial/refresh/operation readiness. Optional status/login fields, org default, historical names, local preserved UID and success:true cannot establish caller identity.
6. Keep production auth/business driver/readiness gates unavailable. Human official-browser authorization, exact sanitized binary output schema, refresh persistence, actual-entry supervision, deny-fork execution, and business result conformance have not happened.
