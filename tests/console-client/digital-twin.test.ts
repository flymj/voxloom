import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { ApiError, responseError } from "../../src/admin/console/client/core/errors.ts";

const base = "/api/auth/v1/personal-digital-twin";
const workbenchId = "aaaaaaaa-1111-4111-8111-111111111111";
const workbenchGroupOne = "cccccccc-1111-4111-8111-111111111111";
const workbenchGroupTwo = "dddddddd-1111-4111-8111-111111111111";
const workbenchBase = `/api/auth/v1/personal-digital-twins/${workbenchId}`;
const workbenchGroup = (id: string, name: string) => ({
  id, twinId: workbenchId, name, enabled: true, replyMode: "approval" as const,
  hostExecutionAuthorized: false, selfTriggerEnabled: false, triggerAliases: [], aliasOverride: null,
  defaultReceiver: true, revision: 1, instructions: "", monitorEnabled: false, monitorAction: "prompt" as const,
  share: { skills: [], plugins: [], mcp: [] },
});
async function workbenchHarness(overrides: { boundAgentMissing?: boolean; groupCount?: number; failure?: string } = {}) {
  let currentGroups = [workbenchGroup(workbenchGroupOne, "研发群"), ...(overrides.groupCount === 2 ? [workbenchGroup(workbenchGroupTwo, "运营群")] : [])];
  const instance = {
    id: workbenchId, name: "工作助手", agentId: "agent", enabled: false, revision: 1,
    defaultAliases: [], archivedAt: null, bindingCount: currentGroups.length, state: "ready",
    observer: { organizationId: "org", subjectId: "self", generation: 1 }, additionalInstructions: "",
  };
  let currentInstance = { ...instance };
  let saved = false;
  return featureHarness("./features/personal-account/twin-instance-workbench.ts", "createTwinInstanceWorkbench", async (path, options) => {
    if (path === "/api/auth/v1/agents") return overrides.boundAgentMissing ? [] : [{ agentId: "agent", ownerAccountId: "user_test", name: "工作助手", kind: "local" }];
    if (path === `${workbenchBase}/config`) { if (overrides.failure === "refresh-failed" && saved) throw Error("read after save failed"); return currentInstance; }
    if (path === `${workbenchBase}/groups`) return currentGroups;
    if (path === `${workbenchBase}/drafts`) return [];
    if (path === `${workbenchBase}/status`) return { state: "ready", reason: null, coverage: null, history: [], resourceIssues: [], transportScope: "account" };
    if (path === "/api/auth/v1/plugins") return [];
    if (path === `${workbenchBase}/configuration` && options?.method === "PUT") {
      if (overrides.failure === "conflict-twin") throw new ApiError(409, "conflict", "instance revision changed");
      if (overrides.failure === "unknown-save") throw new ApiError(0, "unavailable", "transport closed before acknowledgement");
      saved = true;
      const { groups: groupPatches, ...instancePatch } = options.body;
      currentInstance = { ...currentInstance, ...instancePatch, revision: currentInstance.revision + 1 };
      const savedGroups = groupPatches.map((patch: any) => ({ ...currentGroups.find(group => group.id === patch.id)!, ...patch, revision: patch.expectedRevision + 1 }));
      const savedById = new Map<string, any>(savedGroups.map((group: any) => [group.id as string, group]));
      currentGroups = currentGroups.map(group => savedById.get(group.id) ?? group);
      return { instance: currentInstance, groups: savedGroups };
    }
    throw Error(path);
  }, false, [workbenchId]);
}

test("basic settings edit inline and Agent navigation restores the draft", async () => {
  const h = await workbenchHarness();
  await h.page.refresh(); await flush();
  expect(h.button("去 Agent 页面编辑")).toBeDefined();
  expect(h.button("保存全部修改").disabled).toBe(true);
  expect(h.page.node.textContent).not.toContain("保存分身");
  expect(h.page.node.textContent).not.toContain("保存群设置");
  h.input("twin-additional-instructions", "先给发布结论");
  expect(h.page.node.textContent).toContain("分身追加指令");
  h.button("去 Agent 页面编辑").click();
  expect(h.navigations).toEqual(["#agents/agent/edit"]);
  h.dispose();
  const restored = await workbenchHarness();
  await restored.page.refresh(); await flush();
  expect(restored.byId("twin-additional-instructions").value).toBe("先给发布结论");
  expect(restored.page.node.textContent).toContain("分身草稿已保留，返回后继续编辑。");
  restored.dispose();
});

