import { workbenchMarkdownBrowserSource } from "./markdown.ts";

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
  <div class="login-veil" id="login-veil" hidden>
    <form class="login-card" id="login-form">
      <p class="eyebrow">LOCAL APP</p>
      <h1>进入 VoxLoom</h1>
      <p class="hint" id="login-hint">粘贴启动链接中的访问令牌。输入一次后会保存在这台浏览器上。</p>
      <label><span>访问令牌</span><input id="login-token" name="token" type="password" autocomplete="off" spellcheck="false" placeholder="voxloom…"></label>
      <button type="submit">进入工作台</button>
    </form>
  </div>
  <div class="shell">
    <aside class="rail" aria-label="会话列表">
      <label class="search"><span class="sr">搜索</span><input id="search" type="search" placeholder="搜索" autocomplete="off"></label>
      <div class="thread-list" id="thread-list"></div>
      <div class="rail-foot">
        <div class="plugin-row" id="plugin-row"><span class="plug" aria-hidden="true">⌁</span><span>插件</span></div>
        <div class="who"><span class="avatar local" aria-hidden="true">本</span><span>本地操作者</span></div>
      </div>
    </aside>
    <main class="stage">
      <header class="stage-head" id="stage-head">
        <div class="stage-identity" id="stage-identity">
          <span class="avatar" id="stage-avatar" aria-hidden="true">·</span>
          <div class="stage-copy">
            <strong id="stage-title">选择一个 Agent</strong>
            <small id="stage-status"></small>
          </div>
        </div>
        <div class="team-chips" id="team-chips"></div>
        <div class="busy-bar" aria-hidden="true"></div>
      </header>
      <section class="transcript" id="transcript" aria-live="polite"></section>
      <form class="composer" id="composer">
        <button type="button" class="icon-btn" disabled title="附件稍后支持" aria-label="附件">+</button>
        <textarea id="draft" rows="1" placeholder="先选择一个 Agent" disabled></textarea>
        <button type="submit" class="icon-btn send" id="send" disabled aria-label="发送">↑</button>
      </form>
    </main>
  </div>
  <script type="module" src="/assets/workbench.js"></script>
</body>
</html>`;

export const WORKBENCH_CSS = `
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
.rail-foot { border-top: 1px solid var(--line); padding: .85rem; display: grid; gap: .75rem; }
.plugin-row, .who { display: flex; gap: .7rem; align-items: center; color: var(--muted); font-size: .9rem; }
.plug { width: 2.1rem; height: 2.1rem; display: grid; place-items: center; border-radius: .7rem; background: #222; color: var(--ink); }
.stage { display: grid; grid-template-rows: auto 1fr auto; min-width: 0; min-height: 0; background: var(--bg); }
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
@media (max-width: 720px) {
  .shell { grid-template-columns: 1fr; }
  .rail { display: none; }
  .composer, .transcript { padding-left: 1rem; padding-right: 1rem; margin-left: .6rem; margin-right: .6rem; }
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
const teamChips = document.querySelector("#team-chips");

const state = {
  token: "",
  agents: [],
  connectionId: "",
  selectedAgentId: "",
  messages: [],
  stream: null,
  activity: null,
  abort: null,
  filter: "",
};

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
function avatarStyle(id) { return "background: hsl(" + hue(id) + " 62% 62%)"; }
function mark(name) { return esc(String(name || "·").slice(0, 1)); }
/*WORKBENCH_MARKDOWN*/
function storeToken(value) {
  if (value) window.localStorage.setItem(TOKEN_KEY, value);
  else window.localStorage.removeItem(TOKEN_KEY);
}
function readStoredToken() { return window.localStorage.getItem(TOKEN_KEY) || ""; }
function showLogin(message) {
  loginHint.textContent = message || "粘贴启动链接中的访问令牌。输入一次后会保存在这台浏览器上。";
  loginHint.classList.toggle("is-error", Boolean(message));
  loginVeil.hidden = false;
  loginInput.value = "";
  loginInput.focus();
}
function hideLogin() { loginVeil.hidden = true; }

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function api(path, options) {
  options = options || {};
  const headers = { Authorization: "Bearer " + state.token };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/workbench/v1" + path, {
    method: options.method || "GET",
    headers: headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
  });
  if (response.status === 401) throw new ApiError(401, "访问令牌无效");
  if (options.stream) return response;
  const payload = await response.json().catch(function() { return {}; });
  if (!response.ok) throw new ApiError(response.status, payload.message || "请求失败");
  return payload;
}

