import { startConsole } from "./app.ts";

const root = document.getElementById("console-root");
if (root) {
  // Strip credentials before constructing controllers, making requests, or
  // reporting an error. A token never becomes a route or a visible input.
  const fragment = new URLSearchParams(window.location.hash.slice(1));
  let token: string | undefined;
  if (fragment.has("token")) {
    token = fragment.get("token") || undefined;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  // R4: a one-time login link just set the session cookie. An earlier explicit sign-out in this browser must not hide it.
  const query = new URLSearchParams(window.location.search);
  if (query.get("via") === "link") {
    try { window.localStorage.removeItem("voxloom.console.auth-mode"); } catch { /* storage may be blocked; the visitor then signs in normally */ }
    query.delete("via");
    const rest = query.toString();
    window.history.replaceState(null, "", window.location.pathname + (rest === "" ? "" : "?" + rest) + window.location.hash);
  }
  startConsole(root, token);
  token = undefined;
}
