import { workbenchLoopBrowserSource } from "./loop-client.ts";
export { WORKBENCH_IME_JS } from "./ime/generated.ts";
export { WORKBENCH_MARKDOWN_JS } from "./markdown/generated.ts";

import type { FontName } from "./fonts.ts";

/** Placeholder for the `?v=` digest of a preloaded font; `renderWorkbenchHtml` substitutes it. */
const FONT_V = (name: FontName) => `{{font-v:${name}}}`;

export const WORKBENCH_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#0f1012">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="VoxLoom">
  <title>VoxLoom</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/assets/app.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/assets/app.svg">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/inter-latin.var.woff2?v=${FONT_V("inter-latin.var.woff2")}">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/jetbrains-mono-latin.var.woff2?v=${FONT_V("jetbrains-mono-latin.var.woff2")}">
  <link rel="preload" as="font" type="font/woff2" crossorigin href="/assets/fonts/noto-sans-sc-400.a.woff2?v=${FONT_V("noto-sans-sc-400.a.woff2")}">
  <link rel="stylesheet" href="/assets/workbench.css">
</head>
<body>
  <div class="login-veil" id="login-veil" role="dialog" aria-modal="true" aria-labelledby="login-title">
    <form class="login-card" id="login-form">
      <p class="eyebrow">VOXLOOM / LOCAL APP</p>
      <h1 id="login-title">登录个人空间</h1>
      <p class="hint" id="login-hint" role="status">与管理控制台（47821）共用帐号。可在控制台注册并管理全部资源，也可在这里直接登录或注册。</p>
      <fieldset id="account-fields">
        <label><span>用户名</span><input id="login-username" name="username" required autocomplete="username" autocapitalize="none" spellcheck="false"></label>
        <label><span>密码</span><input id="login-password" name="password" type="password" required minlength="10" autocomplete="current-password"></label>
        <fieldset id="registration-fields" hidden disabled>
          <label><span>显示名称（可选）</span><input name="displayName" autocomplete="nickname"></label>
          <p class="hint">密码至少 10 个字符。</p>
        </fieldset>
      </fieldset>
      <fieldset id="operator-fields" hidden disabled>
        <label><span>操作者访问令牌</span><input id="login-token" name="token" type="password" required autocomplete="off" spellcheck="false" placeholder="voxloom…"></label>
      </fieldset>
      <button type="submit" id="login-submit">登录</button>
      <button type="button" class="quiet-btn" id="register-toggle">注册帐号</button>
      <button type="button" class="quiet-btn" id="operator-toggle">使用操作者令牌</button>
    </form>
  </div>
  <div class="shell" id="shell" inert>
    <aside class="rail" aria-label="会话列表">
      <div class="rail-head">
        <svg class="brand-mark" viewBox="0 0 64 64" aria-hidden="true" focusable="false"><rect width="64" height="64" rx="14"/><path d="M14 44 L24 18 L32 34 L40 18 L50 44" fill="none" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>
        <div><p class="eyebrow">VOXLOOM</p><strong id="space-identity">个人空间</strong></div>
      </div>
      <label class="search"><span class="sr">搜索</span><input id="search" type="search" placeholder="搜索" autocomplete="off"></label>
      <div class="thread-list" id="thread-list"></div>
      <div class="rail-foot">
        <div class="plugin-row" id="plugin-row"><span class="plug" aria-hidden="true">⌁</span><span>插件</span></div>
        <div class="workspace-row" id="workspace-row" hidden></div>
        <div class="who">
          <span class="who-label">我 · <span id="who-name">个人空间</span></span>
          <details class="who-menu" id="who-menu">
            <summary aria-label="帐号菜单" title="帐号菜单">⋯</summary>
            <div class="who-popover">
              <a id="console-link" href="/">管理控制台</a>
              <button type="button" id="logout">退出登录</button>
            </div>
          </details>
        </div>
      </div>
    </aside>
    <div class="rail-backdrop" id="rail-backdrop" hidden></div>
    <main class="stage">
      <header class="stage-head" id="stage-head">
        <button type="button" class="quiet-btn mobile-threads" id="toggle-threads" aria-expanded="false" aria-controls="thread-list" aria-label="会话列表">☰</button>
        <div class="stage-identity" id="stage-identity">
          <span class="avatar" id="stage-avatar" aria-hidden="true">·</span>
          <div class="stage-copy">
            <strong id="stage-title">选择一个 Agent</strong>
            <small id="stage-status"></small>
          </div>
        </div>
        <div class="stage-actions">
          <button type="button" class="quiet-btn task-toggle" id="task-mode-toggle" aria-pressed="false" hidden>私有任务：关</button>
          <button type="button" class="quiet-btn" id="agent-share-toggle" hidden>组内共享</button>
          <button type="button" class="quiet-btn" id="room-members-toggle" hidden>群成员</button>
          <div class="team-chips" id="team-chips"></div>
          <details class="head-menu" id="head-menu" hidden><summary aria-label="更多">⋯</summary><div class="head-popover" id="head-popover"></div></details>
        </div>
        <div class="busy-bar" aria-hidden="true"></div>
      </header>
      <details class="loop-strip" id="loop-strip" hidden>
        <summary>持续任务 <span id="loop-count"></span></summary>
        <section id="loop-panel" class="loop-panel" aria-label="持续任务" hidden></section>
      </details>
      <div class="transcript-wrap">
        <section class="transcript" id="transcript" aria-live="polite"><div class="transcript-inner" id="transcript-inner"></div></section>
        <button type="button" class="jump-new" id="jump-new" hidden>新消息 ↓</button>
      </div>
      <div class="composer-area">
      <form class="composer" id="composer" data-web-ime-anchor>
        <div class="composer-box">
          <textarea id="draft" rows="1" placeholder="先选择一个 Agent" disabled></textarea>
          <div class="composer-bar">
            <button type="button" class="icon-btn" id="attach" aria-disabled="true" data-tip="附件即将支持" aria-label="附件">+</button>
            <span class="composer-ime" id="composer-ime" aria-hidden="true"></span>
            <span class="composer-hint">Enter 发送 · Shift+Enter 换行</span>
            <button type="submit" class="icon-btn send" id="send" disabled aria-label="发送">↑</button>
          </div>
        </div>
      </form>
        <div class="composer-foot" aria-hidden="true"></div>
      </div>
    </main>
  </div>
  <div id="feedback" class="feedback" role="status" hidden></div>
  <script defer src="/assets/workbench-ime.js"></script>
  <script defer src="/assets/workbench-markdown.js"></script>
  <script type="module" src="/assets/workbench.js"></script>
<dialog id="agent-share-dialog" class="workbench-dialog" aria-labelledby="agent-share-title">
  <form id="agent-share-form">
    <h2 id="agent-share-title">组内共享</h2>
    <p>组成员可以在 Workbench 调用这个 Agent，使用你在这里选定的账号。每个人的会话相互独立。</p>
    <fieldset><legend>可见 Group</legend><div id="agent-share-groups"></div></fieldset>
    <fieldset><legend>允许使用的账号</legend><div id="agent-share-accounts"></div></fieldset>
    <p>未选账号时仅共享 Agent。选中账号会开放该账号的插件能力，包括插件支持的写操作；凭据保存在服务端。需要所有者确认的操作不会交给成员代为批准。</p>
    <p id="agent-share-error" role="status"></p>
    <div class="actions"><button type="button" class="quiet-btn" id="agent-share-close">取消</button><button type="submit" class="primary-btn" id="agent-share-save">保存</button></div>
  </form>
</dialog>
<dialog id="room-dialog" class="workbench-dialog" aria-labelledby="room-dialog-title">
  <form id="room-form">
    <h2 id="room-dialog-title">新建讨论</h2>
    <label>讨论名称 <input id="room-title" required maxlength="120" autocomplete="off"></label>
    <label>所属 Group <select id="room-group" required></select></label>
    <p>邀请本 Group 的成员和已共享的 Agent。群消息对群成员可见，@Agent 时由它回复；单聊历史保持独立。</p>
    <fieldset><legend>成员</legend><div id="room-people"></div></fieldset>
    <fieldset><legend>Agent</legend><div id="room-agents"></div></fieldset>
    <p id="room-error" role="status"></p>
    <div class="actions"><button type="button" class="quiet-btn" id="room-close">取消</button><button type="submit" class="primary-btn" id="room-save">创建讨论</button></div>
  </form>
</dialog>
</body>
</html>`;

/** The page with each preloaded font's `?v=` filled in, so it matches the URLs in the served CSS. */
export function renderWorkbenchHtml(versions: Record<FontName, string>): string {
  return WORKBENCH_HTML.replace(/\{\{font-v:([^}]+)\}\}/gu, (_m, name: string) => versions[name as FontName] ?? "");
}

export const WORKBENCH_CSS = `
/*
 * IME invariant: .shell, .stage and .composer (and every ancestor of #draft) must never get
 * transform / filter / contain: paint / will-change. The IME candidate panel and hint are
 * position: fixed children of <body> positioned from the caret's viewport rect; a transformed
 * ancestor would change the coordinate space and the stacking order they rely on.
 */
:root {
  /* surfaces, dark to light */
  --bg: #0f1012; --rail: #141518; --panel: #1a1b1f; --panel-2: #202127;
  --bubble: #262830; --peer: #1b2531;
  --line: rgba(255,255,255,.08); --line-2: rgba(255,255,255,.14);
  /* text */
  --ink: #e9e9ec; --ink-2: #c4c6cc; --muted: #8b8d94; --muted-2: #62646b;
  /* semantic */
  --accent: #ff6a3d; --accent-ink: #1a0d08; --accent-soft: rgba(255,106,61,.16); --ring: rgba(255,106,61,.35);
  --good: #3dd68c; --good-soft: rgba(61,214,140,.16);
  --warn: #e0b48a; --warn-soft: rgba(224,180,138,.16);
  --bad: #ff8a7a; --link: #8fc1ff;
  --shadow-pop: 0 8px 24px rgba(0,0,0,.45);
  /* shape */
  --r-1: 6px; --r-2: 10px; --r-3: 14px; --r-pill: 999px;
  /* fonts (the @font-face block is prepended by the server: see fonts.ts) */
  --sans: "Inter", "Noto Sans SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  /* scale */
  --fs-base: 14px; --lh-base: 1.6;
  --rail-w: 272px; --content-w: 52rem; --head-h: 52px;
  --z-rail-drawer: 20; --z-dialog: 40; --z-toast: 50; --z-ime-hint: 55; --z-ime-panel: 60;
  color-scheme: dark; color: var(--ink); background: var(--bg); font-family: var(--sans);
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; height: 100dvh; overflow: hidden; }
body { background: var(--bg); color: var(--ink); font-size: var(--fs-base); line-height: var(--lh-base); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
.thread-list, .transcript, .loop-panel, .msg .md pre, .msg .md .table-wrap, .wb-ime-panel, .workbench-dialog, .login-card, .login-veil {
  scrollbar-width: thin; scrollbar-color: var(--line-2) transparent;
}

/* login */
.login-veil { position: fixed; inset: 0; z-index: var(--z-dialog); display: grid; place-items: center; overflow-y: auto; padding: 16px 0; background: var(--bg); }
.login-veil[hidden] { display: none; }
.login-card {
  width: min(28rem, calc(100vw - 32px)); background: var(--panel);
  border: 1px solid var(--line); border-top: 2px solid var(--accent); border-radius: var(--r-3); padding: 24px;
  display: grid; gap: 14px; max-height: calc(100dvh - 32px); overflow-y: auto;
}
.login-card fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: 14px; min-width: 0; }
.login-card h1 { margin: 0; font-size: 20px; line-height: 1.3; }
.login-card .hint { line-height: 1.6; }
.login-card label { display: grid; gap: 6px; font-size: 13px; color: var(--muted); }
.login-card input, .search input {
  width: 100%; border: 1px solid var(--line); background: var(--bg); color: var(--ink);
  border-radius: var(--r-2); padding: 10px 12px; font: inherit;
}
.login-card button {
  border: 0; border-radius: var(--r-2); background: var(--ink); color: var(--bg);
  font: inherit; font-weight: 650; padding: 10px 14px; cursor: pointer;
}
.login-card #login-submit, .primary-btn { background: var(--accent); color: var(--accent-ink); border: 0; border-radius: var(--r-2); padding: 10px 14px; font-weight: 650; cursor: pointer; }
.login-card #operator-toggle { border-color: transparent; color: var(--muted); }
.eyebrow { margin: 0; letter-spacing: .16em; font-size: 11px; line-height: 1.4; color: var(--muted); }
.hint { margin: 0; color: var(--muted); font-size: 13px; }
.hint.is-error { color: var(--bad); }

/* shell: the page itself never scrolls; only .thread-list, .transcript and the loop panel do.
   Height follows the body (100dvh), not a second 100dvh, so the list cannot hang below the window. */