test("an unavailable bound Agent keeps other drafts and offers a replacement", async () => {
  const h = await workbenchHarness({ boundAgentMissing: true });
  await h.page.refresh(); await flush();
  expect(h.page.node.textContent).toContain("当前绑定的 Agent 不可用（可能已删除或不再属于当前账号）。请重新选择；其他修改已保留。");
  expect(h.page.node.textContent).not.toContain("无法读取此 Agent");
  h.dispose();
});

test("one click saves twin and all dirty groups and leaving names every changed item", async () => {
  const h = await workbenchHarness({ groupCount: 2 });
  await h.page.refresh(); await flush();
  h.input("twin-additional-instructions", "先给结论");
  h.input(`twin-monitor-instructions-${workbenchGroupOne}`, "关注发布事故");
  h.byId(`twin-select-${workbenchGroupTwo}`).click();
  h.input(`twin-mode-${workbenchGroupTwo}`, "automatic", "change");
  h.byId(`twin-select-${workbenchGroupOne}`).click();
  expect(h.page.node.textContent).toContain("3 项未保存");
  h.button("保存全部修改").click(); await flush();
  const saves = h.calls.filter(call => call.options?.method === "PUT" && call.path.endsWith("/configuration"));
  expect(saves).toHaveLength(1);
  expect(saves[0]!.options.body.additionalInstructions).toBe("先给结论");
  expect(saves[0]!.options.body.groups).toHaveLength(2);
  expect(h.page.node.textContent).toContain("已保存全部修改（共 3 项）。");
  expect(h.page.node.textContent).not.toContain("保存群设置");

  h.input(`twin-monitor-instructions-${workbenchGroupOne}`, "关注回归失败");
  const leaving = h.page.beforeLeave();
  await flush();
  expect(h.document.body.textContent).toContain("放弃未保存的修改？");
  expect(h.document.body.textContent).toContain("研发群：监测说明");
  h.button("继续编辑").click();
  expect(await leaving).toBe(false);
  h.dispose();
});

