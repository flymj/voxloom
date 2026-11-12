# Upstream: OpenMausBot

- Repository: https://github.com/milind-soni/OpenMausBot
- Commit: `acb1159` (package version 0.1.153)
- License: Apache-2.0, see `third_party/openmausbot/LICENSE` and `NOTICE`
- Only files outside upstream `enterprise/` are used.

## Files

| Upstream path | Local path | Modifications |
|---|---|---|
| `src/lib/cn.ts` | `omb/lib/cn.ts` | none (attribution line added) |
| `src/lib/skins.ts` | `omb/lib/skins.ts` | storage key `omb-skin` -> `voxloom.workbench.skin`; removed the Aurora canvas field (`aurora-field`), `hasPriorRun`/`PRIOR_INSTALL_SKIN`, `window.ogb` skin hook and `wearSkin`; taglines moved to locale keys `skins.tagline.<id>` (SKINS keeps id and name only); added `initSkin()` (paint the stored choice without writing it back) |
| `src/lib/i18n.ts`, `src/locales/index.ts` | `omb/lib/i18n.ts` | typed `t(key, params)` kept (`LocaleKey = keyof typeof en`); 16 lazily loaded packs replaced by two statically imported ones (`zh` default, `en` for `en*` tags); the `omb` pack is merged with `client/locales` (`wb.*`); removed `productName`/`{app}`, `tFromServer`, RTL handling and the pack-completeness helpers |
| `src/locales/en.json`, `zh.json` | `omb/locales/en.json`, `zh.json` | only the keys the copied files use (`skins.tagline.*`). Upstream's `zh.json` has no skin taglines (it falls back to English), so the Chinese ones are new; the Meadow tagline lost its brand sentence in both languages |
| `src/components/elevated.ts` | `omb/components/elevated.ts` | none (attribution line added) |
| `src/components/menu-recipe.ts` | `omb/components/menu-recipe.ts` | none (attribution line added) |
| `src/styles.css` | `client/app.css` | see below |
| `src/hooks/use-popover-dismiss.ts` | `omb/hooks/use-popover-dismiss.ts` | removed the `[data-tour-card]` exemption (no tours) |
| `src/hooks/use-modal-dialog.ts` | `omb/hooks/use-modal-dialog.ts` | none (attribution line added) |
| `src/components/MenuMotion.tsx` | `omb/components/MenuMotion.tsx` | none (attribution line added) |
| `src/components/Avatar.tsx` (`InitialsAvatar` only) | `omb/components/InitialsAvatar.tsx` | dropped the picture branch (`avatarUrl`, load-failure fallback) and everything else in the file (mascot, Cursor, Carved avatars); added a `style` prop and `aria-hidden` |
| `src/components/ChatMarkdown.tsx` | `omb/components/ChatMarkdown.tsx` | removed remark-math/KaTeX and its normalisation (`mdast-util-from-markdown`), mermaid, thread refs, GitHub refs and hover cards, attachment/file previews, local-file links, HTML preview, page opener, reveal-original menu, interface-mode hook, mentions, windows-path and plain-path plugins, `unwrapLinkedImages`; `chatUrlTransform` now composes `defaultUrlTransform` with an http(s)-only rule (a small inline `data:image` raster is allowed for images only); links open with `noopener noreferrer`; images are a plain hardened `<img>`; headings stay real `h1`-`h6`; `~~x~~` is strikethrough (upstream: spoiler); task-list items styled; props reduced to `text` and `mentions` (names to mark, via `remarkMentions`; the cache variant is the name list) |
| `src/components/MentionTextarea.tsx` | `omb/components/MentionTextarea.tsx` | the `everyone` prop dropped; the height cap reads the stylesheet's `max-height` (six lines only when it sets none); no-op without `ResizeObserver` |
| `src/components/MentionText.tsx` | `omb/components/MentionText.tsx` | no colour, person or `you` variants |
| `src/components/MentionMenu.tsx` | `omb/components/MentionMenu.tsx` | rows are `{id, name}`; the aria label and the kind label come as props (no `composer.mention.*` keys, no store, bots, teammates, devs row, descriptions or mascot avatars; initials avatar); row ids index based; rows may carry an optional `caption` (the Agent's specialty and strengths, passed through to the row) |
| `src/components/ComposerMenuRow.tsx` | `omb/components/ComposerMenuRow.tsx` | no description line; an optional `caption` prop renders one quiet truncated line under the name (the `data-menu-caption` attribute), VoxLoom addition |
| `src/components/ComposerSendButton.tsx` | `omb/components/ComposerSendButton.tsx` | only the round submit button with the arrow and a spinner while sending; follow-up menu, steer/queue/restart and the bot-coloured look removed |
| `src/lib/mentions.ts`, `shared/mention-boundary.ts` | `omb/lib/mentions.ts`, `omb/lib/mention-boundary.ts` | `mentionQueryAt`, `mentionChoicesForQuery`, `mentionRanges`, `remarkMentions` over `{name}` peers; boundary rules kept verbatim; removed person, `@everyone`, devs, colour and skill-command (`blankCode`) handling; the remark node carries a class only (no style); `mentionChoicesForQuery` also matches an optional lower-case `match` text on a choice (specialty and strengths), VoxLoom addition |
| `src/components/MarkdownTable.tsx` | `omb/components/MarkdownTable.tsx` | column alignment read from the cell's `style.textAlign` (react-markdown's output) as well as `align` |
| `src/components/RichTable.tsx` | `omb/components/RichTable.tsx` | rewritten down to the card look: scroll region, hairline rows, copy as CSV; removed sorting, search, virtual rows (`@tanstack/react-virtual`), wrap, download, expand dialog, advanced-mode look |
| `src/lib/markdown-tables.ts` | `omb/lib/markdown-tables.ts` | the `mdast-util-from-markdown` paragraph finder replaced by a fence-aware line scanner (`paragraphRuns`); the repair rules are unchanged |
| `src/lib/markdown-render-cache.ts` | `omb/lib/markdown-render-cache.ts` | none (attribution line added) |
| `src/lib/copy-text.ts` | `omb/lib/copy-text.ts` | removed the `window.ogb` desktop bridge |
| `src/lib/code-block.ts` | `omb/lib/code-block.ts` | kept `parseFenceInfo`, language names, line counts; language table cut to the fixed list; removed file-extension table and download helpers |
| `src/components/CodeBlock.tsx` | `omb/components/CodeBlock.tsx` and `omb/lib/highlight.ts` | `codeToHtml` + `dangerouslySetInnerHTML` replaced by `codeToTokensWithThemes` and `<span style={{color}}>`; every `import()` replaced by static imports of 16 grammars (typescript, javascript, json, bash, python, go, rust, java, c, sql, yaml, html, css, markdown, diff, xml; `tsx` and `jsx` fall back to the typescript and javascript grammars, `cpp` stays plain text: with `tsx`, `jsx` and `cpp` the bundle was 2.7 MB, without them 1.56 MB) and one light and one dark GitHub theme, the skin's `--code-color-scheme` picks the colours; grammars load on first use, tokenizing waits until the text is quiet for 80 ms; removed the hover plate, popover menu, save-as-file, near-screen gate, advanced-mode switch |
| `src/components/chat-bubble.ts` | `omb/components/chat-bubble.ts` | kept the Simple-mode bubble constants and `joinedCorners`; removed everything that reads upstream `Message` |
| `src/components/MessageActions.tsx` | `omb/components/MessageActions.tsx` | only the copy action; the long-press, menu and popover machinery is replaced by CSS reveal on hover, focus and touch |
| `src/components/DaySeparator.tsx` | `omb/components/DaySeparator.tsx` | takes a ready label |
| `src/components/NewMessagesDivider.tsx` | `omb/components/NewMessagesDivider.tsx` | fade duration constant inlined |
| `src/components/JumpToLatestButton.tsx` | `omb/components/JumpToLatestButton.tsx` | none (attribution line added) |
| `src/components/TranscriptAnnouncer.tsx`, `src/lib/transcript-announcer.ts` | `omb/components/TranscriptAnnouncer.tsx`, `omb/lib/transcript-announcer.ts` | removed the failure and cancelled-turn branches |
| `src/components/GlassScrollFrame.tsx` | `omb/components/FadeScroller.tsx` | only the scroll-fade variant (`scrollFadeOf`, `watchScrollFade`, fade bands); glass bars and insets are not taken |
| `src/components/StatusActivityRow.tsx`, `ToolActivity.tsx` | `omb/components/StatusActivityRow.tsx` | styling reference for the status pill; takes label, step and recent lines as props |
| `src/components/WorkingIndicator.tsx` (`WorkingDots` only) | `omb/components/WorkingDots.tsx` | `WorkingTimer` dropped |
| `src/components/ApprovalCard.tsx` | `omb/components/ApprovalCard.tsx` | layout and button recipes only (border, header icon, outcome line, `ui-button` pair); rewritten around props, none of the tool, routine, skill, profile or Composio card logic is kept |
| `src/components/ChatErrorBanner.tsx` | `omb/components/ChatErrorBanner.tsx` | takes an action node, no `plainErrorLine` |
| `src/hooks/use-transcript-viewport.ts`, `src/lib/bottom-follow.ts` | `omb/hooks/use-transcript-viewport.ts`, `omb/lib/bottom-follow.ts` | store, windowing, focus-message and older-page loading removed; resume threshold 4 px -> 24 px; `scrollTop` assignment instead of `scrollTo`; no-op without `ResizeObserver`; added `holdForPrepend` |
| `src/locales/en.json`, `zh.json` (chat, code, table, common keys) | `omb/locales/en.json`, `zh.json` | 26 keys; `table.copyFailed` shortened (no download in this client) |
| `src/components/BotInstructionsDialog.tsx`, `KeyboardShortcutsModal.tsx` | `omb/components/Dialog.tsx` | the modal shell only: portal, backdrop, `role="dialog"`/`aria-modal`/`aria-labelledby`, header with a close button, scrolling body, footer; focus trap and Escape come from the copied `use-modal-dialog` hook. Takes a title, a close label, an optional submit handler (the panel becomes a form) and a footer as props; `backdrop-blur` removed (a backdrop filter on an ancestor of a field would shift the IME panel), the backdrop click does not close, the dimming is the `ui-scrim` class, the panel the `ui-modal` class; no bot avatar, instructions or shortcut content |
| `src/components/BotPickerList.tsx` | `omb/components/CheckRow.tsx` | the checkbox row (`role="checkbox"`, round tick, avatar slot, name) with an optional caption line, plus a small labelled group with an empty line; `Bot`, `useTeamPeople`, `BotAvatar` removed |
| `src/components/SidebarPopoverMenu.tsx`, `ChatMoreMenu.tsx` | `omb/components/PopoverMenu.tsx` | a trigger button and a menu of rows built on `menu-recipe`, `MenuMotion` and `use-popover-dismiss`: item, link, heading and separator entries, `menuitemcheckbox` for switches, arrow/Home/End navigation (`nextMenuIndex` kept), Escape and outside press close with focus back on the trigger, first row focused when opened by keyboard, a footer slot; hover opening, submenus, tour ids, the store and the phone/advanced-mode branches removed |
| `src/components/room-panel/RoomPanel.tsx` (field), `bot-panel/rows.tsx` (button, section label) | `omb/components/field.tsx` | the text-field class recipe, the `ui-button` recipes (default, primary, danger), a captioned field, a section and a hint line; nothing store-coupled |

