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

Used as visual and behavioural reference only, nothing copied (new code in `shell/`, `rail/`, `conversation/` reuses the Tailwind class recipes and the row anatomy; no further `styles.css` range was taken for the rail or the sign-in card): `components/Sidebar.tsx`, `SidebarThreadRow.tsx`, `SidebarPopoverMenu.tsx`, `SidebarProfileMenu.tsx`, `LoginForm.tsx`, `pair/BrowserSignInPage.tsx`, `App.tsx` (shell layout), and the chat-list / sidebar / rail sections of `styles.css`.

Not taken (later slices copy what they need; these ranges are what remains):

- 1-4 font imports; 17-70 mention editor and `::highlight`; 84-111 table actions
- 1165-1222 bot-button; 1223-1346 chat markdown, bubbles, code blocks, tables, `omb-chat` faces
- 1603-1899 glass surfaces/popups, settings look, glass bars, chat column; 1362-1378 `data-font` overrides
- 2013-2064, 2069-2191, 2204-2766 mascot, turn/reply bubble, onboarding, cloud setup, thinking sheen, turn-now card, trace and `maus-*` motion
- 2989-3133 Halloween, Diwali and Aurora decoration scopes (data-URI art, canvas field): the three skins keep their color tokens only
- 3346-3474 window-drag regions, sidebar tiles, bot identity colours, user-bubble colouring, cloud night, trace bars

Tailwind scans `./**/*.{ts,tsx}` under the client directory only (`source(none)`);
`generated.ts` is excluded.