test("each group clearly requests optional access to the owner's work environment", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111";
  const group = { id, name: "团队", enabled: false, replyMode: "approval", hostExecutionAuthorized: false, selfTriggerEnabled: false, triggerAliases: [], revision: 1, share: { skills: [], plugins: [], mcp: [] } };
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async path => {
    if (path === "/api/auth/v1/agents" || path === base + "/drafts") return [];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/groups") return [group];
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  expect(h.byId("twin-host-access-" + id).checked).toBe(false);
  expect(h.page.node.textContent).toContain("工作环境访问");
  expect(h.page.node.textContent).toContain("可能访问其中的凭据");
  expect(h.byId("twin-role-" + id).value).toBe("mention");
  h.dispose();
});
test("the group limit has a specific user-facing error", () => {
  const error=responseError(409,{code:"twin_group_limit"});
  expect(error.code).toBe("twin_group_limit");expect(error.message).toContain("最多选择 500 个群");
});
test("pending delivery explains that a busy account will resume automatically", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111";
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async path => {
    if (path === "/api/auth/v1/agents" || path === base + "/groups") return [];
    if (path === base + "/config") return null;
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/drafts") return [{ id, kind: "task", taskId: id, groupName: "团队", text: "答复", digest: "a".repeat(64), revision: 1, status: "pending", createdAt: 1, updatedAt: 1, expiresAt: 2 }, { id: "bbbbbbbb-1111-4111-8111-111111111111", kind: "task", taskId: id, groupName: "团队", text: "答复", digest: "a".repeat(64), revision: 1, status: "sending", createdAt: 1, updatedAt: 1, expiresAt: 2 }];
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  h.button("日志与诊断").click();
  expect(h.page.node.textContent).toContain("等待发送；帐号忙时将在空闲后自动继续");
  expect(h.page.node.textContent).toContain("发送中或状态待确认");
  h.dispose();
});
test("search displays a single candidate without selecting it and reports accepted receipt accurately", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", digest = "a".repeat(64);
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: "user_test", agentId: "own", name: "我的 Agent", kind: "local" }, { ownerAccountId: "other", agentId: "other", name: "别人的 Agent", kind: "local" }];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/status") return { state: "degraded", reason: "cleanup_pending", coverage: "uncertain", history: [{ reason: "expired", recordedAt: 1 }], resourceIssues: [] };
    if (path === base + "/groups") return [];
    if (path === base + "/drafts") return [{ id, kind: "task", taskId: id, groupName: "团队", text: "答复", digest, revision: 1, status: "accepted", createdAt: 1, updatedAt: 1, expiresAt: 2 }];
    if (path === base + "/group-search" && options?.method === "POST") return { candidates: [{ id, name: "团队", hint: "1234", expiresAt: 9999999999999 }], complete: false };
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  h.button("日志与诊断").click();
  expect(h.page.node.textContent).toContain("已提交发送，送达未确认");
  expect(h.page.node.textContent).toContain("监听清理未完成");
  expect(h.page.node.textContent).toContain("覆盖范围不确定");
  expect(h.page.node.textContent).not.toContain("别人的 Agent");
  h.input("twin-search", "团队"); h.button("搜索群").click(); await flush();
  expect(h.page.node.textContent).toContain("结果可能不完整");
  expect(h.byId("twin-candidate-" + id).checked).toBe(false);
  expect(h.calls.filter(call => call.path === base + "/groups" && call.options?.method === "POST")).toHaveLength(0);
  h.dispose();
});
test("group resource expansion shows a server plan and requires a separate confirmation", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", calls: string[] = [];
  const group = { id, name: "团队", enabled: false, replyMode: "approval", hostExecutionAuthorized: false, selfTriggerEnabled: false, triggerAliases: [], revision: 1, share: { skills: [], plugins: [], mcp: [] } };
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: "user_test", agentId: "own", name: "我的 Agent", kind: "local" }];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/groups") return [group];
    if (path === base + "/drafts") return [];
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/resources") return { skills: [], plugins: [{ id: "dws", name: "钉钉" }], mcp: [] };
    if (path === base + "/groups/" + id + "/share-plan") { calls.push("plan"); return { token: id, preview: ["插件 钉钉 · write"], expiresAt: 9999999999999 }; }
    if (path === base + "/groups/" + id + "/share-confirm") { calls.push("confirm"); return group; }
    throw Error("unexpected");
  });
  await h.page.refresh(); await flush(); h.button("共享能力").click();h.button("配置共享资源").click(); await flush();
  expect(h.page.node.textContent).toContain("MCP 写工具仍需独立审批");
  h.input("twin-share-plugin-dws", "write", "change"); h.button("预览共享").click(); await flush();
  expect(calls).toEqual(["plan"]); expect(h.page.node.textContent).toContain("插件 钉钉 · write");
  h.button("确认共享").click(); await flush(); expect(calls).toEqual(["plan", "confirm"]);
  h.dispose();
});
test("a search contract failure is shown beside the search box and keeps the typed group name", async () => {
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async path => {
    if (path === "/api/auth/v1/agents" || path === base + "/groups" || path === base + "/drafts") return [];
    if (path === base + "/config") return { agentId: "own", enabled: false, revision: 1 };
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/group-search") throw new h.window.testApiError(503, "twin_contract_unavailable", "钉钉 DWS 版本不匹配：缺少数字分身所需的命令，请更新或重连 DWS。");
    throw Error("unexpected request");
  });
  await h.page.refresh(); await flush();
  h.input("twin-search", "团队"); h.button("搜索群").click(); await flush();
  expect(h.byId("twin-search-message").textContent).toContain("版本不匹配");
  expect(h.byId("twin-search").value).toBe("团队");
  expect(h.page.node.textContent).not.toContain("操作未确认，请重新读取并检查账号授权后再试");
  h.dispose();
});
test("group settings expose the owner self-trigger opt-in and send it on save", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111";
  const group = { id, name: "团队", enabled: true, replyMode: "approval", hostExecutionAuthorized: false, selfTriggerEnabled: false, triggerAliases: [], revision: 1, share: { skills: [], plugins: [], mcp: [] } };
  const h = await featureHarness("./features/personal-account/digital-twin.ts", "createDigitalTwin", async (path, options) => {
    if (path === "/api/auth/v1/agents") return [{ ownerAccountId: "user_test", agentId: "own", name: "我的 Agent", kind: "local" }];
    if (path === base + "/config") return { agentId: "own", enabled: true, revision: 1 };
    if (path === base + "/groups" && !options?.method) return [group];
    if (path === base + "/drafts") return [];
    if (path === base + "/status") return { state: "stopped", reason: null, coverage: null, history: [], resourceIssues: [] };
    if (path === base + "/groups/" + id && options?.method === "PATCH") return { ...group, selfTriggerEnabled: true, revision: 2 };
    throw Error("unexpected request " + path);
  });
  await h.page.refresh(); await flush();
  expect(h.byId("twin-self-trigger-" + id).checked).toBe(false);
  expect(h.page.node.textContent).toContain("处理本人消息");
  h.byId("twin-self-trigger-" + id).checked = true;h.byId("twin-self-trigger-" + id).dispatch("change");
  h.button("保存群设置").click(); await flush();
  const saved = h.calls.find(call => call.path === base + "/groups/" + id && call.options?.method === "PATCH");
  expect(saved?.options?.body).toMatchObject({ expectedRevision: 1, selfTriggerEnabled: true });
  h.dispose();
});
test('local subscription readiness does not claim cloud delivery and group catchup remains visible with self triggering disabled',async()=>{
 const id='aaaaaaaa-1111-4111-8111-111111111111';const h=await featureHarness('./features/personal-account/digital-twin.ts','createDigitalTwin',async path=>{
 if(path==='/api/auth/v1/agents'||path===base+'/drafts')return[];if(path===base+'/config')return{agentId:'own',enabled:true,revision:1};if(path===base+'/groups')return[{id,name:'团队',enabled:true,replyMode:'approval',hostExecutionAuthorized:true,selfTriggerEnabled:false,triggerAliases:[],revision:1,share:{skills:[],plugins:[],mcp:[]}}];if(path===base+'/status')return{state:'ready',reason:null,coverage:'uncertain',history:[],resourceIssues:[],catchup:[{groupId:id,state:'active',reason:null,through:1793420000000}],lastEventAt:null};throw Error('unexpected');});
 await h.page.refresh();await flush();expect(h.page.node.textContent).toContain('本地订阅就绪');h.button('日志与诊断').click();expect(h.page.node.textContent).toContain('云端消息投递尚未确认');expect(h.page.node.textContent).toContain('补收水位');h.button('运行配置').click();expect(h.page.node.textContent).toContain('群内全部成员文本每30秒补收；此开关仅控制本人带触发名的消息是否执行，不影响其他成员');h.dispose();
});
test('multiline delivered drafts do not invalidate real catchup status',async()=>{
 const id='aaaaaaaa-1111-4111-8111-111111111111';const h=await featureHarness('./features/personal-account/digital-twin.ts','createDigitalTwin',async path=>{
 if(path==='/api/auth/v1/agents'||path===base+'/groups')return[];if(path===base+'/config')return null;if(path===base+'/status')return{state:'ready',reason:null,coverage:'uncertain',history:[],resourceIssues:[],catchup:[]};if(path===base+'/drafts')return[{id,taskId:id,kind:'task',groupName:'团队',text:'第一行\n\n- 第二行\r\n\t缩进',digest:'a'.repeat(64),revision:1,status:'unknown'}];throw Error('unexpected');});await h.page.refresh();await flush();expect(h.page.node.textContent).toContain('本地订阅就绪');h.button('日志与诊断').click();expect(h.page.node.textContent).toContain('第一行');const detail=h.page.node.querySelector('.twin-draft-detail') as any;expect(detail).not.toBeNull();expect(detail.open).toBe(false);expect(detail.querySelector('summary')?.textContent).toBe('详情');expect(detail.textContent).toContain('第一行');expect(h.page.node.textContent).not.toContain('操作未确认');h.dispose();
});