## `src/styles.css` -> `app.css`

Line ranges are of upstream `src/styles.css` at `acb1159`.

Taken:

- 6-15 `touch` custom variant
- 113-204 `@theme` token block, without the onboarding / computer / team-map
  animation variables (`rise`, `fade-in`, `meet-caret`, `spot-in`, `ripple`,
  `bolt`, `computer-glow`, `link-flow`, `sent-border`); `--font-sans` and
  `--font-mono` point at the embedded Inter / Noto Sans SC / JetBrains Mono
  families instead of Geist
- 206-217 and 233-251 `:root` tokens (`--chat-bubble-*`, `--chat-column-max`, `--radius-menu`, code scheme, ink tokens), without `--color-maus-line` and the `data-chat-width` variants (218-231)
- 263-1126 all 13 `[data-skin=...]` blocks, without `--color-maus-line` and the per-skin `--font-sans` overrides (one font stack for every skin); the Meadow comment lost its brand sentence
- 1128-1163 popover surface, lucide stroke rule, Midnight/Daylight primary button
- 1348-1355 `#root` safe-area padding; `html, body, #root` height; 1380-1390 `body`
- 1392-1601 `@layer components`: `.ui-button*`, `.ui-pill`, `.ui-chip`, `.ui-code-chip`, `.ui-menu-row`, `.ui-modal*`, `.ui-scrim*`
- 1906-1947 focus rings, field focus border, selection
- 1949-1981 scrollbars
- 1983-2012 `panel-in`, `sheet-in`, `workspace-in`, `pop-in`, `pop-out`, `caret-blink`, `msg-in` keyframes
- 2065-2068 `fade-in`; 2192-2203 `reduced-loader-pulse`, `status-pulse`
- 2779-2794 global `prefers-reduced-motion` block (the mascot rules at 2767-2778 are not taken; a smaller block with the generic `.animate-*` rules is written instead)
- 2796-2988 filled accent/danger/success ink, and the Daylight / Pop `@scope` blocks (their `.glass-*` rules are dropped)
- 3134-3168 disabled filled buttons, pointer cursor base rule (without the `omb-citation-source` highlight)
- 3170-3345 wide-gamut (P3) skin values, `.menu-surface`, menu radius/shadow tokens, phone token overrides

