/** Navigation identifiers only. Session/API authorization remains with the host and features. */
export const workspaceRoutes = {
  tasks: {
    label: "任务", defaultView: "mine",
    views: [
      { view: "mine", key: "personalTasks", label: "我的任务" },
      { view: "overview", key: "overview", label: "概览" },
      { view: "boards", key: "ops", label: "任务看板" },
      { view: "history", key: "runs", label: "运行记录" },
      { view: "diagnostics", key: "telemetry", label: "诊断" },
      { view: "schedules", key: "routines", label: "定时任务" },
      { view: "announcements", key: "announcements", label: "主动广播" },
    ],
  },
  resources: {
    label: "资源", defaultView: "libraries",
    views: [
      { view: "libraries", key: "library", label: "知识库" },
      { view: "conversation-knowledge", key: "knowledge", label: "群知识" },
      { view: "connections", key: "connections", label: "入站连接" },
      { view: "destinations", key: "installations", label: "Agent 会话" },
      { view: "repositories", key: "workspaces", label: "代码仓库" },
      { view: "skills", key: "extensions", label: "技能" },
      { view: "models", key: "settings", label: "模型与运行" },
    ],
  },
  personal: {
    label: "个人资源", defaultView: "accounts",
    views: [
      { view: "accounts", key: "workAccounts", label: "工作帐号" },
      { view: "delivery-robots", key: "robots", label: "推送机器人" },
      { view: "machines", key: "targets", label: "执行机器" },
    ],
  },
  platform: {
    label: "平台管理", defaultView: "accounts",
    views: [
      { view: "accounts", key: "accounts", label: "帐号管理" },
      { view: "user-groups", key: "groups", label: "用户组" },
      { view: "shared-resources", key: "provisions", label: "共享资源" },
    ],
  },
} as const;
export type WorkspaceRoot = keyof typeof workspaceRoutes;
export type WorkspaceRoute = {
  [Root in WorkspaceRoot]: { page: "feature"; root: Root } & Pick<(typeof workspaceRoutes)[Root]["views"][number], "view" | "key">;
}[WorkspaceRoot];
export type FeatureRoute = WorkspaceRoute | { page: "feature"; root: "account"; key: "account" }
  | { page: "feature"; root: "agents"; key: "agentWorkspace"; id: string };
export type Route = { page: "list"; selected: string | null } | { page: "new" } | { page: "edit"; id: string }
  | FeatureRoute | { page: "task"; id: string } | { page: "home" } | { page: "not-found" };
/**
 * Who is reading the hash. `operator` keeps the original table. `participant`
 * adds the home landing and the short `#tasks` form for personal tasks.
 * `pending` is the state before the session is known: it accepts `#home` so a
 * reload keeps it, and otherwise parses like `operator`.
 */
export type Audience = "operator" | "participant" | "pending";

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
export function parseRoute(hash: string, audience: Audience = "operator"): Route {
  if (audience !== "operator" && hash === "#home") return { page: "home" };
  if (audience === "participant") {
    if (hash === "" || hash === "#") return { page: "home" };
    if (hash === "#tasks" || hash === "#tasks/mine" || hash === "#personalTasks") return personalTasksRoute();
  }
  if (hash === "" || hash === "#" || hash === "#agents") return { page: "list", selected: null };
  if (hash === "#agents/new") return { page: "new" };
  if (hash === "#account") return { page: "feature", root: "account", key: "account" };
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
  const agent = /^#agents\/([^/?#]+)$/.exec(hash);
  if (agent) {
    const id = identifier(agent[1]!);
    return id === null || id === "new" ? notFound() : { page: "feature", root: "agents", key: "agentWorkspace", id };
  }
  if (hash === "#resources/delivery-robots") return parseRoute("#personal/delivery-robots", audience);
  if (hash === "#resources/machines") return parseRoute("#personal/machines", audience);
  for (const root of Object.keys(workspaceRoutes) as WorkspaceRoot[]) {
    const group = workspaceRoutes[root];
    for (const child of group.views) {
      if (hash === "#" + child.key || hash === `#${root}/${child.view}` || (hash === "#" + root && child.view === group.defaultView)) {
        return { page: "feature", root, view: child.view, key: child.key } as WorkspaceRoute;
      }
    }
  }
  const task = /^#tasks\/([^/?#]+)$/.exec(hash);
  if (task && privateTaskId.test(task[1]!)) return { page: "task", id: task[1]! };
  return notFound();
}
export const agentListHash = (id: string | null): string => "#agents" + (id ? "?selected=" + encodeURIComponent(id) : "");
export const agentEditHash = (id: string): string => "#agents/" + encodeURIComponent(id) + "/edit";
export const agentWorkspaceHash = (id: string): string => {
  const encoded = encodeURIComponent(id);
  return identifier(encoded) === null || id === "new" ? "#not-found" : "#agents/" + encoded;
};
/** Unknown input is deliberately discarded, never retained as a return URL. */
export function routeHash(route: Route, audience: Audience = "operator"): string {
  switch (route.page) {
    case "home": return "#home";
    case "list": return agentListHash(route.selected);
    case "new": return "#agents/new";
    case "edit": return agentEditHash(route.id);
    case "feature": return audience === "participant" && route.key === "personalTasks" ? "#tasks" : route.root === "account" ? "#account" : route.root === "agents" ? agentWorkspaceHash(route.id) : `#${route.root}/${route.view}`;
    case "task": return "#tasks/" + route.id;
    case "not-found": return "#not-found";
  }
}
export const canonicalHash = (hash: string, audience: Audience = "operator"): string => routeHash(parseRoute(hash, audience), audience);