test("unsaved group fields survive resource edits and refresh without advancing their revision", async()=>{
 const id="aaaaaaaa-1111-4111-8111-111111111111";let revision=1;
 const h=await featureHarness("./features/personal-account/digital-twin.ts","createDigitalTwin",async(path,options)=>{
  if(path==="/api/auth/v1/agents"||path===base+"/drafts")return [];
  if(path===base+"/config")return {agentId:"own",enabled:false,revision:1};
  if(path===base+"/status")return {state:"ready",reason:null,coverage:null,history:[],resourceIssues:[]};
  if(path===base+"/groups")return [{id,name:"团队",enabled:false,replyMode:"approval",hostExecutionAuthorized:false,selfTriggerEnabled:false,triggerAliases:[],revision,share:{skills:[],plugins:[],mcp:[]}}];
  if(path===base+"/resources")return {skills:[],plugins:[{id:"dws",name:"钉钉"}],mcp:[]};
  if(path===base+"/groups/"+id&&options?.method==="PATCH")throw Error("conflict");
  throw Error("unexpected");
 });
 await h.page.refresh();h.input("twin-role-"+id,"keyword","change");h.input("twin-aliases-"+id,"kafe");h.input("twin-mode-"+id,"automatic","change");
 expect(h.page.isDirty?.()).toBe(true);h.button("共享能力").click();h.button("配置共享资源").click();await flush();
 h.input("twin-share-plugin-dws","read","change");h.button("运行配置").click();expect(h.byId("twin-aliases-"+id).value).toBe("kafe");expect(h.byId("twin-mode-"+id).value).toBe("automatic");
 revision=2;await h.page.refresh();expect(h.byId("twin-aliases-"+id).value).toBe("kafe");
 expect(h.page.node.textContent).toContain("此群配置已更新");h.button("保存群设置").click();await flush();
 const patch=h.calls.find(c=>c.options?.method==="PATCH");expect(patch?.options?.body).toMatchObject({expectedRevision:1,triggerAliases:["kafe"],replyMode:"automatic"});
 expect(h.page.isDirty?.()).toBe(true);h.dispose();
});