Used as reference only (no code copied): `components/ChatView.tsx` (`Bubble`, row grouping, the transcript scroller), `components/ChatLinks.tsx`, `lib/transcript-derivations.ts`.

Used as visual and behavioural reference only, nothing copied for the VoxLoom panels (`panels/`): `components/routines/RoutineList.tsx` (the card anatomy of the continuous-task list: title, state chip, next time, action buttons), `components/SettingsPrimitives.tsx` (`Switch`, not needed: the private-task switch is a pressed button), `components/AppSettingsRows.tsx`, `components/ChatMoreMenu.tsx` (the round header button). The `.ui-*` recipes the panels use were already taken with `styles.css` 1392-1601.

Used as visual and behavioural reference only, nothing copied (new code in `shell/`, `rail/`, `conversation/` reuses the Tailwind class recipes and the row anatomy; no further `styles.css` range was taken for the rail or the sign-in card): `components/Sidebar.tsx`, `SidebarThreadRow.tsx`, `SidebarPopoverMenu.tsx`, `SidebarProfileMenu.tsx`, `LoginForm.tsx`, `pair/BrowserSignInPage.tsx`, `App.tsx` (shell layout), and the chat-list / sidebar / rail sections of `styles.css`.

Taken for the conversation view:

- 1234-1301 `.chat-md`, bubble padding, table and code outlines (with `[data-reply-bubble]` selectors renamed to `[data-chat-bubble="simple"]`, `omb-chat` font family replaced by `--font-sans`); 1303-1346 rtl line height and the touch layout of `.chat-code-actions`; 1882-1885 `.chat-column`; 2043-2063 `turn-answer` keyframes (and its reduced-motion rule)