.shell { display: grid; grid-template-columns: var(--rail-w) minmax(0, 1fr); height: 100%; min-height: 0; overflow: hidden; }
.rail {
  background: var(--rail); border-right: 1px solid var(--line);
  display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto; min-height: 0; overflow: hidden;
}
.rail-head { display: flex; align-items: center; gap: 10px; padding: 14px 16px 4px; min-width: 0; }
.rail-head > div { min-width: 0; }
.rail-head strong { display: block; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rail-head .eyebrow { color: var(--accent); }
.brand-mark { flex: none; width: 28px; height: 28px; }
.brand-mark rect { fill: var(--panel); }
.brand-mark path { stroke: var(--accent); }
.search { display: block; padding: 10px 12px 6px; }
.search input { font-size: 13px; padding: 7px 10px; }
.thread-list {
  overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; min-height: 0;
  padding: 4px 8px 16px; display: grid; gap: 2px; align-content: start;
}
.thread {
  display: grid; grid-template-columns: 24px minmax(0, 1fr) auto; gap: 10px;
  align-items: center; height: 44px; padding: 0 10px; border-radius: var(--r-2);
  color: inherit; text-decoration: none; border: 0; background: transparent;
  text-align: left; cursor: pointer; font: inherit; min-width: 0;
}
.thread-text { min-width: 0; }
.thread strong { display: block; font-size: 13px; font-weight: 600; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.thread:hover { background: var(--panel-2); }
.thread.is-active { background: var(--panel-2); box-shadow: inset 2px 0 var(--accent); }
.thread small { display: block; color: var(--muted); font-size: 12px; line-height: 1.4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.thread-meta { display: flex; align-items: center; gap: 6px; flex: none; color: var(--muted-2); font-size: 12px; font-variant-numeric: tabular-nums; }
.thread-meta .dot { width: 6px; height: 6px; border-radius: var(--r-pill); background: var(--accent); }
.thread-meta .dot[hidden] { display: none; }
.avatar {
  position: relative; width: 24px; height: 24px; border-radius: var(--r-pill); display: grid; place-items: center;
  font-size: 12px; font-weight: 700; color: var(--bg); background: var(--muted); flex: none;
}
.avatar.team-avatar { background: var(--peer); color: var(--link); }
.avatar.team-avatar svg { width: 16px; height: 16px; }
.avatar.room-avatar { border-radius: var(--r-1); background: var(--panel-2); color: var(--ink-2); box-shadow: inset 0 0 0 1px var(--line-2); }
.avatar.tone-0 { background: #d2a085; } .avatar.tone-1 { background: #8ebba3; }
.avatar.tone-2 { background: #8db7cf; } .avatar.tone-3 { background: #b6a5cc; }
.avatar.tone-4 { background: #cfa5bb; } .avatar.tone-5 { background: #c4b885; }
.avatar.is-busy { box-shadow: 0 0 0 2px var(--accent); }
.team-node { display: grid; gap: 2px; }
.team-row { display: grid; grid-template-columns: 20px minmax(0, 1fr); align-items: center; gap: 2px; }
.team-row > .thread { min-width: 0; }
.team-toggle { border: 0; background: transparent; color: var(--muted); cursor: pointer; padding: 6px 0; border-radius: var(--r-1); font: inherit; }
.team-toggle:hover { color: var(--ink); background: var(--panel-2); }
.team-members { display: grid; gap: 2px; margin-left: 26px; padding-left: 8px; border-left: 1px solid var(--line); }
.team-members[hidden] { display: none; }
.thread.member { grid-template-columns: 24px minmax(0, 1fr); gap: 9px; padding: 0 8px; }
.thread.member .avatar { font-size: 11px; }
.thread.is-disabled { opacity: .5; cursor: not-allowed; }
.thread.is-disabled:hover { background: transparent; }
.badge.is-shared { background: var(--panel-2); color: var(--ink-2); }
.badge { margin-left: 6px; padding: 1px 6px; border-radius: var(--r-pill); background: var(--good-soft); color: var(--good); font-size: 10px; font-style: normal; font-weight: 600; vertical-align: middle; }
.badge.is-off { background: var(--warn-soft); color: var(--warn); }
.rail-group { display: grid; gap: 2px; align-content: start; }
.rail-heading {
  position: sticky; top: 0; z-index: 1; background: var(--rail); height: 28px; margin: 0;
  display: flex; align-items: center; gap: 4px; padding: 0 2px; min-width: 0;
  font-size: 11px; letter-spacing: .08em; color: var(--muted); font-weight: 600;
}
.rail-group-toggle {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 4px;
  border: 0; background: transparent; color: inherit; font: inherit; letter-spacing: inherit; text-align: left; cursor: pointer; border-radius: var(--r-1);
}
.rail-group-toggle:hover { color: var(--ink); }
.rail-group-toggle .count { font-variant-numeric: tabular-nums; }
.rail-group-add {
  flex: none; width: 22px; height: 22px; display: grid; place-items: center; border: 0; border-radius: var(--r-1);
  background: transparent; color: var(--muted); font: inherit; font-size: 15px; line-height: 1; cursor: pointer;
}
.rail-group-add:hover { color: var(--ink); background: var(--panel-2); }
.rail-group-add[hidden] { display: none; }
.rail-group-body[hidden] { display: none; }
.rail-group-body { display: grid; gap: 2px; }
.empty-copy { color: var(--muted); text-align: center; padding: 64px 16px; }
.rail-foot { border-top: 1px solid var(--line); padding: 12px; display: grid; gap: 10px; position: relative; }
.workspace-row { color: var(--muted); font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }
.workspace-row[hidden] { display: none; }
.plugin-row, .who { display: flex; gap: 10px; align-items: center; color: var(--muted); font-size: 13px; min-width: 0; }
.plug { width: 32px; height: 32px; display: grid; place-items: center; border-radius: var(--r-2); background: var(--panel-2); color: var(--ink); flex: none; }
.who { justify-content: space-between; }
.who-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.who-label #who-name { color: var(--ink); }
.who-menu { position: relative; flex: none; }
.who-menu > summary {
  list-style: none; cursor: pointer; width: 28px; height: 28px; display: grid; place-items: center;
  border-radius: var(--r-1); color: var(--muted);
}
.who-menu > summary::-webkit-details-marker { display: none; }
.who-menu > summary:hover, .who-menu[open] > summary { background: var(--panel-2); color: var(--ink); }
.who-popover {
  position: absolute; right: 0; bottom: calc(100% + 6px); z-index: 2; min-width: 148px; display: grid; gap: 2px; padding: 4px;
  background: var(--panel); border: 1px solid var(--line-2); border-radius: var(--r-2); box-shadow: var(--shadow-pop);
}
.who-popover > a, .who-popover > button {
  display: block; width: 100%; text-align: left; padding: 8px 10px; border: 0; border-radius: var(--r-1);
  background: transparent; color: var(--ink); font: inherit; font-size: 13px; text-decoration: none; cursor: pointer;
}
.who-popover > a:hover, .who-popover > button:hover { background: var(--panel-2); }

/* stage rows: head / loop-strip / transcript / composer. Named areas keep each child in its row when the loop strip is hidden. */
.stage {
  display: grid; grid-template-rows: auto auto minmax(0, 1fr) auto;
  grid-template-areas: "head" "loop" "log" "composer";
  min-width: 0; min-height: 0; overflow: hidden; background: var(--bg);
}
.stage-head {
  grid-area: head; position: relative; display: flex; align-items: center; justify-content: space-between;
  gap: 12px; padding: 10px 16px; min-height: var(--head-h); border-bottom: 1px solid var(--line);
}
.stage-identity { display: flex; align-items: center; gap: 10px; flex: 1 1 auto; min-width: min(160px, 45%); }
.stage-copy { display: grid; min-width: 0; }
.stage-copy strong { font-size: 14px; line-height: 1.3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stage-copy small { color: var(--muted); font-size: 12px; line-height: 1.3; min-height: 1em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stage-actions { display: flex; align-items: center; flex-wrap: nowrap; justify-content: flex-end; gap: 8px; min-width: 0; flex: 0 1 auto; }
.stage-actions > * { flex: none; }
.head-menu { position: relative; }
.head-menu[hidden] { display: none; }
.head-menu > summary {
  list-style: none; cursor: pointer; width: 28px; height: 28px; display: grid; place-items: center;
  border-radius: var(--r-1); color: var(--muted);
}
.head-menu > summary::-webkit-details-marker { display: none; }
.head-menu > summary:hover, .head-menu[open] > summary { background: var(--panel-2); color: var(--ink); }
.head-popover {
  position: absolute; right: 0; top: calc(100% + 6px); z-index: 3; min-width: 148px; display: grid; gap: 2px; padding: 4px;
  background: var(--panel); border: 1px solid var(--line-2); border-radius: var(--r-2); box-shadow: var(--shadow-pop);
}
.head-popover > button { display: block; width: 100%; text-align: left; border: 0; background: transparent; }
.head-popover > button:hover { background: var(--panel-2); }
.rail-backdrop { display: none; }
.busy-bar {
  position: absolute; left: 0; right: 0; bottom: 0; height: 2px;
  overflow: hidden; opacity: 0; pointer-events: none;
}
.stage-head.is-busy .busy-bar { opacity: 1; }
.busy-bar::after {
  content: ""; display: block; height: 100%; width: 28%;
  background: var(--accent); animation: sweep 1.15s linear infinite;
}
@keyframes sweep { from { transform: translateX(-120%); } to { transform: translateX(430%); } }
.team-chips { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; }
.team-chip {
  border: 1px solid var(--line); background: var(--panel); color: var(--ink);
  border-radius: var(--r-pill); padding: 3px 10px; font: inherit; font-size: 12px;
  cursor: pointer;
}
.team-chip:hover { background: var(--panel-2); }
.mobile-threads { display: none; }
.task-toggle[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }

/* loop strip: collapsed by default, hidden with its panel */
.loop-strip { grid-area: loop; min-height: 0; border-bottom: 1px solid var(--line); background: var(--rail); }
.loop-strip > summary { height: 36px; display: flex; align-items: center; gap: 8px; padding: 0 16px; cursor: pointer; color: var(--muted); font-size: 13px; list-style: none; }
.loop-strip > summary::-webkit-details-marker { display: none; }
.loop-strip > summary::before { content: "▸"; font-size: 11px; }
.loop-strip[open] > summary::before { content: "▾"; }
.loop-strip > summary:hover { color: var(--ink); }
.loop-strip .loop-panel { max-height: calc(40dvh - 36px); overflow: auto; min-height: 0; padding: 4px 24px 14px; }
.loop-panel[hidden] { display: none; }
.loop-card { border-top: 1px solid var(--line); padding: 10px 0; overflow-wrap: anywhere; }
.loop-card p { margin: 6px 0; }
.loop-controls { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.loop-create { display: flex; gap: 8px; align-items: end; }
.loop-create textarea { flex: 1; min-width: 0; resize: vertical; background: var(--panel); color: inherit; border: 1px solid var(--line); border-radius: var(--r-1); padding: 8px; }

/* transcript: the single vertical scroller of the stage, with a centred content column */
.transcript-wrap { grid-area: log; position: relative; min-height: 0; min-width: 0; display: grid; grid-template-rows: minmax(0, 1fr); grid-template-columns: minmax(0, 1fr); }
.transcript {
  overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-gutter: stable;
  min-height: 0; min-width: 0; padding: 20px 24px;
}
.transcript-inner { max-width: var(--content-w); width: 100%; margin: 0 auto; display: grid; align-content: start; gap: 18px; min-width: 0; }
.msg, .md { min-width: 0; overflow-wrap: anywhere; }
.msg { max-width: min(46rem, 100%); }
.msg.is-user { justify-self: end; max-width: 70%; background: var(--bubble); border-radius: var(--r-3); padding: 10px 14px; }
.msg.is-user .msg-time { margin-top: 4px; text-align: right; }
.msg.is-bot, .msg.is-peer { justify-self: start; }
.msg.is-peer { background: var(--peer); border-left: 3px solid var(--line-2); border-radius: var(--r-2); padding: 10px 14px; }
.msg-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; min-width: 0; font-size: 12px; color: var(--muted); }
.msg-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; color: var(--ink-2); }
.msg-time { color: var(--muted-2); font-size: 12px; font-variant-numeric: tabular-nums; flex: none; }
.msg.is-continued { margin-top: -10px; }
.date-sep { display: flex; align-items: center; gap: 12px; color: var(--muted-2); font-size: 12px; }
.date-sep::before, .date-sep::after { content: ""; flex: 1; height: 1px; background: var(--line); }
.notice { justify-self: center; display: flex; align-items: center; gap: 10px; max-width: 100%; padding-left: 10px; border-left: 2px dashed var(--line-2); color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.notice-text { min-width: 0; white-space: pre-wrap; }
.avatar .ai { position: absolute; right: -4px; bottom: -4px; padding: 0 2px; border-radius: var(--r-pill); background: var(--panel); color: var(--ink-2); box-shadow: inset 0 0 0 1px var(--line-2); font-size: 6px; font-style: normal; font-weight: 700; line-height: 10px; }
.empty-copy .avatar { width: 32px; height: 32px; font-size: 14px; margin: 0 auto 12px; }
.empty-copy p { margin: 0; }
.jump-new {
  position: absolute; right: 24px; bottom: 16px; z-index: 2;
  background: var(--panel); color: var(--ink); border: 1px solid var(--line-2); border-radius: var(--r-pill);
  padding: 6px 12px; font: inherit; font-size: 12px; cursor: pointer; box-shadow: var(--shadow-pop);
}
.jump-new:hover { background: var(--panel-2); }
.jump-new[hidden] { display: none; }
.msg a { color: var(--link); }
.msg code { font-variant-ligatures: none; font-family: var(--mono); background: var(--panel-2); padding: 1px 5px; border-radius: var(--r-1); font-size: 13px; }
.msg .meta { color: var(--muted); font-size: 12px; margin-bottom: 4px; }
.msg .md > :first-child { margin-top: 0; }
.msg .md > :last-child { margin-bottom: 0; }
.msg .md h1, .msg .md h2, .msg .md h3, .msg .md h4, .msg .md h5, .msg .md h6 {
  margin: .95em 0 .4em; line-height: 1.3; font-weight: 650; letter-spacing: .01em;
}
.msg .md h1 { font-size: 1.5em; }
.msg .md h2 { font-size: 1.3em; }
.msg .md h3 { font-size: 1.15em; }
.msg .md h4, .msg .md h5, .msg .md h6 { font-size: 1em; }
.msg .md p { margin: .45em 0; }
.msg .md ul, .msg .md ol { margin: .45em 0; padding-left: 1.5em; }
.msg .md li { margin: .18em 0; }
.msg .md li.task { list-style: none; margin-left: -1.2em; }
.msg .md li.task input { margin-right: 6px; }
.msg .md pre {
  margin: .65em 0; padding: 12px 14px; overflow-x: auto; max-width: 100%;
  background: var(--panel-2); border: 1px solid var(--line); border-radius: var(--r-2);
  font-family: var(--mono); font-size: 13px; line-height: 1.55; font-variant-ligatures: none;
}
.msg .md pre code { background: none; padding: 0; font-size: inherit; }
.msg .md figure.code { margin: .65em 0; border: 1px solid var(--line); border-radius: var(--r-2); overflow: hidden; max-width: 100%; }
.msg .md figure.code figcaption {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  height: 28px; padding: 0 10px; background: var(--panel); color: var(--muted); font-size: 12px;
}
.msg .md figure.code .lang { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.msg .md figure.code pre { margin: 0; border: 0; border-radius: 0; background: var(--panel-2); }
.msg .md figure.code .copy { flex: none; background: none; border: 0; padding: 0 2px; color: var(--muted); font: inherit; font-size: 12px; cursor: pointer; }
.msg .md figure.code .copy:hover { color: var(--ink); }
.hljs-keyword, .hljs-built_in { color: var(--link); }
.hljs-string, .hljs-attr { color: var(--good); }
.hljs-number, .hljs-literal { color: var(--warn); }
.hljs-comment { color: var(--muted); font-style: italic; }
.hljs-title, .hljs-function { color: var(--ink); }
.hljs-type, .hljs-class { color: var(--warn); }
.msg .md img { max-width: 100%; height: auto; max-height: 60vh; display: block; border-radius: var(--r-2); }
.msg .md img:not([src]) { min-height: 2em; background: var(--panel-2); }
.msg .md blockquote {
  margin: .6em 0; padding: 2px 0 2px 14px;
  border-left: 3px solid var(--accent); color: var(--muted);
}
.msg .md hr { border: 0; border-top: 1px solid var(--line); margin: .9em 0; }
.msg .md .table-wrap { overflow-x: auto; max-width: 100%; margin: .6em 0; scrollbar-width: thin; scrollbar-color: var(--line-2) transparent; }
.msg .md table { border-collapse: collapse; width: max-content; max-width: 100%; font-variant-numeric: tabular-nums; }
.msg .md th.align-right, .msg .md td.align-right { text-align: right; }
.msg .md th.align-center, .msg .md td.align-center { text-align: center; }
.msg .md th, .msg .md td { border: 1px solid var(--line); padding: 5px 10px; }
.msg .md th { background: var(--panel); font-weight: 650; }
.msg .md del { color: var(--muted); }
.msg.is-user .md h1, .msg.is-user .md h2, .msg.is-user .md h3, .msg.is-user .md h4, .msg.is-user .md h5, .msg.is-user .md h6 { font-size: 1em; font-weight: 650; }
.msg.is-user .md ul, .msg.is-user .md ol { padding-left: 1.1em; }
.msg.is-user .md figure.code figcaption { display: none; }
.msg.is-pending { color: var(--muted); }
.thinking { display: flex; gap: 4px; align-items: center; height: 22px; }
.thinking i {
  width: 6px; height: 6px; border-radius: var(--r-pill); background: var(--accent);
  opacity: .28; animation: think 1s ease-in-out infinite;
}
.thinking i:nth-child(2) { animation-delay: .16s; }
.thinking i:nth-child(3) { animation-delay: .32s; }
@keyframes think {
  0%, 80%, 100% { opacity: .22; transform: translateY(0); }
  40% { opacity: 1; transform: translateY(-3px); }
}
.thinking-step { color: var(--muted); font-size: 12px; margin-top: 4px; overflow-wrap: anywhere; }
.thinking-recent { color: var(--muted); font-size: 12px; margin-top: 2px; opacity: 0.65; overflow-wrap: anywhere; }
.task-state { display: flex; flex-direction: column; }
.approval-card {
  max-width: min(36rem, 100%); background: var(--panel); border: 1px solid var(--line); border-left: 3px solid var(--accent);
  border-radius: var(--r-3); padding: 12px 14px; display: grid; gap: 10px; line-height: 1.5;
}
.approval-card h4 { margin: 0; font-size: 14px; }
.approval-card dl { margin: 0; display: grid; gap: 8px; }
.approval-card dt { font-weight: 600; font-size: 14px; }
.approval-card dd { margin: 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; white-space: pre-wrap; }
.approval-card .tier { color: var(--accent); font-size: 12px; margin-left: 6px; }
.approval-card .tier.is-direct { color: var(--muted); }
.approval-card .expiry, .approval-card .outcome { font-size: 12px; color: var(--muted); }
.approval-card .actions { display: flex; gap: 8px; }

/* composer: an ordinary grid row (never fixed or sticky), centred on the same column as the transcript */
/* The IME anchor is the form itself; the foot below it (outside the anchor) reserves the line where the fixed IME hint lands. */
.composer-area { grid-area: composer; justify-self: center; width: min(var(--content-w), calc(100% - 48px)); margin: 0 auto; min-width: 0; }
.composer {
  display: grid; gap: 0;
}
.composer-box { border: 1px solid var(--line); background: var(--panel); border-radius: var(--r-3); display: grid; }
.composer-box:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--ring); }
.composer textarea {
  width: 100%; resize: none; min-height: 40px; max-height: min(40vh, calc(12 * 1.6em)); overflow-y: auto; border: 0; background: transparent;
  color: var(--ink); padding: 10px 12px 4px; outline: none; line-height: 1.6; border-radius: var(--r-3);
}
.composer-bar { display: flex; align-items: center; gap: 8px; padding: 2px 6px 6px 6px; }
.composer-hint { margin-left: auto; color: var(--muted-2); font-size: 12px; }
.composer-ime { color: var(--muted-2); font-size: 12px; }
.composer-foot { height: 24px; }
.icon-btn {
  position: relative; width: 32px; height: 32px; border-radius: var(--r-pill); border: 0; background: transparent;
  color: var(--ink); font: inherit; cursor: pointer; padding: 0; display: grid; place-items: center; flex: none;
}
.icon-btn[aria-disabled="true"] { color: var(--muted-2); cursor: default; }
[data-tip]:hover::after {
  content: attr(data-tip); position: absolute; left: 0; bottom: calc(100% + 6px); white-space: nowrap; z-index: var(--z-toast);
  padding: 4px 8px; font-size: 12px; background: var(--panel); color: var(--ink-2); border: 1px solid var(--line-2);
  border-radius: var(--r-pill); box-shadow: var(--shadow-pop); pointer-events: none;
}
.icon-btn.send { background: var(--accent); color: var(--accent-ink); font-weight: 700; }
.icon-btn.send:disabled { background: var(--panel-2); color: var(--muted-2); opacity: 1; cursor: not-allowed; }
.icon-btn.send.is-sending { font-size: 0; }
.icon-btn.send.is-sending::before {
  content: ""; width: 14px; height: 14px; box-sizing: border-box; border-radius: var(--r-pill);
  border: 2px solid var(--muted-2); border-top-color: var(--accent); animation: composer-spin .8s linear infinite;
}
@keyframes composer-spin { to { transform: rotate(360deg); } }
@media (max-width: 520px) { .composer-hint { display: none; } }

/* shared controls */
[hidden] { display: none !important; }
button, input, textarea, select { font: inherit; }
button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, a:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
button:disabled { opacity: .45; cursor: not-allowed; }
.quiet-btn, .login-card .quiet-btn { color: var(--ink); background: transparent; border: 1px solid var(--line); border-radius: var(--r-2); padding: 6px 12px; font-size: 13px; cursor: pointer; text-decoration: none; }
.quiet-btn:hover { border-color: var(--muted); background: var(--panel); }
#console-link { text-decoration: none; }

/* dialogs */
.workbench-dialog { width: min(480px, calc(100vw - 32px)); max-height: 85vh; overflow: auto; border: 1px solid var(--line); border-radius: var(--r-3); padding: 24px; color: var(--ink); background: var(--panel); }
.workbench-dialog::backdrop { background: rgba(0, 0, 0, .5); }
.workbench-dialog p { font-size: 14px; line-height: 1.7; color: var(--muted); }
.workbench-dialog fieldset { margin: 16px 0; padding: 12px; border: 1px solid var(--line); border-radius: var(--r-1); }
.workbench-dialog legend { font-size: 14px; }
.workbench-dialog label { display: flex; align-items: center; gap: 8px; padding: 6px 0; font-size: 14px; }
.workbench-dialog .actions { display: flex; justify-content: flex-end; gap: 8px; }
#agent-share-error { color: var(--bad) !important; }
.workbench-dialog input:not([type="checkbox"]), .workbench-dialog select { min-width: 0; width: 100%; padding: 8px; border: 1px solid var(--line); border-radius: var(--r-1); color: var(--ink); background: var(--bg); }
#room-form > label { align-items: start; flex-direction: column; }
#room-error { color: var(--bad); }

/* toast */
.feedback {
  position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); z-index: var(--z-toast);
  max-width: calc(100vw - 32px); padding: 10px 14px; background: var(--panel); color: var(--ink);
  border: 1px solid var(--accent); border-radius: var(--r-2); box-shadow: var(--shadow-pop);
}

@media (max-width: 1023px) { :root { --rail-w: 240px; } }
@media (max-width: 720px) {
  .shell { grid-template-columns: minmax(0, 1fr); }
  .rail { display: none; }
  .shell.threads-open .rail {
    display: grid; position: fixed; inset: 0 auto 0 0; width: min(85vw, 320px); z-index: var(--z-rail-drawer); box-shadow: var(--shadow-pop);
  }
  .rail-backdrop:not([hidden]) {
    display: block; position: fixed; inset: 0; background: rgba(0, 0, 0, .5); z-index: calc(var(--z-rail-drawer) - 1);
  }
  .mobile-threads { display: block; flex: none; }
  .stage-identity { flex: 1 1 0; }
  .stage-head { padding: 8px 12px; }
  .stage-actions { justify-content: flex-end; gap: 6px; }
  .transcript { padding: 16px 12px; }
  .composer-area { width: calc(100% - 24px); }
  .composer textarea { padding: 8px 12px 4px; }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; scroll-behavior: auto !important; } }

/* IME candidate panel and hint (position: fixed, appended to body by the IME bundle; styles only) */
.wb-ime-panel {
  position: fixed; z-index: var(--z-ime-panel); display: flex; align-items: center; gap: 12px; min-height: 32px;
  max-width: calc(100vw - 16px); overflow-x: auto; white-space: nowrap;
  border: 1px solid var(--line-2); border-radius: var(--r-1); background: var(--panel);
  color: var(--ink); padding: 4px 8px; font-size: 14px;
  box-shadow: var(--shadow-pop);
}
.wb-ime-panel .wb-ime-muted { color: var(--muted); }
.wb-ime-panel .wb-ime-pages { font-size: 12px; color: var(--muted-2); }
.wb-ime-list { display: flex; gap: 12px; margin: 0; padding: 0; list-style: none; }
.wb-ime-list .is-active { font-weight: 600; color: var(--accent); }
.shell.threads-open ~ .wb-ime-hint { display: none; }
.wb-ime-hint {
  position: fixed; z-index: var(--z-ime-hint); pointer-events: none; white-space: nowrap;
  font-size: 12px; color: var(--muted-2);
}
`;

const WORKBENCH_JS_TEMPLATE = `
const TOKEN_KEY = "voxloom.workbench.token";
const loginVeil = document.querySelector("#login-veil");
const loginForm = document.querySelector("#login-form");
const loginInput = document.querySelector("#login-token");
const loginHint = document.querySelector("#login-hint");
const threadList = document.querySelector("#thread-list");
const search = document.querySelector("#search");
const transcript = document.querySelector("#transcript");
const composer = document.querySelector("#composer");
const draft = document.querySelector("#draft");
const send = document.querySelector("#send");
const stageTitle = document.querySelector("#stage-title");
const stageAvatar = document.querySelector("#stage-avatar");
const stageHead = document.querySelector("#stage-head");
const stageStatus = document.querySelector("#stage-status");
const pluginRow = document.querySelector("#plugin-row");
const workspaceRow = document.querySelector("#workspace-row");
const teamChips = document.querySelector("#team-chips");
const shell = document.querySelector("#shell");
const transcriptBody = document.querySelector("#transcript-inner");
const loopHost = document.querySelector("#loop-panel");
const loopStrip = document.querySelector("#loop-strip");
const loopCount = document.querySelector("#loop-count");
const whoMenu = document.querySelector("#who-menu");
const jumpNew = document.querySelector("#jump-new");
const railBackdrop = document.querySelector("#rail-backdrop");
const stageActions = document.querySelector(".stage-actions");
const headMenu = document.querySelector("#head-menu");
const headPopover = document.querySelector("#head-popover");

const state = {
  token: "",
  operator: false,
  user: null,
  authMode: "login",
  generation: 0,
  selection: 0,
  consoleOrigin: "",
  agents: [],
  teams: [],
  connectionId: "",
  selectedAgentId: "",
  selectedTeamId: "",
  messages: [],
  stream: null,
  activity: null,
  task: null,
  submitting: {},
  abort: null,
  filter: "",
};
let clockTimer = null;
let feedbackTimer = null;
// Transcript reconcile state: one element per row key; scroll anchoring flags; the first-paint window of a long conversation.
const OPEN_WINDOW = 60, MERGE_MS = 300000;
const rowMap = new Map();
let rowMode = "", emptyHtml = "";
let renderedSelection = -1, renderedAgent = "";
let atBottom = true, forceBottom = false, freshConversation = true;
let renderLimit = 0, windowToken = 0, renderQueued = false, localSeq = 0;
const loopPanel = ${workbenchLoopBrowserSource}({ container: loopHost, request: api });
// The strip follows the panel: hidden together with it, and the summary counts the loop cards.
function syncLoopStrip() {
  const total = loopHost.querySelectorAll(".loop-card").length;
  loopStrip.hidden = Boolean(loopHost.hidden);
  loopCount.textContent = total ? "· " + total : "";
}
if (typeof MutationObserver === "function") {
  new MutationObserver(syncLoopStrip).observe(loopHost, { attributes: true, attributeFilter: ["hidden"], childList: true, subtree: true });
}
syncLoopStrip();

function esc(value) {
  return String(value == null ? "" : value)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function hue(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return hash % 360;
}
function avatarClass(id) { return "tone-" + (hue(id) % 6); }
function mark(name) { return esc(String(name || "·").slice(0, 1)); }
function renderMarkdown(text, final) {
  const renderer = globalThis.voxloomWorkbenchMarkdown;
  if (renderer && typeof renderer.render === "function") return renderer.render(String(text == null ? "" : text), { final: final !== false });
  return "<p>" + esc(text) + "</p>";
}
function storeToken(value) {
  try {
    if (value && state.operator) window.localStorage.setItem(TOKEN_KEY, value);
    else if (!value) window.localStorage.removeItem(TOKEN_KEY);
  } catch (error) {}
}
function readStoredToken() { try { return window.localStorage.getItem(TOKEN_KEY) || ""; } catch (error) { return ""; } }
function authBusy(busy) {
  ["#login-submit", "#register-toggle", "#operator-toggle"].forEach(function(id) { document.querySelector(id).disabled = busy; });
}
function setAuthMode(mode) {
  state.authMode = mode;
  const operator = mode === "operator", register = mode === "register";
  const accountFields = document.querySelector("#account-fields");
  const operatorFields = document.querySelector("#operator-fields");
  const registrationFields = document.querySelector("#registration-fields");
  accountFields.hidden = operator; accountFields.disabled = operator;
  operatorFields.hidden = !operator; operatorFields.disabled = !operator;
  registrationFields.hidden = !register; registrationFields.disabled = !register;
  document.querySelector("#login-title").textContent = operator ? "操作者工作台" : register ? "注册个人空间" : "登录个人空间";
  document.querySelector("#login-submit").textContent = operator ? "进入工作台" : register ? "注册并进入" : "登录";
  document.querySelector("#register-toggle").hidden = operator;
  document.querySelector("#register-toggle").textContent = register ? "已有帐号？登录" : "注册帐号";
  document.querySelector("#operator-toggle").textContent = operator ? "返回帐号登录" : "使用操作者令牌";
  const password = document.querySelector("#login-password");
  password.minLength = register ? 10 : 1;
  password.autocomplete = register ? "new-password" : "current-password";
  password.value = "";
  showLogin();
  if (operator) loginInput.value = readStoredToken();
}
function showLogin(message) {
  loginHint.textContent = message || (state.authMode === "operator" ? "仅供本地操作者使用。令牌只会在此模式保存在这台浏览器。" : "与管理控制台（47821）共用帐号。可在控制台注册并管理全部资源，也可在这里直接登录或注册。");
  loginHint.classList.toggle("is-error", Boolean(message));
  loginVeil.hidden = false;
  shell.inert = true;
  document.querySelector("#login-password").value = "";
  loginInput.value = "";
  (state.authMode === "operator" ? loginInput : document.querySelector("#login-username")).focus();
}
function hideLogin() { loginVeil.hidden = true; shell.inert = false; }
function clearConversation() {
  void loopPanel.select(null);
  state.selection += 1;
  if (state.abort) state.abort.abort();
  state.abort = null; state.selectedAgentId = ""; state.selectedTeamId = ""; state.messages = []; state.stream = null; state.activity = null; state.task = null; state.submitting = {};
  draft.value = ""; draft.style.height = "auto"; updateSend();
}
function clearSession() {
  document.querySelector("#agent-share-dialog").close();
  document.querySelector("#room-dialog").close();
  state.generation += 1;
  clearConversation();
  state.token = ""; state.operator = false; state.user = null; state.connectionId = "";
  state.agents = []; state.teams = []; state.consoleOrigin = "";
  state.filter = ""; search.value = "";
  if (feedbackTimer !== null) { clearTimeout(feedbackTimer); feedbackTimer = null; }
  document.querySelector("#feedback").hidden = true;
  document.querySelector("#feedback").textContent = "";
  whoMenu.open = false;
  loginForm.reset(); document.querySelector("#login-password").value = ""; loginInput.value = ""; authBusy(false);
  setDrawer(false);
  renderIdentity(); renderThreads(); renderTranscript();
}
function guard(generation) {
  if (generation !== state.generation) throw new DOMException("会话已切换", "AbortError");
}
function reportError(error) {
  if (error.name === "AbortError" || error.status === 401) return;
  const target = document.querySelector("#feedback");
  target.textContent = error.message || "请求失败，请重试"; target.hidden = false;
  if (feedbackTimer !== null) clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(function() { feedbackTimer = null; target.hidden = true; }, 4000);
}
function renderIdentity() {
  const name = state.user && (state.user.displayName || state.user.username);
  document.querySelector("#space-identity").textContent = state.operator ? "操作者工作台" : "个人空间";
  document.querySelector("#who-name").textContent = state.operator ? "本地操作者" : name || "个人空间";
  const url = new URL(window.location.href);
  url.port = "47821"; url.pathname = "/"; url.search = ""; url.hash = "";
  if (state.consoleOrigin) {
    try {
      const configured = new URL(state.consoleOrigin);
      if (["http:", "https:"].includes(configured.protocol)) url.href = configured.origin + "/";
    } catch (error) {}
  }
  url.username = ""; url.password = "";
  document.querySelector("#console-link").href = url.href;
}
class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function api(path, options) {
  options = options || {};
  const generation = state.generation;
  const headers = {};
  const expectedAccount = options.accountId || (state.user && state.user.userId);
  if (!state.operator && expectedAccount) headers["x-voxloom-account-id"] = expectedAccount;
  if (state.operator && state.token) headers.Authorization = "Bearer " + state.token;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(path.startsWith("/api/") ? path : "/api/workbench/v1" + path, {
      method: options.method || "GET", credentials: "same-origin", cache: "no-store",
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) { guard(generation); throw error; }
  guard(generation);
  if (response.status === 401) {
    const message = state.operator ? "访问令牌无效或已失效" : "登录已失效，或帐号密码不正确，请重新登录";
    if (state.operator) storeToken("");
    clearSession(); showLogin(message);
    throw new ApiError(401, message);
  }
  if (options.stream && response.ok) return response;
  const payload = await response.json().catch(function() { return {}; });
  guard(generation);
  if (response.status === 409 && payload.code === "account_changed") {
    const message = "帐号已在其他窗口切换，请刷新或重新登录后继续。";
    clearSession(); showLogin(message);
    throw new ApiError(409, message);
  }
  if (!response.ok) {
    const message = ({ USERNAME_TAKEN: "用户名已被使用，请换一个", INVALID_CREDENTIALS: "用户名或密码不正确", INVALID_INPUT: "请检查输入：用户名需为 3–64 位字母、数字、下划线、点或连字符，密码需为 10–256 个字符" })[payload.code];
    throw new ApiError(response.status, message || payload.message || "请求失败");
  }
  return payload;
}
function authenticationBody(values, mode) {
  const body = { username: String(values.get("username") || "").trim(), password: String(values.get("password") || "") };
  if (mode === "register") {
    const displayName = String(values.get("displayName") || "").trim();
    if (displayName) body.displayName = displayName;
  }
  return body;
}

function selectedAgent() {
  return state.agents.find(function(item) { return item.agentId === state.selectedAgentId; }) || null;
}
function hasVisibleAnswer(content) {
  const text = String(content || "").trim();
  return text !== "" && text !== "正在整理答案…";
}
function isBusy() {
  if (state.task || state.activity) return true;
  return Boolean(state.stream && !hasVisibleAnswer(state.stream.content));
}
// A private task's running state. The elapsed time is computed here from the task's start, never from a heartbeat.
const TASK_TEXT = {
  queued: "排队中",
  running: "任务执行中",
  waiting_for_input: "等待你回答",
  waiting_for_approval: "等待你批准（见下方卡片）",
  account_needed: "需要连接账号",
};
function elapsedText(since) {
  const total = Math.max(0, Math.floor((Date.now() - (Number(since) || Date.now())) / 1000));
  const minutes = Math.floor(total / 60);
  return "已用 " + (minutes > 0 ? minutes + " 分 " : "") + (total % 60) + " 秒";
}
function taskLabel(task) {
  const base = TASK_TEXT[task.state] || "任务执行中";
  return task.state === "running" ? base + " · " + elapsedText(task.since) : base;
}
function thinkingMarkup(name, label, task) {
  const running = Boolean(task && task.state === "running");
  const step = running && task.step ? '<div class="thinking-step">' + esc(task.step) + '</div>' : "";
  const recent = running && Array.isArray(task.recent) ? task.recent.slice(0, 2).map(function(item) { return '<div class="thinking-recent">' + esc(item) + '</div>'; }).join("") : "";
  return '<div class="meta">' + esc(name) +
    '</div><div class="task-state"><div class="thinking" aria-label="' + esc(label) +
    '"><i></i><i></i><i></i></div><div class="task-label" id="task-label">' + esc(label) + '</div>' + step + recent + '</div>';
}
function setDrawer(open) {
  shell.classList.toggle("threads-open", open);
  document.querySelector("#toggle-threads").setAttribute("aria-expanded", String(open));
  railBackdrop.hidden = !open;
}
// Actions that may move into the overflow menu, in original order. Chips and the thread toggle never move.
function layoutStageActions() {
  if (!stageActions || !headMenu || !headPopover) return;
  const movable = ["task-mode-toggle", "agent-share-toggle", "room-members-toggle"].map(function(id) { return document.querySelector("#" + id); });
  const restore = function() {
    movable.forEach(function(button) { if (button && button.parentNode === headPopover) stageActions.insertBefore(button, teamChips || headMenu); });
  };
  // Items overflow on the start side (justify-content: flex-end), which scrollWidth ignores: sum the item widths instead.
  const fits = function() {
    let total = 0, count = 0;
    Array.prototype.forEach.call(stageActions.children, function(el) {
      if (el.hidden) return;
      total += el.getBoundingClientRect().width; count += 1;
    });
    return total + Math.max(0, count - 1) * 8 <= stageActions.clientWidth + 0.5;
  };
  if (!stageActions.clientWidth || typeof stageActions.getBoundingClientRect !== "function") return;
  restore();
  headMenu.hidden = true;
  if (fits()) return;
  headMenu.hidden = false;
  for (let index = movable.length - 1; index >= 0 && !fits(); index -= 1) {
    const button = movable[index];
    if (button && !button.hidden) headPopover.insertBefore(button, headPopover.firstChild);
  }
  if (!headPopover.firstChild) { headMenu.hidden = true; headMenu.open = false; }
}
function idleSubtitle(agent) {
  const team = selectedTeam();
  if (team) {
    const coordinator = (state.agents || []).find(function(item) { return item.agentId === team.coordinatorAgentId; });
    return "团队 · 协调人 " + ((coordinator && coordinator.displayName) || team.name);
  }
  if (agent.isRoom) return (agent.members || []).length + " 位成员 · " + (agent.ownerDisplayName || "");
  return "";
}
function lastTimeText(agent) {
  const last = agent.lastMessage;
  return last && typeof last.occurredAt === "number" ? "最近 " + formatRailTime(last.occurredAt, Date.now()) : "";
}
function setBusyChrome(agent, busy, label) {
  if (stageHead) stageHead.classList.toggle("is-busy", Boolean(busy));
  if (stageAvatar) {
    if (busy) stageAvatar.classList.add("is-busy");
    else stageAvatar.classList.remove("is-busy");
  }
  if (!stageStatus) return;
  if (!agent) { stageStatus.textContent = ""; return; }
  const fixed = idleSubtitle(agent);
  stageStatus.textContent = fixed || (busy ? (label || "正在思考") : lastTimeText(agent));
}
// Approval cards: every string is host data from the card and goes through esc(); buttons exist only for a pending card.
const APPROVAL_OUTCOME = { approved: "已批准", rejected: "已拒绝", expired: "已过期或已变化" };
function countdownText(expiresAt) {
  const left = Math.floor((Number(expiresAt) - Date.now()) / 1000);
  if (!(left > 0)) return "已过期";
  const minutes = Math.floor(left / 60), seconds = left % 60;
  return "剩余 " + minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
}
function approvalCardMarkup(message, agent) {
  const card = message.card || {};
  const id = String(card.approvalId || "");
  let body = "";
  if (Array.isArray(card.items) && card.items.length) {
    body = "<dl>" + card.items.map(function(item) {
      const confirm = item.tier === "confirm";
      return "<div><dt>" + esc(item.label) + '<span class="tier ' + (confirm ? "is-confirm" : "is-direct") + '">' + (confirm ? "需要你确认" : "无需确认") + "</span></dt>" +
        "<dd>" + esc(item.before) + " → " + esc(item.after) + "</dd></div>";
    }).join("") + "</dl>";
  } else if (card.summary) {
    body = "<dl><div><dt>目标</dt><dd>" + esc(card.summary.target) + "</dd></div><div><dt>效果</dt><dd>" + esc(card.summary.effect) + "</dd></div></dl>";
  }
  let foot;
  if (card.state === "pending") {
    const off = state.submitting[id] || !(Number(card.expiresAt) > Date.now()) ? " disabled" : "";
    foot = '<div class="expiry" data-expires="' + esc(card.expiresAt) + '">' + esc(countdownText(card.expiresAt)) + "</div>" +
      '<div class="actions"><button type="button" class="primary-btn" data-approval-act="approve" data-approval-id="' + esc(id) + '"' + off + ">批准</button>" +
      '<button type="button" class="quiet-btn" data-approval-act="reject" data-approval-id="' + esc(id) + '"' + off + ">拒绝</button></div>" +
      (state.submitting[id] ? '<div class="outcome">正在提交…</div>' : "");
  } else {
    foot = '<div class="outcome">' + esc(APPROVAL_OUTCOME[card.state] || "已过期或已变化") + "</div>";
  }
  return '<div class="meta">' + esc(message.actorDisplayName || agent.displayName) + '</div><section class="approval-card" data-approval="' + esc(id) + '">' +
    "<h4>需要你确认一项操作</h4>" + body + foot + "</section>";
}
// One timer for what changes with the clock: the elapsed time of a running task and the countdown of a pending card.
function tickClock() {
  clockTimer = null;
  const running = Boolean(state.task && state.task.state === "running");
  if (running) {
    const text = taskLabel(state.task);
    const label = document.querySelector("#task-label");
    if (label) label.textContent = text;
    if (stageStatus) stageStatus.textContent = text;
  }
  const cards = document.querySelectorAll("[data-expires]");
  cards.forEach(function(node) { node.textContent = countdownText(node.dataset.expires); });
  scheduleClock();
}
function scheduleClock() {
  if (clockTimer !== null) return;
  const pending = state.messages.some(function(message) { return message.card && message.card.state === "pending"; });
  if (!(state.task && state.task.state === "running") && !pending) return;
  clockTimer = setTimeout(tickClock, 1000);
}
const TEAM_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><circle cx="9" cy="8" r="3"/><circle cx="17" cy="9" r="2.4"/><path d="M3 19c0-3.2 2.7-5.2 6-5.2s6 2 6 5.2"/><path d="M15.5 14.2c3 0 5.5 1.7 5.5 4.6"/></svg>';
const COLLAPSED_TEAMS_KEY = "voxloom.workbench.collapsed-teams";
const RAIL_COLLAPSED_KEY = "voxloom.workbench.rail.collapsed";
function stringList(value) {
  return Array.isArray(value) ? value.filter(function(item) { return typeof item === "string"; }) : [];
}
// Folded rail state: { sections: [...], teams: [...] }. The pre-redesign key held a bare
// array of team ids; it is read as "teams" until the first write under the new key.
function readRailCollapsed() {
  try {
    const raw = window.localStorage.getItem(RAIL_COLLAPSED_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { sections: stringList(parsed.sections), teams: stringList(parsed.teams) };
    }
    const legacy = window.localStorage.getItem(COLLAPSED_TEAMS_KEY);
    return { sections: [], teams: legacy ? stringList(JSON.parse(legacy)) : [] };
  } catch (error) { return { sections: [], teams: [] }; }
}
function writeRailCollapsed(value) {
  try { window.localStorage.setItem(RAIL_COLLAPSED_KEY, JSON.stringify({ sections: value.sections, teams: value.teams })); } catch (error) { /* per-viewer convenience only */ }
}
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
function pad2(value) { return (value < 10 ? "0" : "") + value; }
// Right-aligned rail time: HH:mm today, 昨天, 周X within 7 days, MM-dd this year, YYYY-MM-dd otherwise.
function formatRailTime(ms, now) {
  if (typeof ms !== "number" || !isFinite(ms)) return "";
  const at = new Date(ms);
  const current = new Date(typeof now === "number" ? now : Date.now());
  const startOf = function(date) { return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(); };
  const days = Math.round((startOf(current) - startOf(at)) / 86400000);
  if (days <= 0) return pad2(at.getHours()) + ":" + pad2(at.getMinutes());
  if (days === 1) return "昨天";
  if (days < 7) return WEEKDAYS[at.getDay()];
  const monthDay = pad2(at.getMonth() + 1) + "-" + pad2(at.getDate());
  return at.getFullYear() === current.getFullYear() ? monthDay : at.getFullYear() + "-" + monthDay;
}
function selectedTeam() {
  if (!state.selectedTeamId) return null;
  return (state.teams || []).find(function(item) { return item.teamId === state.selectedTeamId; }) || null;
}
function toggleRailEntry(kind, id) {
  const folded = readRailCollapsed();
  const ids = folded[kind];
  const index = ids.indexOf(id);
  if (index >= 0) ids.splice(index, 1); else ids.push(id);
  writeRailCollapsed(folded);
  renderThreads();
}
function toggleTeam(teamId) { toggleRailEntry("teams", teamId); }
function toggleSection(section) { toggleRailEntry("sections", section); }
// Agents that @mention chips offer for the current conversation: the selected
// team's other openable members, otherwise every other Agent.
function chipMates(agent) {
  if (agent.isRoom) return (agent.members || []).filter(function(member) { return member.kind === "agent"; }).map(function(member) { return { displayName: member.handle }; });
  const team = selectedTeam();
  if (!team) return state.agents.filter(function(item) { return !item.shared && item.agentId !== agent.agentId; });
  const seen = {};
  const mates = [];
  team.members.forEach(function(member) {
    if (!member.openable || member.agentId === agent.agentId || seen[member.agentId]) return;
    const known = state.agents.find(function(item) { return item.agentId === member.agentId; });
    if (!known) return;
    seen[member.agentId] = true;
    mates.push(known);
  });
  return mates;
}
function snippetOf(lastMessage, busy) {
  if (busy) return "正在思考…";
  return lastMessage && lastMessage.text ? lastMessage.text : "还没有消息";
}
function railTimeMarkup(lastMessage) {
  const at = lastMessage ? formatRailTime(lastMessage.occurredAt, Date.now()) : "";
  return '<span class="thread-meta">' + (at ? '<time>' + esc(at) + '</time>' : "") + '<i class="dot" hidden></i></span>';
}
function memberRowMarkup(team, member, query) {
  const label = member.isCoordinator ? "协调" : (member.role || "");
  const badge = member.isCoordinator ? '<em class="badge">协调</em>' : "";
  const role = !member.isCoordinator && member.role ? '<small>' + esc(member.role) + '</small>' : "";
  const avatar = '<span class="avatar ' + avatarClass(member.agentId) + '">' + mark(member.displayName) + '</span>';
  if (!member.openable) {
    const why = "无法在此打开：该成员是远程 Agent、其他帐号授权的 Agent，或已停用。";
    return '<span class="thread member is-disabled" aria-disabled="true" tabindex="0" title="' + esc(why) + '" aria-label="' +
      esc(member.displayName + (label ? "（" + label + "）" : "") + "：" + why) + '">' + avatar +
      '<span class="thread-text"><strong>' + esc(member.displayName) + badge + '</strong>' + role + '</span></span>';
  }
  const active = !state.selectedTeamId && member.agentId === state.selectedAgentId ? " is-active" : "";
  return '<button type="button" class="thread member' + active + '" data-agent="' + esc(member.agentId) + '">' + avatar +
    '<span class="thread-text"><strong>' + esc(member.displayName) + badge + '</strong>' + role + '</span></button>';
}
function lastAt(item) { return item.lastMessage && typeof item.lastMessage.occurredAt === "number" ? item.lastMessage.occurredAt : -1; }
function byTitle(left, right) { return String(left.displayName || "").localeCompare(String(right.displayName || ""), "zh-Hans-CN"); }
function byRecent(left, right) { return lastAt(right) - lastAt(left) || byTitle(left, right); }
function roomSnippet(room) {
  const last = room.lastMessage;
  if (last && last.text) return (last.direction === "inbound" ? "我：" : "") + last.text;
  return (room.members || []).length + " 位成员 · " + (room.ownerDisplayName || "");
}
function roomRowMarkup(room) {
  const active = !state.selectedTeamId && room.agentId === state.selectedAgentId ? " is-active" : "";
  return '<button type="button" class="thread room' + active + '" data-agent="' + esc(room.agentId) + '">' +
    '<span class="avatar room-avatar" aria-hidden="true">#</span>' +
    '<span class="thread-text"><strong>' + esc(room.displayName) + '</strong><small>' + esc(roomSnippet(room)) + '</small></span>' +
    railTimeMarkup(room.lastMessage) + '</button>';
}
function agentRowMarkup(item) {
  const active = !state.selectedTeamId && item.agentId === state.selectedAgentId ? " is-active" : "";
  const busy = Boolean(active) && isBusy();
  const badge = item.shared ? '<em class="badge is-shared">共享</em>' : "";
  const sub = item.shared ? "组内共享 · " + (item.ownerDisplayName || "") : snippetOf(item.lastMessage, busy);
  return '<button type="button" class="thread' + (item.shared ? " shared" : "") + active + '" data-agent="' + esc(item.agentId) + '">' +
    '<span class="avatar ' + avatarClass(item.agentId) + (busy ? " is-busy" : "") + '">' + mark(item.displayName) + '</span>' +
    '<span class="thread-text"><strong>' + esc(item.displayName) + badge + '</strong><small>' + esc(sub) + '</small></span>' +
    railTimeMarkup(item.lastMessage) + '</button>';
}
function teamNodeMarkup(team, members, open) {
  const active = team.teamId === state.selectedTeamId ? " is-active" : "";
  const busy = Boolean(active) && isBusy();
  const panel = "team-members-" + team.teamId;
  const toggle = '<button type="button" class="team-toggle" data-toggle-team="' + esc(team.teamId) + '" aria-expanded="' + open +
    '" aria-controls="' + esc(panel) + '" aria-label="' + (open ? "收起团队 " : "展开团队 ") + esc(team.name) + '"><span class="chev" aria-hidden="true">' + (open ? "▾" : "▸") + '</span></button>';
  const disabledBadge = team.enabled ? "" : '<em class="badge is-off">已停用</em>';
  const body = '<span class="avatar team-avatar">' + TEAM_ICON + '</span><span class="thread-text"><strong>' + esc(team.name) + disabledBadge + '</strong><small>' +
    esc(snippetOf(team.lastMessage, busy)) + '</small></span>' + railTimeMarkup(team.lastMessage);
  const head = team.conversationId
    ? '<button type="button" class="thread team-open' + active + '" data-team="' + esc(team.teamId) + '" data-agent="' + esc(team.coordinatorAgentId) + '">' + body + '</button>'
    : '<span class="thread team-open is-disabled" aria-disabled="true" tabindex="0" title="无法在此打开：团队协调人不可用。">' + body + '</span>';
  return '<section class="team-node" data-team-node="' + esc(team.teamId) + '"><div class="team-row">' + toggle + head + '</div>' +
    '<div class="team-members" id="' + esc(panel) + '" role="group" aria-label="' + esc(team.name + " 的成员") + '"' + (open ? "" : " hidden") + '>' +
    members.map(function(member) { return memberRowMarkup(team, member); }).join("") + '</div></section>';
}
function groupMarkup(section, label, count, open, rows, action) {
  const body = "rail-group-" + section;
  return '<section class="rail-group" data-rail-group="' + section + '"><h3 class="rail-heading">' +
    '<button type="button" class="rail-group-toggle" data-toggle-section="' + section + '" aria-expanded="' + open + '" aria-controls="' + body + '">' +
    '<span class="chev" aria-hidden="true">' + (open ? "▾" : "▸") + '</span><span>' + label + '</span><span class="count">(' + count + ')</span></button>' +
    (action || "") + '</h3><div class="rail-group-body" id="' + body + '"' + (open ? "" : " hidden") + '>' + rows + '</div></section>';
}
function renderThreads() {
  const query = state.filter.trim().toLowerCase();
  const matches = function(text) { return String(text || "").toLowerCase().includes(query); };
  const teams = state.teams || [];
  const inTeam = {};
  teams.forEach(function(team) {
    if (!team.enabled) return;
    team.members.forEach(function(member) { inTeam[member.agentId] = true; });
  });
  const folded = readRailCollapsed();
  // A search reveals every matching row, regardless of the saved folds.
  const isOpen = function(section) { return query ? true : folded.sections.indexOf(section) < 0; };
  const groups = [];
  const canCreateRoom = Boolean(state.sharingAvailable && !state.operator);

  const rooms = state.agents.filter(function(item) { return item.isRoom && (!query || matches(item.displayName)); }).sort(byRecent);
  if (rooms.length || (canCreateRoom && !query)) {
    const add = canCreateRoom ? '<button type="button" class="rail-group-add" id="room-create" aria-label="新建讨论" title="新建讨论">+</button>' : "";
    groups.push(groupMarkup("rooms", "群聊", rooms.length, isOpen("rooms"), rooms.map(roomRowMarkup).join(""), add));
  }

  const teamRows = [];
  teams.forEach(function(team) {
    const nameHit = !query || matches(team.name);
    const members = team.members.filter(function(member) {
      return nameHit || matches(member.displayName) || matches(member.role);
    });
    if (!members.length) return;
    teamRows.push(teamNodeMarkup(team, members, query ? true : folded.teams.indexOf(team.teamId) < 0));
  });
  if (teamRows.length) groups.push(groupMarkup("teams", "团队", teamRows.length, isOpen("teams"), teamRows.join("")));

  const direct = state.agents.filter(function(item) {
    return !item.isRoom && !inTeam[item.agentId] && (!query || matches(item.displayName));
  });
  const own = direct.filter(function(item) { return !item.shared; }).sort(byRecent);
  const shared = direct.filter(function(item) { return item.shared; }).sort(byRecent);
  const directRows = own.concat(shared);
  if (directRows.length) groups.push(groupMarkup("direct", "私聊", directRows.length, isOpen("direct"), directRows.map(agentRowMarkup).join("")));

  if (!directRows.length && !query) {
    groups.push('<p class="empty-copy">还没有可对话的 Agent。请在管理控制台创建。</p>');
  } else if (!groups.length) {
    groups.push('<p class="empty-copy">没有匹配的 Agent</p>');
  }
  threadList.innerHTML = groups.join("");
}
function workspaceLine(agent) {
  if (agent && agent.shared) return "";
  const ws = agent && agent.workspace;
  if (!ws) return "";
  if (ws.source === "none") return "工作目录 · 无";
  const parts = (ws.directories || []).map(function(item) {
    return item.label + "（" + (item.access === "read_write" ? "读写" : "只读") + (item.isDefault ? "，默认" : "") + "）";
  });
  let line = "工作目录 · " + (parts.join(" · ") || "无");
  if (ws.source === "agent" && !ws.writeAllowed && ws.reason) line += " · " + ws.reason;
  return line;
}
function drawTranscript(expanding) {
  const agent = selectedAgent();
  document.querySelector("#agent-share-toggle").hidden = !(agent && !agent.shared && !state.operator && state.sharingAvailable);
  document.querySelector("#room-members-toggle").hidden = !(agent && agent.isRoom);
  renderIdentity();
  if (!agent) {
    stageTitle.textContent = "选择一个 Agent";
    stageAvatar.textContent = "·";
    stageAvatar.className = "avatar";
    setBusyChrome(null, false);
    draft.placeholder = "先选择一个 Agent";
    draft.disabled = true;
    updateSend();
    showEmpty('<div class="empty-copy"><p>从左侧选择一个 Agent，开始对话。同事之间可以 @转交。通过管理控制台管理模型、Agents、渠道与知识库。</p></div>');
    pluginRow.innerHTML = '<span class="plug" aria-hidden="true">⌁</span><span>插件</span>';
    workspaceRow.hidden = true;
    if (teamChips) teamChips.innerHTML = "";
    return;
  }
  const team = selectedTeam();
  if (team) {
    stageTitle.textContent = "团队 · " + team.name;
    stageAvatar.innerHTML = TEAM_ICON;
    stageAvatar.className = "avatar team-avatar";
  } else {
    stageTitle.textContent = (agent.isRoom ? "讨论 · " : "") + agent.displayName;
    stageAvatar.textContent = String(agent.displayName || "·").slice(0, 1);
    stageAvatar.className = "avatar " + avatarClass(agent.agentId);
  }
  const mates = agent.shared && !agent.isRoom ? [] : chipMates(agent);
  draft.placeholder = agent.isRoom ? "在 " + agent.displayName + " 讨论，@Agent 请它回复" : mates.length
    ? "给 " + (team ? "团队 " + team.name : agent.displayName) + " 发消息，或 @同事 转交"
    : "给 " + (team ? "团队 " + team.name : agent.displayName) + " 发消息";
  draft.disabled = false;
  updateSend();
  pluginRow.innerHTML = '<span class="plug" aria-hidden="true">⌁</span><span>' + esc(agent.isRoom ? "讨论群 · " + (agent.members || []).length + " 位成员 · " + agent.ownerDisplayName : agent.shared ? "组内共享 · 使用 " + agent.ownerDisplayName + " 选定的账号" : "插件") + '</span>';
  const wsLine = workspaceLine(agent);
  workspaceRow.innerHTML = esc(wsLine);
  workspaceRow.hidden = !wsLine;
  if (teamChips) {
    teamChips.innerHTML = mates.map(function(item) {
      return '<button type="button" class="team-chip" data-mention="' + esc(item.displayName) + '">@' +
        esc(item.displayName) + '</button>';
    }).join("");
  }
  if (renderedSelection !== state.selection || renderedAgent !== state.selectedAgentId) {
    renderedSelection = state.selection; renderedAgent = state.selectedAgentId;
    rowMap.clear(); transcriptBody.innerHTML = ""; rowMode = ""; emptyHtml = "";
    freshConversation = true; forceBottom = true; renderLimit = 0; windowToken += 1;
  }
  const busy = isBusy();
  const label = state.task ? taskLabel(state.task) : state.activity || "正在思考";
  setBusyChrome(agent, busy, label);
  updateSend();
  renderTaskToggle(agent);
  if (!state.messages.length && !state.stream && !state.activity && !state.task) {
    const copy = agent.isRoom ? "与群成员一起讨论，@Agent 时由它回复。" : "给 " + agent.displayName +
      (mates.length ? " 发消息，或点右上角 @同事 把任务转交。" : " 发一条消息。");
    showEmpty('<div class="empty-copy"><span class="avatar ' + avatarClass(agent.agentId || "") + '">' + mark(agent.displayName) + '</span><p>' + esc(copy) + '</p></div>');
    return;
  }
  if (rowMode !== "rows") { transcriptBody.innerHTML = ""; rowMap.clear(); rowMode = "rows"; emptyHtml = ""; }
  if (freshConversation && state.messages.length) {
    freshConversation = false;
    // A long conversation paints its newest rows first; the rest is inserted above on the next frame.
    if (!expanding && typeof requestAnimationFrame === "function" && state.messages.length > OPEN_WINDOW) {
      renderLimit = OPEN_WINDOW;
      const token = ++windowToken;
      requestAnimationFrame(function() { if (token === windowToken) expandWindow(); });
    }
  }
  const follow = atBottom || forceBottom;
  const changed = reconcileRows(transcriptRows(agent, busy, label));
  forceBottom = false;
  if (!expanding) {
    if (follow) scrollToBottom();
    else if (changed) jumpNew.hidden = false;
  }
  scheduleClock();
}
function renderTranscript() { drawTranscript(false); layoutStageActions(); }
function scheduleTranscriptRender() {
  if (typeof requestAnimationFrame !== "function") { renderTranscript(); return; }
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(function() { renderQueued = false; renderTranscript(); });
}
function scrollToBottom() {
  transcript.scrollTop = transcript.scrollHeight;
  atBottom = true;
  jumpNew.hidden = true;
}
function expandWindow() {
  renderLimit = 0;
  const height = transcript.scrollHeight, top = transcript.scrollTop, wasBottom = atBottom;
  drawTranscript(true);
  if (wasBottom) scrollToBottom(); else transcript.scrollTop = top + (transcript.scrollHeight - height);
}
function showEmpty(html) {
  if (rowMode !== "empty" || emptyHtml !== html) { transcriptBody.innerHTML = html; emptyHtml = html; }
  rowMode = "empty"; rowMap.clear(); jumpNew.hidden = true; atBottom = true;
}
function clockText(ts, seconds) {
  const date = new Date(ts);
  return pad2(date.getHours()) + ":" + pad2(date.getMinutes()) + (seconds ? ":" + pad2(date.getSeconds()) : "");
}
function dayText(ts) {
  const date = new Date(ts);
  return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate());
}
function validTime(value) { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : 0; }
// Agents in a room are told apart from people by actor id: "<ownerId>:<agentId>" in messages, kind "agent" in the member list.
function isAgentActor(agent, actorId) {
  if (!agent || !agent.isRoom || !actorId) return false;
  return String(actorId).indexOf(":") >= 0 || (agent.members || []).some(function(member) { return member.kind === "agent" && member.id === actorId; });
}
function avatarMarkup(actorId, name, ai) {
  return '<span class="avatar ' + avatarClass(String(actorId || "")) + '">' + mark(name) + (ai ? '<i class="ai">AI</i>' : "") + "</span>";
}
function headMarkup(inner, ts) {
  return '<div class="msg-head">' + inner + (ts ? '<time class="msg-time">' + clockText(ts) + "</time>" : "") + "</div>";
}
// Ordered row descriptors. signature covers everything the markup depends on, so html() (Markdown included) runs only for new or changed rows.
function transcriptRows(agent, busy, label) {
  const rows = [], used = new Set();
  const add = function(row) {
    let key = row.key, n = 1;
    while (used.has(key)) { n += 1; key = row.key + "#" + n; }
    used.add(key); row.key = key; rows.push(row);
  };
  const all = state.messages;
  const first = renderLimit && all.length > renderLimit ? all.length - renderLimit : 0;
  let prev = null, lastDay = "";
  for (let i = first; i < all.length; i += 1) {
    const message = all[i];
    if (!message.messageId) message.messageId = "local:" + (++localSeq);
    const ts = validTime(message.occurredAt), day = ts ? dayText(ts) : "";
    if (day && lastDay && day !== lastDay) add({ key: "date:" + day, tag: "div", className: "date-sep", role: "separator", signature: day, html: function() { return "<span>" + day + "</span>"; } });
    if (day) lastDay = day;
    const title = ts ? clockText(ts, true) : "";
    if (message.messageType === "notice") {
      add({ key: "notice:" + message.messageId, tag: "div", className: "notice", signature: JSON.stringify(["n", message.text]),
        html: function() { return '<span class="notice-text">' + esc(message.text) + '</span><button type="button" class="quiet-btn" data-retry="' + esc(message.messageId) + '">重试</button>'; } });
      prev = null;
      continue;
    }
    if (message.messageType === "approval_card" && message.card) {
      const card = message.card, id = String(card.approvalId || "");
      add({ key: "approval:" + id, tag: "article", className: "msg is-bot",
        signature: JSON.stringify(["a", card.state, card.revision, Boolean(state.submitting[id]), Number(card.expiresAt) > Date.now(), card.expiresAt, message.actorDisplayName]),
        html: function() { return approvalCardMarkup(message, agent); } });
      prev = null;
      continue;
    }
    const mine = message.direction === "inbound" &&
      (!message.actorId || message.actorId === "local-operator" || state.user && message.actorId === state.user.userId);
    const peer = !agent.isRoom && !mine && message.actorId && message.actorId !== agent.agentId;
    const actorId = message.actorId || "";
    if (mine) {
      add({ key: message.messageId, tag: "article", className: "msg is-user", title: title, signature: JSON.stringify(["u", message.text, ts]),
        html: function() { return '<div class="md">' + renderMarkdown(message.text, true) + "</div>" + (ts ? '<div class="msg-time">' + clockText(ts) + "</div>" : ""); } });
      prev = null;
      continue;
    }
    if (peer) {
      const name = message.direction === "inbound" ? (message.actorDisplayName || "同事") + " 委派" : (message.actorDisplayName || agent.displayName);
      add({ key: message.messageId, tag: "article", className: "msg is-peer", title: title, signature: JSON.stringify(["p", message.text, name, ts]),
        html: function() { return headMarkup('<span class="msg-name">' + esc(name) + "</span>", ts) + '<div class="md">' + renderMarkdown(message.text, true) + "</div>"; } });
      prev = null;
      continue;
    }
    const continued = Boolean(prev && prev.actorId === actorId && ts && prev.ts && ts >= prev.ts && ts - prev.ts < MERGE_MS && prev.day === day);
    const className = "msg is-bot" + (continued ? " is-continued" : "");
    const name = message.actorDisplayName || agent.displayName;
    const ai = isAgentActor(agent, actorId);
    add({ key: message.messageId, tag: "article", className: className, title: title, signature: JSON.stringify(["b", className, message.text, name, ai, ts]),
      html: function() {
        return (continued ? "" : headMarkup(avatarMarkup(actorId || agent.agentId, name, ai) + '<span class="msg-name">' + esc(name) + "</span>", ts)) +
          '<div class="md">' + renderMarkdown(message.text, true) + "</div>";
      } });
    prev = { actorId: actorId, ts: ts, day: day };
  }
  if (state.stream && hasVisibleAnswer(state.stream.content)) {
    const now = Date.now();
    const continued = Boolean(prev && prev.ts && prev.actorId === (agent.agentId || "") && now - prev.ts < MERGE_MS && prev.day === dayText(now));
    const className = "msg is-bot" + (continued ? " is-continued" : "");
    const content = state.stream.content;
    add({ key: "stream:" + (state.stream.streamId || ""), tag: "article", className: className, signature: JSON.stringify(["s", className, agent.displayName]),
      html: function() { return continued ? "" : headMarkup(avatarMarkup(agent.agentId, agent.displayName, false) + '<span class="msg-name">' + esc(agent.displayName) + "</span>", 0); },
      stream: { content: content, html: function() { return renderMarkdown(content, false); } } });
  } else if (busy) {
    add({ key: "thinking", tag: "article", className: "msg is-bot is-pending", signature: JSON.stringify(["t", agent.displayName, label, state.task && state.task.state === "running" ? [state.task.step, state.task.recent || []] : ""]),
      html: function() { return thinkingMarkup(agent.displayName, label, state.task); } });
  }
  return rows;
}
function paintRow(entry, row) {
  const el = entry.el;
  el.className = row.className;
  if (row.title) el.setAttribute("title", row.title);
  el.innerHTML = row.html();
  entry.md = null; entry.mdSource = null;
  if (row.stream) {
    const md = document.createElement("div");
    md.className = "md";
    md.innerHTML = row.stream.html();
    el.appendChild(md);
    entry.md = md; entry.mdSource = row.stream.content;
  }
  entry.signature = row.signature;
}
// Reuse an element while its key and signature hold; repaint on a changed signature; the stream row only swaps its .md.
function reconcileRows(rows) {
  let changed = false;
  const wanted = new Set(), ordered = [];
  rows.forEach(function(row) {
    let entry = rowMap.get(row.key);
    if (!entry) {
      const el = document.createElement(row.tag);
      if (row.role) el.setAttribute("role", row.role);
      entry = { el: el, signature: "", md: null, mdSource: null };
      rowMap.set(row.key, entry);
      paintRow(entry, row);
      changed = true;
    } else if (entry.signature !== row.signature) {
      paintRow(entry, row);
      changed = true;
    } else if (row.stream && entry.mdSource !== row.stream.content) {
      entry.md.innerHTML = row.stream.html();
      entry.mdSource = row.stream.content;
      changed = true;
    }
    wanted.add(row.key);
    ordered.push(entry.el);
  });
  rowMap.forEach(function(entry, key) {
    if (wanted.has(key)) return;
    entry.el.remove();
    rowMap.delete(key);
    changed = true;
  });
  let cursor = transcriptBody.firstChild;
  ordered.forEach(function(el) {
    if (el === cursor) cursor = cursor.nextSibling;
    else transcriptBody.insertBefore(el, cursor);
  });
  return changed;
}
// The owner's 私有任务 switch for this conversation. Not shown to the operator token, which has no account to run a task as.
const TASK_TOGGLE_HINT = "开启后，你在这个会话里发的消息会作为你本人的私有任务执行：Agent 可以使用你自己的工具和已连接的账号，也可以通过对话配置定时任务（定时执行结果在「我的任务」查看）。需要你确认的操作会以卡片出现在对话里；任务运行期间对话会一直显示“执行中”。关闭后恢复为普通对话。";
function renderTaskToggle(agent) {
  const toggle = document.querySelector("#task-mode-toggle");
  if (!toggle) return;
  const show = Boolean(agent && !agent.shared && !state.operator && state.user && agent.installationId);
  toggle.hidden = !show;
  if (!show) return;
  const on = agent.taskMode === "private_task";
  toggle.textContent = "私有任务：" + (on ? "开" : "关");
  toggle.title = TASK_TOGGLE_HINT;
  toggle.setAttribute("aria-pressed", String(on));
  toggle.disabled = Boolean(state.togglingTaskMode);
}
async function toggleTaskMode() {
  const agent = selectedAgent();
  if (!agent || !agent.conversationId || state.togglingTaskMode) return;
  const generation = state.generation, selection = state.selection;
  state.togglingTaskMode = true; renderTaskToggle(agent);
  try {
    const next = agent.taskMode === "private_task" ? "conversation" : "private_task";
    const saved = await api("/conversations/" + encodeURIComponent(agent.conversationId) + "/task-mode", {
      method: "POST", body: { taskMode: next, expectedRevision: agent.installationRevision },
    });
    agent.taskMode = saved.taskMode; agent.installationRevision = saved.installationRevision;
  } catch (error) { reportError(error); }
  finally {
    state.togglingTaskMode = false;
    if (generation === state.generation && selection === state.selection) renderTaskToggle(selectedAgent());
  }
}
async function decideApproval(approvalId, decision) {
  const agent = selectedAgent();
  const message = state.messages.find(function(item) { return item.card && item.card.approvalId === approvalId; });
  if (!agent || !agent.conversationId || !message || message.card.state !== "pending" || state.submitting[approvalId]) return;
  const generation = state.generation, selection = state.selection;
  state.submitting[approvalId] = true; renderTranscript();
  try {
    await api("/conversations/" + encodeURIComponent(agent.conversationId) + "/private-tasks/" + encodeURIComponent(message.card.requestId) +
      "/approvals/" + encodeURIComponent(approvalId), { method: "POST", body: { decision: decision, expectedRevision: message.card.revision } });
    // Accepted: the card changes when the host settles it and the result arrives as an approval event.
  } catch (error) {
    if (generation !== state.generation || selection !== state.selection) return;
    delete state.submitting[approvalId];
    if (error.status === 404 || error.status === 409) message.card.state = "expired";
    reportError(error); renderTranscript();
  }
}

function pushMessage(message) {
  if (!message.messageId) message.messageId = "local:" + (++localSeq);
  if (!validTime(message.occurredAt)) message.occurredAt = Date.now();
  state.messages.push(message);
}
function applyLive(live) {
  state.task = live && live.task ? live.task : null;
  state.activity = live && live.busy ? live.busy.label || "正在思考" : null;
  // The answer a private task has streamed so far; the stream goes on from here.
  if (live && live.stream && live.stream.content) state.stream = { streamId: live.stream.streamId, content: live.stream.content };
}
function applySnapshot(messages, live) {
  state.messages = Array.isArray(messages) ? messages : [];
  const last = state.messages[state.messages.length - 1];
  if (!last || last.direction === "assistant") state.stream = null;
  // What the host says is running (an ordinary reply still pending, or a private task) survives a reload.
  applyLive(live);
  state.submitting = {};
}
function upsertApprovalCard(card, agent) {
  const index = state.messages.findIndex(function(item) { return item.card && item.card.approvalId === card.approvalId; });
  if (index >= 0) { state.messages[index] = Object.assign({}, state.messages[index], { card: card }); return; }
  pushMessage({ messageId: "private:approval:" + card.approvalId, direction: "assistant", text: "任务需要你确认一项操作，请在下方卡片中处理",
    messageType: "approval_card", card: card, actorId: (agent || {}).agentId || "", actorDisplayName: (agent || {}).displayName || "" });
}
function applyWorkbenchEvent(event) {
  if (event.type === "snapshot") {
    applySnapshot(event.messages, event);
    return;
  }
  if (event.type === "approval" && event.card) {
    upsertApprovalCard(event.card, selectedAgent());
    if (event.card.state !== "pending") delete state.submitting[event.card.approvalId];
    return;
  }
  if (event.type === "status" && event.phase === "task") {
    if (event.state === "done") { if (!state.task || state.task.requestId === event.requestId) { state.task = null; state.stream = null; } }
    else state.task = { requestId: event.requestId, state: event.state, since: event.since, step: event.step || "", recent: Array.isArray(event.recent) ? event.recent : [] };
    return;
  }
  if (event.type === "start" || event.type === "delta") {
    state.stream = { streamId: event.streamId, content: event.content || "" };
    if (hasVisibleAnswer(event.content)) state.activity = null;
    if (event.final) {
      if (hasVisibleAnswer(event.content)) {
        pushMessage({
          direction: "assistant",
          text: event.content || "",
          messageType: "text",
          actorId: (selectedAgent() || {}).agentId || "",
          actorDisplayName: (selectedAgent() || {}).displayName || "",
        });
      }
      state.stream = null;
      state.activity = null;
    }
  } else if (event.type === "status" && event.phase === "thinking") {
    if (!hasVisibleAnswer(state.stream && state.stream.content)) {
      state.activity = event.label || "正在思考";
    }
  } else if (event.type === "inbound") {
    if (state.messages.some(function(message) { return message.messageId === event.inboxId; })) return;
    pushMessage({
      messageId: event.inboxId,
      direction: "inbound",
      text: event.text || "",
      messageType: "text",
      actorId: event.senderId || "",
      actorDisplayName: event.senderDisplayName || "",
    });
  } else if (event.type === "peer") {
    pushMessage({
      direction: "assistant",
      text: event.text || "",
      messageType: "text",
      actorId: event.agentId || "",
      actorDisplayName: event.displayName || "",
    });
    state.stream = null;
    state.activity = null;
  } else if (event.type === "message" || event.type === "finalized") {
    const text = event.type === "finalized"
      ? (event.presentation && (event.presentation.text || event.presentation.body) || "")
      : event.content || "";
    if (text) {
      pushMessage({
        direction: "assistant",
        text: text,
        messageType: "text",
        actorId: (selectedAgent() || {}).agentId || "",
        actorDisplayName: (selectedAgent() || {}).displayName || "",
      });
    }
    state.stream = null;
    state.activity = null;
  }
}

async function syncConversation(conversationId, abort, generation) {
  const payload = await api("/conversations/" + encodeURIComponent(conversationId) + "/messages", { signal: abort.signal });
  guard(generation);
  if (abort.signal.aborted) return;
  const selected = selectedAgent();
  if (selected && selected.isRoom && payload.members) { selected.members = payload.members; selected.memberIds = payload.memberIds || []; selected.agentRefs = payload.agentRefs || []; selected.canManage = Boolean(payload.canManage); }
  applySnapshot(payload.messages || [], payload);
  renderThreads();
  renderTranscript();
}
async function listen(conversationId) {
  if (state.abort) state.abort.abort();
  const abort = new AbortController();
  const generation = state.generation;
  state.abort = abort;
  while (!abort.signal.aborted) {
    try {
      await syncConversation(conversationId, abort, generation);
      guard(generation);
      if (abort.signal.aborted) return;
      if ((selectedAgent() || {}).shared) { await new Promise(function(resolve) { setTimeout(resolve, 800); }); continue; }
      const response = await api("/conversations/" + encodeURIComponent(conversationId) + "/events", {
        stream: true,
        signal: abort.signal,
      });
      if (response.status === 401) throw new ApiError(401, "访问令牌无效");
      if (!response.ok || !response.body) throw new Error("sse");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!abort.signal.aborted) {
        const chunk = await reader.read();
        guard(generation);
        if (abort.signal.aborted) { await reader.cancel(); return; }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const parts = buffer.split("\\n\\n");
        buffer = parts.pop();
        for (const part of parts) {
          const line = part.split("\\n").find(function(item) { return item.startsWith("data: "); });
          if (!line) continue;
          const parsed = JSON.parse(line.slice(6));
          applyWorkbenchEvent(parsed);
          renderThreads();
          if (parsed.type === "start" || parsed.type === "delta") scheduleTranscriptRender(); else renderTranscript();
        }
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error && error.status === 401) throw error;
      if (error && error.status === 404 && (selectedAgent() || {}).shared) { clearConversation(); await boot(false); return; }
    }
    if (abort.signal.aborted) return;
    await new Promise(function(resolve) { setTimeout(resolve, 800); });
  }
}

async function openAgent(agentId, teamId) {
  const generation = state.generation;
  clearConversation();
  const selection = state.selection;
  renderThreads(); renderTranscript();
  const opened = await api("/threads", { method: "POST", body: { agentId: agentId } });
  guard(generation);
  if (selection !== state.selection) return;
  state.selectedAgentId = agentId;
  state.selectedTeamId = teamId || "";
  state.messages = opened.messages || [];
  applyLive(opened);
  const agent = selectedAgent();
  if (agent) {
    agent.conversationId = opened.conversationId;
    agent.installationId = opened.installationId;
    agent.taskMode = opened.taskMode || "conversation";
    agent.installationRevision = opened.installationRevision;
    if (opened.workspace) agent.workspace = opened.workspace;
    if (opened.members) agent.members = opened.members;
    if (opened.memberIds) agent.memberIds = opened.memberIds;
    if (opened.agentRefs) agent.agentRefs = opened.agentRefs;
    if (typeof opened.canManage === "boolean") agent.canManage = opened.canManage;
  }
  setDrawer(false);
  renderThreads();
  renderTranscript();
  draft.focus();
  if (state.user) void loopPanel.select(opened.conversationId);
  listen(opened.conversationId).catch(reportError);
}

async function boot(autoOpen = true) {
  const generation = state.generation;
  const session = await api("/session");
  guard(generation);
  state.connectionId = session.connectionId;
  state.consoleOrigin = session.consoleOrigin || "";
  state.user = session.user || null;
  state.operator = Boolean(session.operator);
  state.sharingAvailable = Boolean(session.sharingAvailable);
  if (!state.operator) state.token = "";
  state.agents = session.agents || [];
  state.teams = session.teams || [];
  if (!selectedAgent()) clearConversation();
  hideLogin();
  renderIdentity(); renderThreads(); renderTranscript();
  if (window.voxloomWorkbenchIme) window.voxloomWorkbenchIme.start(api).catch(function() {});
  if (autoOpen && state.agents.length === 1) await openAgent(state.agents[0].agentId);
}

function captureTokenFromUrl() {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const fromHash = hash.get("token");
  if (fromHash) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
    return fromHash;
  }
  return "";
}
async function restoreSession() {
  const fromHash = captureTokenFromUrl();
  clearSession(); setAuthMode(fromHash ? "operator" : "login");
  state.operator = Boolean(fromHash); state.token = fromHash;
  const generation = state.generation; authBusy(true);
  try { await boot(); guard(generation); if (fromHash) storeToken(fromHash); }
  catch (error) {
    if (error.status === 401 && !fromHash && state.generation === generation + 1 && !state.user) showLogin();
    else if (generation === state.generation && error.name !== "AbortError" && error.status !== 401) showLogin(error.message || "无法进入工作台");
  } finally { if (generation === state.generation) authBusy(false); }
}
async function logout() {
  const accountId = state.user && state.user.userId;
  storeToken(""); clearSession(); setAuthMode("login");
  const generation = state.generation; authBusy(true);
  try { await api("/api/auth/v1/logout", { method: "POST", body: {}, accountId: accountId }); guard(generation); }
  catch (error) { if (generation === state.generation && error.name !== "AbortError") showLogin("退出请求未确认。请检查网络，刷新页面后再次退出。" ); }
  finally { if (generation === state.generation) authBusy(false); }
}
threadList.addEventListener("click", function(event) {
  const toggle = event.target.closest("button[data-toggle-team]");
  if (toggle) { toggleTeam(toggle.dataset.toggleTeam); return; }
  const section = event.target.closest("button[data-toggle-section]");
  if (section) { toggleSection(section.dataset.toggleSection); return; }
  if (event.target.closest("#room-create")) { openRoomEditor(null).catch(reportError); return; }
  const button = event.target.closest("button[data-agent]");
  if (button) openAgent(button.dataset.agent, button.dataset.team || "").catch(reportError);
});
function copyViaTextarea(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.className = "sr";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (error) { ok = false; }
  area.remove();
  return ok;
}
transcript.addEventListener("click", function(event) {
  const approval = event.target.closest("button[data-approval-act]");
  if (approval) { decideApproval(approval.dataset.approvalId, approval.dataset.approvalAct).catch(reportError); return; }
  const retry = event.target.closest("button[data-retry]");
  if (retry && retry.dataset && retry.dataset.retry !== undefined) {
    const index = state.messages.findIndex(function(item) { return item.messageType === "notice" && item.messageId === retry.dataset.retry; });
    if (index >= 0) {
      draft.value = String(state.messages[index].retryText || "");
      state.messages.splice(index, 1);
      renderTranscript();
      draft.focus();
    }
    return;
  }
  const button = event.target.closest("button.copy[data-copy]");
  if (!button) return;
  const figure = button.closest("figure");
  const code = figure ? figure.querySelector("pre > code") : null;
  if (!code) return;
  const text = code.textContent || "";
  const done = function() {
    button.textContent = "已复制";
    if (button.copyTimer) clearTimeout(button.copyTimer);
    button.copyTimer = setTimeout(function() { button.textContent = "复制"; }, 1500);
  };
  const fallback = function() { if (copyViaTextarea(text)) done(); };
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    navigator.clipboard.writeText(text).then(done, fallback);
  } else {
    fallback();
  }
});
transcript.addEventListener("scroll", function() {
  atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 24;
  if (atBottom) jumpNew.hidden = true;
});
transcript.addEventListener("load", function() { if (atBottom) transcript.scrollTop = transcript.scrollHeight; }, true);
jumpNew.addEventListener("click", scrollToBottom);
document.querySelector("#task-mode-toggle").addEventListener("click", function() { toggleTaskMode().catch(reportError); });
let roomEditor = null;
function renderRoomChoices() {
  if (!roomEditor) return;
  const group = roomEditor.groups.find(function(value) { return value.groupId === document.querySelector("#room-group").value; });
  const disabled = !roomEditor.editable ? " disabled" : "";
  document.querySelector("#room-people").innerHTML = !group ? '<p>请先加入一个 Group。</p>' : group.members.map(function(member) {
    const mine = state.user && member.userId === state.user.userId;
    return '<label><input type="checkbox" name="room-user" value="' + esc(member.userId) + '"' + (mine || roomEditor.memberIds.includes(member.userId) ? " checked" : "") + (mine ? " disabled" : disabled) + '>' + esc(member.displayName) + (mine ? "（我）" : "") + '</label>';
  }).join("");
  document.querySelector("#room-agents").innerHTML = !group || !group.agents.length ? '<p>暂无共享到本 Group 的 Agent。所有者可以先打开 Agent 的「组内共享」。</p>' : group.agents.map(function(agent) {
    const chosen = roomEditor.agentRefs.some(function(ref) { return ref.ownerAccountId === agent.ownerAccountId && ref.agentId === agent.agentId; });
    return '<label><input type="checkbox" name="room-agent" value="' + esc(JSON.stringify({ ownerAccountId: agent.ownerAccountId, agentId: agent.agentId })) + '"' + (chosen ? " checked" : "") + disabled + '>' + esc(agent.name + " · " + agent.ownerDisplayName) + '</label>';
  }).join("");
  document.querySelector("#room-save").disabled = !group;
}
async function openRoomEditor(room) {
  const generation = state.generation;
  const options = await api("/rooms/options");
  const current = room ? (await api("/rooms/" + encodeURIComponent(room.roomId))).room : null;
  guard(generation);
  const editable = !current || current.canManage;
  roomEditor = { room: current, groups: options.groups || [], editable: editable, memberIds: current ? current.memberIds : [], agentRefs: current ? current.agentRefs : [] };
  document.querySelector("#room-dialog-title").textContent = current ? "群成员 · " + current.displayName : "新建讨论";
  document.querySelector("#room-title").value = current ? current.displayName : "";
  document.querySelector("#room-title").disabled = Boolean(current);
  const groupSelect = document.querySelector("#room-group");
  groupSelect.innerHTML = roomEditor.groups.map(function(group) { return '<option value="' + esc(group.groupId) + '">' + esc(group.name) + '</option>'; }).join("");
  if (current) groupSelect.value = current.groupId;
  groupSelect.disabled = Boolean(current);
  document.querySelector("#room-save").hidden = !editable;
  document.querySelector("#room-save").textContent = current ? "保存成员" : "创建讨论";
  document.querySelector("#room-error").textContent = roomEditor.groups.length ? "" : "你尚未加入 Group，请联系管理员添加成员。";
  renderRoomChoices();
  document.querySelector("#room-dialog").showModal();
  if (!current) document.querySelector("#room-title").focus();
}
document.querySelector("#room-members-toggle").addEventListener("click", function() { const agent = selectedAgent(); if (agent && agent.isRoom) openRoomEditor(agent).catch(reportError); });
document.querySelector("#room-group").addEventListener("change", renderRoomChoices);
document.querySelector("#room-close").addEventListener("click", function() { document.querySelector("#room-dialog").close(); });
document.querySelector("#room-form").addEventListener("submit", async function(event) {
  event.preventDefault();
  if (!roomEditor || !roomEditor.editable) return;
  const generation = state.generation, button = document.querySelector("#room-save");
  const memberIds = Array.from(document.querySelectorAll('#room-form input[name="room-user"]:checked')).map(function(input) { return input.value; });
  const agentRefs = Array.from(document.querySelectorAll('#room-form input[name="room-agent"]:checked')).map(function(input) { return JSON.parse(input.value); });
  button.disabled = true;
  try {
    const current = roomEditor.room;
    const result = await api(current ? "/rooms/" + encodeURIComponent(current.roomId) + "/members" : "/rooms", { method: current ? "PUT" : "POST", body: current
      ? { memberIds: memberIds, agentRefs: agentRefs }
      : { groupId: document.querySelector("#room-group").value, title: document.querySelector("#room-title").value.trim(), memberIds: memberIds, agentRefs: agentRefs } });
    guard(generation);
    document.querySelector("#room-dialog").close();
    await boot(false);
    guard(generation);
    await openAgent(result.room.agentId);
  } catch (error) { if (generation === state.generation) document.querySelector("#room-error").textContent = error.message || "保存讨论失败，请重试。"; }
  finally { button.disabled = false; }
});
let sharingAgentId = "";
document.querySelector("#agent-share-toggle").addEventListener("click", async function() {
  const agent = selectedAgent();
  if (!agent || agent.shared) return;
  const generation = state.generation;
  try {
    const config = await api("/shares/" + encodeURIComponent(agent.agentId));
    guard(generation);
    if (selectedAgent() !== agent) return;
    sharingAgentId = agent.agentId;
    document.querySelector("#agent-share-title").textContent = "共享 " + agent.displayName;
    document.querySelector("#agent-share-groups").innerHTML = config.groups.length ? config.groups.map(function(group) {
      return '<label><input type="checkbox" name="group" value="' + esc(group.groupId) + '"' + (config.groupIds.includes(group.groupId) ? " checked" : "") + '>' + esc(group.name) + '</label>';
    }).join("") : '<p>你还没有加入 Group，请联系管理员在控制台添加成员。</p>';
    document.querySelector("#agent-share-accounts").innerHTML = config.accounts.length ? config.accounts.map(function(account) {
      return '<label><input type="checkbox" name="account" value="' + esc(account.provider) + '"' + (config.pluginIds.includes(account.provider) ? " checked" : "") + '>' + esc(account.label) + '</label>';
    }).join("") : '<p>暂无已连接账号，可先在控制台连接账号。</p>';
    document.querySelector("#agent-share-error").textContent = "";
    document.querySelector("#agent-share-dialog").showModal();
  } catch (error) { if (generation === state.generation) reportError(error); }
});
document.querySelector("#agent-share-close").addEventListener("click", function() { document.querySelector("#agent-share-dialog").close(); });
document.querySelector("#agent-share-form").addEventListener("submit", async function(event) {
  event.preventDefault();
  const generation = state.generation, button = document.querySelector("#agent-share-save");
  const values = function(name) { return Array.from(document.querySelectorAll('#agent-share-form input[name="' + name + '"]:checked')).map(function(input) { return input.value; }); };
  button.disabled = true;
  try {
    await api("/shares/" + encodeURIComponent(sharingAgentId), { method: "PUT", body: { groupIds: values("group"), pluginIds: values("account") } });
    guard(generation);
    document.querySelector("#agent-share-dialog").close();
  } catch (error) { if (generation === state.generation) document.querySelector("#agent-share-error").textContent = error.message || "保存失败，请重试。"; }
  finally { button.disabled = false; }
});
document.querySelector("#logout").addEventListener("click", function() { whoMenu.open = false; logout(); });
document.addEventListener("click", function(event) { if (whoMenu.open && !whoMenu.contains(event.target)) whoMenu.open = false; });
document.addEventListener("keydown", function(event) { if (event.key === "Escape" && whoMenu.open) { whoMenu.open = false; whoMenu.querySelector("summary").focus(); } });
document.querySelector("#toggle-threads").addEventListener("click", function() { setDrawer(!shell.classList.contains("threads-open")); });
railBackdrop.addEventListener("click", function() { setDrawer(false); });
document.addEventListener("click", function(event) { if (headMenu.open && !headMenu.contains(event.target)) headMenu.open = false; });
document.addEventListener("keydown", function(event) {
  if (event.key !== "Escape") return;
  if (shell.classList.contains("threads-open")) setDrawer(false);
  if (headMenu.open) { headMenu.open = false; headMenu.querySelector("summary").focus(); }
});
window.addEventListener("resize", layoutStageActions);
if (window.visualViewport && typeof window.matchMedia === "function") {
  const narrow = window.matchMedia("(max-width: 720px)");
  window.visualViewport.addEventListener("resize", function() {
    if (narrow.matches) shell.style.height = window.visualViewport.height + "px"; else shell.style.height = "";
    if (atBottom) transcript.scrollTop = transcript.scrollHeight;
  });
}
teamChips?.addEventListener("click", function(event) {
  const button = event.target.closest("button[data-mention]");
  if (!button) return;
  const mention = button.dataset.mention;
  const current = draft.value;
  const prefix = current && !current.endsWith(" ") && !current.endsWith("\\n") ? " " : "";
  draft.value = current + prefix + "@" + mention + " ";
  draft.focus();
});
search.addEventListener("input", function() {
  state.filter = search.value;
  renderThreads();
});
// One upper bound for the draft height: the CSS max-height (computed once per call).
function autosizeDraft() {
  const max = typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(draft).maxHeight) : NaN;
  draft.style.height = "auto";
  draft.style.height = Math.min(draft.scrollHeight, Number.isFinite(max) ? max : Infinity) + "px";
}
// Send is available for a selected Agent with non-blank text, except in the sending window.
function updateSend() {
  const sending = state.activity === "正在发送";
  send.disabled = !(selectedAgent() && draft.value.trim() !== "" && !sending);
  send.classList.toggle("is-sending", sending);
  if (sending) send.setAttribute("aria-busy", "true"); else send.removeAttribute("aria-busy");
}
draft.addEventListener("input", function() {
  autosizeDraft();
  updateSend();
});
// Same rule as aerie-web's chat input: while an IME is composing, Enter commits
// the composition and must not send. WebKit can fire the committing Enter after
// compositionend with isComposing already false but the legacy keyCode 229.
let imeComposing = false;
document.addEventListener("compositionstart", function() { imeComposing = true; }, true);
document.addEventListener("compositionend", function() { imeComposing = false; }, true);
function imeEnterGuard(event, composing) {
  return Boolean(composing || event.isComposing || event.keyCode === 229);
}
document.addEventListener("keydown", function(event) {
  // Implicit form submission (login) must also ignore a composing Enter.
  if (event.key === "Enter" && event.target !== draft && imeEnterGuard(event, imeComposing)) event.preventDefault();
}, true);
draft.addEventListener("keydown", function(event) {
  if (imeEnterGuard(event, imeComposing)) return;
  // Enter, Ctrl+Enter and Cmd+Enter send; Shift+Enter keeps the newline.
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    composer.requestSubmit();
  }
});
composer.addEventListener("submit", async function(event) {
  event.preventDefault();
  const agent = selectedAgent();
  const text = draft.value.trim();
  if (!agent || !agent.conversationId || !text) return;
  const generation = state.generation;
  const selection = state.selection;
  draft.value = "";
  draft.style.height = "auto";
  state.activity = "正在发送";
  updateSend();
  forceBottom = true;
  renderThreads();
  renderTranscript();
  try {
    const accepted = await api("/conversations/" + encodeURIComponent(agent.conversationId) + "/messages", {
      method: "POST",
      body: { text: text },
    });
    if (generation !== state.generation || selection !== state.selection) return;
    applyWorkbenchEvent({
      type: "inbound", inboxId: accepted.inboxId, text: text,
      senderId: "local-operator",
      senderDisplayName: "我",
    });
    forceBottom = true;
    renderThreads();
    renderTranscript();
  } catch (error) {
    if (generation !== state.generation || selection !== state.selection || error.name === "AbortError" || error.status === 401) return;
    if (draft.value === "") draft.value = text;
    state.activity = null;
    pushMessage({
      direction: "assistant",
      text: (error.message || "发送未完成") + " · 消息未送出",
      retryText: text,
      messageType: "notice",
      actorId: agent.agentId,
      actorDisplayName: agent.displayName,
    });
    forceBottom = true;
    renderThreads();
    renderTranscript();
  }
});
document.querySelector("#register-toggle").addEventListener("click", function() { setAuthMode(state.authMode === "register" ? "login" : "register"); });
document.querySelector("#operator-toggle").addEventListener("click", function() { setAuthMode(state.authMode === "operator" ? "login" : "operator"); });
loginForm.addEventListener("submit", async function(event) {
  event.preventDefault();
  if (document.querySelector("#login-submit").disabled || !loginForm.reportValidity()) return;
  const mode = state.authMode;
  const token = loginInput.value.trim();
  const body = authenticationBody(new FormData(loginForm), mode);
  if (mode === "register" && body.password.length < 10) { showLogin("密码至少需要 10 个字符"); return; }
  clearSession(); const generation = state.generation; authBusy(true);
  try {
    if (mode === "operator") { state.operator = true; state.token = token; }
    else {
      await api("/api/auth/v1/" + (mode === "register" ? "register" : "login"), { method: "POST", body: body });
      guard(generation);
    }
    await boot(); guard(generation);
    if (mode === "operator") storeToken(token);
    loginForm.reset();
  } catch (error) {
    if (generation === state.generation && error.name !== "AbortError" && error.status !== 401) showLogin(error.message || "无法进入工作台");
  } finally {
    if (generation === state.generation) { document.querySelector("#login-password").value = ""; loginInput.value = ""; authBusy(false); }
  }
});

restoreSession();
`;

export const WORKBENCH_JS = WORKBENCH_JS_TEMPLATE;

export const WORKBENCH_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="VoxLoom">
  <rect width="64" height="64" rx="14" fill="#141414"/>
  <path d="M14 44 L24 18 L32 34 L40 18 L50 44" fill="none" stroke="#ff6a3d" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

export const WORKBENCH_MANIFEST = `${JSON.stringify({
  name: "VoxLoom",
  short_name: "VoxLoom",
  description: "本地 Agent 工作台",
  start_url: "/",
  display: "standalone",
  background_color: "#0f1012",
  theme_color: "#0f1012",
  icons: [
    {
      src: "/assets/app.svg",
      sizes: "any",
      type: "image/svg+xml",
      purpose: "any",
    },
  ],
}, null, 2)}\n`;
