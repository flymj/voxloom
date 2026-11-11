# Workbench re-implementation on the OpenMausBot frontend

Date: 2026-11-11. Status: architecture agreed for implementation, slices S1–S6.

## 1. Goal and boundary

Re-implement the Workbench browser client (`src/channels/workbench/assets.ts`,
hand-written HTML/CSS/JS strings) as a React application that reuses the chat
frontend of OpenMausBot (https://github.com/milind-soni/OpenMausBot, Apache-2.0,
pinned at commit `acb1159`, package version 0.1.153).

In scope: everything the browser renders. The look, the design tokens and
skins, the transcript rows, Markdown and code rendering, approval cards, the
composer and its mention editor, menus and dialogs come from OpenMausBot.

Out of scope, by decision:

- **No computer feature.** Nothing from OpenMausBot's cloud desktop, Local VM,
  host control, screen preview, "places", browser stream or Android device
  code is ported: no component, store field, type, locale namespace
  (`computer.*`, `vm.*`, `place.*`, `remote.*`) or dependency (`@novnc/novnc`).
- **No server contract change.** Every route, header, SSE event and limit of
  `src/channels/workbench/adapter.ts` stays as it is. The server-contract test
  suites must pass unmodified.
- No Electron bridge (`window.ogb`), analytics (`posthog-js`), cloud billing,
  phone relay/companion, Composio, onboarding tours, live voice calls, mascot.
- No UI for capabilities the VoxLoom server does not have (attachments, model
  picker, slash commands, reactions, message edit, reply quotes, history
  search, per-bot threads). They are follow-ups that start with a server
  contract, not with a disabled button. The dead `#attach` button goes away.

## 2. Why not run OpenMausBot's `App` as is

Its `App.tsx` closure is 1,136 files / 154k lines; `ChatView.tsx` alone reaches
607 files and a ~70-field store whose reducer speaks OpenMausBot's `/api/*`
wire protocol (279 path templates). The computer feature is wired into the
header, the store and the per-bot types. VoxLoom's domain is also different in
ways the upstream store cannot express: token streaming (`start`/`delta` with
full-replacement content), rooms that poll, shared Agents, team trees, loops,
the private-task mode toggle, operator-token sessions, the built-in IME.

So the split is:

| Layer | Source |
|---|---|
| Design system: tokens, skins, Tailwind recipes, fonts mapping | upstream, copied |
| Leaf UI: Markdown, code block, tables, cards, activity rows, separators, scroll frame, avatar (initials), mention editor, send button, menus, dialog hooks | upstream, copied and trimmed |
| i18n runtime `t()` and the `zh` + `en` packs, pruned to used keys | upstream, copied |
| Store, transport, session/auth, view models | new, VoxLoom domain |
| Shell, rail, conversation view, composer assembly, VoxLoom panels (loops, sharing, rooms editor, task mode, workspace line, login) | new, written with upstream primitives and recipes |

`ChatView.tsx`, `GroupView.tsx`, `Composer.tsx`, `Sidebar.tsx` are used as the
reference for layout, class recipes and behaviour, and their row-level pieces
(`Bubble`, row grouping, header layout) are transplanted into the new
`ConversationView`/`Rail`, but they are not kept as store-coupled files.

## 3. Source layout