test("a rejected draft control character does not partially apply newer server settings",async()=>{
 let invalid=false;const id="aaaaaaaa-1111-4111-8111-111111111111";
 const h=await featureHarness("./features/personal-account/digital-twin.ts","createDigitalTwin",async path=>{
  if(path==="/api/auth/v1/agents"||path===base+"/groups")return [];
  if(path===base+"/config")return {agentId:"own",enabled:invalid,revision:invalid?2:1};
  if(path===base+"/status")return {state:"ready",reason:null,coverage:null,history:[],resourceIssues:[]};
  if(path===base+"/drafts")return invalid?[{id,taskId:id,kind:"task",groupName:"团队",text:"bad\u0000body",digest:"a".repeat(64),revision:1,status:"unknown"}]:[];
  throw Error("unexpected");
 });await h.page.refresh();invalid=true;await h.page.refresh();expect(h.byId("twin-enabled").checked).toBe(false);expect(h.page.node.textContent).toContain("操作未确认");h.dispose();
});

test("DWS setup stays on the twin page and refresh preserves unsubmitted callback input",async()=>{
 const {plugin,session,sessionId,stepId}=await import('./support/plugin-fixtures.ts');const item=plugin('dws');item.activeAuthSessionId=sessionId;
 const state=session('dws');state.step={kind:'browser_authorization',id:stepId,revision:1,expiresAt:Date.now()+600000,authorizationUrl:'https://example.com/auth',acceptsCallback:true};
 const h=await featureHarness("./features/personal-account/digital-twin.ts","createDigitalTwin",async path=>{
  if(path==='/api/auth/v1/plugins')return [item];if(path.includes('/plugin-auth-sessions/'))return state;
  if(path==='/api/auth/v1/agents'||path===base+'/groups'||path===base+'/drafts')return [];
  if(path===base+'/config')return null;if(path===base+'/status')return {state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[]};throw Error(path);
 });await h.page.refresh();h.button('钉钉连接').click();await flush();
 const callback='http://127.0.0.1:12345/callback?state=synthetic&code=synthetic';h.input('plugin-auth-input',callback);
 expect(h.page.isDirty()).toBe(true);h.button('重新读取连接').click();await flush();await h.page.refresh();
 expect(h.byId('plugin-auth-input').value).toBe(callback);expect(h.navigations).toEqual([]);
 h.dispose();expect(h.document.body.textContent).not.toContain(callback);
});

