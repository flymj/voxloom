import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { plugin, session, connected, catalogPath, sessionId, pluginRows } from "./support/plugin-fixtures.ts";

const BASE = "https://login.dingtalk.com/oauth2/device/verify.htm";
const COMPLETE = BASE + "?user_code=ABCD-EFGH&caller=dws";
const sessionPath = "/api/auth/v1/plugin-auth-sessions/" + sessionId;
const pluginPath = catalogPath + "/dws";
const who = { subjectId: "user1", displayName: "林舟", organizationId: "corp1" };
function item(state = "not_connected") {
  const value = plugin("dws"); value.display.name = "DWS"; value.authKinds = ["device_code"];
  value.account = {...connected("dws"),state,identity:state === "connected" ? who : null};
  return value;
}
function view(status = "awaiting_user", extra: Record<string, unknown> = {}) {
  const value = session("dws");
  value.step = {...value.step,verificationUrl:BASE,verificationUriComplete:COMPLETE,userCode:"ABCD-EFGH"};
  return {...value,status,step:status === "awaiting_user" ? value.step : null,...extra};
}
async function until(condition: () => boolean, label: string) {
  for (let i=0;i<200;i++) { if(condition()) return; await Bun.sleep(5); await flush(); }
  throw new Error("timeout: " + label);
}
function server(initial: {item?:any;sessions?:any[];authorize?:any;cancel?:"fail";commandFailure?:boolean} = {}) {
  const state = {item:initial.item ?? item(),polls:0,sessions:initial.sessions ?? [view()],deleted:0,authorizeBody:undefined as unknown};
  const request = async (path:string,options?:any) => {
    if(path === catalogPath && !options?.method) return [state.item];
    if(initial.commandFailure && options?.method) throw new Error("PRIVATE_PROVIDER_TEXT");
    if(path === pluginPath+"/auth" && options?.method === "POST") {
      state.authorizeBody = options.body; state.item.activeAuthSessionId=sessionId;
      return initial.authorize ?? view("starting");
    }
    if(path === pluginPath+"/check" && options?.method === "POST") return state.item.account;
    if(path === pluginPath+"/account" && options?.method === "DELETE") {state.item.account=item().account;return state.item.account;}
    if(path === sessionPath && !options?.method) {const value=state.sessions[Math.min(state.polls,state.sessions.length-1)];state.polls++;return value;}
    if(path === sessionPath && options?.method === "DELETE") {
      if(initial.cancel === "fail") throw new Error("PRIVATE_TRANSPORT");
      state.deleted++;state.item.activeAuthSessionId=null;return undefined;
    }
    throw new Error("unexpected " + path);
  };
  return {state,request};
}
async function open(initial:Parameters<typeof server>[0] = {}) {
  const s=server(initial);
  const h=await featureHarness("./features/personal-account/working-accounts.ts","createWorkingAccounts",s.request,false,[()=>true,{pollMs:5}]);
  await h.page.refresh();
  // The installed catalog navigates to management; opening it never starts login.
  pluginRows(h)[0].click(); await flush();
  expect(h.calls.some(c=>c.options?.method)).toBe(false);
  return {s,h};
}
const writes=(h:any)=>h.calls.filter((c:any)=>c.options?.method);
const authWrites=(h:any)=>writes(h).filter((c:any)=>c.path===pluginPath+"/auth");
const buttons=(h:any)=>h.page.node.querySelectorAll("button").map((b:any)=>b.textContent);
async function connect(h:any) {h.button("连接账号").click();await flush();await until(()=>!!h.page.node.querySelector(".plugin-user-code"),"device step");}