VoxLoom's own additions to `app.css` (not upstream): `[data-table-card] :is(th, td) > div` minimum width, so a table scrolls sideways instead of every column shrinking to one character; the narrow-screen bubble width (`calc(100% - 56px)` below 40rem instead of 82px); the `.wb-ime-*` rules.

Taken for the composer: 17-70 `.mention-highlight`, `.mention-editor-mirror`, `.mention-editor textarea`, the coarse-pointer and forced-colors rules (appended to `app.css`; the `::highlight(search-result-text)` rule and the `.mention-you` / `.mention-person` variants are not taken). `Composer.tsx` is used as reference only (frame anatomy, class recipes, the @ menu key handling); no attachments, plus menu, slash commands, approval selector, place chip, call buttons, queued messages, dictation or drafts library are taken. The `.wb-ime-*` rules are VoxLoom's own and live at the end of `app.css`.

Used as visual and behavioural reference only, nothing copied, for the collaboration surface (new code in `panels/`, `rail/`, `conversation/rows/`): `components/ToolActivity.tsx`, `ActivityRun.tsx`, `ActivityPanel.tsx`, `ActivitySection.tsx` (collapsible run group, per-line state chip and working indicator, the panel strip) and `components/bot-panel/*`, `BotPickerList.tsx` (a bot's description shown in lists and menus). The existing `InitialsAvatar`, `WorkingDots`, `Dialog`, `PopoverMenu` primitives are reused.

Not taken (later slices copy what they need; these ranges are what remains):

- 1-4 font imports; 17-70 only partly (see below: the `::highlight(search-result-text)` rule and the `.mention-you` / `.mention-person` variants are not taken); 84-111 table actions
- 1165-1222 bot-button; the `omb-chat` font faces and `.chat-wide` rules inside 1223-1346
- 1603-1899 glass surfaces/popups, settings look, glass bars, chat column; 1362-1378 `data-font` overrides
- the rest of 2013-2064, 2069-2191, 2204-2766 mascot, turn/reply bubble, onboarding, cloud setup, thinking sheen, turn-now card, trace and `maus-*` motion
- 2989-3133 Halloween, Diwali and Aurora decoration scopes (data-URI art, canvas field): the three skins keep their color tokens only
- 3346-3474 window-drag regions, sidebar tiles, bot identity colours, user-bubble colouring, cloud night, trace bars

Tailwind scans `./**/*.{ts,tsx}` under the client directory only (`source(none)`);
`generated.ts` is excluded.