test("Agent setup reuses the complete editor in-page and preserves its draft during parent refresh",async()=>{
 const {fakeAgent,fakeCatalog}=await import('./support/app-harness.ts');const agent=fakeAgent({ownerAccountId:'user_test',name:'Owner Agent'});
 const h=await featureHarness("./features/personal-account/digital-twin.ts","createDigitalTwin",async path=>{
  if(path==='/api/auth/v1/agents')return [{agentId:agent.agentId,ownerAccountId:'user_test',name:'Owner Agent',kind:'local'}];if(path==='/agents')return [agent];if(path==='/models')return fakeCatalog;
  if(path===base+'/groups'||path===base+'/drafts')return [];
  if(path===base+'/config')return {agentId:agent.agentId,enabled:true,revision:2};
  if(path===base+'/status')return {state:'ready',reason:null,coverage:null,history:[],resourceIssues:[]};throw Error(path);
 });await h.page.refresh();h.button('编辑 Agent').click();await flush();
 expect(h.button('完成配置').disabled).toBe(false);h.button('完成配置').click();await flush();expect(h.page.isDirty()).toBe(false);h.button('编辑 Agent').click();await flush();h.input('field-displayName','Unsaved Agent');expect(h.page.isDirty()).toBe(true);await h.page.refresh();
 expect(h.byId('field-displayName').value).toBe('Unsaved Agent');expect(h.navigations).toEqual([]);h.dispose();
});

test("an in-flight group save disables its existing inputs and preserves the sent revision",async()=>{
 const {deferred}=await import('./support/feature-harness.ts');const wait=deferred<unknown>();const id="aaaaaaaa-1111-4111-8111-111111111111";
 const group={id,name:'团队',enabled:false,replyMode:'approval',hostExecutionAuthorized:false,selfTriggerEnabled:false,triggerAliases:[],revision:7,share:{skills:[],plugins:[],mcp:[]}};
 const h=await featureHarness('./features/personal-account/digital-twin.ts','createDigitalTwin',async(path,options)=>{
  if(path==='/api/auth/v1/agents'||path===base+'/drafts')return [];if(path===base+'/config')return null;
  if(path===base+'/status')return {state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[]};if(path===base+'/groups')return [group];
  if(path===base+'/groups/'+id&&options?.method==='PATCH')return wait.promise;throw Error(path);
 });await h.page.refresh();h.input('twin-role-'+id,'keyword','change');h.input('twin-aliases-'+id,'kafe');const input=h.byId('twin-aliases-'+id);h.button('保存群设置').click();await flush();
 expect(input.disabled).toBe(true);expect(h.byId('twin-self-trigger-'+id).disabled).toBe(true);expect(h.page.isBusy()).toBe(true);
 wait.resolve(group);await flush();expect(h.page.isBusy()).toBe(false);expect(h.calls.find(c=>c.options?.method==='PATCH')?.options.body.expectedRevision).toBe(7);h.dispose();
});

