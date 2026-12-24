import { pageEnabled } from "./features.ts";
/** Navigation identifiers only. Session/API authorization remains with the host and features. */
export const workspaceRoutes = {
  tasks: {
    label: "我的任务", defaultView: "mine",
    views: [
      { view: "mine", key: "personalTasks", label: "任务" },
      { view: "schedules", key: "personalSchedules", label: "定时任务" },
    ],
  },
  personal: {
    label: "个人资源", defaultView: "accounts",
    views: [
      { view: "accounts", key: "workAccounts", label: "工作帐号" },
      { view: "mcp", key: "personalMcp", label: "MCP" },
      { view: "skills", key: "skillLibrary", label: "Skill" },
      { view: "libraries", key: "library", label: "知识库" },
      { view: "memory", key: "personalMemory", label: "记忆" },
    ],
  },
  // R9: the participant's 会话 is one read-only page (which Agent is bound, what is shared); connections and robots are operator pages.
  channels: { label: "会话", defaultView: "sessions", views: [{ view: "sessions", key: "installations", label: "会话" }] },
  "digital-twins": {label:"数字分身",defaultView:"list",views:[{view:"list",key:"digitalTwins",label:"数字分身"}]},
  shares: { label: "共享给群", defaultView: "groups", views: [{ view: "groups", key: "capabilityShares", label: "共享给群" }] },
  settings: { label: "设置", defaultView: "models", views: [{ view: "models", key: "settings", label: "设置" }] },
} as const;
/** Roots with one page: their canonical hash is `#root`, with no view segment. */
const bareRoots: ReadonlySet<string> = new Set(["shares", "settings", "digital-twins"]);
/**
 * Every pre-U5 participant spelling and where it lands now. Applied before the table lookup, so each old hash keeps
 * working and canonicalises to its new home.
 */
export const participantAliases: Readonly<Record<string, string>> = {
  "#personalTasks": "#tasks",
  "#resources": "#personal/libraries", "#resources/libraries": "#personal/libraries", "#library": "#personal/libraries",
  "#resources/skills": "#personal/skills", "#resources/skill-library": "#personal/skills", "#extensions": "#personal/skills", "#skillLibrary": "#personal/skills",
  "#resources/mcp": "#personal/mcp", "#personalMcp": "#personal/mcp",
  "#workAccounts": "#personal/accounts",
  "#resources/destinations": "#channels/sessions", "#installations": "#channels/sessions",
  "#personal/capability-shares": "#shares", "#capabilityShares": "#shares",
  "#resources/models": "#settings",
  "#routines": "#tasks/schedules", "#tasks/routines": "#tasks/schedules",
  // R9: pages that moved to the operator shell. A participant lands on the nearest personal page, never a dead hash.
  "#personal/repositories": "#agents", "#resources/repositories": "#agents", "#workspaces": "#agents",
  "#personal/machines": "#personal/accounts", "#resources/machines": "#personal/accounts", "#targets": "#personal/accounts",
  "#teams": "#agents",
  "#channels/connections": "#channels/sessions", "#resources/connections": "#channels/sessions", "#connections": "#channels/sessions",
  "#channels/robots": "#channels/sessions", "#personal/delivery-robots": "#channels/sessions", "#resources/delivery-robots": "#channels/sessions", "#robots": "#channels/sessions",
  // Group knowledge lives in the session detail's 群知识 fold; every old spelling lands on the sessions page.
  "#channels/knowledge": "#channels/sessions", "#resources/conversation-knowledge": "#channels/sessions", "#channels/sessions?knowledge=1": "#channels/sessions", "#resources/conversation-knowledge?knowledge=1": "#channels/sessions", "#knowledge": "#channels/sessions",
  "#overview": "#home", "#tasks/overview": "#home",
  "#ops": "#tasks", "#tasks/boards": "#tasks", "#runs": "#tasks", "#tasks/history": "#tasks", "#telemetry": "#tasks", "#tasks/diagnostics": "#tasks", "#announcements": "#tasks", "#tasks/announcements": "#tasks",
  "#platform": "#account", "#platform/accounts": "#account", "#platform/user-groups": "#account", "#accounts": "#account", "#groups": "#account",
  "#platform/shared-resources": "#personal/accounts", "#provisions": "#personal/accounts",
};
/**
 * The operator console's own roots (operator spec §4). Kept apart from `workspaceRoutes` so participant parsing,
 * which iterates that table, cannot reach them. Each view has its own feature key; the page factory gets the view.
 */
