import { workbenchLoopBrowserSource } from "./loop-client.ts";
import { workbenchMarkdownBrowserSource } from "./markdown.ts";
export { WORKBENCH_IME_JS } from "./ime/generated.ts";

export const WORKBENCH_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#141414">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="VoxLoom">
  <title>VoxLoom</title>
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/assets/app.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/assets/app.svg">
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
      <label class="search"><span class="sr">搜索</span><input id="search" type="search" placeholder="搜索" autocomplete="off"></label>
      <div class="thread-list" id="thread-list"></div>
      <div class="rail-foot">
        <div class="plugin-row" id="plugin-row"><span class="plug" aria-hidden="true">⌁</span><span>插件</span></div>
        <div class="workspace-row" id="workspace-row" hidden></div>
        <div class="who"><span class="avatar local" aria-hidden="true">我</span><span id="who-name">个人空间</span></div>
      </div>
    </aside>
    <main class="stage">
      <div class="space-bar">
        <div><p class="eyebrow">VOXLOOM</p><strong id="space-identity">个人空间</strong></div>
        <div class="space-actions">
          <button type="button" class="quiet-btn" id="room-create" hidden>新建讨论</button>
          <button type="button" class="quiet-btn mobile-threads" id="toggle-threads" aria-expanded="false" aria-controls="thread-list">会话</button>
          <a class="quiet-btn" id="console-link" href="/">管理控制台</a>
          <button type="button" class="quiet-btn" id="logout">退出登录</button>
        </div>
      </div>
      <header class="stage-head" id="stage-head">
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
        </div>
        <div class="busy-bar" aria-hidden="true"></div>
      </header>
      <section id="loop-panel" class="loop-panel" aria-label="持续任务" hidden></section>
      <section class="transcript" id="transcript" aria-live="polite"></section>
      <form class="composer" id="composer" data-web-ime-anchor>
        <button type="button" class="icon-btn" disabled title="附件稍后支持" aria-label="附件">+</button>
        <textarea id="draft" rows="1" placeholder="先选择一个 Agent" disabled></textarea>
        <button type="submit" class="icon-btn send" id="send" disabled aria-label="发送">↑</button>
      </form>
    </main>
  </div>
  <div id="feedback" class="feedback" role="status" hidden></div>
  <script defer src="/assets/workbench-ime.js"></script>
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

