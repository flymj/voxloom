import { BUILTIN_AGENT_INSTRUCTIONS } from "../domain.ts";

export const CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="theme-color" content="#f2efe4">
  <title>VoxLoom · 本地操作台</title>
  <link rel="stylesheet" href="/assets/console.css">
</head>
<body>
  <a class="skip-link" href="#content">跳到主要内容</a>
  <div class="login-veil" id="login-veil" hidden>
    <form class="login-card" id="login-form">
      <div class="brand-lockup" aria-label="VoxLoom">
        <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
        <span><strong>Vox</strong><em>Loom</em></span>
      </div>
      <p class="eyebrow">LOCAL CONSOLE</p>
      <h1 class="login-title" id="login-title">登录管理控制台</h1>
      <p class="login-hint" id="login-hint" role="status">每个帐号拥有完整的独立控制台，自行管理模型凭据、Agents、渠道、知识库与任务。</p>
      <fieldset id="account-fields">
        <label class="login-field"><span>用户名</span><input id="login-username" name="username" required autocomplete="username" autocapitalize="none" spellcheck="false"></label>
        <label class="login-field"><span>密码</span><input id="login-password" name="password" type="password" required minlength="10" autocomplete="current-password"></label>
        <fieldset id="registration-fields" hidden disabled>
          <label class="login-field"><span>邀请码</span><input name="invitationCode" required autocomplete="off" spellcheck="false"></label>
          <label class="login-field"><span>显示名称（可选）</span><input name="displayName" autocomplete="nickname"></label>
          <p class="login-hint">密码至少 10 个字符。邀请码由管理员提供；注册后也可使用同一帐号登录聊天工作台。</p>
        </fieldset>
      </fieldset>
      <fieldset id="operator-fields" hidden disabled>
        <label class="login-field"><span>操作者访问令牌</span><input id="login-token" name="token" type="password" required autocomplete="off" spellcheck="false" placeholder="voxloom_…"></label>
      </fieldset>
      <button type="submit" class="primary-button login-submit" id="login-submit">登录</button>
      <button type="button" class="quiet-button" id="register-toggle">有邀请码？注册帐号</button>
      <button type="button" class="quiet-button" id="operator-toggle">使用操作者令牌</button>
      <button type="button" class="quiet-button" id="logout-retry" hidden>重试退出</button>
    </form>
  </div>
  <div class="app-shell" id="shell" inert>
    <aside class="thread-rail" aria-label="主要导航">
      <div class="brand-lockup" aria-label="VoxLoom">
        <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
        <span><strong>Vox</strong><em>Loom</em></span>
      </div>
      <nav class="primary-nav">
        <button type="button" class="nav-item is-active" data-view="overview"><span>01</span>概览</button>
        <button type="button" class="nav-item" data-view="agents"><span>02</span>Agents</button>
        <button type="button" class="nav-item" data-view="channels"><span>03</span>渠道与会话</button>
        <button type="button" class="nav-item" data-view="installations"><span>04</span>会话实例</button>
        <button type="button" class="nav-item" data-view="knowledge"><span>05</span>知识</button>
        <button type="button" class="nav-item" data-view="workspaces"><span>06</span>编程空间</button>
        <button type="button" class="nav-item" data-view="robots"><span>↗</span>群机器人</button>
        <button type="button" class="nav-item" data-view="announcements"><span>07</span>主动广播</button>
        <button type="button" class="nav-item" data-view="routines"><span>定</span>定时任务</button>
        <button type="button" class="nav-item" data-view="tasks"><span>08</span>任务</button>
        <button type="button" class="nav-item" data-view="config"><span>09</span>配置</button>
        <button type="button" class="nav-item" data-view="accounts" hidden><span>10</span>帐号与邀请</button>
        <button type="button" class="nav-item" data-view="provisions" hidden><span>11</span>分发 Provisioning</button>
      </nav>
      <div class="rail-foot"><span class="rail-rule" aria-hidden="true"></span><p>LOCAL / SINGLE BINARY</p></div>
    </aside>
    <section class="workbench">
      <header class="topbar">
        <button type="button" class="menu-button" data-action="toggle-menu" aria-label="打开导航" aria-expanded="false">菜单</button>
        <div class="crumb"><span>VOXLOOM</span><b aria-hidden="true">/</b><strong id="crumb-label">概览</strong></div>
        <div class="connection-state" id="connection-state"><i aria-hidden="true"></i><span>正在连接</span></div>
        <span id="current-user"></span>
        <button type="button" class="quiet-button small-button" id="logout">退出登录</button>
        <button type="button" class="icon-button" data-action="refresh" aria-label="刷新当前页面">↻</button>
      </header>
      <main id="content" tabindex="-1" aria-busy="true">
        <section class="loading-state" aria-label="正在加载"><div class="loom-loader" aria-hidden="true"><i></i><i></i><i></i><i></i></div><p>正在连接本地操作台…</p></section>
      </main>
    </section>
  </div>
  <dialog id="editor" aria-labelledby="editor-title">
    <div class="dialog-shell">
      <header class="dialog-head"><div><p class="eyebrow" id="editor-kicker">编辑</p><h2 id="editor-title">设置</h2></div><button type="button" class="dialog-close" data-action="close-dialog" aria-label="关闭">×</button></header>
      <div id="editor-body"></div>
    </div>
  </dialog>
  <div class="toast" id="toast" role="status" aria-live="polite" hidden></div>
  <div class="sr-only" id="live-region" aria-live="polite"></div>
  <script type="module" src="/assets/console.js"></script>