```
src/channels/workbench/client/
  main.tsx                 entry: skin before first paint, mount <App/>
  app.css                  Tailwind entry: @import "tailwindcss" source(none); @source; upstream tokens/skins/chat CSS
  omb/                     code copied from OpenMausBot, upstream-relative paths kept
    components/…           e.g. ChatMarkdown.tsx, CodeBlock.tsx, ApprovalCard.tsx
    lib/…                  cn.ts, i18n.ts, skins.ts, mentions.ts, …
    hooks/…
    locales/{zh,en}.json   pruned
    UPSTREAM.md            commit, file list (upstream path → local path), per-file modification notes
  state/                   store.ts (reducer), events.ts (WorkbenchPushEvent fold), selectors.ts, view-models.ts
  transport/               api.ts (fetch wrapper, auth modes), stream.ts (SSE reader + room/shared polling), types.ts
  shell/                   App.tsx, LoginScreen.tsx, Shell.tsx, AccountMenu.tsx
  rail/                    Rail.tsx, RailSection.tsx, TeamTree.tsx, RailRow.tsx
  conversation/            ConversationView.tsx, Header.tsx, Transcript.tsx, rows/*, StreamBubble.tsx, StatusLine.tsx
  composer/                Composer.tsx, MentionChips.tsx, ime.ts (bridge to window.voxloomWorkbenchIme)
  panels/                  LoopPanel.tsx, ShareDialog.tsx, RoomDialog.tsx, TaskModeToggle.tsx, WorkspaceLine.tsx
  generated.ts             WORKBENCH_APP_JS, WORKBENCH_APP_CSS (committed, built)
third_party/openmausbot/   LICENSE (Apache-2.0), NOTICE (verbatim), README.md (what is used, where)
```

Rules for `omb/`:

- Each copied file starts with one line: `// Adapted from OpenMausBot <upstream path> @acb1159, Apache-2.0. See omb/UPSTREAM.md.`
  Files that carry a third-party notice upstream keep it.
- Edits are limited to: removing computer/Electron/analytics/cloud/call/mascot
  branches, replacing the upstream store with props, import path changes, CSP
  fixes (§6), brand removal. Anything larger is new code outside `omb/`.
- `omb/` never imports from `state/`, `transport/` or `shell/`. Upstream
  components that read `useStore()` are converted to props; the new code owns
  all state. This keeps the copied layer re-syncable and testable alone.
- Not copied: anything under upstream `enterprise/`; logos, app icons, mascot
  art and code; `lib/brand.ts`; the strings "OpenMausBot", "MausBot", "Maus";
  `omb-` localStorage prefixes (ours are `voxloom.workbench.*`).

## 4. State and transport

One reducer store (`useReducer` behind a context), same shape as upstream's
pattern but over VoxLoom's domain:

```ts
interface WorkbenchState {
  auth: { phase: "restoring" | "signed-out" | "signed-in"; mode: "account" | "operator"; user: SessionUser | null; error?: string };
  session: { agents: SessionAgent[]; teams: WorkbenchSessionTeam[]; sharingAvailable: boolean } | null;
  activeAgentId: string | null;
  conversations: Record<string, ConversationState>;   // keyed by conversationId
  rail: { filter: string; collapsed: { sections: string[]; teams: string[] }; drawerOpen: boolean };
  toast: { id: number; text: string } | null;
}
interface ConversationState {
  messages: WorkbenchStoredMessage[];   // server order, plus client `notice` rows
  stream: { streamId: string; content: string } | null;
  busy: { label: string; since: string } | null;
  task: WorkbenchTaskStatus | null;
  submitting: boolean;
  taskMode; installationRevision; workspace; members?; canManage?;
  loaded: boolean;
}
```

- Wire types are imported **type-only** from `../model.ts`,
  `../private-store.ts`, `../workspace-view.ts`, `../adapter.ts` so the client
  cannot drift from the server. The client build rejects value imports from
  outside `client/`.
- `state/events.ts` is a pure function `fold(conversation, WorkbenchPushEvent)`.
  It is the port of `applyWorkbenchEvent`/`applySnapshot`/`applyLive`/
  `upsertApprovalCard` and is unit-tested event by event.
- `transport/api.ts`: base `/api/workbench/v1`, `credentials: "same-origin"`,
  `cache: "no-store"`, bearer header only in operator mode, otherwise
  `x-voxloom-account-id`; 401 → signed-out; 409 `account_changed` → clear.
  It also exposes the `api(path, {stream:true})` function the IME bundle needs.
- `transport/stream.ts`: `fetch` + `ReadableStream` SSE reader with 800 ms
  retry for `agent:` conversations; 800 ms `/messages` polling for `room:` and
  `shared:` conversations (they have no `/events`). A generation fence drops
  results from a conversation that is no longer open.
