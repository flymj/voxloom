'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '07-account-settings.html'), 'utf8');
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]);
for (const script of scripts) new vm.Script(script); // Syntax-check every inline script.
const context = vm.createContext({});
vm.runInContext(scripts[0], context);
const { create, keys, identities } = context.AccountSettingsDemo;
const plain = value => JSON.parse(JSON.stringify(value));
function storage() {
  const values = new Map([['unrelated.production.sentinel', 'untouched']]);
  const calls = [];
  return { values, calls, getItem(k) { calls.push(['get', k]); return values.get(k) ?? null; }, setItem(k,v) { calls.push(['set', k]); values.set(k, String(v)); }, removeItem(k) { calls.push(['remove', k]); values.delete(k); } };
}
function setup(options = {}) {
  const durable = storage(), tab = storage(); let now = 1_800_000_000_000;
  const args = { durable, tab, now: () => now, ...options };
  return { durable, tab, args, advance(ms) { now += ms; }, make: () => create(args) };
}
test('authorization completion is not connected until binding persistence succeeds', () => {
  const f = setup(), m = f.make(); m.switchAccount('demo-chen');
  const ticket = m.beginAuth(), original = f.durable.setItem;
  f.durable.setItem = () => { throw Error('quota'); };
  assert.equal(m.completeAuth(ticket), false);
  assert.equal(m.current().dws.status, 'waiting');
  f.durable.setItem = original;
  assert.equal(m.completeAuth(ticket), true);
  assert.equal(m.current().dws.status, 'connected');
  assert.equal(m.completeAuth(ticket), false);
});
test('UI explains authorization binding storage failure and allows completion retry', () => {
  const ui = uiHarness();
  ui.change({id:'account-switch',dataset:{},value:'demo-chen'});
  ui.click({action:'apply-confirm'}); ui.flushClose();
  ui.click({view:'connections'}); ui.click({action:'begin-auth'});
  const original = ui.local.setItem;
  ui.local.setItem = () => { throw Error('quota'); };
  ui.click({action:'complete-auth'});
  assert.equal(ui.run('model.current().dws.status'), 'waiting');
  assert.match(ui.node('toast').textContent, /绑定未保存/);
  ui.local.setItem = original; ui.click({action:'complete-auth'});
  assert.equal(ui.run('model.current().dws.status'), 'connected');
  assert.equal(ui.node('storage-error').hidden, true);
});
test('first demo login persists; refresh and reopen restore same identity', () => {
  const f = setup(); let m = f.make();
  assert.equal(m.current().user.userId, 'demo-lin');
  m.switchAccount('demo-chen');
  assert.equal(f.make().current().user.userId, 'demo-chen');
  assert.equal(create({ ...f.args, tab: storage() }).current().user.userId, 'demo-chen');
  assert.equal(m.current().session.expiresAt - m.current().session.startedAt, 14 * 86400000);
});
test('remember=false migrates to tab session; refresh works, fresh tab remains logged out', () => {
  const f = setup(), m = f.make(); m.savePreferences({ remember: false, alias: 'general' });
  assert.equal(f.durable.values.has(keys.session), false);
  assert.equal(f.tab.values.has(keys.session), true);
  assert.equal(f.make().current().user.userId, 'demo-lin');
  assert.equal(create({ ...f.args, tab: storage() }).current().session, null);
});
test('logout removes only mock session; DWS survives logout and later login', () => {
  const f = setup(), m = f.make(); const before = plain(m.current().dws);
  m.logout(); assert.equal(m.current().session, null);
  assert.equal(f.durable.values.has(keys.session), false);
  assert.equal(f.tab.values.has(keys.session), false);
  assert.equal(f.make().current().session, null);
  m.login('demo-lin', true); assert.deepEqual(plain(m.current().dws), before);
  m.disconnect(); assert.equal(m.current().dws.status, 'disconnected');
  m.logout(); m.login('demo-lin', true); assert.equal(m.current().dws.status, 'disconnected');
});
test('DWS, provider catalog and preferences are per-account, never fallback', () => {
  const f = setup(), m = f.make(); m.savePreferences({ remember: true, alias: 'reasoning' });
  m.switchAccount('demo-chen');
  assert.equal(m.current().dws.status, 'disconnected');
  assert.equal(m.current().providers[0].id, 'chen-lab');
  assert.equal(m.current().preferences.alias, 'writing');
  assert.equal(m.savePreferences({ remember: true, alias: 'reasoning' }), false);
  const req = m.beginAuth(); assert.equal(m.completeAuth(req), true);
  assert.equal(m.current().dws.profile, 'demo-studio:demo-chen');
  m.switchAccount('demo-lin'); assert.equal(m.current().preferences.alias, 'reasoning');
  m.disconnect(); m.switchAccount('demo-chen'); assert.equal(m.current().dws.status, 'connected');
  m.switchAccount('not-a-demo-account'); assert.equal(m.current().user.userId, 'demo-chen');
});
test('device completions are account + generation + fixed-profile bound', () => {
  const f = setup(), m = f.make(); m.switchAccount('demo-chen');
  const req = m.beginAuth();
  assert.equal(m.completeAuth({ ...req, profile: 'demo-engineering:demo-lin' }), false);
  m.switchAccount('demo-lin'); assert.equal(m.completeAuth(req), false);
  m.switchAccount('demo-chen'); const next = m.beginAuth(); assert.equal(m.completeAuth(req), false);
  assert.equal(m.completeAuth(next), true); assert.equal(m.completeAuth(next), false);
});
test('cancel, timeout, explicit expiry and logout reject late completions', () => {
  for (const action of ['cancel', 'timeout', 'expire', 'logout']) {
    const f = setup(), m = f.make(); m.switchAccount('demo-chen'); const req = m.beginAuth();
    if (action === 'cancel') m.cancelAuth();
    if (action === 'timeout') f.advance(300001);
    if (action === 'expire') m.expireAuth();
    if (action === 'logout') m.logout();
    assert.equal(m.completeAuth(req), false, action);
    if (action !== 'logout') assert.notEqual(m.current().dws.status, 'connected');
  }
});
test('14-day mock session expiry does not revoke saved DWS', () => {
  const f = setup(), m = f.make(); f.advance(14 * 86400000 + 1);
  assert.equal(m.current().session, null); assert.equal(f.make().current().session, null);
  m.login('demo-lin', true); assert.equal(m.current().dws.status, 'connected');
});
test('URL preview scenarios never read or write normal browser storage', () => {
  for (const previewState of ['expired', 'waiting', 'cancelled', 'connected', 'logged-out']) {
    const f = setup({ preview: true, previewState }); const m = f.make();
    if (previewState === 'logged-out') assert.equal(m.current().session, null);
    else assert.equal(m.current().dws.status, previewState);
    m.login('demo-chen', true); m.savePreferences({ remember: false, alias: 'writing' });
    m.completeAuth(m.beginAuth()); m.disconnect(); m.logout();
    assert.deepEqual(f.durable.calls, []); assert.deepEqual(f.tab.calls, []);
  }
});
test('only namespaced allowlisted metadata is touched; malformed session fails closed', () => {
  const f = setup(), m = f.make(); m.savePreferences({ remember: true, alias: 'general', credential: 'must-not-persist' });
  m.beginAuth(); m.cancelAuth(); m.logout();
  for (const store of [f.durable, f.tab]) {
    assert.equal(store.values.get('unrelated.production.sentinel'), 'untouched');
    for (const [,key] of store.calls) assert.ok(key.startsWith('voxloom.design.account-settings.'));
    for (const [key,value] of store.values) if (key.startsWith('voxloom.design.account-settings.')) assert.doesNotMatch(value, /must-not-persist|credential|password|token/i);
  }
  f.durable.values.set(keys.session, JSON.stringify({ accountId: 'actual-user', remember: true, expiresAt: 9e15 }));
  assert.equal(f.make().current().session, null);
  assert.ok(identities.every(user => !('email' in user)));
});
test('storage denial is surfaced instead of claiming persistence', () => {
  const denied = { getItem() { throw Error('blocked'); }, setItem() { throw Error('blocked'); }, removeItem() { throw Error('blocked'); } };
  const m = create({ durable: denied, tab: denied, now: () => 1_800_000_000_000 });
  assert.equal(m.current().storageAvailable, false);
  assert.equal(m.savePreferences({ remember: true, alias: 'general' }), false);
});
test('page has no remote assets, auth network, active credential inputs or foreign storage', () => {
  assert.doesNotMatch(html, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource)\s*\(|navigator\.sendBeacon|document\.cookie|location\.hash|window\.open\s*\(/);
  assert.doesNotMatch(html, /<(?:script|img|iframe|link)[^>]*(?:src|href)=["']https?:/i);
  assert.doesNotMatch(html, /<a[^>]*href=["']https?:/i);
  assert.doesNotMatch(html, /\.clear\s*\(/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /if \(dialog\.open\) return/);
  assert.match(html, /input\[type=checkbox\][\s\S]*?width:14px/);
  assert.match(html, /06-routines\.html/);
  assert.match(html, /SameSite=Strict/);
  assert.match(html, /模拟完成授权/);
  const sensitive = [...html.matchAll(/<input\b[^>]*data-sensitive[^>]*>/g)].map(m => m[0]);
  assert.ok(sensitive.length >= 3);
  for (const field of sensitive) { assert.match(field, /\bdisabled\b/); assert.doesNotMatch(field, /value=["'][^"']+/); }
});

// Minimal DOM harness executes the actual UI script; this is not a layout/browser test.
function uiHarness(search = '') {
  const nodes = new Map(), documentEvents = new Map(), windowEvents = new Map(), closeQueue = [];
  function node(id) {
    if (!nodes.has(id)) {
      const events = new Map();
      nodes.set(id, { id, innerHTML:'', textContent:'', hidden:false, disabled:false, open:false,
        classList:{ toggle(){ return true; } },
        setAttribute(){}, removeAttribute(){}, replaceChildren(){ this.innerHTML = ''; },
        addEventListener(name,fn){ events.set(name,fn); },
        showModal(){ this.open = true; }, close(){ this.open = false; closeQueue.push(() => events.get('close')?.()); }
      });
    }
    return nodes.get(id);
  }
  const local = storage(), tab = storage(), navigation = [];
  const browser = { localStorage:local, sessionStorage:tab, addEventListener(name,fn){ windowEvents.set(name,fn); } };
  const c = vm.createContext({
    window:browser,
    document:{ getElementById:node, querySelectorAll(){ return []; }, addEventListener(name,fn){ documentEvents.set(name,fn); } },
    location:{ search, assign(href){ navigation.push(href); } },
    URLSearchParams, setTimeout(){return 1;}, clearTimeout(){}
  });
  for (const script of scripts) vm.runInContext(script,c);
  function click(dataset, tagName = 'BUTTON', href) {
    let prevented = false;
    const el = {dataset,tagName,getAttribute(){return href;}};
    documentEvents.get('click')({target:{closest(){return el;}},preventDefault(){prevented = true;}});
    return prevented;
  }
  return {c,node,local,tab,navigation,click,run:code => vm.runInContext(code,c),flushClose(){while(closeQueue.length)closeQueue.shift()();},change(target){documentEvents.get('change')({target});}};
}
test('UI renders all personal sections and keeps dirty drafts across categories', () => {
  const ui = uiHarness();
  assert.match(ui.node('section-content').innerHTML, /当前浏览器/);
  ui.change({dataset:{pref:'remember'},type:'checkbox',checked:false});
  assert.equal(ui.run('dirty()'),true);
  ui.click({view:'models'}); assert.match(ui.node('section-content').innerHTML,/lin-general/);
  ui.click({view:'profile'}); assert.match(ui.node('section-content').innerHTML,/displayName/);
  ui.click({view:'connections'}); assert.match(ui.node('section-content').innerHTML,/demo-engineering:demo-lin/);
  ui.click({view:'security'}); assert.equal(ui.run('draft.remember'),false);
  assert.equal(ui.run('model.current().preferences.remember'),true);
  assert.equal(ui.click({},'A','06-routines.html'),true);
  assert.equal(ui.node('confirm-dialog').open,true);
  ui.click({action:'cancel-confirm'}); ui.flushClose(); assert.equal(ui.run('dirty()'),true);
});
test('UI confirms dirty account switch and rejects async close cleanup after reopening', () => {
  const ui = uiHarness();
  ui.change({dataset:{pref:'remember'},type:'checkbox',checked:false});
  ui.change({id:'account-switch',dataset:{},value:'demo-chen'});
  assert.equal(ui.run('model.current().user.userId'),'demo-lin');
  ui.click({action:'cancel-confirm'});
  ui.change({id:'account-switch',dataset:{},value:'demo-chen'});
  ui.flushClose(); // Old close event must not clear the reopened dialog.
  assert.equal(ui.node('confirm-dialog').open,true);
  assert.equal(ui.run('pendingAction.target'),'demo-chen');
  ui.click({action:'apply-confirm'}); ui.flushClose();
  assert.equal(ui.run('model.current().user.userId'),'demo-chen');
  assert.equal(ui.run('draft.remember'),true); assert.equal(ui.run('authTicket'),null);
  ui.click({view:'models'}); assert.match(ui.node('section-content').innerHTML,/chen-lab/);
  assert.doesNotMatch(ui.node('section-content').innerHTML,/lin-general|lin-code/);
});
test('UI dirty logout can save before exit and never disconnects DWS', () => {
  const ui = uiHarness(); ui.change({dataset:{pref:'remember'},type:'checkbox',checked:false});
  ui.click({action:'logout'}); assert.match(ui.node('confirm-dialog').innerHTML,/保存并继续/);
  ui.click({action:'save-confirm'}); ui.flushClose();
  assert.equal(ui.run('model.current().session'),null); assert.match(ui.node('section-content').innerHTML,/控制台已退出/);
  assert.equal(ui.local.values.has(keys.session),false); assert.equal(ui.tab.values.has(keys.session),false);
  ui.click({action:'login'}); assert.equal(ui.run('model.current().dws.status'),'connected');
  ui.click({view:'connections'}); ui.click({action:'disconnect'});
  assert.match(ui.node('confirm-dialog').innerHTML,/后续同步计划需等待重新授权/);
  ui.click({action:'apply-confirm'}); assert.equal(ui.run('model.current().dws.status'),'disconnected');
  assert.equal(ui.run('model.current().user.userId'),'demo-lin');
});
test('UI mock auth waiting, cancel, expired, late result and connected transitions', () => {
  const ui = uiHarness('?view=connections&account=demo-chen');
  ui.click({action:'begin-auth'}); assert.match(ui.node('section-content').innerHTML,/模拟完成授权/);
  ui.click({action:'cancel-auth'}); assert.equal(ui.run('model.current().dws.status'),'cancelled');
  ui.click({action:'late-auth'}); assert.match(ui.node('toast').textContent,/已拒绝/);
  ui.click({action:'begin-auth'}); ui.click({action:'expire-auth'});
  ui.click({action:'late-auth'}); assert.equal(ui.run('model.current().dws.status'),'expired');
  ui.click({action:'begin-auth'}); ui.click({action:'complete-auth'});
  assert.equal(ui.run('model.current().dws.status'),'connected');
  assert.deepEqual(ui.local.calls,[]); assert.deepEqual(ui.tab.calls,[]);
});
test('platform preview is operator-only, including attempted personal admin selection', () => {
  const personal = uiHarness('?view=admin'); assert.doesNotMatch(personal.node('local-nav').innerHTML,/平台管理/);
  personal.click({view:'admin'}); assert.doesNotMatch(personal.node('section-content').innerHTML,/平台用户/);
  const operator = uiHarness('?view=admin&account=demo-operator');
  assert.match(operator.node('local-nav').innerHTML,/平台管理/);
  assert.match(operator.node('section-content').innerHTML,/重置密码/);
});
test('failed preference save leaves a retryable dirty draft', () => {
  const ui = uiHarness(), setItem = ui.local.setItem; ui.local.setItem = () => {throw Error('quota');};
  ui.change({dataset:{pref:'alias'},type:'select-one',value:'reasoning'});
  ui.click({action:'save'});
  assert.equal(ui.run('dirty()'),true); assert.equal(ui.run('draft.alias'),'reasoning');
  assert.equal(ui.run('model.current().preferences.alias'),'general');
  assert.equal(ui.node('storage-error').hidden,false); assert.equal(ui.node('save-button').disabled,false);
  ui.local.setItem = setItem; ui.click({action:'save'});
  assert.equal(ui.run('dirty()'),false); assert.equal(ui.run('model.current().preferences.alias'),'reasoning');
  assert.equal(ui.node('storage-error').hidden,true);
});

test('failed disconnect preserves stored connection and supports an explicit retry', () => {
  const f = setup(), m = f.make(), setItem = f.durable.setItem;
  const before = f.durable.values.get(keys.metadata);
  f.durable.setItem = () => { throw Error('quota'); };
  assert.equal(m.disconnect(),false);
  assert.equal(m.current().dws.status,'connected');
  assert.equal(m.current().dwsIssue,'disconnect');
  assert.equal(m.current().storageAvailable,false);
  assert.equal(f.durable.values.get(keys.metadata),before);
  f.durable.setItem = setItem;
  assert.equal(m.disconnect(),true);
  assert.equal(m.current().storageAvailable,true); assert.equal(m.current().dwsIssue,null);
  assert.equal(f.make().current().dws.status,'disconnected');
});
test('failed logout hides private data, reports uncleared session, then retries both stores', () => {
  for (const remember of [true,false]) {
    const f = setup(), m = f.make(); m.savePreferences({remember,alias:'general'});
    const store = remember ? f.durable : f.tab, removeItem = store.removeItem;
    const before = f.durable.values.get(keys.metadata);
    store.removeItem = () => { throw Error('denied'); };
    assert.equal(m.logout(),false);
    assert.equal(m.current().session,null); assert.equal(m.current().user,null);
    assert.deepEqual(plain(m.current().providers),[]); assert.equal(m.current().dws,null);
    assert.equal(m.current().sessionIssue.type,'logout'); assert.equal(m.current().storageAvailable,false);
    assert.equal(store.values.has(keys.session),true);
    assert.equal(f.durable.values.get(keys.metadata),before);
    store.removeItem = removeItem; assert.equal(m.logout(),true);
    assert.equal(m.current().sessionIssue,null); assert.equal(m.current().storageAvailable,true);
    assert.equal(f.make().current().session,null);
    assert.equal(m.login('demo-lin',remember),true); assert.equal(m.current().dws.status,'connected');
  }
});
test('failed login/switch never exposes either account, retains retry intent and invalidates auth', () => {
  const f = setup(), m = f.make(); const request = m.beginAuth(), setItem = f.durable.setItem;
  f.durable.setItem = (key,value) => { if(key === keys.session) throw Error('denied'); return setItem(key,value); };
  assert.equal(m.switchAccount('demo-chen'),false);
  assert.equal(m.current().session,null); assert.equal(m.current().user,null);
  assert.equal(m.current().sessionIssue.type,'switch'); assert.equal(m.current().sessionIssue.accountId,'demo-chen');
  assert.equal(m.completeAuth(request),false);
  f.durable.setItem = setItem; assert.equal(m.login('demo-chen',true),true);
  assert.equal(m.current().user.userId,'demo-chen'); assert.equal(m.current().storageAvailable,true);
  m.logout(); f.durable.setItem = () => {throw Error('quota');};
  assert.equal(m.login('demo-chen',false),false); assert.equal(m.current().user,null);
  assert.equal(m.current().sessionIssue.remember,false);
  f.durable.setItem = setItem; assert.equal(m.login('demo-chen',false),true);
  assert.equal(m.current().storageAvailable,true); assert.equal(f.durable.values.has(keys.session),false);
});
test('successful unrelated storage write does not hide an unresolved logout error', () => {
  const f = setup(), m = f.make(), removeItem = f.durable.removeItem;
  f.durable.removeItem = () => { throw Error('denied'); };
  assert.equal(m.logout(),false);
  assert.equal(m.login('demo-lin',false),false); // Metadata succeeds; durable session removal still fails.
  assert.equal(m.current().storageAvailable,false); assert.equal(m.current().user,null);
  f.durable.removeItem = removeItem; assert.equal(m.logout(),true);
  assert.equal(m.current().storageAvailable,true);
});
test('UI failed disconnect is not a success and keeps draft plus a retry control', () => {
  const ui = uiHarness(), setItem = ui.local.setItem;
  ui.change({dataset:{pref:'alias'},type:'select-one',value:'reasoning'});
  ui.click({view:'connections'}); ui.local.setItem = () => {throw Error('quota');};
  ui.click({action:'disconnect'}); ui.click({action:'apply-confirm'});
  assert.match(ui.node('toast').textContent,/断开未保存/);
  assert.doesNotMatch(ui.node('toast').textContent,/授权已断开/);
  assert.match(ui.node('section-content').innerHTML,/重试断开授权/);
  assert.equal(ui.run('dirty()'),true); assert.equal(ui.run('draft.alias'),'reasoning');
  ui.local.setItem = setItem; ui.click({action:'disconnect'}); ui.click({action:'apply-confirm'});
  assert.match(ui.node('toast').textContent,/授权已断开/); assert.equal(ui.node('storage-error').hidden,true);
  assert.equal(ui.run('dirty()'),true);
});
test('UI failed logout stays locked with precise uncertainty and a retry logout action', () => {
  const ui = uiHarness(), removeItem = ui.local.removeItem;
  ui.local.removeItem = () => {throw Error('denied');};
  ui.click({action:'logout'}); ui.click({action:'apply-confirm'});
  assert.match(ui.node('toast').textContent,/退出未持久化/);
  assert.match(ui.node('section-content').innerHTML,/刷新或重开仍可能恢复旧会话/);
  assert.match(ui.node('section-content').innerHTML,/重试清除模拟会话/);
  assert.doesNotMatch(ui.node('section-content').innerHTML,/当前模拟会话已清除|lin-general|demo-engineering/);
  assert.equal(ui.run('model.current().user'),null);
  ui.local.removeItem = removeItem; ui.click({action:'retry-logout'});
  assert.match(ui.node('toast').textContent,/已退出模拟会话/);
  assert.equal(ui.node('storage-error').hidden,true); assert.equal(ui.local.values.has(keys.session),false);
});
test('UI failed switch/login retain selected identity and never toast successful login', () => {
  const ui = uiHarness(), setItem = ui.local.setItem;
  ui.local.setItem = () => {throw Error('quota');};
  ui.change({id:'account-switch',dataset:{},value:'demo-chen'}); ui.click({action:'apply-confirm'});
  assert.match(ui.node('toast').textContent,/切换未保存/);
  assert.equal(ui.run('loginChoice'),'demo-chen'); assert.equal(ui.run('model.current().user'),null);
  assert.doesNotMatch(ui.node('section-content').innerHTML,/lin-general|chen-lab/);
  ui.change({id:'login-remember',dataset:{},checked:false}); ui.click({action:'login'});
  assert.match(ui.node('toast').textContent,/登录未保存/);
  assert.equal(ui.run('loginChoice'),'demo-chen'); assert.equal(ui.run('loginRemember'),false);
  ui.local.setItem = setItem; ui.click({action:'login'});
  assert.equal(ui.run('model.current().user.userId'),'demo-chen'); assert.equal(ui.node('storage-error').hidden,true);
  assert.equal(ui.tab.values.has(keys.session),true); assert.equal(ui.local.values.has(keys.session),false);
});