function selectedAgent() {
  return state.agents.find(function(item) { return item.agentId === state.selectedAgentId; }) || null;
}
function hasVisibleAnswer(content) {
  const text = String(content || "").trim();
  return text !== "" && text !== "正在整理答案…";
}
function isBusy() {
  if (state.activity) return true;
  return Boolean(state.stream && !hasVisibleAnswer(state.stream.content));
}
function thinkingMarkup(name, label) {
  return '<article class="msg is-bot is-pending"><div class="meta">' + esc(name) +
    " · " + esc(label) + '</div><div class="thinking" aria-label="' + esc(label) +
    '"><i></i><i></i><i></i></div></article>';
}
function setBusyChrome(agent, busy, label) {
  if (stageHead) stageHead.classList.toggle("is-busy", Boolean(busy));
  if (stageAvatar) {
    if (busy) stageAvatar.classList.add("is-busy");
    else stageAvatar.classList.remove("is-busy");
  }
  if (stageStatus) stageStatus.textContent = busy ? (label || "正在思考") : "";
}
function renderThreads() {
  const query = state.filter.trim().toLowerCase();
  const items = state.agents.filter(function(item) {
    return !query || item.displayName.toLowerCase().includes(query);
  });
  if (!items.length) {
    threadList.innerHTML = '<p class="empty-copy">还没有可对话的 Agent。先在本地操作台创建一个。</p>';
    return;
  }
  threadList.innerHTML = items.map(function(item) {
    const active = item.agentId === state.selectedAgentId ? " is-active" : "";
    const busy = item.agentId === state.selectedAgentId && isBusy();
    const snippet = busy
      ? "正在思考…"
      : (item.lastMessage && item.lastMessage.text ? item.lastMessage.text : "还没有消息");
    return '<button type="button" class="thread' + active + '" data-agent="' + esc(item.agentId) + '">' +
      '<span class="avatar' + (busy ? " is-busy" : "") + '" style="' + avatarStyle(item.agentId) + '">' + mark(item.displayName) + '</span>' +
      '<span><strong>' + esc(item.displayName) + '</strong><small>' + esc(snippet) + '</small></span></button>';
  }).join("");
}
function renderTranscript() {
  const agent = selectedAgent();
  if (!agent) {
    stageTitle.textContent = "选择一个 Agent";
    stageAvatar.textContent = "·";
    stageAvatar.removeAttribute("style");
    setBusyChrome(null, false);
    draft.placeholder = "先选择一个 Agent";
    draft.disabled = true;
    send.disabled = true;
    transcript.innerHTML = '<p class="empty-copy">从左侧选择一个 Agent，开始本机对话。同事之间可以 @转交。钉钉和飞书渠道不受影响。</p>';
    pluginRow.innerHTML = '<span class="plug" aria-hidden="true">⌁</span><span>插件</span>';
    if (teamChips) teamChips.innerHTML = "";
    return;
  }
  stageTitle.textContent = agent.displayName;
  stageAvatar.textContent = mark(agent.displayName);
  stageAvatar.setAttribute("style", avatarStyle(agent.agentId));
  const mates = state.agents.filter(function(item) { return item.agentId !== agent.agentId; });
  draft.placeholder = mates.length
    ? "给 " + agent.displayName + " 发消息，或 @同事 转交"
    : "给 " + agent.displayName + " 发消息";
  draft.disabled = false;
  send.disabled = false;
  const packs = (agent.capabilityPacks || []).map(function(value) {
    return value === "coding" ? "编程" : "问答";
  }).join(" · ") || "问答";
  pluginRow.innerHTML = '<span class="plug" aria-hidden="true">⌁</span><span>插件 · ' + esc(packs) + '</span>';
  if (teamChips) {
    teamChips.innerHTML = mates.map(function(item) {
      return '<button type="button" class="team-chip" data-mention="' + esc(item.displayName) + '">@' +
        esc(item.displayName) + '</button>';
    }).join("");
  }
  const busy = isBusy();
  const label = state.activity || "正在思考";
  setBusyChrome(agent, busy, label);
  if (!state.messages.length && !state.stream && !state.activity) {
    transcript.innerHTML = '<p class="empty-copy">给 ' + esc(agent.displayName) +
      (mates.length ? ' 发消息，或点右上角 @同事 把任务转交。' : ' 发一条消息。') + '</p>';
    return;
  }
  const rows = state.messages.map(function(message) {
    const mine = message.direction === "inbound" &&
      (!message.actorId || message.actorId === "local-operator");
    const peer = !mine && message.actorId && message.actorId !== agent.agentId;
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
    rows.push(thinkingMarkup(agent.displayName, label));
  }
  transcript.innerHTML = rows.join("");
  transcript.scrollTop = transcript.scrollHeight;
}

function applySnapshot(messages) {
  state.messages = Array.isArray(messages) ? messages : [];
  const last = state.messages[state.messages.length - 1];
  if (!last || last.direction === "assistant") {
    state.stream = null;
    state.activity = null;
  }
}
function applyWorkbenchEvent(event) {
  if (event.type === "snapshot") {
    applySnapshot(event.messages);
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
    if (event.senderId === "local-operator") return;
    state.messages.push({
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

async function syncConversation(conversationId) {
  const payload = await api("/conversations/" + encodeURIComponent(conversationId) + "/messages");
  applySnapshot(payload.messages || []);
  renderThreads();
  renderTranscript();
}
async function listen(conversationId) {
  if (state.abort) state.abort.abort();
  const abort = new AbortController();
  state.abort = abort;
  while (!abort.signal.aborted) {
    try {
      await syncConversation(conversationId);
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
    }
    if (abort.signal.aborted) return;
    await new Promise(function(resolve) { setTimeout(resolve, 800); });
  }
}

async function openAgent(agentId) {
  const opened = await api("/threads", { method: "POST", body: { agentId: agentId } });
  state.selectedAgentId = agentId;
  state.messages = opened.messages || [];
  state.stream = null;
  state.activity = null;
  const agent = selectedAgent();
  if (agent) agent.conversationId = opened.conversationId;
  renderThreads();
  renderTranscript();
  draft.focus();
  listen(opened.conversationId).catch(function(error) {
    if (error && error.status === 401) { state.token = ""; storeToken(""); showLogin(error.message); }
  });
}

async function boot() {
  const session = await api("/session");
  state.connectionId = session.connectionId;
  state.agents = session.agents || [];
  hideLogin();
  renderThreads();
  renderTranscript();
  if (state.agents.length === 1) await openAgent(state.agents[0].agentId);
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
async function enterWithToken(candidate) {
  state.token = candidate;
  await boot();
  storeToken(candidate);
}
async function restoreSession() {
  const fromHash = captureTokenFromUrl();
  const stored = readStoredToken();
  const candidates = [];
  if (fromHash) candidates.push(fromHash);
  if (stored && stored !== fromHash) candidates.push(stored);
  if (!candidates.length) { showLogin(); return; }
  let lastError = null;
  for (const candidate of candidates) {
    try {
      await enterWithToken(candidate);
      return;
    } catch (error) {
      lastError = error;
      if (!(error && error.status === 401)) {
        showLogin(error && error.message ? error.message : "无法进入工作台");
        return;
      }
    }
  }
  state.token = "";
  storeToken("");
  showLogin(lastError && lastError.message ? lastError.message : "访问令牌无效或已失效，请重新输入。");
}

threadList.addEventListener("click", function(event) {
  const button = event.target.closest("button[data-agent]");
  if (button) openAgent(button.dataset.agent).catch(function(error) {
    if (error.status === 401) { state.token = ""; storeToken(""); showLogin(error.message); }
  });
});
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
draft.addEventListener("keydown", function(event) {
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
  draft.value = "";
  draft.style.height = "auto";
  state.messages.push({
    direction: "inbound",
    text: text,
    messageType: "text",
    actorId: "local-operator",
    actorDisplayName: "我",
  });
  state.activity = "正在思考";
  renderThreads();
  renderTranscript();
  try {
    await api("/conversations/" + encodeURIComponent(agent.conversationId) + "/messages", {
      method: "POST",
      body: { text: text },
    });
  } catch (error) {
    state.activity = null;
    if (error.status === 401) { state.token = ""; storeToken(""); showLogin(error.message); return; }
    state.messages.push({
      direction: "assistant",
      text: error.message || "发送失败",
      messageType: "text",
      actorId: agent.agentId,
      actorDisplayName: agent.displayName,
    });
    renderThreads();
    renderTranscript();
  }
});
loginForm.addEventListener("submit", async function(event) {
  event.preventDefault();
  const value = loginInput.value.trim();
  if (!value) return;
  try { await enterWithToken(value); } catch (error) {
    if (error && error.status === 401) {
      state.token = ""; storeToken(""); showLogin(error.message || "访问令牌无效或已失效，请重新输入。");
      return;
    }
    showLogin(error && error.message ? error.message : "无法进入工作台");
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