for(const reason of ["dependency_missing","dependency_unavailable"]) test(`unready installed DWS cannot connect: ${reason}`,async()=>{
  const value=item();value.availability.dependencies={ready:false,reason};
  const {h}=await open({item:value});
  expect(h.page.node.textContent).toContain("不可执行：所需工具未就绪");expect(h.page.node.textContent).toContain("请联系管理员");
  expect(buttons(h)).not.toContain("连接账号");expect(writes(h)).toEqual([]);h.dispose();
});
test("a missing legacy runtime block does not override explicit plugin dependency readiness",async()=>{
  const {h}=await open();expect(buttons(h)).toContain("连接账号");expect(h.page.node.textContent).not.toContain("运行方式");h.dispose();
});
test("ready installed DWS exposes connect; connected identity exposes exact account actions",async()=>{
  const idle=await open();expect(buttons(idle.h)).toContain("连接账号");idle.h.dispose();
  const ready=await open({item:item("connected")});expect(ready.h.page.node.textContent).toContain("林舟");
  for(const label of ["重新连接","检查连接","断开账号"]) expect(buttons(ready.h)).toContain(label);ready.h.dispose();
});
test("installed DWS generic device step shows code and safe official link with explicit cancel",async()=>{
  const {s,h}=await open();await connect(h);expect(s.state.authorizeBody).toEqual({});
  expect(h.page.node.querySelector(".plugin-user-code").textContent).toBe("ABCD-EFGH");
  const link=h.page.node.querySelector(".plugin-auth-step").querySelector("a");
  expect(link.getAttribute("href")).toBe(COMPLETE);expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");expect(link.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(h.page.node.textContent).toContain("前完成验证");expect(h.button("取消授权").disabled).toBe(false);expect(authWrites(h)).toHaveLength(1);h.dispose();
});
test("polling reaches connected, refreshes account identity and removes transient device code",async()=>{
  const {s,h}=await open({sessions:[view(),view(),view("verifying"),view("connected")]});await connect(h);
  s.state.item.account=item("connected").account;
  await until(()=>h.page.node.textContent.includes("林舟"),"connected identity");
  expect(h.page.node.textContent).toContain("授权完成");expect(h.page.node.textContent).not.toContain("ABCD-EFGH");
  const polls=s.state.polls;await Bun.sleep(30);expect(s.state.polls).toBe(polls);h.dispose();
});
for(const [status,errorCode,expected] of [["failed","identity_mismatch","账号身份发生变化"],["failed","auth_provider_failed","暂不可用，请稍后重试"],["failed","unknown_provider_error","暂不可用，请稍后重试"],["expired","auth_expired","授权已过期"],["cancelled",null,"已取消授权"]] as const) test(`terminal generic authorization ${status}/${errorCode} has safe feedback and stops polling`,async()=>{
  const {s,h}=await open({sessions:[view(),view(status,{errorCode})]});await connect(h);
  await until(()=>h.page.node.textContent.includes(expected),"terminal feedback");
  expect(h.page.node.textContent).not.toContain("ABCD-EFGH");if(errorCode)expect(h.page.node.textContent).not.toContain(errorCode);
  expect(buttons(h)).toContain("连接账号");expect(s.state.deleted).toBe(0);const polls=s.state.polls;await Bun.sleep(20);expect(s.state.polls).toBe(polls);h.dispose();
});
test("cancel deletes the exact generic session and stops polling without disconnecting the account",async()=>{
  const {s,h}=await open();await connect(h);h.button("取消授权").click();await flush();
  expect(s.state.deleted).toBe(1);expect(h.page.node.querySelector(".plugin-auth-step")).toBeNull();
  expect(writes(h).filter((c:any)=>c.options.method==="DELETE").map((c:any)=>c.path)).toEqual([sessionPath]);
  const polls=s.state.polls;await Bun.sleep(30);expect(s.state.polls).toBe(polls);h.dispose();
});
test("unknown cancel result rereads the active session and never automatically resubmits",async()=>{
  const {h}=await open({cancel:"fail"});await connect(h);h.button("取消授权").click();await flush();
  expect(h.page.node.textContent).toContain("结果尚未确认");expect(h.page.node.querySelector(".plugin-user-code")).not.toBeNull();
  expect(h.page.node.textContent).not.toContain("PRIVATE");await Bun.sleep(20);
  expect(writes(h).filter((c:any)=>c.options.method==="DELETE")).toHaveLength(1);expect(authWrites(h)).toHaveLength(1);h.dispose();
});
test("duplicate connect clicks submit one generic auth request",async()=>{
  const {h}=await open();const button=h.button("连接账号");button.click();button.click();await flush();expect(authWrites(h)).toHaveLength(1);h.dispose();
});
test("unsafe URLs and malformed or foreign generic session metadata never render or link",async()=>{
  const valid=view();
  for(const bad of [view("awaiting_user",{step:{...valid.step,verificationUriComplete:"javascript:alert(1)"}}),view("awaiting_user",{step:{...valid.step,verificationUrl:"https://user:secret@example.test"}}),view("awaiting_user",{step:{...valid.step,revision:0}}),view("awaiting_user",{extra:"PRIVATE_RAW_OUTPUT"}),view("hacked"),view("awaiting_user",{pluginId:"other"})]) {
    const {h}=await open({authorize:bad,sessions:[bad]});h.button("连接账号").click();await flush();
    expect(h.page.node.textContent).toContain("暂时无法确认结果");expect(h.page.node.querySelector(".plugin-auth-step")).toBeNull();
    expect(h.page.node.querySelectorAll("a")).toHaveLength(0);expect(h.page.node.textContent).not.toContain("PRIVATE_RAW_OUTPUT");h.dispose();
  }
});
test("reconnect starts the generic device flow while preserving the current identity",async()=>{
  const {s,h}=await open({item:item("connected")});h.button("重新连接").click();await flush();
  await until(()=>!!h.page.node.querySelector(".plugin-user-code"),"reconnect step");expect(h.page.node.textContent).toContain("林舟");expect(s.state.authorizeBody).toEqual({});h.dispose();
});
test("check posts once to the plugin check route and rereads catalog without auth",async()=>{
  const {s,h}=await open({item:item("connected")});const reads=h.calls.filter(c=>c.path===catalogPath).length;
  h.button("检查连接").click();await flush();expect(h.calls.filter(c=>c.path===catalogPath).length).toBeGreaterThan(reads);
  expect(writes(h).map((c:any)=>[c.path,c.options.method,c.options.body])).toEqual([[pluginPath+"/check","POST",{}]]);expect(s.state.polls).toBe(0);h.dispose();
});
test("disconnect deletes only the plugin account, preserving installation",async()=>{
  const {s,h}=await open({item:item("connected")});h.button("断开账号").click();await flush();
  expect(h.page.node.textContent).toContain("尚未连接");expect(s.state.item.installation.installed).toBe(true);
  expect(writes(h).map((c:any)=>[c.path,c.options.method])).toEqual([[pluginPath+"/account","DELETE"]]);h.dispose();
});
test("failed account command reports safe unknown outcome without provider text or retry",async()=>{
  const {h}=await open({item:item("connected"),commandFailure:true});h.button("检查连接").click();await flush();
  expect(h.page.node.textContent).toContain("结果尚未确认");expect(h.page.node.textContent).not.toContain("PRIVATE");expect(writes(h)).toHaveLength(1);h.dispose();
});
test("dispose scrubs retained device code and stops local polling without cancelling server auth",async()=>{
  const {h}=await open();await connect(h);const retained=h.page.node.querySelectorAll("*");h.dispose();
  expect(retained.every((n:any)=>!n.textContent.includes("ABCD-EFGH")&&!n.textContent.includes("login.dingtalk.com"))).toBe(true);
  const calls=h.calls.length;await Bun.sleep(30);expect(h.calls).toHaveLength(calls);expect(writes(h).filter((c:any)=>c.options.method==="DELETE")).toEqual([]);
});
test("account switch scrubs the device step and leaves stale controls unable to write",async()=>{
  const {h}=await open();await connect(h);const stale=h.button("取消授权"),count=writes(h).length;
  h.context.session.user.userId="someone-else";await Bun.sleep(30);stale.dispatch("click");await flush();
  expect(h.page.node.querySelector(".plugin-user-code")).toBeNull();
  expect(h.page.node.textContent).not.toContain("ABCD-EFGH");expect(h.page.node.textContent).not.toContain("login.dingtalk.com");
  expect(writes(h)).toHaveLength(count);
  await h.page.refresh();expect(h.page.node.textContent).toBe("");h.dispose();
});

test("another DingTalk identity gets its own device authorization without reconnecting the default",async()=>{
  const slot="dws-12345678-1234-4444-8444-0123456789ab", first=item("connected"), second=plugin(slot);
  const extra={...view(),pluginId:slot};second.activeAuthSessionId=sessionId;
  let started=0;
  const request=async(path:string,options?:any)=>{
    if(path===catalogPath && !options?.method)return started?[first,second]:[first];
    if(path===pluginPath+"/connections" && options?.method==="POST"){started++;return extra;}
    if(path===sessionPath && !options?.method)return extra;
    throw Error("unexpected request");
  };
  const h=await featureHarness("./features/personal-account/working-accounts.ts","createWorkingAccounts",request,false,[()=>true,{pollMs:25}]);
  try{
    await h.page.refresh();pluginRows(h)[0].click();await flush();expect(h.page.node.textContent).not.toContain("user1");
    h.button("连接另一个 DWS 身份").click();await until(()=>!!h.page.node.querySelector(".plugin-user-code"),"second device step");
    expect(started).toBe(1);expect(authWrites(h)).toHaveLength(0);expect(first.account.identity).toEqual(who);
    expect(h.page.node.textContent).toContain("ABCD-EFGH");
  }finally{h.dispose();}
});