</body>
</html>`;

export const CONSOLE_CSS = `
:root {
  --paper: #f2efe4; --paper-deep: #e7e1d2; --ink: #191d1a; --ink-soft: #535a53;
  --ink-faint: #7b8078; --cobalt: #1547d1; --cobalt-dark: #0a2b89; --acid: #d8ff43;
  --rust: #b8462d; --green: #247449; --line: rgba(25, 29, 26, .18);
  --panel: rgba(255, 253, 246, .68); --display: "Iowan Old Style", "Baskerville", "Times New Roman", serif;
  --sans: "Avenir Next", "Gill Sans", "Trebuchet MS", sans-serif; --mono: "SFMono-Regular", "Cascadia Mono", "Liberation Mono", monospace;
  --rail: 15.5rem; color: var(--ink); background: var(--paper); font-family: var(--sans); font-synthesis: none;
}
* { box-sizing: border-box; }
html { min-width: 20rem; overflow-x: clip; background: var(--paper); scroll-behavior: smooth; }
body { margin: 0; min-height: 100vh; overflow-x: clip; background: linear-gradient(90deg, transparent 0, transparent calc(var(--rail) - 1px), rgba(25,29,26,.08) var(--rail), transparent calc(var(--rail) + 1px)), radial-gradient(circle at 82% 4%, rgba(216,255,67,.18), transparent 24rem), var(--paper); }
button, input, select, textarea { font: inherit; }
button { color: inherit; }
button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, a:focus-visible { outline: 3px solid var(--acid); outline-offset: 3px; }
.skip-link { position: fixed; z-index: 100; left: 1rem; top: 1rem; transform: translateY(-220%); padding: .8rem 1rem; color: white; background: var(--cobalt-dark); }
.skip-link:focus-visible { transform: translateY(0); }
.sr-only { position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
.app-shell { min-height: 100vh; display: grid; grid-template-columns: var(--rail) minmax(0, 1fr); }
.thread-rail { position: sticky; top: 0; height: 100vh; padding: 2.25rem 1.5rem 1.5rem; display: flex; flex-direction: column; border-right: 1px solid var(--line); background: rgba(242,239,228,.82); backdrop-filter: blur(14px); z-index: 20; }
.brand-lockup { display: flex; align-items: center; gap: .85rem; margin-bottom: 3.25rem; font-family: var(--display); font-size: 1.45rem; letter-spacing: -.04em; }
.brand-lockup strong { font-weight: 700; } .brand-lockup em { color: var(--cobalt); font-weight: 400; }
.brand-mark { width: 2.25rem; height: 2.25rem; display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px; padding: 5px; border: 1px solid var(--ink); transform: rotate(2deg); }
.brand-mark i { display: block; background: var(--ink); } .brand-mark i:nth-child(2) { background: var(--cobalt); transform: translateY(4px); } .brand-mark i:nth-child(3) { background: var(--acid); border: 1px solid var(--ink); transform: translateY(-2px); }
.primary-nav { display: grid; gap: .25rem; }
.nav-item { width: 100%; border: 0; border-left: 2px solid transparent; background: transparent; padding: .7rem; display: grid; grid-template-columns: 2.2rem 1fr; align-items: center; text-align: left; color: var(--ink-soft); cursor: pointer; font-size: .93rem; }
.nav-item span { font-family: var(--mono); font-size: .65rem; color: var(--ink-faint); } .nav-item:hover { color: var(--cobalt); }
.nav-item.is-active { color: var(--ink); border-color: var(--cobalt); background: linear-gradient(90deg, rgba(21,71,209,.1), transparent); font-weight: 650; } .nav-item.is-active span { color: var(--cobalt); }
.rail-foot { margin-top: auto; } .rail-rule { display: block; height: 2px; background: linear-gradient(90deg, var(--cobalt) 0 56%, var(--acid) 56% 71%, var(--ink) 71%); }
.rail-foot p { margin: .7rem 0 0; font: .58rem/1.5 var(--mono); letter-spacing: .12em; color: var(--ink-faint); }
.workbench { min-width: 0; overflow-x: clip; }
.topbar { height: 5.25rem; padding: 0 clamp(1.25rem, 3vw, 3.5rem); display: flex; align-items: center; gap: 1rem; border-bottom: 1px solid var(--line); position: sticky; top: 0; background: rgba(242,239,228,.9); backdrop-filter: blur(18px); z-index: 15; }
.crumb { min-width: 0; display: flex; align-items: baseline; gap: .65rem; white-space: nowrap; overflow: hidden; }
.crumb span { font: .65rem var(--mono); letter-spacing: .14em; color: var(--cobalt); } .crumb b { color: var(--line); } .crumb strong { overflow: hidden; text-overflow: ellipsis; font: 500 .9rem var(--sans); }
.connection-state { margin-left: auto; display: inline-flex; align-items: center; gap: .55rem; font: .68rem var(--mono); letter-spacing: .04em; color: var(--ink-soft); }
.connection-state i { width: .55rem; height: .55rem; border: 1px solid var(--ink); border-radius: 50%; background: var(--paper-deep); }
.connection-state.is-live i { background: var(--acid); box-shadow: 0 0 0 4px rgba(216,255,67,.18); } .connection-state.is-stale i { background: var(--rust); }
.icon-button, .menu-button { border: 1px solid var(--line); background: transparent; cursor: pointer; min-height: 2.35rem; }
.icon-button { width: 2.35rem; border-radius: 50%; font-size: 1.15rem; } .icon-button:hover { border-color: var(--cobalt); color: var(--cobalt); transform: rotate(15deg); }
.menu-button { display: none; padding: .5rem .8rem; font-size: .75rem; }
#content { max-width: 98rem; min-height: calc(100vh - 5.25rem); padding: clamp(2rem, 5vw, 5rem) clamp(1.25rem, 4vw, 4.75rem) 5rem; }
.page-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2rem; align-items: end; margin-bottom: clamp(2.2rem, 5vw, 4.5rem); animation: rise .45s ease both; }
.eyebrow { margin: 0 0 .8rem; color: var(--cobalt); font: .67rem/1.3 var(--mono); letter-spacing: .14em; text-transform: uppercase; }
.page-head h1 { margin: 0; max-width: 18ch; font: 500 clamp(2.6rem, 6vw, 6.3rem)/.86 var(--display); letter-spacing: -.065em; } .page-head h1 em { color: var(--cobalt); font-weight: 400; }
.page-intro { max-width: 38rem; margin: 1.5rem 0 0; color: var(--ink-soft); font-size: 1rem; line-height: 1.65; }
.head-actions { display: flex; flex-wrap: wrap; gap: .65rem; justify-content: flex-end; }
.primary-button, .secondary-button, .quiet-button, .danger-button { border: 1px solid var(--ink); min-height: 2.7rem; padding: .7rem 1rem; cursor: pointer; font-weight: 650; transition: transform .18s ease, box-shadow .18s ease, background .18s ease; }
.primary-button { color: white; background: var(--cobalt); border-color: var(--cobalt); box-shadow: .28rem .28rem 0 var(--ink); } .primary-button:hover { transform: translate(-2px,-2px); box-shadow: .42rem .42rem 0 var(--ink); }
.secondary-button { background: var(--acid); } .quiet-button { background: transparent; border-color: var(--line); } .quiet-button:hover { color: var(--cobalt); border-color: var(--cobalt); }
.danger-button { color: var(--rust); border-color: rgba(184,70,45,.45); background: transparent; } .danger-button:hover { color: white; background: var(--rust); }
.small-button { min-height: 2.15rem; padding: .45rem .7rem; font-size: .75rem; box-shadow: none; } button:disabled { cursor: not-allowed; opacity: .45; transform: none !important; box-shadow: none !important; }
.metric-weave { display: grid; grid-template-columns: repeat(12, 1fr); border-top: 1px solid var(--ink); border-left: 1px solid var(--line); margin-bottom: 3rem; }
.metric { min-height: 10rem; padding: 1.2rem; border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; justify-content: space-between; }
.metric:nth-child(1), .metric:nth-child(2), .metric:nth-child(3), .metric:nth-child(4) { grid-column: span 3; } .metric:nth-child(2), .metric:nth-child(4) { transform: translateY(1rem); }
.metric label { color: var(--ink-soft); font: .66rem var(--mono); letter-spacing: .08em; text-transform: uppercase; } .metric strong { font: 500 clamp(2.8rem, 5vw, 5.2rem)/.8 var(--display); letter-spacing: -.06em; } .metric small { color: var(--ink-faint); }
.metric.is-alert { background: rgba(184,70,45,.08); } .metric.is-good strong { color: var(--green); }
.next-step { margin: 4rem 0 3.5rem; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2rem; padding: 1.5rem; border: 1px solid var(--ink); background: var(--cobalt); color: white; box-shadow: .7rem .7rem 0 var(--acid); }
.next-step .eyebrow { color: var(--acid); } .next-step h2 { margin: 0; font: 500 clamp(1.8rem, 4vw, 3.6rem)/1 var(--display); letter-spacing: -.04em; } .next-step p { margin: .8rem 0 0; color: rgba(255,255,255,.76); line-height: 1.55; } .next-step .secondary-button { align-self: end; }
.section-label { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin: 3rem 0 1rem; padding-bottom: .65rem; border-bottom: 1px solid var(--ink); } .section-label h2 { margin: 0; font: 500 1.45rem var(--display); letter-spacing: -.025em; } .section-label span { color: var(--ink-faint); font: .65rem var(--mono); }
.object-list { display: grid; gap: .8rem; }
.object-card { position: relative; display: grid; grid-template-columns: minmax(12rem, 1.2fr) minmax(12rem, 1fr) auto; gap: 1.5rem; align-items: center; padding: 1.2rem 1.25rem; border: 1px solid var(--line); border-left: 4px solid var(--ink); background: var(--panel); animation: rise .35s ease both; }
.object-card:hover { border-color: rgba(21,71,209,.42); } .object-card.is-disabled { opacity: .68; border-left-color: var(--ink-faint); } .object-card.is-degraded, .object-card.is-failed, .object-card.is-stale { border-left-color: var(--rust); } .object-card.is-ready, .object-card.is-active, .object-card.is-completed { border-left-color: var(--green); } .object-card.is-running { border-left-color: var(--cobalt); }
.object-title { min-width: 0; } .object-title h3 { margin: 0 0 .35rem; font: 600 1.25rem/1.15 var(--display); letter-spacing: -.02em; overflow-wrap: anywhere; } .object-title p, .object-meta p { margin: .25rem 0; color: var(--ink-soft); font-size: .78rem; line-height: 1.45; overflow-wrap: anywhere; }
.mono { font-family: var(--mono) !important; font-size: .69rem !important; } .card-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: .45rem; }
.chip-row { display: flex; flex-wrap: wrap; gap: .35rem; margin-top: .65rem; } .chip, .state-pill { display: inline-flex; align-items: center; gap: .35rem; border: 1px solid var(--line); padding: .28rem .5rem; font: .62rem var(--mono); letter-spacing: .03em; background: rgba(255,255,255,.38); }
.chip.is-coding { color: var(--cobalt-dark); background: rgba(21,71,209,.08); border-color: rgba(21,71,209,.25); } .state-pill::before { content: ""; width: .42rem; height: .42rem; border-radius: 50%; background: var(--ink-faint); }
.chip-toggle { display: inline-flex; align-items: center; gap: .35rem; font: .62rem var(--mono); letter-spacing: .03em; cursor: pointer; padding: .28rem .5rem; border: 1px solid var(--line); background: rgba(255,255,255,.38); user-select: none; } .chip-toggle:has(input:checked) { color: var(--cobalt-dark); background: rgba(21,71,209,.08); border-color: rgba(21,71,209,.25); } .chip-toggle input { accent-color: var(--cobalt); }
.state-pill.is-ready::before, .state-pill.is-active::before, .state-pill.is-completed::before { background: var(--green); } .state-pill.is-degraded::before, .state-pill.is-failed::before, .state-pill.is-cancelled::before, .state-pill.is-stale::before { background: var(--rust); } .state-pill.is-running::before, .state-pill.is-queued::before, .state-pill.is-connecting::before { background: var(--cobalt); }
.split-layout { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(18rem, .75fr); gap: clamp(1.5rem, 4vw, 4rem); } .context-panel { align-self: start; position: sticky; top: 7rem; padding: 1.25rem; border: 1px solid var(--ink); background: var(--paper-deep); } .context-panel h2 { margin: 0 0 .7rem; font: 500 1.55rem var(--display); } .context-panel p { color: var(--ink-soft); line-height: 1.55; font-size: .84rem; }
.isolation-note { margin-top: 1rem; padding: 1rem; background: var(--acid); border: 1px solid var(--ink); font-size: .78rem; line-height: 1.5; }
.thread-map { margin: 1.2rem 0; display: grid; } .thread-node { position: relative; padding: .85rem .8rem .85rem 2rem; border-left: 1px solid var(--cobalt); } .thread-node::before { content: ""; position: absolute; left: -.35rem; top: 1.05rem; width: .6rem; height: .6rem; background: var(--paper-deep); border: 2px solid var(--cobalt); border-radius: 50%; } .thread-node strong { display: block; font-size: .8rem; } .thread-node span { color: var(--ink-faint); font: .65rem var(--mono); }
.toolbar { display: flex; flex-wrap: wrap; align-items: end; gap: .8rem; margin-bottom: 1.4rem; padding: 1rem; border: 1px solid var(--line); background: rgba(255,255,255,.25); } .toolbar label { display: grid; gap: .35rem; min-width: min(21rem, 100%); color: var(--ink-soft); font-size: .7rem; } .toolbar select { min-height: 2.55rem; border: 1px solid var(--ink); background: var(--paper); padding: .55rem .7rem; }
.empty-state { min-height: 18rem; display: grid; place-items: center; text-align: center; border: 1px dashed rgba(25,29,26,.35); background: rgba(255,255,255,.22); padding: 2rem; } .empty-state .empty-mark { width: 4rem; height: 4rem; margin: 0 auto 1.2rem; border: 1px solid var(--ink); display: grid; place-items: center; font: 2rem var(--display); color: var(--cobalt); transform: rotate(-3deg); } .empty-state h2 { margin: 0; font: 500 2rem var(--display); } .empty-state p { max-width: 34rem; color: var(--ink-soft); line-height: 1.6; }
.status-board { display: flex; flex-wrap: wrap; gap: .5rem; margin-bottom: 1.5rem; } .status-count { min-width: 7rem; padding: .8rem; border-top: 3px solid var(--ink); background: var(--panel); } .status-count strong { display: block; font: 500 1.7rem var(--display); } .status-count span { color: var(--ink-faint); font: .62rem var(--mono); }
.detail-sheet { display: grid; gap: 1.2rem; } .detail-block { border-top: 1px solid var(--ink); padding-top: .9rem; } .detail-block h3 { margin: 0 0 .7rem; font: 600 1.05rem var(--display); } .detail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .65rem; } .datum { padding: .75rem; background: rgba(255,255,255,.4); border: 1px solid var(--line); min-width: 0; } .datum label { display: block; margin-bottom: .35rem; color: var(--ink-faint); font: .6rem var(--mono); text-transform: uppercase; } .datum p { margin: 0; overflow-wrap: anywhere; font-size: .8rem; line-height: 1.5; }
.code-block { max-height: 20rem; overflow: auto; margin: 0; padding: 1rem; background: var(--ink); color: #f6f1e4; white-space: pre-wrap; overflow-wrap: anywhere; font: .68rem/1.6 var(--mono); }
.loading-state { min-height: 60vh; display: grid; place-content: center; text-align: center; color: var(--ink-soft); } .loom-loader { width: 5rem; height: 4rem; display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; margin: 0 auto 1rem; } .loom-loader i { background: var(--ink); animation: shuttle 1.1s ease-in-out infinite alternate; transform-origin: bottom; } .loom-loader i:nth-child(2) { background: var(--cobalt); animation-delay: -.5s; } .loom-loader i:nth-child(3) { background: var(--acid); border: 1px solid var(--ink); animation-delay: -.2s; } .loom-loader i:nth-child(4) { animation-delay: -.8s; }
.error-banner { margin-bottom: 1.5rem; padding: 1rem; border: 1px solid var(--rust); background: rgba(184,70,45,.08); color: #762515; }
dialog { width: min(47rem, calc(100vw - 2rem)); max-height: calc(100vh - 2rem); padding: 0; color: var(--ink); background: var(--paper); border: 1px solid var(--ink); box-shadow: 1rem 1rem 0 rgba(25,29,26,.24); } dialog::backdrop { background: rgba(16,20,18,.58); backdrop-filter: blur(3px); } .dialog-shell { max-height: calc(100vh - 2rem); overflow: auto; }
.dialog-head { position: sticky; top: 0; z-index: 2; display: flex; justify-content: space-between; align-items: start; gap: 1rem; padding: 1.4rem 1.5rem 1rem; border-bottom: 1px solid var(--ink); background: rgba(242,239,228,.96); } .dialog-head h2 { margin: 0; font: 500 clamp(1.8rem, 5vw, 3rem)/1 var(--display); letter-spacing: -.04em; } .dialog-close { width: 2.5rem; height: 2.5rem; border: 1px solid var(--ink); background: transparent; cursor: pointer; font-size: 1.5rem; line-height: 1; } .dialog-close:hover { color: white; background: var(--ink); }
#editor-body { padding: 1.5rem; } .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; } .channel-fields { display: contents; } .field { min-width: 0; display: grid; align-content: start; gap: .4rem; } .field.is-wide { grid-column: 1 / -1; } .field > span, .fieldset-label { font-size: .73rem; font-weight: 700; } .field small { color: var(--ink-faint); line-height: 1.4; }
.field input, .field select, .field textarea { width: 100%; min-height: 2.75rem; padding: .7rem .75rem; border: 1px solid var(--ink); color: var(--ink); background: #fffdf6; border-radius: 0; } .field textarea { min-height: 8rem; resize: vertical; line-height: 1.5; } .field input:disabled { background: var(--paper-deep); }
.check-row { display: flex; flex-wrap: wrap; gap: .65rem; } .check-card { position: relative; flex: 1; min-width: 10rem; padding: .9rem; border: 1px solid var(--line); background: rgba(255,255,255,.3); cursor: pointer; } .check-card:has(input:checked) { border-color: var(--cobalt); background: rgba(21,71,209,.08); } .check-card input { width: auto; min-height: 0; margin-right: .45rem; } .check-card strong { font-size: .85rem; } .check-card small { display: block; margin: .4rem 0 0 1.35rem; }
.form-note { grid-column: 1 / -1; padding: .9rem; background: var(--acid); border-left: 3px solid var(--ink); font-size: .76rem; line-height: 1.5; } .form-actions { grid-column: 1 / -1; display: flex; justify-content: flex-end; gap: .65rem; padding-top: 1rem; border-top: 1px solid var(--line); }
.conflict-review { grid-column: 1 / -1; padding: 1rem; border: 1px solid var(--rust); background: rgba(184,70,45,.08); color: #762515; }
.conflict-review strong, .conflict-review span { display: block; } .conflict-review span { margin: .4rem 0 .8rem; font-size: .76rem; line-height: 1.5; }
.toast { position: fixed; right: 1.25rem; bottom: 1.25rem; z-index: 80; max-width: min(28rem, calc(100vw - 2.5rem)); padding: .9rem 1rem; color: white; background: var(--ink); border-left: 5px solid var(--acid); box-shadow: .4rem .4rem 0 rgba(21,71,209,.3); animation: toast-in .25s ease both; } .toast.is-error { border-color: #ff8066; }
@keyframes rise { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: translateY(0); } } @keyframes shuttle { from { transform: scaleY(.35); } to { transform: scaleY(1); } } @keyframes toast-in { from { opacity: 0; transform: translateY(10px); } }
@media (max-width: 72rem) { :root { --rail: 12.5rem; } .thread-rail { padding-inline: 1rem; } .object-card { grid-template-columns: minmax(0, 1fr) auto; } .object-meta { grid-column: 1 / -1; grid-row: 2; } .metric:nth-child(n) { grid-column: span 6; transform: none; } }
@media (max-width: 54rem) { body { background: var(--paper); } .app-shell { display: block; } .thread-rail { position: fixed; left: 0; transform: translateX(-105%); width: min(19rem, 86vw); transition: transform .25s ease; box-shadow: .8rem 0 0 rgba(25,29,26,.12); } body.menu-open .thread-rail { transform: translateX(0); } .menu-button { display: inline-block; } .topbar { height: 4.5rem; padding-inline: 1rem; } #content { min-height: calc(100vh - 4.5rem); padding-top: 2.5rem; } .page-head { grid-template-columns: 1fr; } .head-actions { justify-content: flex-start; } .split-layout { grid-template-columns: 1fr; } .context-panel { position: static; } .object-card { grid-template-columns: 1fr; gap: .8rem; } .object-meta { grid-column: auto; grid-row: auto; } .card-actions { justify-content: flex-start; } .next-step { grid-template-columns: 1fr; } .next-step .secondary-button { justify-self: start; } }
@media (max-width: 38rem) { .connection-state span { display: none; } .crumb span, .crumb b { display: none; } .metric:nth-child(n) { grid-column: span 12; min-height: 8rem; } .metric-weave { border-top: 0; } .form-grid, .detail-grid { grid-template-columns: 1fr; } .form-actions { flex-direction: column-reverse; } .form-actions button { width: 100%; } dialog { width: calc(100vw - 1rem); max-height: calc(100vh - 1rem); } .dialog-shell { max-height: calc(100vh - 1rem); } }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; } }
.login-veil { position: fixed; inset: 0; z-index: 100; display: grid; place-items: center; padding: 24px; background: var(--paper); }
.login-veil[hidden] { display: none; }
.login-card { width: min(26rem, 100%); display: grid; gap: 1.1rem; padding: 2.6rem 2.4rem; background: var(--panel); border: 1px solid var(--line); border-radius: 1.1rem; box-shadow: .5rem .5rem 0 rgba(25, 29, 26, .12); }
.login-card .brand-lockup { margin-bottom: 0; }
.login-card fieldset { border: 0; padding: 0; margin: 0; display: grid; gap: 1rem; min-width: 0; }
[hidden], .login-card fieldset[hidden], .nav-item[hidden] { display: none !important; }
.login-veil { overflow-y: auto; }
.login-card { max-height: calc(100dvh - 3rem); overflow-y: auto; }
#current-user { max-width: 12rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .8rem; }
.login-title { margin: 0; font: 500 clamp(1.8rem, 4vw, 2.4rem)/1.1 var(--display); letter-spacing: -.03em; color: var(--ink); }
.login-hint { margin: 0; color: var(--ink-soft); font-size: .9rem; line-height: 1.6; }
.login-hint.is-error { color: var(--rust); }
.login-field { display: grid; gap: .5rem; color: var(--ink-faint); font: .67rem/1.3 var(--mono); letter-spacing: .14em; text-transform: uppercase; }
.login-field input { width: 100%; padding: .8rem .9rem; color: var(--ink); font: .95rem/1.4 var(--mono); background: rgba(255, 253, 246, .92); border: 1px solid var(--line); border-radius: .6rem; }
.login-field input:focus { outline: 2px solid var(--cobalt); outline-offset: 2px; border-color: var(--cobalt); }
.login-submit { width: 100%; justify-content: center; }
.account-head { margin-bottom: 2rem; }
.account-head h1 { font: 600 clamp(2rem, 4vw, 3rem)/1.15 var(--sans); letter-spacing: -.04em; }
#invitation-code { font-family: var(--mono); }
`;

export const CONSOLE_JS = `
const TOKEN_STORAGE_KEY = "voxloom.console.token";
const AUTH_MODE_STORAGE_KEY = "voxloom.console.auth-mode";
const LOGOUT_EPOCH_STORAGE_KEY = "voxloom.console.logout-epoch";
const SAVED_LOGIN_EPOCH_STORAGE_KEY = "voxloom.console.saved-login-epoch";
const builtinAgentInstructions = ${JSON.stringify(BUILTIN_AGENT_INSTRUCTIONS)};
function readStorage(key) { try { return window.localStorage.getItem(key) || ""; } catch (error) { return null; } }
function writeStorage(key, value) { try { window.localStorage.setItem(key, value); return true; } catch (error) { return false; } }
function readAuthMode() { const mode = readStorage(AUTH_MODE_STORAGE_KEY); return mode === null ? null : ["account", "operator", "signed_out"].includes(mode) ? mode : ""; }
function writeAuthMode(mode) { return writeStorage(AUTH_MODE_STORAGE_KEY, mode); }
function readStoredToken() { try { return window.localStorage.getItem(TOKEN_STORAGE_KEY) || ""; } catch (error) { return ""; } }
function storeToken(value) { try { if (value) window.localStorage.setItem(TOKEN_STORAGE_KEY, value); else window.localStorage.removeItem(TOKEN_STORAGE_KEY); return true; } catch (error) { return false; } }
let activeAuthentication = null;
let observedLogoutEpoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY);
const STORAGE_WARNING = "无法确认本机保存的登录信息已清理；请手动清理浏览器站点数据。";
function authenticationStorageMatches(context) {
  const epoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY), record = readStorage(SAVED_LOGIN_EPOCH_STORAGE_KEY);
  const mode = context.trackMode ? readAuthMode() : context.savedMode;
  if (epoch === null || record === null || (context.trackMode && mode === null)) return null;
  return epoch === context.epoch && record === context.savedRecord && mode === context.savedMode;
}
function guardAuthentication(context) {
  guard(context.generation);
  const matches = authenticationStorageMatches(context);
  if (matches === true) return;
  observedLogoutEpoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY);
  discardLogoutRetry(); clearSession(); setAuthMode("login");
  showLogin(matches === null ? "无法读取本机登录偏好；已停止登录，请检查浏览器存储。" : observedLogoutEpoch !== context.epoch ? "其他窗口已退出登录，请重新选择登录方式。" : "其他窗口已切换登录方式，请重新选择登录方式。");
  throw new DOMException("登录状态已变化", "AbortError");
}
function captureAuthentication(allowUnreadableMode) {
  const epoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY), record = readStorage(SAVED_LOGIN_EPOCH_STORAGE_KEY), mode = readAuthMode();
  if (epoch === null || record === null || (mode === null && !allowUnreadableMode)) { showLogin("无法读取本机登录偏好；已停止登录，请检查浏览器存储。"); return null; }
  observedLogoutEpoch = epoch;
  return activeAuthentication = { generation: state.generation, epoch: epoch, savedRecord: record, savedMode: mode, trackMode: mode !== null };
}
async function tokenFingerprint(value) {
  if (!value) return "";
  // FIPS 180-4 SHA-256 for storage consistency, also on HTTP origins without SubtleCrypto.
  const bytes = new TextEncoder().encode(value);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes); padded[bytes.length] = 0x80;
  const data = new DataView(padded.buffer);
  data.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000));
  data.setUint32(padded.length - 4, (bytes.length * 8) >>> 0);
  const hash = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  const words = new Int32Array(64);
  function rotate(word, bits) { return (word >>> bits) | (word << (32 - bits)); }
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = data.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15], y = words[i - 2];
      const s0 = rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3);
      const s1 = rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10);
      words[i] = (words[i - 16] + s0 + words[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let i = 0; i < 64; i++) {
      const s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choice = (e & f) ^ (~e & g);
      const t1 = (h + s1 + choice + constants[i] + words[i]) | 0;
      const s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + majority) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    hash[0] += a; hash[1] += b; hash[2] += c; hash[3] += d;
    hash[4] += e; hash[5] += f; hash[6] += g; hash[7] += h;
  }
  return Array.from(hash, function(word) { return word.toString(16).padStart(8, "0"); }).join("");
}
async function rememberAuthenticatedMode(mode, candidate, context) {
  guardAuthentication(context);
  let fingerprint;
  try { fingerprint = await tokenFingerprint(mode === "operator" ? candidate : ""); } catch (error) { fingerprint = null; }
  guardAuthentication(context);
  // Bind mode and token fingerprint atomically: torn multi-key writes cannot authenticate under a newer logout epoch.
  const record = JSON.stringify({ epoch: context.epoch, mode: mode, tokenHash: fingerprint, id: newCommandId() });
  const disarmed = writeAuthMode("signed_out");
  if (disarmed) context.savedMode = "signed_out";
  guardAuthentication(context);
  const recordStored = disarmed && fingerprint !== null && writeStorage(SAVED_LOGIN_EPOCH_STORAGE_KEY, record);
  if (recordStored) context.savedRecord = record;
  guardAuthentication(context);
  const tokenStored = recordStored && storeToken(mode === "operator" ? candidate : ""); guardAuthentication(context);
  const modeStored = tokenStored && writeAuthMode(mode);
  if (modeStored) context.savedMode = mode;
  guardAuthentication(context);
  if (!modeStored) {
    if (readStorage(SAVED_LOGIN_EPOCH_STORAGE_KEY) === context.savedRecord) storeToken("");
    guardAuthentication(context);
    notify("当前已登录，但无法确认本机登录方式已保存；下次打开请重新确认，必要时清理浏览器站点数据。", true);
  }
}
async function savedLoginMatches(record, mode, token, context) {
  if (!record) return context.epoch === "";
  try {
    const saved = JSON.parse(record);
    return saved.epoch === context.epoch && saved.mode === mode && saved.tokenHash === await tokenFingerprint(mode === "operator" ? token : "") && readStorage(SAVED_LOGIN_EPOCH_STORAGE_KEY) === record;
  } catch (error) { return false; }
}
const content = document.querySelector("#content");
const dialog = document.querySelector("#editor");
const dialogBody = document.querySelector("#editor-body");
const dialogTitle = document.querySelector("#editor-title");
const dialogKicker = document.querySelector("#editor-kicker");
const toast = document.querySelector("#toast");
const connectionState = document.querySelector("#connection-state");
const crumbLabel = document.querySelector("#crumb-label");
const liveRegion = document.querySelector("#live-region");
const labels = { overview: "概览", agents: "Agents", channels: "渠道与会话", installations: "会话实例", knowledge: "知识", workspaces: "编程空间", announcements: "主动广播", robots: "群机器人", routines: "定时任务", tasks: "任务", config: "配置", accounts: "帐号与邀请", provisions: "分发 Provisioning" };
const nextActions = {
  create_agent: ["先创建一个可复用 Agent", "Agent 是能力和行为模板，之后可以绑定到多个独立会话。", "agents"],
  connect_channel: ["接入第一个渠道", "钉钉、飞书或本地工作台都可以接入；每个会话仍然独立。", "channels"],
  discover_conversation: ["等待一个会话出现", "在钉钉或飞书中给机器人发消息，或打开本地工作台选择一个 Agent。", "channels"],
  bind_installation: ["绑定一个会话实例", "为发现的会话选择 Agent 和可选的编程空间。", "channels"],
  review_health: ["检查当前运行状态", "配置已经具备，继续关注渠道健康、任务和通知。", "tasks"]
};
const state = { generation: 0, token: "", operator: false, user: null, authMode: "login", view: "overview", stale: false, busy: false, overview: null, agents: [], channels: [], discovered: [], installations: [], workspaces: [], announcements: [], announcementTargets: [], routines: [], routinesLoaded: false, routinesError: "", routineShowDeleted: false, routineTargets: [], routinePreview: null, routineEditor: null, routineJobs: [], routineHistory: null, routineJobDetail: null, routineLatest: {}, routineDestinations: {}, routineLoadEpoch: 0, robots: [], robotsLoaded: false, robotsError: "", robotBindings: [], robotImpact: null, selectedRobotAgent: "", robotPanelEpoch: -1, selectedAnnouncementAgent: "", aggregateTasks: { total: 0, states: {} }, scopedTasks: null, taskDetail: null, selectedKnowledgeInstallation: "", selectedTaskInstallation: "", knowledge: null, pollDelay: 5000, pollTimer: null, settings: null, integrations: null, integrationsError: "", models: null, modelsError: "", knowloomStatus: null, knowloomKbs: null, knowloomError: "", qcaCatalog: null, qcaCatalogError: "", provisions: null, provisionsError: "" };
function esc(value) { return String(value == null ? "" : value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;"); }
function shortId(value) { const text = String(value || ""); return text.length > 16 ? text.slice(0, 8) + "…" + text.slice(-5) : text; }
function newCommandId() { if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID(); return "console:" + Date.now() + ":" + Math.random().toString(16).slice(2); }
function when(value) { return value ? new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value)) : "—"; }
function statusLabel(value) { return ({ ready: "正常", degraded: "需处理", connecting: "连接中", stopped: "已停止", active: "运行中", paused: "已暂停", unbound_retained: "已解绑保留", draft: "草稿", queued: "排队中", delivering: "投递中", retry: "待重试", dead_letter: "投递失败", partial: "部分送达", running: "执行中", cancelling: "取消中", completed: "已完成", failed: "失败", cancelled: "已取消", pending: "待确认", processing: "投递中", delivered: "已送达", rejected: "已拒绝", disabled: "已停用", skipped_empty: "无新消息" })[value] || value || "未知"; }
function knowledgeKindLabel(value) { return ({ solution: "解决方案", decision: "团队决定", suggestion: "建议", issue: "问题线索" })[value] || "会话积累"; }
function vendorLabel(provider) { return provider === "feishu" ? "飞书" : provider === "workbench" ? "工作台" : provider === "pzone" ? "PZone" : "钉钉"; }
function agentKbIds(agent) { if (!agent) return []; if (Array.isArray(agent.knowloomKbs)) return agent.knowloomKbs.filter(Boolean); return agent.knowloomKb ? [agent.knowloomKb] : []; }
function agentKbLabel(agent) { const ids = agentKbIds(agent); if (!ids.length) return "不联查"; return ids.map(function(id) { const kb = (state.knowloomKbs || []).find(function(k) { return k.kbId === id; }); return kb ? kb.name : id; }).join("、"); }
function pill(value) { return '<span class="state-pill is-' + esc(value) + '">' + esc(statusLabel(value)) + '</span>'; }
function chip(value) { return '<span class="chip ' + (value === "coding" ? "is-coding" : "") + '">' + (value === "coding" ? "编程" : "问答") + '</span>'; }
function empty(title, text, action, label) { return '<section class="empty-state"><div><div class="empty-mark" aria-hidden="true">∅</div><h2>' + esc(title) + '</h2><p>' + esc(text) + '</p>' + (action ? '<button type="button" class="primary-button" data-action="' + esc(action) + '" data-mutation>' + esc(label) + '</button>' : "") + '</div></section>'; }
function head(kicker, title, accent, intro, actions) { return '<header class="page-head"><div><p class="eyebrow">' + esc(kicker) + '</p><h1>' + esc(title) + (accent ? ' <em>' + esc(accent) + '</em>' : "") + '</h1><p class="page-intro">' + esc(intro) + '</p></div><div class="head-actions">' + (actions || "") + '</div></header>'; }
function facadeAgents() { return state.agents.filter(function(agent) { return agent.enabled && agent.kind === "local"; }); }
function byAgent(id) { return state.agents.find(function(item) { return item.agentId === id; }); }
function byChannel(id) { return state.channels.find(function(item) { return item.connectionId === id; }); }
function byWorkspace(id) { return state.workspaces.find(function(item) { return item.codingWorkspaceId === id; }); }
function installationRepositories(item) { return item.repositoryBindings || (item.codingWorkspaceId ? [{ codingWorkspaceId: item.codingWorkspaceId, accessMode: "controlled_write", isDefault: true }] : []); }
function installationRepositoryLabel(item) { return installationRepositories(item).map(function(binding) { const workspace = byWorkspace(binding.codingWorkspaceId); return (workspace ? workspace.displayName : "仓库不可用") + (binding.isDefault ? "（默认）" : "") + (binding.accessMode === "read_only" ? " · 只读" : " · 可写"); }).join("、") || "未授权"; }
function byInstallation(id) { return state.installations.find(function(item) { return item.installationId === id; }); }
function conversation(connectionId, conversationId) { return state.discovered.find(function(item) { return item.connectionId === connectionId && item.conversationId === conversationId; }); }
function installationFor(item) { return state.installations.find(function(value) { return value.connectionId === item.connectionId && value.conversationId === item.conversationId; }); }
class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
function guard(generation) { if (generation !== state.generation) throw new DOMException("会话已切换", "AbortError"); }
async function api(path, options) {
  const generation = state.generation;
  const authentication = activeAuthentication && activeAuthentication.generation === generation ? activeAuthentication : null;
  function guardRequest() { guard(generation); if (authentication) guardAuthentication(authentication); }
  guardRequest();
  options = options || {};
  const headers = {};
  const expectedAccount = options.accountId || (state.user && state.user.userId);
  if (!state.operator && expectedAccount) headers["x-voxloom-account-id"] = expectedAccount;
  if (state.operator && state.token && !path.startsWith("/api/auth/")) headers.Authorization = "Bearer " + state.token;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(path.startsWith("/api/auth/v1/") ? path : "/api/admin/v1" + path, { method: options.method || "GET", credentials: "same-origin", cache: "no-store", headers: headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  } catch (error) { guardRequest(); throw error; }
  guardRequest();
  if (response.status === 401) {
    const message = state.operator ? "访问令牌无效或已失效" : "登录已失效，或帐号密码不正确，请重新登录";
    if (!options.preserveSession) abandonSession(message);
    throw new ApiError(401, "unauthorized", message);
  }
  const payload = await response.json().catch(function() { return {}; });
  guardRequest();
  if (response.status === 409 && payload.code === "account_changed") {
    const message = "帐号已在其他窗口切换，请刷新或重新登录后继续。";
    if (!options.preserveSession) abandonSession(message);
    throw new ApiError(409, "account_changed", message);
  }
  if (!response.ok) {
    const message = ({ USERNAME_TAKEN: "用户名已被使用，请换一个", INVALID_INVITATION: "邀请码无效、已到期或已用尽，请联系管理员", INVALID_CREDENTIALS: "用户名或密码不正确", INVALID_INPUT: "请检查用户名、密码及其他输入" })[payload.code];
    throw new ApiError(response.status, payload.code || "request_failed", message || payload.message || "操作没有完成。");
  }
  return payload;
}
function setConnection(live, message) { state.stale = !live; connectionState.className = "connection-state " + (live ? "is-live" : "is-stale"); connectionState.querySelector("span").textContent = message; document.querySelectorAll("button[data-mutation]").forEach(function(button) { button.disabled = !live || state.busy; }); }
let toastTimer = null;
function notify(message, error) { clearTimeout(toastTimer); toast.hidden = false; toast.className = "toast" + (error ? " is-error" : ""); toast.textContent = message; liveRegion.textContent = message; toastTimer = setTimeout(function() { toast.hidden = true; }, 4200); }
let editorEpoch = 0;
function clearEditor() { editorEpoch += 1; state.routineEditor = null; state.routinePreview = null; state.routineTargets = []; state.routineJobs = []; state.routineHistory = null; state.routineJobDetail = null; state.robotPanelEpoch = -1; dialogBody.querySelectorAll("input, textarea").forEach(function(input) { input.value = ""; input.defaultValue = ""; }); dialogBody.replaceChildren(); }
function closeDialog() { clearEditor(); if (dialog.open) dialog.close(); }
function setBusy(value) { state.busy = value; document.querySelectorAll("button[data-mutation]").forEach(function(button) { button.disabled = value || state.stale; }); }
async function loadBase() {
  const generation = state.generation;
  const values = await Promise.all([api("/overview"), api("/agents"), api("/channels"), api("/conversations/discovered"), api("/installations"), api("/coding-workspaces"), api("/tasks"), api("/announcements")]);
  guard(generation);
  state.overview = values[0]; state.agents = values[1]; state.channels = values[2]; state.discovered = values[3]; state.installations = values[4]; state.workspaces = values[5]; state.aggregateTasks = values[6]; state.announcements = values[7];
  if (!state.selectedKnowledgeInstallation && state.installations[0]) state.selectedKnowledgeInstallation = state.installations[0].installationId;
  if (!state.selectedTaskInstallation && state.installations[0]) state.selectedTaskInstallation = state.installations[0].installationId;
  if (!state.selectedAnnouncementAgent) { const first = facadeAgents()[0]; if (first) state.selectedAnnouncementAgent = first.agentId; }
}
async function loadKnowledge() { const generation = state.generation; if (!state.selectedKnowledgeInstallation) { state.knowledge = null; return; } const value = await api("/installations/" + encodeURIComponent(state.selectedKnowledgeInstallation) + "/knowledge"); guard(generation); state.knowledge = value; }
async function ensureModels(force) { const generation = state.generation; if (state.models !== null && !force) return; try { const value = await api("/models"); guard(generation); state.models = value; state.modelsError = ""; } catch (error) { guard(generation); state.modelsError = error.message || "无法读取模型配置"; } }
async function ensureQcaCatalog(force) { const generation = state.generation; if (state.qcaCatalog !== null && !force) return; try { const value = await api("/qca/catalog"); guard(generation); state.qcaCatalog = value; state.qcaCatalogError = ""; } catch (error) { guard(generation); state.qcaCatalogError = error.message || "无法读取 QCA 平台目录"; } }
async function ensureProvisions(force) { const generation = state.generation; if (state.provisions !== null && !force) return; try { const value = await api("/provisions"); guard(generation); state.provisions = value; state.provisionsError = ""; } catch (error) { guard(generation); state.provisions = null; state.provisionsError = error.message || "无法读取 provisions"; } }
async function loadConfig() {
  const generation = state.generation;
  await ensureModels(true); guard(generation);
  if (!state.operator) {
    try { const value = await api("/integrations"); guard(generation); state.integrations = value; state.integrationsError = ""; }
    catch (error) { guard(generation); state.integrations = null; state.integrationsError = "无法读取集成凭据配置"; }
  }
  try { const value = await api("/settings"); guard(generation); state.settings = value; } catch (error) { guard(generation); state.settings = null; }
  try { const value = await api("/knowloom/status"); guard(generation); state.knowloomStatus = value; } catch (error) { guard(generation); state.knowloomStatus = { reachable: false, detail: error.message || "无法访问 KnowLoom MCP", endpoint: state.settings ? state.settings.knowloomMcpUrl : "", tools: [] }; }
}
async function loadKnowloomKbs() { const generation = state.generation; try { const result = await api("/knowloom/kbs"); guard(generation); state.knowloomKbs = result.kbs || []; state.knowloomError = ""; } catch (error) { guard(generation); state.knowloomKbs = null; state.knowloomError = error.message || "无法读取 KnowLoom 知识库目录"; } }
async function loadTasks() { const generation = state.generation; if (!state.selectedTaskInstallation) { state.scopedTasks = null; return; } const value = await api("/tasks?installationId=" + encodeURIComponent(state.selectedTaskInstallation)); guard(generation); state.scopedTasks = value; }
async function loadAnnouncementTargets() { const generation = state.generation, agentId = state.selectedAnnouncementAgent; state.announcementTargets = []; if (!agentId) return; const value = await api("/announcements/targets?agentId=" + encodeURIComponent(agentId)); guard(generation); if (agentId === state.selectedAnnouncementAgent) state.announcementTargets = value; }
async function refresh(includeDetail) {
  const generation = state.generation;
  if (shell.inert || (!state.user && !state.operator)) return;
  if (state.view === "accounts") { await refreshAccounts(); guard(generation); return; }
  try {
    await loadBase(); guard(generation);
    if (state.view === "knowledge") { await loadKnowledge(); guard(generation); }
    if (state.view === "tasks") { await loadTasks(); guard(generation); }
    if (state.view === "announcements") { await loadAnnouncementTargets(); guard(generation); }
    if (state.view === "robots") { await loadRobots(); guard(generation); }
    if (state.view === "routines") { await loadRoutines(); guard(generation); }
    if (state.view === "provisions") { await ensureProvisions(true); guard(generation); }
    if (includeDetail && state.taskDetail && state.taskDetail.task) { const detail = await api("/tasks/" + encodeURIComponent(state.taskDetail.task.taskId)); guard(generation); state.taskDetail = detail; }
    setConnection(true, "本地连接正常"); state.pollDelay = 5000; render();
  } catch (error) {
    guard(generation);
    setConnection(false, "连接中断 · 保留上次数据"); state.pollDelay = Math.min(state.pollDelay * 2, 30000);
    if (!state.overview) renderFatal(error); else { render(); notify(error.message || "本地连接中断", true); }
  }
}
function schedulePoll() {}
function render() {
  if (!state.user && !state.operator) return;
  if ((state.view === "accounts" || state.view === "provisions") && !state.operator) state.view = "overview";
  renderIdentity();
  crumbLabel.textContent = labels[state.view]; document.querySelectorAll(".nav-item").forEach(function(item) { item.classList.toggle("is-active", item.dataset.view === state.view); });
  const renderer = ({ overview: renderOverview, agents: renderAgents, channels: renderChannels, installations: renderInstallations, knowledge: renderKnowledge, workspaces: renderWorkspaces, announcements: renderAnnouncements, robots: renderRobots, routines: renderRoutines, tasks: renderTasks, config: renderConfig, accounts: renderAccounts, provisions: renderProvisions })[state.view];
  content.innerHTML = (state.stale ? '<div class="error-banner" role="alert">当前显示的是上次成功读取的状态。连接恢复前，修改操作已停用。</div>' : "") + renderer(); content.setAttribute("aria-busy", "false"); setConnection(!state.stale, state.stale ? "连接中断 · 保留上次数据" : "本地连接正常");
}
function renderFatal(error) { content.setAttribute("aria-busy", "false"); content.innerHTML = head("LOCAL CONSOLE", "无法连接", "本地服务", "请使用 voxloom console 启动时显示的完整链接重新打开。", "") + '<div class="error-banner" role="alert">' + esc(error.message || error) + '</div>'; }
const loginVeil = document.querySelector("#login-veil");
const loginForm = document.querySelector("#login-form");
const loginInput = document.querySelector("#login-token");
const loginHint = document.querySelector("#login-hint");
const shell = document.querySelector("#shell");
const logoutRetry = document.querySelector("#logout-retry");
let pendingLogout = null;
function discardLogoutRetry() { pendingLogout = null; logoutRetry.hidden = true; logoutRetry.disabled = false; }
discardLogoutRetry();
const LOGIN_HINT_DEFAULT = "每个帐号拥有完整的独立控制台，自行管理模型凭据、Agents、渠道、知识库与任务。";
function authRejected(error) { return Boolean(error && error.status === 401); }
function showLogin(message) {
  clearTimeout(state.pollTimer);
  loginHint.textContent = message || (state.authMode === "operator" ? "仅供平台操作者使用。令牌只在此模式保存在这台浏览器。" : LOGIN_HINT_DEFAULT);
  loginHint.classList.toggle("is-error", Boolean(message)); loginVeil.hidden = false; shell.inert = true;
  document.querySelector("#login-password").value = ""; loginInput.value = "";
  (state.authMode === "operator" ? loginInput : document.querySelector("#login-username")).focus();
}
function hideLogin() { loginVeil.hidden = true; shell.inert = false; }
function authBusy(busy) {
  if (pendingLogout && pendingLogout.generation !== state.generation) discardLogoutRetry();
  ["#login-submit", "#register-toggle", "#operator-toggle"].forEach(function(id) { document.querySelector(id).disabled = busy; });
}
function setAuthMode(mode) {
  discardLogoutRetry();
  state.authMode = mode;
  const operator = mode === "operator", register = mode === "register";
  const accountFields = document.querySelector("#account-fields"), operatorFields = document.querySelector("#operator-fields"), registrationFields = document.querySelector("#registration-fields");
  accountFields.hidden = operator; accountFields.disabled = operator;
  operatorFields.hidden = !operator; operatorFields.disabled = !operator;
  registrationFields.hidden = !register; registrationFields.disabled = !register;
  document.querySelector("#login-title").textContent = operator ? "平台操作者控制台" : register ? "注册独立帐号" : "登录管理控制台";
  document.querySelector("#login-submit").textContent = operator ? "进入控制台" : register ? "注册并进入" : "登录";
  document.querySelector("#register-toggle").hidden = operator;
  document.querySelector("#register-toggle").textContent = register ? "已有帐号？登录" : "有邀请码？注册帐号";
  document.querySelector("#operator-toggle").textContent = operator ? "返回帐号登录" : "使用操作者令牌";
  const password = document.querySelector("#login-password"); password.minLength = register ? 10 : 1; password.autocomplete = register ? "new-password" : "current-password";
  showLogin(); if (operator) loginInput.value = readStoredToken();
}
function renderIdentity() {
  document.querySelector("#current-user").textContent = state.operator ? "平台操作者" : state.user ? state.user.displayName || state.user.username : "";
  document.querySelector('[data-view="accounts"]').hidden = !state.operator;
  document.querySelector('[data-view="provisions"]').hidden = !state.operator;
}
function clearSession() {
  state.generation += 1;
  clearTimeout(state.pollTimer); clearTimeout(toastTimer);
  state.token = ""; state.operator = false; state.user = null; state.view = "overview";
  state.stale = false; state.busy = false; state.pollDelay = 5000; state.pollTimer = null;
  ["agents", "channels", "discovered", "installations", "workspaces", "announcements", "announcementTargets"].forEach(function(key) { state[key] = []; });
  ["overview", "scopedTasks", "taskDetail", "knowledge", "settings", "integrations", "models", "knowloomStatus", "knowloomKbs", "qcaCatalog", "provisions"].forEach(function(key) { state[key] = null; });
  ["selectedAnnouncementAgent", "selectedKnowledgeInstallation", "selectedTaskInstallation", "modelsError", "integrationsError", "knowloomError", "qcaCatalogError", "provisionsError"].forEach(function(key) { state[key] = ""; });
  state.agentSkillCatalog = {};
  state.routines = []; state.routinesLoaded = false; state.routinesError = ""; state.routineShowDeleted = false; state.routineLatest = {}; state.routineDestinations = {}; state.routineLoadEpoch += 1;
  state.robots = []; state.robotsLoaded = false; state.robotsError = ""; state.robotBindings = []; state.robotImpact = null; state.selectedRobotAgent = ""; state.robotPanelEpoch = -1;
  state.aggregateTasks = { total: 0, states: {} };
  accountState.users = null; accountState.invitations = []; accountState.error = "";
  closeDialog(); dialogTitle.textContent = ""; dialogKicker.textContent = "";
  content.replaceChildren(); toast.textContent = ""; toast.hidden = true; liveRegion.textContent = "";
  crumbLabel.textContent = labels.overview; connectionState.querySelector("span").textContent = "未登录";
  loginForm.reset(); document.querySelector("#login-password").value = ""; loginInput.value = "";
  document.body.classList.remove("menu-open"); document.querySelector(".menu-button").setAttribute("aria-expanded", "false");
  shell.inert = true; authBusy(false); renderIdentity();
}
function abandonSession(message) { storeToken(""); clearSession(); showLogin(message); }
const accountState = { users: null, invitations: [], error: "" };
function accountApi(path, options) {
  if (!state.operator) throw new ApiError(403, "operator_required", "此操作仅供平台操作者使用");
  return api(path, options);
}
function authenticationBody(values, mode) {
  const body = { username: String(values.get("username") || "").trim(), password: String(values.get("password") || "") };
  if (mode === "register") {
    body.invitationCode = String(values.get("invitationCode") || "").trim();
    const displayName = String(values.get("displayName") || "").trim(); if (displayName) body.displayName = displayName;
  }
  return body;
}
async function refreshAccounts() {
  const generation = state.generation;
  if (!state.operator) return;
  try {
    const values = await Promise.all([accountApi("/users"), accountApi("/invitations")]);
    guard(generation);
    accountState.users = values[0]; accountState.invitations = values[1]; accountState.error = "";
    if (state.view === "accounts") { setConnection(true, "本地连接正常"); render(); }
  } catch (error) {
    guard(generation);
    if (error.name === "AbortError" || authRejected(error)) throw error;
    accountState.error = error.message || "帐号列表读取失败";
    if (state.view === "accounts") { setConnection(false, "帐号数据未更新"); render(); }
  }
}
function renderAccounts() {
  const intro = '<header class="page-head account-head"><div><p class="eyebrow">ACCESS / 10</p><h1>帐号与邀请</h1><p class="page-intro">管理个人空间的访问权限。每个帐号拥有完整的独立控制台，自行管理模型凭据与全部资源。</p></div><div class="head-actions"><button type="button" class="quiet-button" data-action="refresh">刷新列表</button><button type="button" class="primary-button" data-action="invitation-create" data-mutation>创建邀请码</button></div></header>';
  if (accountState.users === null) return intro + (accountState.error ? '<div class="error-banner" role="alert">' + esc(accountState.error) + '</div>' : '<p role="status">正在读取帐号与邀请…</p>');
  const users = accountState.users.map(function(user) {
    return '<article class="object-card ' + (user.enabled ? 'is-active' : 'is-disabled') + '"><div class="object-title"><h3>' + esc(user.displayName || user.username) + '</h3><p>' + esc(user.username) + '</p><p class="mono">' + esc(user.userId) + '</p></div><div class="object-meta">' + pill(user.enabled ? "active" : "disabled") + '</div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="account-reset" data-id="' + esc(user.userId) + '" data-mutation>重置密码</button><button type="button" class="' + (user.enabled ? 'danger-button' : 'quiet-button') + ' small-button" data-action="account-toggle" data-id="' + esc(user.userId) + '" data-mutation>' + (user.enabled ? '停用' : '启用') + '</button></div></article>';
  }).join("");
  const invitations = accountState.invitations.map(function(invitation) {
    const expired = invitation.expiresAt <= Date.now(), full = invitation.uses >= invitation.maxUses;
    const label = invitation.revoked ? "已撤销" : expired ? "已过期" : full ? "已用尽" : "可使用";
    return '<article class="object-card"><div class="object-title"><h3>' + esc(label) + '</h3><p class="mono">' + esc(invitation.invitationId) + '</p></div><div class="object-meta"><p>已使用 ' + esc(invitation.uses) + ' / ' + esc(invitation.maxUses) + '</p><p>到期：' + esc(when(invitation.expiresAt)) + '</p></div><div class="card-actions">' + (!invitation.revoked ? '<button type="button" class="danger-button small-button" data-action="invitation-revoke" data-id="' + esc(invitation.invitationId) + '" data-mutation>撤销</button>' : '') + '</div></article>';
  }).join("");
  return intro + (accountState.error ? '<div class="error-banner" role="alert">' + esc(accountState.error) + '</div>' : '') + '<div class="section-label"><h2>帐号</h2><span>' + accountState.users.length + ' 个</span></div><div class="object-list">' + (users || '<p>尚无帐号。创建邀请码，让用户在管理控制台注册。</p>') + '</div><div class="section-label"><h2>邀请记录</h2><span>不保存可读取的邀请码</span></div><div class="object-list">' + (invitations || '<p>尚无邀请记录。</p>') + '</div>';
}
async function openAccountForm(kind, userId) {
  if (!state.operator) return;
  let title = "创建邀请码", fields = "";
  if (kind === "invitation-create") {
    const expiry = new Date(Date.now() + 7 * 86400000);
    const localExpiry = new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    fields = field("maxUses", "可使用次数", 1, { type: "number", min: 1 }) + field("expiresAt", "到期时间（本地时间）", localExpiry, { type: "datetime-local" }) + '<p class="form-note">邀请码仅显示一次。创建后请复制，通过可信渠道交给受邀用户。</p>';
  } else {
    const user = (accountState.users || []).find(function(item) { return item.userId === userId; });
    if (!user) throw new Error("帐号已不存在，请刷新列表");
    fields = '<input type="hidden" name="userId" value="' + esc(userId) + '"><p class="form-note">帐号：' + esc(user.username) + '</p>';
    if (kind === "account-reset") {
      title = "重置帐号密码";
      fields += '<label class="field is-wide"><span>新密码（至少 10 个字符）</span><input type="password" name="password" required minlength="10" autocomplete="new-password"></label><p class="form-note">保存后原登录会话将失效。请通过可信渠道告知用户新密码。</p>';
    }
  }
  dialogKicker.textContent = "帐号与邀请"; dialogTitle.textContent = title;
  dialogBody.innerHTML = formShell(kind, fields, null);
  if (!dialog.open) dialog.showModal();
}
async function submitAccountForm(form) {
  guard(Number(form.dataset.generation));
  const generation = state.generation;
  if (!state.operator || state.busy || state.stale) return;
  const values = new FormData(form), kind = form.dataset.kind;
  let path = "", body = {};
  if (kind === "invitation-create") {
    body = { maxUses: Number(values.get("maxUses")), expiresAt: new Date(String(values.get("expiresAt"))).getTime() };
    if (!Number.isSafeInteger(body.maxUses) || body.maxUses < 1 || !Number.isFinite(body.expiresAt) || body.expiresAt <= Date.now()) throw new Error("请填写正整数使用次数和未来的到期时间");
    path = "/invitations";
  } else if (kind === "account-reset") {
    body = { password: String(values.get("password") || "") };
    if (body.password.length < 10) throw new Error("密码至少需要 10 个字符");
    if (!window.confirm("确认重置此帐号密码并使其现有会话失效？")) return;
    path = "/users/" + encodeURIComponent(values.get("userId")) + "/reset-password";
  }
  setBusy(true);
  try {
    const result = await accountApi(path, { method: "POST", body: body });
    guard(generation);
    if (kind === "invitation-create") {
      openResultDialog("帐号与邀请", "邀请码仅显示一次", '<p>请现在复制并妥善交给受邀用户。关闭后无法再次查看。</p><label class="field"><span>邀请码</span><input id="invitation-code" readonly value="' + esc(result.code) + '" autocomplete="off" spellcheck="false"></label><div><button type="button" class="primary-button" data-action="copy-invitation">复制邀请码</button></div>');
    } else { closeDialog(); notify("密码已重置，原会话已失效", false); }
    await refreshAccounts();
  } finally {
    const password = form.querySelector('input[name="password"]'); if (password) password.value = "";
    if (generation === state.generation) setBusy(false);
  }
}
async function accountAction(action, element) {
  const generation = state.generation;
  if (!state.operator) return;
  if (action === "copy-invitation") {
    const input = document.querySelector("#invitation-code");
    if (!input) return;
    try { await navigator.clipboard.writeText(input.value); guard(generation); notify("邀请码已复制", false); }
    catch (error) { guard(generation); input.focus(); input.select(); notify("请手动复制选中的邀请码", false); }
    return;
  }
  if (state.busy || state.stale) return;
  if (["invitation-create", "account-reset"].includes(action)) return openAccountForm(action, element.dataset.id);
  let path = "";
  if (action === "account-toggle") {
    const user = (accountState.users || []).find(function(item) { return item.userId === element.dataset.id; });
    if (!user || !window.confirm((user.enabled ? "停用帐号并使其会话失效：" : "启用帐号：") + user.username + "？")) return;
    path = "/users/" + encodeURIComponent(user.userId) + (user.enabled ? "/disable" : "/enable");
  } else if (action === "invitation-revoke") {
    if (!window.confirm("撤销此邀请码？此操作不会删除已注册帐号。")) return;
    path = "/invitations/" + encodeURIComponent(element.dataset.id) + "/revoke";
  }
  if (!path) return;
  setBusy(true);
  try { await accountApi(path, { method: "POST", body: {} }); guard(generation); await refreshAccounts(); guard(generation); notify("访问权限已更新", false); }
  finally { if (generation === state.generation) setBusy(false); }
}
function renderOverview() {
  const value = state.overview; const next = nextActions[value.nextAction] || nextActions.review_health; const openTasks = Object.keys(value.tasks.states).filter(function(key) { return key !== "completed" && key !== "cancelled"; }).reduce(function(total, key) { return total + value.tasks.states[key]; }, 0);
  return head("OPERATIONS LOOM / 01", "今天的", "运行脉络", "从 Agent 到会话实例，再到独立知识和编程任务。所有数据留在这台机器。", '<button type="button" class="quiet-button" data-action="refresh">刷新状态</button>') +
    '<section class="metric-weave" aria-label="运行摘要"><article class="metric"><label>可复用 Agents</label><strong>' + value.agents.enabled + '</strong><small>共 ' + value.agents.total + ' 个定义</small></article><article class="metric ' + (value.channels.needsAttention ? "is-alert" : "is-good") + '"><label>渠道连接</label><strong>' + value.channels.ready + '</strong><small>' + value.channels.needsAttention + ' 个需处理</small></article><article class="metric"><label>活跃会话实例</label><strong>' + value.installations.active + '</strong><small>共 ' + value.installations.total + ' 个隔离空间</small></article><article class="metric ' + (value.notificationFailures ? "is-alert" : "") + '"><label>进行中任务</label><strong>' + openTasks + '</strong><small>' + value.notificationFailures + ' 个提醒失败</small></article></section>' +
    '<section class="next-step"><div><p class="eyebrow">建议下一步</p><h2>' + esc(next[0]) + '</h2><p>' + esc(next[1]) + '</p></div><button type="button" class="secondary-button" data-view="' + esc(next[2]) + '">前往处理 →</button></section><div class="section-label"><h2>对象关系</h2><span>一个 Agent 可服务多个独立会话</span></div><div class="thread-map"><div class="thread-node"><strong>可复用 Agent</strong><span>行为 · 模型 · 能力 · 限制</span></div><div class="thread-node"><strong>渠道连接</strong><span>钉钉 Stream · 飞书长连接 · 本地工作台</span></div><div class="thread-node"><strong>会话实例</strong><span>每个群或单聊一份隔离空间</span></div><div class="thread-node"><strong>知识与任务</strong><span>只在所属会话内可见</span></div></div>';
}
function renderAgents() {
  const actions = '<button type="button" class="primary-button" data-action="agent-create" data-mutation>创建 Agent</button>';
  const body = state.agents.length ? '<div class="object-list">' + state.agents.map(function(agent) { const limits = Object.entries(agent.limits || {}).filter(function(pair) { return pair[1] != null; }).length; const kbs = agentKbIds(agent); return '<article class="object-card ' + (agent.enabled ? "is-active" : "is-disabled") + '"><div class="object-title"><h3>' + esc(agent.displayName) + '</h3><p class="mono">' + esc(agent.kind === "qca" ? agent.qcaAgentId : agent.modelId) + '</p><div class="chip-row">' + agent.capabilityPacks.map(chip).join("") + (agent.kind === "qca" ? '<span class="chip is-coding">远端 QCA</span>' : "") + (kbs.length ? '<span class="chip is-coding">知识库联查</span>' : "") + '</div></div><div class="object-meta"><p>' + pill(agent.enabled ? "active" : "disabled") + '</p><p>知识库：' + esc(agentKbLabel(agent)) + '</p>' + (agent.capabilityPacks.includes("coding") ? '<p>编程任务：' + (agent.codingExecutionMode === "foreground" ? "当前会话执行" : "后台执行") + '</p>' : "") + '<p>聊天入口：' + esc(({ off: '不公开（仅自己）', registered: '已注册用户（需 Token）', public: '完全公开（无需 Token）' })[agent.pzoneAccess || 'off']) + '</p><p>修订 ' + agent.revision + ' · ' + (limits ? limits + ' 项运行限制' : '使用默认运行限制') + '</p><p>' + esc(agent.instructions.slice(0, 110)) + (agent.instructions.length > 110 ? "…" : "") + '</p></div><div class="card-actions">' + (agent.kind === "qca" ? '<button type="button" class="quiet-button small-button" disabled title="QCA 远程 Agent 不支持群机器人推送">推送目标（QCA 不支持）</button>' : '<button type="button" class="quiet-button small-button" data-action="agent-robots" data-id="' + esc(agent.agentId) + '">推送目标</button>') + '<button type="button" class="quiet-button small-button" data-action="agent-edit" data-id="' + esc(agent.agentId) + '" data-mutation>编辑</button><button type="button" class="quiet-button small-button" data-action="agent-toggle" data-id="' + esc(agent.agentId) + '" data-mutation>' + (agent.enabled ? "停用" : "启用") + '</button></div></article>'; }).join("") + '</div>' : empty("还没有 Agent", "先创建一个可复用 Agent。它是能力与行为模板，并不是某个群的实例。", "agent-create", "创建第一个 Agent");
  return head("REUSABLE DEFINITIONS / 02", "可复用", "Agents", "同一个 Agent 定义可以绑定给很多群或单聊；每个会话的知识和任务仍然互不可见。", actions) + body;
}
function renderChannels() {
  const actions = '<button type="button" class="primary-button" data-action="channel-create" data-mutation>接入渠道</button>';
  const channelList = state.channels.length ? '<div class="object-list">' + state.channels.map(function(channel) { const defaultAgent = byAgent(channel.defaultAgentId); return '<article class="object-card is-' + esc(channel.healthStale ? "stale" : channel.healthState) + '"><div class="object-title"><h3>' + esc(channel.displayName) + '</h3><p>' + vendorLabel(channel.provider) + (channel.provider === "pzone" ? ' · 网关 ' + esc(channel.clientId) : ' · Client ID ' + esc(shortId(channel.clientId))) + '</p><div class="chip-row">' + pill(channel.healthStale ? "stale" : channel.healthState) + '<span class="chip">凭据版本 ' + channel.secretGeneration + '</span></div></div><div class="object-meta"><p>默认 Agent：' + esc(defaultAgent ? defaultAgent.displayName : "未设置") + '</p><p>' + (channel.provider === "pzone" ? 'Bot Handle' : 'Robot Code') + '：<span class="mono">' + esc(channel.robotCode) + '</span></p><p>' + (channel.provider === "pzone" ? '内置流式回复 · 无需卡片模板' : '问答卡片：' + ((channel.streamingCardTemplateId || "").trim() ? "已配置" : (channel.provider === "dingtalk" ? "内置默认" : "未配置")) + ' · 代码卡片：' + ((channel.codingCardTemplateId || "").trim() ? "已配置" : (channel.provider === "dingtalk" ? ((channel.streamingCardTemplateId || "").trim() ? "沿用问答卡片" : "内置默认") : "沿用问答卡片"))) + '</p><p>收到反馈：' + (channel.reactionEmoji ? esc(channel.reactionEmoji) + " 处理中" : "不使用") + '</p><p class="mono">连接 ' + esc(shortId(channel.connectionId)) + ' · 修订 ' + channel.revision + '</p></div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="channel-configure" data-id="' + esc(channel.connectionId) + '" data-mutation>设置</button><button type="button" class="quiet-button small-button" data-action="channel-default-agent" data-id="' + esc(channel.connectionId) + '" data-mutation>默认 Agent</button><button type="button" class="secondary-button small-button" data-action="channel-smoke" data-id="' + esc(channel.connectionId) + '" data-mutation>冒烟测试</button><button type="button" class="quiet-button small-button" data-action="channel-toggle" data-id="' + esc(channel.connectionId) + '" data-mutation>' + (channel.enabled ? "停用" : "启用") + '</button></div></article>'; }).join("") + '</div>' : empty("还没有渠道", "一个渠道连接可以接收多个群聊和单聊，再分别建立隔离实例。", "channel-create", "接入渠道");
  const discovered = state.discovered.length ? '<div class="object-list">' + state.discovered.map(function(item) { const installed = installationFor(item); const channel = byChannel(item.connectionId); return '<article class="object-card ' + (installed ? "is-active" : "") + '"><div class="object-title"><h3>' + esc(item.displayName || (vendorLabel(channel && channel.provider) + (item.conversationKind === "direct" ? "单聊" : "群聊"))) + '</h3><div class="chip-row"><span class="chip">' + (item.conversationKind === "direct" ? "单聊" : item.conversationKind === "group" ? "群聊" : "会话") + '</span>' + (installed ? pill(installed.state) : '<span class="chip">待绑定</span>') + '</div></div><div class="object-meta"><p>来自 ' + esc(channel ? channel.displayName : shortId(item.connectionId)) + '</p><p>最近发现 ' + esc(when(item.lastSeenAt)) + '</p><p class="mono">' + esc(shortId(item.conversationId)) + '</p></div><div class="card-actions">' + (installed ? '<button type="button" class="quiet-button small-button" data-view="installations">查看实例</button>' : '<button type="button" class="secondary-button small-button" data-action="bind-open" data-connection="' + esc(item.connectionId) + '" data-conversation="' + esc(item.conversationId) + '" data-mutation>绑定 Agent</button>') + '</div></article>'; }).join("") + '</div>' : empty("还没有发现会话", "接入后启动或重启 voxloom serve。钉钉或飞书里给机器人发消息后，再在这里绑定 Agent。PZone 请先在渠道上设置默认 Agent，之后 @bot 会自动绑定。", "", "");
  return head("CHANNELS & DISCOVERY / 03", "渠道与", "会话", "渠道负责接收消息；会话被发现后，才绑定成拥有独立知识和任务空间的实例。", actions) + '<div class="section-label"><h2>渠道连接</h2><span>' + state.channels.length + ' 个</span></div>' + channelList + '<div class="section-label"><h2>已发现会话</h2><span>' + state.discovered.length + ' 个</span></div>' + discovered;
}
function renderInstallations() {
  const body = state.installations.length ? '<div class="split-layout"><div class="object-list">' + state.installations.map(function(item) { const agent = byAgent(item.agentId); const channel = byChannel(item.connectionId); const found = conversation(item.connectionId, item.conversationId); const workspace = byWorkspace(item.codingWorkspaceId); return '<article class="object-card is-' + esc(item.state) + '"><div class="object-title"><h3>' + esc(found ? found.displayName : "会话 " + shortId(item.conversationId)) + '</h3><p>' + esc(channel ? channel.displayName : "钉钉") + ' · ' + esc(agent ? agent.displayName : "Agent 不可用") + '</p><div class="chip-row">' + pill(item.state) + '<span class="chip">' + (item.agentRevisionPolicy === "follow_latest" ? "跟随最新版" : "固定修订 " + item.pinnedAgentRevision) + '</span>' + (agentKbIds(agent).length ? '<span class="chip is-coding">知识库联查</span>' : "") + (workspace ? '<span class="chip is-coding">编程空间</span>' : "") + '</div></div><div class="object-meta"><p>知识空间：独立</p><p>知识库：' + (agentKbIds(agent).length ? esc(agentKbLabel(agent)) + '（随 Agent）' : '不联查') + '</p><p>编程空间：' + esc(installationRepositoryLabel(item)) + '</p><p class="mono">实例 ' + esc(shortId(item.installationId)) + ' · 修订 ' + item.revision + '</p></div><div class="card-actions"><label class="chip-toggle"><input type="checkbox" data-action="installation-reply-mode" data-id="' + esc(item.installationId) + '" ' + (item.replyMode === "adaptive" ? "checked" : "") + ' data-mutation>自适应回复</label><label class="chip-toggle"><input type="checkbox" data-action="installation-web-access" data-id="' + esc(item.installationId) + '" ' + (item.webAccessEnabled ? "checked" : "") + ' data-mutation>网页搜索</label><button type="button" class="quiet-button small-button" data-action="dream-journal" data-id="' + esc(item.installationId) + '">自省日志</button><button type="button" class="quiet-button small-button" data-action="installation-rebind" data-id="' + esc(item.installationId) + '" data-mutation>更换绑定</button>' + (item.state === "active" ? '<button type="button" class="quiet-button small-button" data-action="installation-command" data-command="pause" data-id="' + esc(item.installationId) + '" data-mutation>暂停</button>' : item.state === "paused" ? '<button type="button" class="secondary-button small-button" data-action="installation-command" data-command="resume" data-id="' + esc(item.installationId) + '" data-mutation>恢复</button>' : "") + (item.state !== "unbound_retained" ? '<button type="button" class="danger-button small-button" data-action="installation-command" data-command="unbind" data-id="' + esc(item.installationId) + '" data-confirm="解绑后保留历史，但不再接收新消息。确定继续吗？" data-mutation>解绑并保留</button>' : "") + '</div></article>'; }).join("") + '</div><aside class="context-panel"><p class="eyebrow">ISOLATION BOUNDARY</p><h2>每个会话，一间独立工作室</h2><p>Agent 定义可以重复使用，但实例的对话、动态知识、静态知识和任务记录不会跨群共享。</p><div class="isolation-note"><strong>隔离承诺</strong><br>一个群里沉淀的知识，不会被另一个群检索到。</div></aside></div>' : empty("还没有会话实例", "先在渠道页面发现一个群或单聊，再把它绑定给可复用 Agent。", "", "");
  return head("CONVERSATION INSTALLATIONS / 04", "会话", "实例", "实例才是真正在群或单聊中运行的对象。更换 Agent 不会合并或删除原有独立知识。", '<button type="button" class="quiet-button" data-view="channels">查看已发现会话</button>') + body;
}
function installationOptions(selected) { return state.installations.map(function(item) { const found = conversation(item.connectionId, item.conversationId); return '<option value="' + esc(item.installationId) + '" ' + (item.installationId === selected ? "selected" : "") + '>' + esc(found ? found.displayName : shortId(item.conversationId)) + '</option>'; }).join(""); }
function renderKnowledge() {
  const selector = state.installations.length ? '<div class="toolbar"><label>查看哪个会话实例<select id="knowledge-installation">' + installationOptions(state.selectedKnowledgeInstallation) + '</select></label><button type="button" class="primary-button" data-action="knowledge-import" data-mutation>导入静态知识</button></div>' : "";
  if (!state.installations.length) return head("PRIVATE KNOWLEDGE / 05", "会话专属", "知识", "静态发布和群聊中逐步确认的知识，都只属于一个会话实例。", "") + empty("还没有可用实例", "绑定会话后，才可以向它的独立空间导入知识。", "", "") + renderKnowloomCatalog();
  const knowledge = state.knowledge || { staticBundles: [], dynamicCandidates: [] };
  const bundles = knowledge.staticBundles.length ? '<div class="object-list">' + knowledge.staticBundles.map(function(bundle) { return '<article class="object-card ' + (bundle.active ? "is-active" : "is-disabled") + '"><div class="object-title"><h3>' + esc(bundle.label) + '</h3><p>静态发布 · ' + bundle.segmentCount + ' 个知识片段</p><div class="chip-row">' + pill(bundle.status) + '<span class="chip">修订 ' + bundle.revision + '</span></div></div><div class="object-meta"><p>Build ' + esc(shortId(bundle.buildId)) + '</p><p>导入于 ' + esc(when(bundle.importedAt)) + '</p><p class="mono">' + esc(shortId(bundle.releaseDigest)) + '</p></div><div class="card-actions">' + (bundle.active ? '<button type="button" class="danger-button small-button" data-action="bundle-disable" data-id="' + esc(bundle.bundleId) + '" data-revision="' + bundle.revision + '" data-confirm="停用后，新问题不会再使用这份知识。确定继续吗？" data-mutation>停用</button>' : "") + '</div></article>'; }).join("") + '</div>' : empty("没有静态知识", "从 KnowLoom 的只读发布目录导入。原始发布不会被 VoxLoom 修改。", "knowledge-import", "导入知识");
  const candidates = knowledge.dynamicCandidates.length ? '<div class="object-list">' + knowledge.dynamicCandidates.map(function(item) { const sourceCount = Array.isArray(item.sourceMessageIds) ? item.sourceMessageIds.length : 0; return '<article class="object-card is-' + esc(item.status) + '"><div class="object-title"><h3>' + esc(item.title) + '</h3><p>' + esc(item.content.slice(0, 140)) + (item.content.length > 140 ? "…" : "") + '</p><div class="chip-row">' + pill(item.status) + '<span class="chip">' + esc(knowledgeKindLabel(item.kind)) + '</span><span class="chip">修订 ' + item.revision + '</span></div></div><div class="object-meta"><p>积累于 ' + esc(when(item.createdAt)) + '</p><p>来源消息 ' + sourceCount + ' 条</p><p class="mono">分析运行 ' + esc(shortId(item.sourceRuntimeRunId)) + '</p></div><div class="card-actions">' + (item.status === "pending" ? '<button type="button" class="quiet-button small-button" data-action="candidate-edit" data-id="' + esc(item.candidateId) + '" data-mutation>修改</button><button type="button" class="secondary-button small-button" data-action="candidate-command" data-command="confirm" data-id="' + esc(item.candidateId) + '" data-revision="' + item.revision + '" data-mutation>确认生效</button><button type="button" class="danger-button small-button" data-action="candidate-command" data-command="reject" data-id="' + esc(item.candidateId) + '" data-revision="' + item.revision + '" data-confirm="确定暂不采用这条积累吗？" data-mutation>暂不采用</button>' : "") + '</div></article>'; }).join("") + '</div>' : empty("还没有动态积累", "VoxLoom 会从收到的群聊中识别解决方案、决定、建议和问题线索；先生成待确认候选，不会静默生效。", "", "");
  return head("PRIVATE KNOWLEDGE / 05", "会话专属", "知识", "静态知识由你导入；动态知识来自有界对话窗口，并可确认、修改或暂不采用。", "") + selector + '<div class="section-label"><h2>静态知识发布</h2><span>' + knowledge.staticBundles.length + ' 份</span></div>' + bundles + '<div class="section-label"><h2>动态积累</h2><span>' + knowledge.dynamicCandidates.length + ' 条</span></div>' + candidates + renderKnowloomCatalog();
}
function renderKnowloomCatalog() {
  const inst = byInstallation(state.selectedKnowledgeInstallation);
  const instAgent = inst ? byAgent(inst.agentId) : null;
  const binding = agentKbIds(instAgent).length ? '<div class="toolbar"><label>当前实例经 Agent「' + esc(instAgent.displayName) + '」联查：<span class="mono">' + esc(agentKbIds(instAgent).join("、")) + '</span>（回答时实时检索；在 Agents 页编辑该 Agent 可更换）</label></div>' : "";
  const header = '<div class="section-label"><h2>KnowLoom 系统知识库</h2><span>MCP 目录</span></div>' + binding + '<div class="toolbar"><button type="button" class="quiet-button small-button" data-action="knowloom-refresh">刷新目录</button><button type="button" class="secondary-button small-button" data-action="knowloom-query-open">查询测试</button><label style="margin-left:auto">联查绑定在 Agent 编辑器里选择；MCP 地址在“配置”页维护</label></div>';
  if (state.knowloomError) return header + '<div class="error-banner" role="alert">' + esc(state.knowloomError) + ' · 确认 knowloom mcp serve 已启动，并在配置页核对地址。</div>';
  if (state.knowloomKbs === null) return header + '<p class="page-intro">尚未加载。点击“刷新目录”从 KnowLoom MCP 读取系统内已注册的知识库。</p>';
  if (!state.knowloomKbs.length) return header + empty("KnowLoom 目录为空", "先用 knowloom buildup 构建并注册知识库，再回到这里刷新。", "", "");
  return header + '<div class="object-list">' + state.knowloomKbs.map(function(kb) { const boundAgents = state.agents.filter(function(a) { return agentKbIds(a).indexOf(kb.kbId) !== -1; }); return '<article class="object-card ' + (kb.queryable ? "is-active" : "is-degraded") + '"><div class="object-title"><h3>' + esc(kb.name) + '</h3><p class="mono">' + esc(kb.kbId) + '</p><div class="chip-row">' + pill(kb.queryable ? "ready" : "degraded") + '<span class="chip">' + esc(kb.state) + '</span><span class="chip">' + kb.docs + ' 篇文档</span>' + (boundAgents.length ? '<span class="chip is-coding">联查：' + esc(boundAgents.map(function(a) { return a.displayName; }).join("、")) + '</span>' : "") + '</div></div><div class="object-meta"><p class="mono">' + esc(kb.path) + '</p><p>配方 ' + esc(kb.recipe || "默认") + '</p></div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="knowloom-query-open" data-kb="' + esc(kb.kbId) + '"' + (kb.queryable ? "" : " disabled") + '>查询测试</button><button type="button" class="secondary-button small-button" data-action="kb-import" data-kb="' + esc(kb.kbId) + '" data-name="' + esc(kb.name) + '" data-path="' + esc(kb.path) + '" data-mutation>导入副本（≤512MB）</button></div></article>'; }).join("") + '</div>';
}
function renderWorkspaces() {
  const actions = '<button type="button" class="primary-button" data-action="workspace-create" data-mutation>授权编程空间</button>';
  const body = state.workspaces.length ? '<div class="split-layout"><div class="object-list">' + state.workspaces.map(function(item) { return '<article class="object-card ' + (item.enabled ? "is-active" : "is-disabled") + '"><div class="object-title"><h3>' + esc(item.displayName) + '</h3><p>本机目录已授权给编程能力</p><div class="chip-row">' + pill(item.enabled ? "active" : "disabled") + '<span class="chip">修订 ' + item.revision + '</span></div></div><div class="object-meta"><p class="mono">' + esc(item.rootPath) + '</p><p>只有显式绑定到此空间的会话实例才能在其中编程。</p></div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="workspace-toggle" data-id="' + esc(item.codingWorkspaceId) + '" data-mutation>' + (item.enabled ? "停用" : "启用") + '</button></div></article>'; }).join("") + '</div><aside class="context-panel"><p class="eyebrow">CODING AUTHORITY</p><h2>目录由管理员预先授权</h2><p>群成员可以请求编程，但不能在消息里临时指定任意本机路径。工具和子代理能力跟随 Agent 的“编程”能力包。</p><div class="isolation-note">默认问答能力不会获得终端、文件修改或子代理工具。</div></aside></div>' : empty("还没有编程空间", "授权一个本机代码目录后，才能把它绑定给具备编程能力的 Agent 实例。", "workspace-create", "授权第一个空间");
  return head("CODING AUTHORITY / 06", "编程", "空间", "这里管理的是管理员授权的本机代码根目录，不是群成员可以自由填写的路径。", actions) + body;
}
function robotDeliveryUnknown(target) { return target.kind === "robot" && target.status === "dead_letter" && String(target.lastError || "").startsWith("outcome_unknown"); }
function announcementRetryConfirmation(target) { return robotDeliveryUnknown(target) ? "结果待核对：这条消息可能已送达，请先核对群消息；重试可能重复发送。确认仍要重新向“" + target.displayName + "”发送吗？" : "确认重新向“" + target.displayName + "”发送吗？"; }
function renderAnnouncements() {
  const activeAgents = facadeAgents();
  const selector = '<div class="toolbar"><label>以哪个 Agent 发布<select id="announcement-agent">' + choices(activeAgents.map(function(agent) { return { value: agent.agentId, label: agent.displayName }; }), state.selectedAnnouncementAgent, activeAgents.length ? "选择 Agent" : "没有可用 Agent") + '</select></label><button type="button" class="primary-button" data-action="announcement-create" data-mutation' + (state.selectedAnnouncementAgent && state.announcementTargets.length ? "" : " disabled") + '>创建广播草稿</button></div>';
  const values = state.selectedAnnouncementAgent ? state.announcements.filter(function(item) { return item.agentId === state.selectedAnnouncementAgent; }) : state.announcements;
  const list = values.length ? '<div class="object-list">' + values.map(function(item) {
    const unknownDelivery = (item.targets || []).some(robotDeliveryUnknown);
    const targets = (item.targets || []).map(function(target) { return '<span class="chip">' + esc(target.displayName) + ' · ' + esc(robotDeliveryUnknown(target) ? "结果待核对 · 可能已送达" : statusLabel(target.status)) + (target.kind === "robot" && target.lastError ? '<br>' + esc(robotDetail(target.lastError)) : '') + '</span>'; }).join("");
    return '<article class="object-card is-' + esc(item.status) + '"><div class="object-title"><h3>' + esc(item.body.split("\\n")[0].replace(/^#+\s*/u, "") || "主动消息") + '</h3><p>' + esc(item.body.slice(0, 180)) + (item.body.length > 180 ? "…" : "") + '</p><div class="chip-row">' + (unknownDelivery ? '<span class="state-pill">结果待核对</span>' : pill(item.status)) + '<span class="chip">' + item.deliveredCount + '/' + item.targetCount + ' 已送达</span></div></div><div class="object-meta"><p>Agent：' + esc(item.agentDisplayName) + ' · 修订 ' + item.agentRevision + '</p><p>创建于 ' + esc(when(item.createdAt)) + '</p><div class="chip-row">' + targets + '</div></div><div class="card-actions">' + (item.origin === "agent_request" ? '<p class="form-note">由发起人在原会话确认推送；控制台不能编辑或代为确认。</p>' : item.status === "draft" ? '<button type="button" class="quiet-button small-button" data-action="announcement-edit" data-id="' + esc(item.announcementId) + '" data-mutation>编辑预览</button><button type="button" class="primary-button small-button" data-action="announcement-confirm" data-id="' + esc(item.announcementId) + '" data-revision="' + item.revision + '" data-confirm="' + ((item.targets || []).some(function(target) { return target.kind === "robot"; }) ? '确认向所选目标发送这条消息吗？' : '确认向所选会话发送这条消息吗？') + '" data-mutation>确认发送</button>' : "") + (item.targets || []).filter(function(target) { return target.status === "dead_letter"; }).map(function(target) { return '<button type="button" class="danger-button small-button" data-action="announcement-retry" data-id="' + esc(item.announcementId) + '" data-target="' + esc(target.targetId) + '" data-confirm="' + esc(announcementRetryConfirmation(target)) + '" data-mutation>' + (robotDeliveryUnknown(target) ? '核对后重试' : '重试失败目标') + '</button>'; }).join("") + '</div></article>';
  }).join("") + '</div>' : empty("还没有广播", "选择 Agent 和会话或群机器人目标，让 Agent 先生成一份可编辑草稿。", "announcement-create", "创建第一份草稿");
  return head("PROACTIVE ANNOUNCEMENTS / 07", "主动", "广播", "Agent 先生成统一预览；只有你明确确认后，后台才会逐个目标投递并记录回执。", '<button type="button" class="quiet-button" data-action="refresh">刷新投递状态</button>') + selector + list;
}
function renderTasks() {
  const states = state.aggregateTasks.states || {}; const board = '<div class="status-board">' + ["queued","running","cancelling","completed","failed","cancelled"].map(function(key) { return '<div class="status-count"><strong>' + (states[key] || 0) + '</strong><span>' + esc(statusLabel(key)) + '</span></div>'; }).join("") + '</div>';
  if (!state.installations.length) return head("ATTRIBUTABLE WORK / 07", "编程", "任务", "任务会记住谁在什么会话里提出了什么要求，并在完成后单独提醒发起人。", "") + board + empty("还没有会话实例", "建立实例并绑定编程空间后，群成员发起的编程请求会出现在这里。", "", "");
  const selector = '<div class="toolbar"><label>查看哪个会话实例<select id="task-installation">' + installationOptions(state.selectedTaskInstallation) + '</select></label></div>'; const tasks = state.scopedTasks && state.scopedTasks.tasks ? state.scopedTasks.tasks : [];
  const list = tasks.length ? '<div class="object-list">' + tasks.map(function(task) { return '<article class="object-card is-' + esc(task.status) + '"><div class="object-title"><h3>任务 ' + esc(shortId(task.taskId)) + '</h3><div class="chip-row">' + pill(task.status) + '<span class="chip">尝试 ' + task.attemptCount + '</span></div></div><div class="object-meta"><p>集成：' + esc(statusLabel(task.integrationState)) + ' · 提醒：' + esc(statusLabel(task.notificationState)) + '</p><p>更新于 ' + esc(when(task.updatedAt)) + '</p><p class="mono">请求摘要 ' + esc(shortId(task.requestDigest)) + '</p></div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="task-detail" data-id="' + esc(task.taskId) + '">查看归属与进度</button></div></article>'; }).join("") + '</div>' : empty("这个实例还没有任务", "具备编程能力并绑定编程空间后，群成员的请求会持久化并在后台执行。", "", "");
  return head("ATTRIBUTABLE WORK / 07", "编程", "任务", "默认总览只显示数量；选择会话后显示安全摘要，点进任务才展示发起人与原始要求。", "") + board + selector + list;
}
function renderConfig() {
  const actions = '<button type="button" class="quiet-button" data-action="config-refresh">重新读取</button><button type="button" class="secondary-button" data-action="model-create" data-mutation>手动添加模型</button><button type="button" class="primary-button" data-action="provider-create" data-mutation>添加 Provider</button>';
  let body = "";
  if (state.modelsError) body += '<div class="error-banner" role="alert">' + esc(state.modelsError) + '</div>';
  const models = state.models || { providers: {}, catalog: {} };
  const providerIds = Object.keys(models.providers || {}).sort();
  const providerList = providerIds.length ? '<div class="object-list">' + providerIds.map(function(id) { const provider = models.providers[id] || {}; const credential = provider.credential_status || "not_configured"; const shared = provider.shared === true; return '<article class="object-card ' + (shared || credential === "available" ? "is-active" : credential === "missing" ? "is-degraded" : "") + '"><div class="object-title"><h3>' + esc(provider.label || id) + '</h3><p class="mono">' + esc(id) + '</p><div class="chip-row"><span class="chip">' + esc(provider.api_format || "openai") + '</span><span class="chip">' + (shared ? "平台共享" : credential === "available" ? "凭据已配置" : credential === "missing" ? "凭据缺失" : "未设置 API Key") + '</span></div></div><div class="object-meta">' + (shared ? '<p>平台共享 · 经平台代理转发；地址与凭据由平台管理，本帐号不可修改。</p>' : '<p class="mono">' + esc(provider.base_url || "默认地址") + '</p><p>模型发现会请求 /models；地址不提供模型列表时，用“添加模型”手动登记上游模型名。</p>') + '</div><div class="card-actions">' + (shared ? '' : '<button type="button" class="quiet-button small-button" data-action="provider-edit" data-id="' + esc(id) + '" data-mutation>编辑</button><button type="button" class="secondary-button small-button" data-action="model-create" data-provider="' + esc(id) + '" data-mutation>添加模型</button><button type="button" class="secondary-button small-button" data-action="provider-discover" data-id="' + esc(id) + '" data-mutation>发现模型</button><button type="button" class="quiet-button small-button" data-action="provider-import" data-id="' + esc(id) + '" data-mutation>导入模型</button><button type="button" class="danger-button small-button" data-action="provider-delete" data-id="' + esc(id) + '" data-confirm="删除 Provider 会一并移除它名下的模型和凭据。确定继续吗？" data-mutation>删除</button>') + '</div></article>'; }).join("") + '</div>' : empty("还没有模型 Provider", "先添加一个 Provider（API Key 可选，无需鉴权时留空），再发现并导入它的模型。Agent 只需要在下拉框里选择。", "provider-create", "添加 Provider");
  const modelIds = Object.keys(models.catalog || {}).sort();
  const modelList = modelIds.length ? '<div class="object-list">' + modelIds.map(function(id) { const model = models.catalog[id] || {}; const capabilities = Array.isArray(model.capabilities) ? model.capabilities : []; const shared = model.shared === true; return '<article class="object-card ' + (model.coding_ready ? "is-active" : "") + '"><div class="object-title"><h3>' + esc(model.label || model.model || id) + '</h3><p class="mono">' + esc(id) + '</p><div class="chip-row"><span class="chip">' + esc(model.provider || "") + '</span>' + (shared ? '<span class="chip">平台共享</span>' : "") + (model.coding_ready ? '<span class="chip is-coding">编程就绪</span>' : "") + capabilities.slice(0, 4).map(function(cap) { return '<span class="chip">' + esc(cap) + '</span>'; }).join("") + '</div></div><div class="object-meta"><p>上游模型 <span class="mono">' + esc(model.model || "") + '</span></p>' + (shared ? '<p>来自平台共享 Provider；只能测试，不能编辑或删除。</p>' : '') + '</div><div class="card-actions">' + (shared ? '' : '<button type="button" class="quiet-button small-button" data-action="model-edit" data-id="' + esc(id) + '" data-mutation>编辑</button>') + '<button type="button" class="secondary-button small-button" data-action="model-test" data-id="' + esc(id) + '" data-mutation>测试</button>' + (shared ? '' : '<button type="button" class="danger-button small-button" data-action="model-delete" data-id="' + esc(id) + '" data-confirm="确定从目录中删除这个模型吗？" data-mutation>删除</button>') + '</div></article>'; }).join("") + '</div>' : empty("模型目录为空", "通过 Provider 的“发现模型 → 导入模型”填充目录，或手动添加一个模型。", "model-create", "手动添加模型");
  const knowloom = state.knowloomStatus; const settings = state.settings || {};
  const knowloomCard = '<div class="object-list"><article class="object-card ' + (knowloom && knowloom.reachable ? "is-active" : "is-degraded") + '"><div class="object-title"><h3>KnowLoom MCP</h3><p class="mono">' + esc((knowloom && knowloom.endpoint) || settings.knowloomMcpUrl || "帐号知识服务") + '</p><div class="chip-row">' + pill(knowloom && knowloom.reachable ? "ready" : "degraded") + (knowloom && knowloom.reachable ? '<span class="chip">' + esc(knowloom.serverName + " " + knowloom.serverVersion) + '</span>' : "") + '</div></div><div class="object-meta"><p>' + (knowloom && knowloom.reachable ? "可用工具：" + esc((knowloom.tools || []).join("、")) : esc((knowloom && knowloom.detail) || "尚未检测")) + '</p><p>留空地址时使用帐号知识服务；也可配置自己的 MCP 地址。</p></div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="knowloom-endpoint" data-mutation>修改地址</button><button type="button" class="secondary-button small-button" data-action="config-refresh">测试连接</button></div></article></div>';
  const dispatchCard = '<div class="object-list"><article class="object-card is-active"><div class="object-title"><h3>群聊并发</h3><p>同时处理 ' + esc(settings.maxConcurrentInbox || 4) + ' 条消息</p></div><div class="object-meta"><p>多人同时 @ 时，已读表情和回复按这个上限并行；同一人的连续提问仍按顺序回答。修改后立即生效，不用重启。</p></div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="dispatch-concurrency" data-mutation>修改并发数</button></div></article></div>';
  body += '<div class="section-label"><h2>模型 Provider</h2><span>' + providerIds.length + ' 个</span></div>' + providerList + '<div class="section-label"><h2>模型目录</h2><span>' + modelIds.length + ' 个 · Agent 下拉框的来源</span></div>' + modelList + '<div class="section-label"><h2>KnowLoom 知识源</h2><span>MCP</span></div>' + knowloomCard + '<div class="section-label"><h2>调度</h2><span>Inbox</span></div>' + dispatchCard;
  if (!state.operator) {
    const integration = state.integrations || {};
    body += '<div class="section-label"><h2>集成凭据</h2><span>仅当前帐号</span></div>' + (state.integrationsError ? '<div class="error-banner" role="alert">' + esc(state.integrationsError) + '</div>' : '') + '<article class="object-card"><div class="object-title"><h3>QCA 与联网搜索</h3><p class="mono">' + esc(integration.qcaEndpoint || "尚未配置 QCA 地址") + '</p></div><div class="object-meta"><p>QCA Token：' + (integration.qcaTokenConfigured ? "已配置" : "未配置") + ' · Exa：' + (integration.exaApiKeyConfigured ? "已配置" : "未配置") + ' · Brave：' + (integration.braveApiKeyConfigured ? "已配置" : "未配置") + '</p><p>自行管理凭据，不继承平台密钥。保存后会重新连接个人后台服务，可能中断正在执行的任务。</p></div><div class="card-actions"><button type="button" class="quiet-button small-button" data-action="integrations" data-mutation>配置集成凭据</button></div></article>';
  }
  return head("RUNTIME CONFIGURATION / 08", "运行时", "配置", "在当前帐号内自行管理 Provider 凭据、模型目录和知识源；Agent 和渠道引用这些配置，不与其他帐号共享。", actions) + body;
}
function renderProvisions() {
  const actions = '<button type="button" class="quiet-button" data-action="provisions-refresh">重新读取</button><button type="button" class="secondary-button" data-action="provision-channel-create" data-mutation>添加渠道</button><button type="button" class="primary-button" data-action="provision-provider-create" data-mutation>添加 Provider</button>';
  const intro = "平台级 Provider 与钉钉渠道凭据；只有授权分享的模型会分发给账户租户，经平台代理转发，地址与 API Key 不下发。";
  if (state.provisionsError) return head("PLATFORM PROVISIONS / 11", "分发", "Provisioning", intro, actions) + '<div class="error-banner" role="alert">' + esc(state.provisionsError) + '</div>';
  if (!state.provisions) return head("PLATFORM PROVISIONS / 11", "分发", "Provisioning", intro, actions) + empty("正在读取 provisions", "稍等…", "", "");
  const provisions = state.provisions;
  const providerList = provisions.providers.length ? '<div class="object-list">' + provisions.providers.map(function(provider) { return '<article class="object-card ' + (provider.apiKeyConfigured ? "is-active" : "") + '"><div class="object-title"><h3>' + esc(provider.label) + '</h3><p class="mono">' + esc(provider.providerId) + '</p><div class="chip-row"><span class="chip">' + esc(provider.apiFormat) + '</span><span class="chip">' + (provider.apiKeyConfigured ? "API Key 已配置" : "未设置 API Key") + '</span><span class="chip">' + (provider.sharedModels.length ? "已授权分享 " + provider.sharedModels.length + " 个模型" : "未授权分享") + '</span></div></div><div class="object-meta"><p class="mono">' + esc(provider.baseUrl) + '</p><p>模型：' + esc(provider.models.join("、") || "空") + '</p><p>' + (provider.sharedModels.length ? "授权分享：" + esc(provider.sharedModels.join("、")) + "；账户租户经平台代理使用，看不到地址与密钥。" : "未授权分享；授权后账户租户才能看到并使用所选模型。") + '</p></div><div class="card-actions"><button type="button" class="secondary-button small-button" data-action="provision-share" data-id="' + esc(provider.providerId) + '" data-mutation>授权分享</button><button type="button" class="danger-button small-button" data-action="provision-provider-delete" data-id="' + esc(provider.providerId) + '" data-confirm="删除后账户侧同名 Provider 凭据也会移除。确定继续吗？" data-mutation>删除</button></div></article>'; }).join("") + '</div>' : empty("还没有 Provider provision", "添加 Provider（地址必填；API Key 可选，无需鉴权时留空）后，登记的模型默认分享给账户租户；可用“授权分享”调整或收回。", "provision-provider-create", "添加 Provider");
  const channelList = provisions.channels.length ? '<div class="object-list">' + provisions.channels.map(function(channel) { return '<article class="object-card ' + (channel.clientSecretConfigured ? "is-active" : "is-degraded") + '"><div class="object-title"><h3>' + esc(channel.displayName) + '</h3><p class="mono">' + esc(channel.key) + '</p><div class="chip-row"><span class="chip">' + (channel.clientSecretConfigured ? "Secret 已配置" : "Secret 缺失") + '</span></div></div><div class="object-meta"><p>Client ID <span class="mono">' + esc(channel.clientId) + '</span> · Robot Code <span class="mono">' + esc(channel.robotCode) + '</span></p></div><div class="card-actions"><button type="button" class="danger-button small-button" data-action="provision-channel-delete" data-id="' + esc(channel.key) + '" data-confirm="删除后账户侧同 key 渠道凭据也会移除。确定继续吗？" data-mutation>删除</button></div></article>'; }).join("") + '</div>' : empty("还没有渠道 provision", "在这里登记的钉钉渠道凭据会按同 key 分发到账户租户。", "provision-channel-create", "添加渠道");
  return head("PLATFORM PROVISIONS / 11", "分发", "Provisioning", intro + "修订 " + provisions.revision + "；列表只显示是否配置，不回显密钥。", actions) + '<div class="section-label"><h2>Provider provisions</h2><span>' + provisions.providers.length + ' 个</span></div>' + providerList + '<div class="section-label"><h2>渠道 provisions</h2><span>' + provisions.channels.length + ' 个</span></div>' + channelList;
}
function openResultDialog(kicker, title, html) { clearEditor(); dialogKicker.textContent = kicker; dialogTitle.textContent = title; dialogBody.innerHTML = '<div class="detail-sheet">' + html + '<div class="form-actions"><button type="button" class="quiet-button" data-action="close-dialog">关闭</button></div></div>'; if (!dialog.open) dialog.showModal(); }
function field(name, label, value, options) {
  options = options || {}; const wide = options.wide ? " is-wide" : ""; const required = options.required === false ? "" : " required"; const hint = options.hint ? '<small>' + esc(options.hint) + '</small>' : "";
  if (options.type === "textarea") return '<label class="field' + wide + '"><span>' + esc(label) + '</span><textarea name="' + esc(name) + '"' + required + ' maxlength="' + (options.max || 64000) + '">' + esc(value || "") + '</textarea>' + hint + '</label>';
  if (options.type === "select") return '<label class="field' + wide + '"><span>' + esc(label) + '</span><select name="' + esc(name) + '"' + required + '>' + options.choices + '</select>' + hint + '</label>';
  return '<label class="field' + wide + '"><span>' + esc(label) + '</span><input type="' + esc(options.type || "text") + '" name="' + esc(name) + '" value="' + esc(value || "") + '"' + required + (options.min ? ' min="' + options.min + '"' : "") + (options.max ? ' max="' + options.max + '"' : "") + (options.step !== undefined ? ' step="' + esc(options.step) + '"' : "") + (options.autocomplete ? ' autocomplete="' + esc(options.autocomplete) + '"' : "") + (options.placeholder ? ' placeholder="' + esc(options.placeholder) + '"' : "") + (options.pattern ? ' pattern="' + esc(options.pattern) + '"' : "") + (options.maxLength ? ' maxlength="' + options.maxLength + '"' : "") + '>' + hint + '</label>';
}
function choices(items, selected, placeholder) { return (placeholder ? '<option value="">' + esc(placeholder) + '</option>' : "") + items.map(function(item) { return '<option value="' + esc(item.value) + '" ' + (String(item.value) === String(selected == null ? "" : selected) ? "selected" : "") + '>' + esc(item.label) + '</option>'; }).join(""); }
function repositoryBindingFields(item) {
  const bindings = installationRepositories(item);
  const available = state.workspaces.filter(function(workspace) { return workspace.enabled || bindings.some(function(binding) { return binding.codingWorkspaceId === workspace.codingWorkspaceId; }); });
  if (!available.length) return '<div class="form-note is-wide">还没有编程空间。可以先保存会话，再在编程空间中授权代码目录。</div>';
  return '<div class="form-note is-wide"><strong>代码仓库</strong><br>选择本会话可使用的仓库及其权限上限；每项任务会明确选择所需仓库。</div>' + available.map(function(workspace) {
    const binding = bindings.find(function(value) { return value.codingWorkspaceId === workspace.codingWorkspaceId; });
    const selected = binding ? binding.accessMode : "off";
    return field("repository:" + workspace.codingWorkspaceId, workspace.displayName + (workspace.enabled ? "" : "（已停用）"), selected, { type: "select", choices: choices([{ value: "off", label: "不授权" }, { value: "read_only", label: "只读" }, { value: "controlled_write", label: "允许修改" }], selected) });
  }).join("") + field("defaultRepositoryId", "默认仓库", item.codingWorkspaceId || "", { type: "select", required: false, choices: choices(available.map(function(workspace) { return { value: workspace.codingWorkspaceId, label: workspace.displayName }; }), item.codingWorkspaceId, "单仓库时自动选择"), hint: "默认仓库决定初始工作位置，不会自动扩大任务范围。" });
}
function formShell(kind, fields, revision) { return '<form id="editor-form" data-kind="' + esc(kind) + '" data-generation="' + state.generation + '" data-revision="' + esc(revision || "") + '"><div class="form-grid">' + fields + '<div class="form-actions"><button type="button" class="quiet-button" data-action="close-dialog">取消</button><button type="submit" class="primary-button" data-mutation>保存设置</button></div></div></form>'; }
function modelIdField(current) {
  const catalog = (state.models && state.models.catalog) || {}; const ids = Object.keys(catalog).sort();
  if (!ids.length) return field("modelId", "模型 ID", current || "", { hint: "模型目录为空：先在“配置”页添加 Provider 并导入模型，或直接填写 Runtime 可识别的模型标识" });
  const items = ids.map(function(id) { const model = catalog[id] || {}; return { value: id, label: (model.label || model.model || id) + " · " + id }; });
  if (current && !ids.includes(current)) items.unshift({ value: current, label: current + "（不在目录中）" });
  return field("modelId", "模型", current || "", { type: "select", choices: choices(items, current, current ? "" : "请选择模型"), hint: "来源：配置页的模型目录" });
}
function thinkingEffortField(modelId, current) {
  const profiles = (state.models && state.models.reasoningProfiles) || {};
  const profile = profiles[modelId];
  const supported = profile && Array.isArray(profile.levels) && ["openai_reasoning_effort", "moonshot_reasoning_effort"].includes(profile.param_format);
  const levels = supported ? profile.levels.filter(function(level) { return ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(level); }) : [];
  if (!levels.length && !current) return "";
  const items = [{ value: "", label: "保持当前默认行为" }].concat(levels.map(function(level) { return { value: level, label: level }; }));
  if (current && !levels.includes(current)) items.push({ value: current, label: current + "（当前模型未提供可选档位）" });
  return field("thinkingEffort", "思考强度", current || "", { type: "select", required: false, choices: choices(items, current || ""), hint: "只对这个 Agent 生效；留空时直连聊天保持关闭思考，编程任务使用模型默认设置。" });
}
function knowloomKbField(current) {
  const selected = Array.isArray(current) ? current.filter(Boolean) : (current ? [current] : []);
  const kbs = state.knowloomKbs || [];
  if (!kbs.length) return field("knowloomKbs", "知识库（KnowLoom 联查，可多个）", selected.join(","), { required: false, hint: "KnowLoom 目录未加载或为空；可填多个 kb_id，用逗号分隔，留空则不联查" });
  const extras = selected.filter(function(id) { return !kbs.some(function(kb) { return kb.kbId === id; }); });
  const cards = kbs.concat(extras.map(function(id) { return { kbId: id, name: id + "（不在目录中）", docs: 0 }; })).map(function(kb) {
    const checked = selected.indexOf(kb.kbId) !== -1 ? " checked" : "";
    return '<label class="check-card"><input type="checkbox" name="knowloomKb" value="' + esc(kb.kbId) + '"' + checked + '><strong>' + esc(kb.name) + '</strong><small>' + esc(kb.kbId) + (kb.docs ? " · " + kb.docs + " 篇" : "") + '</small></label>';
  }).join("");
  return '<div class="field is-wide"><span class="fieldset-label">知识库（KnowLoom 联查）</span><div class="check-row">' + cards + '</div><small>可多选；回答时实时检索这些库。不选则不联查。绑定这个 Agent 的所有会话都用它们。</small></div>';
}
function codingExecutionModeField(current) {
  return field("codingExecutionMode", "编程任务执行方式", current || "background", { type: "select", choices: choices([{ value: "background", label: "后台执行（可继续聊天）" }, { value: "foreground", label: "当前会话执行（等待完成）" }], current || "background"), hint: "由模型判断是否属于编程任务；知识问答当场回答，需要读取或修改代码的任务按此方式执行。" });
}
function disclosureFields(item) {
  return '<div class="field is-wide"><span class="fieldset-label">路径披露</span><div class="check-row">'
    + '<label class="check-card"><input type="checkbox" name="discloseKnowledgeSources" ' + (item.discloseKnowledgeSources ? "checked" : "") + '><strong>允许引用知识出处</strong><small>回答里可以给出文档名与行号（如 guides/deploy.md:12）；机器路径、帐号目录、知识库标识与快照编号始终隐藏。</small></label>'
    + '<label class="check-card"><input type="checkbox" name="discloseCodePaths" ' + (item.discloseCodePaths ? "checked" : "") + '><strong>允许显示文档路径</strong><small>原样显示本轮引用的静态或联邦知识正文中的路径；Runtime、工具、工作区和动态记忆产生的路径仍隐藏。</small></label>'
    + '</div><small>两项默认关闭；路径是否显示由可信来源决定，不由代码块或行内代码格式决定。</small></div>';
}
function agentKindField(item) {
  const catalog = state.qcaCatalog;
  const agents = (catalog && catalog.agents) || [];
  const environments = (catalog && catalog.environments) || [];
  // A ready report only means the credential works; the plane may still list no
  // agent or no environment. Both identity selects are required, so enabling the
  // option on an empty catalog leaves only the placeholder and reportValidity
  // refuses the whole form. The report already names the gap in issues[0].
  const ready = Boolean(catalog && catalog.status === "ready") && agents.length > 0 && environments.length > 0;
  const accountSetupMissing = !state.operator && catalog && (catalog.endpointConfigured === false || catalog.tokenConfigured === false);
  const reason = ready
    ? "远端 Agent 在 Qoder Cloud Agents 上执行编码任务，不能接待会话。"
    : accountSetupMissing
      ? "请到“配置 → 集成凭据”设置此帐号的 QCA 地址与 Token，保存后个人后台会自动重连。"
    : (catalog && catalog.issues && catalog.issues.length
      ? catalog.issues[0]
      : (state.qcaCatalogError
        ? state.qcaCatalogError
        : (catalog
          ? "QCA 未配置：这个 console 进程没有读到 VOXLOOM_QCA_ENDPOINT，配置后需要重启 console。"
          : "正在读取 QCA 平台…")));
  return '<label class="field is-wide"><span>Agent 类型</span><select name="kind" id="agent-kind">'
    + '<option value="local"' + (item.kind === "qca" ? "" : " selected") + '>本地</option>'
    + '<option value="qca"' + (item.kind === "qca" ? " selected" : "") + (ready ? "" : " disabled") + '>远端（QCA）</option>'
    + '</select><small>' + esc(reason) + '</small></label>'
    + (ready ? "" : '<div class="form-note is-wide"><button type="button" class="quiet-button small-button" data-action="qca-catalog-refresh">重新拉取</button></div>');
}
function qcaIdentityFields(item) {
  const catalog = state.qcaCatalog || { agents: [], environments: [] };
  const registered = {};
  state.agents.forEach(function(agent) { if (agent.qcaAgentId) registered[agent.qcaAgentId] = agent.displayName; });
  const agentItems = (catalog.agents || []).map(function(remote) {
    const local = registered[remote.id];
    return { value: remote.id, label: remote.name + " (" + remote.id + ")" + (local ? " — 已注册为「" + local + "」" : "") };
  });
  const environmentItems = (catalog.environments || []).map(function(environment) {
    return { value: environment.id, label: environment.name + " (" + environment.id + ")" };
  });
  // A required <select> whose stored value matches no <option> cannot be
  // submitted at all, so without these two an agent or environment the platform
  // has since archived would make every Agent pointing at it uneditable: the
  // operator could not even rename it or turn it off. modelIdField and
  // knowloomKbField carry the same fallback for the same reason.
  if (item.qcaAgentId && !agentItems.some(function(choice) { return choice.value === item.qcaAgentId; })) agentItems.unshift({ value: item.qcaAgentId, label: item.qcaAgentId + "（不在目录中）" });
  if (item.qcaEnvironmentId && !environmentItems.some(function(choice) { return choice.value === item.qcaEnvironmentId; })) environmentItems.unshift({ value: item.qcaEnvironmentId, label: item.qcaEnvironmentId + "（不在目录中）" });
  return field("qcaAgentId", "远端 Agent", item.qcaAgentId || "", { type: "select", choices: choices(agentItems, item.qcaAgentId || "", "请选择远端 Agent"), hint: "版本在每次委派时按平台当时的值钉住，不保存在这条记录里。" })
    + field("qcaEnvironmentId", "远端环境", item.qcaEnvironmentId || "", { type: "select", choices: choices(environmentItems, item.qcaEnvironmentId || "", "请选择环境"), hint: "远端会话在这个环境里运行。" });
}
function selectedAgentSkills(form) {
  return Array.from(form.querySelectorAll('select[name="agentSkill"]')).filter(function(input) { return input.value; }).map(function(input) { return { name: input.dataset.skillName, digest: input.value }; });
}
function agentSkillFields(item) {
  if (!item.agentId) return '<div class="form-note is-wide">创建 Agent 后，可以为它安装并选择专属 Skill。</div>';
  const installed = ((state.agentSkillCatalog || {})[item.agentId] || []);
  const selected = item.skills || [];
  const names = Array.from(new Set(installed.map(function(skill) { return skill.name; }).concat(selected.map(function(skill) { return skill.name; })))).sort();
  const rows = names.map(function(name) {
    const current = installed.find(function(skill) { return skill.name === name; });
    const chosen = selected.find(function(skill) { return skill.name === name; });
    const versions = [{ value: "", label: "不启用" }];
    if (current) versions.push({ value: current.digest, label: "启用已安装版本" });
    if (chosen && (!current || current.digest !== chosen.digest)) versions.push({ value: chosen.digest, label: "保持已选版本" });
    return '<label class="field"><span>' + esc(name) + '</span><select name="agentSkill" data-skill-name="' + esc(name) + '">' + choices(versions, chosen ? chosen.digest : "") + '</select><small>' + esc(current ? current.description : "已保留的技能版本") + '</small></label>';
  }).join("");
  return '<div class="field is-wide"><span class="fieldset-label">专属 Skill</span><div class="form-grid">' + (rows || '<p>还没有安装 Skill。</p>') + '</div><small>只为这个 Agent 启用。固定修订和运行中的任务继续使用原版本；直连聊天暂不执行 Skill 工具。</small><details><summary>安装 Skill</summary>' + field("skillSource", "来源目录", "", { required: false, hint: state.operator ? "目录内需有 SKILL.md。安装完成后选择启用。" : "请选择本帐号项目目录内含 SKILL.md 的目录。" }) + '<label><input type="checkbox" name="skillForce"> 替换同名安装包</label><button type="button" class="quiet-button small-button" data-action="agent-skill-install" data-id="' + esc(item.agentId) + '" data-mutation>安装</button></details></div>';
}
function agentLocalFields(item) {
  return modelIdField(item.modelId || "")
    + thinkingEffortField(item.modelId || "", item.thinkingEffort || "")
    + knowloomKbField(agentKbIds(item))
    + agentSkillFields(item)
    + field("dreamTime", "梦境时刻", item.dreamTime || "", { required: false, hint: "每天 HH:mm（本机时区）自省聊天记录并沉淀知识；留空表示不做梦" })
    + '<div class="field is-wide"><span class="fieldset-label">能力</span><div class="check-row"><label class="check-card"><input type="checkbox" name="assistant" ' + (item.capabilityPacks.includes("assistant") ? "checked" : "") + '><strong>问答助手</strong><small>回答问题、使用会话知识；默认不带编程工具。</small></label><label class="check-card"><input type="checkbox" name="coding" ' + (item.capabilityPacks.includes("coding") ? "checked" : "") + '><strong>编程</strong><small>包含文件、终端、Git 和子代理能力。</small></label></div></div>'
    + codingExecutionModeField(item.codingExecutionMode || "background")
    + disclosureFields(item)
    + field("pzoneAccess", "聊天入口", item.pzoneAccess || "off", { type: "select", choices: choices([{ value: "off", label: "不公开（仅自己）" }, { value: "registered", label: "已注册用户（需 Token）" }, { value: "public", label: "完全公开（无需 Token）" }], item.pzoneAccess || "off"), hint: "不公开：仅 Agent 所有者登录或使用自己的用户 Token 可调用。已注册用户：任意有效用户 Token 或登录会话可调用。完全公开：任何人无需 Token 可浏览和调用。停用 Agent 后均不可调用。" })
    + '<div class="form-note is-wide"><strong>对外服务范围</strong><br>当前直连聊天只使用 Agent 名称、指令和模型，消耗本账户的模型额度。聊天不开放文件、命令、项目、知识库、MCP 或后台任务。</div>'
    + field("maxConcurrentTasks", "同时任务数", item.limits.maxConcurrentTasks || "", { type: "number", required: false, min: 1 })
    + field("maxChildAgentsPerTask", "每任务子代理数", item.limits.maxChildAgentsPerTask || "", { type: "number", required: false, min: 1 })
    + field("maxTaskRuntimeSeconds", "任务最长秒数", item.limits.maxTaskRuntimeSeconds || "", { type: "number", required: false, min: 1 })
    + field("maxChildRuntimeSeconds", "子任务最长秒数", item.limits.maxChildRuntimeSeconds || "", { type: "number", required: false, min: 1 })
    + field("maxToolCallsPerTask", "每任务工具调用数", item.limits.maxToolCallsPerTask || "", { type: "number", required: false, min: 1 });
}
function channelConnectionFields(provider, item, editing) {
  item = item || {};
  const secretHint = editing ? "留空保持现有凭据；填写则更新本机保存的凭据。" : "从对应平台复制凭据，保存后不会再次显示。";
  if (provider === "pzone") {
    return '<div class="form-note"><strong>' + (editing ? '连接已有 PZone bot' : '先在 PZone 创建 bot') + '</strong><br>' + (editing ? '这里管理已有 bot 的连接配置，无需重新创建账号。网关地址或 handle 变更后，请确认 Bot Token 属于对应的 bot。' : '打开 PZone 的 owner 控制台，注册 agent 后复制网关地址、handle 和 token，依次填到下面。这里接入已有账号，不会新建 PZone 账号。') + '</div>'
      + field("clientId", "PZone 网关地址", item.clientId || "", { type: "url", wide: true, maxLength: 500, placeholder: "http://127.0.0.1:8140", hint: "从 PZone 创建 bot 页面复制。输入框留空时显示的本机地址只是示例，不会自动填入；异机部署请用 VoxLoom 能访问的域名或服务器地址。不要填 /api/bot、帖子链接或带 token 的链接。" })
      + field("robotCode", "Bot Handle", item.robotCode || "", { pattern: "[a-z0-9_]{2,20}", maxLength: 20, placeholder: "scout", hint: "PZone 创建 bot 时指定的账号名，不带 @，不是显示名；2–20 位小写字母、数字或下划线。" })
      + field("clientSecret", "Bot Token", editing ? "" : item.clientSecret || "", { type: "password", wide: true, required: !editing, autocomplete: "new-password", hint: editing ? "留空保持现有凭据。若在 PZone 轮换了 token，请把新 token 填在这里；旧 token 已失效。" : "PZone 创建 bot 后生成的专属凭据；不是 PZone 网页登录凭据，也不是 VoxLoom 控制台或工作台的访问令牌。" })
      + '<div class="form-note"><strong>保存后的操作</strong><br>保存即生效，几秒内 <span class="mono">voxloom serve</span> 会自己接上，不用重启。先创建 Agent，再到本页渠道卡片设置<strong>默认 Agent</strong>。之后在 PZone @你的 handle 会自动用这个 Agent 回答，不必每个帖子再绑定。PZone 内置流式回复，无需配置卡片模板。</div>';
  }
  if (provider === "workbench") {
    if (!editing) return '<div class="form-note">本地工作台无需外部账号或凭据。保存时由本机签发访问令牌；启动或重启 <span class="mono">voxloom serve</span> 后，用终端输出的工作台链接访问。</div>';
    return field("clientId", "工作台连接标识", item.clientId || "")
      + field("clientSecret", "工作台访问令牌", "", { type: "password", wide: true, required: false, autocomplete: "new-password", hint: secretHint });
  }
  if (provider === "feishu") {
    return field("clientId", "飞书 App ID", item.clientId || "", { hint: "来自飞书开放平台的应用凭证。" })
      + field("clientSecret", "飞书 App Secret", editing ? "" : item.clientSecret || "", { type: "password", wide: true, required: !editing, autocomplete: "new-password", hint: secretHint });
  }
  return field("clientId", "钉钉 Client ID / AppKey", item.clientId || "", { hint: "来自钉钉开放平台的应用凭证。" })
    + field("robotCode", "钉钉 Robot Code", item.robotCode || "", { hint: "企业内部应用通常与 Client ID / AppKey 相同，不是机器人昵称。" })
    + field("clientSecret", "钉钉 Client Secret / AppSecret", editing ? "" : item.clientSecret || "", { type: "password", wide: true, required: !editing, autocomplete: "new-password", hint: secretHint });
}
function channelPresentationFields(item) {
  if (item.provider === "pzone") return "";
  const qaHint = item.provider === "dingtalk"
    ? "可选；留空时使用内置默认问答卡片模板。"
    : undefined;
  const codingHint = item.provider === "dingtalk"
    ? "可选；留空时沿用问答卡片，问答卡片也留空则使用内置默认代码卡片。"
    : "可选；留空时沿用问答卡片，旧连接行为不变。";
  return field("streamingCardTemplateId", "问答卡片模板 ID", item.streamingCardTemplateId || "", { required: false, hint: qaHint })
    + field("codingCardTemplateId", "代码卡片模板 ID", item.codingCardTemplateId || "", { required: false, hint: codingHint })
    + field("streamingCardContentKey", "卡片内容字段", item.streamingCardContentKey || "content", {})
    + field("reactionEmoji", "收到消息时的表情", item.reactionEmoji || "", { required: false, hint: "思考期间点在你发的那条消息上，开始输出后拿掉；留空则不使用。" })
    + '<div class="form-note">单聊默认 Agent 请用渠道卡片上的“默认 Agent”单独设置。更改连接身份或凭据后，运行中的 serve 会在几秒内自动断开旧连接并用新凭据接回。</div>';
}
function changeChannelProvider(form, provider) {
  const group = form.querySelector("[data-channel-provider]");
  if (!group || group.dataset.channelProvider === provider) return;
  // Keep drafts only on this dialog, separated by provider. Switching must not
  // submit a token from one platform to another, or erase the connection name.
  const drafts = form.channelDrafts || (form.channelDrafts = {});
  const values = new FormData(form);
  drafts[group.dataset.channelProvider] = { clientId: values.get("clientId") || "", robotCode: values.get("robotCode") || "", clientSecret: values.get("clientSecret") || "" };
  group.innerHTML = channelConnectionFields(provider, drafts[provider] || {}, false);
  group.dataset.channelProvider = provider;
}
function channelConfigurationBody(values, current, revision) {
  const body = { expectedRevision: revision, displayName: values.get("displayName"), clientId: values.get("clientId"), clientSecret: values.get("clientSecret") || "" };
  if (values.has("robotCode")) body.robotCode = values.get("robotCode");
  // Presentation is not editable for PZone. Preserve all persisted settings,
  // including custom values, instead of clearing omitted fields on save.
  body.streamingCardTemplateId = current.provider === "pzone" ? current.streamingCardTemplateId : values.get("streamingCardTemplateId") || null;
  body.codingCardTemplateId = current.provider === "pzone" ? current.codingCardTemplateId : values.get("codingCardTemplateId") || null;
  body.streamingCardContentKey = current.provider === "pzone" ? current.streamingCardContentKey : values.get("streamingCardContentKey");
  body.reactionEmoji = current.provider === "pzone" ? current.reactionEmoji : String(values.get("reactionEmoji") || "").trim() || null;
  return body;
}
function validatePzoneConnection(values) {
  const address = String(values.get("clientId") || "").trim();
  let url;
  try { url = new URL(address); } catch { throw new Error("请填写完整的 PZone 网关地址，例如 http://127.0.0.1:8140。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /^https?:\\/\\/[^/?#]*@/i.test(address) || address.includes("?") || address.includes("#")) throw new Error("PZone 网关地址必须使用 HTTP(S)，且不能包含账号、密码、查询参数或 token。");
  if (!/^[a-z0-9_]{2,20}$/.test(String(values.get("robotCode") || "").trim())) throw new Error("Bot Handle 请填写 2–20 位小写字母、数字或下划线，不带 @。");
}
// Scheduled runs are read-only Agent executions; preview never schedules a job.
function routineTime(value, timezone) {
  if (value == null) return "无后续执行";
  try { return new Intl.DateTimeFormat("zh-CN", { timeZone: timezone || "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(value)) + " · " + (timezone || "Asia/Shanghai"); }
  catch (error) { return "时间不可用，请重新预览"; }
}
function routineLocal(value, timezone) {
  if (!value) return "";
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone || "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(value));
  const part = function(type) { return parts.find(function(p) { return p.type === type; }).value; };
  return part("year") + "-" + part("month") + "-" + part("day") + "T" + part("hour") + ":" + part("minute");
}
function routineTargetId(delivery) { return !delivery || delivery.kind === "none" ? "" : delivery.kind === "robot" ? "robot:" + delivery.robotId : "installation:" + delivery.installationId; }
function routineDeliveryLabel(status) { return ({ queued: "排队中（尚未送达）", pending: "等待投递", delivering: "投递中（尚未确认送达）", delivered: "已送达", dead_letter: "投递失败 / 需核对", failed: "投递失败", none: "不投递（旧任务）", unknown: "尚无投递确认；若曾尝试发送则可能已送达，请核对记录，不会自动重试", outcome_unknown: "结果未知，可能已送达；请核对消息，不会自动重试" })[status] || "投递状态未知，请核对记录"; }
async function loadRoutines() {
  const generation = state.generation, load = ++state.routineLoadEpoch;
  try {
    const items = await api("/routines"); guard(generation); if (load !== state.routineLoadEpoch) return;
    const latest = {}, destinations = {};
    await Promise.all(items.map(async function(item) { try { const jobs = await api("/routines/" + encodeURIComponent(item.routineId) + "/jobs?limit=1&offset=0"); latest[item.routineId] = jobs[0] || null; } catch (error) { guard(generation); latest[item.routineId] = { readError: true }; } }));
    await Promise.all(Array.from(new Set(items.map(function(item) { return item.agentId; }))).map(async function(id) { try { destinations[id] = await api("/routines/targets?agentId=" + encodeURIComponent(id)); } catch (error) { guard(generation); destinations[id] = []; } }));
    guard(generation); if (load !== state.routineLoadEpoch) return;
    state.routines = items; state.routinesLoaded = true; state.routinesError = ""; state.routineLatest = latest; state.routineDestinations = destinations;
  } catch (error) { guard(generation); if (load === state.routineLoadEpoch) state.routinesError = "定时任务读取失败，请重新读取。"; }
}
function renderRoutines() {
  const intro = head("SCHEDULED AGENT RUNS", "定时", "任务", "按计划只读运行 Agent，生成实际结果后投递。与编程任务独立；同一计划不会重叠执行，错过的时段不会集中补跑。", robotButton("routines-refresh", "重新读取") + '<button type="button" class="quiet-button small-button" data-action="routines-show-deleted" aria-pressed="' + String(state.routineShowDeleted) + '">' + (state.routineShowDeleted ? '隐藏已删除' : '显示已删除 / 历史') + '</button>' + robotButton("routine-create", "创建定时任务", "", true));
  if (state.routinesError) return intro + '<div class="error-banner" role="alert">' + esc(state.routinesError) + '</div>';
  if (!state.routinesLoaded) return intro + '<p role="status">正在读取定时任务…</p>';
  const items = state.routines.filter(function(item) { return state.routineShowDeleted || item.status !== "deleted"; });
  if (!items.length) return intro + empty("还没有定时任务", "选择一个问答 Agent、执行时间和结果目标，预览后明确保存。", "routine-create", "创建定时任务");
  return intro + '<div class="object-list">' + items.map(function(item) {
    const agent = byAgent(item.agentId), targetId = routineTargetId(item.delivery), target = (state.routineDestinations[item.agentId] || []).find(function(t) { return t.targetId === targetId; }), latest = state.routineLatest[item.routineId];
    const owner = item.owner && item.owner.kind === "conversation" ? (item.owner.senderDisplayName || item.owner.senderId) + " · 原会话" : "本租户控制台";
    const label = item.status === "deleted" ? "已删除（历史保留）" : item.status === "finished" ? "已结束" : item.status === "paused" ? "已暂停" : "已启用";
    const actions = robotButton("routine-history", "历史 / 完整结果", item.routineId) + (item.status === "deleted" ? "" : robotButton("routine-edit", "编辑", item.routineId, true) + (item.status === "finished" ? "" : robotButton("routine-toggle", item.enabled ? "暂停" : "恢复", item.routineId, true)) + robotButton("routine-run-now", "立即执行", item.routineId, true) + robotButton("routine-remove", "删除", item.routineId, true));
    return '<article class="object-card"><div class="object-title"><h3>' + esc(item.displayName) + '</h3><p>Agent：' + esc(agent ? agent.displayName : item.agentId) + '</p><p>创建者：' + esc(owner) + '</p><span class="chip">' + esc(label) + '</span></div><div class="object-meta"><p>' + esc(item.scheduleLabel) + ' · ' + esc(item.schedule.timezone) + '</p><p>下次：' + esc(routineTime(item.nextRunAt, item.schedule.timezone)) + '</p><p>结果目标：' + esc(target ? target.displayName : targetId || "不投递（旧任务）") + '</p><p>最近结果：' + esc(latest ? latest.readError ? "历史读取失败，请重新读取" : statusLabel(latest.status) + " · 投递：" + routineDeliveryLabel(latest.deliveryStatus) : "尚无执行记录") + '</p></div><div class="card-actions">' + actions + '</div></article>';
  }).join("") + '</div>';
}
function routineFormCurrent(form) { return Boolean(form && state.routineEditor && dialog.open && form === document.querySelector("#editor-form") && form.isConnected !== false && Number(form.dataset.generation) === state.generation && Number(form.dataset.editorEpoch) === editorEpoch); }
function routineDraft(form) {
  const data = new FormData(form), result = {};
  ["displayName", "agentId", "message", "scheduleKind", "timezone", "at", "everyMinutes", "startAt", "time", "targetId"].forEach(function(key) { result[key] = String(data.get(key) || ""); });
  result.daysOfWeek = data.getAll("daysOfWeek").map(Number); return result;
}
function routineSchedule(draft) {
  const result = { kind: draft.scheduleKind, timezone: draft.timezone };
  if (result.kind === "once") result.at = draft.at;
  else if (result.kind === "interval") { result.everySeconds = Number(draft.everyMinutes) * 60; if (draft.startAt) result.startAt = draft.startAt; }
  else { result.time = draft.time; if (result.kind === "weekly") result.daysOfWeek = draft.daysOfWeek; }
  return result;
}
function routineFingerprint(form) { return JSON.stringify(routineSchedule(routineDraft(form))); }
function routineTimeUnchanged(form) { const ctx = state.routineEditor; return Boolean(ctx && ctx.id && ctx.originalSchedule && ctx.originalFingerprint === routineFingerprint(form)); }
function routinePreviewValid(form) { return Boolean(state.routinePreview && Number.isFinite(state.routinePreview.nextRunAt) && state.routinePreview.fingerprint === routineFingerprint(form)); }
function syncRoutineSave() {
  const form = document.querySelector("#editor-form"); if (!routineFormCurrent(form)) return;
  const ctx = state.routineEditor, draft = routineDraft(form), selected = state.routineTargets.find(function(t) { return t.targetId === draft.targetId; });
  document.querySelector("#routine-save").disabled = state.busy || state.stale || !ctx.targetsLoaded || ctx.agentId !== draft.agentId || !selected || (!routineTimeUnchanged(form) && !routinePreviewValid(form));
  const preview = state.routinePreview;
  document.querySelector("#routine-preview-result").innerHTML = routineTimeUnchanged(form) ? '<p>时间未修改：仅保存任务内容和目标，无需重新预览；保留原始执行时间精度。</p><p>下次（已读取状态）：' + esc(routineTime(ctx.originalNextRunAt, ctx.originalSchedule.timezone)) + '</p><p>结果目标：' + esc(selected ? selected.displayName : "请选择结果目标") + '</p>' : preview && routinePreviewValid(form) ? '<strong>' + esc(preview.description) + '</strong><p>下次：' + esc(routineTime(preview.nextRunAt, preview.schedule.timezone)) + '</p><p>结果目标：' + esc(selected ? selected.displayName : "请选择结果目标") + '</p>' : '<p>请先预览时间；以服务端时区校验和下次执行时间为准。</p>';
}
function routineAgents() { return state.agents.filter(function(agent) { return agent.enabled && agent.kind === "local" && (agent.capabilityPacks || []).includes("assistant"); }); }
function renderRoutineForm(draft) {
  const ctx = state.routineEditor; if (!ctx) return;
  const eligible = routineAgents();
  let fields = field("displayName", "任务名称", draft.displayName, { maxLength: 120 }) + field("agentId", "执行 Agent", draft.agentId, { type: "select", choices: choices(eligible.map(function(agent) { return { value: agent.agentId, label: agent.displayName }; }), draft.agentId, "请选择本地问答 Agent") }) + field("message", "只读任务要求", draft.message, { type: "textarea", max: 4000, wide: true }) + field("scheduleKind", "执行计划", draft.scheduleKind, { type: "select", choices: choices([{ value: "once", label: "仅一次" }, { value: "interval", label: "固定间隔" }, { value: "daily", label: "每天" }, { value: "weekly", label: "每周 / 工作日" }], draft.scheduleKind) }) + field("timezone", "时区（IANA）", draft.timezone, { maxLength: 100, hint: "默认 Asia/Shanghai；修改后请重新预览。" });
  if (draft.scheduleKind === "once") fields += field("at", "执行日期和时间", draft.at, { type: "datetime-local" });
  else if (draft.scheduleKind === "interval") fields += field("everyMinutes", "间隔（分钟）", draft.everyMinutes || 60, { type: "number", min: ctx.originalSchedule && ctx.originalSchedule.kind === "interval" ? Math.min(1, ctx.originalSchedule.everySeconds / 60) : 1, max: 525600, step: "any" }) + field("startAt", "首次执行时间（可选）", draft.startAt, { type: "datetime-local", required: false, hint: "留空：预览时从当前时间加一个间隔开始；保存沿用预览时间。" });
  else fields += field("time", "执行时间", draft.time || "09:30", { type: "time" });
  if (draft.scheduleKind === "weekly") fields += '<div class="field is-wide"><span>每周执行日</span><div class="check-row">' + ["周日", "周一", "周二", "周三", "周四", "周五", "周六"].map(function(label, day) { return '<label class="chip-toggle"><input type="checkbox" name="daysOfWeek" value="' + day + '"' + (draft.daysOfWeek.includes(day) ? ' checked' : '') + '>' + label + '</label>'; }).join("") + '</div></div>';
  fields += field("targetId", "结果投递目标", draft.targetId, { type: "select", wide: true, choices: choices(state.routineTargets.map(function(target) { return { value: target.targetId, label: (target.kind === "robot" ? "群机器人 · " : "绑定会话 · ") + target.displayName }; }), draft.targetId, "请选择结果目标（不默认选择）"), hint: ctx.targetsError || (!draft.agentId ? "先选择 Agent，再读取其原会话 / 已绑定会话或群机器人。" : ctx.targetsLoaded ? state.routineTargets.length ? "仅列出该 Agent 当前可用目标。" : "暂无可用目标，请先绑定会话或群机器人。" : "正在读取目标…") });
  fields += '<div class="form-note">运行实际 Agent 生成完整结果，不是固定文本提醒。只读执行：不允许无人值守代码写入，不允许递归创建未来任务。同一计划不重叠执行，错过的时段不集中补跑。保存即明确批准此计划；预览不会创建或执行任务。</div><div class="field is-wide">' + robotButton("routine-targets-refresh", "重新读取目标") + robotButton("routine-preview", "预览下次执行") + '<div id="routine-preview-result" role="status"></div></div>';
  dialogBody.innerHTML = formShell("routine", fields, ctx.revision).replace('<form ', '<form data-editor-epoch="' + editorEpoch + '" data-object-id="' + esc(ctx.id) + '" ').replace('<button type="submit" class="primary-button" data-mutation>', '<button id="routine-save" type="submit" class="primary-button" disabled>');
  syncRoutineSave();
}
function openRoutineForm(item) {
  if (item && item.status === "deleted") return openResultDialog("RUN HISTORY", "已删除计划", '<p>此计划已删除，不能再编辑；执行历史仍然保留。</p>' + robotButton("routine-history", "查看历史 / 完整结果", item.routineId));
  clearEditor(); item = item || {}; const schedule = item.schedule || { kind: "daily", time: "09:30", timezone: "Asia/Shanghai" };
  state.routineEditor = { id: item.routineId || "", revision: item.revision, agentId: item.agentId || "", originalSchedule: item.schedule || null, targetsLoaded: false, targetsError: "", targetsEpoch: 0, previewEpoch: 0 };
  dialogTitle.textContent = item.routineId ? "编辑定时任务" : "创建定时任务"; dialogKicker.textContent = "SCHEDULED AGENT RUN";
  if (!dialog.open) dialog.showModal();
  renderRoutineForm({ displayName: item.displayName || "", agentId: item.agentId || "", message: item.message || "", scheduleKind: schedule.kind, timezone: schedule.timezone, at: routineLocal(schedule.at, schedule.timezone), everyMinutes: schedule.everySeconds ? schedule.everySeconds / 60 : 60, startAt: routineLocal(schedule.startAt, schedule.timezone), time: schedule.time || "09:30", daysOfWeek: schedule.daysOfWeek || [], targetId: routineTargetId(item.delivery) });
  state.routineEditor.originalNextRunAt = item.nextRunAt;
  state.routineEditor.originalFingerprint = routineFingerprint(document.querySelector("#editor-form"));
  if (item.agentId) return loadRoutineTargets(document.querySelector("#editor-form"), routineTargetId(item.delivery));
}
async function loadRoutineTargets(form, retainTarget) {
  if (!routineFormCurrent(form) || state.busy) return;
  const generation = state.generation, epoch = editorEpoch, ctx = state.routineEditor, request = ++ctx.targetsEpoch, draft = routineDraft(form);
  ctx.agentId = draft.agentId; ctx.targetsLoaded = false; ctx.targetsError = ""; state.routineTargets = []; if (!retainTarget) draft.targetId = "";
  const desiredTarget = typeof retainTarget === "string" ? retainTarget : draft.targetId; renderRoutineForm(draft);
  if (!draft.agentId) return;
  try {
    const targets = await api("/routines/targets?agentId=" + encodeURIComponent(draft.agentId)); guard(generation);
    if (epoch !== editorEpoch || ctx !== state.routineEditor || request !== ctx.targetsEpoch) return;
    const current = routineDraft(document.querySelector("#editor-form")); state.routineTargets = targets; ctx.targetsLoaded = true;
    current.targetId = retainTarget && targets.some(function(t) { return t.targetId === desiredTarget; }) ? desiredTarget : ""; renderRoutineForm(current);
  } catch (error) { guard(generation); if (epoch !== editorEpoch || ctx !== state.routineEditor || request !== ctx.targetsEpoch) return; ctx.targetsError = "目标读取失败，请重新读取。"; renderRoutineForm(routineDraft(document.querySelector("#editor-form"))); }
}
async function previewRoutine(form) {
  if (!routineFormCurrent(form) || state.busy) return;
  const generation = state.generation, epoch = editorEpoch, ctx = state.routineEditor, request = ++ctx.previewEpoch, fingerprint = routineFingerprint(form);
  // Retain seconds/milliseconds when only metadata changed in a minute-based editor.
  const schedule = ctx.originalSchedule && ctx.originalFingerprint === fingerprint ? ctx.originalSchedule : routineSchedule(routineDraft(form));
  state.routinePreview = null; syncRoutineSave(); document.querySelector("#routine-preview-result").innerHTML = '<p role="status">正在校验时间…</p>';
  try {
    const preview = await api("/routines/preview", { method: "POST", body: { schedule: schedule } }); guard(generation);
    const current = document.querySelector("#editor-form"); if (epoch !== editorEpoch || ctx !== state.routineEditor || request !== ctx.previewEpoch || !routineFormCurrent(current) || fingerprint !== routineFingerprint(current)) return;
    state.routinePreview = { ...preview, fingerprint: fingerprint }; syncRoutineSave();
  } catch (error) { guard(generation); if (epoch !== editorEpoch || ctx !== state.routineEditor || request !== ctx.previewEpoch) return; document.querySelector("#routine-preview-result").innerHTML = '<p role="alert">时间预览失败：' + esc(error.status === 400 ? error.message : "服务暂不可用，请重新预览") + '</p>'; }
}
function routineChanged(event) {
  const form = event.target.closest("form"); if (!routineFormCurrent(form) || state.busy) return;
  if (["scheduleKind", "timezone", "at", "everyMinutes", "startAt", "time", "daysOfWeek"].includes(event.target.name)) { state.routinePreview = null; state.routineEditor.previewEpoch += 1; }
  if (event.target.name === "agentId") return loadRoutineTargets(form, false);
  if (event.target.name === "scheduleKind") renderRoutineForm(routineDraft(form)); else syncRoutineSave();
}
async function routineWrite(path, method, body, generation, epoch, success) {
  guard(generation); if (epoch !== editorEpoch || state.busy || state.stale || (!state.user && !state.operator)) return;
  setBusy(true); syncRoutineSave();
  try {
    await api(path, { method: method, body: body }); guard(generation); if (epoch !== editorEpoch) return;
    closeDialog(); const closed = editorEpoch; await loadRoutines(); guard(generation); if (closed !== editorEpoch) return;
    render(); notify(success + (state.routinesError ? "；列表读取失败，请重新读取，不要重复提交。" : ""), Boolean(state.routinesError));
  } catch (error) {
    guard(generation); if (epoch !== editorEpoch) return;
    closeDialog(); const closed = editorEpoch; state.routines = []; state.routinesLoaded = false; state.routineLatest = {}; state.routineDestinations = {};
    await loadRoutines(); guard(generation); if (closed !== editorEpoch) return; render();
    notify(error.code === "preview_expired" ? "时间预览已过期，未保存计划；请重新打开并重新预览后明确保存，不会自动改到下一次执行。" : error.status === 409 ? "计划或执行状态已变化，请重新打开并核对最新设置；没有自动重试。" : "操作结果未确认，请重新读取历史和计划状态后再操作；不会自动重试。", true);
  } finally { if (generation === state.generation) { setBusy(false); syncRoutineSave(); } }
}
async function submitRoutineForm(form) {
  if (!routineFormCurrent(form) || state.busy || state.stale || form.dataset.submitted === "yes") return;
  const generation = state.generation, epoch = editorEpoch, ctx = state.routineEditor, draft = routineDraft(form), target = state.routineTargets.find(function(t) { return t.targetId === draft.targetId; });
  if (!ctx.targetsLoaded || ctx.agentId !== draft.agentId || !target || (!routineTimeUnchanged(form) && !routinePreviewValid(form)) || !draft.displayName.trim() || !draft.message.trim() || draft.message.length > 4000 || !routineAgents().some(function(agent) { return agent.agentId === draft.agentId; })) { notify("请检查任务内容、结果目标，并重新预览时间后保存。", true); return; }
  const unchangedTime = routineTimeUnchanged(form);
  const body = { displayName: draft.displayName.trim(), agentId: draft.agentId, message: draft.message.trim(), delivery: target.kind === "robot" ? { kind: "robot", robotId: target.robotId } : { kind: "conversation", installationId: target.installationId } };
  if (!unchangedTime) { body.schedule = state.routinePreview.schedule; body.expectedNextRunAt = state.routinePreview.nextRunAt; }
  if (ctx.id) body.expectedRevision = Number(form.dataset.revision);
  form.dataset.submitted = "yes";
  return routineWrite("/routines" + (ctx.id ? "/" + encodeURIComponent(ctx.id) : ""), ctx.id ? "PATCH" : "POST", body, generation, epoch, unchangedTime ? "设置已保存；原计划时间和执行状态保持不变。" : "计划已保存；将在预览时间只读执行，结果生成后投递。");
}
function routineRecordLink(id) { return id ? '<p>投递记录：' + robotButton("routine-delivery", "主动广播 / " + id, id) + '</p>' : ""; }
function routineHistoryNavigation(id, offset, hasOlder) { return '<div class="form-actions"><span>第 ' + (Math.floor(offset / 25) + 1) + ' 页 · 每页最多 25 条</span>' + (offset > 0 ? robotButton("routine-history-newer", "较新记录", id) : "") + (hasOlder && offset < 1000000 ? robotButton("routine-history-older", "较早记录", id) : "") + '</div>'; }
async function routineRead(action, id, offset) {
  offset = offset || 0;
  const generation = state.generation;
  openResultDialog("SCHEDULED AGENT RUN", "正在读取", '<p role="status">正在读取最新记录…</p>'); const epoch = editorEpoch;
  try {
    const result = await api(action === "routine-delivery" ? "/announcements/" + encodeURIComponent(id) : action === "routine-job" ? "/routine-jobs/" + encodeURIComponent(id) : "/routines/" + encodeURIComponent(id) + (action === "routine-history" ? "/jobs?limit=25&offset=" + offset : "")); guard(generation); if (epoch !== editorEpoch) return;
    if (action === "routine-delivery") {
      openResultDialog("DELIVERY RECORD", "投递记录 · " + id, '<p>投递：' + esc(routineDeliveryLabel(result.status)) + '</p>' + (result.targets || []).map(function(target) { return '<p>' + esc(target.displayName) + '：' + esc(robotDeliveryUnknown(target) ? routineDeliveryLabel("outcome_unknown") : routineDeliveryLabel(target.status)) + '</p><p>' + esc(robotDetail(target.lastError || "")) + '</p>'; }).join("") + '<pre class="code-block"><code>' + esc(result.body || "") + '</code></pre>'); return;
    }
    if (action === "routine-edit") return openRoutineForm(result);
    if (action === "routine-history") {
      const plan = state.routines.find(function(item) { return item.routineId === id; });
      const rows = result.map(function(job) { return '<article class="detail-block"><h3>' + esc(routineTime(job.scheduledFor, plan && plan.schedule.timezone)) + '</h3><p>执行：' + esc(statusLabel(job.status)) + '</p><p>开始：' + esc(when(job.startedAt)) + ' · 完成：' + esc(when(job.completedAt)) + '</p><p>' + esc(job.errorText || "") + (job.errorTextTruncated ? '（错误摘要已截断，请查看完整结果）' : '') + '</p><p>投递：' + esc(routineDeliveryLabel(job.deliveryStatus)) + '</p>' + routineRecordLink(job.deliveryAnnouncementId) + robotButton("routine-job", "查看完整结果", job.jobId) + '</article>'; }).join("");
      const hasOlder = result.length === 25;
      openResultDialog("RUN HISTORY", (plan ? plan.displayName + (plan.status === "deleted" ? "（已删除）" : "") : "已删除计划") + " · 执行历史", (rows || (offset ? '<p>本页没有更多执行记录，可返回较新记录。</p>' : '<p>尚无执行记录。</p>')) + routineHistoryNavigation(id, offset, hasOlder) + (plan && plan.status !== "deleted" ? robotButton("routine-run-now", "重新执行（重新生成并投递）", id, true) : "")); state.routineJobs = result;
      state.routineHistory = { routineId: id, offset: offset, hasOlder: hasOlder, epoch: editorEpoch };
    } else {
      const job = result.job, delivery = result.delivery;
      openResultDialog("FULL RUN RESULT", "执行结果", '<p>执行：' + esc(statusLabel(job.status)) + '</p><p>' + esc(job.errorText || "") + '</p><p>投递：' + esc(delivery ? routineDeliveryLabel(delivery.status) : "尚无投递记录") + '</p><p>' + esc(delivery && delivery.error || "") + '</p>' + routineRecordLink(delivery && delivery.announcementId) + '<pre class="code-block"><code>' + esc(job.resultText || "尚无结果") + '</code></pre>'); state.routineJobDetail = result;
    }
  } catch (error) {
    guard(generation); if (epoch !== editorEpoch) return;
    const history = action === "routine-history";
    openResultDialog("SCHEDULED AGENT RUN", "读取失败", '<p role="alert">无法读取记录，请重新读取。</p>' + robotButton(history ? "routine-history-retry" : action, "重新读取", id) + (history ? routineHistoryNavigation(id, offset, false) : ""));
    if (history) state.routineHistory = { routineId: id, offset: offset, hasOlder: false, epoch: editorEpoch };
  }
}
async function routineAction(action, id) {
  const generation = state.generation, epoch = editorEpoch;
  if (action === "routines-refresh") { await loadRoutines(); guard(generation); render(); return; }
  if (action === "routines-show-deleted") { state.routineShowDeleted = !state.routineShowDeleted; render(); return; }
  if (["routine-history", "routine-job", "routine-delivery"].includes(action)) return routineRead(action, id);
  if (["routine-history-older", "routine-history-newer", "routine-history-retry"].includes(action)) {
    const page = state.routineHistory; if (!page || !dialog.open || page.epoch !== editorEpoch || page.routineId !== id) return;
    if (action === "routine-history-older" && (!page.hasOlder || page.offset >= 1000000)) return;
    if (action === "routine-history-newer" && page.offset === 0) return;
    return routineRead("routine-history", id, page.offset + (action === "routine-history-older" ? 25 : action === "routine-history-newer" ? -25 : 0));
  }
  if (state.busy || state.stale) return;
  if (action === "routine-create") return openRoutineForm(null);
  if (action === "routine-edit") return routineRead(action, id);
  if (action === "routine-preview") return previewRoutine(document.querySelector("#editor-form"));
  if (action === "routine-targets-refresh") return loadRoutineTargets(document.querySelector("#editor-form"), false);
  const item = state.routines.find(function(item) { return item.routineId === id; }); if (!item || state.routinesError || item.status === "deleted") return;
  let command, message;
  if (action === "routine-toggle" && item.status !== "finished") { command = item.enabled ? "disable" : "enable"; message = "确认" + (item.enabled ? "暂停" : "恢复") + "此定时任务？仅影响此计划。"; }
  if (action === "routine-remove") { command = "remove"; message = "确认删除“" + item.displayName + "”的计划？停止后续调度，执行历史仍然保留。"; }
  if (action === "routine-run-now") { command = "run-now"; message = "确认立即只读运行“" + item.displayName + "”？将重新生成结果并投递到已选目标；不要用此操作盲目重试未知投递，请先核对历史。同一计划不会重叠运行。"; }
  const body = { expectedRevision: item.revision }, path = "/routines/" + encodeURIComponent(id) + "/" + command;
  if (!command || !window.confirm(message)) return;
  guard(generation); if (epoch !== editorEpoch) return;
  return routineWrite(path, "POST", body, generation, epoch, command === "run-now" ? "已请求排队执行；结果尚未生成或送达，请查看历史。" : command === "remove" ? "计划已删除，历史保留。" : "计划状态已更新。");
}
// Webhook robots are one-way destinations, independent of channel/Agent revisions.
function robotButton(action, label, id, mutation) { return '<button type="button" class="quiet-button small-button" data-action="' + esc(action) + '" data-id="' + esc(id || "") + '"' + (mutation ? ' data-mutation' : '') + '>' + esc(label) + '</button>'; }
function robotLinks() { return '<div class="form-note">配置好后，在 Agents → 推送目标中绑定。可对 Agent 说“把结论推送到运维群”。<br>这是纯 Webhook 单向推送，不接收群消息，不创建双向渠道。<br><button type="button" class="quiet-button small-button" data-view="agents">Agents / 推送目标</button><button type="button" class="quiet-button small-button" data-view="announcements">主动广播 / 投递记录</button></div>'; }
function robotCredentialLabel(value) { return ({ ok: "已配置", missing: "凭据缺失", generation_mismatch: "凭据版本不一致", invalid: "凭据无效" })[value] || "凭据状态未知"; }
function robotHealthLabel(value) { return ({ unknown: "未测试（尚未确认送达）", ready: "最近已送达", suspended: "已暂停，需检查并轮换凭据" })[value] || "未测试（尚未确认送达）"; }
// Backend diagnostics are untrusted text. Never display a credential-looking detail.
function robotDetail(value) { const text = String(value || ""); return /https?:|access.?token|SEC[a-z0-9]|secret|fingerprint|notify-robot:/i.test(text) ? "详情已隐藏；请核对凭据与安全设置。" : text.slice(0, 1000); }
async function loadRobots() {
  const generation = state.generation;
  try { const robots = await api("/robots"); guard(generation); state.robots = robots; state.robotsLoaded = true; state.robotsError = ""; }
  catch (error) { guard(generation); state.robotsError = "群机器人读取失败，请重新读取。"; }
}
function renderRobots() {
  const intro = head("ONE-WAY WEBHOOK", "群", "机器人", "登记钉钉群 Webhook，再在 Agent 的“推送目标”中绑定；不需要接入双向渠道。", robotButton("robots-refresh", "重新读取") + robotButton("robot-create", "添加群机器人", "", true)) + robotLinks();
  if (state.robotsError) return intro + '<div class="error-banner" role="alert">' + esc(state.robotsError) + '</div>';
  if (!state.robotsLoaded) return intro + '<p role="status">正在读取群机器人…</p>';
  if (!state.robots.length) return intro + empty("还没有群机器人", "在钉钉群中添加自定义机器人，取得 Webhook 与安全设置后，在此登记。保存不会自动发送测试消息。", "robot-create", "添加群机器人");
  return intro + '<div class="object-list">' + state.robots.map(function(robot) {
    return '<article class="object-card ' + (!robot.enabled ? 'is-disabled' : robot.health === 'suspended' || robot.credentialStatus !== 'ok' ? 'is-degraded' : '') + '"><div class="object-title"><h3>' + esc(robot.displayName) + '</h3><p>别名：' + esc((robot.aliases || []).join("、") || "无") + '</p><div class="chip-row">' + pill(robot.enabled ? "active" : "disabled") + '<span class="chip">' + (robot.securityMode === "keyword" ? "关键词" : "加签") + '</span></div></div><div class="object-meta"><p>凭据：' + esc(robotCredentialLabel(robot.credentialStatus)) + '</p><p>健康：' + esc(robotHealthLabel(robot.health)) + '</p><p>每分钟 ' + esc(robot.ratePerMinute) + ' 条 · 最近一分钟 ' + esc(robot.sendsLastMinute) + ' 条</p><p>冷却：' + (robot.blockedUntil > Date.now() ? esc(when(robot.blockedUntil)) + ' 结束' : '无') + '</p><p>绑定 ' + esc(robot.bindingCount) + ' 个 Agent</p>' + (robot.lastError ? '<p>' + esc(robotDetail(robot.lastError)) + '</p>' : '') + '</div><div class="card-actions">' + robotButton("robot-edit", "编辑名称 / 速率", robot.robotId, true) + robotButton("robot-rotate", "轮换凭据", robot.robotId, true) + robotButton("robot-toggle", robot.enabled ? "停用" : "启用", robot.robotId, true) + robotButton("robot-test", "发送测试", robot.robotId, true) + robotButton("robot-remove", "移除", robot.robotId, true) + '</div></article>';
  }).join("") + '</div>';
}
function eligibleRobots() { return state.robots.filter(function(robot) { return robot.enabled && robot.credentialStatus === "ok" && robot.health !== "suspended" && !(robot.blockedUntil > Date.now()) && !state.robotBindings.some(function(binding) { return binding.agentId === state.selectedRobotAgent && binding.robotId === robot.robotId; }); }); }
function robotImpactNote() {
  const impact = state.robotImpact;
  if (!impact) return '<p role="status">正在读取影响范围；读取完成前不能保存。</p>';
  return '<div class="form-note is-wide"><strong>影响范围：当前 ' + esc(impact.conversationCount) + ' 个会话</strong><br>今后自动绑定的渠道：' + esc(impact.autoBindingChannels.join("、") || "无") + '<br>所有能使用此 Agent 的会话成员都可以请求它推送；绑定不是仅授权某个群。Chat 不提供推送工具，不计入此范围。</div>';
}
async function openRobotBindings(agentId) {
  const agent = byAgent(agentId);
  if (!agent) { notify("请先保存 Agent，再设置推送目标。", true); return; }
  if (agent.kind !== "local") { notify("QCA 远程 Agent 不支持群机器人推送目标。", true); return; }
  const generation = state.generation;
  state.selectedRobotAgent = agentId; state.robotImpact = null; state.robotBindings = [];
  openResultDialog("AGENT PUSH TARGETS", agent.displayName + " · 推送目标", '<p role="status">正在读取机器人、绑定及影响范围；完成前不能保存。</p>');
  const epoch = editorEpoch;
  try {
    const values = await Promise.all([api("/robots"), api("/robot-bindings?agentId=" + encodeURIComponent(agentId)), api("/robot-bindings/impact?agentId=" + encodeURIComponent(agentId))]);
    guard(generation); if (epoch !== editorEpoch || !dialog.open) return;
    if (values[2].agentId !== agentId || !Number.isInteger(values[2].conversationCount) || !Array.isArray(values[2].autoBindingChannels)) throw new Error("Invalid impact");
    state.robots = values[0]; state.robotsLoaded = true; state.robotsError = ""; state.robotBindings = values[1]; state.robotImpact = values[2];
    const list = state.robotBindings.map(function(binding) {
      const robot = state.robots.find(function(value) { return value.robotId === binding.robotId; });
      return '<article class="object-card"><div class="object-title"><h3>' + esc(robot ? robot.displayName : "机器人已不可用") + '</h3>' + pill(binding.enabled ? "active" : "disabled") + '</div><div class="object-meta"><p>' + (binding.confirmMode === "always" ? '每次请发起人确认' : '明确推送意图时可直接发送') + '</p><p>每人每小时 ' + esc(binding.requesterHourlyQuota) + ' 条 · 每日 ' + esc(binding.dailyCap) + ' 条</p></div><div class="card-actions">' + robotButton("robot-binding-edit", "修改策略", binding.bindingId, true) + robotButton("robot-binding-toggle", binding.enabled ? "停用绑定" : "启用绑定", binding.bindingId, true) + robotButton("robot-binding-unbind", "解绑", binding.bindingId, true) + '</div></article>';
    }).join("");
    openResultDialog("AGENT PUSH TARGETS", agent.displayName + " · 推送目标", robotImpactNote() + '<div class="object-list">' + (list || '<p>尚未绑定群机器人。</p>') + '</div>' + robotButton("robot-binding-add", "添加推送目标", "", true) + robotLinks());
    state.robotPanelEpoch = editorEpoch;
  } catch (error) { guard(generation); if (epoch !== editorEpoch) return; openResultDialog("AGENT PUSH TARGETS", "读取失败", '<p role="alert">无法读取推送目标及影响范围；未开放保存，请重新读取。</p>' + robotButton("agent-robots", "重新读取", agentId)); }
}
function robotPolicyFields(item) {
  return field("confirmMode", "确认策略", item.confirmMode || "intent", { type: "select", choices: choices([{ value: "intent", label: "明确推送意图即可发送" }, { value: "always", label: "每次由发起人确认" }], item.confirmMode || "intent") }) + field("requesterHourlyQuota", "每人每小时上限", item.requesterHourlyQuota || 10, { type: "number", min: 1, max: 1000 }) + field("dailyCap", "绑定每日上限", item.dailyCap || 100, { type: "number", min: 1, max: 10000 });
}
function openRobotForm(kind, data) {
  const item = data || {}, bindingForm = kind === "robot-binding" || kind === "robot-binding-edit";
  if (bindingForm && (!state.robotImpact || state.robotImpact.agentId !== state.selectedRobotAgent)) return;
  clearEditor();
  let fields = "", title = "添加群机器人";
  if (bindingForm) {
    title = kind === "robot-binding" ? "添加推送目标" : "修改推送策略";
    fields = robotImpactNote() + (kind === "robot-binding" ? field("robotId", "群机器人", "", { type: "select", choices: choices(eligibleRobots().map(function(robot) { return { value: robot.robotId, label: robot.displayName }; }), "", "请选择机器人（默认不选择）"), hint: "只列出当前可用且未绑定的机器人。没有可选项时，先去群机器人页添加或修复。" }) : '') + robotPolicyFields(item);
  } else {
    if (kind === "robot-edit") title = "编辑群机器人名称 / 速率";
    if (kind === "robot-rotate") title = "轮换群机器人凭据";
    if (kind !== "robot-rotate") fields = field("displayName", "显示名称", item.displayName || "", { maxLength: 200 }) + field("aliases", "别名（逗号分隔）", (item.aliases || []).join(","), { required: false }) + field("ratePerMinute", "每分钟上限", item.ratePerMinute || 15, { type: "number", min: 1, max: 19 });
    if (kind !== "robot-edit") {
      const mode = item.securityMode === "keyword" ? "keyword" : "sign";
      fields += field("securityMode", "安全模式", mode, { type: "select", choices: choices([{ value: "sign", label: "加签（推荐）" }, { value: "keyword", label: "关键词" }], mode) }) + field("accessToken", kind === "robot-rotate" ? "新的 Webhook / accessToken" : "Webhook / accessToken", "", { type: "password", autocomplete: "new-password", wide: true, hint: "仅输入钉钉自定义机器人的 Webhook 或 accessToken；不会回显。" }) + field(mode === "sign" ? "secret" : "keyword", mode === "sign" ? "SEC 加签密钥" : "安全关键词", "", { type: "password", autocomplete: "new-password", hint: kind === "robot-rotate" ? "必须重新输入新的完整凭据；不能留空沿用。" : "与钉钉机器人的安全设置保持一致。" }) + '<div class="form-note is-wide">保存不会发送消息。切换安全模式、关闭或提交后都会清空凭据；失败后也需要重新输入。</div>';
    }
  }
  dialogTitle.textContent = title; dialogKicker.textContent = "WEBHOOK ROBOT";
  dialogBody.innerHTML = formShell(kind, fields, item.revision).replace('<form ', '<form data-editor-epoch="' + editorEpoch + '" data-object-id="' + esc(item.robotId || item.bindingId || "") + '" data-agent-id="' + esc(bindingForm ? state.selectedRobotAgent : "") + '" ');
  if (!dialog.open) dialog.showModal(); setConnection(!state.stale, state.stale ? "连接中断" : "本地连接正常");
}
function clearRobotSecrets(form) { form.querySelectorAll('input[type="password"]').forEach(function(input) { input.value = ""; input.defaultValue = ""; }); }
function robotNumber(values, key, fallback, max) { const n = Number(values.get(key) || fallback); if (!Number.isInteger(n) || n < 1 || n > max) throw new Error("请检查数值范围。"); return n; }
async function robotWrite(path, method, body, epoch) {
  if (epoch !== editorEpoch || state.busy || state.stale || (!state.user && !state.operator)) return;
  const generation = state.generation; setBusy(true);
  try {
    await api(path, { method: method, body: body }); guard(generation); if (epoch !== editorEpoch) return;
    closeDialog(); const closedEpoch = editorEpoch; await loadRobots(); guard(generation); if (closedEpoch !== editorEpoch) return;
    render(); notify(state.robotsError ? "设置已保存，但列表读取失败；请重新读取，不要重复提交。" : "设置已保存；不会自动发送测试消息。", Boolean(state.robotsError));
  } catch (error) {
    guard(generation); if (epoch !== editorEpoch) return;
    closeDialog(); const closedEpoch = editorEpoch;
    if (error.status === 409) { await loadRobots(); guard(generation); if (closedEpoch !== editorEpoch) return; render(); }
    notify(error.status === 409 ? "对象已变化，请重新打开并核对最新设置后再提交；没有自动重试。" : "操作未完成；请重新读取确认状态后再操作，凭据已清空。", true);
  } finally { if (generation === state.generation) setBusy(false); }
}
async function submitRobotForm(form) {
  guard(Number(form.dataset.generation));
  if (state.busy || state.stale || !dialog.open || Number(form.dataset.editorEpoch) !== editorEpoch || form.dataset.submitted === "yes") return;
  const kind = form.dataset.kind, values = new FormData(form), epoch = editorEpoch, revision = Number(form.dataset.revision), id = form.dataset.objectId;
  let path = "/robots", method = "POST", body;
  try {
    if (kind === "robot-binding" || kind === "robot-binding-edit") {
      const agentId = form.dataset.agentId;
      if (!state.robotImpact || state.robotImpact.agentId !== agentId || !byAgent(agentId) || byAgent(agentId).kind !== "local") throw new Error("请重新读取影响范围。");
      body = { confirmMode: values.get("confirmMode"), requesterHourlyQuota: robotNumber(values, "requesterHourlyQuota", 10, 1000), dailyCap: robotNumber(values, "dailyCap", 100, 10000) };
      if (!["intent", "always"].includes(body.confirmMode)) throw new Error("请选择确认策略。");
      if (kind === "robot-binding") {
        const robotId = values.get("robotId"); if (!eligibleRobots().some(function(robot) { return robot.robotId === robotId; })) throw new Error("请选择当前可用的机器人。");
        body.agentId = agentId; body.robotId = robotId; path = "/robot-bindings";
      } else { path = "/robot-bindings/" + encodeURIComponent(id); method = "PATCH"; body.expectedRevision = revision; }
      if (!window.confirm("确认保存推送策略？所有能使用此 Agent 的会话成员都可以请求推送。当前 " + state.robotImpact.conversationCount + " 个会话；自动绑定渠道：" + (state.robotImpact.autoBindingChannels.join("、") || "无"))) return;
    } else {
      if (kind === "robot-edit" || kind === "robot-create") body = { displayName: String(values.get("displayName") || "").trim(), aliases: String(values.get("aliases") || "").split(/[,，]/).map(function(value) { return value.trim(); }).filter(Boolean), ratePerMinute: robotNumber(values, "ratePerMinute", 15, 19) };
      else body = {};
      if (kind === "robot-edit") { path += "/" + encodeURIComponent(id); method = "PATCH"; body.expectedRevision = revision; }
      else {
        body.securityMode = values.get("securityMode"); if (!["sign", "keyword"].includes(body.securityMode)) throw new Error("请选择安全模式。");
        body.accessToken = String(values.get("accessToken") || "").trim();
        const key = body.securityMode === "sign" ? "secret" : "keyword"; body[key] = String(values.get(key) || "").trim();
        if (!body.accessToken || !body[key]) throw new Error("请输入新的完整凭据。");
        if (kind === "robot-rotate") { path += "/" + encodeURIComponent(id) + "/rotate"; body.expectedRevision = revision; }
      }
    }
  } catch (error) { clearRobotSecrets(form); notify("请检查必填项、数值范围与当前可用目标；凭据已清空。", true); return; }
  finally { clearRobotSecrets(form); ["accessToken", "secret", "keyword"].forEach(function(key) { values.delete(key); }); }
  // Freeze the request before confirmation/network work; the live form is never reread.
  form.dataset.submitted = "yes";
  await robotWrite(path, method, body, epoch);
}
async function robotAction(action, id) {
  const generation = state.generation, actionEpoch = editorEpoch;
  if (action === "robots-refresh") { await loadRobots(); guard(generation); render(); return; }
  if (action === "agent-robots") return openRobotBindings(id);
  if (state.busy || state.stale) return;
  if (action === "robot-create") return openForm("robot-create", null);
  if (action === "robot-edit" || action === "robot-rotate") {
    openResultDialog("WEBHOOK ROBOT", "读取群机器人", '<p role="status">正在读取最新设置…</p>'); const epoch = editorEpoch;
    try { const detail = await api("/robots/" + encodeURIComponent(id)); guard(generation); if (epoch !== editorEpoch) return; openForm(action, detail.robot); }
    catch (error) { guard(generation); if (epoch !== editorEpoch) return; closeDialog(); notify("群机器人读取失败，请重新读取。", true); } return;
  }
  if (action.startsWith("robot-binding-")) {
    if (state.robotPanelEpoch !== editorEpoch || !dialog.open || !state.robotImpact) return;
    if (action === "robot-binding-add") return openForm("robot-binding", null);
    const binding = state.robotBindings.find(function(value) { return value.bindingId === id && value.agentId === state.selectedRobotAgent; }); if (!binding) return;
    if (action === "robot-binding-edit") return openForm("robot-binding-edit", { ...binding, robotId: undefined });
    const body = { expectedRevision: binding.revision };
    if (action === "robot-binding-toggle") { body.enabled = !binding.enabled; return robotWrite("/robot-bindings/" + encodeURIComponent(id), "PATCH", body, editorEpoch); }
    if (action === "robot-binding-unbind" && window.confirm("确认解绑这个推送目标？未发送的请求可能无法继续投递。")) { guard(generation); if (actionEpoch !== editorEpoch) return; return robotWrite("/robot-bindings/" + encodeURIComponent(id) + "/unbind", "POST", body, actionEpoch); }
    return;
  }
  const robot = state.robots.find(function(value) { return value.robotId === id; }); if (!robot || state.robotsError) return;
  if (action === "robot-toggle") return robotWrite("/robots/" + encodeURIComponent(id), "PATCH", { expectedRevision: robot.revision, enabled: !robot.enabled }, editorEpoch);
  if (action === "robot-remove") { const body = { expectedRevision: robot.revision }; if (window.confirm("确认移除“" + robot.displayName + "”？凭据和 Agent 绑定将被删除。")) { guard(generation); if (actionEpoch !== editorEpoch) return; return robotWrite("/robots/" + encodeURIComponent(id) + "/remove", "POST", body, actionEpoch); } return; }
  if (action !== "robot-test" || !robot.enabled || !window.confirm("确认向“" + robot.displayName + "”发送一条真实测试消息？会占用发送额度，不触发 Agent。")) return;
  guard(generation); if (actionEpoch !== editorEpoch || state.busy || state.stale) return;
  setBusy(true); openResultDialog("WEBHOOK TEST", "正在发送测试", '<p role="status">请等待回执；不要重复发送。</p>'); const epoch = editorEpoch;
  try {
    const result = await api("/robots/" + encodeURIComponent(id) + "/test", { method: "POST", body: {} }); guard(generation); if (epoch !== editorEpoch) return;
    const delivered = result.outcome === "delivered", unknown = !["delivered", "transient", "throttled", "rate_limited", "blocked", "robot_rejected", "message_rejected"].includes(result.outcome);
    const reasons = { transient: "暂时失败", throttled: "钉钉限流，进入冷却", rate_limited: "达到每分钟限额", blocked: "机器人仍在冷却", robot_rejected: "机器人被拒绝，请检查或轮换凭据", message_rejected: "消息被拒绝，请检查安全关键词与消息内容" };
    if (result.robot) state.robots = state.robots.map(function(value) { return value.robotId === id ? result.robot : value; });
    openResultDialog("WEBHOOK TEST", delivered ? "测试消息已送达" : unknown ? "结果未知 · 可能已经送达" : "测试消息未送达", '<p>' + esc(delivered ? "钉钉已确认送达。" : unknown ? "请求可能已经送达，请先到群里核对；不会自动重试，避免重复发送。" : reasons[result.outcome]) + '</p>' + (result.message ? '<p>' + esc(robotDetail(result.message)) + '</p>' : ''));
    render();
  } catch (error) { guard(generation); if (epoch !== editorEpoch) return; closeDialog(); notify("测试结果未知，消息可能已经送达；请先到群里核对，不会自动重试。", true); }
  finally { if (generation === state.generation) setBusy(false); }
}
function openForm(kind, data) {
  if (kind.startsWith("robot-")) return openRobotForm(kind, data);
  if (kind === "announcement-edit" && data && data.origin === "agent_request") { notify("请由发起人在原会话确认推送；控制台不能编辑或代为确认。", true); return; }
  clearEditor();
  let title = "设置", kicker = "EDIT", fields = "", revision = data && data.revision;
  if (kind === "provision-provider") { const item = data || {}; const shareInitial = !Boolean(item.providerId) || (item.sharedModels || []).length > 0; title = "Provider provision"; kicker = "PLATFORM PROVISION"; fields = field("providerId", "Provider ID", item.providerId || "", { maxLength: 128 }) + field("label", "名称", item.label || "", { maxLength: 200 }) + field("baseUrl", "Base URL", item.baseUrl || "", { wide: true, maxLength: 2000 }) + field("apiKey", "API Key", "", { type: "password", required: false, maxLength: 8192, autocomplete: "new-password", hint: "无需鉴权的服务可留空；填写后写入平台根 provisions，列表不回显。" }) + field("apiFormat", "格式", item.apiFormat || "openai", { type: "select", choices: choices([{ value: "openai", label: "openai" }, { value: "openai-responses", label: "openai-responses" }, { value: "anthropic", label: "anthropic" }], item.apiFormat || "openai") }) + field("models", "模型列表（逗号分隔）", (item.models || []).join(","), { wide: true, required: false, hint: "登记的模型默认授权分享给账户租户；之后可用“授权分享”调整或收回。" }) + '<div class="field is-wide"><label class="check-card"><input type="checkbox" name="shareModels" data-share-mode="' + (Boolean(item.providerId) ? "edit" : "create") + '" data-share-initial="' + (shareInitial ? "1" : "0") + '"' + (shareInitial ? " checked" : "") + '><strong>授权分享登记的模型</strong><small>勾选：保存后账户租户可使用这些模型；编辑时保持勾选表示维持现有授权，取消勾选则收回分享。</small></label></div>'; }
  else if (kind === "provision-channel") { const item = data || {}; title = "渠道 provision"; kicker = "PLATFORM PROVISION"; fields = field("key", "Key", item.key || "", { maxLength: 128 }) + field("displayName", "名称", item.displayName || "", { maxLength: 200 }) + field("clientId", "Client ID", item.clientId || "", { maxLength: 500 }) + field("robotCode", "Robot Code", item.robotCode || "", { maxLength: 500 }) + field("clientSecret", "Client Secret", "", { type: "password", maxLength: 4096, autocomplete: "new-password", hint: "写入平台根 provisions；列表不回显。" }); }
  else if (kind === "provision-share") { const item = data || {}; title = "授权分享"; kicker = "PLATFORM SHARE"; const shared = item.sharedModels || []; fields = '<input type="hidden" name="providerId" value="' + esc(item.providerId) + '"><div class="field is-wide"><span class="fieldset-label">授权分享的模型</span><div class="check-row">' + (item.models || []).map(function(model) { return '<label class="check-card"><input type="checkbox" name="sharedModel" value="' + esc(model) + '"' + (shared.includes(model) ? " checked" : "") + '><strong>' + esc(model) + '</strong><small>' + esc(item.label || item.providerId) + '</small></label>'; }).join("") + '</div><small>勾选后账户租户可以看到并使用这些模型（经平台代理转发，看不到上游地址与 API Key）；取消勾选即收回。</small></div>'; }
  if (kind === "agent") {
    const item = data || { capabilityPacks: ["assistant"], limits: {}, instructions: builtinAgentInstructions, kind: "local", qcaAgentId: "", qcaEnvironmentId: "" }; title = data ? "编辑可复用 Agent" : "创建可复用 Agent"; kicker = "AGENT DEFINITION";
    const remote = item.kind === "qca";
    fields = agentKindField(item)
      + field("displayName", "名称", item.displayName || "", { hint: "例如：研发小助手" })
      + field("instructions", "行为说明", item.instructions || builtinAgentInstructions, { type: "textarea", wide: true, hint: remote ? "这段会被截到 240 字，作为路由模型判断是否委派时看到的远端执行者摘要。写得越具体，越容易被正确选中。" : "新 Agent 默认使用内置模板；你可以直接修改，已有 Agent 不会随模板更新而改变。" })
      + '<div class="form-note is-wide"><button type="button" class="quiet-button small-button" data-action="agent-reset-instructions">恢复内置模板</button></div>'
      + (remote ? qcaIdentityFields(item) : agentLocalFields(item))
      + '<div class="form-note is-wide">推送目标：' + (remote ? 'QCA 远程 Agent 不支持群机器人推送。' : item.agentId ? '关闭编辑器后，在 Agent 列表点击“推送目标”管理独立绑定。' : '保存后，在 Agent 列表点击“推送目标”绑定群机器人。') + '</div>';
  } else if (kind === "channel-create") {
    title = "接入渠道"; kicker = "CHANNEL CONNECTION";
    fields = field("provider", "渠道类型", "dingtalk", { type: "select", choices: choices([{ value: "dingtalk", label: "钉钉" }, { value: "feishu", label: "飞书" }, { value: "workbench", label: "本地工作台" }, { value: "pzone", label: "PZone" }], "dingtalk") })
      + field("displayName", "连接名称", "", { hint: "自定义名称，方便在 VoxLoom 中识别，不会修改平台账号名。" })
      + '<div class="channel-fields" data-channel-provider="dingtalk">' + channelConnectionFields("dingtalk", {}, false) + '</div>';
  } else if (kind === "channel-configure") {
    title = "设置已接入的" + vendorLabel(data.provider); kicker = "CHANNEL SETTINGS";
    fields = '<input type="hidden" name="connectionId" value="' + esc(data.connectionId) + '">'
      + field("displayName", "连接名称", data.displayName || "")
      + channelConnectionFields(data.provider, data, true)
      + channelPresentationFields(data);
  } else if (kind === "channel-default-agent") {
    const pzone = data.provider === "pzone";
    title = pzone ? "PZone 默认 Agent" : "单聊默认 Agent"; kicker = "CHANNEL BINDING";
    fields = '<input type="hidden" name="connectionId" value="' + esc(data.connectionId) + '">' + field("defaultAgentId", "默认 Agent", data.defaultAgentId || "", { type: "select", required: false, choices: choices(facadeAgents().map(function(a) { return { value: a.agentId, label: a.displayName }; }), data.defaultAgentId, pzone ? "不自动回答 PZone 帖子" : "不自动创建单聊实例") }) + '<div class="form-note">' + (pzone ? "设置后，新的 PZone 帖子在 @bot 时自动绑定这个 Agent。已有会话实例不会被改绑。" : "这只影响新的单聊自动绑定；已有会话实例的绑定不会改变。") + '</div>';
  } else if (kind === "channel-smoke") {
    const conversations = state.discovered.filter(function(item) { return item.connectionId === data.connectionId && item.conversationKind === "group"; });
    title = "渠道冒烟测试"; kicker = "SMOKE TEST";
    fields = '<input type="hidden" name="connectionId" value="' + esc(data.connectionId) + '">' + field("conversationId", "发送到已发现的群", "", { type: "select", required: false, choices: choices(conversations.map(function(item) { return { value: item.conversationId, label: item.displayName || shortId(item.conversationId) }; }), "", conversations.length ? "选择一个群" : "还没有已发现的群") }) + field("userId", "或发送给单个用户", "", { required: false, hint: "二选一：钉钉填员工 UserId，飞书填用户 Open ID，填写则直接单聊发送" }) + '<div class="form-note">测试只会发送一条固定表情消息（🤖👌✨），验证凭据与送达链路，不触发任何 Agent。</div>';
  } else if (kind === "announcement-draft") {
    const agent = byAgent(state.selectedAnnouncementAgent); title = "创建主动广播草稿"; kicker = "AGENT ANNOUNCEMENT";
    const targetFields = state.announcementTargets.map(function(target) { return '<label class="check-card"><input type="checkbox" name="announcementTarget" value="' + esc(target.targetId) + '"><strong>' + esc(target.displayName) + '</strong><small>' + (target.kind === "robot" ? "群机器人 · 单向 Webhook" : (target.conversationKind === "group" ? "群聊" : "单聊") + ' · ' + vendorLabel(target.provider)) + '</small></label>'; }).join("");
    fields = '<input type="hidden" name="agentId" value="' + esc(state.selectedAnnouncementAgent) + '"><div class="field is-wide"><span class="fieldset-label">发送目标（默认不选择）</span><div class="check-row">' + targetFields + '</div></div>' + field("prompt", "告诉 Agent 要发布什么", "", { type: "textarea", wide: true, hint: "请提供版本号、主要变化、更新方式和希望采用的语气。" }) + '<div class="form-note is-wide"><strong>' + esc(agent ? agent.displayName : "Agent") + '</strong> 会先生成草稿，不会立即发送；草稿可编辑，确认发送时还会再次提示。</div>';
  } else if (kind === "announcement-edit") {
    title = "编辑广播预览"; kicker = "ANNOUNCEMENT PREVIEW";
    fields = '<input type="hidden" name="announcementId" value="' + esc(data.announcementId) + '">' + field("body", "将要发送的 Markdown 正文", data.body, { type: "textarea", wide: true }) + '<div class="form-note is-wide">保存只更新草稿；回到列表点击“确认发送”才会进入后台投递。</div>';
  } else if (kind === "provider") {
    const item = data || {}; const isEdit = Boolean(data && data.providerId); title = isEdit ? "编辑 Provider" : "添加 Provider"; kicker = "MODEL PROVIDER";
    fields = (isEdit ? '<input type="hidden" name="providerId" value="' + esc(item.providerId) + '">' + '<div class="field"><span>Provider ID</span><input type="text" value="' + esc(item.providerId) + '" disabled></div>' : field("providerId", "Provider ID", "", { hint: "小写标识，例如 dashscope、openai" })) + field("label", "显示名称", item.label || "", { required: false }) + field("baseUrl", "Base URL", item.base_url || "", { wide: true, hint: "OpenAI 兼容地址填到 /v1；留空使用官方默认", required: false }) + field("apiFormat", "API 格式", item.api_format || "openai", { type: "select", choices: choices([{ value: "openai", label: "OpenAI 兼容" }, { value: "openai-responses", label: "OpenAI Responses" }, { value: "anthropic", label: "Anthropic" }], item.api_format || "openai") }) + field("apiKey", "API Key", "", { type: "password", wide: true, required: false, autocomplete: "new-password", hint: isEdit ? "留空保持现有凭据不变" : "无需鉴权的服务可留空；填写后写入当前帐号的 Runtime 凭据库，页面不会再次显示" });
  } else if (kind === "model-create" || kind === "model-edit") {
    const item = data || {}; const editing = kind === "model-edit";
    title = editing ? "编辑模型" : "手动添加模型"; kicker = "MODEL CATALOG";
    const providerIds = Object.keys((state.models && state.models.providers) || {}).filter(function(id) { return ((state.models && state.models.providers) || {})[id].shared !== true; }).sort();
    const providerChoices = providerIds.map(function(id) { return { value: id, label: id }; });
    const currentProvider = editing ? (item.provider || "") : (item.providerId || "");
    if (currentProvider && !providerIds.includes(currentProvider)) providerChoices.unshift({ value: currentProvider, label: currentProvider + "（不在 Provider 列表中）" });
    const apiFormats = [{ value: "openai", label: "OpenAI 兼容" }, { value: "openai-responses", label: "OpenAI Responses" }, { value: "anthropic", label: "Anthropic" }];
    fields = (editing
      ? '<input type="hidden" name="modelId" value="' + esc(item.modelId || "") + '"><input type="hidden" name="capabilities" value="' + esc((Array.isArray(item.capabilities) ? item.capabilities : []).join(",")) + '"><div class="form-note is-wide">模型 ID <span class="mono">' + esc(item.modelId || "") + '</span> 创建后不可修改；需要换 ID 时新建一条再删除旧条目。</div>'
      : field("modelId", "模型 ID", "", { hint: "目录内唯一标识，例如 dashscope:qwen-max；可以和上游模型名不同，用作短别名" }))
      + field("providerId", "Provider", currentProvider, { type: "select", choices: choices(providerChoices, currentProvider, editing ? "" : "请选择 Provider") })
      + field("upstreamModel", "上游模型名", editing ? (item.model || "") : "", { hint: "Provider 接口里的真实模型名；base url 不提供 /models 时手动填写" })
      + field("label", "显示名称", editing ? (item.label || "") : "", { required: false, hint: "Agent 下拉框和卡片里展示的短名字；留空则显示上游模型名" })
      + field("apiFormat", "模型 API 格式", editing ? (item.api_format || "") : "", { type: "select", required: false, choices: choices(apiFormats, editing ? (item.api_format || "") : "", "自动探测 / 保留已学习值") });
  } else if (kind === "integrations") {
    if (state.operator) return;
    const integration = state.integrations || {}; title = "集成凭据"; kicker = "ACCOUNT INTEGRATIONS";
    fields = field("qcaEndpoint", "QCA HTTPS 地址", integration.qcaEndpoint || "", { type: "url", required: false, wide: true, maxLength: 8192, hint: "仅 HTTPS；不能含用户名、密码、查询参数或片段。留空清除地址。" });
    [["qcaToken", "QCA Token"], ["exaApiKey", "Exa API Key"], ["braveApiKey", "Brave API Key"]].forEach(function(entry) {
      fields += field(entry[0], entry[1], "", { type: "password", required: false, autocomplete: "new-password", maxLength: 8192, hint: (integration[entry[0] + "Configured"] ? "已配置" : "未配置") + " · 留空保留原凭据；填入新值替换。" });
    });
    fields += '<div class="form-note">仅供当前帐号的 QCA 委派和联网搜索使用，不继承平台密钥。保存后会重新连接个人后台服务，可能中断正在执行的任务。</div>';
  } else if (kind === "knowloom-endpoint") { title = "KnowLoom MCP 地址"; kicker = "KNOWLEDGE SOURCE"; fields = field("knowloomMcpUrl", "MCP 地址", (state.settings && state.settings.knowloomMcpUrl) || "", { wide: true, required: false, hint: "留空使用帐号知识服务；填写地址时连接自己的 MCP。" });
  } else if (kind === "dispatch-concurrency") { title = "群聊并发数"; kicker = "DISPATCH"; fields = field("maxConcurrentInbox", "同时处理的消息数", (state.settings && state.settings.maxConcurrentInbox) || 4, { type: "number", min: 1, max: 32, hint: "1–32。同一群里不同人的提问可以并行；同一个人的连续提问仍排队。默认 4。" });
  } else if (kind === "knowloom-query") {
    const kbs = state.knowloomKbs || []; title = "KnowLoom 查询测试"; kicker = "MCP QUERY";
    fields = field("kb", "知识库", data && data.kb || "", kbs.length ? { type: "select", choices: choices(kbs.filter(function(kb) { return kb.queryable; }).map(function(kb) { return { value: kb.kbId, label: kb.name + " · " + kb.kbId }; }), data && data.kb, "请选择知识库") } : { hint: "填写 kb_id、唯一名称或工作区路径" }) + field("mode", "查询模式", "fast", { type: "select", choices: choices([{ value: "fast", label: "fast · 无 LLM 检索" }, { value: "deep", label: "deep · LLM 综合回答" }, { value: "research", label: "research · 深度研究" }], "fast") }) + field("question", "问题", "", { type: "textarea", wide: true });
  } else if (kind === "bind" || kind === "rebind") {
    const isRebind = kind === "rebind"; const item = data || {}; title = isRebind ? "更换实例绑定" : "绑定会话实例"; kicker = "ISOLATED INSTALLATION";
    fields = '<input type="hidden" name="connectionId" value="' + esc(item.connectionId) + '"><input type="hidden" name="conversationId" value="' + esc(item.conversationId) + '"><input type="hidden" name="installationId" value="' + esc(item.installationId || "") + '">' + field("agentId", "可复用 Agent", item.agentId || "", { type: "select", choices: choices(facadeAgents().map(function(a) { return { value: a.agentId, label: a.displayName }; }), item.agentId, "请选择 Agent") }) + field("agentRevisionPolicy", "Agent 修订策略", item.agentRevisionPolicy || "follow_latest", { type: "select", choices: choices([{ value: "follow_latest", label: "跟随 Agent 最新修订" }, { value: "pinned", label: "固定当前修订" }], item.agentRevisionPolicy || "follow_latest") }) + repositoryBindingFields(item) + field("dreamTimeOverride", "梦境时刻覆盖", item.dreamTimeOverride || "", { required: false, hint: "留空继承 Agent 设置；填 none 关闭本会话的梦境；或填 HH:mm 覆盖时刻" }) + '<div class="form-note"><strong>隔离确认：</strong>这个会话会获得独立的知识、动态积累和任务记录，不会看到其他群或单聊的内容。</div>';
  } else if (kind === "workspace") { title = "授权编程空间"; kicker = "LOCAL REPOSITORY"; fields = field("displayName", "显示名称", "") + field("rootPath", state.operator ? "本机代码根目录" : "本帐号代码根目录", data && data.rootPath || "", { wide: true, hint: state.operator ? "必须是已经存在的绝对目录。群成员无法修改这个路径。" : "请在本帐号目录内选择已经存在的项目目录；项目文件可放入此目录。" });
  } else if (kind === "knowledge-import") { const item = data || {}; title = "导入静态知识"; kicker = "KNOWLOOM RELEASE"; const releases = item.releases || []; fields = field("label", "知识名称", item.label || "") + (releases.length ? field("releaseDir", "KnowLoom 发布", releases[0].releaseDir, { type: "select", wide: true, choices: choices(releases.map(function(release) { return { value: release.releaseDir, label: release.buildId + (release.createdAt ? " · " + release.createdAt : "") }; }), releases[0].releaseDir), hint: "来自该知识库 builds/ 目录的不可变发布，导入前会逐文件校验。" }) : field("releaseDir", "KnowLoom 发布目录", item.releaseDir || "", { wide: true, hint: "导入经过校验的只读发布；不会修改来源目录。" }));
  } else if (kind === "candidate-edit") { title = "修改动态积累"; kicker = "KNOWLEDGE CANDIDATE"; fields = '<input type="hidden" name="candidateId" value="' + esc(data.candidateId) + '">' + field("title", "标题", data.title, { wide: true }) + field("content", "内容", data.content, { type: "textarea", wide: true }); }
  dialogTitle.textContent = title; dialogKicker.textContent = kicker; dialogBody.innerHTML = formShell(kind, fields, revision); if (!dialog.open) dialog.showModal(); setConnection(!state.stale, state.stale ? "连接中断 · 保留上次数据" : "本地连接正常");
}
function numberOrNull(value) { const text = String(value || "").trim(); return text ? Number(text) : null; }
function snapshotAgentForm(form) {
  const values = new FormData(form);
  const limits = {};
  ["maxConcurrentTasks", "maxChildAgentsPerTask", "maxTaskRuntimeSeconds", "maxChildRuntimeSeconds", "maxToolCallsPerTask"].forEach(function(name) { limits[name] = numberOrNull(String(values.get(name) || "")); });
  const hasCapabilityInputs = form.querySelector('input[name="assistant"]') !== null;
  const capabilityPacks = hasCapabilityInputs
    ? [values.get("assistant") ? "assistant" : null, values.get("coding") ? "coding" : null].filter(Boolean)
    : ["coding"];
  return {
    displayName: String(values.get("displayName") || ""),
    agentId: form.dataset.objectId || "",
    skills: selectedAgentSkills(form),
    modelId: String(values.get("modelId") || ""),
    thinkingEffort: String(values.get("thinkingEffort") || "") || null,
    instructions: String(values.get("instructions") || ""),
    capabilityPacks: capabilityPacks,
    codingExecutionMode: String(values.get("codingExecutionMode") || "background"),
    pzoneAccess: String(values.get("pzoneAccess") || "off"),
    knowloomKbs: Array.from(form.querySelectorAll('input[name="knowloomKb"]:checked')).map(function(input) { return input.value; }),
    dreamTime: String(values.get("dreamTime") || "").trim() || null,
    discloseKnowledgeSources: Boolean(values.get("discloseKnowledgeSources")),
    discloseCodePaths: Boolean(values.get("discloseCodePaths")),
    limits: limits,
    kind: String(values.get("kind") || "local"),
    qcaAgentId: String(values.get("qcaAgentId") || ""),
    qcaEnvironmentId: String(values.get("qcaEnvironmentId") || ""),
    revision: Number(form.dataset.revision || 0)
  };
}
async function submitForm(form) {
  guard(Number(form.dataset.generation));
  if (form.dataset.kind.startsWith("robot-")) return submitRobotForm(form);
  if (form.dataset.kind === "routine") return submitRoutineForm(form);
  const generation = state.generation;
  if (["invitation-create", "account-reset"].includes(form.dataset.kind)) return submitAccountForm(form);
  const values = new FormData(form); const kind = form.dataset.kind; const revision = Number(form.dataset.revision || 0); let path = "", method = "POST", body = {};
  if (kind === "provision-share") {
    try {
      setBusy(true);
      const models = Array.from(form.querySelectorAll('input[name="sharedModel"]:checked')).map(function(input) { return input.value; });
      await api("/provisions/providers/" + encodeURIComponent(String(values.get("providerId") || "")) + "/share", { method: "POST", body: { models: models } });
      guard(generation); closeDialog(); await ensureProvisions(true); guard(generation); render(); notify("分享授权已更新", false);
    } catch (error) { guard(generation); notify(error.message || "分享授权没有保存", true); } finally { if (generation === state.generation) setBusy(false); }
    return;
  }
  if (kind === "provision-provider" || kind === "provision-channel") {
    try {
      setBusy(true);
      if (kind === "provision-provider") { const body = { providerId: values.get("providerId"), label: values.get("label"), baseUrl: values.get("baseUrl"), apiKey: values.get("apiKey"), apiFormat: values.get("apiFormat") || "openai", models: String(values.get("models") || "").split(",").map(function(item) { return item.trim(); }).filter(Boolean) }; const shareInput = form.querySelector('input[name="shareModels"]'); const shareChecked = values.has("shareModels"); const sharePreserve = shareChecked && shareInput && shareInput.dataset.shareMode === "edit" && shareInput.dataset.shareInitial === "1"; if (!shareChecked) body.sharedModels = []; else if (!sharePreserve) body.sharedModels = body.models; await api("/provisions/providers", { method: "POST", body }); }
      else await api("/provisions/channels", { method: "POST", body: { key: values.get("key"), displayName: values.get("displayName"), clientId: values.get("clientId"), robotCode: values.get("robotCode"), clientSecret: values.get("clientSecret") } });
      guard(generation); closeDialog(); await ensureProvisions(true); guard(generation); render(); notify("Provision 已保存", false);
    } catch (error) { guard(generation); notify(error.message || "Provision 没有保存", true); } finally { if (generation === state.generation) setBusy(false); }
    return;
  }
  if (kind === "agent") {
    const agentKind = values.get("kind") === "qca" ? "qca" : "local";
    const remote = agentKind === "qca";
    const capabilities = remote ? ["coding"] : [values.get("assistant") ? "assistant" : null, values.get("coding") ? "coding" : null].filter(Boolean); if (!capabilities.length) throw new Error("请至少选择一种能力。");
    const selectedKbs = Array.from(form.querySelectorAll('input[name="knowloomKb"]:checked')).map(function(input) { return input.value; });
    const typedKbs = String(values.get("knowloomKbs") || "").split(",").map(function(item) { return item.trim(); }).filter(Boolean);
    body = { displayName: values.get("displayName"), pzoneAccess: remote ? "off" : String(values.get("pzoneAccess") || "off"), modelId: remote ? "qca:remote" : values.get("modelId"), thinkingEffort: remote ? null : (String(values.get("thinkingEffort") || "") || null), instructions: values.get("instructions"), capabilityPacks: capabilities, codingExecutionMode: remote ? "background" : values.get("codingExecutionMode"), knowloomKbs: remote ? [] : (selectedKbs.length ? selectedKbs : typedKbs), dreamTime: remote ? null : (String(values.get("dreamTime") || "").trim() || null), discloseKnowledgeSources: Boolean(values.get("discloseKnowledgeSources")), discloseCodePaths: Boolean(values.get("discloseCodePaths")), limits: remote ? { maxConcurrentTasks: null, maxChildAgentsPerTask: null, maxTaskRuntimeSeconds: null, maxChildRuntimeSeconds: null, maxToolCallsPerTask: null } : { maxConcurrentTasks: numberOrNull(values.get("maxConcurrentTasks")), maxChildAgentsPerTask: numberOrNull(values.get("maxChildAgentsPerTask")), maxTaskRuntimeSeconds: numberOrNull(values.get("maxTaskRuntimeSeconds")), maxChildRuntimeSeconds: numberOrNull(values.get("maxChildRuntimeSeconds")), maxToolCallsPerTask: numberOrNull(values.get("maxToolCallsPerTask")) }, kind: agentKind, qcaAgentId: remote ? values.get("qcaAgentId") : "", qcaEnvironmentId: remote ? values.get("qcaEnvironmentId") : "" };
    body.skills = remote ? [] : selectedAgentSkills(form);
    if (form.dataset.objectId) { path = "/agents/" + encodeURIComponent(form.dataset.objectId); method = "PATCH"; body.expectedRevision = revision; } else path = "/agents";
  } else if (kind === "channel-create") {
    if (values.get("provider") === "pzone") validatePzoneConnection(values);
    path = "/channels"; body = { provider: values.get("provider") || "dingtalk", displayName: values.get("displayName"), clientId: values.get("clientId") || "", robotCode: values.get("robotCode") || "", clientSecret: values.get("clientSecret") || "" };
  } else if (kind === "channel-configure") {
    const current = byChannel(values.get("connectionId"));
    if (!current) throw new Error("渠道已不存在，请刷新后重试。");
    if (current.provider === "pzone") validatePzoneConnection(values);
    path = "/channels/" + encodeURIComponent(values.get("connectionId")); method = "PATCH"; body = channelConfigurationBody(values, current, revision);
  } else if (kind === "channel-default-agent") { path = "/channels/" + encodeURIComponent(values.get("connectionId")) + "/default-agent"; body = { expectedRevision: revision, defaultAgentId: values.get("defaultAgentId") || null };
  } else if (kind === "channel-smoke") {
    const conversationId = values.get("conversationId") || ""; const smokeUserId = values.get("userId") || "";
    if (!conversationId && !smokeUserId) throw new Error("请选择一个群或填写员工 UserId。");
    if (conversationId && smokeUserId) throw new Error("群和 UserId 只能二选一。");
    try { setBusy(true); const result = await api("/channels/" + encodeURIComponent(values.get("connectionId")) + "/smoke", { method: "POST", body: { conversationId: conversationId || null, userId: smokeUserId || null } }); guard(generation); openResultDialog("SMOKE TEST", "固定表情已发送", '<p class="page-intro">已发送 ' + esc(result.message ? result.message.text : "🤖👌✨") + '，回执 <span class="mono">' + esc(result.providerMessageId) + '</span>。请到钉钉或飞书里确认收到。</p>'); notify("冒烟消息已发送", false); } catch (error) { guard(generation); notify(error.message || "冒烟测试失败", true); } finally { if (generation === state.generation) setBusy(false); }
    return;
  } else if (kind === "announcement-draft") {
    const targets = Array.from(form.querySelectorAll('input[name="announcementTarget"]:checked')).map(function(input) { return input.value; });
    if (!targets.length) throw new Error("请至少选择一个发送目标。");
    path = "/announcements/drafts"; body = { commandId: newCommandId(), agentId: values.get("agentId"), targets: targets, prompt: values.get("prompt") };
  } else if (kind === "announcement-edit") {
    const current = state.announcements.find(function(item) { return item.announcementId === values.get("announcementId"); });
    if (current && current.origin === "agent_request") { notify("请由发起人在原会话确认推送。", true); return; }
    path = "/announcements/" + encodeURIComponent(values.get("announcementId")); method = "PATCH"; body = { commandId: newCommandId(), expectedRevision: revision, body: values.get("body") };
  } else if (kind === "integrations") {
    if (state.operator) return;
    const patch = { qcaEndpoint: String(values.get("qcaEndpoint") || "").trim() };
    ["qcaToken", "exaApiKey", "braveApiKey"].forEach(function(key) { const value = String(values.get(key) || "").trim(); if (value) patch[key] = value; });
    try {
      setBusy(true);
      const result = await api("/integrations", { method: "PATCH", body: patch });
      guard(generation); state.integrations = result; state.integrationsError = ""; state.qcaCatalog = null; state.qcaCatalogError = "";
      closeDialog(); render(); notify("集成凭据已保存；个人后台服务将重新连接，正在执行的任务可能中断。", false);
    } catch (error) { guard(generation); notify(error.message || "集成凭据没有保存", true); }
    finally { if (generation === state.generation) setBusy(false); }
    return;
  } else if (kind === "provider" || kind === "model-create" || kind === "model-edit" || kind === "knowloom-endpoint" || kind === "dispatch-concurrency") {
    try {
      setBusy(true);
      if (kind === "provider") await api("/models/providers/" + encodeURIComponent(values.get("providerId")), { method: "PUT", body: { label: values.get("label") || "", baseUrl: values.get("baseUrl") || "", apiKey: values.get("apiKey") || "", apiFormat: values.get("apiFormat") || "openai" } });
      else if (kind === "model-create" || kind === "model-edit") { const capabilities = String(values.get("capabilities") || "").split(",").map(function(cap) { return cap.trim(); }).filter(Boolean); await api("/models/" + encodeURIComponent(values.get("modelId")), { method: "PUT", body: { providerId: values.get("providerId"), upstreamModel: values.get("upstreamModel"), label: values.get("label") || "", apiFormat: values.get("apiFormat") || undefined, ...(capabilities.length ? { capabilities } : {}) } }); }
      else if (kind === "dispatch-concurrency") await api("/settings", { method: "PATCH", body: { maxConcurrentInbox: Number(values.get("maxConcurrentInbox")) } });
      else await api("/settings", { method: "PATCH", body: { knowloomMcpUrl: values.get("knowloomMcpUrl") } });
      guard(generation); closeDialog(); await loadConfig(); guard(generation); render(); notify("配置已保存", false);
    } catch (error) { guard(generation); notify(error.message || "配置没有保存", true); } finally { if (generation === state.generation) setBusy(false); }
    return;
  } else if (kind === "knowloom-query") {
    try { setBusy(true); const query = { question: values.get("question"), kb: values.get("kb") }; const mode = values.get("mode"); if (mode) query.mode = mode; const result = await api("/knowloom/query", { method: "POST", body: query }); guard(generation); openResultDialog("MCP QUERY", "KnowLoom 回答", '<pre class="code-block">' + esc(result.markdown) + '</pre>'); } catch (error) { guard(generation); notify(error.message || "查询失败", true); } finally { if (generation === state.generation) setBusy(false); }
    return;
  } else if (kind === "bind" || kind === "rebind") {
    const selectedAgent = byAgent(values.get("agentId")); const policy = values.get("agentRevisionPolicy");
    const bindings = Array.from(values.entries()).filter(function(entry) { return entry[0].startsWith("repository:") && entry[1] !== "off"; }).map(function(entry) { return { codingWorkspaceId: entry[0].slice(11), accessMode: String(entry[1]), isDefault: false }; });
    const defaultId = bindings.length === 1 ? bindings[0].codingWorkspaceId : String(values.get("defaultRepositoryId") || "");
    if (bindings.length && !bindings.some(function(binding) { return binding.codingWorkspaceId === defaultId; })) { notify("请选择一个已授权的默认仓库", true); return; }
    bindings.forEach(function(binding) { binding.isDefault = binding.codingWorkspaceId === defaultId; });
    body = { agentId: values.get("agentId"), agentRevisionPolicy: policy, pinnedAgentRevision: policy === "pinned" ? selectedAgent.revision : null, repositoryBindings: bindings, dreamTimeOverride: String(values.get("dreamTimeOverride") || "").trim() || null };
    if (kind === "bind") { path = "/installations/bind"; body.connectionId = values.get("connectionId"); body.conversationId = values.get("conversationId"); body.expectedRevision = null; } else { path = "/installations/" + encodeURIComponent(values.get("installationId")) + "/rebind"; body.expectedRevision = revision; }
  } else if (kind === "workspace") { path = "/coding-workspaces"; body = { displayName: values.get("displayName"), rootPath: values.get("rootPath") };
  } else if (kind === "knowledge-import") { path = "/installations/" + encodeURIComponent(state.selectedKnowledgeInstallation) + "/knowledge/import"; body = { label: values.get("label"), releaseDir: values.get("releaseDir") };
  } else if (kind === "candidate-edit") { path = "/installations/" + encodeURIComponent(state.selectedKnowledgeInstallation) + "/knowledge/candidates/" + encodeURIComponent(values.get("candidateId")); method = "PATCH"; body = { expectedRevision: revision, title: values.get("title"), content: values.get("content") }; }
  await mutate(path, method, body, "设置已保存");
}
function conflictSnapshot(form) {
  const kind = form.dataset.kind; let item = null; let summary = "";
  if (kind === "agent") { item = state.agents.find(function(value) { return value.agentId === form.dataset.objectId; }); if (item) summary = "最新名称：" + item.displayName + "；模型：" + item.modelId + "；能力：" + item.capabilityPacks.map(function(value) { return value === "coding" ? "编程" : "问答"; }).join("、"); }
  if (kind === "channel-configure") { const id = new FormData(form).get("connectionId"); item = state.channels.find(function(value) { return value.connectionId === id; }); if (item) summary = "最新名称：" + item.displayName + "；AppKey：" + item.clientId + "；Robot Code：" + item.robotCode + "；问答卡片：" + ((item.streamingCardTemplateId || "").trim() ? "已配置" : (item.provider === "dingtalk" ? "内置默认" : "未配置")) + "；代码卡片：" + ((item.codingCardTemplateId || "").trim() ? "已配置" : (item.provider === "dingtalk" ? ((item.streamingCardTemplateId || "").trim() ? "沿用问答卡片" : "内置默认") : "沿用问答卡片")); }
  if (kind === "rebind") { const id = new FormData(form).get("installationId"); item = state.installations.find(function(value) { return value.installationId === id; }); if (item) summary = "最新 Agent：" + (byAgent(item.agentId) ? byAgent(item.agentId).displayName : shortId(item.agentId)) + "；状态：" + statusLabel(item.state); }
  if (kind === "candidate-edit" && state.knowledge) { const id = new FormData(form).get("candidateId"); item = state.knowledge.dynamicCandidates.find(function(value) { return value.candidateId === id; }); if (item) summary = "最新标题：" + item.title + "；状态：" + statusLabel(item.status); }
  return item && typeof item.revision === "number" ? { revision: item.revision, summary: summary } : null;
}
function showConflictReview() {
  const form = document.querySelector("#editor-form"); if (!form || !dialog.open) return;
  const snapshot = conflictSnapshot(form); if (!snapshot) return;
  const existing = form.querySelector(".conflict-review"); if (existing) existing.remove();
  const note = document.createElement("div"); note.className = "conflict-review";
  const title = document.createElement("strong"); title.textContent = "需要确认最新修订 " + snapshot.revision;
  const detail = document.createElement("span"); detail.textContent = snapshot.summary + "。你尚未保存的输入仍在表单中；请对照后再决定是否继续。";
  const accept = document.createElement("button"); accept.type = "button"; accept.className = "danger-button small-button"; accept.dataset.action = "accept-conflict-revision"; accept.dataset.revision = String(snapshot.revision); accept.textContent = "使用最新修订继续";
  note.append(title, detail, accept); form.querySelector(".form-grid").prepend(note);
}
async function mutate(path, method, body, message) { const generation = state.generation; try { setBusy(true); await api(path, { method: method, body: body }); guard(generation); closeDialog(); await refresh(false); guard(generation); notify(message || "操作已完成", false); } catch (error) { guard(generation); if (error.status === 409) { const taskConflict = Boolean(state.taskDetail && state.taskDetail.task && dialog.open && !document.querySelector("#editor-form")); await refresh(taskConflict); guard(generation); if (taskConflict) openTaskDetail(true); else showConflictReview(); notify("这个对象刚刚发生了变化。请对照最新修订后明确选择是否继续。", true); } else notify(error.message || "操作没有完成", true); } finally { if (generation === state.generation) setBusy(false); } }
function requireConfirm(element) { return !element.dataset.confirm || window.confirm(element.dataset.confirm); }
document.addEventListener("click", async function(event) {
  const generation = state.generation;
  if (!state.user && !state.operator) return;
  try {
  const element = event.target.closest("button"); if (!element) return;
  if (element.dataset.view) { if ((element.dataset.view === "accounts" || element.dataset.view === "provisions") && !state.operator) return; closeDialog(); state.view = element.dataset.view; document.body.classList.remove("menu-open"); const menu = document.querySelector(".menu-button"); if (menu) menu.setAttribute("aria-expanded", "false"); render(); window.scrollTo(0, 0); content.focus({ preventScroll: true }); if (state.view === "knowledge") { await loadKnowledge(); guard(generation); if (state.knowloomKbs === null && !state.knowloomError) await loadKnowloomKbs(); guard(generation); render(); } if (state.view === "tasks") { await loadTasks(); guard(generation); render(); } if (state.view === "announcements") { await loadAnnouncementTargets(); guard(generation); render(); } if (state.view === "robots") { await loadRobots(); guard(generation); render(); } if (state.view === "routines") { await loadRoutines(); guard(generation); render(); } if (state.view === "config") { await loadConfig(); guard(generation); render(); } if (state.view === "accounts") await refreshAccounts(); if (state.view === "provisions") { await ensureProvisions(true); guard(generation); render(); } return; }
  const action = element.dataset.action; if (!action) return;
  if (action === "toggle-menu") { const open = document.body.classList.toggle("menu-open"); element.setAttribute("aria-expanded", String(open)); return; }
  if (action === "close-dialog") { closeDialog(); return; }
  if (action.startsWith("robot-") || action === "robots-refresh" || action === "agent-robots") { await robotAction(action, element.dataset.id); return; }
  if (action.startsWith("routine-") || action.startsWith("routines-")) { await routineAction(action, element.dataset.id); return; }
  if (action.startsWith("account-") || action.startsWith("invitation-") || action === "copy-invitation") {
    try { await accountAction(action, element); } catch (error) { guard(generation); if (error.name !== "AbortError" && !authRejected(error)) notify(error.message || "操作未完成", true); }
    return;
  }
  if (action === "agent-reset-instructions") { const form = element.closest("form"); const instructions = form && form.elements.namedItem("instructions"); if (instructions) { instructions.value = builtinAgentInstructions; instructions.focus(); } return; }
  if (action === "accept-conflict-revision") { const form = element.closest("form"); if (!form) return; form.dataset.revision = element.dataset.revision; element.closest(".conflict-review").remove(); notify("已采用最新修订；再次保存将提交当前表单内容。", false); return; }
  if (action === "accept-task-conflict") { openTaskDetail(false); notify("已采用任务的最新修订；现在可以重新选择操作。", false); return; }
  if (action === "refresh") { await refresh(true); guard(generation); notify("状态已刷新", false); return; }
  if (action === "provisions-refresh") { await ensureProvisions(true); guard(generation); render(); return; }
  if (action === "provision-provider-create") { return openForm("provision-provider", null); }
  if (action === "provision-share") { const item = ((state.provisions && state.provisions.providers) || []).find(function(value) { return value.providerId === element.dataset.id; }); if (item) openForm("provision-share", item); return; }
  if (action === "provision-channel-create") { return openForm("provision-channel", null); }
  if (action === "provision-provider-delete") { return await mutate("/provisions/providers/" + encodeURIComponent(element.dataset.id) + "/delete", "POST", {}, "Provider provision 已删除"); }
  if (action === "provision-channel-delete") { return await mutate("/provisions/channels/" + encodeURIComponent(element.dataset.id) + "/delete", "POST", {}, "渠道 provision 已删除"); }
  if (action === "agent-create") { await ensureModels(); guard(generation); await ensureQcaCatalog(); guard(generation); if (state.knowloomKbs === null) await loadKnowloomKbs(); guard(generation); return openForm("agent", null); }
  if (action === "agent-edit") { await ensureModels(); guard(generation); await ensureQcaCatalog(); guard(generation); if (state.knowloomKbs === null) await loadKnowloomKbs(); guard(generation); const item = state.agents.find(function(a) { return a.agentId === element.dataset.id; }); const catalog = await api("/agents/" + encodeURIComponent(item.agentId) + "/skills"); guard(generation); state.agentSkillCatalog = state.agentSkillCatalog || {}; state.agentSkillCatalog[item.agentId] = catalog.skills; openForm("agent", item); document.querySelector("#editor-form").dataset.objectId = item.agentId; return; }
  if (action === "agent-skill-install") {
    const form = element.closest("form"); const values = new FormData(form); const source = String(values.get("skillSource") || "").trim();
    if (!source) throw new Error("请填写 Skill 来源目录。");
    const draft = snapshotAgentForm(form); const revision = Number(form.dataset.revision); const id = element.dataset.id;
    try { setBusy(true); await api("/agents/" + encodeURIComponent(id) + "/skills", { method: "POST", body: { source: source, force: Boolean(values.get("skillForce")) } }); guard(generation);
      const catalog = await api("/agents/" + encodeURIComponent(id) + "/skills"); guard(generation); state.agentSkillCatalog = state.agentSkillCatalog || {}; state.agentSkillCatalog[id] = catalog.skills;
      openForm("agent", Object.assign({}, draft, { revision: revision })); document.querySelector("#editor-form").dataset.objectId = id; notify("Skill 已安装；请选择启用版本并保存 Agent。", false);
    } finally { if (generation === state.generation) setBusy(false); }
    return;
  }
  if (action === "agent-toggle") { const item = state.agents.find(function(a) { return a.agentId === element.dataset.id; }); return await mutate("/agents/" + encodeURIComponent(item.agentId) + "/" + (item.enabled ? "disable" : "enable"), "POST", { expectedRevision: item.revision }, item.enabled ? "Agent 已停用" : "Agent 已启用"); }
  if (action === "qca-catalog-refresh") { const form = element.closest("form"); if (!form) return; const objectId = form.dataset.objectId || ""; const revision = form.dataset.revision || ""; const snapshot = snapshotAgentForm(form); setBusy(true); try { await ensureQcaCatalog(true); guard(generation); } finally { if (generation === state.generation) setBusy(false); } openForm("agent", snapshot); const rebuilt = document.querySelector("#editor-form"); if (objectId) rebuilt.dataset.objectId = objectId; rebuilt.dataset.revision = revision; return; }
  if (action === "channel-create") return openForm("channel-create", null);
  if (action === "channel-configure") return openForm("channel-configure", state.channels.find(function(c) { return c.connectionId === element.dataset.id; }));
  if (action === "channel-default-agent") return openForm("channel-default-agent", state.channels.find(function(c) { return c.connectionId === element.dataset.id; }));
  if (action === "channel-smoke") return openForm("channel-smoke", state.channels.find(function(c) { return c.connectionId === element.dataset.id; }));
  if (action === "channel-toggle") { const item = state.channels.find(function(c) { return c.connectionId === element.dataset.id; }); return await mutate("/channels/" + encodeURIComponent(item.connectionId) + "/" + (item.enabled ? "disable" : "enable"), "POST", { expectedRevision: item.revision }, item.enabled ? "渠道已停用" : "渠道已启用"); }
  if (action === "bind-open") return openForm("bind", { connectionId: element.dataset.connection, conversationId: element.dataset.conversation });
  if (action === "installation-rebind") return openForm("rebind", byInstallation(element.dataset.id));
  if (action === "dream-journal") { try { const detail = await api("/installations/" + encodeURIComponent(element.dataset.id) + "/dream-journal"); guard(generation); openDreamJournal(detail); } catch (error) { guard(generation); notify(error.message, true); } return; }
  if (action === "installation-command" && requireConfirm(element)) { const item = byInstallation(element.dataset.id); return await mutate("/installations/" + encodeURIComponent(item.installationId) + "/" + element.dataset.command, "POST", { expectedRevision: item.revision }, "会话实例状态已更新"); }
  if (action === "workspace-create") { const workspace = state.operator ? null : await api("/workspace-root"); guard(generation); return openForm("workspace", workspace); }
  if (action === "workspace-toggle") { const item = state.workspaces.find(function(w) { return w.codingWorkspaceId === element.dataset.id; }); return await mutate("/coding-workspaces/" + encodeURIComponent(item.codingWorkspaceId) + "/" + (item.enabled ? "disable" : "enable"), "POST", { expectedRevision: item.revision }, item.enabled ? "编程空间已停用" : "编程空间已启用"); }
  if (action === "announcement-create") { if (!state.announcementTargets.length) { notify("这个 Agent 还没有可发送的会话或群机器人目标。", true); return; } return openForm("announcement-draft", null); }
  if (action === "announcement-edit") { const item = state.announcements.find(function(value) { return value.announcementId === element.dataset.id; }); return openForm("announcement-edit", item); }
  if (action === "announcement-confirm" && requireConfirm(element)) { const item = state.announcements.find(function(value) { return value.announcementId === element.dataset.id; }); if (item && item.origin === "agent_request") { notify("请由发起人在原会话确认推送；控制台不能代为确认。", true); return; } return await mutate("/announcements/" + encodeURIComponent(element.dataset.id) + "/confirm", "POST", { commandId: newCommandId(), expectedRevision: Number(element.dataset.revision) }, "广播已进入后台投递"); }
  if (action === "announcement-retry") {
    const item = state.announcements.find(function(value) { return value.announcementId === element.dataset.id; });
    const target = item && (item.targets || []).find(function(value) { return value.targetId === element.dataset.target; });
    const epoch = editorEpoch, path = "/announcements/" + encodeURIComponent(element.dataset.id) + "/targets/" + encodeURIComponent(element.dataset.target) + "/retry";
    if (state.busy || state.stale || !(target && target.kind === "robot" ? window.confirm(announcementRetryConfirmation(target)) : requireConfirm(element))) return;
    guard(generation); if (epoch !== editorEpoch) return;
    return await mutate(path, "POST", { commandId: newCommandId() }, "目标已重新排队");
  }
  if (action === "knowledge-import") return openForm("knowledge-import", null);
  if (action === "knowloom-refresh") { await loadKnowloomKbs(); guard(generation); render(); return; }
  if (action === "knowloom-query-open") { if (state.knowloomKbs === null) await loadKnowloomKbs(); guard(generation); return openForm("knowloom-query", { kb: element.dataset.kb || "" }); }
  if (action === "kb-import") {
    if (!state.selectedKnowledgeInstallation) { notify("先在上方选择一个会话实例，再导入知识。", true); return; }
    try { setBusy(true); const releases = await api("/knowloom/releases?kbPath=" + encodeURIComponent(element.dataset.path)); guard(generation); if (!releases.length) { notify("这个知识库还没有可导入的发布；先用 knowloom buildup 构建。", true); return; } openForm("knowledge-import", { label: element.dataset.name, releases: releases }); } catch (error) { guard(generation); notify(error.message || "无法读取发布列表", true); } finally { if (generation === state.generation) setBusy(false); }
    return;
  }
  if (action === "config-refresh") { await loadConfig(); guard(generation); render(); notify("配置已重新读取", false); return; }
  if (action === "provider-create") return openForm("provider", null);
  if (action === "provider-edit") { const provider = (state.models && state.models.providers || {})[element.dataset.id] || {}; return openForm("provider", Object.assign({ providerId: element.dataset.id }, provider)); }
  if (action === "provider-delete" && requireConfirm(element)) { try { setBusy(true); await api("/models/providers/" + encodeURIComponent(element.dataset.id) + "/delete", { method: "POST", body: {} }); guard(generation); await loadConfig(); guard(generation); render(); notify("Provider 已删除", false); } catch (error) { guard(generation); notify(error.message || "删除失败", true); } finally { if (generation === state.generation) setBusy(false); } return; }
  if (action === "provider-discover") { try { setBusy(true); notify("正在请求 Provider 的模型列表…", false); const result = await api("/models/providers/" + encodeURIComponent(element.dataset.id) + "/discover", { method: "POST", body: {} }); guard(generation); const models = result.models || []; openResultDialog("MODEL DISCOVERY", "发现 " + models.length + " 个模型", (models.length ? '<div class="object-list">' + models.map(function(item) { return '<article class="object-card"><div class="object-title"><h3>' + esc(item.label || item.upstream_model) + '</h3><p class="mono">' + esc(item.upstream_model) + '</p></div></article>'; }).join("") + '</div>' : '<p class="page-intro">Provider 没有返回模型。</p>') + (models.length ? '<div class="form-actions"><button type="button" class="primary-button" data-action="provider-import" data-id="' + esc(element.dataset.id) + '" data-mutation>导入全部到目录</button></div>' : "")); } catch (error) { guard(generation); notify(error.message || "模型发现失败", true); } finally { if (generation === state.generation) setBusy(false); } return; }
  if (action === "provider-import") { try { setBusy(true); const result = await api("/models/providers/" + encodeURIComponent(element.dataset.id) + "/import", { method: "POST", body: { refresh: false } }); guard(generation); const imported = (result.models || []).filter(function(item) { return item.imported; }).length; closeDialog(); await loadConfig(); guard(generation); render(); notify("导入完成：新增 " + imported + " 个模型", false); } catch (error) { guard(generation); notify(error.message || "导入失败", true); } finally { if (generation === state.generation) setBusy(false); } return; }
  if (action === "model-create") { await ensureModels(); guard(generation); return openForm("model-create", element.dataset.provider ? { providerId: element.dataset.provider } : null); }
  if (action === "model-edit") { await ensureModels(); guard(generation); const model = ((state.models && state.models.catalog) || {})[element.dataset.id] || {}; return openForm("model-edit", Object.assign({ modelId: element.dataset.id }, model)); }
  if (action === "model-test") { try { setBusy(true); notify("正在对模型发起能力探测…", false); const result = await api("/models/" + encodeURIComponent(element.dataset.id) + "/test", { method: "POST", body: {} }); guard(generation); openResultDialog("MODEL TEST", "测试结果 · " + element.dataset.id, '<pre class="code-block">' + esc(JSON.stringify(result, null, 2)) + '</pre>'); await ensureModels(true); } catch (error) { guard(generation); notify(error.message || "模型测试失败", true); } finally { if (generation === state.generation) setBusy(false); } return; }
  if (action === "model-delete" && requireConfirm(element)) { try { setBusy(true); await api("/models/" + encodeURIComponent(element.dataset.id) + "/delete", { method: "POST", body: {} }); guard(generation); await loadConfig(); guard(generation); render(); notify("模型已删除", false); } catch (error) { guard(generation); notify(error.message || "删除失败", true); } finally { if (generation === state.generation) setBusy(false); } return; }
  if (action === "integrations" && !state.operator) return openForm("integrations", null);
  if (action === "knowloom-endpoint") return openForm("knowloom-endpoint", null);
  if (action === "dispatch-concurrency") return openForm("dispatch-concurrency", null);
  if (action === "bundle-disable" && requireConfirm(element)) return await mutate("/installations/" + encodeURIComponent(state.selectedKnowledgeInstallation) + "/knowledge/bundles/" + encodeURIComponent(element.dataset.id) + "/disable", "POST", { expectedRevision: Number(element.dataset.revision) }, "静态知识已停用");
  if (action === "candidate-edit") return openForm("candidate-edit", state.knowledge.dynamicCandidates.find(function(item) { return item.candidateId === element.dataset.id; }));
  if (action === "candidate-command" && requireConfirm(element)) return await mutate("/installations/" + encodeURIComponent(state.selectedKnowledgeInstallation) + "/knowledge/candidates/" + encodeURIComponent(element.dataset.id) + "/" + element.dataset.command, "POST", { expectedRevision: Number(element.dataset.revision) }, element.dataset.command === "confirm" ? "知识已确认并立即生效" : "这条积累已暂不采用");
  if (action === "task-detail") { try { const detail = await api("/tasks/" + encodeURIComponent(element.dataset.id)); guard(generation); state.taskDetail = detail; openTaskDetail(); } catch (error) { guard(generation); notify(error.message, true); } return; }
  if ((action === "task-cancel" || action === "task-retry") && requireConfirm(element)) { const task = state.taskDetail.task; const attempts = state.taskDetail.attempts || []; const latest = attempts[attempts.length - 1] && attempts[attempts.length - 1].attempt; if (!latest) throw new Error("任务缺少可操作的尝试记录"); return await mutate("/tasks/" + encodeURIComponent(task.taskId) + "/" + (action === "task-cancel" ? "cancel" : "retry"), "POST", { expectedRevision: task.revision, expectedAttemptId: latest.attemptId, expectedAttemptRevision: latest.revision }, action === "task-cancel" ? "已请求取消任务" : "已创建重试尝试"); }
  } catch (error) { if (generation === state.generation && error.name !== "AbortError" && !authRejected(error)) notify(error.message || "操作未完成", true); }
});
document.addEventListener("change", async function(event) { const generation = state.generation; if (!state.user && !state.operator) return; try { if (event.target.closest("form") && event.target.closest("form").dataset.kind === "routine") { await routineChanged(event); return; } if (event.target.name === "securityMode") { const form = event.target.closest("form"); if (form && ["robot-create", "robot-rotate"].includes(form.dataset.kind)) { guard(Number(form.dataset.generation)); if (state.busy || Number(form.dataset.editorEpoch) !== editorEpoch) return; const values = new FormData(form); const item = { robotId: form.dataset.objectId, revision: Number(form.dataset.revision), displayName: values.get("displayName"), aliases: String(values.get("aliases") || "").split(/[,，]/).map(function(value) { return value.trim(); }).filter(Boolean), ratePerMinute: Number(values.get("ratePerMinute") || 15), securityMode: event.target.value }; clearRobotSecrets(form); openForm(form.dataset.kind, item); return; } } if (event.target.name === "provider" && event.target.closest('form[data-kind="channel-create"]')) { changeChannelProvider(event.target.closest("form"), event.target.value); return; } if (event.target.dataset && event.target.dataset.action === "installation-reply-mode") { const item = byInstallation(event.target.dataset.id); const mode = event.target.checked ? "adaptive" : "mention_only"; await mutate("/installations/" + encodeURIComponent(item.installationId) + "/reply-mode", "POST", { replyMode: mode, expectedRevision: item.revision }, mode === "adaptive" ? "已切换为自适应回复" : "已切换为仅 @ 回复"); return; } if (event.target.dataset && event.target.dataset.action === "installation-web-access") { const item = byInstallation(event.target.dataset.id); await mutate("/installations/" + encodeURIComponent(item.installationId) + "/web-access", "POST", { enabled: event.target.checked, expectedRevision: item.revision }, event.target.checked ? "已开启网页搜索" : "已关闭网页搜索"); return; } if (event.target.name === "modelId") { const form = event.target.closest("form"); if (form && form.dataset.kind === "agent") { const snapshot = snapshotAgentForm(form); snapshot.modelId = event.target.value; const profiles = (state.models && state.models.reasoningProfiles) || {}; const profile = profiles[snapshot.modelId]; if (!profile || !Array.isArray(profile.levels) || !profile.levels.includes(snapshot.thinkingEffort)) snapshot.thinkingEffort = null; openForm("agent", snapshot); const rebuilt = document.querySelector("#editor-form"); rebuilt.dataset.objectId = form.dataset.objectId || ""; rebuilt.dataset.revision = form.dataset.revision || ""; return; } } if (event.target.id === "agent-kind") { const form = event.target.closest("form"); if (!form) return; const objectId = form.dataset.objectId || ""; const revision = form.dataset.revision || ""; const snapshot = snapshotAgentForm(form); snapshot.kind = event.target.value; openForm("agent", snapshot); const rebuilt = document.querySelector("#editor-form"); if (objectId) rebuilt.dataset.objectId = objectId; rebuilt.dataset.revision = revision; return; } if (event.target.id === "knowledge-installation") { state.selectedKnowledgeInstallation = event.target.value; await loadKnowledge(); guard(generation); render(); } if (event.target.id === "task-installation") { state.selectedTaskInstallation = event.target.value; await loadTasks(); guard(generation); render(); } if (event.target.id === "announcement-agent") { state.selectedAnnouncementAgent = event.target.value; await loadAnnouncementTargets(); guard(generation); render(); } } catch (error) { if (generation === state.generation && error.name !== "AbortError" && !authRejected(error)) notify(error.message || "操作未完成", true); } });
document.addEventListener("input", function(event) { const form = event.target.closest("form"); if (!routineFormCurrent(form)) return; if (["timezone", "at", "everyMinutes", "startAt", "time"].includes(event.target.name)) { state.routinePreview = null; state.routineEditor.previewEpoch += 1; } syncRoutineSave(); });
dialogBody.addEventListener("submit", async function(event) { const generation = state.generation; event.preventDefault(); if ((!state.user && !state.operator) || !event.target.reportValidity()) return; try { await submitForm(event.target); } catch (error) { if (generation === state.generation && error.name !== "AbortError" && !authRejected(error)) notify(error.message || "请检查输入", true); } });
dialog.addEventListener("click", function(event) { if (event.target === dialog) closeDialog(); });
dialog.addEventListener("close", function() { if (!dialog.open) clearEditor(); });
dialog.addEventListener("cancel", function(event) { event.preventDefault(); closeDialog(); });
document.addEventListener("visibilitychange", function() { if (document.hidden) clearTimeout(state.pollTimer); else if (state.user || state.operator) { const generation = state.generation; refresh(false).catch(function(error) { if (generation === state.generation && error.name !== "AbortError" && !authRejected(error)) notify(error.message, true); }); schedulePoll(); } });
function openDreamJournal(detail) {
  dialogKicker.textContent = "DREAM JOURNAL"; dialogTitle.textContent = "自省日志 " + shortId(detail.installationId);
  const stateLine = detail.dreamState && detail.dreamState.lastDreamDay ? '<div class="chip-row"><span class="chip">最近梦境日 ' + esc(detail.dreamState.lastDreamDay) + '</span></div>' : "";
  const entries = (detail.journal || []).length ? (detail.journal || []).map(function(item) { return '<section class="detail-block"><h3>' + esc(item.dreamDay) + ' ' + pill(item.status) + '</h3><div class="detail-grid"><div class="datum"><label>消息范围</label><p>' + esc(when(item.rangeStartAt)) + ' → ' + esc(when(item.rangeEndAt)) + '</p></div><div class="datum"><label>消息 / 分段</label><p>' + item.messageCount + ' 条 · ' + item.chunkCount + ' 段</p></div><div class="datum"><label>沉淀知识</label><p>' + item.entryCount + ' 条</p></div><div class="datum"><label>记录时间</label><p>' + esc(when(item.createdAt)) + '</p></div>' + (item.summary ? '<div class="datum is-wide"><label>自省摘要</label><p>' + esc(item.summary) + '</p></div>' : "") + (item.errorText ? '<div class="datum is-wide"><label>失败详情</label><p>' + esc(item.errorText) + '</p></div>' : "") + '</div></section>'; }).join("") : '<section class="detail-block"><p>还没有自省记录。到达配置的梦境时刻后，Agent 会回顾增量聊天并在这里留下日志。</p></section>';
  dialogBody.innerHTML = '<div class="detail-sheet">' + stateLine + entries + '<div class="form-actions"><button type="button" class="quiet-button" data-action="close-dialog">关闭</button></div></div>'; if (!dialog.open) dialog.showModal();
}
function openTaskDetail(conflict) {
  const detail = state.taskDetail; const task = detail.task; const incident = detail.incidentTimeline || {}; const execution = incident.execution || {}; const delivery = incident.delivery || {}; const projection = incident.projection || {}; dialogKicker.textContent = "TASK INCIDENT TIMELINE"; dialogTitle.textContent = "任务 " + shortId(task.taskId); const canCancel = task.status === "queued" || task.status === "running"; const canRetry = task.status === "failed";
  const quality = execution.quality === "with_gaps" ? "with gaps" : execution.quality; const lifecycleSummary = statusLabel(execution.lifecycle || task.status) + (quality ? " · " + quality : "");
  const latestAttempt = (detail.attempts || []).slice(-1)[0];
  const repositoryRows = latestAttempt && latestAttempt.authority && latestAttempt.authority.repositories || [];
  const resultRun = latestAttempt && (latestAttempt.runs || []).filter(function(run) { return run.role === "parent" && run.receipt && run.receipt.repositoryResults; }).slice(-1)[0];
  const repositoryResults = resultRun ? resultRun.receipt.repositoryResults : [];
  const repositorySection = repositoryRows.length ? '<section class="detail-block"><h3>各仓库进度</h3><div class="detail-grid">' + repositoryRows.map(function(repository) {
    const result = repositoryResults.find(function(value) { return value.repositoryId === repository.repositoryId; });
    return '<div class="datum"><label>' + esc(repository.displayName) + (repository.isDefault ? ' · 默认' : '') + '</label><p>' + esc(repository.accessMode === "read_only" ? "只读" : "允许修改") + ' · ' + esc(result ? statusLabel(result.status) : "待执行") + '</p>' + (result ? '<p>' + esc(result.summary) + '</p>' : '') + '</div>';
  }).join("") + '</div></section>' : "";
  const outcome = (task.resultText ? '<section class="detail-block"><h3>执行结果</h3><pre class="code-block">' + esc(task.resultText) + '</pre></section>' : "") + (task.errorText ? '<section class="detail-block"><h3>失败详情</h3><pre class="code-block">' + esc(task.errorText) + '</pre></section>' : "");
  const timeline = (incident.events || []).map(function(item) { return { position: item.globalPosition, event: item.eventType, occurredAt: when(item.occurredAt), causation: item.causationEventId ? shortId(item.causationEventId) : "起点" }; });
  const conflictReview = conflict ? '<div class="conflict-review" role="alert"><strong>任务已变化，请先核对最新状态</strong><span>已重新读取修订 ' + task.revision + '。取消或重试不会自动执行；确认采用这份最新状态后才会重新开放操作。</span><button type="button" class="danger-button small-button" data-action="accept-task-conflict">使用最新修订继续</button></div>' : "";
  dialogBody.innerHTML = '<div class="detail-sheet">' + conflictReview + '<div class="chip-row">' + pill(task.status) + '<span class="chip">' + esc(lifecycleSummary) + '</span><span class="chip">尝试 ' + task.attemptCount + '</span></div><section class="detail-block"><h3>发起人与要求</h3><div class="detail-grid"><div class="datum"><label>发起人</label><p>' + esc(task.actorDisplayName || task.actorId) + '</p></div><div class="datum"><label>发起会话</label><p>' + esc(shortId(task.installationId)) + '</p></div><div class="datum is-wide"><label>原始要求</label><p>' + esc(task.request) + '</p></div></div></section><section class="detail-block"><h3>执行与投递</h3><div class="detail-grid"><div class="datum"><label>执行终态</label><p>' + esc(lifecycleSummary) + '</p></div><div class="datum"><label>接单回应</label><p>' + esc(statusLabel(delivery.acceptance)) + '</p></div><div class="datum"><label>完成交付方式 / 结果回应</label><p>' + esc(statusLabel(delivery.terminal)) + '</p></div><div class="datum"><label>消息协议</label><p>v' + esc(task.messageProtocolVersion) + '</p></div><div class="datum"><label>事件投影</label><p>' + (projection.divergent ? "需要重建" : "一致") + ' · lag ' + esc(projection.lag || 0) + '</p></div><div class="datum"><label>开始时间</label><p>' + esc(when(task.startedAt)) + '</p></div><div class="datum"><label>完成时间</label><p>' + esc(when(task.completedAt)) + '</p></div></div></section>' + repositorySection + outcome + '<section class="detail-block"><h3>交付效果状态 · 不可变尝试与交付</h3><pre class="code-block">' + esc(JSON.stringify(detail.attempts || [], null, 2)) + '</pre></section><section class="detail-block"><h3>因果事件脉络</h3><pre class="code-block">' + esc(JSON.stringify(timeline, null, 2)) + '</pre></section><div class="form-actions">' + (!conflict && canCancel ? '<button type="button" class="danger-button" data-action="task-cancel" data-confirm="确定请求取消这个任务吗？" data-mutation>取消任务</button>' : "") + (!conflict && canRetry ? '<button type="button" class="secondary-button" data-action="task-retry" data-confirm="确定为这个任务创建一次新尝试吗？" data-mutation>重试任务</button>' : "") + '<button type="button" class="quiet-button" data-action="close-dialog">关闭</button></div></div>'; if (!dialog.open) dialog.showModal();
}
async function boot(expectedMode) {
  const generation = state.generation;
  const authentication = activeAuthentication && activeAuthentication.generation === generation ? activeAuthentication : null;
  const session = await api("/session"); guard(generation);
  if (authentication) guardAuthentication(authentication);
  if (expectedMode && Boolean(session.operator) !== (expectedMode === "operator")) {
    abandonSession("登录身份发生变化，请重新选择登录方式。");
    throw new DOMException("登录身份已变化", "AbortError");
  }
  state.user = session.user || null; state.operator = Boolean(session.operator);
  if (!state.operator) state.token = "";
  renderIdentity();
  await loadBase(); guard(generation);
  if (authentication) guardAuthentication(authentication);
  hideLogin(); setConnection(true, "本地连接正常"); render(); schedulePoll();
}
async function restoreSession() {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("token") || "";
  if (fromHash) history.replaceState(null, "", location.pathname + location.search);
  clearSession(); setAuthMode(fromHash ? "operator" : "login");
  const authentication = captureAuthentication(Boolean(fromHash));
  if (!authentication) return;
  const savedMode = fromHash ? "" : authentication.savedMode, savedToken = fromHash ? "" : readStoredToken();
  const savedRecord = fromHash ? "" : authentication.savedRecord;
  const legacyToken = savedMode === "" ? savedToken : "";
  const candidate = fromHash || (savedMode === "operator" ? savedToken : "");
  const expectedMode = candidate ? "operator" : "account";
  setAuthMode(expectedMode === "operator" ? "operator" : "login");
  if (!fromHash && savedMode === "signed_out") { showLogin(); return; }
  if (!fromHash && savedMode === "operator" && !candidate) { setAuthMode("operator"); showLogin("本机未能读取保存的操作者令牌，请重新提供。"); return; }
  const generation = state.generation; authBusy(true);
  try {
    if (!fromHash && (savedRecord || authentication.epoch)) {
      const matches = await savedLoginMatches(savedRecord, savedMode, candidate, authentication);
      guardAuthentication(authentication);
      if (!matches) { showLogin("保存的登录已被注销或发生变化，请显式选择登录方式。"); return; }
    }
    guardAuthentication(authentication);
    state.operator = expectedMode === "operator"; state.token = candidate;
    await boot(expectedMode); guardAuthentication(authentication);
    if (fromHash || savedMode === "") {
      await rememberAuthenticatedMode(expectedMode, candidate, authentication); guardAuthentication(authentication);
    }
    loginInput.value = "";
  } catch (error) {
    if (authRejected(error) && state.generation === generation + 1 && !state.user && authenticationStorageMatches(authentication) === true) {
      if (!fromHash && savedMode === "" && legacyToken) {
        if (storeToken(legacyToken)) showLogin("本机有保存的操作者令牌；如需恢复，请显式选择操作者登录，无需重新粘贴。");
        else showLogin("登录已失效，且无法恢复本机保存的操作者令牌；请显式选择登录方式并重新提供凭据。");
      } else if (expectedMode === "operator") showLogin("操作者令牌无效或已失效，请重新确认。");
      else showLogin(savedMode === "account" ? "登录已失效，请重新登录。" : "");
    } else if (generation === state.generation && error.name !== "AbortError") showLogin(error.message || "无法恢复登录，请稍后重试。");
  } finally { if (generation === state.generation) authBusy(false); }
}
function logoutContextCurrent(context) { return pendingLogout === context && context.generation === state.generation; }
function logoutStorageUnchanged(context) {
  const epoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY), record = readStorage(SAVED_LOGIN_EPOCH_STORAGE_KEY), mode = readAuthMode();
  if (epoch === null || record === null || mode === null) return null;
  return epoch === context.observedEpoch && record === context.savedRecord && mode === context.savedMode;
}
function persistLogout(context) {
  const epochStored = writeStorage(LOGOUT_EPOCH_STORAGE_KEY, context.epoch);
  observedLogoutEpoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY);
  const modeStored = writeAuthMode("signed_out"), tokenCleared = storeToken("");
  let recordCleared = false;
  try { window.localStorage.removeItem(SAVED_LOGIN_EPOCH_STORAGE_KEY); recordCleared = true; } catch (error) {}
  context.observedEpoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY);
  context.savedRecord = readStorage(SAVED_LOGIN_EPOCH_STORAGE_KEY);
  context.savedMode = readAuthMode();
  return epochStored && context.observedEpoch === context.epoch && modeStored && tokenCleared && recordCleared;
}
async function completeLogout(context, retry) {
  if (!logoutContextCurrent(context) || context.busy) return;
  if (retry) {
    if (!context.accountId || context.serverConfirmed) { discardLogoutRetry(); return; }
    const unchanged = logoutStorageUnchanged(context);
    if (unchanged === null) { discardLogoutRetry(); showLogin("无法读取本机注销状态；" + STORAGE_WARNING); return; }
    if (!unchanged) { discardLogoutRetry(); return; }
  }
  context.busy = true; authBusy(true); logoutRetry.disabled = true;
  const storageWarning = context.storageConfirmed ? "" : STORAGE_WARNING;
  try {
    // Retries only send the original account-guarded request; shared storage and its snapshot stay untouched.
    await api("/api/auth/v1/logout", { method: "POST", body: {}, accountId: context.accountId, preserveSession: true });
    if (!logoutContextCurrent(context)) return;
    const unchanged = logoutStorageUnchanged(context);
    if (unchanged === false) { discardLogoutRetry(); return; }
    context.serverConfirmed = true;
    discardLogoutRetry();
    showLogin(unchanged === null ? "退出请求已完成，但无法读取本机注销状态；" + STORAGE_WARNING : storageWarning ? "退出请求已完成，但" + storageWarning : "已退出登录。");
  } catch (error) {
    if (!logoutContextCurrent(context) || error.name === "AbortError") return;
    const unchanged = logoutStorageUnchanged(context);
    if (unchanged === false) { discardLogoutRetry(); return; }
    if (error.code === "account_changed" || error.status === 401) {
      discardLogoutRetry(); showLogin("帐号已变化或原会话已失效；旧退出重试已停止，不会退出其他帐号。" + storageWarning);
    } else if (!context.accountId) {
      discardLogoutRetry(); showLogin("服务器退出未确认；未知原帐号，无法安全重试。请手动清理本站浏览数据。" + storageWarning);
    } else if (unchanged === null) {
      discardLogoutRetry(); showLogin("退出请求未确认，且无法读取本机注销状态；" + STORAGE_WARNING);
    } else showLogin("退出请求未确认，请检查网络后再次退出。" + storageWarning);
  } finally {
    if (context.generation === state.generation) {
      context.busy = false; authBusy(false); logoutRetry.disabled = false;
      if (pendingLogout === context && context.accountId && !context.serverConfirmed) { logoutRetry.hidden = false; logoutRetry.textContent = "重试退出"; }
    }
  }
}
async function logout() {
  const accountId = state.user && state.user.userId;
  clearSession(); setAuthMode("login");
  // No credentials are retained for retry. A retry never derives its target from a later state.user.
  const context = { accountId: accountId, generation: state.generation, epoch: newCommandId(), serverConfirmed: false, busy: false };
  pendingLogout = context;
  context.storageConfirmed = persistLogout(context);
  await completeLogout(context, false);
}
logoutRetry.addEventListener("click", function() { return pendingLogout ? completeLogout(pendingLogout, true) : undefined; });
if (window.addEventListener) window.addEventListener("storage", function(event) {
  if (event.storageArea && event.storageArea !== window.localStorage) return;
  if (event.key === LOGOUT_EPOCH_STORAGE_KEY || event.key === null) {
    const epoch = readStorage(LOGOUT_EPOCH_STORAGE_KEY);
    // Storage events may arrive after a new explicit login; compare current storage, never event.newValue.
    if (epoch !== null && epoch === observedLogoutEpoch) return;
    observedLogoutEpoch = epoch;
    discardLogoutRetry(); clearSession(); setAuthMode("login");
    showLogin(epoch === null ? "无法读取本机注销状态；已停止登录。" : "其他窗口已退出登录，请重新选择登录方式。");
  } else if (pendingLogout && (event.key === AUTH_MODE_STORAGE_KEY || event.key === SAVED_LOGIN_EPOCH_STORAGE_KEY) && !logoutStorageUnchanged(pendingLogout)) discardLogoutRetry();
});
document.querySelector("#logout").addEventListener("click", logout);
document.querySelector("#register-toggle").addEventListener("click", function() { setAuthMode(state.authMode === "register" ? "login" : "register"); });
document.querySelector("#operator-toggle").addEventListener("click", function() { setAuthMode(state.authMode === "operator" ? "login" : "operator"); });
loginForm.addEventListener("submit", async function(event) {
  event.preventDefault();
  if (document.querySelector("#login-submit").disabled || !loginForm.reportValidity()) return;
  const mode = state.authMode, candidate = loginInput.value.trim(), body = authenticationBody(new FormData(loginForm), mode);
  if (mode === "register" && body.password.length < 10) { showLogin("密码至少需要 10 个字符"); return; }
  discardLogoutRetry(); clearSession(); const generation = state.generation;
  const authentication = captureAuthentication();
  if (!authentication) return;
  authBusy(true);
  try {
    if (mode === "operator") { state.operator = true; state.token = candidate; }
    else { await api("/api/auth/v1/" + (mode === "register" ? "register" : "login"), { method: "POST", body: body }); guardAuthentication(authentication); }
    const expectedMode = mode === "operator" ? "operator" : "account";
    await boot(expectedMode); guardAuthentication(authentication);
    await rememberAuthenticatedMode(expectedMode, candidate, authentication); guardAuthentication(authentication);
    loginForm.reset();
  } catch (error) {
    if (generation === state.generation && error.name !== "AbortError" && !authRejected(error)) showLogin(error.message || "无法进入控制台");
  } finally {
    if (generation === state.generation) { document.querySelector("#login-password").value = ""; loginInput.value = ""; authBusy(false); }
  }
});
restoreSession();
`;