- `state/view-models.ts` maps stored messages to transcript rows (date
  separators, same-speaker merge within 5 min, stream row, thinking row,
  approval rows, notices) and to the prop shapes the `omb/` components take.
  Rendering the newest 60 rows first, then the rest, stays.

## 5. Build and delivery

Same pattern as the Console, IME and Markdown bundles: build once, commit the
result, gate the compile on freshness.

- `scripts/build-workbench-client.ts --write|--check`:
  1. `Bun.build({ entrypoints: [client/main.tsx], target: "browser", format: "iife", minify: true, sourcemap: "none", define: { "process.env.NODE_ENV": '"production"' } })`
  2. Tailwind v4 CLI (`@tailwindcss/cli`) compiles `client/app.css` (minified).
  3. Refuse: absolute source paths, `sourceMappingURL`, `@import`, remote
     `url(`, `@font-face` in the CSS, `new Function`/`eval(` in the JS.
  4. Write `client/generated.ts` atomically.
- `scripts/build.ts` adds `checkWorkbenchClientBundle()`; `package.json` gets
  `workbench-client:build|check` and `typecheck:workbench-client`
  (`tsconfig.workbench-client.json`: `jsx: react-jsx`, DOM lib, `@/*` → `client/omb/*`).
- Spike result (2026-11-11, bun 1.4.4): React 19 + react-markdown + remark-gfm
  + shiki core + lucide bundles to one 741 KB IIFE with no `eval`, no
  `new Function`, no dynamic `import()`; Tailwind 4.3.5 compiles in 30 ms.
- devDependencies (exact versions, pinned in `bun.lock`): `react`, `react-dom`,
  `@types/react`, `@types/react-dom`, `tailwindcss`, `@tailwindcss/cli`,
  `lucide-react`, `clsx`, `tailwind-merge`, `react-markdown`, `remark-gfm`,
  `shiki`. They are build-time only; the binary embeds `generated.ts`.
- Not added: `mermaid`, `katex`/`remark-math`/`rehype-katex`, `vega*`,
  `ag-grid*`, `codemirror`, `papaparse`, `@tanstack/react-virtual`,
  `@fontsource*`, `posthog-js`, `qrcode.react`, `zod` (client), `yaml`.
- Fonts: the embedded Inter + Noto Sans SC pipeline (`fonts.ts`,
  `/assets/fonts/*`, `{{font-v:…}}`) stays; upstream's `--font-sans` and
  `--font-mono` tokens point at those families. Geist is not shipped (no CJK).
- HTML: `renderWorkbenchHtml` becomes a ~20-line document: font preloads,
  `/assets/workbench.css`, `<div id="root">`, `/assets/workbench-ime.js`
  (defer), `/assets/workbench.js` (defer). Routes and cache headers unchanged.
- During S1–S5 the new client is served at `GET /next` (+ `/assets/workbench-app.{js,css}`)
  so `main` stays deployable; S6 moves it to `/` and deletes `/next`, the old
  HTML/CSS/JS strings, the markdown-it bundle and its build script, and the
  `.toString()` loop panel.

## 6. Content-security policy

The policy is not relaxed (`script-src 'self'; style-src 'self'`, no inline,
no eval). Consequences for copied code:

- `style={{…}}` props are fine (React writes through CSSOM).
- `dangerouslySetInnerHTML` with markup that carries `style=""` is not.
  `CodeBlock` uses `highlighter.codeToHtml`; it is changed to `codeToTokens`
  and renders `<span style={{color}}>` elements.
- No `<style>` injection at runtime. Mermaid and KaTeX are excluded for this
  reason as well as size.
- A test asserts the served document has no inline script/style and that the
  JS bundle contains no `style="` in markup strings it injects.

## 7. Invariants carried over

- IME: the composer form keeps `data-web-ime-anchor` and is an ancestor of the
  textarea; `window.voxloomWorkbenchIme.start(api)` runs after sign-in; Enter
  during composition never sends (capture-phase composition guard, in every
  input including login); the status foot sits outside the anchor; no ancestor
  of the textarea gets `transform`, `filter`, `contain: paint` or
  `will-change`. `.wb-ime-*` styles move into `app.css`. `ime/**` is not edited.
