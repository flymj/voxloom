/** Navigation identifiers only. Session/API authorization remains with the host and features. */
export const workspaceRoutes = {
  tasks: {
    label: "我的任务", defaultView: "mine",
    views: [
      { view: "mine", key: "personalTasks", label: "任务" },
      { view: "schedules", key: "personalSchedules", label: "定时任务" },
      // Deep-link only (no tab): kept so old bookmarks keep working.
      { view: "overview", key: "overview", label: "概览", hidden: true },
      { view: "boards", key: "ops", label: "任务看板", hidden: true },
      { view: "history", key: "runs", label: "运行记录", hidden: true },
      { view: "diagnostics", key: "telemetry", label: "诊断", hidden: true },
      { view: "routines", key: "routines", label: "会话推送计划", hidden: true },
      { view: "announcements", key: "announcements", label: "主动广播", hidden: true },
    ],
  },
  personal: {
    label: "个人资源", defaultView: "accounts",
    views: [
      { view: "accounts", key: "workAccounts", label: "工作帐号" },
      { view: "mcp", key: "personalMcp", label: "MCP" },
      { view: "skills", key: "skillLibrary", label: "Skill" },
      { view: "libraries", key: "library", label: "知识库" },
      { view: "repositories", key: "workspaces", label: "代码仓库" },
      { view: "machines", key: "targets", label: "执行机器" },
    ],
  },
  channels: {
    label: "会话与渠道", defaultView: "sessions",
    views: [
      { view: "sessions", key: "installations", label: "会话" },
      { view: "connections", key: "connections", label: "入站连接" },
      { view: "robots", key: "robots", label: "推送机器人" },
    ],
  },
  shares: { label: "共享给群", defaultView: "groups", views: [{ view: "groups", key: "capabilityShares", label: "共享给群" }] },
  settings: { label: "设置", defaultView: "models", views: [{ view: "models", key: "settings", label: "设置" }] },
  platform: {
    label: "平台管理", defaultView: "accounts",
    views: [
      { view: "accounts", key: "accounts", label: "帐号管理" },
      { view: "user-groups", key: "groups", label: "用户组" },
      { view: "shared-resources", key: "provisions", label: "共享资源" },
    ],
  },
} as const;
/** Roots with one page: their canonical hash is `#root`, with no view segment. */
const bareRoots: ReadonlySet<string> = new Set(["shares", "settings"]);
/**
 * Every pre-U5 participant spelling and where it lands now. Applied before the table lookup, so each old hash keeps
 * working and canonicalises to its new home.
 */