export const operatorRoutes = {
  access: {
    label: "用户与授权", defaultView: "accounts",
    views: [
      { view: "accounts", key: "accessAccounts", label: "帐号" },
      { view: "groups", key: "accessGroups", label: "用户组" },
      { view: "agents", key: "accessAgents", label: "平台 Agent" },
      { view: "agent-imports", key: "agentImports", label: "Agent 导入" },
      // R9: the team pages keep their own `#teams[/id]` hashes (they navigate by them); this tab only links there.
      { view: "teams", key: "teams", label: "协作团队" },
    ],
  },
  supply: {
    label: "供给", defaultView: "offer",
    views: [
      { view: "offer", key: "provisions", label: "平台供给" }, { view: "knowledge", key: "platformKnowledge", label: "知识库" }, { view: "mcp", key: "platformMcp", label: "MCP 服务" },
      { view: "skill-library", key: "skillLibrary", label: "Skill 库" }, { view: "machines", key: "targets", label: "执行机器" },
    ],
  },
  rooms: {
    label: "群接入", defaultView: "manage",
    views: [
      { view: "manage", key: "installations", label: "会话管理" }, { view: "inbox", key: "rooms", label: "帐号接入概览" },
      { view: "connections", key: "connections", label: "入站连接" }, { view: "robots", key: "robots", label: "推送机器人" },
    ],
  },
  health: {
    label: "运行与健康", defaultView: "exceptions",
    views: [
      { view: "exceptions", key: "healthExceptions", label: "需要处理" },
      { view: "boards", key: "healthBoards", label: "任务看板" },
      { view: "runs", key: "healthRuns", label: "运行记录" },
      { view: "diagnostics", key: "healthDiagnostics", label: "诊断" },
      { view: "schedules", key: "healthSchedules", label: "定时任务" },
      { view: "announcements", key: "healthAnnouncements", label: "主动广播" },
    ],
  },
  // R9: the platform's own models, runtime parameters and integrations (they left the participant 设置 page).
  config: {
    label: "平台设置", defaultView: "settings",
    views: [
      { view: "settings", key: "settings", label: "模型与供应商" },
      { view: "runtime", key: "settings", label: "运行设置" },
      { view: "web", key: "settings", label: "网页访问" },
    ],
  },
  logs: {
    label: "日志监控", defaultView: "overview",
    views: [
      { view: "overview", key: "healthLogs", label: "日志监控" },
    ],
  },
} as const;
export type OperatorRoot = keyof typeof operatorRoutes;
export type OperatorRoute = {
  [Root in OperatorRoot]: { page: "feature"; root: Root } & Pick<(typeof operatorRoutes)[Root]["views"][number], "view" | "key">;
}[OperatorRoot];
export type WorkspaceRoot = keyof typeof workspaceRoutes;
export type WorkspaceRoute = {
  [Root in WorkspaceRoot]: { page: "feature"; root: Root } & Pick<(typeof workspaceRoutes)[Root]["views"][number], "view" | "key">;
}[WorkspaceRoot] & { agent?: string };
export type FeatureRoute = {page:"feature";root:"digital-twins";view:"list";key:"digitalTwins";twinId?:string;tab?:"runtime"|"telemetry"|"sharing"|"history";legacy?:true} | { page: "feature"; root: "personal"; view: "accounts"; key: "workAccounts"; pluginView: "marketplace" | "manage"; pluginId?: string } | WorkspaceRoute | OperatorRoute | { page: "feature"; root: "account"; key: "account" } | { page: "feature"; root: "teams"; key: "teams"; id?: string }
  | { page: "feature"; root: "agents"; key: "agentAssistant"; id: string };