export const WORKBENCH_CSS = `
  .workbench-dialog { width: min(480px, calc(100vw - 32px)); max-height: 85vh; overflow: auto; border: 1px solid var(--line); border-radius: 12px; padding: 24px; color: var(--ink); background: var(--panel); }
  .workbench-dialog::backdrop { background: rgb(25 30 25 / 25%); }
  .workbench-dialog p { font-size: 13px; line-height: 1.7; color: var(--muted); }
  .workbench-dialog fieldset { margin: 16px 0; padding: 12px; border: 1px solid var(--line); border-radius: 6px; }
  .workbench-dialog legend { font-size: 13px; }
  .workbench-dialog label { display: flex; align-items: center; gap: 8px; padding: 6px 0; font-size: 14px; }
  .workbench-dialog .actions { display: flex; justify-content: flex-end; gap: 8px; }
  #agent-share-error { color: #ff8a7a !important; }
  .workbench-dialog input:not([type="checkbox"]), .workbench-dialog select { min-width: 0; width: 100%; padding: 8px; border: 1px solid var(--line); border-radius: 6px; color: var(--ink); background: var(--bg); }
  #room-form > label { align-items: start; flex-direction: column; }
  #room-error { color: #ff8a7a; }
:root {
  --bg: #111111; --rail: #171717; --panel: #1c1c1c; --ink: #ececec;
  --muted: #8a8a8a; --line: rgba(255,255,255,.08); --bubble: #2a2a2a;
  --accent: #ff6a3d; --good: #3dd68c; --sans: "SF Pro Text", "PingFang SC",
    "Hiragino Sans GB", "Noto Sans SC", sans-serif;
  color: var(--ink); background: var(--bg); font-family: var(--sans);
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body { background: var(--bg); }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
.login-veil {
  position: fixed; inset: 0; z-index: 20; display: grid; place-items: center;
  background: rgba(10,10,10,.92);
}
.login-veil[hidden] { display: none; }
.login-card {
  width: min(28rem, calc(100vw - 2rem)); background: var(--panel);
  border: 1px solid var(--line); border-radius: 1.25rem; padding: 1.6rem;
  display: grid; gap: .85rem;
}
.eyebrow { margin: 0; letter-spacing: .16em; font-size: .68rem; color: var(--muted); }
.login-card h1 { margin: 0; font-size: 1.35rem; }
.hint { margin: 0; color: var(--muted); font-size: .9rem; }
.hint.is-error { color: #ff8a7a; }
.login-card label { display: grid; gap: .4rem; font-size: .85rem; color: var(--muted); }
.login-card input, .search input, .composer textarea {
  width: 100%; border: 1px solid var(--line); background: #101010; color: var(--ink);
  border-radius: .9rem; padding: .75rem .9rem; font: inherit;
}
.login-card button, .icon-btn.send {
  border: 0; border-radius: .9rem; background: var(--ink); color: #111;
  font: inherit; font-weight: 650; padding: .75rem 1rem; cursor: pointer;
}
.shell { display: grid; grid-template-columns: 18rem minmax(0,1fr); height: 100%; }
.rail {
  background: var(--rail); border-right: 1px solid var(--line);
  display: grid; grid-template-rows: auto 1fr auto; min-height: 0;
}
.search { display: block; padding: .9rem .85rem .4rem; }
.search input { background: #101010; }
.thread-list { overflow: auto; padding: .35rem .55rem 1rem; display: grid; gap: .25rem; align-content: start; }
.thread {
  display: grid; grid-template-columns: 2.1rem minmax(0,1fr); gap: .7rem;
  align-items: center; padding: .65rem .7rem; border-radius: .9rem;
  color: inherit; text-decoration: none; border: 0; background: transparent;
  text-align: left; cursor: pointer; font: inherit;
}
.thread:hover, .thread.is-active { background: #222; }
.thread small { display: block; color: var(--muted); font-size: .75rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.avatar {
  width: 2.1rem; height: 2.1rem; border-radius: 999px; display: grid; place-items: center;
  font-size: .85rem; font-weight: 700; color: #111; background: #888;
}
.avatar.local { background: #f4a6c8; }
.avatar.team-avatar { background: #2c3a4a; color: #cfe3f7; }
.team-node { display: grid; gap: .1rem; }
.team-row { display: grid; grid-template-columns: 1.6rem minmax(0,1fr); align-items: center; gap: .1rem; }
.team-row > .thread { min-width: 0; }
.team-toggle { border: 0; background: transparent; color: var(--muted); cursor: pointer; padding: .4rem 0; border-radius: .5rem; font: inherit; }
.team-toggle:hover { color: var(--ink); background: #222; }
.team-members { display: grid; gap: .1rem; margin-left: 1.9rem; padding-left: .5rem; border-left: 1px solid var(--line); }
.team-members[hidden] { display: none; }
.thread.member { grid-template-columns: 1.7rem minmax(0,1fr); gap: .55rem; padding: .45rem .55rem; }
.thread.member .avatar { width: 1.7rem; height: 1.7rem; font-size: .72rem; }
.thread.is-disabled { opacity: .5; cursor: not-allowed; }
.thread.is-disabled:hover { background: transparent; }
.badge { margin-left: .4rem; padding: .05rem .4rem; border-radius: 999px; background: #1f3a2e; color: #9fd8b8; font-size: .65rem; font-style: normal; font-weight: 600; vertical-align: middle; }
.badge.is-off { background: #3a2a1f; color: #e0b48a; }
.rail-heading { margin: .7rem .4rem .2rem; font-size: .7rem; letter-spacing: .08em; color: var(--muted); font-weight: 600; }
.rail-foot { border-top: 1px solid var(--line); padding: .85rem; display: grid; gap: .75rem; }
.workspace-row { color: var(--muted); font-size: .8rem; line-height: 1.4; overflow-wrap: anywhere; }
.workspace-row[hidden] { display: none; }
.plugin-row, .who { display: flex; gap: .7rem; align-items: center; color: var(--muted); font-size: .9rem; }
.plug { width: 2.1rem; height: 2.1rem; display: grid; place-items: center; border-radius: .7rem; background: #222; color: var(--ink); }
.stage { display: grid; grid-template-rows: auto auto auto minmax(0, 1fr) auto; min-width: 0; min-height: 0; background: var(--bg); }
.stage-head {
  position: relative; display: flex; align-items: center; justify-content: space-between;
  gap: .75rem; padding: .85rem 1.1rem; border-bottom: 1px solid var(--line);
}
.stage-copy { display: grid; min-width: 0; }
.stage-copy small { color: var(--muted); font-size: .75rem; min-height: 1em; }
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
.avatar.is-busy { box-shadow: 0 0 0 2px rgba(255,106,61,.7); }
.stage-identity { display: flex; align-items: center; gap: .7rem; min-width: 0; }
.team-chips { display: flex; flex-wrap: wrap; gap: .35rem; justify-content: flex-end; }
.team-chip {
  border: 1px solid var(--line); background: #1a1a1a; color: var(--ink);
  border-radius: 999px; padding: .25rem .65rem; font: inherit; font-size: .75rem;
  cursor: pointer;
}
.team-chip:hover { background: #222; }
.transcript { overflow: auto; padding: 1.25rem 8% 2rem; display: grid; align-content: start; gap: 1.1rem; }
.empty-copy { color: var(--muted); text-align: center; padding: 4rem 1rem; }
.msg { max-width: min(46rem, 100%); }
.msg.is-user { justify-self: end; background: var(--bubble); border-radius: 1.1rem; padding: .75rem 1rem; white-space: pre-wrap; word-break: break-word; }
.msg.is-bot, .msg.is-peer { justify-self: start; line-height: 1.65; min-width: 0; }
.msg.is-peer { background: #1a2430; border-radius: 1.1rem; padding: .75rem 1rem; }
.msg a { color: #9ecbff; }
.msg code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #222; padding: .1rem .35rem; border-radius: .35rem; font-size: .88em; }
.msg .meta { color: var(--muted); font-size: .75rem; margin-bottom: .35rem; }
.msg .md > :first-child { margin-top: 0; }
.msg .md > :last-child { margin-bottom: 0; }
.msg .md h1, .msg .md h2, .msg .md h3, .msg .md h4, .msg .md h5, .msg .md h6 {
  margin: .95em 0 .4em; line-height: 1.3; font-weight: 650; letter-spacing: .01em;
}
.msg .md h1 { font-size: 1.32rem; }
.msg .md h2 { font-size: 1.16rem; }
.msg .md h3 { font-size: 1.04rem; }
.msg .md h4, .msg .md h5, .msg .md h6 { font-size: 1rem; }
.msg .md p { margin: .45em 0; }
.msg .md ul, .msg .md ol { margin: .45em 0; padding-left: 1.35rem; }
.msg .md li { margin: .18em 0; }
.msg .md li.task { list-style: none; margin-left: -1.15rem; }
.msg .md li.task input { margin-right: .35rem; }
.msg .md pre {
  margin: .65em 0; padding: .85rem 1rem; overflow: auto; max-width: 100%;
  background: #161616; border: 1px solid var(--line); border-radius: .8rem;
  font-size: .82rem; line-height: 1.5;
}
.msg .md pre code { background: none; padding: 0; font-size: inherit; }
.msg .md blockquote {
  margin: .6em 0; padding: .1rem 0 .1rem .9rem;
  border-left: 3px solid var(--accent); color: var(--muted);
}
.msg .md hr { border: 0; border-top: 1px solid var(--line); margin: .9em 0; }
.msg .md table { border-collapse: collapse; margin: .6em 0; width: max-content; max-width: 100%; display: block; overflow-x: auto; }
.msg .md th, .msg .md td { border: 1px solid var(--line); padding: .35rem .65rem; }
.msg .md th { background: #1a1a1a; font-weight: 650; }
.msg .md del { color: var(--muted); }
.msg.is-pending { color: var(--muted); }
.thinking { display: flex; gap: .28rem; align-items: center; height: 1.4rem; }
.thinking i {
  width: .38rem; height: .38rem; border-radius: 999px; background: var(--accent);
  opacity: .28; animation: think 1s ease-in-out infinite;
}
.thinking i:nth-child(2) { animation-delay: .16s; }
.thinking i:nth-child(3) { animation-delay: .32s; }
@keyframes think {
  0%, 80%, 100% { opacity: .22; transform: translateY(0); }
  40% { opacity: 1; transform: translateY(-3px); }
}
.thinking-step { color: var(--muted); font-size: .8rem; margin-top: .3rem; word-break: break-word; }
.task-state { display: flex; flex-direction: column; }
.task-toggle[aria-pressed="true"] { border-color: var(--accent); color: var(--accent); }
.approval-card {
  max-width: min(36rem, 100%); background: #1a1a1a; border: 1px solid var(--line); border-left: 3px solid var(--accent);
  border-radius: 1rem; padding: .85rem 1rem; display: grid; gap: .6rem; line-height: 1.5;
}
.approval-card h4 { margin: 0; font-size: .95rem; }
.approval-card dl { margin: 0; display: grid; gap: .55rem; }
.approval-card dt { font-weight: 600; font-size: .85rem; }
.approval-card dd { margin: 0; color: var(--muted); font-size: .82rem; word-break: break-word; white-space: pre-wrap; }
.approval-card .tier { color: var(--accent); font-size: .75rem; margin-left: .4rem; }
.approval-card .tier.is-direct { color: var(--muted); }
.approval-card .expiry, .approval-card .outcome { font-size: .8rem; color: var(--muted); }
.approval-card .actions { display: flex; gap: .5rem; }
.stage > .space-bar { grid-row: 1; }
.stage > .stage-head { grid-row: 2; }
.stage > .loop-panel { grid-row: 3; }
.stage > .transcript { grid-row: 4; }
.stage > .composer { grid-row: 5; }
.loop-panel { margin: .5rem 1.5rem; max-height: 34vh; overflow: auto; border: 1px solid var(--line); border-radius: 12px; padding: .8rem; }
.loop-panel[hidden] { display: none; }
.loop-card { border-top: 1px solid var(--line); padding: .7rem 0; overflow-wrap: anywhere; }
.loop-card p { margin: .4rem 0; }
.loop-controls { display: flex; gap: .4rem; flex-wrap: wrap; margin-top: .5rem; }
.loop-create { display: flex; gap: .5rem; align-items: end; }
.loop-create textarea { flex: 1; min-width: 0; resize: vertical; background: var(--panel); color: inherit; border: 1px solid var(--line); border-radius: 8px; padding: .5rem; }
.composer {
  margin: 0 8% 1.1rem; display: grid; grid-template-columns: auto 1fr auto;
  gap: .45rem; align-items: end; background: #1a1a1a; border: 1px solid var(--line);
  border-radius: 1.4rem; padding: .45rem .5rem .45rem .55rem;
}
.composer textarea {
  resize: none; max-height: 8rem; min-height: 2.6rem; border: 0; background: transparent;
  padding: .55rem .2rem; outline: none;
}
.icon-btn {
  width: 2.2rem; height: 2.2rem; border-radius: 999px; border: 0; background: transparent;
  color: var(--ink); font: inherit; cursor: pointer;
}
.icon-btn:disabled { opacity: .35; cursor: not-allowed; }
.icon-btn.send { background: var(--ink); color: #111; font-weight: 700; }
[hidden] { display: none !important; }
button, input, textarea, select { font: inherit; }
button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
button:disabled { opacity: .45; cursor: not-allowed; }
.login-veil { overflow-y: auto; padding: 1rem 0; background: var(--bg); }
.login-card { border-top: 2px solid var(--accent); max-height: calc(100dvh - 2rem); overflow-y: auto; }
.login-card fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: .85rem; min-width: 0; }
.login-card .hint { line-height: 1.6; }
.login-card #login-submit, .primary-btn { background: var(--accent); color: #111; border: 0; border-radius: .7rem; padding: .7rem 1rem; font-weight: 650; cursor: pointer; }
.quiet-btn, .login-card .quiet-btn { color: var(--ink); background: transparent; border: 1px solid var(--line); border-radius: .6rem; padding: .55rem .75rem; font-size: .8rem; cursor: pointer; }
.quiet-btn:hover { border-color: var(--muted); background: var(--panel); }
.login-card #operator-toggle { border-color: transparent; color: var(--muted); }
.stage { grid-template-rows: auto auto 1fr auto; }
.space-bar { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .75rem; padding: .9rem 1.1rem; border-bottom: 1px solid var(--line); }
.space-bar .eyebrow { margin-bottom: .3rem; color: var(--accent); }
.space-actions, .stage-actions { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
.space-actions { margin-left: auto; }
.mobile-threads { display: none; }
.avatar.tone-0 { background: #d99e7e; } .avatar.tone-1 { background: #8abfa3; }
.avatar.tone-2 { background: #87b9d5; } .avatar.tone-3 { background: #b5a1d0; }
.avatar.tone-4 { background: #d3a1bb; } .avatar.tone-5 { background: #c9bc80; }
#console-link { text-decoration: none; }
.feedback { position: fixed; bottom: 1rem; left: 50%; transform: translateX(-50%); z-index: 30; max-width: calc(100vw - 2rem); padding: .75rem 1rem; background: var(--panel); border: 1px solid var(--accent); border-radius: .6rem; }
@media (max-width: 720px) {
  .shell { grid-template-columns: 1fr; }
  .rail { display: none; }
  .shell.threads-open .rail { display: grid; position: fixed; inset: 7rem 0 0; z-index: 5; }
  .mobile-threads { display: block; }
  .space-bar, .stage-head { padding: .75rem; }
  .space-bar strong { font-size: .9rem; }
  .space-actions { gap: .3rem; } .space-actions .quiet-btn { padding: .5rem; }
  .stage-actions { justify-content: flex-end; }
  .composer, .transcript { padding-left: 1rem; padding-right: 1rem; margin-left: .6rem; margin-right: .6rem; }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; scroll-behavior: auto !important; } }
.wb-ime-panel {
  position: fixed; z-index: 60; display: flex; align-items: baseline; gap: .75rem;
  max-width: calc(100vw - 1rem); overflow-x: auto; white-space: nowrap;
  border: 1px solid var(--line); border-radius: .5rem; background: var(--panel);
  color: var(--ink); padding: .25rem .5rem; font-size: .875rem;
  box-shadow: 0 6px 18px rgba(0,0,0,.45);
}
.wb-ime-panel .wb-ime-muted { color: var(--muted); }
.wb-ime-panel .wb-ime-pages { font-size: .75rem; }
.wb-ime-list { display: flex; gap: .75rem; margin: 0; padding: 0; list-style: none; }
.wb-ime-list .is-active { font-weight: 600; color: var(--accent); }
.wb-ime-hint {
  position: fixed; z-index: 50; pointer-events: none; white-space: nowrap;
  font-size: .75rem; color: var(--muted);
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
const loopPanel = ${workbenchLoopBrowserSource}({ container: document.querySelector("#loop-panel"), request: api });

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
/*WORKBENCH_MARKDOWN*/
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
  draft.value = ""; draft.style.height = "auto";
}
function clearSession() {
  document.querySelector("#agent-share-dialog").close();
  document.querySelector("#room-dialog").close();
  state.generation += 1;
  clearConversation();
  state.token = ""; state.operator = false; state.user = null; state.connectionId = "";
  state.agents = []; state.teams = []; state.consoleOrigin = "";
  state.filter = ""; search.value = "";
  document.querySelector("#feedback").hidden = true;
  document.querySelector("#feedback").textContent = "";
  loginForm.reset(); document.querySelector("#login-password").value = ""; loginInput.value = ""; authBusy(false);
  shell.classList.remove("threads-open");
  document.querySelector("#toggle-threads").setAttribute("aria-expanded", "false");
  renderIdentity(); renderThreads(); renderTranscript();
}
function guard(generation) {
  if (generation !== state.generation) throw new DOMException("会话已切换", "AbortError");
}
function reportError(error) {
  if (error.name === "AbortError" || error.status === 401) return;
  const target = document.querySelector("#feedback");
  target.textContent = error.message || "请求失败，请重试"; target.hidden = false;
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
  const step = task && task.state === "running" && task.step ? '<div class="thinking-step">' + esc(task.step) + '</div>' : "";
  return '<article class="msg is-bot is-pending"><div class="meta">' + esc(name) +
    '</div><div class="task-state"><div class="thinking" aria-label="' + esc(label) +
    '"><i></i><i></i><i></i></div><div class="task-label" id="task-label">' + esc(label) + '</div>' + step + '</div></article>';
}
function setBusyChrome(agent, busy, label) {
  if (stageHead) stageHead.classList.toggle("is-busy", Boolean(busy));
  if (stageAvatar) {
    if (busy) stageAvatar.classList.add("is-busy");
    else stageAvatar.classList.remove("is-busy");
  }
  if (stageStatus) stageStatus.textContent = busy ? (label || "正在思考") : "";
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
  return '<article class="msg is-bot"><div class="meta">' + esc(message.actorDisplayName || agent.displayName) + '</div><section class="approval-card" data-approval="' + esc(id) + '">' +
    "<h4>需要你确认一项操作</h4>" + body + foot + "</section></article>";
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
function readCollapsedTeams() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(COLLAPSED_TEAMS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter(function(item) { return typeof item === "string"; }) : [];
  } catch (error) { return []; }
}
function writeCollapsedTeams(ids) {
  try { window.localStorage.setItem(COLLAPSED_TEAMS_KEY, JSON.stringify(ids)); } catch (error) { /* per-viewer convenience only */ }
}
function selectedTeam() {
  if (!state.selectedTeamId) return null;
  return (state.teams || []).find(function(item) { return item.teamId === state.selectedTeamId; }) || null;
}
function toggleTeam(teamId) {
  const ids = readCollapsedTeams();
  const index = ids.indexOf(teamId);
  if (index >= 0) ids.splice(index, 1); else ids.push(teamId);
  writeCollapsedTeams(ids);
  renderThreads();
}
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
function memberRowMarkup(team, member, query) {
  const label = member.isCoordinator ? "协调" : (member.role || "");
  const badge = member.isCoordinator ? '<em class="badge">协调</em>' : "";
  const role = !member.isCoordinator && member.role ? '<small>' + esc(member.role) + '</small>' : "";
  const avatar = '<span class="avatar ' + avatarClass(member.agentId) + '">' + mark(member.displayName) + '</span>';
  if (!member.openable) {
    const why = "无法在此打开：该成员是远程 Agent、其他帐号授权的 Agent，或已停用。";
    return '<span class="thread member is-disabled" aria-disabled="true" tabindex="0" title="' + esc(why) + '" aria-label="' +
      esc(member.displayName + (label ? "（" + label + "）" : "") + "：" + why) + '">' + avatar +
      '<span><strong>' + esc(member.displayName) + badge + '</strong>' + role + '</span></span>';
  }
  const active = !state.selectedTeamId && member.agentId === state.selectedAgentId ? " is-active" : "";
  return '<button type="button" class="thread member' + active + '" data-agent="' + esc(member.agentId) + '">' + avatar +
    '<span><strong>' + esc(member.displayName) + badge + '</strong>' + role + '</span></button>';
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
  const collapsed = readCollapsedTeams();
  const teamHtml = [];
  teams.forEach(function(team) {
    const nameHit = !query || matches(team.name);
    const members = team.members.filter(function(member) {
      return nameHit || matches(member.displayName) || matches(member.role);
    });
    if (!members.length) return;
    // A search always reveals matching members, regardless of the saved fold.
    const open = query ? true : collapsed.indexOf(team.teamId) < 0;
    const active = team.teamId === state.selectedTeamId ? " is-active" : "";
    const busy = Boolean(active) && isBusy();
    const panel = "team-members-" + team.teamId;
    const toggle = '<button type="button" class="team-toggle" data-toggle-team="' + esc(team.teamId) + '" aria-expanded="' + open +
      '" aria-controls="' + esc(panel) + '" aria-label="' + (open ? "收起团队 " : "展开团队 ") + esc(team.name) + '"><span class="chev" aria-hidden="true">' + (open ? "▾" : "▸") + '</span></button>';
    const disabledBadge = team.enabled ? "" : '<em class="badge is-off">已停用</em>';
    const body = '<span class="avatar team-avatar">' + TEAM_ICON + '</span><span><strong>' + esc(team.name) + disabledBadge + '</strong><small>' +
      esc(snippetOf(team.lastMessage, busy)) + '</small></span>';
    const head = team.conversationId
      ? '<button type="button" class="thread team-open' + active + '" data-team="' + esc(team.teamId) + '" data-agent="' + esc(team.coordinatorAgentId) + '">' + body + '</button>'
      : '<span class="thread team-open is-disabled" aria-disabled="true" tabindex="0" title="无法在此打开：团队协调人不可用。">' + body + '</span>';
    teamHtml.push('<section class="team-node" data-team-node="' + esc(team.teamId) + '"><div class="team-row">' + toggle + head + '</div>' +
      '<div class="team-members" id="' + esc(panel) + '" role="group" aria-label="' + esc(team.name + " 的成员") + '"' + (open ? "" : " hidden") + '>' +
      members.map(function(member) { return memberRowMarkup(team, member, query); }).join("") + '</div></section>');
  });
  const agents = state.agents.filter(function(item) {
    return (!query || matches(item.displayName)) && !inTeam[item.agentId];
  });
  const agentHtml = agents.map(function(item) {
    const active = !state.selectedTeamId && item.agentId === state.selectedAgentId ? " is-active" : "";
    const busy = Boolean(active) && isBusy();
    return '<button type="button" class="thread' + active + '" data-agent="' + esc(item.agentId) + '">' +
      '<span class="avatar ' + avatarClass(item.agentId) + (busy ? " is-busy" : "") + '">' + mark(item.displayName) + '</span>' +
      '<span><strong>' + esc(item.displayName) + '</strong><small>' + esc(item.isRoom ? "讨论群 · " + item.ownerDisplayName : item.shared ? "组内共享 · " + item.ownerDisplayName : snippetOf(item.lastMessage, busy)) + '</small></span></button>';
  });
  if (!teamHtml.length && !agentHtml.length) {
    threadList.innerHTML = query ? '<p class="empty-copy">没有匹配的 Agent</p>' : '<p class="empty-copy">还没有可对话的 Agent。请在管理控制台创建。</p>';
    return;
  }
  threadList.innerHTML = teamHtml.join("") +
    (teamHtml.length && agentHtml.length ? '<h3 class="rail-heading">Agents</h3>' : "") + agentHtml.join("");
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
function renderTranscript() {
  const agent = selectedAgent();
  document.querySelector("#agent-share-toggle").hidden = !(agent && !agent.shared && !state.operator && state.sharingAvailable);
  document.querySelector("#room-members-toggle").hidden = !(agent && agent.isRoom);
  document.querySelector("#room-create").hidden = !(state.sharingAvailable && !state.operator);
  renderIdentity();
  if (!agent) {
    stageTitle.textContent = "选择一个 Agent";
    stageAvatar.textContent = "·";
    stageAvatar.className = "avatar";
    setBusyChrome(null, false);
    draft.placeholder = "先选择一个 Agent";
    draft.disabled = true;
    send.disabled = true;
    transcript.innerHTML = '<p class="empty-copy">从左侧选择一个 Agent，开始对话。同事之间可以 @转交。通过管理控制台管理模型、Agents、渠道与知识库。</p>';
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
  send.disabled = false;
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
  const busy = isBusy();
  const label = state.task ? taskLabel(state.task) : state.activity || "正在思考";
  setBusyChrome(agent, busy, label);
  renderTaskToggle(agent);
  if (!state.messages.length && !state.stream && !state.activity && !state.task) {
    transcript.innerHTML = agent.isRoom ? '<p class="empty-copy">与群成员一起讨论，@Agent 时由它回复。</p>' : '<p class="empty-copy">给 ' + esc(agent.displayName) +
      (mates.length ? ' 发消息，或点右上角 @同事 把任务转交。' : ' 发一条消息。') + '</p>';
    return;
  }
  const rows = state.messages.map(function(message) {
    if (message.messageType === "approval_card" && message.card) return approvalCardMarkup(message, agent);
    const mine = message.direction === "inbound" &&
      (!message.actorId || message.actorId === "local-operator" || state.user && message.actorId === state.user.userId);
    const peer = !agent.isRoom && !mine && message.actorId && message.actorId !== agent.agentId;
    const klass = mine ? "is-user" : peer ? "is-peer" : "is-bot";
    const meta = mine
      ? ""
      : (peer && message.direction === "inbound" ? esc(message.actorDisplayName || "同事") + " 委派"
        : esc(message.actorDisplayName || agent.displayName));
    return '<article class="msg ' + klass + '">' +
      (meta ? '<div class="meta">' + meta + '</div>' : "") +
      '<div' + (mine ? "" : ' class="md"') + '>' +
      (mine ? esc(message.text) : renderMarkdown(message.text)) + '</div></article>';
  });
  if (state.stream && hasVisibleAnswer(state.stream.content)) {
    rows.push('<article class="msg is-bot"><div class="meta">' +
      esc(agent.displayName) + '</div><div class="md">' + renderMarkdown(state.stream.content) + '</div></article>');
  } else if (busy) {
    rows.push(thinkingMarkup(agent.displayName, label, state.task));
  }
  transcript.innerHTML = rows.join("");
  transcript.scrollTop = transcript.scrollHeight;
  scheduleClock();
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
  state.messages.push({ messageId: "private:approval:" + card.approvalId, direction: "assistant", text: "任务需要你确认一项操作，请在下方卡片中处理",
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
    else state.task = { requestId: event.requestId, state: event.state, since: event.since, step: event.step || "" };
    return;
  }
  if (event.type === "start" || event.type === "delta") {
    state.stream = { streamId: event.streamId, content: event.content || "" };
    if (hasVisibleAnswer(event.content)) state.activity = null;
    if (event.final) {
      if (hasVisibleAnswer(event.content)) {
        state.messages.push({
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
    state.messages.push({
      messageId: event.inboxId,
      direction: "inbound",
      text: event.text || "",
      messageType: "text",
      actorId: event.senderId || "",
      actorDisplayName: event.senderDisplayName || "",
    });
  } else if (event.type === "peer") {
    state.messages.push({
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
      state.messages.push({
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
          applyWorkbenchEvent(JSON.parse(line.slice(6)));
          renderThreads();
          renderTranscript();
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
  shell.classList.remove("threads-open");
  document.querySelector("#toggle-threads").setAttribute("aria-expanded", "false");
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
  const button = event.target.closest("button[data-agent]");
  if (button) openAgent(button.dataset.agent, button.dataset.team || "").catch(reportError);
});
transcript.addEventListener("click", function(event) {
  const button = event.target.closest("button[data-approval-act]");
  if (button) decideApproval(button.dataset.approvalId, button.dataset.approvalAct).catch(reportError);
});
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
document.querySelector("#room-create").addEventListener("click", function() { openRoomEditor(null).catch(reportError); });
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
document.querySelector("#logout").addEventListener("click", logout);
document.querySelector("#toggle-threads").addEventListener("click", function(event) { const open = shell.classList.toggle("threads-open"); event.currentTarget.setAttribute("aria-expanded", String(open)); });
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
draft.addEventListener("input", function() {
  draft.style.height = "auto";
  draft.style.height = Math.min(draft.scrollHeight, 128) + "px";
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
    renderThreads();
    renderTranscript();
  } catch (error) {
    if (generation !== state.generation || selection !== state.selection || error.name === "AbortError" || error.status === 401) return;
    if (draft.value === "") draft.value = text;
    state.activity = null;
    state.messages.push({
      direction: "assistant",
      text: (error.message || "发送未完成") + "\\n\\n待重试消息：\\n" + text,
      messageType: "text",
      actorId: agent.agentId,
      actorDisplayName: agent.displayName,
    });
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

export const WORKBENCH_JS = WORKBENCH_JS_TEMPLATE.replace(
  "/*WORKBENCH_MARKDOWN*/",
  workbenchMarkdownBrowserSource(),
);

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
  background_color: "#111111",
  theme_color: "#141414",
  icons: [
    {
      src: "/assets/app.svg",
      sizes: "any",
      type: "image/svg+xml",
      purpose: "any",
    },
  ],
}, null, 2)}\n`;