export const participantAliases: Readonly<Record<string, string>> = {
  "#personalTasks": "#tasks",
  "#resources": "#personal/libraries", "#resources/libraries": "#personal/libraries", "#library": "#personal/libraries",
  "#resources/repositories": "#personal/repositories", "#workspaces": "#personal/repositories",
  "#resources/skills": "#personal/skills", "#resources/skill-library": "#personal/skills", "#extensions": "#personal/skills", "#skillLibrary": "#personal/skills",
  "#resources/mcp": "#personal/mcp", "#personalMcp": "#personal/mcp",
  "#resources/machines": "#personal/machines", "#targets": "#personal/machines",
  "#workAccounts": "#personal/accounts",
  "#resources/connections": "#channels/connections", "#connections": "#channels/connections",
  "#resources/destinations": "#channels/sessions", "#installations": "#channels/sessions",
  "#resources/delivery-robots": "#channels/robots", "#personal/delivery-robots": "#channels/robots", "#robots": "#channels/robots",
  // Group knowledge lives in the session detail's 群知识 fold; every old spelling lands on the sessions page.
  "#channels/knowledge": "#channels/sessions", "#resources/conversation-knowledge": "#channels/sessions", "#channels/sessions?knowledge=1": "#channels/sessions", "#resources/conversation-knowledge?knowledge=1": "#channels/sessions", "#knowledge": "#channels/sessions",
  "#personal/capability-shares": "#shares", "#capabilityShares": "#shares",
  "#resources/models": "#settings",
  "#routines": "#tasks/schedules", "#overview": "#tasks/overview", "#ops": "#tasks/boards", "#runs": "#tasks/history", "#telemetry": "#tasks/diagnostics", "#announcements": "#tasks/announcements",
  "#accounts": "#platform/accounts", "#groups": "#platform/user-groups", "#provisions": "#platform/shared-resources",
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
    ],
  },
  supply: { label: "供给", defaultView: "offer", views: [{ view: "offer", key: "provisions", label: "平台供给" }, { view: "knowledge", key: "platformKnowledge", label: "知识库" }, { view: "mcp", key: "platformMcp", label: "MCP 服务" }, { view: "skill-library", key: "skillLibrary", label: "Skill 库" }] },
  rooms: { label: "群接入", defaultView: "manage", views: [{ view: "manage", key: "installations", label: "会话管理" }, { view: "inbox", key: "rooms", label: "帐号接入概览" }] },
  health: {
    label: "运行与健康", defaultView: "exceptions",
    views: [
      { view: "exceptions", key: "healthExceptions", label: "需要处理" },
      { view: "runs", key: "healthRuns", label: "运行记录" },
      { view: "diagnostics", key: "healthDiagnostics", label: "诊断" },
      { view: "schedules", key: "healthSchedules", label: "定时任务" },
      { view: "announcements", key: "healthAnnouncements", label: "主动广播" },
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
export type FeatureRoute = { page: "feature"; root: "personal"; view: "accounts"; key: "workAccounts"; pluginView: "marketplace" | "manage"; pluginId?: string } | WorkspaceRoute | OperatorRoute | { page: "feature"; root: "account"; key: "account" } | { page: "feature"; root: "teams"; key: "teams"; id?: string }
  | { page: "feature"; root: "agents"; key: "agentAssistant"; id: string };
export type Route = { page: "list"; selected: string | null } | { page: "new" } | { page: "edit"; id: string }
  | FeatureRoute | { page: "task"; id: string; tab?: "collab" } | { page: "home" } | { page: "not-found" };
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
  const child = operatorRoutes[root].views.find(item => item.view === view)!;
  return { page: "feature", root, view: child.view, key: child.key } as OperatorRoute;
};
const sameWorkspaceView = (hash: string, root: "tasks", views: Record<string, OperatorRoute["view"]>): string | null => {
  const match = new RegExp("^#" + root + "/([a-z-]+)$").exec(hash);
  return match && views[match[1]!] ? views[match[1]!]! : null;
};
/** Operator audience: new roots, plus the deterministic mapping of every old operator spelling (spec §4.6). */
function parseOperatorRoute(hash: string): Route {
  if (hash === "#agents" || hash === "#access/agents") return { page: "list", selected: null };
  if (hash === "" || hash === "#") return operatorTarget("health", "exceptions");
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
  };
  const target = exact[hash] ?? (() => {
    const view = sameWorkspaceView(hash, "tasks", { history: "runs", diagnostics: "diagnostics", schedules: "schedules", announcements: "announcements" });
    return view === null ? undefined : (["health", view] as [OperatorRoot, string]);
  })();
  // Everything else from the old tenant workspace has no operator home: a recoverable not-found, never a silent reset.
  return target ? operatorTarget(target[0], target[1]) : notFound();
}
export function parseRoute(hash: string, audience: Audience | "legacy" = "legacy"): Route {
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
  if (hash === "#teams") return { page: "feature", root: "teams", key: "teams" };
  // "new" is reserved: team ids are generated UUIDs, never the literal word.
  const team = /^#teams\/([^/?#]+)$/.exec(hash);
  if (team) {
    const id = identifier(team[1]!);
    return id === null ? notFound() : { page: "feature", root: "teams", key: "teams", id };
  }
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
  const collab = /^#tasks\/([^/?#]+)\/collab$/.exec(hash);
  if (collab && privateTaskId.test(collab[1]!)) return { page: "task", id: collab[1]!, tab: "collab" };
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
    case "feature": if ("pluginView" in route) return route.pluginView === "marketplace" ? "#personal/accounts/marketplace" : route.pluginId && /^[a-z][a-z0-9-]{0,63}$/.test(route.pluginId) ? "#personal/accounts/plugins/" + route.pluginId : "#not-found";
      if (route.root in operatorRoutes && "view" in route) { const root = route.root as OperatorRoot; return root === "health" && route.view === "exceptions" ? "#health" : (root === "supply" && route.view === "offer") || (root === "rooms" && route.view === "manage") ? "#" + root : `#${root}/${route.view}`; }
      if (route.root === "channels" && "view" in route && route.view === "sessions" && "agent" in route && route.agent) return "#channels/sessions?agent=" + encodeURIComponent(route.agent);
      return audience === "participant" && route.key === "personalTasks" ? "#tasks" : route.root === "account" ? "#account" : route.root === "teams" ? (route.id ? "#teams/" + encodeURIComponent(route.id) : "#teams") : route.root === "agents" ? agentAssistantHash(route.id) : bareRoots.has(route.root) ? "#" + route.root : `#${route.root}/${"view" in route ? route.view : ""}`;
    case "task": return "#tasks/" + route.id + (route.tab === "collab" ? "/collab" : "");
    case "not-found": return "#not-found";
  }
}
export const canonicalHash = (hash: string, audience: Audience | "legacy" = "legacy"): string => routeHash(parseRoute(hash, audience), audience);