test("missing existing Agent on reload keeps its save target and disables input while loading",async()=>{
 const {fakeAgent,fakeCatalog}=await import('./support/app-harness.ts');const {deferred}=await import('./support/feature-harness.ts');const agent=fakeAgent({ownerAccountId:'user_test',name:'Owner Agent'});let reads=0;const wait=deferred<unknown>();
 const h=await featureHarness('./features/personal-account/digital-twin.ts','createDigitalTwin',async(path,options)=>{
  if(path==='/api/auth/v1/agents')return [{agentId:agent.agentId,ownerAccountId:'user_test',name:'Owner Agent',kind:'local'}];if(path==='/agents'&&!options?.method)return ++reads<=1?[agent]:wait.promise;
  if(path==='/models')return fakeCatalog;if(path===base+'/groups'||path===base+'/drafts')return [];
  if(path===base+'/config')return {agentId:agent.agentId,enabled:true,revision:2};if(path===base+'/status')return {state:'ready',reason:null,coverage:null,history:[],resourceIssues:[]};throw Error(path);
 });await h.page.refresh();h.button('编辑 Agent').click();await flush();h.button('重新读取模型目录').click();await flush();
 expect(h.byId('field-displayName').disabled||h.byId('field-displayName').ancestors().some(n=>n.tagName==='FIELDSET'&&n.disabled)).toBe(true);expect(h.button('完成配置').disabled).toBe(true);
 wait.resolve([]);await flush();h.input('field-displayName','Rename missing');h.button('保存配置').click();await flush();
 expect(h.calls.some(c=>c.path==='/agents'&&c.options?.method==='POST')).toBe(false);
 expect(h.calls.find(c=>c.path==='/agents/'+agent.agentId&&c.options?.method==='PATCH')?.options.body).toMatchObject({expectedRevision:3,displayName:'Rename missing'});h.dispose();
});

test('workbench selects one group at a time and preserves drafts while switching tabs and groups',async()=>{
 const first='aaaaaaaa-1111-4111-8111-111111111111',second='bbbbbbbb-1111-4111-8111-111111111111';
 const h=await featureHarness('./features/personal-account/digital-twin.ts','createDigitalTwin',async path=>{
  if(path==='/api/auth/v1/agents'||path===base+'/drafts')return [];
  if(path===base+'/config')return {agentId:'own',enabled:true,revision:1};
  if(path===base+'/groups')return [first,second].map((id,i)=>({id,name:'团队'+i,enabled:true,replyMode:'approval',hostExecutionAuthorized:false,selfTriggerEnabled:false,triggerAliases:[],revision:3,share:{skills:[],plugins:[],mcp:[]}}));
  if(path===base+'/status')return {state:'ready',reason:null,coverage:null,history:[],resourceIssues:[]};throw Error(path);
 });await h.page.refresh();h.input('twin-role-'+first,'keyword','change');h.input('twin-aliases-'+first,'new_name');
 expect(h.page.node.querySelector('#twin-aliases-'+second)).toBeNull();h.button('共享能力').click();await flush();
 expect(h.page.node.querySelector('#twin-aliases-'+first)).toBeNull();h.byId('twin-select-'+second).click();h.button('运行配置').click();h.input('twin-role-'+second,'keyword','change');
 expect(h.byId('twin-aliases-'+second).value).toBe('');h.byId('twin-select-'+first).click();expect(h.byId('twin-aliases-'+first).value).toBe('new_name');expect(h.page.isDirty()).toBe(true);h.dispose();
});

test('diagnostics identify all-group scope and use owner task details for existing telemetry',async()=>{
 const id='aaaaaaaa-1111-4111-8111-111111111111';
 const h=await featureHarness('./features/personal-account/digital-twin.ts','createDigitalTwin',async path=>{
  if(path==='/api/auth/v1/agents'||path===base+'/groups')return [];if(path===base+'/config')return null;
  if(path===base+'/status')return {state:'ready',reason:null,coverage:'uncertain',lastEventAt:1000,history:[{recordedAt:2000,reason:'expired'}],resourceIssues:[{groupId:id,groupName:'另一群',reason:'changed'}]};
  if(path===base+'/drafts')return [{id,taskId:id,kind:'task',groupName:'另一群',text:'原群答复',digest:'a'.repeat(64),revision:1,status:'sent'}];throw Error(path);
 });await h.page.refresh();expect(h.page.node.textContent).not.toContain('原群答复');h.button('日志与诊断').click();
 expect(h.page.node.textContent).toContain('全部绑定群');expect(h.page.node.textContent).toContain('不按当前群筛选');expect(h.page.node.textContent).toContain('最近收到云端事件');expect(h.page.node.textContent).toContain('另一群');h.button('查看执行轨迹').click();expect(h.navigations).toEqual(['#tasks/'+id+'/telemetry']);expect(h.calls.every(c=>!c.path.includes('/platform/'))).toBe(true);h.dispose();
});