- Security: host and card text is rendered as text; buttons are never built
  from message text; Markdown never enables raw HTML; link URLs go through
  react-markdown's `defaultUrlTransform`.
- Accessibility: live-region transcript announcer, `inert` shell behind login,
  `aria-expanded`/`aria-pressed`, visible focus, `prefers-reduced-motion`.
- localStorage keys kept: `voxloom.workbench.token`,
  `voxloom.workbench.rail.collapsed`. New: `voxloom.workbench.skin`.
- UI language: Chinese by default (`zh`), `en` when the browser asks for it.
  VoxLoom-only strings live in `client/locales/{zh,en}.json` under `wb.*`.

## 8. Feature parity checklist (old client → new)

Auth (login/register/operator token from `#token=`), logout, account menu and
Console link · rail: 群聊 / 团队 tree / 私聊, recency sort, shared pill,
collapsed state, filter, non-openable members explained · open conversation,
snapshot + live events, reconnect · transcript: date separators, speaker
merge, AI badge in rooms, Markdown for both sides, code copy, streaming
bubble, thinking/task status with elapsed clock and recent steps, approval
cards with countdown and decide, failed-send notice with retry, jump to
latest, scroll anchoring · composer: autosize, Enter/Shift+Enter/Ctrl+Enter,
IME, mention chips and `@` menu in rooms/teams · header: title, subtitle,
busy state, task-mode toggle, share dialog, room editor, loops panel,
workspace line, overflow menu · mobile drawer · error toast.

New from upstream, no server change needed: skins with light/dark, `@` mention
menu, message copy action, new-messages divider, tool/status activity styling.

## 9. Tests

- Unchanged and must pass: all server-contract suites (`workbench-accounts`,
  `-origin`, `-stream-bounds`, `-private-task-*`, `-rooms`, `-group-sharing*`,
  `-team`, `-loop-*`, `-ime-controller`, the non-DOM parts of `-ime`/`-fonts`).
- New: `tests/workbench-client/*.test.ts(x)` on happy-dom via
  `tests/helpers/workbench-dom.ts`: event fold, view models, api auth modes,
  login flow, rail grouping, transcript rows, streaming, approval decide,
  composer keys + IME guard, loops/share/room panels, bundle freshness, CSP.
- Rewritten at S6: `tests/account-ui.test.ts` (old stub-DOM harness) and the
  HTML/JS-string assertions in `workbench.test.ts`, `workbench-ime.test.ts`,
  `workbench-fonts.test.ts`; `workbench-markdown.test.ts` and
  `workbench-loop-client.test.ts` are replaced by client tests.
- `scripts/smoke-compiled.ts` keeps its font/CSS checks and adds the app bundle.
- One real-browser run (headless Chrome, CDP) before S6 is committed.

## 10. Slices

| Slice | Content |
|---|---|
| S1 | Toolchain: deps, build script + gate, tsconfig, `third_party/openmausbot`, `omb/` design system (tokens, skins, `cn`, recipes, i18n), `/next` route serving a themed shell |
| S2 | Transport + store + auth; login screen; shell; rail |
| S3 | Conversation view: transcript rows, Markdown/code, streaming, status, approvals |
| S4 | Composer: mention editor, IME bridge, send/retry, mention chips |
| S5 | VoxLoom panels: task mode, loops, share dialog, room editor, workspace line, header overflow, drawer, account menu, skin picker |
| S6 | Cutover to `/`, deletion of the old client and markdown bundle, test rewrite, smoke, browser acceptance, docs |

## 11. Follow-ups (need a server contract first)

Attachments and file previews · model picker · slash commands/skills menu ·
history search · reactions, edit, reply quote · unread counts · SSE for rooms
and shared conversations · code-split bundle if size becomes a concern.

## 12. Implementation status (2026-11-12)

Cut over: `GET /` serves the React client; `/assets/workbench.css` is the font faces plus the app CSS, `/assets/workbench.js`
the app bundle. `/next`, `/assets/workbench-app.*` and `/assets/workbench-markdown.js` are gone (404 like any unknown path).

