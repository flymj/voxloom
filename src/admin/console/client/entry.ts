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
  startConsole(root, token);
  token = undefined;
}