export type Route = { page: "list"; selected: string | null } | { page: "new" } | { page: "edit"; id: string }
  | FeatureRoute | { page: "task"; id: string; tab?: "collab" | "telemetry" } | { page: "home" } | { page: "not-found" };
/**
 * Who is reading the hash. `operator` keeps the original table. `participant`
 * adds the home landing and the short `#tasks` form for personal tasks.
 * `pending` is the state before the session is known: it accepts `#home` so a
 * reload keeps it, and otherwise parses like `operator`.
 */
export type Audience = "operator" | "participant" | "pending";
/** The pre-operator-console table: what a caller that does not name an audience, and the pending state, still get. */

const notFound = (): Route => ({ page: "not-found" });
const privateTaskId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function identifier(encoded: string, query = false): string | null {
  try {
    const value = decodeURIComponent(query ? encoded.replace(/\+/g, " ") : encoded);
    // Decode once; re-encode when constructing a URL. Do not constrain historical
    // Agent identifiers to today's UUID format (older IDs include names/prefixes).
    return !value || value === "." || value === ".." || /[/\\\u0000-\u001f\u007f-\u009f]/u.test(value) ? null : value;
  } catch { return null; }
}
const personalTasksRoute = (): Route => ({ page: "feature", root: "tasks", view: "mine", key: "personalTasks" });
const operatorTarget = (root: OperatorRoot, view: string): Route => {
  let child = operatorRoutes[root].views.find(item => item.view === view)!;
  // A page this build does not include sends its hash to the root's default (always a main-line) page.
  if (!pageEnabled(child.key)) child = operatorRoutes[root].views.find(item => item.view === operatorRoutes[root].defaultView)!;
  return { page: "feature", root, view: child.view, key: child.key } as OperatorRoute;
};
const sameWorkspaceView = (hash: string, root: "tasks", views: Record<string, OperatorRoute["view"]>): string | null => {
  const match = new RegExp("^#" + root + "/([a-z-]+)$").exec(hash);
  return match && views[match[1]!] ? views[match[1]!]! : null;
};
/** Operator audience: new roots, plus the deterministic mapping of every old operator spelling (spec §4.6). */
function parseOperatorRoute(hash: string): Route {
  if (hash === "#health/logs" || hash === "#config/logs") return operatorTarget("logs", "overview");
  const task = /^#tasks\/([^/?#]+)(\/(?:collab|telemetry))?$/.exec(hash);
  if (task && privateTaskId.test(task[1]!)) return { page: "task", id: task[1]!, ...(task[2] ? { tab: task[2] === "/telemetry" ? "telemetry" as const : "collab" as const } : {}) };
  if (hash === "#agents" || hash === "#access/agents") return { page: "list", selected: null };
  if (hash === "" || hash === "#") return operatorTarget("health", "exceptions");
  // 协作团队 keeps `#teams[/id]` as its canonical spelling: the page navigates by it.
  if ((hash === "#teams" || hash === "#access/teams" || /^#teams\/[^/?#]+$/.test(hash)) && !pageEnabled("teams")) return operatorTarget("access", "accounts");
  if (hash === "#teams" || hash === "#access/teams") return { page: "feature", root: "teams", key: "teams" };
  const operatorTeam = /^#teams\/([^/?#]+)$/.exec(hash);
  if (operatorTeam) { const id = identifier(operatorTeam[1]!); return id === null ? notFound() : { page: "feature", root: "teams", key: "teams", id }; }
  for (const root of Object.keys(operatorRoutes) as OperatorRoot[]) {
    const group = operatorRoutes[root];
    if (hash === "#" + root) return operatorTarget(root, group.defaultView);
    for (const child of group.views) if (hash === `#${root}/${child.view}`) return operatorTarget(root, child.view);
  }

  if (hash === "#agents/new") return { page: "new" };
  if (hash === "#access/agents/manage") return { page: "list", selected: null };
  const selected = /^(?:#agents|#access\/agents(?:\/manage)?)\?selected=([^&#]+)$/.exec(hash);
  if (selected) {
    const id = identifier(selected[1]!, true);
    return id === null ? notFound() : { page: "list", selected: id };
  }
  const agent = /^#agents\/([^/?#]+?)(\/edit)?$/.exec(hash);
  if (agent) {
    const id = identifier(agent[1]!);
    return id === null || id === "new" ? notFound() : { page: "edit", id };
  }
  // The participant-only ?agent= hint has no operator meaning: the operator lands on 会话管理 without it.
  if (/^(?:#installations|#resources\/destinations|#channels\/sessions)\?agent=[^&#]*$/.test(hash)) return operatorTarget("rooms", "manage");
  const exact: Record<string, [OperatorRoot, string]> = {
    "#platform": ["access", "accounts"], "#platform/accounts": ["access", "accounts"], "#accounts": ["access", "accounts"],
    "#platform/user-groups": ["access", "groups"], "#groups": ["access", "groups"],
    "#platform/shared-resources": ["supply", "offer"], "#provisions": ["supply", "offer"],
    "#installations": ["rooms", "manage"], "#resources/destinations": ["rooms", "manage"],
    "#overview": ["health", "exceptions"], "#tasks/overview": ["health", "exceptions"],
    "#runs": ["health", "runs"], "#telemetry": ["health", "diagnostics"], "#routines": ["health", "schedules"], "#announcements": ["health", "announcements"],
    "#ops": ["health", "boards"], "#tasks/boards": ["health", "boards"], "#tasks/routines": ["health", "schedules"],
    "#targets": ["supply", "machines"], "#personal/machines": ["supply", "machines"], "#resources/machines": ["supply", "machines"],
    // R12: the 代码仓库 page is gone (repositories are an Agent working-directory behaviour); its old spellings land on 供给.
    "#workspaces": ["supply", "offer"], "#personal/repositories": ["supply", "offer"], "#resources/repositories": ["supply", "offer"], "#supply/repositories": ["supply", "offer"],
    "#connections": ["rooms", "connections"], "#channels/connections": ["rooms", "connections"], "#resources/connections": ["rooms", "connections"],
    "#robots": ["rooms", "robots"], "#channels/robots": ["rooms", "robots"], "#personal/delivery-robots": ["rooms", "robots"], "#resources/delivery-robots": ["rooms", "robots"],
    "#channels": ["rooms", "manage"], "#channels/sessions": ["rooms", "manage"], "#channels/knowledge": ["rooms", "manage"], "#knowledge": ["rooms", "manage"], "#resources/conversation-knowledge": ["rooms", "manage"],
    "#settings": ["config", "settings"], "#resources/models": ["config", "settings"],
    "#personal/skills": ["supply", "skill-library"], "#skillLibrary": ["supply", "skill-library"], "#extensions": ["supply", "skill-library"], "#resources/skills": ["supply", "skill-library"], "#resources/skill-library": ["supply", "skill-library"],
    "#personal/mcp": ["supply", "mcp"], "#personalMcp": ["supply", "mcp"], "#resources/mcp": ["supply", "mcp"],
    "#personal/libraries": ["supply", "knowledge"], "#library": ["supply", "knowledge"], "#resources": ["supply", "knowledge"], "#resources/libraries": ["supply", "knowledge"],
  };
  const target = exact[hash] ?? (() => {
    const view = sameWorkspaceView(hash, "tasks", { history: "runs", diagnostics: "diagnostics", schedules: "schedules", announcements: "announcements" });
    return view === null ? undefined : (["health", view] as [OperatorRoot, string]);
  })();
  // Everything else from the old tenant workspace has no operator home: a recoverable not-found, never a silent reset.
  return target ? operatorTarget(target[0], target[1]) : notFound();
}
export function parseRoute(hash: string, audience: Audience | "legacy" = "legacy"): Route {
  if(hash==="#personal/digital-twin"||hash==="#digital-twin")return{page:"feature",root:"digital-twins",view:"list",key:"digitalTwins",legacy:true};
  if(hash==="#digital-twins"||hash==="#digital-twins/list")return{page:"feature",root:"digital-twins",view:"list",key:"digitalTwins"};
  if(hash.startsWith("#digital-twins/")){const [id,tab,...rest]=hash.slice("#digital-twins/".length).split("/");if(rest.length||(tab!==undefined&&!["runtime","telemetry","sharing","history"].includes(tab)))return notFound();return id&&privateTaskId.test(id)?{page:"feature",root:"digital-twins",view:"list",key:"digitalTwins",twinId:id,...(tab&&tab!=="runtime"?{tab:tab as "telemetry"|"sharing"|"history"}:{})}:notFound();}
  if (audience === "operator") return parseOperatorRoute(hash);
  if (audience !== "legacy" && hash === "#home") return { page: "home" };
  if (audience === "participant") {
    if (hash === "" || hash === "#") return { page: "home" };
    if (hash === "#tasks" || hash === "#tasks/mine" || hash === "#personalTasks") return personalTasksRoute();
  }
  // The sessions page keeps an optional ?agent=<id> filter (like #agents?selected=); the old spellings carry it too.
  const sessions = /^(?:#channels\/sessions|#installations|#resources\/destinations)\?agent=([^&#]*)$/.exec(hash);
  if (sessions) {
    if (sessions[1] === "") return parseRoute("#channels/sessions", audience);
    const id = identifier(sessions[1]!, true);
    return id === null ? notFound() : { page: "feature", root: "channels", view: "sessions", key: "installations", agent: id };
  }
  const alias = Object.hasOwn(participantAliases, hash) ? participantAliases[hash] : undefined;
  if (alias !== undefined) return parseRoute(alias, audience);
  if (hash === "" || hash === "#" || hash === "#agents") return { page: "list", selected: null };
  if (hash === "#agents/new") return { page: "new" };
  if (hash === "#account") return { page: "feature", root: "account", key: "account" };
  // R9: 协作团队 is an operator page; every participant team hash lands on the Agent list.
  if (/^#teams\/[^/?#]+$/.test(hash)) return parseRoute("#agents", audience);
  const selected = /^#agents\?selected=([^&#]*)$/.exec(hash);
  if (selected) {
    const id = identifier(selected[1]!, true);
    return id === null ? notFound() : { page: "list", selected: id };
  }
  const edit = /^#agents\/([^/?#]+)\/edit$/.exec(hash);
  if (edit) {
    const id = identifier(edit[1]!);
    return id === null ? notFound() : { page: "edit", id };
  }
  const assistant = /^#agents\/([^/?#]+)\/assistant$/.exec(hash);
  if (assistant) {
    const id = identifier(assistant[1]!);
    return id === null || id === "new" ? notFound() : { page: "feature", root: "agents", key: "agentAssistant", id };
  }
  // The Agent detail page is gone: the plain Agent link opens the editor.
  const agent = /^#agents\/([^/?#]+)$/.exec(hash);
  if (agent) {
    const id = identifier(agent[1]!);
    return id === null || id === "new" ? notFound() : { page: "edit", id };
  }
  if (hash === "#personal/accounts/marketplace") return {page: "feature", root: "personal", view: "accounts", key: "workAccounts", pluginView: "marketplace"};
  const plugin = /^#personal\/accounts\/plugins\/([a-z][a-z0-9-]{0,63})$/.exec(hash);
  if (plugin) return {page: "feature", root: "personal", view: "accounts", key: "workAccounts", pluginView: "manage", pluginId: plugin[1]!};
  for (const root of Object.keys(workspaceRoutes) as WorkspaceRoot[]) {
    const group = workspaceRoutes[root];
    for (const child of group.views) {
      if (hash === `#${root}/${child.view}` || (hash === "#" + root && child.view === group.defaultView)) {
        return { page: "feature", root, view: child.view, key: child.key } as WorkspaceRoute;
      }
    }
  }
  const task = /^#tasks\/([^/?#]+)$/.exec(hash);
  if (task && privateTaskId.test(task[1]!)) return { page: "task", id: task[1]! };
  const collab = /^#tasks\/([^/?#]+)\/(collab|telemetry)$/.exec(hash);
  if (collab && privateTaskId.test(collab[1]!)) return { page: "task", id: collab[1]!, tab: collab[2] as "collab" | "telemetry" };
  return notFound();
}
export const agentListHash = (id: string | null): string => "#agents" + (id ? "?selected=" + encodeURIComponent(id) : "");
export const sessionsForAgentHash = (id: string): string => "#channels/sessions?agent=" + encodeURIComponent(id);
export const agentEditHash = (id: string): string => "#agents/" + encodeURIComponent(id) + "/edit";
export const agentAssistantHash = (id: string): string => {
  const encoded = encodeURIComponent(id);
  return identifier(encoded) === null || id === "new" ? "#not-found" : "#agents/" + encoded + "/assistant";
};
/** Unknown input is deliberately discarded, never retained as a return URL. */
export function routeHash(route: Route, audience: Audience | "legacy" = "legacy"): string {
  switch (route.page) {
    case "home": return "#home";
    case "list": return audience === "operator" ? "#access/agents" + (route.selected ? "?selected=" + encodeURIComponent(route.selected) : "") : agentListHash(route.selected);
    case "new": return "#agents/new";
    case "edit": return agentEditHash(route.id);
    case "feature": if(route.root==="digital-twins")return "legacy" in route&&route.legacy?"#personal/digital-twin":"#digital-twins"+("twinId" in route&&route.twinId?"/"+route.twinId:"")+("tab" in route&&route.tab&&route.twinId?"/"+route.tab:"");
      if ("pluginView" in route) return route.pluginView === "marketplace" ? "#personal/accounts/marketplace" : route.pluginId && /^[a-z][a-z0-9-]{0,63}$/.test(route.pluginId) ? "#personal/accounts/plugins/" + route.pluginId : "#not-found";
      if (route.root in operatorRoutes && "view" in route) { const root = route.root as OperatorRoot; return root === "logs" ? "#logs" : root === "health" && route.view === "exceptions" ? "#health" : (root === "supply" && route.view === "offer") || (root === "rooms" && route.view === "manage") || (root === "config" && route.view === "settings") ? "#" + root : root === "access" && route.view === "teams" ? "#teams" : `#${root}/${route.view}`; }
      if (route.root === "channels" && "view" in route && route.view === "sessions" && "agent" in route && route.agent) return "#channels/sessions?agent=" + encodeURIComponent(route.agent);
      return audience === "participant" && route.key === "personalTasks" ? "#tasks" : route.root === "account" ? "#account" : route.root === "teams" ? (route.id ? "#teams/" + encodeURIComponent(route.id) : "#teams") : route.root === "agents" ? agentAssistantHash(route.id) : bareRoots.has(route.root) ? "#" + route.root : `#${route.root}/${"view" in route ? route.view : ""}`;
    case "task": return "#tasks/" + route.id + (route.tab ? "/"+route.tab : "");
    case "not-found": return "#not-found";
  }
}
export const canonicalHash = (hash: string, audience: Audience | "legacy" = "legacy"): string => routeHash(parseRoute(hash, audience), audience);