| Slice | Delivered |
|---|---|
| S1 | Toolchain, build script and compile gate, `third_party/openmausbot`, `omb/` design system, themed shell |
| S2 | Transport, store, auth, login, shell, rail |
| S3 | Conversation view: rows, Markdown and code, streaming, status, approvals |
| S4 | Composer with the mention editor, IME bridge, send and retry |
| S5 | Task mode, loops, share dialog, room editor, workspace line, header overflow, drawer, account menu, skin picker |
| S6 | Cutover; deleted `assets.ts` templates (kept: manifest and icon), `loop-client.ts`, `markdown/**`, `scripts/build-workbench-markdown.ts`, `tsconfig.workbench-markdown.json`, `highlight.js`; tests rewritten; smoke extended; browser acceptance |

Bundle: JS 1.60 MB, CSS 92 KB (plus 124 KB of font-face CSS in the served stylesheet).
`markdown-it` stays as a dev dependency: the Console server renders with it. Only `highlight.js` was removed.

### Acceptance run (headless Chrome over CDP, 1280x800 and 390x844)

A seeded data dir (two accounts, three Agents, a Group with a shared Agent, a conversation with a long Markdown reply
containing a table and two code blocks, rooms created through the dialog) served by `bun src/main.ts serve`; zh locale.
Checked: signed-out login, signed-in shell and rail, a conversation with history, Markdown table and code, composer typing
with Shift+Enter, the `@` menu in a room, header actions and the overflow menu, share and room dialogs, account menu,
Daylight and Midnight skins, the mobile drawer, horizontal page scroll (none), embedded fonts (Inter, JetBrains Mono, Noto Sans SC
loaded; no failed font request), no request leaving the origin, `window.voxloomWorkbenchIme` present with `start`, the composer
form carrying `data-web-ime-anchor` with no ancestor under `transform`, `filter`, `will-change` or `contain`, the built-in pinyin
panel next to the composer, and that Enter during candidate selection does not send. Console: no exception and no CSP
violation; the only errors are the browser's own lines for the signed-out `/session` probe (401) and for loop reads that
the seeded service answered 503 after its 10 s timeout.

Fixed in the client because of it:

- The composer's text box was shrink-wrapped and centred (the upstream wrapper is `self-center`, which centres horizontally in
  the composer's column); it now fills the frame.
- The account menu opened to the right of its trigger and ran off the screen at 390 px; it now aligns to the trigger's end.
- A table in a narrow bubble crushed every column to one character (`overflow-wrap: anywhere` on the cells); cells now keep a
  minimum width and the table card scrolls sideways.
- The bubble kept 82 px free beside it on phones; it keeps 56 px below 40rem.

Not checked here: a real model reply streaming in (no model is reachable from this machine), approval cards and a running
private task in a real browser (covered by the happy-dom tests), the loop panel with live loops (the seeded service had no
loop gateway; the empty strip while the 10 s read is pending is the existing no-spinner behaviour), the team tree
(no team in the seed; covered by `rail.test.tsx`), Safari and Firefox, a real IME with an OS input method (only the built-in
pinyin was driven), and `bun run verify` / the compiled-binary smoke script (the Console and IME bundles are stale on this
machine; the shipped-binary routes were checked by compiling with the same `bun build --compile` flags and curling them).
Headless Chrome reports `hover: none`, so desktop runs used `--blink-settings` hover and pointer overrides; without them the
code block toolbar wraps to the touch layout, which is upstream's intended touch behaviour.

### Known differences from the old client

Skins and light/dark; `@` mention menu and message copy action; new-messages divider; syntax-highlighted code via shiki
(16 grammars, `tsx`/`jsx` use the TypeScript/JavaScript grammars) instead of highlight.js; tables as cards with CSV copy; the
dead attach button is gone; the Markdown language list is smaller than highlight.js's.

### Follow-ups

The list of section 11, plus: a loading line in the loop panel while the first read is pending; a team in the acceptance seed;
re-running the browser acceptance against a deployment with a reachable model; lazy-loading the grammars to shrink the bundle.
