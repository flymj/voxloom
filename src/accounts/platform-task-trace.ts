import { z } from "zod";
import { PersonalControlStore } from "./personal-tools/control-store.ts";
import { PersonalTraceStore } from "../trace/trace-store.ts";
import { accountJson } from "./http.ts";

const cursor = z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));
const query = z.object({ after: cursor.default("0"), limit: cursor.pipe(z.number().min(1).max(500)).default("200") }).strict();

/** Called only behind the platform operator gateway. Resolve the owner from admission facts, never client input. */
export function readPlatformTaskTrace(request: Request, root: string | undefined, taskId: string): Response {
  if (request.method !== "GET") return accountJson(405, { code: "method_not_allowed", message: "Task traces are read-only." });
  const search = new URL(request.url).searchParams;
  const parsed = query.safeParse(Object.fromEntries(search));
  if (!parsed.success || [...search.keys()].some(key => search.getAll(key).length !== 1)) return accountJson(400, { code: "invalid_request", message: "Invalid trace pagination." });
  if (root === undefined) return accountJson(503, { code: "unavailable", message: "Task trace is unavailable." });
  let control: PersonalControlStore | undefined;
  try {
    control = PersonalControlStore.openReadOnly(root);
    const task = control.inspectTasks({ requestId: taskId })[0];
    if (!task) return accountJson(404, { code: "not_found", message: "Task not found." });
    const trace = new PersonalTraceStore(root, { readonly: true }).read(task.userId, taskId, parsed.data);
    return accountJson(200, { taskId, ...trace });
  } catch {
    return accountJson(503, { code: "unavailable", message: "Task trace is unavailable. Retry shortly." });
  } finally { control?.close(); }
}
